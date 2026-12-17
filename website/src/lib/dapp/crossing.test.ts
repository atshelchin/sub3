// Paying from another network: what the wallet is asked to sign, what is sent, and that a signed payment is sent
// again rather than signed anew.
import { afterEach, describe, expect, test, vi } from 'vitest';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { getAddress, type Hex } from 'viem';
import { ApiError } from '../api';
import {
	authorizationFor,
	forgetPayment,
	fundUrl,
	isKeySignature,
	paymentHeader,
	purchaseUrl,
	quoteCrossing,
	quoteDirect,
	rememberedPayment,
	rememberPayment,
	sameAccount,
	sendPayment,
	typedData,
	type Accepted
} from './crossing';

const payTo = '0x2d4DeD1b8E7B77E84C1e2F4Ee8bD2E971a597a21';
const accepted: Accepted = {
	scheme: 'exact',
	network: 'eip155:84532',
	asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
	amount: '530081',
	payTo,
	maxTimeoutSeconds: 300,
	extra: {
		name: 'USDC',
		version: '2',
		order: { kind: 3, units: 1 },
		transfer: {
			recipient: '0x6f244fe3eeab1b5d85964142e52b99c3fa7baec7',
			feeRate: 156000,
			refundTo: '0x1111111111111111111111111111111111111111',
			memoHash: `0x${'ab'.repeat(32)}`,
			relayTo: '0x6e563571637e09bcb284101ba2f799a517f0de02',
			relayFee: '30000'
		}
	}
};
const nonce = `0x${'07'.repeat(32)}` as Hex;

afterEach(() => vi.unstubAllGlobals());

test('the link names the user, the refund address, the units and the network to pay on', () => {
	const url = new URL(
		purchaseUrl('acme/app', 'pro', { user: '0xaa', refund: '0xbb', units: 12, chainId: 84532 })
	);
	expect(url.pathname.endsWith('/v1/x402/acme/app/pro')).toBe(true);
	expect(Object.fromEntries(url.searchParams)).toEqual({
		user: '0xaa',
		refund: '0xbb',
		units: '12',
		network: '84532'
	});
});

test('the wallet signs the quoted amount to the quoted address, under the token’s own domain', async () => {
	const account = privateKeyToAccount(generatePrivateKey());
	const authorization = authorizationFor(accepted, account.address, 1_800_000_000, nonce);
	expect(authorization).toEqual({
		from: account.address,
		to: getAddress(payTo),
		value: '530081',
		validAfter: '0',
		validBefore: '1800000300',
		nonce
	});
	const document = typedData(accepted, authorization);
	expect(document.domain).toEqual({
		name: 'USDC',
		version: '2',
		chainId: 84532,
		verifyingContract: accepted.asset
	});
	expect(document.primaryType).toBe('TransferWithAuthorization');
	// What a wallet returns for eth_signTypedData_v4 of that document.
	const signature = await account.signTypedData({
		domain: document.domain,
		types: { TransferWithAuthorization: document.types.TransferWithAuthorization },
		primaryType: 'TransferWithAuthorization',
		message: {
			...authorization,
			value: BigInt(authorization.value),
			validAfter: 0n,
			validBefore: BigInt(authorization.validBefore)
		}
	});
	expect(await isKeySignature(accepted, authorization, signature)).toBe(true);
	// Someone else's key, a contract account's signature, an ERC-6492 wrapper: not this address's key.
	const other = await privateKeyToAccount(generatePrivateKey()).signTypedData({
		domain: document.domain,
		types: { TransferWithAuthorization: document.types.TransferWithAuthorization },
		primaryType: 'TransferWithAuthorization',
		message: {
			...authorization,
			value: BigInt(authorization.value),
			validAfter: 0n,
			validBefore: BigInt(authorization.validBefore)
		}
	});
	expect(await isKeySignature(accepted, authorization, other)).toBe(false);
	expect(await isKeySignature(accepted, authorization, `0x${'00'.repeat(65)}`)).toBe(false);
	expect(
		await isKeySignature(accepted, authorization, `${signature}${'64'.repeat(32)}` as Hex)
	).toBe(false);

	// The payment the endpoint reads: the option as it was quoted, the transfer and its signature.
	const header = paymentHeader(accepted, authorization, signature);
	const sent = JSON.parse(
		new TextDecoder().decode(Uint8Array.from(atob(header), (c) => c.charCodeAt(0)))
	);
	expect(sent).toEqual({ x402Version: 2, accepted, payload: { authorization, signature } });
});

