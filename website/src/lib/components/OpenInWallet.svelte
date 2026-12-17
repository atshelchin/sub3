<script lang="ts">
	// A page that needs a wallet, open in a phone browser with none: its link is copied and pasted into the wallet
	// app's browser. `compact`: the copy alone (beside a QR code).
	import { tick } from 'svelte';
	import { t } from '#lib/i18n/index.ts';

	let {
		url,
		compact = false,
		secondary = false,
		onretry
	}: { url: string; compact?: boolean; secondary?: boolean; onretry?: () => void } = $props();
	let copied = $state(false);
	let manual = $state(false);
	let linkField: HTMLTextAreaElement | undefined = $state();

	$effect(() => {
		void url;
		copied = false;
		manual = false;
	});

	const walletApps = $derived.by(() => {
		if (compact || !url.startsWith('https://')) return [];
		const stripped = url.replace(/^https?:\/\//, '');
		const encoded = encodeURIComponent(url);
		return [
			{ name: 'MetaMask', href: `https://link.metamask.io/dapp/${stripped}` },
			{ name: 'Coinbase Wallet', href: `https://go.cb-w.com/dapp?cb_url=${encoded}` },
			{
				name: 'OKX Wallet',
				href: `https://www.okx.com/download?deeplink=${encodeURIComponent(`okx://wallet/dapp/url?dappUrl=${encoded}`)}`
			},
			{
				name: 'Trust Wallet',
				href: `https://link.trustwallet.com/open_url?coin_id=60&url=${encoded}`
			}
		];
	});

	async function selectLink() {
		manual = true;
		await tick();
		linkField?.focus();
		linkField?.select();
	}

	async function copy() {
		try {
			await navigator.clipboard.writeText(url);
			copied = true;
			manual = false;
		} catch {
			copied = false;
			await selectLink();
		}
	}
</script>

<div class="handoff" class:compact>
	{#if !compact}
		<h3>{t('wallet.openTitle')}</h3>
		<p class="muted">{t('wallet.openDetail')}</p>
	{/if}
	{#if walletApps.length}
		<div class="wallet-apps">
			{#each walletApps as app (app.name)}
				<!-- eslint-disable svelte/no-navigation-without-resolve -- external wallet app deep link -->
				<a class="wallet-app" href={app.href} rel="external noreferrer">
					<span>{app.name}</span>
					<span aria-hidden="true">↗</span>
				</a>
				<!-- eslint-enable svelte/no-navigation-without-resolve -->
			{/each}
		</div>
		<span class="small faint or-copy">{t('wallet.orCopyLink')}</span>
	{/if}
	<button class="copy" class:primary={!compact && !secondary} onclick={copy} disabled={!url}>
		<svg
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			stroke-width="1.8"
			aria-hidden="true"
		>
			{#if copied}<path d="m5 12 4 4L19 6" />
			{:else}<rect x="8" y="8" width="12" height="13" rx="2" /><path
					d="M15 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h3"
				/>{/if}
		</svg>
		{copied ? t('wallet.linkCopied') : t('wallet.copyLink')}
	</button>
	<div class="small muted" role="status" aria-live="polite">
		{#if copied}{t('wallet.copiedHint')}
		{:else if manual}{t('wallet.manualHint')}{/if}
	</div>
	{#if manual}
		<textarea
			bind:this={linkField}
			aria-label={t('wallet.linkFieldLabel')}
			readonly
			value={url}
			rows="3"
			onfocus={(event) => event.currentTarget.select()}></textarea>
	{/if}
	{#if onretry}<button class="text-action small" onclick={onretry}>{t('wallet.checkAgain')}</button
		>{/if}
</div>

<style>
	.handoff {
		display: grid;
		justify-items: center;
		gap: 12px;
		text-align: center;
		width: 100%;
		min-width: 0;
	}
	h3 {
		font-size: 1.125rem;
		margin: 0;
	}
	p {
		margin: 0;
		max-width: 34ch;
	}
	.wallet-apps {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		gap: 8px;
		width: 100%;
	}
	.wallet-app {
		display: inline-flex;
		align-items: center;
		justify-content: space-between;
		gap: 6px;
		min-height: 40px;
		padding: 0 12px;
		border: 1px solid var(--line-strong);
		border-radius: 10px;
		background: var(--surface);
		color: var(--text);
		font-size: 0.85rem;
		font-weight: 500;
		text-decoration: none;
	}
	.wallet-app:hover {
		background: var(--surface-2);
	}
	.or-copy {
		margin: -2px 0;
	}
	.copy {
		gap: 8px;
	}
	.copy.primary {
		width: 100%;
		min-height: 48px;
	}
	.copy svg {
		width: 18px;
		height: 18px;
		flex: none;
	}
	[role='status']:empty {
		display: none;
	}
	textarea {
		width: 100%;
		min-width: 0;
		font-size: 0.8rem;
		line-height: 1.5;
		overflow-wrap: anywhere;
		resize: vertical;
	}
	.text-action {
		border: 0;
		background: none;
		color: var(--muted);
		padding: 6px 0;
		height: auto;
		min-height: 32px;
		white-space: normal;
		text-decoration: underline;
		text-underline-offset: 3px;
		font-weight: 400;
	}
	.text-action:hover {
		color: var(--text);
	}
	.compact .copy {
		width: auto;
		min-height: 40px;
	}
</style>
