// The reference agent against the example app (../../node) and the fake sub3 API (../../testing/fake-sub3.mjs):
// sign-in by message, a 402 with purchase links, one x402 payment by the stock client, and the retry. Run
// `npm ci` in ../../node first (the app needs jose).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { buy, run } from '../agent.mjs';
import { app } from '../../node/server.mjs';
import { configuration } from '../../node/config.mjs';
import { startFakeSub3 } from '../../testing/fake-sub3.mjs';

const pack = (key, name, price, credits) => ({ key, kind: 'pack', name, level: 0, price, credits, active: true });

async function freePort() {
	const probe = createServer();
	await new Promise((done) => probe.listen(0, '127.0.0.1', done));
	const { port } = probe.address();
	await new Promise((done) => probe.close(done));
	return port;
}

async function fixture(t) {
	// Arc Testnet's chain id and USDC address: the stock client pays only tokens it knows.
	const sub3 = await startFakeSub3({
		product: 'acme/app',
		chainId: 5042002,
		x402: true,
		items: [pack('credits', '1000 credits', '5.00', '1000'), pack('taste', '50 credits', '0.50', '50')]
	});
	const port = await freePort();
	const url = `http://127.0.0.1:${port}`;
	const demo = app(
		configuration({
			SUB3_ENVIRONMENT: 'local',
			SUB3_PRODUCT: 'acme/app',
			SUB3_API: sub3.api,
			SUB3_SITE: sub3.site,
			APP_ORIGIN: url,
			DATABASE: ':memory:'
		})
	);
	await new Promise((done) => demo.server.listen(port, '127.0.0.1', done));
	t.after(async () => {
		await new Promise((done) => demo.server.close(done));
		await sub3.close();
	});
	return { sub3, url, agent: privateKeyToAccount(generatePrivateKey()) };
}

test('out of credits: the agent buys the pack it can afford, once, and is served', async (t) => {
	const { sub3, url, agent } = await fixture(t);
	const first = await run(url, agent, 'hello', { wait: 10 });
	assert.equal(first.result.text, 'HELLO');
	assert.deepEqual(first.result.charged, { allowance: '0', credits: '1' });
	// The $0.50 pack, not the $5 one: the agent pays at most $1 at once.
	assert.equal(first.receipt.item, 'taste');
	assert.equal(first.receipt.user, agent.address.toLowerCase());
	assert.equal(sub3.state.orders.length, 1);
	// 49 credits left: nothing more is bought.
	const second = await run(url, agent, 'again', { wait: 10 });
	assert.equal(second.result.text, 'AGAIN');
	assert.equal(second.receipt, undefined);
	assert.equal(sub3.state.orders.length, 1);
});

test('nothing within its budget: the agent stops without paying', async (t) => {
	const { sub3, url, agent } = await fixture(t);
	await assert.rejects(run(url, agent, 'hello', { maxPrice: 0.25, wait: 10 }), /nothing is offered/);
	assert.equal(sub3.state.orders.length, 0);
});

test('a payment that is still confirming is waited for, never paid again', async (t) => {
	const { sub3, url, agent } = await fixture(t);
	const user = agent.address.toLowerCase();
	const confirming = sub3.order({ user, payer: user, credits: '50', confirmed: false });
	sub3.state.orders.push(confirming);
	const waits = [];
	const done = run(url, agent, 'hello', {
		wait: 10,
		log: (line) => {
			waits.push(line);
			if (waits.length === 3) confirming.confirmed = true;
		}
	});
	assert.equal((await done).result.text, 'HELLO');
	assert.deepEqual([...new Set(waits)], ['A payment is still confirming']);
	assert.equal(sub3.state.orders.length, 1);
});

