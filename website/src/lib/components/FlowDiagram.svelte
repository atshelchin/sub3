<script lang="ts">
	// How a payment flows, for the home page: wide (a row with the server below) and narrow (a column) drawings of
	// the same graph, switched by CSS. Colours come from the theme variables, so it follows light and dark.
	import { t } from '#lib/i18n/index.ts';

	interface Node {
		/** Which box: the same box in both drawings. */
		id: string;
		x: number;
		y: number;
		title: string;
		sub: string;
		/** A sub3 piece (hosted pages, API): drawn with the accent. */
		sub3?: boolean;
		/** Quieter secondary verification row (server, API). */
		secondary?: boolean;
		/** Final merchant payout destination. */
		outcome?: boolean;
		mono?: boolean;
		/** Width, if not the layout's. */
		w?: number;
	}
	interface Edge {
		d: string;
		label?: string;
		lx?: number;
		ly?: number;
		dashed?: boolean;
	}
	interface Layout {
		id: string;
		width: number;
		height: number;
		w: number;
		h: number;
		nodes: Node[];
		edges: Edge[];
	}

	// Paths, product names and code stay as they are in every language.
	const text = $derived({
		app: { id: 'app', title: t('home.flowApp'), sub: t('home.flowAppSub') },
		hosted: {
			id: 'hosted',
			title: t('home.flowHosted'),
			sub: '/login · /checkout',
			sub3: true,
			mono: true
		},
		wallet: { id: 'wallet', title: t('home.flowWallet'), sub: t('home.flowWalletSub') },
		arc: { id: 'arc', title: 'Arc', sub: t('home.flowArcSub') },
		payout: {
			id: 'payout',
			title: t('home.flowPayout'),
			sub: t('home.flowPayoutSub'),
			outcome: true
		},
		server: {
			id: 'server',
			title: t('home.flowServer'),
			sub: t('home.flowServerSub'),
			secondary: true
		},
		api: {
			id: 'api',
			title: t('home.flowApi'),
			sub: 'GET /v1/access',
			sub3: true,
			secondary: true,
			mono: true
		}
	});

	const wide: Layout = $derived({
		id: 'row',
		width: 1000,
		height: 248,
		w: 184,
		h: 64,
		nodes: [
			{ x: 0, y: 0, ...text.app },
			{ x: 272, y: 0, ...text.hosted },
			{ x: 544, y: 0, ...text.wallet },
			{ x: 816, y: 0, ...text.arc },
			{ x: 0, y: 180, ...text.server },
			{ x: 272, y: 180, ...text.api },
			{ x: 816, y: 180, ...text.payout }
		],
		edges: [
			{ d: 'M184 32H270', label: t('home.edgeOpens'), lx: 228, ly: 24 },
			{ d: 'M456 32H542', label: t('home.edgeSignPay'), lx: 500, ly: 24 },
			{ d: 'M728 32H814', label: t('home.edgeSendsUsdc'), lx: 772, ly: 24 },
			{ d: 'M908 64V178', label: t('home.edgeYourShare'), lx: 916, ly: 125 },
			{ d: 'M92 64V178', label: t('home.edgeResult'), lx: 100, ly: 125 },
			{ d: 'M184 212H270', label: t('home.edgeAsks'), lx: 228, ly: 204 },
			{
				d: 'M850 64V122H364V178',
				label: t('home.edgeReadsChain'),
				lx: 607,
				ly: 114,
				dashed: true
			}
		]
	});

	const narrow: Layout = $derived({
		id: 'column',
		width: 360,
		height: 428,
		w: 184,
		h: 56,
		nodes: [
			{ x: 0, y: 0, ...text.app },
			{ x: 0, y: 92, ...text.hosted },
			{ x: 0, y: 184, ...text.wallet },
			{ x: 0, y: 276, ...text.arc },
			{ x: 0, y: 368, ...text.payout },
			{ x: 212, y: 0, w: 148, ...text.server },
			{ x: 212, y: 92, w: 148, ...text.api }
		],
		edges: [
			{ d: 'M92 56V90' },
			{ d: 'M92 148V182', label: t('home.edgeSignPay'), lx: 100, ly: 169 },
			{ d: 'M92 240V274', label: t('home.edgeSendsUsdc'), lx: 100, ly: 261 },
			{ d: 'M92 332V366', label: t('home.edgeYourShare'), lx: 100, ly: 353 },
			{ d: 'M184 28H210' },
			{ d: 'M286 56V90', label: t('home.edgeAsks'), lx: 294, ly: 77 },
			{
				d: 'M184 304H286V150',
				label: t('home.edgeReadsChain'),
				lx: 262,
				ly: 296,
				dashed: true
			}
		]
	});
	const pad = (l: Layout) => (l.id === 'column' ? 12 : 16);
