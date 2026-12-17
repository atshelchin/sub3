<script lang="ts">
	// What the user pays with: a stablecoin, on one of the networks it can be paid on. With one network, a single
	// quiet row is shown. With several, it collapses to the active network by default and expands cleanly on click,
	// sorting funded chains first once a wallet is connected.
	import type { Network } from '#lib/api.ts';
	import { t, tokenAmount } from '#lib/i18n/index.ts';

	/** One way to pay: a network and its stablecoin. `note` says what choosing it adds (a crossing fee). */
	export type PayOption = Pick<Network, 'chainId' | 'token' | 'symbol' | 'name'> & {
		decimals?: number;
		testnet?: boolean;
		note?: string;
		balance?: bigint;
		sufficient?: boolean;
	};

	let {
		options,
		selected = $bindable(0),
		disabled = false,
		walletLinked = false,
		onpick
	}: {
		options: PayOption[];
		selected?: number;
		disabled?: boolean;
		walletLinked?: boolean;
		onpick?: (index: number) => void;
	} = $props();

	let open = $state(false);

	$effect(() => {
		if (disabled || options.length <= 1) open = false;
	});

	function chainColor(chainId: number, name: string): string {
		if (chainId === 8453 || chainId === 84532 || /base/i.test(name)) return '#0052FF';
		if (chainId === 42161 || chainId === 421614 || /arbitrum/i.test(name)) return '#28A0F0';
		if (chainId === 10 || chainId === 11155420 || /optimism|\bop\b/i.test(name)) return '#FF0420';
		if (chainId === 137 || chainId === 80002 || /polygon/i.test(name)) return '#8247E5';
		if (chainId === 1 || chainId === 11155111 || /ethereum/i.test(name)) return '#627EEA';
		return 'var(--text)';
	}

	function formatBalance(opt: PayOption): string {
		if (opt.balance === undefined) return '…';
		return `${tokenAmount(opt.balance, opt.decimals ?? 6, { cut: true, bare: true })} ${opt.symbol}`;
	}

	const current = $derived(options[selected] ?? options[0]);

	const orderedOptions = $derived.by(() => {
		const indexed = options.map((opt, index) => ({ opt, index }));
		if (!walletLinked) return indexed;
		return indexed.sort((a, b) => {
			const rank = (o: PayOption) => {
				if (o.sufficient) return 3;
				if (o.balance !== undefined && o.balance > 0n) return 2;
				if (o.balance === undefined) return 1;
				return 0;
			};
			const diff = rank(b.opt) - rank(a.opt);
			if (diff !== 0) return diff;
			if (
				a.opt.balance !== undefined &&
				b.opt.balance !== undefined &&
				b.opt.balance !== a.opt.balance
			) {
				return b.opt.balance > a.opt.balance ? 1 : -1;
			}
			return a.index - b.index;
		});
	});

	function pick(index: number) {
		selected = index;
		open = false;
		onpick?.(index);
	}
</script>

