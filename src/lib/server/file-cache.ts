import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'fs';
import { join } from 'path';
import { CACHE_DIR } from './config.js';

/**
 * Caching primitives for derived data computed from large files (session
 * transcripts). Everything is keyed by path + mtime + size, so a changed file is
 * re-read and an unchanged one never is. Persisted caches live in CACHE_DIR —
 * outside ~/.claude and ~/.codex, which the app treats as read-only — and are
 * disposable: deleting them only triggers a rescan.
 */

const MAX_CONCURRENT_SCANS = 8;
let activeScans = 0;
const waiters: (() => void)[] = [];

/** Run `fn` under a process-wide limit on concurrent file scans. */
export async function withScanSlot<T>(fn: () => Promise<T>): Promise<T> {
	if (activeScans >= MAX_CONCURRENT_SCANS) {
		await new Promise<void>((resolve) => waiters.push(resolve));
	}
	activeScans++;
	try {
		return await fn();
	} finally {
		activeScans--;
		waiters.shift()?.();
	}
}

/** Yield to the event loop; call periodically inside long synchronous parse loops. */
export function yieldToEventLoop(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}

interface Entry<T> {
	mtimeMs: number;
	size: number;
	value: T;
}

/**
 * A per-file summary cache persisted to `CACHE_DIR/<name>-v<version>.json`.
 * Bump `version` whenever the summary shape or the scan logic changes.
 * `get` throws when the file cannot be stat'ed or scanned.
 */
export function createPersistentFileCache<T>(options: {
	name: string;
	version: number;
	scan: (filePath: string) => Promise<T>;
}): { get(filePath: string): Promise<T> } {
	const cacheFile = join(CACHE_DIR, `${options.name}-v${options.version}.json`);
	let entries: Map<string, Entry<T>> | null = null;
	const inFlight = new Map<string, Promise<T>>();
	let saveTimer: ReturnType<typeof setTimeout> | null = null;

	function load(): Map<string, Entry<T>> {
		if (entries) return entries;
		entries = new Map();
		try {
			if (existsSync(cacheFile)) {
				const raw = JSON.parse(readFileSync(cacheFile, 'utf-8')) as Record<string, Entry<T>>;
				for (const [path, entry] of Object.entries(raw)) entries.set(path, entry);
			}
		} catch {
			// Corrupt or unreadable cache — start fresh, it will be rewritten.
		}
		return entries;
	}

	function scheduleSave(): void {
		if (saveTimer) return;
		saveTimer = setTimeout(() => {
			saveTimer = null;
			try {
				if (!entries) return;
				// Drop entries for files that no longer exist.
				for (const path of entries.keys()) if (!existsSync(path)) entries.delete(path);
				mkdirSync(CACHE_DIR, { recursive: true });
				const tmp = `${cacheFile}.${process.pid}.tmp`;
				writeFileSync(tmp, JSON.stringify(Object.fromEntries(entries)));
				renameSync(tmp, cacheFile);
			} catch {
				// Persisting is best-effort; the in-memory cache still works.
			}
		}, 1000);
		saveTimer.unref?.();
	}

	async function get(filePath: string): Promise<T> {
		const { mtimeMs, size } = statSync(filePath);
		const map = load();
		const cached = map.get(filePath);
		if (cached && cached.mtimeMs === mtimeMs && cached.size === size) return cached.value;

		const key = `${filePath}:${mtimeMs}:${size}`;
		const pending = inFlight.get(key);
		if (pending) return pending;

		const promise = withScanSlot(() => options.scan(filePath))
			.then((value) => {
				map.set(filePath, { mtimeMs, size, value });
				scheduleSave();
				return value;
			})
			.finally(() => inFlight.delete(key));
		inFlight.set(key, promise);
		return promise;
	}

	return { get };
}

/**
 * A small in-memory LRU of fully parsed files (e.g. a whole conversation), for
 * data too large to persist. Lets pagination reuse one parse.
 */
export function createRecentFileCache<T>(options: {
	max: number;
	load: (filePath: string) => Promise<T>;
}): { get(filePath: string): Promise<T> } {
	const cache = new Map<string, Entry<T>>();
	const inFlight = new Map<string, Promise<T>>();

	async function get(filePath: string): Promise<T> {
		let mtimeMs: number;
		let size: number;
		try {
			({ mtimeMs, size } = statSync(filePath));
		} catch {
			return options.load(filePath); // let the loader handle a missing file
		}

		const cached = cache.get(filePath);
		if (cached && cached.mtimeMs === mtimeMs && cached.size === size) {
			cache.delete(filePath); // refresh LRU position
			cache.set(filePath, cached);
			return cached.value;
		}

		const key = `${filePath}:${mtimeMs}:${size}`;
		const pending = inFlight.get(key);
		if (pending) return pending;

		const promise = options
			.load(filePath)
			.then((value) => {
				cache.delete(filePath);
				cache.set(filePath, { mtimeMs, size, value });
				while (cache.size > options.max) cache.delete(cache.keys().next().value!);
				return value;
			})
			.finally(() => inFlight.delete(key));
		inFlight.set(key, promise);
		return promise;
	}

	return { get };
}