// 502: the answer was lost. 202: sub3 says the money is still on its way from another network.
for (const [status, body] of [
	[502, '{"code":"unavailable"}'],
	[202, '{"code":"crossing"}']
]) {
	test(`paid and answered ${status}: the same payment is sent again and buys one order`, async (t) => {
		const { sub3, agent } = await fixture(t);
		// In front of sub3: the first payment reaches it, and its answer is replaced.
		let payments = 0;
		const flaky = createHttpServer(async (req, res) => {
			const header = req.headers['payment-signature'];
			const answer = await fetch(sub3.api + req.url, {
				headers: header ? { 'PAYMENT-SIGNATURE': header } : {}
			});
			const first = header && ++payments === 1;
			res.writeHead(first ? status : answer.status, Object.fromEntries(answer.headers));
			res.end(first ? body : await answer.text());
		});
		await new Promise((done) => flaky.listen(0, '127.0.0.1', done));
		t.after(() => new Promise((done) => flaky.close(done)));
		const user = agent.address.toLowerCase();
		// `network` names another network to pay on; a sub3 that offers none lists what it has.
		const link = `http://127.0.0.1:${flaky.address().port}/v1/x402/acme/app/taste?user=${user}&network=84532`;
		const receipt = await buy(link, agent, 1, { wait: 10 });
		assert.equal(payments, 2);
		assert.equal(receipt.transaction, null, 'the order was already bought by the first payment');
		assert.equal(sub3.state.orders.length, 1);
		assert.equal(receipt.orderId, sub3.state.orders[0].orderId);
	});
}

test('resuming buy with a saved PAYMENT-SIGNATURE skips signing and settles the same order', async (t) => {
	const { sub3, agent } = await fixture(t);
	let savedHeader;
	const user = agent.address.toLowerCase();
	const link = `${sub3.api}/v1/x402/acme/app/taste?user=${user}&network=84532`;

	// Capture signed header on first attempt; simulate immediate timeout (maxAttempts: 0) on 202.
	let firstCalls = 0;
	const flaky = createHttpServer(async (req, res) => {
		const header = req.headers['payment-signature'];
		const answer = await fetch(sub3.api + req.url, {
			headers: header ? { 'PAYMENT-SIGNATURE': header } : {}
		});
		if (header && ++firstCalls === 1) {
			res.writeHead(202, { 'content-type': 'application/json', 'retry-after': '5' });
			res.end('{"code":"crossing","error":"on its way"}');
			return;
		}
		res.writeHead(answer.status, Object.fromEntries(answer.headers));
		res.end(await answer.text());
	});
	await new Promise((done) => flaky.listen(0, '127.0.0.1', done));
	t.after(() => new Promise((done) => flaky.close(done)));

	const flakyLink = `http://127.0.0.1:${flaky.address().port}/v1/x402/acme/app/taste?user=${user}&network=84532`;
	await assert.rejects(
		buy(flakyLink, agent, 1, {
			wait: 10,
			maxAttempts: 0,
			onSigned: (header) => {
				savedHeader = header;
			}
		}),
		(err) => {
			assert.equal(err.payment, savedHeader);
			assert.match(err.message, /do not sign a new payment/);
			return true;
		}
	);
	assert.ok(savedHeader);

	// Resuming with a non-signing account proves no new EIP-712 signature is requested.
	const noSignAccount = {
		address: agent.address,
		signTypedData: async () => {
			throw new Error('should not sign again');
		}
	};
	const receipt = await buy(flakyLink, noSignAccount, 1, { wait: 10, payment: savedHeader });
	assert.equal(sub3.state.orders.length, 1);
	assert.equal(receipt.orderId, sub3.state.orders[0].orderId);
});

test('buy reports a clear budget error when a cross-chain quote exceeds maxPrice', async (t) => {
	const { sub3, agent } = await fixture(t);
	const server = createHttpServer((_req, res) => {
		const payload = {
			x402Version: 2,
			accepts: [
				{
					scheme: 'exact',
					network: 'eip155:84532',
					asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
					amount: '1030000',
					payTo: '0x2d4DeD1b8E7B77E84C1e2F4Ee8bD2E971a597a21',
					maxTimeoutSeconds: 300,
					extra: { name: 'USDC', version: '2' }
				}
			]
		};
		res.writeHead(402, {
			'content-type': 'application/json',
			'PAYMENT-REQUIRED': Buffer.from(JSON.stringify(payload)).toString('base64')
		});
		res.end(JSON.stringify(payload));
	});
	await new Promise((done) => server.listen(0, '127.0.0.1', done));
	t.after(() => new Promise((done) => server.close(done)));

	await assert.rejects(
		buy(`http://127.0.0.1:${server.address().port}/v1/x402/acme/app/pro`, agent, 1, { wait: 10 }),
		/Quote \(\$1\.03 on eip155:84532\) exceeds maxPrice \(\$1\).*MAX_PRICE.*relay fee/
	);
	assert.equal(sub3.state.orders.length, 0);
});
