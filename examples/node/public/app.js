// The page. Shows a live SaaS playground immediately (sign in, buy a plan or credits, run the paid feature),
// with an on-demand Developer X-Ray drawer for inspecting requests, JSON responses, code and live logs. What to
// copy is in sub3.js; here, signIn, buy and receive talk to sub3's hosted pages and to the backend.
import { checkoutPath, openSub3 as openPage, readSub3Result } from './sub3.js';
import {
	GAP,
	LOCALE,
	clock,
	day,
	docsPath,
	languageMenu,
	list,
	money,
	nodes,
	number,
	offerLanguage,
	ready,
	t,
	translate,
	withLang
} from './i18n.js';

// The page's language (i18n.js), before anything is shown. sub3's pages speak it too: openSub3 adds ?lang=.
await ready;
translate();
const openSub3 = (path, options) => openPage(withLang(path), options);

const $ = (id) => document.getElementById(id);
// The app may be served under a path (demo.sub3.dev/sandbox): its API and its session belong to that path.
const BASE = location.pathname.replace(/\/[^/]*$/, '');
const SESSION = `session${BASE}`;
const ORDER_STATE = `order${BASE}`; // before/after snapshot of the latest purchase for the change banner
const DEV = `dev${BASE}`;
let token = sessionStorage.getItem(SESSION);
let config;
let account;
let busy = false;

let lastPurchase = stored(ORDER_STATE);
let devOpen = localStorage.getItem(DEV) === 'true';
let outcome = null; // the last run of the paid feature
let lastOrder = null; // the order the backend was last asked to check
let lastKey = null; // the Idempotency-Key of the last run

function stored(key) {
	try {
		return JSON.parse(sessionStorage.getItem(key)) ?? {};
	} catch {
		return {};
	}
}
const keepPurchase = () => sessionStorage.setItem(ORDER_STATE, JSON.stringify(lastPurchase));

async function api(path, body, headers = {}) {
	if (body?.order) lastOrder = body.order;
	const response = await fetch(BASE + path, {
		method: body ? 'POST' : 'GET',
		headers: {
			...(token && { Authorization: `Bearer ${token}` }),
			...(body && { 'Content-Type': 'application/json' }),
			...headers
		},
		body: body && JSON.stringify(body)
	});
	const data = await response.json().catch(() => ({}));
	if (response.status === 401) signOut(); // only a 401 signs out; a 503 keeps the session
	if (!response.ok)
		throw Object.assign(
			new Error(data.error ?? t('errors.serverAnswered', { status: response.status })),
			{
				status: response.status
			}
		);
	return data;
}

// The popup or redirect result is only a hint: the backend looks the order up and decides.
async function receive(result) {
	if (result.token) {
		token = result.token;
		sessionStorage.setItem(SESSION, token);
		account = await api('/api/refresh', {});
		return;
	}
	const order = { payer: result.payer, orderId: result.orderId };
	for (let attempt = 0; attempt < 20; attempt++) {
		account = await api('/api/refresh', { order });
		if (!account.pending) return;
		$('notice').textContent = t('notice.confirming');
		render();
		await new Promise((done) => setTimeout(done, 3000));
	}
	$('notice').textContent = t('notice.stillConfirming');
}

function signOut() {
	token = null;
	account = null;
	outcome = null;
	lastPurchase = {};
	sessionStorage.removeItem(SESSION);
	sessionStorage.removeItem(ORDER_STATE);
}

const options = () => ({ site: config.site, redirect: !$('popup').checked });

// Sign in from a click. merchant=acme lets the page show your site's logo (from its /.well-known/sub3.json).
async function signIn() {
	const handle = config.product.split('/')[0];
	await receive(await openSub3(`/login?merchant=${handle}`, options()));
}

// Buy from a click. The checkout page chooses purchase, renewal or upgrade from the chain.
async function buy(item, units) {
	const path = checkoutPath(config.product, item.key, { units, user: account.user });
	await receive(await openSub3(path, options()));
}

