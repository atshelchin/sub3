import { expect, test, type Page, type Route } from '@playwright/test';
import type { Network, SourceNetwork } from '../../src/lib/api';
import type { Accepted } from '../../src/lib/dapp/crossing';

test.use({ locale: 'en-US', serviceWorkers: 'block' });

const site = 'http://127.0.0.1:4173';
const product = 'velawallet/support';
const item = 'support-vela-wallet';
const payer = '0x1111111111111111111111111111111111111111';

// Native USDC addresses, with fictitious portals, router, fees and merchant.
// This fixture exercises unlaunched networks without assuming a live deployment.
function source(
	chainId: number,
	name: string,
	token: SourceNetwork['token'],
	explorer: string,
	cents: number
) {
	return {
		chainId,
		name,
		token,
		explorer,
		symbol: 'USDC',
		decimals: 6,
		portal: `0x${chainId.toString(16).padStart(40, '0')}` as const,
		relayFee: String(cents * 10_000),
		addEthereumChain: null
	} satisfies SourceNetwork;
}

const sources = [
	source(
		137,
		'Polygon',
		'0x3c499c542cef5e3811e1192ce70d8cc03d5c3359',
		'https://polygonscan.com',
		4
	),
	source(
		10,
		'OP Mainnet',
		'0x0b2c639c533813f4aa9d7837caf62653d097ff85',
		'https://optimistic.etherscan.io',
		5
	),
	source(8453, 'Base', '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', 'https://basescan.org', 3),
	source(1, 'Ethereum', '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', 'https://etherscan.io', 12),
	source(
		42161,
		'Arbitrum One',
		'0xaf88d065e77c8cc2239327c5edb3a432268e5831',
		'https://arbiscan.io',
		6
	)
];

const arc = {
	chainId: 5042,
	name: 'Arc',
	symbol: 'USDC',
	decimals: 6,
	token: '0x3600000000000000000000000000000000000000',
	explorer: 'https://explorer.arc.io',
	contract: '0x2222222222222222222222222222222222222222',
	router: '0x3333333333333333333333333333333333333333',
	environment: 'production',
	testnet: false,
	confirmations: 1,
	addEthereumChain: {},
	sources
} satisfies Network;

const catalog = {
	product,
	productId: '0x' + 'ab'.repeat(32),
	name: 'Support Vela Wallet',
	merchant: { handle: 'velawallet', payTo: '0x' + '44'.repeat(20), verified: null },
	items: [
		{
			key: item,
			name: 'Support Vela Wallet',
			itemId: '0x' + 'cd'.repeat(32),
			kind: 'pack',
			active: true,
			priceUnits: '1000000',
			credits: '1'
		}
	]
};

function quote(s: SourceNetwork): Accepted {
	return {
		network: `eip155:${s.chainId}`,
		scheme: 'exact',
		asset: s.token,
		// An extra cent beyond the listed relay fee ensures checkout uses the server's quote.
		amount: String(2_010_000 + Number(s.relayFee)),
		payTo: s.portal,
		maxTimeoutSeconds: 300,
		extra: {
			name: 'USD Coin',
			version: '2',
			order: { units: 2 },
			transfer: { relayFee: s.relayFee, relayTo: arc.router, refundTo: payer }
		}
	};
}

/** Arc's own quote: the order's total and nothing on top, signed once, with no gas to pay. */
function directQuote(): Accepted {
	return {
		network: `eip155:${arc.chainId}`,
		scheme: 'exact',
		asset: arc.token,
		amount: '2000000',
		payTo: arc.router,
		maxTimeoutSeconds: 300,
		extra: { name: 'USDC', version: '2', order: { units: 2 } }
	};
}

type Rpc = { id: number; method: string; params: unknown[] };

function rpcResult(chainId: number, { id, method, params }: Rpc) {
	const network = [arc, ...sources].find((n) => n.chainId === chainId);
	if (!network) throw new Error(`Unexpected RPC network: ${chainId}`);
	if (method === 'eth_getCode') {
		expect(params[0]).toBe(payer);
		return { id, jsonrpc: '2.0', result: '0x' };
	}
	expect(method).toBe('eth_call');
	expect(params[0]).toMatchObject({
		to: network.token,
		data: '0x70a08231' + payer.slice(2).padStart(64, '0')
	});
	return { id, jsonrpc: '2.0', result: '0x' + (50_000_000).toString(16).padStart(64, '0') };
}

