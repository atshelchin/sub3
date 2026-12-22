<script lang="ts">
	import { onMount } from 'svelte';
	import { appHref, demoHref, localHref } from '#lib/i18n/links.ts';
	import { locale, money, number, rich, t, type Key } from '#lib/i18n/index.ts';
	import { structuredData } from '#lib/i18n/structured-data.ts';
	import Seo from '#lib/components/Seo.svelte';
	import SiteHeader from '#lib/components/SiteHeader.svelte';
	import FlowDiagram from '#lib/components/FlowDiagram.svelte';
	import { ENVIRONMENT } from '#lib/config.ts';
	import { localPromptFor } from '#lib/docs/prompt.ts';
	import {
		PRODUCTION_CONTRACT,
		PRODUCTION_SITE,
		SANDBOX_CONTRACT,
		SANDBOX_SITE
	} from '#lib/docs/sites.ts';
	import { CROSSING_FEE_6, feeFlat, merchantFee, minPrice, parseUsd, quote } from '#lib/format.ts';

	const PRODUCT = 'acme/app';
	const prompt = $derived(localPromptFor(PRODUCT));
	// The sentence around the product, so the product can be highlighted wherever the language puts it.
	const parts = $derived(prompt.split(PRODUCT));
	/** Where a customer can pay from besides Arc itself; every payment ends on Arc. */
	const PAY_FROM = ['Base', 'Arbitrum', 'OP', 'Polygon', 'Ethereum'];
	const FAUCET = 'https://faucet.circle.com';

	// The bill beside the heading: a price to try, split as the contract splits it (`quote`).
	let price = $state('10');
	const bill = $derived.by(() => {
		const units = parseUsd(price.replace(',', '.'), 6);
		return units !== null && units >= minPrice(6) ? quote('lifetime', units, 1, 6) : null;
	});

	// What to know before building on sub3: a short answer each, and the whole of it when the row is opened.
	const fee = $derived({
		percent: number(0.01, { style: 'percent' }),
		flat: money(feeFlat(6), 6)
	});
	const limits = $derived([
		[
			t('home.costTitle'),
			t('home.costShort', fee),
			rich('home.costText', {
				...fee,
				handle: money(merchantFee(6), 6, { whole: true }),
				min: money(CROSSING_FEE_6.min, 6),
				max: money(CROSSING_FEE_6.max, 6)
			})
		],
		[t('home.moneyTitle'), t('home.moneyShort'), rich('home.moneyText')],
		[t('home.renewTitle'), t('home.renewShort'), rich('home.renewText')],
		[
			t('home.contractTitle'),
			t('home.contractShort'),
			rich('home.contractText', {
				url: ENVIRONMENT === 'sandbox' ? SANDBOX_CONTRACT : PRODUCTION_CONTRACT
			})
		],
		[t('home.downTitle'), t('home.downShort'), rich('home.downText')]
	]);

	// Who writes the code: a tab per answer, remembered between visits.
	const TABS: readonly { id: 'agent' | 'self'; label: Key }[] = [
		{ id: 'agent', label: 'home.tabAgent' },
		{ id: 'self', label: 'home.tabSelf' }
	];
	type Tab = (typeof TABS)[number]['id'];
	const STORAGE_KEY = 'sub3:home-tab';
	let tab = $state<Tab>('agent');
	const tabs: HTMLButtonElement[] = [];

	onMount(() => {
		try {
			const saved = localStorage.getItem(STORAGE_KEY);
			if (TABS.some((option) => option.id === saved)) tab = saved as Tab;
		} catch {
			// No storage (private mode, blocked): start on the first tab.
		}
	});

	function choose(id: Tab, focus = false) {
		tab = id;
		if (focus) tabs[TABS.findIndex((option) => option.id === id)]?.focus();
		try {
			localStorage.setItem(STORAGE_KEY, id);
		} catch {
			// Not remembered; the choice still applies on this page.
		}
	}

	function keydown(event: KeyboardEvent) {
		const at = TABS.findIndex((option) => option.id === tab);
		const next =
			event.key === 'ArrowRight'
				? (at + 1) % TABS.length
				: event.key === 'ArrowLeft'
					? (at - 1 + TABS.length) % TABS.length
					: event.key === 'Home'
						? 0
						: event.key === 'End'
							? TABS.length - 1
							: -1;
		if (next < 0) return;
		event.preventDefault();
		choose(TABS[next].id, true);
	}

	let copied = $state(false);
	let sentence = $state<HTMLElement>();
	let timer: ReturnType<typeof setTimeout> | undefined;

	async function copy() {
		try {
			await navigator.clipboard.writeText(prompt);
		} catch {
			// No clipboard access: select the sentence so it can be copied by hand.
			if (sentence) getSelection()?.selectAllChildren(sentence);
			return;
		}
		copied = true;
		clearTimeout(timer);
		timer = setTimeout(() => (copied = false), 1600);
	}