// From a click on an item. The account is remembered first, so that the confirmation banner can show what changed.
async function purchase(item, units) {
	await run(async () => {
		lastPurchase = { before: snapshot(account), item: item.key };
		keepPurchase();
		await buy(item, units);
		paid();
	});
}

// After receive() has handled a checkout result: the backend has looked the order up and re-read access.
function paid() {
	lastPurchase.order = lastOrder;
	lastPurchase.settled = !account.pending;
	lastPurchase.after = snapshot(account);
	lastPurchase.bought = lastPurchase.item;
	keepPurchase();
	outcome = null;
	log(t('log.checkout'), t('log.checkoutDetail', { item: nameOf(lastPurchase.item) }));
	logAccess(t('log.afterPayment'));
	if (lastPurchase.settled) notify(t('notice.paymentConfirmed', { item: nameOf(lastPurchase.item) }));
}

function signedIn() {
	log(t('log.signedIn'), t('log.signedInDetail'));
	logAccess(t('log.askedAccess'));
}

// A small element helper: el('p', 'detail', 'text', child…)
function el(tag, className, ...children) {
	const node = document.createElement(tag);
	if (className) node.className = className;
	node.append(...children.filter((c) => c !== null && c !== undefined && c !== ''));
	return node;
}

function link(text, href) {
	const a = el('a', '', text);
	a.href = href;
	return a;
}

const short = (address) => `${address.slice(0, 6)}…${address.slice(-4)}`;
const nameOf = (key) => config.items.find((item) => item.key === key)?.name ?? key;
const sells = (kind) => config.items.some((item) => item.kind === kind);
// Where this page asks sub3 to send the user back to (with redirects).
const back = () =>
	$('popup').checked ? '' : `&return=${location.origin}${location.pathname}${location.search}`;
// A request in the developer notes: the first part on one line, each further part on its own.
const showCall = (id, first, ...more) =>
	$(id).replaceChildren(el('span', '', first), ...more.map((part) => el('span', 'more', part)));
// A GET with one parameter to a line.
const showUrl = (id, url) => showCall(id, ...`GET ${url}`.split(/(?=[?&])/));

const snapshot = ({ tier, end, allowance, credits, lifetime }) => ({
	tier,
	end,
	allowance,
	credits,
	lifetime
});

// The account in the user's words, row by row: [key, value]. Plan and lifetime come from sub3 (GET /v1/access);
// the allowance left and the credits are this app's own ledger, and how much a tier gets is its own rule
// (config.mjs).
function facts(a) {
	const per = a.tier && config.rules.allowances[a.tier];
	const left = per
		? t('account.allowanceOf', { count: a.allowance, per: number(per) })
		: t('account.allowanceLeft', { count: a.allowance });
	const credits = number(a.credits);
	return [
		[
			'plan',
			a.tier
				? t('account.planUntil', { plan: nameOf(a.tier), date: day(a.end) })
				: t('account.nonePlan')
		],
		['allowance', a.tier ? left : t('account.noneAllowance')],
		[
			'credits',
			a.waiting ? t('account.creditsConfirming', { credits, count: a.waiting }) : credits
		],
		['lifetime', a.lifetime.length ? list(a.lifetime.map(nameOf)) : t('account.noneLifetime')]
	];
}

// Only the rows that mean something for this product and this user.
function relevant(key) {
	if (key === 'plan') return sells('tier') || Boolean(account.tier);
	if (key === 'allowance') return Boolean(account.tier);
	if (key === 'credits') return sells('pack') || account.credits !== '0';
	return sells('lifetime') || account.lifetime.length > 0;
}

// What a tier button does, given the current membership (the checkout page enforces the same rules):
// subscribe, renew, upgrade, or nothing until the current plan ends (after).
function tierAction(item) {
	if (!account?.tier) return 'subscribe';
	if (account.tier === item.key) return 'renew';
	const level = config.items.find((i) => i.key === account.tier)?.level ?? account.level;
	if (item.level > level) return 'upgrade';
	return 'after';
}

