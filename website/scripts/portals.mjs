// From website/: node scripts/portals.mjs [--record <chainId> <deploymentTxHash> <relayFeeMicroUsdc>]
// Uses public reads only. --record appends an already mined deployment to the two local production files.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	concatHex,
	createPublicClient,
	encodeDeployData,
	fallback,
	getCreate2Address,
	http,
	isAddressEqual,
	keccak256,
	sliceHex,
	stringToHex
} from 'viem';
import abi from '../../interfaces/abi/Sub3Portal.v1.json' with { type: 'json' };

const root = fileURLToPath(new URL('../..', import.meta.url));
const factory = '0x4e59b44847b379578588920cA78FbF26c0B4956C';
const portalSalt = 'sub3.portal.v1';
const salt = keccak256(stringToHex(portalSalt));
const read = (path) => readFileSync(path, 'utf8');

function connect({ rpcs }) {
	return createPublicClient({
		transport: fallback(
			rpcs.map((url) => http(url, { batch: true, timeout: 10000, retryCount: 0 })),
			{ retryCount: 0 }
		)
	});
}

function parse(args) {
	if (!args.length) return;
	const [flag, id, hash, fee] = args;
	assert(
		args.length === 4 &&
			flag === '--record' &&
			/^[1-9]\d*$/.test(id) &&
			/^0x[\da-fA-F]{64}$/.test(hash) &&
			/^(0|[1-9]\d*)$/.test(fee) &&
			Number.isSafeInteger(Number(fee)),
		'Usage: node scripts/portals.mjs [--record <chainId> <deploymentTxHash> <relayFeeMicroUsdc>]'
	);
	assert.equal(Number(fee) % 10000, 0, 'Relay fee must be in whole cents (10000 micro-USDC)');
	return { id: Number(id), hash: hash.toLowerCase(), fee: Number(fee) };
}

async function deployment(client, id, hash) {
	const [tx, receipt] = await Promise.all([
		client.getTransaction({ hash }),
		client.getTransactionReceipt({ hash })
	]);
	assert.equal(tx.chainId, id, 'Wrong deployment chain');
	assert.equal(tx.hash, hash, 'Wrong transaction');
	assert.equal(receipt.transactionHash, hash, 'Wrong receipt');
	assert.equal(receipt.status, 'success', 'Deployment reverted');
	assert(receipt.blockHash && receipt.blockHash === tx.blockHash, 'Deployment block hash mismatch');
	assert(
		receipt.blockNumber > 0n && receipt.blockNumber === tx.blockNumber,
		'Deployment block mismatch'
	);
	assert(Number.isSafeInteger(Number(tx.blockNumber)), 'Invalid deployment block');
	assert(
		tx.to && receipt.to && isAddressEqual(tx.to, factory) && isAddressEqual(receipt.to, factory),
		'Deployment must call the CREATE2 factory directly'
	);
	assert.equal(tx.value, 0n, 'Unexpected deployment value');
	return tx;
}

// DeployPortal.s.sol uses the same v1 creation code on every chain. Recover it from Base's
// recorded transaction (salt | creation code | three ABI words), then independently reconstruct
// the factory input and CREATE2 address, including for Base itself.
async function check(source, messenger, client, hash, bytecode) {
	const { id, token, expectedPortal: address } = source;
	assert.equal(await client.getChainId(), id, 'RPC chain mismatch');
	const tx = hash && (await deployment(client, id, hash));
	bytecode ??= sliceHex(tx.input, 32, -96);
	const init = encodeDeployData({ abi, bytecode, args: [token, messenger, 26] });
	assert.equal(
		getCreate2Address({ from: factory, salt, bytecode: init }),
		address,
		'Wrong CREATE2 address'
	);
	const data = concatHex([salt, init]);
	if (tx) assert(tx.input === data, 'Wrong factory input (salt, bytecode or constructor)');
	const [code, ...dependencies] = await Promise.all(
		[address, factory, token, messenger].map((address) => client.getCode({ address }))
	);
	assert(
		dependencies.every((code) => code && code !== '0x'),
		'Missing factory, USDC or TokenMessengerV2'
	);
	if (!code || code === '0x') {
		assert(!tx, 'Portal has no code');
		const simulation = await client.call({ to: factory, data });
		assert.equal(
			simulation.data?.toLowerCase(),
			address.toLowerCase(),
			'Deployment simulation mismatch'
		);
		return { status: 'pending deployment' };
	}
	// An eth_call with creation code and no recipient returns the expected runtime, including immutables.
	const [runtime, ...getters] = await Promise.all([
		client.call({ data: init }),
		...['token', 'messenger', 'destinationDomain'].map((functionName) =>
			client.readContract({ address, abi, functionName })
		)
	]);
	assert(code === runtime.data, 'Portal runtime bytecode mismatch');
	assert.deepEqual(getters, [token, messenger, 26], 'Portal getters mismatch');
	return {
		bytecode,
		block: tx && Number(tx.blockNumber),
		status: tx ? 'verified' : 'deployed, awaiting --record'
	};
}

