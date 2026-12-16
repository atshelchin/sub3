import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { concatHex, encodeAbiParameters, getCreate2Address, keccak256, stringToHex } from 'viem';
import { portals } from './portals.mjs';

const factory = '0x4e59b44847b379578588920cA78FbF26c0B4956C';
const salt = keccak256(stringToHex('sub3.portal.v1'));
const hash = '0x' + '12'.repeat(32);
const record = ['--record', '137', hash, '30000'];
const read = (path) => readFileSync(path, 'utf8');

function fixture(t) {
	const root = mkdtempSync(join(tmpdir(), 'portals-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const manifest = join(root, 'deployments/5042.json');
	const wrangler = join(root, 'server/wrangler.toml');
	mkdirSync(join(root, 'server'));
	mkdirSync(join(root, 'deployments'));
	const arc = JSON.parse(read(new URL('../../deployments/5042.json', import.meta.url)));
	const toml = read(new URL('../../server/wrangler.toml', import.meta.url));
	const config = JSON.parse(
		read(new URL('../../deployments/portal-sources.json', import.meta.url))
	);
	const body = toml.match(/^NETWORK\s*=\s*'''(.*?)'''/ms)[1];
	const network = JSON.parse(body);
	const base = network.sources.find((s) => s.id === 8453);
	const original = arc.sources.find((s) => s.chainId === 8453);
	network.sources = [base];
	arc.sources = [original];

	// Synthetic creation code and transactions. No network or Foundry output needed.
	const clients = {};
	for (const source of [base, ...config.sources]) {
		const { id, token } = source;
		const args = encodeAbiParameters(
			[{ type: 'address' }, { type: 'address' }, { type: 'uint32' }],
			[token, config.messenger, 26]
		);
		const bytecode = concatHex(['0x6000', args]);
		const address = getCreate2Address({ from: factory, salt, bytecode });
		if (id === 8453) base.portal = original.portal = address;
		else source.expectedPortal = address;
		const tx = {
			chainId: id,
			to: factory,
			value: 0n,
			hash: id === 8453 ? original.portalDeployTx : hash,
			blockNumber: id === 8453 ? BigInt(original.portalBlock) : 1234n,
			blockHash: '0x' + 'ab'.repeat(32),
			input: concatHex([salt, bytecode])
		};
		const receipt = {
			transactionHash: tx.hash,
			status: 'success',
			to: factory,
			blockNumber: tx.blockNumber,
			blockHash: tx.blockHash
		};
		const client = {
			tx,
			receipt,
			deployed: id === 8453,
			getChainId: () => id,
			getTransaction: () => tx,
			getTransactionReceipt: () => receipt,
			getCode: ({ address: at }) => (at === address && !client.deployed ? undefined : '0x1234'),
			call: ({ to, data }) => {
				if (!to) {
					assert.equal(data, bytecode);
					return { data: '0x1234' };
				}
				assert.equal(to, factory);
				assert.equal(data, tx.input);
				return { data: address };
			},
			readContract: ({ functionName }) =>
				({ token, messenger: config.messenger, destinationDomain: 26 })[functionName]
		};
		clients[id] = client;
	}
	writeFileSync(manifest, JSON.stringify(arc));
	writeFileSync(wrangler, toml.replace(body, JSON.stringify(network)));
	writeFileSync(join(root, 'deployments/portal-sources.json'), JSON.stringify(config));
	const files = () => [read(manifest), read(wrangler)];
	const run = (args = []) => portals(args, root, ({ id }) => clients[id]);
	return { files, run, polygon: clients[137], base, original };
}

test('read-only verifies Base and simulates the four undeployed portals', async (t) => {
	const { run, files } = fixture(t);
	const before = files();
	const lines = await run();
	assert.match(lines[0], /Base .* verified$/);
	assert.equal(lines.filter((line) => line.endsWith('pending deployment')).length, 4);
	assert.deepEqual(files(), before);
});

test('record appends one verified deployment, preserves Base and sandbox, and refuses edits', async (t) => {
	const { run, files, polygon, base, original } = fixture(t);
	polygon.deployed = true;
	const before = files();
	assert.match((await run())[1], /awaiting --record/);
	assert.deepEqual(files(), before);
	await run(record);
	const [manifest, toml] = files();
	const [prior, entry] = JSON.parse(manifest).sources;
	const [workerBase, source] = JSON.parse(toml.match(/^NETWORK\s*=\s*'''(.*?)'''/ms)[1]).sources;
	assert.deepEqual(prior, original);
	assert.deepEqual(workerBase, base);
	assert.equal(entry.chainId, 137);
	assert.equal(entry.portalBlock, 1234);
	assert.equal(entry.portalDeployTx, hash);
	assert.equal(source.portal, entry.portal);
	assert.equal(source.relay_fee, 30000);
	assert(!('expectedPortal' in source));
	assert.equal(
		toml.slice(toml.indexOf('SANDBOX_SITE =')),
		before[1].slice(before[1].indexOf('SANDBOX_SITE ='))
	);
	assert.match((await run())[1], /verified$/);
	await assert.rejects(run([...record.slice(0, 3), '20000']), /already recorded/);
	assert.deepEqual(files(), [manifest, toml]);
});

test('invalid arguments and untrusted deployments leave both files untouched', async (t) => {
	const { run, files } = fixture(t);
	const before = files();
	for (const args of [
		['--record'],
		['--record', '8453', hash, '0'],
		['--record', '2', hash, '0'],
		['--record', '137', '0x1', '0'],
		...['-1', '1.5', '10001', '1e4', '9007199254750000'].map((fee) => [...record.slice(0, 3), fee])
	])
		await assert.rejects(run(args));
	await assert.rejects(run(record), /no code/);
	assert.deepEqual(files(), before);
});

for (const [label, change, error] of [
	['wrong network', (p) => (p.getChainId = () => 1), /RPC chain/],
	['wrong transaction chain', (p) => (p.tx.chainId = 1), /deployment chain/],
	['reverted', (p) => (p.receipt.status = 'reverted'), /reverted/],
	['unrelated receipt', (p) => (p.receipt.transactionHash = '0x00'), /Wrong receipt/],
	['different block', (p) => (p.receipt.blockHash = '0x00'), /block hash/],
	['unrelated target', (p) => (p.tx.to = null), /CREATE2 factory/],
	['wrong constructor', (p) => (p.tx.input += 'ff'), /factory input/],
	['unexpected runtime', (p) => (p.getCode = () => '0xdead'), /runtime bytecode/],
	['wrong getters', (p) => (p.readContract = () => 99), /getters/]
]) {
	test('rejects ' + label, async (t) => {
		const { run, polygon, files } = fixture(t);
		const before = files();
		polygon.deployed = true;
		change(polygon);
		await assert.rejects(run(record), error);
		assert.deepEqual(files(), before);
	});
}