function buyButton(label, item, units, enabled = true, primary = false) {
	const b = el('button', primary ? 'btn primary small' : 'btn small', label);
	b.type = 'button';
	b.setAttribute('aria-describedby', `item-${item.key}`);
	b.disabled = busy || !account || !enabled;
	b.onclick = () => purchase(item, units);
	return b;
}

// One item of the product, always visible with monthly and annual options for tiers.
function itemRow(item) {
	const name = el('strong', '', item.name);
	name.id = `item-${item.key}`;
	let price = 'shop.price';
	let detail;
	let state = '';
	let buttons;
	if (item.kind === 'tier') {
		const action = tierAction(item);
		const premium = item.level >= config.rules.premiumLevel;
		price = 'shop.priceMonthly';
		detail =
			t(premium ? 'shop.tierRunsPremium' : 'shop.tierRuns', {
				count: config.rules.allowances[item.key]
			}) +
			GAP +
			t('shop.tierYear', { price: money((item.price * 10).toFixed(2)) });
		if (account?.tier === item.key) state = t('shop.yourPlan', { date: day(account.end) });
		if (action === 'after')
			buttons = [buyButton(t('shop.after', { date: day(account.end) }), item, 1, false)];
		else
			buttons = [
				buyButton(t(`shop.${action}1`), item, 1, true, action === 'subscribe'),
				buyButton(t(`shop.${action}12`), item, 12)
			];
	} else if (item.kind === 'lifetime') {
		const owned = account?.lifetime.includes(item.key);
		price = 'shop.priceOnce';
		detail = t('shop.lifetimeDetail');
		if (owned) state = t('shop.owned');
		buttons = [buyButton(t(owned ? 'shop.ownedButton' : 'shop.buy'), item, 1, !owned)];
	} else {
		// The name often says how many already ("1000 credits").
		const cost = config.rules.actionCost;
		detail = item.name.includes(item.credits)
			? t('shop.perRun', { count: cost })
			: t('shop.packDetail', { count: item.credits, cost: number(cost) });
		buttons = [buyButton(t('shop.buy'), item, 1), buyButton(t('shop.buy5'), item, 5)];
	}
	return el(
		'li',
		'item',
		name,
		el('span', 'price', ...nodes(price, { price: money(item.price) })),
		el('span', 'detail', detail),
		state && el('span', 'state', state),
		el('span', 'actions', ...buttons)
	);
}

// Which network this page is on. A deployment serving both (examples/cloudflare, SUB3_SANDBOX_PATH) lists them, and
// the name becomes a switch: each network is its own page, with its own session and ledger.
function showNetworks() {
	const label = (environment) =>
		t(['production', 'sandbox'].includes(environment) ? `network.${environment}` : 'network.local');
	if (!config.networks) {
		$('environment').textContent = label(config.environment);
		return;
	}
	$('environment').replaceChildren(
		...Object.entries(config.networks).map(([environment, path]) => {
			const a = link(label(environment), path + (LOCALE === 'en' ? '' : `?lang=${LOCALE}`));
			if (environment === config.environment) a.setAttribute('aria-current', 'page');
			return a;
		})
	);
}

function externalizeLinks(root) {
	for (const a of root.querySelectorAll('a')) {
		if (a.href.startsWith('https://')) {
			a.target = '_blank';
			a.rel = 'noreferrer';
		}
	}
}

