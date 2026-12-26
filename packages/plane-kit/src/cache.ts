// A TTL cache that asks again when what it holds does not answer the question.
import { ttl } from './ttl.ts';

/** A lookup that misses the cache reloads it, but successful reloads are at least this far apart: unknown ids must not hammer Plane. */
export const MISS_REFRESH_MS = 30_000;

export type Cached<T> = {
	/** The cached value; when `enough` refuses it, the answer of `reload`. */
	get(enough?: (value: T) => boolean): Promise<T>;
	/**
	 * A fresh value whatever the cache holds, but the cached one within `minGapMs` of the last reload. A reload in
	 * flight is shared. A failed one rejects, keeps the value held before it for the rest of its TTL and does not
	 * count for the gap.
	 */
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
	let reloading = false;
	const reload = () => {
		// One at a time, so that `before` is never a reload that may still fail.
		if (reloading || now() - reloadedAt < minGapMs) return read();
		const before = read;
		read = ttl(note, ttlMs, now);
		reloadedAt = now();
		reloading = true;
		const value = read();
		value.then(
			() => {
				reloading = false;
			},
			() => {
				reloading = false;
				read = before;
				reloadedAt = Number.NEGATIVE_INFINITY;
			},
		);
		return value;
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