</script>

{#snippet drawing(l: Layout)}
	<svg
		class="flow {l.id}"
		viewBox="-2 -2 {l.width + 4} {l.height + 4}"
		width={l.width + 4}
		height={l.height + 4}
		role="img"
		aria-labelledby="flow-{l.id}-title"
	>
		<title id="flow-{l.id}-title">{t('home.flowLabel')}</title>
		<defs>
			<marker
				id="flow-{l.id}-arrow"
				viewBox="0 0 8 8"
				refX="7"
				refY="4"
				markerWidth="7"
				markerHeight="7"
				orient="auto-start-reverse"
			>
				<path class="head" d="M0 0L8 4L0 8z" />
			</marker>
		</defs>
		{#each l.edges as e (e.d)}
			<path class="edge" class:dashed={e.dashed} d={e.d} marker-end="url(#flow-{l.id}-arrow)" />
			{#if e.label}
				<text
					class="label"
					x={e.lx}
					y={e.ly}
					text-anchor={e.d.includes('V') && !e.d.includes('H') ? 'start' : 'middle'}>{e.label}</text
				>
			{/if}
		{/each}
		{#each l.nodes as n (n.id)}
			<g class="node" class:sub3={n.sub3} class:secondary={n.secondary} class:outcome={n.outcome}>
				<rect x={n.x} y={n.y} width={n.w ?? l.w} height={l.h} rx="12" />
				<text class="title" x={n.x + pad(l)} y={n.y + l.h / 2 - 4}>{n.title}</text>
				<text class="sub" class:mono={n.mono} x={n.x + pad(l)} y={n.y + l.h / 2 + 14}>{n.sub}</text>
			</g>
		{/each}
	</svg>
{/snippet}

<figure class="diagram">
	{@render drawing(wide)}
	{@render drawing(narrow)}
</figure>

<style>
	.diagram {
		margin: 0;
	}
	.flow {
		display: block;
		width: 100%;
		height: auto;
		overflow: visible;
		font-family: var(--sans);
	}
	.flow.column {
		display: none;
		max-width: 380px;
	}
	@media (max-width: 720px) {
		.flow.row {
			display: none;
		}
		.flow.column {
			display: block;
		}
	}
	rect {
		fill: var(--surface);
		stroke: var(--line-strong);
		stroke-width: 1;
	}
	.sub3 rect {
		fill: color-mix(in srgb, var(--accent) 7%, var(--surface));
		stroke: color-mix(in srgb, var(--accent) 45%, var(--line-strong));
	}
	.secondary rect {
		fill: var(--surface-2);
		stroke: var(--line);
	}
	.secondary .title {
		font-weight: 500;
	}
	.secondary.sub3 rect {
		fill: color-mix(in srgb, var(--accent) 4%, var(--surface-2));
		stroke: color-mix(in srgb, var(--accent) 28%, var(--line));
	}
	.outcome rect {
		stroke: color-mix(in srgb, var(--good) 45%, var(--line-strong));
	}
	.title {
		fill: var(--text);
		font-size: 14px;
		font-weight: 600;
		letter-spacing: -0.01em;
	}
	.sub {
		fill: var(--muted);
		font-size: 12px;
	}
	.sub.mono {
		font-family: var(--mono);
		font-size: 11px;
	}
	.sub3 .sub {
		fill: var(--accent);
	}
	.edge {
		fill: none;
		stroke: var(--faint);
		stroke-width: 1.25;
	}
	.edge.dashed {
		stroke-dasharray: 4 4;
		opacity: 0.72;
	}
	.head {
		fill: var(--faint);
	}
	.label {
		fill: var(--muted);
		font-size: 11.5px;
	}
</style>