// The parts of the page that depend only on the configuration: the network, what a visitor needs, the links.
function setUp() {
	showNetworks();
	const local = config.environment === 'local';
	const home = local ? config.site : 'https://sub3.dev';
	const faucet = 'https://faucet.circle.com';
	const sandbox =
		config.networks?.sandbox &&
		config.networks.sandbox + (LOCALE === 'en' ? '' : `?lang=${LOCALE}`);
	$('faucet-link').hidden = config.environment !== 'sandbox';
	if (config.environment === 'sandbox') {
		$('needs').append(...nodes('setup.needsSandbox', { href: faucet }));
		$('funds').append(...nodes('setup.fundsSandbox', { href: faucet }));
	} else if (config.environment === 'production') {
		$('needs').append(...nodes('setup.needsMainnet'));
		$('funds').append(...nodes('setup.fundsMainnet'));
		if (sandbox) {
			$('needs').append(GAP, ...nodes('setup.needsTrySandbox', { href: sandbox }));
			$('funds').append(GAP, ...nodes('setup.fundsSwitch', { href: sandbox }));
		}
	} else {
		$('needs').append(...nodes('setup.needsLocal'));
		$('funds').hidden = true;
	}
	externalizeLinks($('needs'));
	externalizeLinks($('funds'));
	showUrl('call-products', `${config.api}/v1/products/${config.product}`);
	$('prompt').textContent = t('next.prompt', { url: `${home}/llms.txt` });
	// sub3.dev's pages in this page's language: the guide at /ja/docs, the dashboard with ?lang=.
	const dashboard = (local ? home : 'https://sub3.dev/sandbox') + withLang('/dashboard');
	for (const [id, href] of [
		['link-dashboard', dashboard],
		['link-docs', home + docsPath()],
		['foot-docs', home + docsPath()],
		...(local
			? [
					['foot-llms', `${home}/llms.txt`],
					['link-source', `${home}/examples/node/README.md`],
					['foot-source', `${home}/examples/node/README.md`]
				]
			: [])
	])
		$(id).href = href;
}

function renderAccount() {
	const rows = account ? facts(account).filter(([key]) => relevant(key)) : [];
	$('account').replaceChildren(
		...rows.flatMap(([key, value]) => [
			el('div', 'metric', el('dt', '', t(`account.${key}`)), el('dd', '', value))
		])
	);
	$('account').hidden = !rows.length;
	let note = '';
	if (token && !account) note = t(busy ? 'page.loading' : 'account.loadFailed');
	else if (account && !rows.length) note = t('shop.nothingForSale');
	$('account-note').textContent = note;
	$('account-note').hidden = !note;
	$('refresh').textContent = t(token && !account ? 'step2.tryAgain' : 'step2.refresh');
	$('refresh').hidden = !token;
	$('refresh').disabled = busy;
	const user = account?.user ?? '0x…';
	showUrl('call-access', `${config.api}/v1/access?product=${config.product}&user=${user}`);
	$('raw').textContent = account ? JSON.stringify(account.sub3, null, 2) : '';
	$('raw').hidden = !account;
}

function renderShop() {
	$('items').replaceChildren(...config.items.map((item) => itemRow(item)));
	$('items').hidden = !config.items.length;
	const note = !config.items.length
		? t('shop.nothingForSale')
		: !account
			? t('shop.signInToBuy')
			: '';
	$('items-note').textContent = note;
	$('items-note').hidden = !note;
	// Said once for the list, as the checkout page says it again before the payment.
	$('upgrade-note').hidden = !config.items.some(
		(item) => item.kind === 'tier' && tierAction(item) === 'upgrade'
	);
	const first = config.items[0];
	$('checkout-call').hidden = !first;
	if (first) {
		const path = checkoutPath(config.product, first.key, {
			units: 1,
			user: account?.user ?? '0x…'
		});
		showUrl('call-checkout', config.site + decodeURIComponent(withLang(path)) + back());
	}
}

