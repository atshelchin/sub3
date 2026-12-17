<script lang="ts">
	// The same page in every language sub3 speaks, each named in its own language (never a flag). Plain links, so that
	// crawlers find every translation too. Content pages link to their translated path (/ja/docs); app pages preserve
	// their query parameters and switch ?lang= in-place without reloading active wallet/session state.
	import { page } from '$app/state';
	import type { ResolvedPathname } from '$app/types';
	import { locale, LOCALES, NATIVE_NAME, saveLocale, t } from '#lib/i18n/index.ts';
	import { APP_ROUTES, appHref, contentPathOf, localHref, type AppPath } from '#lib/i18n/links.ts';

	let { align = 'end' }: { align?: 'end' | 'center' } = $props();
	let menu: HTMLDetailsElement | undefined = $state();

	const current = $derived(locale());
	const isApp = $derived(APP_ROUTES.includes(page.route.id ?? ''));
	const hrefIn = $derived.by(() => {
		const id = page.route.id ?? '';
		const content = contentPathOf(id);
		if (content) return (l: (typeof LOCALES)[number]) => localHref(content, l);
		if (APP_ROUTES.includes(id)) {
			const base = appHref(id as AppPath, 'en');
			const kept = [...page.url.searchParams.entries()].filter(([k]) => k !== 'lang');
			return (l: (typeof LOCALES)[number]) => {
				const pairs = l === 'en' ? kept : [...kept, ['lang', l]];
				const qs = new URLSearchParams(pairs).toString();
				return (qs ? `${base}?${qs}` : base) as ResolvedPathname;
			};
		}
		return (l: (typeof LOCALES)[number]) => localHref('/', l);
	});
</script>

<details class="languages" class:center={align === 'center'} bind:this={menu}>
	<summary aria-label={t('common.languageLabel')}>
		<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true">
			<circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="1.6" />
			<path
				d="M3 12h18M12 3c2.5 2.6 3.8 5.6 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.6-3.8-9S9.5 5.6 12 3z"
				fill="none"
				stroke="currentColor"
				stroke-width="1.6"
			/>
		</svg>
		<span>{NATIVE_NAME[current]}</span>
	</summary>
	<ul>
		{#each LOCALES as l (l)}
			<li>
				<a
					href={hrefIn(l)}
					hreflang={l}
					lang={l}
					aria-current={l === current ? 'true' : undefined}
					data-sveltekit-reload={isApp ? undefined : ''}
					onclick={() => {
						saveLocale(l);
						if (menu) menu.open = false;
					}}>{NATIVE_NAME[l]}</a
				>
			</li>
		{/each}
	</ul>
</details>

<style>
	.languages {
		position: relative;
		display: inline-block;
	}
	summary {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		cursor: pointer;
		list-style: none;
		color: var(--muted);
	}
	summary::-webkit-details-marker {
		display: none;
	}
	summary:hover,
	.languages[open] summary {
		color: var(--text);
	}
	ul {
		position: absolute;
		bottom: calc(100% + 8px);
		right: 0;
		z-index: 10;
		margin: 0;
		padding: 6px;
		list-style: none;
		min-width: 200px;
		max-width: calc(100vw - 32px);
		max-height: 60vh;
		overflow-y: auto;
		background: var(--surface, #fff);
		border: 1px solid var(--line);
		border-radius: 10px;
		box-shadow: 0 8px 24px rgb(0 0 0 / 0.08);
		text-align: left;
	}
	@media (max-width: 640px) {
		ul {
			right: auto;
			left: 0;
		}
	}
	.languages.center ul {
		right: auto;
		left: 50%;
		transform: translateX(-50%);
	}
	a {
		display: block;
		padding: 6px 10px;
		border-radius: 6px;
		color: var(--text);
		text-decoration: none;
	}
	a:hover {
		background: var(--surface-2);
	}
	a[aria-current='true'] {
		font-weight: 600;
	}
</style>