async function openCheckout(page: Page, invalidQuote?: 'network' | 'asset') {
	await page.addInitScript((address) => {
		const info = {
			uuid: crypto.randomUUID(),
			name: 'Read-only wallet',
			icon: '',
			rdns: 'test.wallet'
		};
		let chain = '0x13b2';
		const provider = {
			async request({ method, params }: { method: string; params: { chainId: string }[] }) {
				if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [address];
				if (method === 'eth_chainId') return chain;
				if (method === 'wallet_switchEthereumChain') {
					chain = params[0].chainId;
					return null;
				}
				// Hold the prompt open to inspect the UI, then reject it. There is no key.
				if (method === 'eth_signTypedData_v4') {
					await new Promise<void>((resolve) => {
						window.addEventListener('reject-prompt', () => resolve(), { once: true });
					});
					throw Object.assign(new Error('Rejected'), { code: 4001 });
				}
				throw new Error(`Read-only wallet refused ${method}`);
			}
		};
		window.addEventListener('eip6963:requestProvider', () => {
			window.dispatchEvent(
				new CustomEvent('eip6963:announceProvider', { detail: { info, provider } })
			);
		});
	}, payer);

	const quotes: number[] = [];
	await page.routeWebSocket('**/*', (ws) => ws.close());
	await page.route('**/*', async (route) => {
		const request = route.request();
		const { pathname, searchParams, origin } = new URL(request.url());
		if (!pathname.startsWith('/v1/')) {
			return origin === site ? route.continue() : route.abort();
		}
		const rpc = pathname.match(/^\/v1\/rpc\/(\d+)$/);
		if (rpc) {
			const body: Rpc | Rpc[] = request.postDataJSON();
			const result = (call: Rpc) => rpcResult(Number(rpc[1]), call);
			return route.fulfill({ json: Array.isArray(body) ? body.map(result) : result(body) });
		}
		expect(request.method()).toBe('GET');
		if (pathname === '/v1/network') return route.fulfill({ json: arc });
		if (pathname === `/v1/products/${product}`) return route.fulfill({ json: catalog });
		if (pathname === '/v1/access') {
			expect(searchParams.get('user')).toBe(payer);
			return route.fulfill({ json: { membership: null, lifetime: [] } });
		}
		expect(pathname).toBe(`/v1/x402/${product}/${item}`);
		expect(request.headers()).not.toHaveProperty('payment-signature');
		const chainId = Number(searchParams.get('network'));
		expect(Object.fromEntries(searchParams)).toEqual({
			user: payer,
			refund: payer,
			units: '2',
			network: String(chainId)
		});
		quotes.push(chainId);
		if (chainId === arc.chainId)
			return route.fulfill({ status: 402, json: { x402Version: 2, accepts: [directQuote()] } });
		const s = sources.find((n) => n.chainId === chainId);
		if (!s) throw new Error(`Unknown quote network: ${chainId}`);
		const accepted = quote(s);
		if (invalidQuote === 'network') accepted.network = 'eip155:5042';
		if (invalidQuote === 'asset') accepted.asset = arc.token;
		return route.fulfill({ status: 402, json: { x402Version: 2, accepts: [accepted] } });
	});
	await page.goto(`${site}/checkout?product=${product}&item=${item}&units=2`);
	await page.getByRole('button', { name: /Read-only wallet/ }).click();
	await expect(page.getByRole('button', { name: 'Pay $2.00', exact: true })).toBeEnabled();
	return quotes;
}

/** The row that says what is paid with. Pressing it opens the list of networks. */
const paidWith = (page: Page) => page.getByRole('button', { name: /^USDC\b/ });
const networksOf = (page: Page) => page.getByRole('radiogroup', { name: 'Network' });
const radioOf = (page: Page, name: string) =>
	networksOf(page).getByRole('radio', { name: new RegExp(`^${name}\\b`) });

/** Opens the list and picks a network. Picking one closes the list. */
async function payFrom(page: Page, name: string) {
	await paidWith(page).click();
	await radioOf(page, name).click();
	await expect(networksOf(page)).toHaveCount(0);
	await expect(paidWith(page)).toContainText(name);
}