// What the last payment changed: the account before the checkout beside the account after it.
function renderChange() {
	const { order, settled, before } = lastPurchase;
	const after = lastPurchase.after ?? (account && snapshot(account));
	let title = '';
	let note = '';
	let rows = [];
	if (order && settled && after) {
		const was = new Map(facts(before ?? after));
		rows = facts(after).filter(([key, value]) => was.get(key) !== value);
		title = t('change.confirmed');
		note = rows.length ? '' : t('change.nothingChanged');
		rows = rows.flatMap(([key, value]) => [
			el('dt', '', t(`account.${key}`)),
			el('dd', '', el('span', 'was', `${was.get(key)} → `), value)
		]);
	} else if (order && busy) {
		title = t('change.checking');
	} else if (order) {
		title = t('change.notYet');
		note = t('change.notLost');
	}
	$('change-banner').hidden = !order;
	$('change-banner').dataset.pending = String(Boolean(order && !settled));
	$('change-title').textContent = title;
	$('change').replaceChildren(...rows);
	$('change').hidden = !rows.length;
	$('change-note').textContent = note;
	$('change-note').hidden = !note;
	$('recheck-row').hidden = !order || Boolean(settled) || busy;
	const { payer = '{payer}', orderId = '{orderId}' } = order ?? {};
	showCall('call-order', `GET ${config.api}/v1/orders/`, `${payer}/`, orderId);
	showUrl(
		'call-fresh',
		`${config.api}/v1/access?product=${config.product}&user=${account?.user ?? '0x…'}`
	);
}

function renderUse() {
	const credits = account && t('use.credits', { count: account.credits });
	$('can').textContent = !account
		? t('use.signInToRun')
		: account.tier
			? t('use.haveBoth', { runs: t('use.runsLeft', { count: account.allowance }), credits })
			: t('use.have', { what: credits });
	$('run').disabled = busy || !account;
	$('premium-rule').textContent = t(account?.premium ? 'use.unlocked' : 'use.locked');
	showCall('call-run', 'POST /api/run', `Idempotency-Key: ${lastKey ?? t('use.newId')}`);
	$('result').textContent = outcome?.text ?? outcome?.error ?? '';
	$('result').className = outcome?.error ? 'error' : '';
	$('charged').textContent = outcome?.note ?? '';
	$('charged').hidden = !outcome?.note;
	// Out of credits: offer the product's packs, if it sells any.
	const packs = outcome?.short ? config.items.filter((item) => item.kind === 'pack') : [];
	$('topup').replaceChildren(
		...packs.map((item) =>
			buyButton(t('use.buyPack', { item: item.name, price: money(item.price) }), item, 1, true, true)
		)
	);
	$('topup').hidden = !packs.length;
}

function renderDev() {
	$('dev-panel').hidden = !devOpen;
	const label = t(devOpen ? 'dev.toggleHide' : 'dev.toggle');
	$('dev-toggle').textContent = label;
	$('dev-toggle').setAttribute('aria-pressed', String(devOpen));
	$('dev-toggle-inline').textContent = label;
	$('dev-toggle-inline').setAttribute('aria-expanded', String(devOpen));
}

function render() {
	if (!config) return;
	$('main').dataset.state = 'ready';
	if (account) {
		$('who').replaceChildren(el('span', 'dot-live'), short(account.user));
		$('who').title = account.user;
	}
	$('who').hidden = !account;
	$('signout').hidden = !token;
	$('signed-out').hidden = Boolean(token);
	$('signed-in').hidden = !token;
	$('signin').disabled = busy;
	$('address').textContent = account?.user ?? t('step1.yourWallet');
	$('copy-addr').hidden = !account;
	$('faucet-link').hidden = config.environment !== 'sandbox' || !account;
	const handle = config.product.split('/')[0];
	showUrl('call-login', `${config.site}${withLang(`/login?merchant=${handle}`)}${back()}`);
	renderAccount();
	renderShop();
	renderChange();
	renderUse();
	renderDev();
}

function notify(text, kind = '') {
	$('notice').textContent = text;
	$('notice').dataset.kind = kind;
}

// What sub3's pages answer when the user backs out, in the user's words.
function explain(error) {
	if (/^cancelled$/i.test(error.message))
		return t(token ? 'errors.checkoutCancelled' : 'errors.signInCancelled');
	if (error.message === 'already_owned') return t('errors.alreadyOwned');
	if (error.message === 'The window was closed' && token) return t('errors.windowClosed');
	return say(error.message);
}

