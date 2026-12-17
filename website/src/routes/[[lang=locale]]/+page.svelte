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
	import { PRODUCTION_SITE, SANDBOX_SITE } from '#lib/docs/sites.ts';
	import { feeFlat } from '#lib/format.ts';

	const PRODUCT = 'acme/app';
	const prompt = $derived(localPromptFor(PRODUCT));
	// The sentence around the product, so the product can be highlighted wherever the language puts it.
	const parts = $derived(prompt.split(PRODUCT));
	const FAUCET = 'https://faucet.circle.com';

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
		<h1>{t('home.heroTitle')}</h1>
		<p class="lead">{t('home.heroLead')}</p>
		<div class="row">
			<a class="button primary large" href={appHref('/dashboard')}>{t('home.getStarted')}</a>
			<a class="button large" href={demoHref()} rel="external" target="_blank"
				>{t('home.tryDemo')}</a
			>
		</div>
		<p class="demo-note small muted">{t('home.demoNote')}</p>
	</section>

	<section class="how" aria-labelledby="how">
		<h2 id="how" class="eyebrow">{t('home.howHeading')}</h2>
		<FlowDiagram />
	</section>

	<section class="minutes" aria-labelledby="minutes">
		<h2 id="minutes" class="eyebrow">{t('home.minutesHeading')}</h2>
		<ol class="timeline">
			<li>
				<span class="dot" aria-hidden="true">1</span>
				<div>
					<h3>{t('home.step1Title')}</h3>
					<p class="muted">
						{t('home.step1Text')}
						<a href={appHref('/dashboard')}>{t('home.step1Link')}</a>
					</p>
				</div>
			</li>
			<li>
				<span class="dot" aria-hidden="true">2</span>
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
				<span class="dot" aria-hidden="true">3</span>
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

	<section class="facts" aria-label={t('home.factsLabel')}>
		<ul>
			<li><strong>{t('home.factNoAccount')}</strong></li>
			<li><strong>{t('home.factNoCustody')}</strong></li>
			<li class="muted">
				<!-- eslint-disable-next-line svelte/no-at-html-tags -- our own message; parameters are escaped (rich) -->
				{@html rich('home.factFee', {
					percent: number(0.01, { style: 'percent' }),
					flat: money(feeFlat(6), 6)
				})}
			</li>
		</ul>
	</section>
</main>

<style>
	.hero {
		padding: 108px 0 116px;
		max-width: 760px;
	}
	.hero h1 {
		max-width: 15em;
		text-wrap: balance;
		line-height: 1.12;
	}
	:global(:lang(zh)) .hero h1 {
		line-height: 1.24;
		letter-spacing: -0.01em;
		text-wrap: normal;
		word-break: auto-phrase;
		max-width: 11em;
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

	section > h2.eyebrow {
		font-size: 0.78rem;
		margin-bottom: 36px;
	}

	.how {
		padding: 96px 0 112px;
		border-top: 1px solid var(--line);
	}

	.minutes {
		padding: 96px 0 112px;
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
	/* The rail between the numbers. */
	.timeline li:not(:last-child)::before {
		content: '';
		position: absolute;
		left: 13px;
		top: 32px;
		bottom: 4px;
		width: 1px;
		background: var(--line-strong);
	}
	.dot {
		flex: none;
		display: grid;
		place-items: center;
		width: 28px;
		height: 28px;
		border-radius: 50%;
		border: 1px solid var(--line-strong);
		background: var(--surface);
		font-size: 0.82rem;
		font-weight: 600;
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

	.facts {
		padding: 72px 0 88px;
		border-top: 1px solid var(--line);
	}
	.facts ul {
		display: flex;
		flex-wrap: wrap;
		gap: 14px 48px;
		margin: 0;
		padding: 0;
		list-style: none;
		font-size: 0.95rem;
	}
	.facts li {
		display: flex;
		align-items: center;
		gap: 8px;
	}
	.facts li::before {
		content: '';
		width: 5px;
		height: 5px;
		border-radius: 50%;
		background: var(--faint);
		margin-right: 2px;
	}
	.facts :global(strong) {
		font-weight: 500;
	}
	/* The fee: its amount as strong as the other facts, "per payment" muted. */
	.facts li.muted :global(strong) {
		color: var(--text);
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
		.facts {
			padding: 52px 0 60px;
		}
		.facts ul {
			flex-direction: column;
			gap: 12px;
		}
	}
</style>
