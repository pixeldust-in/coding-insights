<script lang="ts">
	import { tick, onDestroy } from 'svelte';

	interface SearchResult {
		query: string;
		matches: { index: number; id: string }[];
	}

	let {
		searchUrl,
		root,
		loadedCount,
		renderKey,
		ensureLoaded
	}: {
		/** Endpoint returning matching messages for `?q=` across the whole conversation. */
		searchUrl: string;
		/** Element containing the rendered messages (each marked with data-msg-id). */
		root: HTMLElement | undefined;
		loadedCount: number;
		/** Changes whenever the rendered message list changes, to refresh highlights. */
		renderKey: unknown;
		/** Load messages up to and including this conversation index. */
		ensureLoaded: (index: number) => Promise<void>;
	} = $props();

	const HIGHLIGHT = 'conv-search';
	const HIGHLIGHT_CURRENT = 'conv-search-current';
	const supportsHighlights = typeof CSS !== 'undefined' && 'highlights' in CSS;

	let input: HTMLInputElement | undefined = $state();
	let query = $state('');
	let result = $state<SearchResult | null>(null);
	let current = $state(-1);
	let searching = $state(false);
	let navigating = $state(false);

	let debounce: ReturnType<typeof setTimeout> | undefined;
	let controller: AbortController | undefined;

	const needle = $derived(result?.query.toLowerCase() ?? '');
	const total = $derived(result?.matches.length ?? 0);

	const status = $derived.by(() => {
		if (!query.trim()) return '';
		if (searching && !result) return 'Searching…';
		if (!result) return '';
		if (total === 0) return 'No matches';
		return current >= 0 ? `${current + 1} of ${total}` : `${total} ${total === 1 ? 'match' : 'matches'}`;
	});

	function onInput() {
		clearTimeout(debounce);
		debounce = setTimeout(runSearch, 250);
	}

	async function runSearch() {
		controller?.abort();
		const q = query.trim();
		if (!q) {
			result = null;
			current = -1;
			searching = false;
			clearHighlights();
			return;
		}
		controller = new AbortController();
		searching = true;
		try {
			const res = await fetch(`${searchUrl}?q=${encodeURIComponent(q)}`, { signal: controller.signal });
			if (!res.ok) throw new Error(`Search failed: ${res.status}`);
			result = (await res.json()) as SearchResult;
			current = -1;
			await tick();
			applyHighlights();
			// Jump to the first match right away only if it's already on the page;
			// otherwise wait for Enter / next, which loads messages up to it.
			if (result.matches.length && result.matches[0].index < loadedCount) await goTo(0);
		} catch (e) {
			if ((e as Error).name !== 'AbortError') result = { query: q, matches: [] };
		} finally {
			searching = false;
		}
	}

	async function goTo(i: number) {
		if (!result || total === 0 || navigating) return;
		navigating = true;
		try {
			current = ((i % total) + total) % total;
			const match = result.matches[current];
			await ensureLoaded(match.index);
			await tick();
			const ranges = applyHighlights();
			const el = findMessage(match.id);
			const target = ranges[0] ?? el;
			if (target instanceof Range) {
				const rect = target.getBoundingClientRect();
				window.scrollTo({ top: window.scrollY + rect.top - window.innerHeight / 3, behavior: 'smooth' });
			} else {
				el?.scrollIntoView({ block: 'center', behavior: 'smooth' });
			}
		} finally {
			navigating = false;
		}
	}

	function findMessage(id: string): HTMLElement | null {
		return root?.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(id)}"]`) ?? null;
	}

	/** Highlight every occurrence in rendered messages; returns the current message's ranges. */
	function applyHighlights(): Range[] {
		if (!supportsHighlights || !root || !needle) {
			clearHighlights();
			return [];
		}
		const currentEl = result && current >= 0 ? findMessage(result.matches[current].id) : null;
		const all: Range[] = [];
		const currentRanges: Range[] = [];

		for (const msgEl of root.querySelectorAll<HTMLElement>('[data-msg-id]')) {
			const walker = document.createTreeWalker(msgEl, NodeFilter.SHOW_TEXT);
			for (let node = walker.nextNode(); node; node = walker.nextNode()) {
				const text = node.nodeValue?.toLowerCase();
				if (!text) continue;
				for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + needle.length)) {
					const range = new Range();
					range.setStart(node, at);
					range.setEnd(node, at + needle.length);
					(msgEl === currentEl ? currentRanges : all).push(range);
				}
			}
		}

		CSS.highlights.set(HIGHLIGHT, new Highlight(...all));
		CSS.highlights.set(HIGHLIGHT_CURRENT, new Highlight(...currentRanges));
		return currentRanges;
	}

	function clearHighlights() {
		if (!supportsHighlights) return;
		CSS.highlights.delete(HIGHLIGHT);
		CSS.highlights.delete(HIGHLIGHT_CURRENT);
	}

	function clear() {
		query = '';
		clearTimeout(debounce);
		runSearch();
	}

	function onKeydown(e: KeyboardEvent) {
		if (e.key === 'Enter') {
			e.preventDefault();
			// Pressing Enter before the debounce fires searches immediately.
			if (debounce && (!result || result.query !== query.trim())) {
				clearTimeout(debounce);
				runSearch();
				return;
			}
			goTo(e.shiftKey ? current - 1 : current + 1);
		} else if (e.key === 'Escape') {
			clear();
			input?.blur();
		}
	}

	// Re-highlight when messages are loaded, filtered, or re-rendered.
	$effect(() => {
		void renderKey;
		if (!needle) return;
		tick().then(applyHighlights);
	});

	onDestroy(() => {
		clearTimeout(debounce);
		controller?.abort();
		clearHighlights();
	});