// The server's and sub3.js's English answers (app.mjs, ledger.mjs, sub3.mjs) in the page's language. Those meant
// only for developers (a request this page never sends) stay as they are.
const SAID = {
	'Sign in first': 'errors.signInFirst',
	'Sign in again': 'errors.signInAgain',
	'Invalid session': 'errors.invalidSession',
	'Could not check your session; try again': 'errors.sessionUnchecked',
	'Not enough credits: buy a pack to continue': 'errors.notEnoughCredits',
	'This action is still running': 'errors.stillRunning',
	'The action failed; nothing was charged': 'errors.actionFailed',
	'This Idempotency-Key was used for another request': 'errors.keyReused',
	'This order is not for this product and account': 'errors.notYourOrder',
	'Invalid order': 'errors.invalidOrder',
	'sub3 could not be reached; try again': 'errors.unreachable',
	'sub3 could not answer right now; try again': 'errors.busy',
	'Unexpected answer from sub3': 'errors.unexpected',
	'Unexpected receipt from sub3': 'errors.unexpectedReceipt',
	'Something went wrong': 'errors.somethingWrong',
	'The popup was blocked. Allow popups or use redirects.': 'errors.popupBlocked'
};
function say(message) {
	if (SAID[message]) return t(SAID[message]);
	const premium =
		/^The premium feature needs a tier of level (\d+) or higher, or any lifetime item$/.exec(
			message
		);
	return premium ? t('errors.premiumNeeds', { level: number(premium[1]) }) : message;
}

// The log of the developer panel: what just happened, and which piece did it.
function log(step, detail, kind = '') {
	const time = clock(new Date());
	$('log').prepend(
		el('li', kind, el('time', '', time), el('span', '', el('strong', '', step), ` ${detail}`))
	);
}

function logAccess(why) {
	const a = account?.sub3;
	if (!a) return;
	const m = a.membership;
	let state = m?.active
		? t('log.accessTier', {
				tier: m.tier,
				level: number(m.level),
				date: day(m.end),
				cycle: m.cycle?.index === undefined ? '–' : number(m.cycle.index)
			})
		: t('log.accessNone');
	if (a.lifetime.length) state = t('log.accessOwns', { state, items: a.lifetime.join(', ') });
	log('GET /v1/access', t('log.access', { why, state, credits: number(account.credits) }));
}

async function run(task) {
	if (busy) return;
	busy = true;
	notify('');
	render();
	try {
		await task();
	} catch (error) {
		notify(explain(error), 'error');
		log(t('log.error'), say(error.message), 'error');
	} finally {
		busy = false;
		render();
	}
}

async function copyAddress(button, resetText) {
	if (!account?.user) return;
	try {
		await navigator.clipboard.writeText(account.user);
		button.textContent = t('setup.copiedAddress');
		setTimeout(resetText, 1600);
	} catch {
		getSelection()?.selectAllChildren($('address'));
	}
}