function append(network, body, worker) {
	// Cloudflare text bindings are limited to 5 KiB. Keep each source on one line:
	// pretty-printing four sources took the production binding past that limit.
	const entry = JSON.stringify(worker);
	const result = body.replace(
		/("sources"\s*:\s*\[.*?\})(\s*\])/s,
		(_, list, end) => list + ',\n               ' + entry + end
	);
	assert.deepEqual(JSON.parse(result), { ...network, sources: [...network.sources, worker] });
	assert(
		Buffer.byteLength(result) <= 5120,
		'Production NETWORK exceeds Cloudflare’s 5 KiB text-binding limit'
	);
	return result;
}

export async function portals(args, directory = root, clientFor = connect) {
	const record = parse(args);
	const manifest = join(directory, 'deployments/5042.json');
	const wrangler = join(directory, 'server/wrangler.toml');
	const { sources, messenger } = JSON.parse(
		read(join(directory, 'deployments/portal-sources.json'))
	);
	const original = read(manifest);
	const arc = JSON.parse(original);
	const toml = read(wrangler);
	const section = toml.split(/(?=^\[)/m).find((part) => part.startsWith('[vars]'));
	const body = section?.match(/^NETWORK\s*=\s*'''(.*?)'''/ms)?.[1];
	assert(body, 'Missing production NETWORK');
	const network = JSON.parse(body);
	assert(
		arc.environment === 'production' && arc.chainId === 5042 && network.id === 5042,
		'Expected Arc production'
	);
	assert(arc.cctp.domain === 26 && network.cctp.domain === 26, 'Wrong destination domain');
	assert.equal(network.sources.length, arc.sources.length, 'Inconsistent source lists');
	const existing = (id) => arc.sources.find((s) => s.chainId === id);
	for (const s of network.sources) {
		const d = existing(s.id);
		assert(
			d &&
				d.portal === s.portal &&
				d.token === s.token &&
				d.domain === s.domain &&
				d.portalSalt === portalSalt,
			'Inconsistent production source ' + s.id
		);
	}
	if (record) {
		assert(!existing(record.id), 'Source already recorded');
		assert(
			sources.some((s) => s.id === record.id),
			'Unknown source'
		);
	}
	const base = network.sources.find((s) => s.id === 8453);
	assert(base && existing(8453).portalDeployTx, 'Missing Base reference deployment');
	const candidates = [{ ...base, expectedPortal: base.portal }, ...sources];
	assert.equal(new Set(candidates.map((s) => s.id)).size, candidates.length, 'Duplicate source');
	const results = [];
	let bytecode;
	for (const source of candidates) {
		const { id, name, token, domain, expectedPortal, explorer, wallet, rpcs, factories } = source;
		if (record && id !== 8453 && id !== record.id) continue;
		const prior = existing(id);
		if (prior) {
			assert(
				prior.portalDeployTx &&
					prior.portal === expectedPortal &&
					prior.token === token &&
					prior.domain === domain,
				'Source does not match deployment ' + id
			);
		}
		assert.equal(source.wallet.chainId, '0x' + id.toString(16), 'Wrong wallet chain');
		const hash = prior?.portalDeployTx ?? record?.hash;
		const result = await check(source, messenger, clientFor(source), hash, bytecode);
		if (prior) assert.equal(result.block, prior.portalBlock, 'Recorded deployment block mismatch');
		bytecode ??= result.bytecode;
		results.push(name + ' (' + id + ') ' + expectedPortal + ' ' + result.status);
		if (!record || prior) continue;

		const worker = {
			id,
			name,
			token,
			domain,
			portal: expectedPortal,
			relay_fee: record.fee,
			explorer,
			wallet,
			rpcs,
			factories
		};
		const updated = append(network, body, worker);
		arc.sources.push({
			chainId: id,
			name,
			domain,
			token,
			portal: expectedPortal,
			portalAbi: existing(8453).portalAbi,
			portalSalt,
			portalDeployTx: hash,
			portalBlock: result.block
		});
		assert(
			read(manifest) === original && read(wrangler) === toml,
			'Configuration changed during verification'
		);
		writeFileSync(manifest, JSON.stringify(arc, null, 2) + '\n');
		try {
			writeFileSync(
				wrangler,
				toml.replace(section, () => section.replace(body, () => updated))
			);
		} catch (error) {
			writeFileSync(manifest, original);
			throw error;
		}
		results.push('Recorded in deployments/5042.json and server/wrangler.toml');
	}
	return results;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	try {
		console.log((await portals(process.argv.slice(2))).join('\n'));
	} catch (error) {
		console.error(error.shortMessage ?? error.message);
		process.exitCode = 1;
	}
}