</script>

<div class="flex items-center gap-1 min-w-0 flex-1 max-w-md">
	<div class="relative flex-1 min-w-0">
		<svg
			class="absolute left-2.5 top-1/2 -translate-y-1/2 text-text-muted pointer-events-none"
			width="14"
			height="14"
			viewBox="0 0 16 16"
			fill="currentColor"
			aria-hidden="true"
		>
			<path d="M10.68 11.74a6 6 0 01-7.92-8.98 6 6 0 018.98 7.92l3.04 3.04a.75.75 0 11-1.06 1.06l-3.04-3.04zM11.5 7a4.5 4.5 0 10-9 0 4.5 4.5 0 009 0z" />
		</svg>
		<input
			bind:this={input}
			bind:value={query}
			oninput={onInput}
			onkeydown={onKeydown}
			type="search"
			placeholder="Search this conversation…"
			aria-label="Search this conversation"
			class="w-full pl-8 pr-24 py-1.5 text-xs font-mono rounded-lg border border-border-subtle bg-surface text-text placeholder:text-text-muted focus:outline-none focus:border-accent/50 transition-colors"
		/>
		{#if status}
			<span
				class="absolute right-2.5 top-1/2 -translate-y-1/2 text-[11px] font-mono text-text-muted pointer-events-none"
				aria-live="polite">{navigating ? 'Loading…' : status}</span
			>
		{/if}
	</div>
	<button
		onclick={() => goTo(current - 1)}
		disabled={total === 0 || navigating}
		class="search-nav"
		title="Previous match (Shift+Enter)"
		aria-label="Previous match"
	>
		<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
			<path d="M3.22 9.78a.75.75 0 010-1.06l4.25-4.25a.75.75 0 011.06 0l4.25 4.25a.75.75 0 01-1.06 1.06L8 6.06 4.28 9.78a.75.75 0 01-1.06 0z" />
		</svg>
	</button>
	<button
		onclick={() => goTo(current + 1)}
		disabled={total === 0 || navigating}
		class="search-nav"
		title="Next match (Enter)"
		aria-label="Next match"
	>
		<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
			<path d="M12.78 6.22a.75.75 0 010 1.06l-4.25 4.25a.75.75 0 01-1.06 0L3.22 7.28a.75.75 0 011.06-1.06L8 9.94l3.72-3.72a.75.75 0 011.06 0z" />
		</svg>
	</button>
</div>

<style>
	.search-nav {
		display: flex;
		align-items: center;
		justify-content: center;
		width: 1.75rem;
		height: 1.75rem;
		border-radius: 0.5rem;
		border: 1px solid var(--color-border-subtle);
		background: var(--color-surface);
		color: var(--color-text-secondary);
		cursor: pointer;
		transition: color 0.15s, border-color 0.15s;
	}
	.search-nav:hover:not(:disabled) {
		color: var(--color-accent);
		border-color: var(--color-accent);
	}
	.search-nav:disabled {
		opacity: 0.4;
		cursor: default;
	}
	/* Hide the native clear button; Escape clears instead. */
	input[type='search']::-webkit-search-cancel-button {
		display: none;
	}
</style>
