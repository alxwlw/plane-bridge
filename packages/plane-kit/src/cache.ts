// A TTL cache that asks again when what it holds does not answer the question.
import { ttl } from './ttl.ts';

/** A lookup that misses the cache reloads it, but not more often than this: unknown ids must not hammer Plane. */
export const MISS_REFRESH_MS = 30_000;

export type Cached<T> = {
	/** The cached value; when `enough` refuses it, a fresh one, unless the last such reload was less than `minGapMs` ago. */
	get(enough?: (value: T) => boolean): Promise<T>;
	/** A fresh value whatever the cache holds, under the same `minGapMs`. */
	reload(): Promise<T>;
	/** The last value loaded, null while cold. Synchronous. */
	last(): T | null;
};

type CacheOptions = { ttlMs: number; minGapMs?: number; now?: () => number };

export function cached<T>(load: () => Promise<T>, opts: CacheOptions): Cached<T> {
	const { ttlMs, minGapMs = MISS_REFRESH_MS, now = Date.now } = opts;
	let last: T | null = null;
	let started = 0;
	let noted = 0;
	const note = async () => {
		const order = ++started;
		const value = await load();
		// A load overtaken by a later one must not put its older value back.
		if (order > noted) {
			noted = order;
			last = value;
		}
		return value;
	};
	let read = ttl(note, ttlMs, now);
	let reloadedAt = Number.NEGATIVE_INFINITY;
	const reload = () => {
		if (now() - reloadedAt >= minGapMs) {
			reloadedAt = now();
			read = ttl(note, ttlMs, now);
		}
		return read();
	};
	return {
		async get(enough) {
			const value = await read();
			return enough === undefined || enough(value) ? value : reload();
		},
		reload,
		last: () => last,
	};
}

/** One cache per key, each with its own gap. */
export function cachedBy<T>(
	load: (key: string) => Promise<T>,
	opts: CacheOptions,
): (key: string) => Cached<T> {
	const caches = new Map<string, Cached<T>>();
	return (key) => {
		let cache = caches.get(key);
		if (cache === undefined) {
			cache = cached(() => load(key), opts);
			caches.set(key, cache);
		}
		return cache;
	};
}
