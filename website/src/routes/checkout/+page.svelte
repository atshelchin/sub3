<script lang="ts">
	// sub3.dev/checkout?product=acme/app&item=pro[&units=1][&user=0x…][&return=…] (INTERFACES.md §3.3)
	// Pays for an item from the user's wallet. Price, payee and the action (purchase, renewal, upgrade) come from the
	// chain, never from the link.
	import { onMount } from 'svelte';
	import type { Address, Hex } from 'viem';
	import ConnectWallet from '#lib/components/ConnectWallet.svelte';
	import LanguageMenu from '#lib/components/LanguageMenu.svelte';
	import Logo from '#lib/components/Logo.svelte';
	import PaymentAsset from '#lib/components/PaymentAsset.svelte';
	import SiteIdentity from '#lib/components/SiteIdentity.svelte';
	import PhoneStatus from '#lib/components/PhoneStatus.svelte';
	import { siteContext, type SiteContext } from '#lib/dapp/site.ts';
	import { forgetBrowserWallet, reconnectBrowserWallet, type WalletLink } from '#lib/dapp/link.ts';
	import { appHref } from '#lib/i18n/links.ts';
	import {
		pay,
		orderPaid,
		existingOrderId,
		orderIdFor,
		forgetOrderId,
		PaidElsewhere,
		ensureChain,
		type Step
	} from '#lib/dapp/pay.ts';
	import {
		accountOn,
		authorizationFor,
		forgetPayment,
		isKeySignature,
		paymentHeader,
		purchaseUrl,
		quoteCrossing,
		quoteDirect,
		rememberedPayment,
		rememberPayment,
		sameAccount,
		sendPayment,
		signAuthorization,
		type Crossing,
		type DirectQuote,
		type SameAccount
	} from '#lib/dapp/crossing.ts';
	import { balanceOf, getItem, membershipOf, orderOf } from '#lib/contract.ts';
	import {
		access as fetchAccess,
		ApiError,
		network,
		product as fetchProduct,
		type Access,
		type Item,
		type Network,
		siteDeclaration,
		type Product,
		type SiteDeclaration
	} from '#lib/api.ts';
	import {
		decide,
		parseUnits,
		paymentCall,
		type Action,
		type CheckoutResult
	} from '#lib/checkout.ts';
	import {
		ACTION_NAME,
		feeFlat,
		isAddress,
		longerForNoMore,
		MAX_UNITS,
		quote,
		randomBytes32,
		shortAddress
	} from '#lib/format.ts';
	import { friendly } from '#lib/errors.ts';
	import {
		date,
		money,
		number,
		rich,
		sentences,
		t,
		tokenAmount,
		type Key,
		type Params
	} from '#lib/i18n/index.ts';

	/**
	 * A message that holds an element of the page (a monospace address) at its {slot}: the text before and after it.
	 * The translation keeps the whole sentence; only the element is placed by the page.
	 */
	function around(key: Key, params: Params, slot: string): [string, string] {
		const marker = '\u0000';
		const [before, after = ''] = t(key, { ...params, [slot]: marker }).split(marker);
		return [before, after];
	}

	let site: SiteContext | undefined = $state();
	let net: Network | undefined = $state();
	let prod: Product | undefined = $state();
	let declaration: SiteDeclaration | undefined = $state();
	let merchantLogoFailed = $state(false);
	const explorerBase = $derived(net?.explorer.replace(/\/$/, '') ?? '');
	let item: Item | undefined = $state();
	let fixedUnits: number | null = $state(null);
	let units = $state(1);
	let link: WalletLink | undefined = $state();
	let balances = $state<Record<number, bigint | undefined>>({});
	let settledBalancesFor = $state('');
	let balancesFor = '';
	let balanceTick = $state(0);
	let quoteTick = $state(0);
	let refreshingBalances = $state(false);
	let copiedAddr = $state(false);
	let copiedAddrTimer: ReturnType<typeof setTimeout> | undefined;
	let userPickedNetwork = $state(false);
	let autoSelectedFor = $state('');
	let showDetails = $state(false);
	let accessState: Access | null | undefined = $state();
	let acknowledged = $state(false);
	let step: Step | 'signing' | 'crossing' | 'idle' | 'done' = $state('idle');
	let crossingSeconds = $state(0);
	// Paying with USDC on another network (INTERFACES.md §2.9): which way to pay is chosen (0: this network), what
	// it takes there, and what the paying address is on both networks.
	let chosen = $state(0);
	let lastQuote: Crossing | undefined = $state();
	let crossingIssue = $state('');
	let account: SameAccount | undefined = $state();
	let sameAddress = $state(false);
	let pending = $state(false);
	let waiting = $state(false);
	// Paying on this network with one gasless EIP-3009 signature via Sub3Router (when configured, non-upgrade).
	let lastDirectQuote: DirectQuote | undefined = $state();
	let directQuoteIssue = $state('');
	let directPending = $state(false);
	let directFallback = $state(false);
	let paid:
		| {
				action: Action;
				until?: number;
				credits?: bigint;
				tx?: Hex;
				/** Paid from another network: what was paid there in all, and where. */
				total?: bigint;
				on?: string;
				/** The transaction that sent the money from there, and that network's explorer. */
				sent?: Hex;
				sentOn?: string;
		  }
		| undefined = $state();
	const RETURN_SECONDS = 8;
	const FAUCET = 'https://faucet.circle.com';
	let returnIn = $state(0);
	let countdown: ReturnType<typeof setInterval> | undefined;
	let delivery: { context: SiteContext; result: CheckoutResult } | undefined;

	/** Hands the result back to the site, once. */
	function returnToSite() {
		clearInterval(countdown);
		const d = delivery;
		delivery = undefined;
		d?.context.deliver(d.result);
	}
	/** Someone who opens the steps of a payment is reading: the page no longer returns by itself. */
	function stayHere(event: Event) {
		if (!(event.currentTarget as HTMLDetailsElement).open) return;
		clearInterval(countdown);
		returnIn = 0;
	}
	let recoverable = $state(false);
	let error = $state('');
	let loading = $state(true);

	const params = new URLSearchParams(typeof location === 'undefined' ? '' : location.search);
	const productParam = params.get('product') ?? '';
	const itemParam = params.get('item') ?? '';
	const userParam = (params.get('user') ?? '').toLowerCase();

	onMount(async () => {
		void reconnectBrowserWallet().then((restored) => {
			if (restored && !link) void linked(restored);
		});
		try {
			if (!productParam || !itemParam) throw new Error(t('checkout.errorNoProduct'));
			if (userParam && !isAddress(userParam)) throw new Error(t('checkout.errorUserNotAddress'));
			// A checkout link also works on its own (shared, pasted): it then shows the merchant's verified domain.
			const [s, n, p] = await Promise.all([
				siteContext({ direct: true }),
				network(),
				fetchProduct(productParam)
			]);
			site = s;
			net = n;
			prod = p;
			// The product's logo comes from the opening site's own sub3.json; failure just leaves no logo. Opened
			// directly, the merchant's own verified domain stands in for the site.
			if (site.mode === 'direct') {
				const v = p.merchant.verified;
				declaration = v
					? { origin: `https://${v.domain}`, merchant: p.merchant.handle, verified: true, ...v }
					: undefined;
			} else {
				siteDeclaration(site.origin, p.merchant.handle)
					.then((d) => (declaration = d))
					.catch(() => undefined);
			}
			const wanted = itemParam.toLowerCase();
			item = p.items.find((i) => i.key === itemParam || i.itemId.toLowerCase() === wanted);
			if (!item)
				throw new Error(t('checkout.errorUnknownItem', { product: p.product, item: itemParam }));
			fixedUnits = parseUnits(params.get('units'), item.kind);
			units = fixedUnits ?? 1;
		} catch (e) {
			error = friendly(e);
		} finally {
			loading = false;
		}
	});

	const payer = $derived(link?.accounts[0]?.toLowerCase());
	const beneficiary = $derived(userParam || payer || '');
	const forSomeoneElse = $derived(!!payer && beneficiary !== payer);
	const decision = $derived(
		item && beneficiary && accessState !== undefined
			? decide(item, accessState, payer, beneficiary)
			: undefined
	);
	const action = $derived(decision && 'action' in decision ? decision.action : undefined);
	const membership = $derived(accessState?.membership ?? null);
	const currentTier = $derived(
		membership
			? prod?.items.find((i) => i.itemId.toLowerCase() === membership.tierId.toLowerCase())
			: undefined
	);
	const price = $derived(item ? BigInt(item.priceUnits) : 0n);
	// Every amount is in the token's units (Network.decimals); amounts render only once the network is loaded.
	const dec = $derived(net?.decimals ?? 6);
	const split = $derived(item && net ? quote(item.kind, price, units, dec) : undefined);
	const credits = $derived(item ? BigInt(item.credits) * BigInt(units) : 0n);
	// Other networks to pay from. An upgrade is the member's own transaction on this network, so it has none.
	const sources = $derived(net?.router && action !== 'upgrade' ? (net.sources ?? []) : []);
	const source = $derived(chosen > 0 ? sources[chosen - 1] : undefined);
	const balance = $derived(net ? balances[net.chainId] : undefined);
	const sourceBalance = $derived(source ? balances[source.chainId] : undefined);
	const crossingUrl = $derived(
		source && prod && item && payer && beneficiary
			? purchaseUrl(prod.product, item.key, {
					user: beneficiary,
					refund: payer,
					units: item.kind === 'lifetime' ? 1 : units,
					chainId: source.chainId
				})
			: ''
	);
	// Invalidate a previous choice immediately, including before the quote effect runs.
	const crossing = $derived(lastQuote?.url === crossingUrl ? lastQuote : undefined);
	const carrying = $derived(crossing && split ? crossing.amount - split.total : 0n);
	const estimatedCrossing = $derived(
		source && split ? split.total + BigInt(source.relayFee) : undefined
	);
	const payOptions = $derived(
		net
			? [
					{
						...net,
						note: sources.length ? t('checkout.noExtraFee') : undefined,
						balance: balances[net.chainId],
						sufficient:
							balances[net.chainId] !== undefined && split
								? balances[net.chainId]! >= split.total
								: undefined
					},
					...sources.map((s) => {
						const bal = balances[s.chainId];
						const needed =
							s === source && crossing
								? crossing.amount
								: split
									? split.total + BigInt(s.relayFee)
									: undefined;
						return {
							...s,
							testnet: net!.testnet,
							balance: bal,
							sufficient: bal !== undefined && needed !== undefined ? bal >= needed : undefined,
							// The configured charge is a minimum. Larger transfers can cost more.
							note:
								s === source && crossing
									? t('checkout.crossingFee', { fee: money(carrying, s.decimals) })
									: t('checkout.crossingFeeFrom', { fee: money(s.relayFee, s.decimals) })
						};
					})
				]
			: []
	);
	// A contract account pays from another network only where its address is known to be the same account on both:
	// a refund arrives on this network at the paying address. Vela's accounts have one address on every network.
	const accountBlocked = $derived(
		account === 'different' || (account === 'one-side' && link?.kind !== 'vela')
	);
	const contractAccount = $derived(
		link?.kind === 'vela' || account === 'same-contract' || account === 'one-side'
	);
	const enough = $derived(
		source
			? sourceBalance !== undefined && !!crossing && sourceBalance >= crossing.amount
			: balance !== undefined && !!split && balance >= split.total
	);
	const orderKey = $derived(
		net && prod && item && payer
			? `${net.chainId}:${net.contract}:${payer}:${prod.productId}:${item.itemId}:${beneficiary}:${units}`.toLowerCase()
			: ''
	);
	const crossingKey = $derived(source && orderKey ? `${orderKey}:${source.chainId}` : '');
	const gaslessHere = $derived(!source && !!net?.router && action !== 'upgrade' && !recoverable);
	const useGaslessHere = $derived(gaslessHere && !directFallback);
	const directUrl = $derived(
		gaslessHere && net && prod && item && payer && beneficiary
			? purchaseUrl(prod.product, item.key, {
					user: beneficiary,
					refund: payer,
					units: item.kind === 'lifetime' ? 1 : units,
					chainId: net.chainId
				})
			: ''
	);
	const directQuote = $derived(lastDirectQuote?.url === directUrl ? lastDirectQuote : undefined);
	const directKey = $derived(gaslessHere && orderKey ? `${orderKey}:direct` : '');
	const isShort = $derived(
		!!link &&
			((source && !pending && !!action && !!crossing && sourceBalance !== undefined && !enough) ||
				(!source &&
					!recoverable &&
					!(useGaslessHere && directPending) &&
					!!action &&
					balance !== undefined &&
					!enough))
	);
	const otherFunded = $derived.by(() => {
		let best: { index: number; opt: (typeof payOptions)[number] } | undefined;
		for (let i = 0; i < payOptions.length; i++) {
			if (i === chosen) continue;
			const opt = payOptions[i];
			if (!opt.sufficient || opt.balance === undefined) continue;
			if (!best || opt.balance > (best.opt.balance ?? 0n)) {
				best = { index: i, opt };
			}
		}
		return best;
	});
	const canPay = $derived(
		!!split &&
			!!link &&
			(source
				? pending ||
					(!!action &&
						!!crossing &&
						enough &&
						account !== undefined &&
						!accountBlocked &&
						(!contractAccount || sameAddress))
				: useGaslessHere
					? directPending || (!!action && !!directQuote && enough)
					: recoverable || (!!action && enough && (action !== 'upgrade' || acknowledged)))
	);
	// Not the action: a payment that went through turns a purchase into a renewal, and its retry must find the order.
	const tierChoices = $derived(item?.kind === 'tier' && fixedUnits === null ? [1, 12] : []);
	// A link can ask for 10, 11, 22… months, which cost as much as the full year or more: the year is offered.
	const fullYear = $derived(item?.kind === 'tier' ? longerForNoMore(units, MAX_UNITS) : null);
	const packChoices = $derived(item?.kind === 'pack' && fixedUnits === null ? [1, 2, 5, 10] : []);

	// The beneficiary's membership and lifetime items, from the latest block.
	$effect(() => {
		const user = beneficiary;
		const p = prod;
		if (!user || !p) return;
		accessState = undefined;
		let cancelled = false;
		fetchAccess(p.product, user, 'latest')
			.then((a) => {
				if (!cancelled) accessState = a;
			})
			.catch((e) => {
				if (!cancelled) error = friendly(e);
			});
		return () => {
			cancelled = true;
		};
	});

	// A new beneficiary, membership or action must be acknowledged again before an upgrade.
	$effect(() => {
		void beneficiary;
		void membership?.revision;
		void action;
		acknowledged = false;
	});

	// Recovery must remain available after reload even if the successful payment spent the wallet's balance.
	$effect(() => {
		const n = net;
		const who = payer as Address | undefined;
		const order = existingOrderId(orderKey);
		recoverable = false;
		if (!n || !who || !order) return;
		let cancelled = false;
		orderPaid(n, who, order)
			.then((used) => {
				if (!cancelled) recoverable = used;
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	});

	// The choice falls back to this network when the other one is no longer offered (an upgrade).
	$effect(() => {
		if (chosen > sources.length) chosen = 0;
	});

	// What paying from the chosen network takes, asked from the endpoint x402 clients use; and whether a payment
	// signed for it earlier is still waiting for its answer.
	$effect(() => {
		// Keep the amount being authorized visible until this attempt finishes.
		if (step !== 'idle') return;
		void quoteTick;
		const url = crossingUrl;
		const s = source;
		const due = split?.total;
		const key = crossingKey;
		lastQuote = undefined;
		crossingIssue = '';
		pending = !!key && !!rememberedPayment(key);
		if (!url || !s || due === undefined) return;
		let cancelled = false;
		quoteCrossing(url, s, due)
			.then((c) => {
				if (!cancelled) lastQuote = c;
			})
			.catch((e) => {
				if (!cancelled) crossingIssue = crossingMessage(e);
			});
		return () => {
			cancelled = true;
		};
	});

	// Reset fallback only when the direct order inputs change (not when returning to idle after an error).
	$effect(() => {
		void directUrl;
		directFallback = false;
	});

	// Quote a single gasless EIP-3009 payment on this network when a router is available (non-upgrade).
	$effect(() => {
		if (step !== 'idle') return;
		void quoteTick;
		const url = directUrl;
		const n = net;
		const due = split?.total;
		const key = directKey;
		lastDirectQuote = undefined;
		directQuoteIssue = '';
		directPending = !!key && !!rememberedPayment(key);
		if (!url || !n || due === undefined || directFallback) return;
		let cancelled = false;
		quoteDirect(url, n, due)
			.then((q) => {
				if (!cancelled) lastDirectQuote = q;
			})
			.catch((e) => {
				if (cancelled) return;
				if (
					!(e instanceof ApiError) ||
					e.status === 404 ||
					e.status >= 500 ||
					e.code === 'crossing_unavailable'
				) {
					directFallback = true;
				} else {
					directQuoteIssue = crossingMessage(e);
				}
			});
		return () => {
			cancelled = true;
		};
	});

	// Parallel USDC balances across this network and every offered source network.
	$effect(() => {
		const n = net;
		const srcs = sources;
		const who = payer as Address | undefined;
		void balanceTick;
		if (!n || !who) {
			balances = {};
			balancesFor = '';
			settledBalancesFor = '';
			refreshingBalances = false;
			return;
		}
		if (balancesFor !== who) {
			balances = {};
			balancesFor = who;
			settledBalancesFor = '';
		}
		let cancelled = false;
		const chains = [n, ...srcs];
		Promise.allSettled(
			chains.map((chain) =>
				balanceOf(chain, who).then((b) => {
					if (!cancelled) balances = { ...balances, [chain.chainId]: b };
				})
			)
		).then(() => {
			if (!cancelled) {
				settledBalancesFor = who;
				refreshingBalances = false;
			}
		});
		return () => {
			cancelled = true;
		};
	});

	$effect(() => {
		if (link?.kind === 'browser' && link.accounts.length === 0) switchWallet();
	});

	let previousPayer = '';
	$effect(() => {
		const who = payer ?? '';
		if (previousPayer && who && previousPayer !== who) {
			error = '';
			userPickedNetwork = false;
			copiedAddr = false;
		}
		previousPayer = who;
	});

	// Count elapsed seconds while a cross-chain payment is settling so the user knows it is actively progressing.
	$effect(() => {
		if (step !== 'crossing') {
			crossingSeconds = 0;
			return;
		}
		crossingSeconds = 0;
		const timer = setInterval(() => {
			crossingSeconds += 1;
		}, 1000);
		return () => clearInterval(timer);
	});

	// On first connect, pick any pending payment first, then Arc (0 extra fee), then the wallet's current chain,
	// and finally the cheapest funded source chain.
	$effect(() => {
		const who = payer;
		const n = net;
		const s = split;
		const l = link;
		if (!who || !n || !s || !l || step !== 'idle' || userPickedNetwork || autoSelectedFor === who)
			return;
		if (orderKey) {
			const pendingIdx = sources.findIndex(
				(src) => !!rememberedPayment(`${orderKey}:${src.chainId}`)
			);
			if (pendingIdx >= 0) {
				autoSelectedFor = who;
				chosen = pendingIdx + 1;
				return;
			}
		}
		const pendingDirect = recoverable || (orderKey && !!rememberedPayment(`${orderKey}:direct`));
		const directBal = balances[n.chainId];
		if (pendingDirect || (directBal !== undefined && directBal >= s.total)) {
			autoSelectedFor = who;
			return;
		}
		if (settledBalancesFor !== who) return;
		autoSelectedFor = who;
		const funded = sources
			.map((src, index) => ({ src, index, bal: balances[src.chainId] }))
			.filter(
				(x): x is { src: (typeof sources)[number]; index: number; bal: bigint } =>
					x.bal !== undefined && x.bal >= s.total + BigInt(x.src.relayFee)
			);
		if (!funded.length) return;
		const activeChainMatch = funded.find((x) => l.chain === `eip155:${x.src.chainId}`);
		if (activeChainMatch) {
			chosen = activeChainMatch.index + 1;
			return;
		}
		funded.sort((a, b) => {
			const feeDiff = BigInt(a.src.relayFee) - BigInt(b.src.relayFee);
			if (feeDiff !== 0n) return feeDiff < 0n ? -1 : 1;
			if (b.bal !== a.bal) return b.bal > a.bal ? 1 : -1;
			return a.index - b.index;
		});
		chosen = funded[0].index + 1;
	});

	// What the paying address is here and on the chosen source network.
	$effect(() => {
		const s = source;
		const n = net;
		const who = payer as Address | undefined;
		account = undefined;
		sameAddress = false;
		if (!s || !n || !who) return;
		let cancelled = false;
		accountOn(n, s, who)
			.then((a) => {
				if (!cancelled) account = sameAccount(a);
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	});

	/** Why paying via x402 did not go through, for the person. */
	function crossingMessage(e: unknown): string {
		const from = source?.name ?? net?.name ?? t('checkout.crossingFallbackHere');
		const here = net?.name ?? t('checkout.crossingFallbackHere');
		if (!(e instanceof ApiError)) return friendly(e);
		const texts: Record<string, string> = {
			crossing: e.message,
			crossing_unavailable: t('checkout.crossingUnavailable', {
				from,
				here,
				symbol: net?.symbol ?? 'USDC'
			}),
			invalid_payment: t('checkout.crossingInvalidPayment', {
				from,
				symbol: (source ?? net)?.symbol ?? 'USDC'
			}),
			factory_not_allowed: t('checkout.crossingFactoryNotAllowed', { from, here }),
			refunded: source
				? t('checkout.crossingRefunded', { here })
				: t('checkout.directRefunded', { here }),
			terms_changed: t('checkout.crossingTermsChanged'),
			item_inactive: t('checkout.crossingItemInactive'),
			already_owned: t('checkout.crossingAlreadyOwned'),
			tier_mismatch: t('checkout.crossingTierMismatch'),
			settlement_failed: t('checkout.crossingSettlementFailed')
		};
		return texts[e.code] ?? friendly(e);
	}

	async function linked(l: WalletLink) {
		if (l.kind !== 'browser') forgetBrowserWallet();
		link = l;
		error = '';
	}

	function switchWallet() {
		forgetBrowserWallet();
		link = undefined;
		balances = {};
		balancesFor = '';
		settledBalancesFor = '';
		refreshingBalances = false;
		userPickedNetwork = false;
		autoSelectedFor = '';
		account = undefined;
		sameAddress = false;
		error = '';
	}

	function refreshBalances() {
		if (!net || !payer || refreshingBalances) return;
		refreshingBalances = true;
		balanceTick += 1;
	}

	async function copyPayerAddress() {
		if (!link) return;
		await navigator.clipboard.writeText(link.accounts[0]);
		copiedAddr = true;
		clearTimeout(copiedAddrTimer);
		copiedAddrTimer = setTimeout(() => (copiedAddr = false), 1500);
	}

	async function reload() {
		if (!prod || !item) return;
		const fresh = await fetchProduct(prod.product).catch(() => undefined);
		if (fresh) {
			prod = fresh;
			item = fresh.items.find((i) => i.itemId === item!.itemId) ?? item;
		}
		if (beneficiary)
			accessState = await fetchAccess(prod.product, beneficiary, 'latest').catch(() => accessState);
	}

	/**
	 * Pays with USDC on another network: the wallet signs one transfer there (no transaction, no gas), sub3 carries
	 * it across and buys the order here. One signature per payment: a signed payment without an answer is sent
	 * again as it is, never signed anew.
	 */
	async function submitCrossing() {
		if (!link || !net || !prod || !item || !site || !payer || !source) return;
		if (!pending && (!action || !crossing)) return;
		link.prepare?.();
		error = '';
		const n = net;
		const s = source;
		const p = prod;
		const it = item;
		const who = payer as Address;
		const user = beneficiary as Address;
		const count = it.kind === 'lifetime' ? 1 : units;
		const key = crossingKey;
		const context = site;
		const l = link;
		// What is paid there in all: known for a payment signed now, not for one remembered from before a reload.
		let paidThere: bigint | undefined;
		try {
			let payment = rememberedPayment(key);
			if (!payment) {
				const quoted = crossing;
				if (!quoted || pending) throw new Error(t('checkout.errorOrderMismatch'));
				paidThere = quoted.amount;
				step = 'switching';
				// A wallet signs for a network only while it is on it.
				await ensureChain(l, s);
				// The same wallet, the same address there? A smart wallet can hold another account on another network.
				const there = ((await l.request('eth_accounts').catch(() => [])) as string[]).map((a) =>
					a.toLowerCase()
				);
				if (there.length && !there.includes(who))
					throw new Error(
						t('checkout.errorOtherAddress', {
							from: s.name,
							address: shortAddress(there[0]),
							symbol: n.symbol,
							here: n.name
						})
					);
				if (quoted.url !== crossingUrl || l.chain !== quoted.accepted.network)
					throw new Error(t('checkout.errorOrderMismatch'));
				step = 'signing';
				const authorization = authorizationFor(
					quoted.accepted,
					who,
					Math.floor(Date.now() / 1000),
					randomBytes32()
				);
				const signature = await signAuthorization(l, quoted.accepted, authorization);
				// A contract account's signature is taken only where the page could tell that the address is the same
				// account here, and the person confirmed it: a refund arrives at this address on this network.
				const key1 = await isKeySignature(quoted.accepted, authorization, signature);
				if (!key1 && !(l.kind === 'vela' || account === 'same-contract') && !sameAddress)
					throw new Error(t('checkout.errorSmartAccount', { here: n.name, symbol: n.symbol }));
				payment = {
					url: quoted.url,
					header: paymentHeader(quoted.accepted, authorization, signature)
				};
				rememberPayment(key, payment);
				pending = true;
			}
			step = 'crossing';
			waiting = false;
			const order = await sendPayment(payment, () => (waiting = true));
			forgetPayment(key);
			pending = false;
			if (order.user.toLowerCase() !== user || order.units !== count)
				throw new Error(t('checkout.errorOrderMismatch'));
			const done = (['purchase', 'renewal', 'upgrade'] as const).find((a) => a === order.action);
			let until: number | undefined;
			if (it.kind === 'tier') {
				const [m] = await membershipOf(n, p.productId, user);
				until = Number(m.end);
			}
			paid = {
				action: done ?? 'purchase',
				until,
				credits: BigInt(order.credits),
				tx: order.transaction ?? undefined,
				total: paidThere,
				on: s.name,
				sent: order.source?.transaction ?? undefined,
				sentOn: s.explorer?.replace(/\/$/, '')
			};
			step = 'done';
			l.close?.();
			const result: CheckoutResult = {
				type: it.kind,
				action: done ?? 'purchase',
				product: p.product,
				productId: p.productId,
				item: it.key,
				itemId: it.itemId,
				user,
				payer: order.payer,
				orderId: order.orderId,
				units: count,
				txHash: order.transaction,
				chainId: n.chainId,
				contract: n.contract
			};
			if (context.mode !== 'direct') {
				delivery = { context, result };
				returnIn = RETURN_SECONDS;
				countdown = setInterval(() => {
					returnIn -= 1;
					if (returnIn <= 0) returnToSite();
				}, 1000);
			}
		} catch (e) {
			step = 'idle';
			// A refusal ends this payment. "On its way" does not: the same payment is sent again on the next click.
			if (e instanceof ApiError && e.code !== 'crossing') {
				forgetPayment(key);
				pending = false;
			}
			error = crossingMessage(e);
			await reload();
		}
	}

	/**
	 * Pays on this network with one gasless EIP-3009 signature via Sub3Router, so buyers with exact USDC
	 * need no gas and sign once instead of approving and paying in two transactions.
	 */
	async function submitDirectGasless() {
		if (!link || !net || !prod || !item || !site || !payer) return;
		if (!directPending && (!action || !directQuote)) return;
		link.prepare?.();
		error = '';
		const n = net;
		const p = prod;
		const it = item;
		const who = payer as Address;
		const user = beneficiary as Address;
		const count = it.kind === 'lifetime' ? 1 : units;
		const key = directKey;
		const context = site;
		const l = link;
		try {
			let payment = rememberedPayment(key);
			if (!payment) {
				const quoted = directQuote;
				if (!quoted || directPending) throw new Error(t('checkout.errorOrderMismatch'));
				step = 'switching';
				await ensureChain(l, n);
				const currentAccounts = ((await l.request('eth_accounts').catch(() => [])) as string[]).map(
					(a) => a.toLowerCase()
				);
				if (currentAccounts.length && !currentAccounts.includes(who))
					throw new Error(t('checkout.errorOrderMismatch'));
				if (quoted.url !== directUrl || l.chain !== quoted.accepted.network)
					throw new Error(t('checkout.errorOrderMismatch'));
				step = 'signing';
				const authorization = authorizationFor(
					quoted.accepted,
					who,
					Math.floor(Date.now() / 1000),
					randomBytes32()
				);
				const signature = await signAuthorization(l, quoted.accepted, authorization);
				payment = {
					url: quoted.url,
					header: paymentHeader(quoted.accepted, authorization, signature)
				};
				rememberPayment(key, payment);
				directPending = true;
			}
			step = 'confirming';
			const order = await sendPayment(payment);
			forgetPayment(key);
			directPending = false;
			if (order.user.toLowerCase() !== user || order.units !== count)
				throw new Error(t('checkout.errorOrderMismatch'));
			const done = (['purchase', 'renewal', 'upgrade'] as const).find((a) => a === order.action);
			let until: number | undefined;
			if (it.kind === 'tier') {
				const [m] = await membershipOf(n, p.productId, user);
				until = Number(m.end);
			}
			paid = {
				action: done ?? 'purchase',
				until,
				credits: BigInt(order.credits),
				tx: order.transaction ?? undefined
			};
			step = 'done';
			l.close?.();
			const result: CheckoutResult = {
				type: it.kind,
				action: done ?? 'purchase',
				product: p.product,
				productId: p.productId,
				item: it.key,
				itemId: it.itemId,
				user,
				payer: order.payer,
				orderId: order.orderId,
				units: count,
				txHash: order.transaction,
				chainId: n.chainId,
				contract: n.contract
			};
			if (context.mode !== 'direct') {
				delivery = { context, result };
				returnIn = RETURN_SECONDS;
				countdown = setInterval(() => {
					returnIn -= 1;
					if (returnIn <= 0) returnToSite();
				}, 1000);
			}
		} catch (e) {
			step = 'idle';
			if (e instanceof ApiError && e.code !== 'crossing') {
				forgetPayment(key);
				directPending = false;
			}
			if (e instanceof ApiError && e.code === 'factory_not_allowed') {
				directFallback = true;
			}
			error = crossingMessage(e);
			await reload();
		}
	}

	async function submit() {
		if (step !== 'idle' || !canPay) return;
		if (source) return submitCrossing();
		if (useGaslessHere) return submitDirectGasless();
		if (!link || !net || !prod || !item || !site || !payer) return;
		if (!action && !recoverable) return;
		// A wallet in a window of its own (Vela) opens again, or comes forward, now — in the click, before any await.
		link.prepare?.();
		error = '';
		const n = net;
		const p = prod;
		const it = item;
		const who = payer as Address;
		const user = beneficiary as Address;
		const count = it.kind === 'lifetime' ? 1 : units;
		const key = orderKey;
		const context = site;
		const orderId = orderIdFor(key);
		const revision = membership ? Number(membership.revision) : undefined;
		try {
			step = 'switching';
			let hash: Hex | undefined;
			try {
				// The product page may be a few seconds old (cached): check the terms on chain before asking the wallet,
				// so that a price changed meanwhile is shown, not paid. The contract checks them again (expected*).
				const live = await getItem(n, p.productId, it.itemId);
				if (!live.active) throw new Error('ItemInactive');
				if (live.price !== BigInt(it.priceUnits) || live.credits !== BigInt(it.credits))
					throw new Error('TermsChanged');
				const call = paymentCall({
					action: action ?? 'purchase',
					item: it,
					productId: p.productId,
					units: count,
					beneficiary: user,
					orderId,
					revision
				});
				hash = await pay(link, n, {
					data: call.data,
					total: call.total,
					orderId,
					onstep: (s) => (step = s)
				});
			} catch (e) {
				if (!(e instanceof PaidElsewhere)) throw e;
			}
			step = 'confirming';
			recoverable = true;
			const o = await orderOf(n, who, orderId);
			if (
				o.paidAt === 0 ||
				o.productId.toLowerCase() !== p.productId.toLowerCase() ||
				o.itemId.toLowerCase() !== it.itemId.toLowerCase() ||
				o.beneficiary.toLowerCase() !== user ||
				o.units !== count
			)
				throw new Error(t('checkout.errorOrderMismatchChain'));
			const done = ACTION_NAME[o.action] ?? 'purchase';
			let until: number | undefined;
			if (it.kind === 'tier') {
				const [m] = await membershipOf(n, p.productId, user);
				until = Number(m.end);
			}
			paid = { action: done, until, credits: o.credits, tx: hash };
			step = 'done';
			link?.close?.();
			forgetOrderId(key);
			const result: CheckoutResult = {
				type: it.kind,
				action: done,
				product: p.product,
				productId: p.productId,
				item: it.key,
				itemId: it.itemId,
				user,
				payer: who,
				orderId,
				units: count,
				txHash: hash ?? null,
				chainId: n.chainId,
				contract: n.contract
			};
			// Let the user read the result; go back on their click or after RETURN_SECONDS. Opened directly, there
			// is no site to go back to: the result stays on the page.
			if (context.mode !== 'direct') {
				delivery = { context, result };
				returnIn = RETURN_SECONDS;
				countdown = setInterval(() => {
					returnIn -= 1;
					if (returnIn <= 0) returnToSite();
				}, 1000);
			}
		} catch (e) {
			step = 'idle';
			error = friendly(e);
			await reload();
		}
	}

	const STEPS = $derived<[string, string][]>(
		source
			? [
					['switching', t('checkout.stepNetwork')],
					['signing', t('checkout.stepSign')],
					['crossing', t('checkout.stepSend')]
				]
			: useGaslessHere
				? [
						['switching', t('checkout.stepNetwork')],
						['signing', t('checkout.stepSign')],
						['confirming', t('checkout.stepConfirm')]
					]
				: [
						['switching', t('checkout.stepNetwork')],
						['approving', t('checkout.stepApprove')],
						['paying', t('checkout.stepPay')],
						['confirming', t('checkout.stepConfirm')]
					]
	);
	const stepIndex = $derived(STEPS.findIndex(([s]) => s === step));
	const stepHint = $derived<Record<string, string>>({
		switching: t('checkout.hintSwitching'),
		approving: t('checkout.hintApproving'),
		paying: t('checkout.hintPaying'),
		confirming: t('checkout.hintConfirming'),
		signing: t('checkout.hintSigning'),
		crossing: waiting
			? t('checkout.hintCrossingWaiting', { from: source?.name ?? t('checkout.hintFallbackFrom') })
			: t('checkout.hintCrossing', {
					from: source?.name ?? t('checkout.hintFallbackFrom'),
					to: net?.name ?? 'sub3'
				})
	});
	/** What the chosen way to pay costs in all, and of it what carrying it across costs. */
	const total = $derived(source ? crossing?.amount : split?.total);
	const payLoadingReason = $derived.by(() => {
		if (!link || step !== 'idle') return undefined;
		if (decision && 'blocked' in decision) return undefined;
		if (accessState === undefined) return t('checkout.payLoading');
		if (source && !pending && !crossing && !crossingIssue) return t('checkout.payQuoting');
		if (useGaslessHere && !directPending && !directQuote && !directQuoteIssue)
			return t('checkout.payQuoting');
		if (
			source
				? !pending && sourceBalance === undefined
				: !recoverable && !(useGaslessHere && directPending) && balance === undefined
		)
			return t('checkout.payCheckingBalance');
		return undefined;
	});
	// An upgrade is paid on this network only, so its total is always known (split is, once the network is).
	const payLabel = $derived(
		(source ? pending : useGaslessHere ? directPending : recoverable)
			? t('checkout.payCheck')
			: payLoadingReason
				? payLoadingReason
				: total === undefined
					? t('checkout.pay')
					: action === 'upgrade'
						? t('checkout.payUpgrade', { amount: money(total, dec) })
						: action === 'renewal'
							? t('checkout.payRenew', { amount: money(total, dec) })
							: t('checkout.payAmount', { amount: money(total, dec) })
	);
	const accountHref = $derived.by(() => {
		const base = appHref('/account');
		if (!prod) return base;
		const sep = base.includes('?') ? '&' : '?';
		return `${base}${sep}product=${encodeURIComponent(prod.product)}`;
	});
	const merchantWebsite = $derived.by(() => {
		const raw = prod?.merchant.url?.trim() ?? '';
		try {
			const u = new URL(raw);
			return u.protocol === 'https:' ? { url: u.toString(), host: u.host } : undefined;
		} catch {
			return undefined;
		}
	});
</script>

<svelte:head><title>{t('checkout.pageTitle')}</title></svelte:head>

<main class="narrow">
	<div class="brand"><Logo size={22} /></div>

	{#if loading}
		<div class="card stack">
			<div class="skeleton" style="height:18px;width:40%"></div>
			<div class="skeleton" style="height:32px;width:70%"></div>
			<div class="skeleton" style="height:90px"></div>
		</div>
	{:else if step === 'done' && item && paid}
		<div class="card raised done">
			<div class="check" aria-hidden="true">
				<svg viewBox="0 0 24 24"
					><path
						d="M5 12.5l4.5 4.5L19 7.5"
						fill="none"
						stroke="currentColor"
						stroke-width="2.4"
						stroke-linecap="round"
						stroke-linejoin="round"
					/></svg
				>
			</div>
			<h2>
				{paid.action === 'upgrade'
					? t('checkout.doneUpgraded')
					: paid.action === 'renewal'
						? t('checkout.doneRenewed')
						: t('checkout.donePaid')}
			</h2>
			<p class="result">
				{#if item.kind === 'pack'}
					{t('checkout.doneCredits', {
						count: Number(paid.credits ?? 0n),
						credits: number(paid.credits ?? 0n)
					})}
				{:else if item.kind === 'lifetime'}
					{t('checkout.doneLifetime', { name: item.name })}
				{:else}
					{t('checkout.doneTier', { name: item.name, date: date(paid.until ?? 0) })}
				{/if}
			</p>
			{#if item.kind === 'pack'}
				<p class="muted small">{t('checkout.doneCreditsNote')}</p>
			{/if}

			<dl class="receipt small">
				{#if split}
					<div>
						<dt>{t('checkout.receiptPaid')}</dt>
						<dd>
							{#if paid.total !== undefined && paid.on}
								{t('checkout.receiptPaidOn', {
									amount: tokenAmount(paid.total, dec),
									symbol: net?.symbol ?? '',
									network: paid.on
								})}
							{:else}
								{t('checkout.receiptPaidAmount', {
									amount: tokenAmount(split.total, dec),
									symbol: net?.symbol ?? ''
								})}
							{/if}
						</dd>
					</div>
				{/if}
				{#if paid.tx && explorerBase}
					<div>
						<dt>
							{paid.on
								? t('checkout.receiptPurchaseOn', { network: net?.name ?? '' })
								: t('checkout.receiptTransaction')}
						</dt>
						<dd>
							<a
								class="address mono"
								href="{explorerBase}/tx/{paid.tx}"
								target="_blank"
								rel="external noreferrer">{shortAddress(paid.tx)} ↗</a
							>
						</dd>
					</div>
				{/if}
			</dl>
			{#if paid.on && paid.tx && paid.sent && paid.sentOn && explorerBase}
				<!-- Reading the steps is a reason to stay: the automatic return stops. -->
				<details class="steps small" ontoggle={stayHere}>
					<summary>{t('checkout.stepsSummary')}</summary>
					<ol>
						<li>
							<span>{t('checkout.stepsSent', { network: paid.on })}</span>
							<a
								class="address mono"
								href="{paid.sentOn}/tx/{paid.sent}"
								target="_blank"
								rel="external noreferrer">{shortAddress(paid.sent)} ↗</a
							>
						</li>
						<li>
							<span>{t('checkout.stepsReceived', { network: net?.name ?? '' })}</span>
							<a
								class="address mono"
								href="{explorerBase}/tx/{paid.tx}"
								target="_blank"
								rel="external noreferrer">{shortAddress(paid.tx)} ↗</a
							>
						</li>
						<li>
							<span>{t('checkout.stepsPurchased', { network: net?.name ?? '' })}</span>
							<a
								class="address mono"
								href="{explorerBase}/tx/{paid.tx}"
								target="_blank"
								rel="external noreferrer">{shortAddress(paid.tx)} ↗</a
							>
						</li>
					</ol>
					<p class="faint">{t('checkout.stepsNote')}</p>
				</details>
			{/if}

			{#if site && site.mode !== 'direct'}
				<button class="primary large block" onclick={returnToSite}
					>{t('checkout.backToSite', { host: new URL(site.origin).host })}</button
				>
				{#if returnIn > 0}
					<p class="faint small center">{t('checkout.returning', { count: returnIn })}</p>
				{/if}
			{:else if site && prod}
				<div class="direct-actions">
					<!-- eslint-disable svelte/no-navigation-without-resolve -- localized internal href via appHref() -->
					<a class="button primary large block" href={accountHref}>{t('checkout.viewPurchases')}</a>
					{#if merchantWebsite}
						<a
							class="button ghost block"
							href={merchantWebsite.url}
							target="_blank"
							rel="external noreferrer"
						>
							{t('checkout.visitMerchant', { host: merchantWebsite.host })} ↗
						</a>
					{/if}
				</div>
			{/if}
		</div>
	{:else if prod && item && site && net}
		<div class="card raised order">
			<section class="step header-step">
				<SiteIdentity
					origin={site.mode === 'direct' ? (declaration?.origin ?? '') : site.origin}
					merchant={prod.merchant.handle}
					site={declaration}
					title={prod.name || prod.product}
					compact
				/>
				<div class="item row between">
					<div>
						<strong>{item.name || item.key}</strong>
						<div class="muted small">
							{#if item.kind === 'tier'}
								{t(units === 12 ? 'checkout.tierPerMonthYearly' : 'checkout.tierPerMonth', {
									price: money(item.priceUnits, dec)
								})}
							{:else if item.kind === 'pack'}
								{t('checkout.packDetail', {
									count: Number(credits),
									credits: number(credits),
									packs: t('checkout.packCount', { count: units })
								})}
							{:else}
								{t('checkout.lifetimeDetail')}
							{/if}
						</div>
					</div>
					<div class="price">{money(split ? split.total : item.priceUnits, dec)}</div>
				</div>

				{#if tierChoices.length && step === 'idle' && !(decision && 'blocked' in decision)}
					<div class="choices two" role="radiogroup" aria-label={t('checkout.billingLabel')}>
						{#each tierChoices as n (n)}
							{@const option = quote('tier', price, n, dec)}
							<button
								role="radio"
								aria-checked={units === n}
								class:selected={units === n}
								onclick={() => (units = n)}
							>
								<span>{t('checkout.billingMonths', { count: n })}</span>
								<span class="small muted"
									>{n === 12
										? t('checkout.billingPriceYearly', {
												price: money(option.total, dec),
												saving: money(price * 2n, dec)
											})
										: money(option.total, dec)}</span
								>
							</button>
						{/each}
					</div>
				{:else if packChoices.length && step === 'idle'}
					<div class="choices four" role="radiogroup" aria-label={t('checkout.packsLabel')}>
						{#each packChoices as n (n)}
							<button
								role="radio"
								aria-checked={units === n}
								class:selected={units === n}
								onclick={() => (units = n)}>{t('checkout.packTimes', { count: n })}</button
							>
						{/each}
					</div>
				{/if}
				{#if fullYear && split && step === 'idle' && !(decision && 'blocked' in decision)}
					{@const year = quote('tier', price, fullYear, dec)}
					<p class="hint small">
						{year.total < split.total
							? t('checkout.fullYearLess', { count: fullYear, price: money(year.total, dec) })
							: t('checkout.fullYearSame', { count: fullYear })}
						<button class="textlink" onclick={() => (units = fullYear)}
							>{t('checkout.fullYearButton', { count: fullYear })}</button
						>
					</p>
				{/if}
				{#if action === 'renewal' && membership}
					<p class="hint small">
						{t('checkout.renewalHint', { date: date(membership.end) })}
					</p>
				{/if}
			</section>

			<section class="step payment-step">
				<h3>{t('checkout.payWith')}</h3>
				<PaymentAsset
					options={payOptions}
					bind:selected={chosen}
					disabled={step !== 'idle'}
					walletLinked={!!link}
					onpick={() => (userPickedNetwork = true)}
				/>
				{#if !source && net.router && (net.sources ?? []).length && action === 'upgrade'}
					<p class="hint small">
						{t('checkout.upgradeHereOnly', { network: net.name })}
					</p>
				{/if}
				{#if link}
					<div class="wallet-bar">
						<span class="muted">{t('checkout.walletLabel')}</span>
						{#if explorerBase}
							<a
								class="address mono"
								href="{explorerBase}/address/{link.accounts[0]}"
								target="_blank"
								rel="external noreferrer"
								title={t('checkout.walletAddressTitle', {
									address: link.accounts[0],
									network: net.name
								})}>{shortAddress(link.accounts[0])} ↗</a
							>
						{:else}
							<span class="address mono">{shortAddress(link.accounts[0])}</span>
						{/if}
						{#if step === 'idle'}
							<button type="button" class="ghost small switch-wallet" onclick={switchWallet}
								>{t('account.otherWallet')}</button
							>
						{/if}
					</div>
				{/if}
			</section>

			<section class="step checkout-footer">
				{#if split}
					<div class="total-row">
						<div class="total-left">
							<strong>{t('checkout.total')}</strong>
							<button
								type="button"
								class="details-toggle"
								aria-expanded={showDetails}
								onclick={() => (showDetails = !showDetails)}
							>
								{t('checkout.details')}
								<svg class="chev" class:open={showDetails} viewBox="0 0 12 12" aria-hidden="true"
									><path d="M3 4.5 6 7.5 9 4.5" /></svg
								>
							</button>
						</div>
						<strong class="total-value">
							{#if source}
								{#if crossing}
									{t('checkout.totalAmount', {
										amount: tokenAmount(crossing.amount, dec),
										symbol: source.symbol
									})}
								{:else if estimatedCrossing !== undefined}
									~{t('checkout.totalAmount', {
										amount: tokenAmount(estimatedCrossing, dec),
										symbol: source.symbol
									})}
								{/if}
							{:else}
								{t('checkout.totalAmount', {
									amount: tokenAmount(split.total, dec),
									symbol: net.symbol
								})}
							{/if}
						</strong>
					</div>
					{#if source || useGaslessHere}
						<p class="quiet-fact">{t('checkout.factSignature')}</p>
					{/if}
					{#if showDetails}
						<div class="details-panel">
							<dl class="split small">
								<div>
									<dt class="payee">
										{t('checkout.payeeTo')}
										{#if prod.merchant.verified && !merchantLogoFailed}
											<img
												src={prod.merchant.verified.logo}
												alt=""
												width="14"
												height="14"
												onerror={() => (merchantLogoFailed = true)}
											/>
										{/if}
										<strong>@{prod.merchant.handle}</strong>
										{#if explorerBase}
											<a
												class="address mono"
												href="{explorerBase}/address/{prod.merchant.payTo}"
												target="_blank"
												rel="external noreferrer"
												title={t('checkout.payeeAddressTitle', {
													address: prod.merchant.payTo,
													network: net.name
												})}>{shortAddress(prod.merchant.payTo)} ↗</a
											>
										{:else}
											<span class="address mono" title={prod.merchant.payTo}
												>{shortAddress(prod.merchant.payTo)}</span
											>
										{/if}
									</dt>
									<dd>{money(split.net, dec)}</dd>
								</div>
								<div>
									<dt>
										{t('checkout.feeLabel', {
											percent: number(0.01, { style: 'percent' }),
											flat: money(feeFlat(dec), dec)
										})}
									</dt>
									<dd>{money(split.fee, dec)}</dd>
								</div>
								{#if source}
									<div>
										<dt>{t('checkout.carriedLabel', { from: source.name, to: net.name })}</dt>
										<dd>
											{crossing
												? money(carrying, dec)
												: t('checkout.crossingFeeFrom', {
														fee: money(source.relayFee, source.decimals)
													})}
										</dd>
									</div>
								{/if}
								<div>
									<dt>{t('checkout.networkFee')}</dt>
									<dd>
										{source || useGaslessHere
											? t('checkout.networkFeeNone')
											: t('checkout.networkFeeWallet')}
									</dd>
								</div>
								{#if source?.explorer}
									<div>
										<dt>{t('checkout.tokenContract', { symbol: source.symbol })}</dt>
										<dd>
											<a
												class="address mono"
												href="{source.explorer.replace(/\/$/, '')}/address/{source.token}"
												target="_blank"
												rel="external noreferrer"
												title={t('checkout.tokenContractTitleOn', {
													symbol: source.symbol,
													address: source.token,
													network: source.name
												})}>{shortAddress(source.token)} ↗</a
											>
										</dd>
									</div>
								{:else if !source && net.explorer}
									<div>
										<dt>{t('checkout.tokenContract', { symbol: net.symbol })}</dt>
										<dd>
											<a
												class="address mono"
												href="{explorerBase}/address/{net.token}"
												target="_blank"
												rel="external noreferrer"
												title={t('checkout.tokenContractTitle', {
													symbol: net.symbol,
													address: net.token
												})}>{shortAddress(net.token)} ↗</a
											>
										</dd>
									</div>
								{/if}
							</dl>
							{#if source}
								<p class="details-refund">{t('checkout.factRefund', { network: net.name })}</p>
							{/if}
						</div>
					{/if}
				{/if}

				{#if decision && 'blocked' in decision}
					<div class="alerts">
						{#if decision.blocked === 'owned'}
							<p class="notice">{t('checkout.noticeOwned', { name: item.name })}</p>
						{:else if decision.blocked === 'inactive'}
							<p class="notice">{t('checkout.noticeInactive', { name: item.name })}</p>
						{:else}
							<p class="notice">
								{sentences(
									t(forSomeoneElse ? 'checkout.noticeTierOther' : 'checkout.noticeTierOwn', {
										tier: currentTier?.name ?? membership?.tier ?? '',
										date: date(decision.until)
									}),
									t(decision.higher ? 'checkout.noticeTierHigher' : 'checkout.noticeTierSwitch', {
										name: item.name,
										date: date(decision.until)
									})
								)}
							</p>
						{/if}
					</div>
				{/if}

				{#if action === 'upgrade' && membership}
					<div class="forfeit" role="alert">
						<svg class="warn-icon" viewBox="0 0 20 20" aria-hidden="true"
							><path
								d="M10 3.2 18 17H2L10 3.2Z"
								fill="none"
								stroke="currentColor"
								stroke-width="1.6"
								stroke-linejoin="round"
							/><path
								d="M10 8.2v4"
								stroke="currentColor"
								stroke-width="1.6"
								stroke-linecap="round"
							/><circle cx="10" cy="14.6" r="0.9" fill="currentColor" /></svg
						>
						<div class="forfeit-body">
							<strong
								>{t('checkout.upgradeEnds', {
									tier: currentTier?.name ?? membership.tier
								})}</strong
							>
							<p>
								{t('checkout.upgradeForfeit', {
									name: item.name,
									tier: currentTier?.name ?? membership.tier,
									date: date(membership.end)
								})}
							</p>
							<label class="ack"
								><input type="checkbox" bind:checked={acknowledged} />
								{t('checkout.upgradeAck')}</label
							>
						</div>
					</div>
				{/if}

				{#if link}
					{@const directBlockedNote =
						useGaslessHere && directQuoteIssue && !(decision && 'blocked' in decision)}
					{#if (source && crossingIssue) || directBlockedNote || (source && !pending && (accountBlocked || (contractAccount && account !== undefined))) || forSomeoneElse || isShort}
						<div class="alerts">
							{#if (source && crossingIssue) || directBlockedNote}
								<div class="quote-issue">
									<p class="small warn">
										{source && crossingIssue ? crossingIssue : directQuoteIssue}
									</p>
									<button type="button" class="ghost small" onclick={() => (quoteTick += 1)}
										>{t('dashboard.retry')}</button
									>
								</div>
							{/if}
							{#if source && !pending && accountBlocked}
								<p class="notice warn small">
									{t('checkout.smartAccountBlocked', {
										here: net.name,
										from: source.name,
										symbol: net.symbol
									})}
								</p>
							{:else if source && !pending && contractAccount && account !== undefined}
								{@const [before, after] = around(
									'checkout.sameAddressBody',
									{ from: source.name, here: net.name },
									'address'
								)}
								<div class="forfeit" role="group">
									<div class="forfeit-body">
										<strong>{t('checkout.sameAddressTitle')}</strong>
										<p>
											{before}<span class="mono">{shortAddress(link.accounts[0])}</span>{after}
										</p>
										<label class="ack"
											><input type="checkbox" bind:checked={sameAddress} />
											{t('checkout.sameAddressAck', { network: net.name })}</label
										>
									</div>
								</div>
							{/if}
							{#if forSomeoneElse}
								{@const [before, after] = around('checkout.forSomeoneElse', {}, 'address')}
								<p class="notice warn small">
									{before}<span class="mono">{shortAddress(beneficiary)}</span>{after}
								</p>
							{/if}
							{#if isShort}
								<div class="short-box" role="status">
									<p class="small warn">
										{t('checkout.notEnough', {
											symbol: source ? source.symbol : net.symbol,
											network: source ? source.name : net.name
										})}
										{#if net.testnet}
											<!-- eslint-disable-next-line svelte/no-at-html-tags -- our own message; parameters are escaped (rich) -->
											{@html rich('checkout.faucet', { url: FAUCET })}
										{:else if !otherFunded}
											{t('checkout.addFunds')}
										{/if}
									</p>
									{#if otherFunded}
										<button
											type="button"
											class="switch-funded"
											onclick={() => {
												chosen = otherFunded.index;
												userPickedNetwork = true;
											}}
										>
											{t('checkout.switchToFunded', {
												network: otherFunded.opt.name,
												balance: tokenAmount(
													otherFunded.opt.balance ?? 0n,
													otherFunded.opt.decimals ?? dec,
													{ cut: true, bare: true }
												),
												symbol: otherFunded.opt.symbol
											})}
										</button>
									{/if}
									<div class="short-actions">
										<button type="button" class="ghost small" onclick={copyPayerAddress}>
											{copiedAddr
												? t('checkout.copiedAddress')
												: t('checkout.copyAddress', { address: shortAddress(link.accounts[0]) })}
										</button>
										<button
											type="button"
											class="ghost small"
											onclick={refreshBalances}
											disabled={refreshingBalances}
										>
											{refreshingBalances
												? t('checkout.refreshingBalance')
												: t('checkout.refreshBalance')}
										</button>
									</div>
								</div>
							{/if}
						</div>
					{/if}
				{/if}

				<div class="action-area">
					{#if !link}
						<h3 class="wallet-title">{t('checkout.walletTitle')}</h3>
						<ConnectWallet origin={site.origin} purpose="pay" onlinked={linked} />
					{:else if step === 'idle'}
						<button class="primary large block" onclick={submit} disabled={!canPay}
							>{payLabel}</button
						>
					{:else}
						<ol class="progress" aria-label={t('checkout.progressLabel')}>
							{#each STEPS as [s, label], i (s)}
								<li class:done={i < stepIndex} class:now={i === stepIndex}>{label}</li>
							{/each}
						</ol>
						<p class="small muted center">{stepHint[step]}</p>
						{#if step === 'crossing'}
							<p class="small faint center bridging-reassure" role="status">
								{crossingSeconds >= 30
									? t('checkout.crossingStillWorking', { count: crossingSeconds })
									: t('checkout.crossingReassure', { count: crossingSeconds })}
							</p>
						{/if}
					{/if}
				</div>
			</section>
		</div>

		{#if step === 'idle' && site.mode !== 'direct'}
			<button
				class="ghost block cancel"
				onclick={() =>
					site?.cancel(
						decision && 'blocked' in decision && decision.blocked === 'owned'
							? 'already_owned'
							: 'cancelled'
					)}
				>{decision && 'blocked' in decision && decision.blocked === 'owned'
					? t('checkout.backToSiteOwned')
					: t('checkout.cancel')}</button
			>
		{/if}
	{/if}

	{#if error}<p class="error">{error}</p>{/if}
	{#if site}<PhoneStatus {link} origin={site.origin} onrelink={(l) => (link = l)} />{/if}
	<p class="foot small faint">
		{t('checkout.footer')}
	</p>
	<div class="lang-foot"><LanguageMenu align="center" /></div>
</main>

<style>
	.brand {
		display: flex;
		justify-content: center;
		padding: 0 0 16px;
	}
	.item {
		margin-top: 14px;
		padding-top: 14px;
		border-top: 1px solid var(--line);
	}
	.price {
		font-size: 1.75rem;
		font-weight: 600;
		letter-spacing: -0.02em;
		font-variant-numeric: tabular-nums;
	}
	.choices {
		display: grid;
		gap: 6px;
		margin-top: 12px;
	}
	.choices.two {
		grid-template-columns: 1fr 1fr;
	}
	.choices.two button {
		height: auto;
		padding: 12px 14px;
		flex-direction: column;
		align-items: flex-start;
		gap: 2px;
	}
	.choices.two button.selected {
		border-color: var(--selected) !important;
		background: var(--surface-2);
	}
	.choices.four {
		grid-template-columns: repeat(4, 1fr);
		gap: 3px;
		padding: 3px;
		background: var(--surface-2);
		border: 1px solid var(--line);
		border-radius: 10px;
	}
	.choices.four button {
		height: 30px;
		font-size: 0.85rem;
		border: 0;
		border-radius: 7px;
		background: transparent;
		color: var(--muted);
	}
	.choices.four button:hover {
		color: var(--text);
		background: transparent;
	}
	.choices.four button.selected {
		background: var(--surface);
		color: var(--text);
		font-weight: 600;
		box-shadow: 0 1px 2px rgb(0 0 0 / 0.06);
	}
	.order {
		padding: 0;
		overflow: hidden;
	}
	.step {
		padding: 16px 20px;
	}
	.step + .step {
		border-top: 1px solid var(--line);
	}
	.step h3,
	.wallet-title {
		display: flex;
		align-items: center;
		margin: 0 0 10px;
		font-size: 13px;
		font-weight: 500;
		color: var(--muted);
	}
	.wallet-bar {
		display: flex;
		align-items: center;
		gap: 8px;
		margin-top: 10px;
		font-size: 12.5px;
	}
	.switch-wallet {
		margin-left: auto;
		margin-right: -8px;
		height: 24px;
		padding: 0 8px;
		font-size: 12px;
		color: var(--muted);
		font-weight: 400;
	}
	.address {
		color: var(--faint);
		text-decoration: none;
	}
	.address:hover {
		color: var(--text);
		text-decoration: underline;
	}
	.total-row {
		display: flex;
		align-items: baseline;
		justify-content: space-between;
		gap: 12px;
	}
	.total-left {
		display: inline-flex;
		align-items: center;
		gap: 8px;
	}
	.total-value {
		font-size: 1rem;
		font-variant-numeric: tabular-nums;
		text-align: right;
	}
	.details-toggle {
		display: inline-flex;
		align-items: center;
		gap: 3px;
		height: auto;
		padding: 2px 6px;
		margin: -2px 0;
		border: 0;
		border-radius: 6px;
		background: transparent;
		font-size: 12px;
		font-weight: 400;
		color: var(--muted);
	}
	.details-toggle:hover {
		background: var(--surface-2);
		color: var(--text);
	}
	.chev {
		width: 11px;
		height: 11px;
		fill: none;
		stroke: currentColor;
		stroke-width: 1.6;
		stroke-linecap: round;
		stroke-linejoin: round;
		transition: transform 0.15s;
	}
	.chev.open {
		transform: rotate(180deg);
	}
	.quiet-fact {
		margin: 4px 0 0;
		font-size: 12px;
		color: var(--muted);
	}
	.details-panel {
		margin-top: 10px;
		padding: 12px 14px;
		border-radius: 10px;
		background: var(--surface-2);
	}
	.details-panel .split {
		margin: 0;
	}
	.details-refund {
		margin: 10px 0 0;
		padding-top: 8px;
		border-top: 1px dashed var(--line);
		font-size: 12px;
		color: var(--muted);
	}
	.alerts {
		display: grid;
		gap: 8px;
		margin-top: 12px;
	}
	.alerts > p {
		margin: 0;
	}
	.quote-issue {
		display: flex;
		align-items: flex-start;
		justify-content: space-between;
		gap: 10px;
	}
	.quote-issue p {
		margin: 0;
	}
	.quote-issue button {
		flex: none;
		height: 28px;
		padding: 0 10px;
		font-size: 12px;
	}
	.action-area {
		margin-top: 14px;
	}
	.hint {
		margin: 10px 0 0;
		color: var(--muted);
	}
	.textlink {
		display: inline;
		width: auto;
		height: auto;
		padding: 0;
		font: inherit;
		color: var(--text);
		text-decoration: underline;
		background: none;
		border: 0;
		cursor: pointer;
	}
	.payee {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 4px 6px;
	}
	/* The payee is a line in the fee list: its logo stays small (in its own colors) so it does not catch the eye. */
	.payee img {
		width: 14px;
		height: 14px;
		border-radius: 3px;
		object-fit: contain;
	}
	.payee strong {
		font-weight: 400;
		color: var(--text);
	}
	.payee .address {
		font-size: 11px;
	}
	.split {
		margin: 0;
		display: grid;
		gap: 6px;
	}
	.split div {
		display: flex;
		justify-content: space-between;
		gap: 8px;
		color: var(--muted);
	}
	.split dd {
		margin: 0;
	}
	.forfeit {
		display: flex;
		gap: 12px;
		margin-top: 12px;
		padding: 14px 16px;
		border: 1px solid color-mix(in srgb, var(--warn) 35%, var(--line));
		border-radius: 12px;
		background: color-mix(in srgb, var(--warn) 6%, var(--surface));
		font-size: 0.9rem;
	}
	.alerts > .forfeit {
		margin-top: 0;
	}
	.warn-icon {
		flex: none;
		width: 18px;
		height: 18px;
		margin-top: 2px;
		color: var(--warn);
	}
	.forfeit-body {
		display: grid;
		gap: 4px;
	}
	.forfeit p {
		margin: 0;
		color: var(--muted);
	}
	.ack {
		display: inline-flex;
		align-items: center;
		gap: 8px;
		margin-top: 6px;
		font-weight: 500;
		cursor: pointer;
	}
	.ack input {
		width: 16px;
		height: 16px;
		margin: 0;
		accent-color: var(--text);
	}
	.progress {
		list-style: none;
		padding: 0;
		margin: 4px 0 0;
		display: grid;
		grid-auto-flow: column;
		grid-auto-columns: 1fr;
		gap: 6px;
		font-size: 0.8em;
		color: var(--faint);
		text-align: center;
	}
	.progress li {
		padding-top: 10px;
		border-top: 3px solid var(--line);
	}
	.progress li.done {
		border-top-color: var(--good);
		color: var(--muted);
	}
	.progress li.now {
		position: relative;
		border-top-color: var(--text);
		color: var(--text);
		font-weight: 500;
		animation: progressPulse 1.6s ease-in-out infinite;
	}
	@keyframes progressPulse {
		0%,
		100% {
			opacity: 1;
		}
		50% {
			opacity: 0.55;
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.progress li.now {
			animation: none;
		}
	}
	.bridging-reassure {
		margin: 4px 0 0;
		font-variant-numeric: tabular-nums;
	}
	.short-box {
		display: grid;
		gap: 8px;
		padding: 12px 14px;
		border: 1px solid color-mix(in srgb, var(--warn) 35%, var(--line));
		border-radius: 12px;
		background: color-mix(in srgb, var(--warn) 6%, var(--surface));
	}
	.short-box p {
		margin: 0;
	}
	.switch-funded {
		justify-content: center;
		width: 100%;
		height: auto;
		min-height: 36px;
		padding: 8px 12px;
		border-color: var(--selected);
		background: var(--surface);
		color: var(--text);
		font-size: 0.875rem;
		font-weight: 500;
		font-variant-numeric: tabular-nums;
	}
	.switch-funded:hover {
		background: var(--surface-2);
	}
	.short-actions {
		display: flex;
		flex-wrap: wrap;
		gap: 6px;
	}
	.short-actions button {
		height: 28px;
		padding: 0 10px;
		font-size: 12px;
	}
	.center {
		text-align: center;
	}
	.cancel {
		margin-top: 8px;
		color: var(--muted);
	}
	.done {
		text-align: center;
		padding: 32px 24px 24px;
	}
	.done h2 {
		margin: 0;
	}
	.result {
		margin: 6px 0 0;
		font-size: 1.05rem;
	}
	.done .muted {
		margin: 4px 0 0;
	}
	.receipt {
		display: grid;
		gap: 8px;
		margin: 24px 0;
		padding: 14px 0 0;
		border-top: 1px solid var(--line);
		text-align: left;
	}
	.receipt div {
		display: flex;
		justify-content: space-between;
	}
	.receipt dt {
		color: var(--muted);
	}
	.receipt dd {
		margin: 0;
	}
	.steps {
		margin: -12px 0 24px;
		text-align: left;
	}
	.steps summary {
		color: var(--muted);
		cursor: pointer;
		width: fit-content;
	}
	.steps ol {
		display: grid;
		gap: 8px;
		margin: 12px 0 8px;
		padding: 0;
		list-style: none;
		counter-reset: step;
	}
	.steps li {
		display: flex;
		justify-content: space-between;
		gap: 12px;
		counter-increment: step;
	}
	.steps li span::before {
		content: counter(step) '. ';
		color: var(--muted);
	}
	.steps p {
		margin: 0;
	}
	.done .center {
		margin: 10px 0 0;
	}
	.direct-actions {
		display: grid;
		gap: 8px;
	}
	.direct-actions a {
		text-decoration: none;
	}
	.check {
		width: 52px;
		height: 52px;
		margin: 0 auto 14px;
		border-radius: 50%;
		display: grid;
		place-items: center;
		color: var(--good);
		background: color-mix(in srgb, var(--good) 12%, transparent);
	}
	.check svg {
		width: 26px;
		height: 26px;
	}
	.foot {
		text-align: center;
		margin-top: 20px;
	}
	.lang-foot {
		display: flex;
		justify-content: center;
		margin-top: 6px;
		font-size: 12px;
		opacity: 0.85;
	}
	.error {
		margin-top: 12px;
	}
</style>