{#snippet coin(symbol: string)}
	{#if symbol.toUpperCase() === 'USDC'}
		<svg viewBox="0 0 32 32" aria-hidden="true">
			<circle cx="16" cy="16" r="16" fill="#2775CA" />
			<path
				fill="#fff"
				d="M20.4 18.1c0-2.3-1.4-3.1-4.2-3.4-2-.3-2.4-.8-2.4-1.7s.7-1.5 2-1.5c1.2 0 1.8.4 2.1 1.4.1.2.2.3.4.3h1c.3 0 .4-.2.4-.4-.3-1.4-1.3-2.5-2.8-2.7V8.6c0-.3-.2-.4-.5-.5h-.9c-.3 0-.4.2-.5.5v1.5c-1.9.3-3.1 1.5-3.1 3.1 0 2.2 1.3 3 4.1 3.4 1.9.3 2.4.8 2.4 1.8s-.9 1.7-2.2 1.7c-1.7 0-2.3-.7-2.5-1.7-.1-.3-.2-.4-.5-.4h-1c-.3 0-.4.2-.4.4.3 1.6 1.3 2.7 3.3 3v1.5c0 .3.2.4.5.5h.9c.3 0 .4-.2.5-.5V22c1.9-.3 3.2-1.6 3.2-3.3z"
			/>
			<path
				fill="#fff"
				d="M12.9 24.8c-4.9-1.8-7.5-7.2-5.6-12.1 1-2.7 3.1-4.7 5.6-5.6.3-.1.4-.3.4-.6v-.9c0-.2-.1-.4-.4-.5h-.2c-5.9 1.8-9.1 8.1-7.3 14 1.1 3.5 3.8 6.2 7.3 7.3.2.1.5 0 .5-.3.1-.1.1-.2.1-.4v-.9c0-.2-.2-.4-.4-.5zm6.5-19.4c-.2-.1-.5 0-.5.3-.1.1-.1.2-.1.4v.9c0 .3.2.5.4.6 4.9 1.8 7.5 7.2 5.6 12.1-1 2.7-3.1 4.7-5.6 5.6-.3.1-.4.3-.4.6v.9c0 .2.1.4.4.5h.2c5.9-1.8 9.1-8.1 7.3-14-1.1-3.5-3.9-6.3-7.3-7.3z"
			/>
		</svg>
	{:else}
		<span class="coin" aria-hidden="true">{symbol.slice(0, 1)}</span>
	{/if}
{/snippet}

{#snippet tick()}
	<svg class="tick" viewBox="0 0 16 16" aria-hidden="true"
		><path d="M3.5 8.5 6.5 11.5 12.5 5" /></svg
	>
{/snippet}

<div class="pay">
	{#if options.length > 1 && current}
		<div class="picker" class:expanded={open}>
			<button
				type="button"
				class="summary"
				{disabled}
				aria-expanded={open}
				onclick={() => (open = !open)}
			>
				<span class="token">
					{@render coin(current.symbol)}
					<span
						class="chain-dot"
						style:background={chainColor(current.chainId, current.name)}
						aria-hidden="true"
					></span>
				</span>
				<span class="summary-main">
					<span class="summary-top">
						<span class="symbol">{current.symbol}</span>
						<span class="net-name">{current.name}</span>
						{#if current.testnet}<span class="tag">{t('checkout.assetTestnet')}</span>{/if}
					</span>
					{#if current.note}
						<span class="summary-note">{current.note}</span>
					{/if}
				</span>
				<span class="summary-right">
					{#if walletLinked}
						<span class="summary-bal" class:warn={current.sufficient === false}
							>{formatBalance(current)}</span
						>
					{/if}
					{#if !disabled}
						<span class="switch-cue">
							{t('checkout.changeNetwork')}
							<svg class="chev" class:open viewBox="0 0 12 12" aria-hidden="true"
								><path d="M3 4.5 6 7.5 9 4.5" /></svg
							>
						</span>
					{/if}
				</span>
			</button>

			{#if open}
				<div class="networks" role="radiogroup" aria-label={t('checkout.assetNetworksLabel')}>
					{#each orderedOptions as { opt, index } (`${opt.chainId}:${opt.token}`)}
						<button
							type="button"
							role="radio"
							class="choice"
							{disabled}
							aria-checked={selected === index}
							class:selected={selected === index}
							class:empty={walletLinked && opt.balance === 0n}
							onclick={() => pick(index)}
						>
							<span
								class="dot-chain"
								style:background={chainColor(opt.chainId, opt.name)}
								aria-hidden="true"
							></span>
							<span class="name">{opt.name}</span>
							<span class="choice-meta">
								{#if opt.note}<span class="note">{opt.note}</span>{/if}
								{#if walletLinked}
									<span class="bal" class:good={opt.sufficient === true}>{formatBalance(opt)}</span>
								{/if}
								<span class="mark" aria-hidden="true">
									{#if selected === index}{@render tick()}{/if}
								</span>
							</span>
						</button>
					{/each}
				</div>
			{/if}
		</div>
	{:else if current}
		<div class="single" role="radiogroup" aria-label={t('checkout.assetOptionsLabel')}>
			<div class="static-row">
				<span class="token">
					{@render coin(current.symbol)}
					<span
						class="chain-dot"
						style:background={chainColor(current.chainId, current.name)}
						aria-hidden="true"
					></span>
				</span>
				<span class="summary-main">
					<span class="summary-top">
						<span class="symbol">{current.symbol}</span>
						{#if current.testnet}<span class="tag">{t('checkout.assetTestnet')}</span>{/if}
					</span>
					<span class="summary-note">
						{current.note
							? t('checkout.assetOnNote', { network: current.name, note: current.note })
							: t('checkout.assetOn', { network: current.name })}
					</span>
				</span>
				{#if walletLinked}
					<span class="summary-bal" class:warn={current.sufficient === false}
						>{formatBalance(current)}</span
					>
				{/if}
			</div>
		</div>
	{/if}
</div>

<style>
	.pay {
		margin: 0;
	}
	.picker,
	.single {
		border: 1px solid var(--line);
		border-radius: 12px;
		background: var(--surface);
		overflow: hidden;
		transition: border-color 0.15s;
	}
	.picker.expanded {
		border-color: var(--line-strong);
	}
	.summary,
	.static-row {
		display: flex;
		align-items: center;
		gap: 10px;
		width: 100%;
		min-height: 54px;
		padding: 10px 12px;
		text-align: left;
		background: var(--surface);
	}
	.summary {
		height: auto;
		border: 0;
		border-radius: 0;
		font: inherit;
		color: var(--text);
		cursor: pointer;
		white-space: normal;
	}
	.summary:hover:enabled {
		background: var(--surface-2);
	}
	.summary:disabled {
		cursor: default;
		opacity: 1;
	}
	.token {
		position: relative;
		width: 28px;
		height: 28px;
		flex: none;
	}
	.token :global(svg),
	.coin {
		width: 28px;
		height: 28px;
	}
	.coin {
		display: grid;
		place-items: center;
		border-radius: 50%;
		background: var(--text);
		color: var(--surface);
		font-size: 13px;
		font-weight: 700;
	}
	.chain-dot {
		position: absolute;
		right: -2px;
		bottom: -2px;
		width: 10px;
		height: 10px;
		border-radius: 50%;
		border: 2px solid var(--surface);
	}
	.summary-main {
		display: flex;
		flex-direction: column;
		min-width: 0;
		flex: 1;
		line-height: 1.3;
		gap: 2px;
	}
	.summary-top {
		display: flex;
		align-items: center;
		gap: 5px;
		min-width: 0;
		flex-wrap: wrap;
	}
	.symbol {
		font-weight: 600;
		font-size: 14px;
	}
	.net-name {
		font-weight: 500;
		font-size: 14px;
		color: var(--text);
	}
	.summary-note {
		font-size: 12px;
		color: var(--muted);
	}
	.summary-right {
		display: flex;
		flex-direction: column;
		align-items: flex-end;
		flex: none;
		gap: 2px;
		line-height: 1.3;
	}
	.summary-bal {
		font-size: 13px;
		font-weight: 500;
		font-variant-numeric: tabular-nums;
	}
	.switch-cue {
		display: inline-flex;
		align-items: center;
		gap: 3px;
		font-size: 12px;
		color: var(--muted);
	}
	.chev {
		width: 12px;
		height: 12px;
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
	.tag {
		font-size: 10.5px;
		font-weight: 600;
		padding: 1px 6px;
		border-radius: 999px;
		color: var(--warn);
		background: color-mix(in srgb, var(--warn) 12%, transparent);
	}
	.networks {
		border-top: 1px solid var(--line);
		background: var(--surface);
	}
	button.choice {
		display: flex;
		align-items: center;
		gap: 9px;
		width: 100%;
		height: auto;
		min-height: 42px;
		padding: 9px 12px;
		text-align: left;
		font: inherit;
		font-size: 13.5px;
		color: var(--text);
		background: var(--surface);
		border: 0;
		border-radius: 0;
		cursor: pointer;
		white-space: normal;
	}
	button.choice + button.choice {
		border-top: 1px solid var(--line);
	}
	button.choice:hover:enabled {
		background: var(--surface-2);
	}
	button.choice.selected {
		background: var(--surface-2);
	}
	button.choice.empty {
		opacity: 0.58;
	}
	button.choice.empty:hover:enabled {
		opacity: 0.85;
	}
	.dot-chain {
		width: 8px;
		height: 8px;
		border-radius: 50%;
		flex: none;
	}
	.name {
		flex: 1;
		min-width: 0;
		font-weight: 500;
	}
	button.choice.selected .name {
		font-weight: 600;
	}
	.choice-meta {
		display: flex;
		align-items: center;
		gap: 8px;
		flex: none;
	}
	.note {
		font-size: 12px;
		color: var(--muted);
	}
	.bal {
		font-size: 12px;
		font-weight: 500;
		font-variant-numeric: tabular-nums;
		color: var(--muted);
	}
	.bal.good {
		color: var(--good);
	}
	.mark {
		display: grid;
		place-items: center;
		width: 14px;
		height: 14px;
		flex: none;
		color: var(--text);
	}
	.tick {
		width: 14px;
		height: 14px;
		fill: none;
		stroke: currentColor;
		stroke-width: 2;
		stroke-linecap: round;
		stroke-linejoin: round;
	}
</style>