function toggleDev() {
	devOpen = !devOpen;
	localStorage.setItem(DEV, String(devOpen));
	renderDev();
	if (devOpen) $('dev-panel').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

// Popup by default on desktop browsers, redirect on mobile; user preference is remembered.
const savedPopup = localStorage.getItem('popup');
const isMobile = /Android|iPhone|iPad|iPod|IEMobile/i.test(navigator.userAgent);
$('popup').checked = savedPopup === null ? !isMobile : savedPopup === 'true';
$('popup').onchange = () => {
	localStorage.setItem('popup', String($('popup').checked));
	render();
};

$('dev-toggle').onclick = toggleDev;
$('dev-toggle-inline').onclick = toggleDev;
$('who').onclick = () =>
	copyAddress($('who'), () => {
		if (account) $('who').replaceChildren(el('span', 'dot-live'), short(account.user));
	});
$('copy-addr').onclick = () =>
	copyAddress($('copy-addr'), () => {
		$('copy-addr').textContent = t('setup.copyAddress');
	});

$('signin').onclick = () =>
	run(async () => {
		await signIn();
		signedIn();
	});
$('signout').onclick = () => {
	signOut();
	notify('');
	render();
};
$('refresh').onclick = () =>
	run(async () => {
		account = await api('/api/refresh', {});
		logAccess(t('log.refreshed'));
	});
$('recheck').onclick = () =>
	run(async () => {
		await receive(lastPurchase.order);
		paid();
	});
$('feature').onsubmit = (event) => {
	event.preventDefault();
	run(async () => {
		const body = { text: $('text').value, premium: $('premium').checked, fail: $('fail').checked };
		try {
			lastKey = crypto.randomUUID();
			const result = await api('/api/run', body, { 'Idempotency-Key': lastKey });
			const fromAllowance = result.charged.allowance !== '0';
			const cost = number(config.rules.actionCost);
			outcome = {
				text: result.text,
				note: t(fromAllowance ? 'use.tookAllowance' : 'use.tookCredits', { cost })
			};
			log(t('log.ranIt'), t(fromAllowance ? 'log.ranAllowance' : 'log.ranCredits', { cost }));
		} catch (error) {
			if (!token) throw error; // a 401: signed out
			// The app's own answers: 402 out of credits, 403 not entitled, 422 the action failed (and gave back).
			const short = error.status === 402;
			outcome = { error: say(error.message), short };
			if (short && !sells('pack')) outcome.note = t('use.noPacks');
			log(
				t('log.refused'),
				t('log.refusedDetail', { status: error.status, message: say(error.message) }),
				'error'
			);
		}
		account = { ...account, ...(await api('/api/account')) };
	});
};
$('copy').onclick = async () => {
	try {
		await navigator.clipboard.writeText($('prompt').textContent);
		$('copy').textContent = t('next.copied');
	} catch {
		getSelection().selectAllChildren($('prompt')); // no clipboard access: select it for the reader to copy
		$('copy').textContent = t('next.selected');
	}
	setTimeout(() => ($('copy').textContent = t('next.copy')), 2000);
};
// Back from sub3's page by the browser's Back button: the page that left is shown again as it was.
addEventListener('pageshow', (event) => {
	if (!event.persisted) return;
	busy = false;
	render();
});

async function start() {
	config = await api('/api/config');
	setUp();
	log('GET /api/config', t('log.config', { product: config.product, count: config.items.length }));
	let result;
	let failure;
	try {
		result = readSub3Result(); // back from a redirect
	} catch (error) {
		failure = error; // the user backed out on sub3's page
	}
	const order = result && !result.token;
	if (order) {
		// Shows this order in the confirmation banner while the backend checks it.
		lastPurchase = {
			...lastPurchase,
			item: result.item ?? lastPurchase.item,
			bought: result.item ?? lastPurchase.bought,
			order: { payer: result.payer, orderId: result.orderId },
			settled: false
		};
		keepPurchase();
	}
	let received = false;
	try {
		if (result) await receive(result);
		received = Boolean(result);
	} catch (error) {
		failure = error;
	}
	// A session from before (expired, or from another network) just ends: sign in again when you want.
	if (token && !account)
		account = await api('/api/refresh', {}).catch((error) => {
			if (token) failure ??= error; // api() signed out on a 401; anything else is a real error
		});
	if (received && order) paid();
	else if (received) signedIn();
	else logAccess(t('log.askedAccess'));
	if (failure) throw failure;
}

languageMenu($('language'));
offerLanguage($('suggestion'));

await run(start);
if (!config) {
	$('loading').replaceChildren(
		...nodes('errors.couldNotStart', {
			// The message adds its own full stop.
			reason: $('notice').textContent.replace(/[.。．!！]+$/, ''),
			href: location.href
		})
	);
	$('main').dataset.state = 'loading';
} else if (lastPurchase.order) {
	$('account-card').scrollIntoView({ block: 'nearest' });
}