test('an address is the same account on both networks, or the page can tell that it is not', () => {
	expect(sameAccount({ here: '0x', there: '0x' })).toBe('key-or-new');
	expect(sameAccount({ here: '0x6080aa', there: '0x6080AA' })).toBe('same-contract');
	expect(sameAccount({ here: '0x', there: '0x6080aa' })).toBe('one-side');
	expect(sameAccount({ here: '0x6080aa', there: '0x' })).toBe('one-side');
	expect(sameAccount({ here: '0x6080aa', there: '0x6080bb' })).toBe('different');
});

describe('the endpoint', () => {
	const source = { chainId: 84532, token: accepted.asset.toLowerCase() as Hex };
	const quoteUrl = 'https://sub3.test/v1/x402/acme/app/pro';
	const answer = (status: number, body: unknown) =>
		new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

	test('a quote is the option for the chosen network; anything else is the API’s refusal', async () => {
		const arc = {
			...accepted,
			network: 'eip155:5042002',
			extra: { ...accepted.extra, transfer: undefined }
		};
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => answer(402, { accepts: [arc, accepted], code: 'payment_required' }))
		);
		const crossing = await quoteCrossing(quoteUrl, source, 500000n);
		expect(crossing.url).toBe(quoteUrl);
		expect(crossing.accepted).toEqual(accepted);
		expect(crossing.amount).toBe(530081n);
		expect(crossing.relayFee).toBe(30000n);

		// The network is not offered at the moment: only this environment's own option came back.
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => answer(402, { accepts: [arc] }))
		);
		await expect(quoteCrossing(quoteUrl, source, 500000n)).rejects.toMatchObject({
			code: 'crossing_unavailable'
		});
		vi.stubGlobal(
			'fetch',
			vi.fn(async () =>
				answer(409, { error: 'the user already owns this item', code: 'already_owned' })
			)
		);
		await expect(quoteCrossing(quoteUrl, source, 500000n)).rejects.toMatchObject({
			status: 409,
			code: 'already_owned'
		});
	});

	test.each([
		{ asset: payTo },
		{ scheme: 'other' },
		{ extra: { ...accepted.extra, transfer: undefined } },
		{ amount: '-1' }
	])('refuses an incompatible quote on the right chain: %o', async (change) => {
		vi.stubGlobal('fetch', async () => answer(402, { accepts: [{ ...accepted, ...change }] }));
		await expect(quoteCrossing(quoteUrl, source, 500000n)).rejects.toMatchObject({
			code: 'crossing_unavailable'
		});
	});

	test('the quote covers the order and relay fee', async () => {
		vi.stubGlobal('fetch', async () => answer(402, { accepts: [accepted] }));
		await expect(quoteCrossing(quoteUrl, source, 500082n)).rejects.toMatchObject({
			code: 'terms_changed'
		});
	});

	test('a payment on its way, or with a lost answer, is sent again as it is', async () => {
		vi.useFakeTimers();
		const order = { payer: '0xea3f', orderId: '0x01', user: '0xaa', action: 'purchase', units: 1 };
		const answers = [
			() => answer(202, { code: 'crossing' }),
			() => Promise.reject(new TypeError('Failed to fetch')),
			() => answer(502, { code: 'unavailable' }),
			() => answer(200, order)
		];
		const fetched = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () =>
			answers.shift()!()
		);
		vi.stubGlobal('fetch', fetched);
		let waits = 0;
		const sending = sendPayment(
			{ url: 'https://sub3.test/pay', header: 'c2lnbmVk' },
			() => waits++
		);
		await vi.runAllTimersAsync();
		expect(await sending).toEqual(order);
		expect(waits).toBe(3);
		expect(fetched).toHaveBeenCalledTimes(4);
		// Every time the same signed payment: nothing is signed again.
		for (const [url, init] of fetched.mock.calls) {
			expect(url).toBe('https://sub3.test/pay');
			expect((init.headers as Record<string, string>)['PAYMENT-SIGNATURE']).toBe('c2lnbmVk');
		}
		vi.useRealTimers();
	});

	test('a refusal is final and says why', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async () =>
				answer(402, { error: 'the order could no longer be bought', code: 'refunded' })
			)
		);
		const refused = sendPayment({ url: 'https://sub3.test/pay', header: 'c2lnbmVk' });
		await expect(refused).rejects.toBeInstanceOf(ApiError);
		await expect(
			sendPayment({ url: 'https://sub3.test/pay', header: 'c2lnbmVk' })
		).rejects.toMatchObject({ status: 402, code: 'refunded' });
	});

	test('fundUrl points to the cross-chain funding endpoint for a wallet and network', () => {
		const url = new URL(fundUrl('0x1111111111111111111111111111111111111111', 8453));
		expect(url.pathname.endsWith('/v1/x402/fund')).toBe(true);
		expect(Object.fromEntries(url.searchParams)).toEqual({
			user: '0x1111111111111111111111111111111111111111',
			network: '8453'
		});
		const gasUrl = new URL(fundUrl('0x1111111111111111111111111111111111111111', 8453, 'gas'));
		expect(Object.fromEntries(gasUrl.searchParams)).toEqual({
			user: '0x1111111111111111111111111111111111111111',
			network: '8453',
			purpose: 'gas'
		});
	});

	test('quoteDirect picks the native EIP-3009 offer and rejects mismatches or non-402 answers', async () => {
		const arcNet = { chainId: 5042002, token: accepted.asset.toLowerCase() as Hex };
		const arcOffer: Accepted = {
			...accepted,
			network: 'eip155:5042002',
			amount: '500000',
			extra: { name: 'USDC', version: '2', order: { kind: 3, units: 1 } }
		};
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => answer(402, { accepts: [accepted, arcOffer] }))
		);
		const direct = await quoteDirect(quoteUrl, arcNet, 500000n);
		expect(direct.url).toBe(quoteUrl);
		expect(direct.accepted).toEqual(arcOffer);
		expect(direct.amount).toBe(500000n);

		// Rejects when only cross-chain offers (with transfer) exist.
		vi.stubGlobal(
			'fetch',
			vi.fn(async () =>
				answer(402, { accepts: [{ ...accepted, network: 'eip155:5042002', amount: '500000' }] })
			)
		);
		await expect(quoteDirect(quoteUrl, arcNet, 500000n)).rejects.toMatchObject({
			code: 'crossing_unavailable'
		});

		// Rejects amount mismatch.
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => answer(402, { accepts: [arcOffer] }))
		);
		await expect(quoteDirect(quoteUrl, arcNet, 500001n)).rejects.toMatchObject({
			code: 'terms_changed'
		});

		// Passes through 409 API refusal.
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => answer(409, { error: 'already owned', code: 'already_owned' }))
		);
		await expect(quoteDirect(quoteUrl, arcNet, 500000n)).rejects.toMatchObject({
			status: 409,
			code: 'already_owned'
		});
	});

	test('pending payments persist in storage with a 30-minute TTL and can be forgotten', () => {
		const map = new Map<string, string>();
		vi.stubGlobal('localStorage', {
			getItem: (k: string) => map.get(k) ?? null,
			setItem: (k: string, v: string) => map.set(k, v),
			removeItem: (k: string) => map.delete(k)
		});
		vi.useFakeTimers();
		vi.setSystemTime(1_800_000_000_000);
		rememberPayment('order-1', { url: 'https://sub3.test/pay', header: 'abc' });
		expect(rememberedPayment('order-1')).toMatchObject({
			url: 'https://sub3.test/pay',
			header: 'abc'
		});

		vi.setSystemTime(1_800_000_000_000 + 31 * 60_000);
		expect(rememberedPayment('order-1')).toBeUndefined();
		expect(map.has('sub3.payment.v1.order-1')).toBe(false);

		rememberPayment('order-2', { url: 'https://sub3.test/fund', header: 'def' });
		forgetPayment('order-2');
		expect(rememberedPayment('order-2')).toBeUndefined();
		vi.useRealTimers();
	});
});