</script>

<Seo
	title={t('home.metaTitle')}
	description={t('home.metaDescription')}
	path="/"
	jsonLd={structuredData(t('home.metaDescription'), t('home.offerDescription'), locale())}
/>

<main class="page">
	<SiteHeader />

	<section class="hero">
		<div class="pitch">
			<h1>{t('home.heroTitle')}</h1>
			<p class="lead">{t('home.heroLead')}</p>
			<div class="row">
				<a class="button primary large" href={appHref('/dashboard')}>{t('home.getStarted')}</a>
				<a class="button large" href={demoHref()} rel="external" target="_blank"
					>{t('home.tryDemo')}</a
				>
			</div>
			<p class="demo-note small muted">{t('home.demoNote')}</p>
		</div>

		<div class="bill">
			<h2 class="small">{t('home.billLabel')}</h2>
			<dl>
				<div>
					<dt><label for="price">{t('home.billCharge')}</label></dt>
					<dd>
						<span aria-hidden="true">$</span><input
							id="price"
							inputmode="decimal"
							autocomplete="off"
							maxlength="9"
							size={Math.max(price.length, 2)}
							aria-invalid={!bill}
							bind:value={price}
						/>
					</dd>
				</div>
				<div>
					<dt>{t('home.billFee')}</dt>
					<dd>{bill ? `− ${money(bill.fee, 6)}` : '—'}</dd>
				</div>
				<div class="sum">
					<dt>{t('home.billGet')}</dt>
					<dd aria-live="polite">{bill ? money(bill.net, 6) : '—'}</dd>
				</div>
			</dl>
		</div>
	</section>

	<section class="how" aria-labelledby="how">
		<h2 id="how">{t('home.howHeading')}</h2>
		<FlowDiagram />
		<p class="networks muted">{PAY_FROM.join(' · ')} → Arc</p>
	</section>

	<section class="minutes" aria-labelledby="minutes">
		<h2 id="minutes">{t('home.minutesHeading')}</h2>
		<ol class="timeline">
			<li>
				<span class="num" aria-hidden="true">1</span>
				<div>
					<h3>{t('home.step1Title')}</h3>
					<p class="muted">
						{t('home.step1Text')}
						<a href={appHref('/dashboard')}>{t('home.step1Link')}</a>
					</p>
				</div>
			</li>
			<li>
				<span class="num" aria-hidden="true">2</span>
				<div class="grow">
					<h3>{t('home.step2Title')}</h3>
					<div class="switch" role="tablist" aria-label={t('home.tabsLabel')}>
						{#each TABS as option, i (option.id)}
							<button
								type="button"
								role="tab"
								id="tab-{option.id}"
								aria-selected={tab === option.id}
								aria-controls="panel-{option.id}"
								tabindex={tab === option.id ? 0 : -1}
								bind:this={tabs[i]}
								onclick={() => choose(option.id)}
								onkeydown={keydown}>{t(option.label)}</button
							>
						{/each}
					</div>
					<div
						role="tabpanel"
						id="panel-agent"
						aria-labelledby="tab-agent"
						hidden={tab !== 'agent'}
					>
						<div class="prompt">
							<p class="sentence" bind:this={sentence}>
								{#each parts as part, i (i)}{#if i > 0}<span class="v">{PRODUCT}</span
										>{/if}{part}{/each}
							</p>
							<button class="copy" onclick={copy} aria-live="polite">
								{copied ? t('home.copied') : t('home.copy')}
							</button>
						</div>
						<!-- eslint-disable-next-line svelte/no-at-html-tags -- our own message; parameters are escaped (rich) -->
						<p class="small muted hint">{@html rich('home.agentHint', { product: PRODUCT })}</p>
					</div>
					<div role="tabpanel" id="panel-self" aria-labelledby="tab-self" hidden={tab !== 'self'}>
						<p class="muted">
							{t('home.selfText')}
							<a href={localHref('/docs')}>{t('home.selfLink')}</a>
						</p>
					</div>
				</div>
			</li>
			<li>
				<span class="num" aria-hidden="true">3</span>
				<div>
					<h3>{t('home.step3Title')}</h3>
					<p class="muted">{t('home.step3Text')}</p>
				</div>
			</li>
		</ol>
		<p class="small muted env">
			{#if ENVIRONMENT === 'production'}
				<!-- eslint-disable-next-line svelte/no-at-html-tags -- our own message; parameters are escaped (rich) -->
				{@html rich('home.envProduction', { url: SANDBOX_SITE })}
			{:else if ENVIRONMENT === 'sandbox'}
				<!-- eslint-disable-next-line svelte/no-at-html-tags -- our own message; parameters are escaped (rich) -->
				{@html rich('home.envSandbox', { faucet: FAUCET, url: PRODUCTION_SITE })}
			{:else}
				<!-- eslint-disable-next-line svelte/no-at-html-tags -- our own message; parameters are escaped (rich) -->
				{@html rich('home.envLocal', { faucet: FAUCET })}
			{/if}
		</p>
	</section>

	<section class="limits" aria-labelledby="limits">
		<h2 id="limits">{t('home.limitsHeading')}</h2>
		{#each limits as [title, short, text] (title)}
			<details>
				<summary>
					<strong>{title}</strong>
					<span>{short}</span>
				</summary>
				<!-- eslint-disable-next-line svelte/no-at-html-tags -- our own message; parameters are escaped (rich) -->
				<p>{@html text}</p>
			</details>
		{/each}
	</section>
</main>

<style>
	.hero {
		display: grid;
		grid-template-columns: minmax(0, 1fr) minmax(260px, 320px);
		align-items: center;
		gap: 40px 72px;
		padding: 96px 0 104px;
	}
	.hero h1 {
		max-width: 13em;
		text-wrap: balance;
		line-height: 1.12;
	}
	:global(:lang(zh)) .hero h1 {
		line-height: 1.24;
		letter-spacing: -0.01em;
		/* Break at the spaces around Latin words, never inside 登录 or 钱包. */
		word-break: keep-all;
		overflow-wrap: anywhere;
		max-width: 12.6em;
	}
	.demo-note {
		margin: 18px 0 0;
		color: var(--faint);
	}
	.lead {
		font-size: 1.2rem;
		line-height: 1.55;
		color: var(--muted);
		margin: 22px 0 36px;
		max-width: 540px;
	}

	/* The bill: three lines and a total, as on any receipt. */
	.bill {
		padding: 20px 22px 8px;
		border: 1px solid var(--line);
		border-radius: 12px;
		background: var(--surface);
	}
	.bill h2 {
		margin: 0 0 10px;
		color: var(--muted);
		font-weight: 500;
		letter-spacing: 0;
	}
	.bill dl {
		margin: 0;
	}
	.bill dl > div {
		display: flex;
		align-items: baseline;
		justify-content: space-between;
		gap: 16px;
		padding: 10px 0;
		font-variant-numeric: tabular-nums;
	}
	.bill .sum {
		border-top: 1px solid var(--line-strong);
		font-size: 1.15rem;
		font-weight: 600;
	}
	.bill label {
		margin: 0;
		color: inherit;
		font: inherit;
	}
	.bill dd {
		display: flex;
		align-items: baseline;
		gap: 2px;
		margin: 0;
		white-space: nowrap;
	}
	.bill input {
		width: auto;
		min-width: 2.6em;
		max-width: 7.5em;
		height: auto;
		padding: 0 0 1px;
		border: 0;
		border-bottom: 1px dashed var(--line-strong);
		border-radius: 0;
		background: none;
		color: inherit;
		font: inherit;
		text-align: right;
		field-sizing: content;
	}
	.bill input:hover,
	.bill input:focus {
		border-bottom: 1px solid var(--text);
	}

	section > h2 {
		margin: 0 0 36px;
		font-size: 1.35rem;
		letter-spacing: -0.015em;
	}

	.how {
		padding: 72px 0 88px;
		border-top: 1px solid var(--line);
	}

	.minutes {
		padding: 72px 0 88px;
		border-top: 1px solid var(--line);
	}
	.timeline {
		list-style: none;
		margin: 0;
		padding: 0;
		max-width: 720px;
	}
	.timeline li {
		position: relative;
		display: flex;
		gap: 18px;
		padding-bottom: 44px;
	}
	.timeline li:last-child {
		padding-bottom: 0;
	}
	.num {
		flex: none;
		width: 28px;
		padding-top: 3px;
		color: var(--faint);
		font-variant-numeric: tabular-nums;
	}
	.timeline h3 {
		font-size: 1.05rem;
		margin: 3px 0 6px;
	}
	.timeline p {
		margin: 0;
	}
	.timeline a {
		color: var(--text);
		white-space: nowrap;
	}
	.grow {
		flex: 1;
		min-width: 0;
	}

	/* The two-option switch: a small segmented control. */
	.switch {
		display: inline-flex;
		gap: 2px;
		padding: 3px;
		margin: 6px 0 14px;
		border: 1px solid var(--line);
		border-radius: 10px;
		background: var(--surface-2);
	}
	.switch button {
		height: 30px;
		padding: 0 12px;
		font-size: 0.85rem;
		border: 1px solid transparent;
		border-radius: 7px;
		background: transparent;
		color: var(--muted);
	}
	.switch button:hover {
		color: var(--text);
		background: transparent;
	}
	.switch button[aria-selected='true'] {
		background: var(--tab-on, var(--surface));
		border-color: var(--line);
		color: var(--text);
		box-shadow: 0 1px 2px rgb(0 0 0 / 0.06);
	}
	/* In dark mode the surface is darker than the track, so the chosen tab is lifted instead. */
	:global(:root[data-theme='dark']) .switch {
		--tab-on: var(--line);
	}
	@media (prefers-color-scheme: dark) {
		:global(:root:not([data-theme='light'])) .switch {
			--tab-on: var(--line);
		}
	}

	.prompt {
		display: flex;
		align-items: flex-start;
		gap: 12px;
		padding: 12px 10px 12px 16px;
		border: 1px solid var(--line);
		border-radius: 12px;
		background: var(--surface);
	}
	.sentence {
		margin: 0;
		flex: 1;
		min-width: 0;
		font-family: var(--mono);
		font-size: 0.9rem;
		line-height: 1.65;
		overflow-wrap: anywhere;
	}
	.v {
		color: var(--accent);
	}
	.copy {
		flex: none;
		height: 30px;
		padding: 0 12px;
		min-width: 68px;
		font-size: 0.82rem;
	}
	.timeline .hint {
		margin-top: 10px;
	}
	.hint :global(code) {
		font-size: 0.92em;
		color: var(--text);
	}

	.env {
		margin: 48px 0 0;
		padding-left: 46px;
	}
	.env :global(a) {
		color: var(--text);
	}

	.limits {
		padding: 72px 0 96px;
		border-top: 1px solid var(--line);
	}
	.limits details {
		border-top: 1px solid var(--line);
	}
	.limits details:last-child {
		border-bottom: 1px solid var(--line);
	}
	.limits summary {
		display: grid;
		grid-template-columns: minmax(0, 220px) minmax(0, 1fr) 1em;
		align-items: baseline;
		gap: 2px 32px;
		padding: 18px 0;
		cursor: pointer;
		list-style: none;
	}
	.limits summary::-webkit-details-marker {
		display: none;
	}
	.limits summary::after {
		content: '+';
		color: var(--faint);
		text-align: right;
	}
	.limits details[open] summary::after {
		content: '−';
	}
	.limits summary strong {
		font-weight: 600;
	}
	.limits summary:hover strong {
		text-decoration: underline;
		text-underline-offset: 3px;
	}
	.limits details p {
		max-width: 620px;
		margin: 0 0 22px 252px;
		color: var(--muted);
		line-height: 1.6;
	}
	.networks {
		margin: 28px 0 0;
		text-align: center;
	}
	.limits :global(a) {
		color: var(--text);
	}

	@media (max-width: 860px) {
		.hero {
			grid-template-columns: minmax(0, 1fr);
		}
		.bill {
			max-width: 360px;
		}
	}
	@media (max-width: 640px) {
		.hero {
			padding: 60px 0 68px;
		}
		.lead {
			font-size: 1.08rem;
		}
		.how {
			padding: 60px 0 68px;
		}
		.minutes {
			padding: 60px 0 68px;
		}
		.timeline li {
			gap: 14px;
			padding-bottom: 36px;
		}
		.prompt {
			flex-direction: column;
			align-items: stretch;
			gap: 8px;
		}
		.copy {
			align-self: flex-end;
		}
		.env {
			padding-left: 0;
			margin-top: 36px;
		}
		.limits {
			padding: 52px 0 64px;
		}
		.limits summary {
			grid-template-columns: minmax(0, 1fr) 1em;
		}
		.limits summary span {
			grid-row: 2;
			color: var(--muted);
		}
		.limits details p {
			margin-left: 0;
		}
	}
</style>