test('native USDC follows the selected network, contract and x402 total', async ({ page }) => {
	const quotes = await openCheckout(page);
	const contract = page.getByTitle(/^USDC contract /);
	await page.getByRole('button', { name: 'Details' }).click();
	await expect(paidWith(page)).toContainText(arc.name);
	await expect(paidWith(page)).toContainText('no extra fee');
	await expect(contract).toHaveAttribute('href', `${arc.explorer}/address/${arc.token}`);
	await expect(page.getByText('$2.00 USDC', { exact: true })).toBeVisible();
	// Arc is quoted too: it is paid with one signature, for the order's total.
	expect(quotes).toEqual([arc.chainId]);

	await paidWith(page).click();
	await expect(networksOf(page).getByRole('radio')).toHaveCount(6);
	await expect(radioOf(page, arc.name)).toBeChecked();
	await paidWith(page).click();

	for (const s of sources) {
		await test.step(s.name, async () => {
			const fee = Number(s.relayFee) / 1_000_000;
			await paidWith(page).click();
			await expect(radioOf(page, s.name)).toContainText(`from +$${fee.toFixed(2)}`);
			await radioOf(page, s.name).click();
			await expect(paidWith(page)).toContainText(s.name);
			await expect(contract).toHaveAttribute('href', `${s.explorer}/address/${s.token}`);
			await expect(page.getByText(`Carried from ${s.name} to Arc`)).toBeVisible();
			const total = `$${(2.01 + fee).toFixed(2)}`;
			await expect(page.getByText(`${total} USDC`, { exact: true })).toBeVisible();
			await expect(paidWith(page)).toContainText(`+$${(fee + 0.01).toFixed(2)}`);
			await expect(paidWith(page)).not.toContainText('from');
			await expect(page.getByRole('button', { name: `Pay ${total}`, exact: true })).toBeEnabled();
			await paidWith(page).click();
			await expect(networksOf(page).getByRole('radio', { checked: true })).toHaveCount(1);
			await expect(radioOf(page, s.name)).toBeChecked();
			await paidWith(page).click();
		});
	}

	await payFrom(page, arc.name);
	await expect(contract).toHaveAttribute('href', `${arc.explorer}/address/${arc.token}`);
	await expect(page.getByRole('button', { name: 'Pay $2.00', exact: true })).toBeEnabled();
	await expect(page.getByText(/^Carried from /)).toHaveCount(0);
	expect(quotes).toEqual([arc.chainId, ...sources.map((s) => s.chainId), arc.chainId]);
});

for (const mismatch of ['network', 'asset'] as const) {
	test(`a quote for a different ${mismatch} cannot enable payment`, async ({ page }) => {
		const quotes = await openCheckout(page, mismatch);
		await payFrom(page, 'Polygon');
		await expect(page.getByText(/Paying from Polygon is not available/)).toBeVisible();
		await expect(page.getByRole('button', { name: /^Pay\b/ })).toBeDisabled();
		expect(quotes).toEqual([arc.chainId, 137]);
	});
}

test('a delayed quote cannot replace the next network’s amount', async ({ page }) => {
	await openCheckout(page);
	const delayed = Promise.withResolvers<Route>();
	await page.route('**/v1/x402/**', (route) => delayed.resolve(route), { times: 1 });
	await payFrom(page, 'Polygon');
	const route = await delayed.promise;
	await expect(page.getByRole('button', { name: 'Getting quote…', exact: true })).toBeDisabled();
	await payFrom(page, 'Base');
	const pay = page.getByRole('button', { name: 'Pay $2.04', exact: true });
	await expect(pay).toBeEnabled();
	const response = page.waitForResponse(route.request().url());
	await route.fallback();
	await (await response).finished();
	await expect(page.getByText('$2.04 USDC', { exact: true })).toBeVisible();
	await expect(pay).toBeEnabled();
});

test('the amount and network stay fixed until the wallet dismisses its prompt', async ({
	page
}) => {
	await openCheckout(page);
	await payFrom(page, 'Polygon');
	const pay = page.getByRole('button', { name: 'Pay $2.05', exact: true });
	await pay.click();
	await expect(page.getByText(/Sign the payment in your wallet/)).toBeVisible();
	await expect(paidWith(page)).toBeDisabled();
	await expect(paidWith(page)).toContainText('Polygon');
	await expect(page.getByText('$2.05 USDC', { exact: true })).toBeVisible();
	await page.evaluate(() => window.dispatchEvent(new Event('reject-prompt')));
	await expect(paidWith(page)).toBeEnabled();
	await expect(paidWith(page)).toContainText('Polygon');
	await expect(pay).toBeEnabled();
});
