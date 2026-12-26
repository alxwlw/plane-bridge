import { afterEach, describe, expect, setSystemTime, test } from 'bun:test';

import { cached, cachedBy, MISS_REFRESH_MS } from '../src/cache.ts';

const TTL = 600_000;

afterEach(() => void setSystemTime());

/** `load` answers 1, 2, 3… — the value says which load it came from. */
function world(minGapMs: number | undefined = 1000) {
	let clock = 1_000_000;
	let loads = 0;
	let failing = false;
	const cache = cached(
		async () => {
			if (failing) throw new Error('down');
			return ++loads;
		},
		{ ttlMs: TTL, minGapMs, now: () => clock },
	);
	return {
		cache,
		loads: () => loads,
		advance: (ms: number) => void (clock += ms),
		fail: (value: boolean) => void (failing = value),
	};
}

const never = () => false;

describe('cached', () => {
	test('a second read is answered from the cache; past the ttl it loads again', async () => {
		const w = world();
		expect(await w.cache.get()).toBe(1);
		w.advance(TTL - 1);
		expect(await w.cache.get()).toBe(1);
		w.advance(1);
		expect(await w.cache.get()).toBe(2);
	});

	test('a value that is enough costs no further load', async () => {
		const w = world();
		await w.cache.get();
		expect(await w.cache.get((v) => v === 1)).toBe(1);
		expect(w.loads()).toBe(1);
	});

	test('a refused value is loaded once more and the fresh one answered', async () => {
		const w = world();
		await w.cache.get();
		expect(await w.cache.get((v) => v > 1)).toBe(2);
		expect(w.loads()).toBe(2);
	});

	test('a second refusal inside the gap loads nothing and answers the last value; after the gap it loads', async () => {
		const w = world();
		await w.cache.get();
		await w.cache.get(never);
		w.advance(999);
		expect(await w.cache.get(never)).toBe(2);
		expect(w.loads()).toBe(2);
		w.advance(1);
		expect(await w.cache.get(never)).toBe(3);
	});

	test('reload on a cold cache is one load, and none again inside the gap', async () => {
		const w = world();
		expect(await w.cache.reload()).toBe(1);
		w.advance(999);
		expect(await w.cache.reload()).toBe(1);
		expect(w.loads()).toBe(1);
		w.advance(1);
		expect(await w.cache.reload()).toBe(2);
	});

	test('reload on an expired cache is one load', async () => {
		const w = world();
		await w.cache.get();
		w.advance(TTL);
		expect(await w.cache.reload()).toBe(2);
		expect(w.loads()).toBe(2);
	});

	test('two refusals at once share one load', async () => {
		const w = world();
		await w.cache.get();
		expect(await Promise.all([w.cache.get(never), w.cache.get(never)])).toEqual([2, 2]);
		expect(w.loads()).toBe(2);
	});

	test('a failed reload reaches the caller, keeps the old value and leaves the gap open', async () => {
		let clock = 1_000_000;
		let list = ['known'];
		let failing = false;
		let loads = 0;
		const cache = cached(
			async () => {
				loads++;
				if (failing) throw new Error('down');
				return list;
			},
			{ ttlMs: TTL, minGapMs: 1000, now: () => clock },
		);
		const has = (id: string) => (value: string[]) => value.includes(id);
		await cache.get();
		failing = true;
		await expect(cache.get(has('new'))).rejects.toThrow('down');
		expect(await cache.get(has('known'))).toEqual(['known']);
		expect(loads).toBe(2);
		failing = false;
		list = ['known', 'new'];
		clock += 1;
		expect(await cache.get(has('new'))).toEqual(['known', 'new']);
		expect(loads).toBe(3);
	});

	test('two misses at once share one failed reload; the old value stays', async () => {
		const w = world();
		await w.cache.get();
		w.fail(true);
		const both = await Promise.allSettled([w.cache.get(never), w.cache.get(never)]);
		expect(both.map((r) => r.status)).toEqual(['rejected', 'rejected']);
		expect(await w.cache.get()).toBe(1);
		w.fail(false);
		expect(await w.cache.get(never)).toBe(2);
	});

	test('a failed first load: the next get loads again', async () => {
		const w = world();
		w.fail(true);
		await expect(w.cache.get()).rejects.toThrow('down');
		w.fail(false);
		expect(await w.cache.get()).toBe(1);
	});

	test('a failed reload does not stretch the ttl of the old value', async () => {
		const w = world();
		await w.cache.get();
		w.advance(TTL - 1);
		w.fail(true);
		await expect(w.cache.reload()).rejects.toThrow('down');
		w.fail(false);
		expect(await w.cache.get()).toBe(1);
		w.advance(1);
		expect(await w.cache.get()).toBe(2);
	});

	test('a reload asked while one is in flight shares it, past the gap too; its failure keeps the old value', async () => {
		let clock = 1_000_000;
		const pending: PromiseWithResolvers<string>[] = [];
		const cache = cached(
			() => {
				const next = Promise.withResolvers<string>();
				pending.push(next);
				return next.promise;
			},
			{ ttlMs: TTL, minGapMs: 1000, now: () => clock },
		);
		const first = cache.get();
		pending[0]?.resolve('old');
		await first;
		const one = cache.reload();
		clock += 1000;
		const two = cache.reload();
		expect(pending).toHaveLength(2);
		const settled = Promise.allSettled([one, two]);
		pending[1]?.reject(new Error('down'));
		expect((await settled).map((r) => r.status)).toEqual(['rejected', 'rejected']);
		expect(await cache.get()).toBe('old');
		expect(pending).toHaveLength(2);
		// Settled: the next reload loads for itself, and after it succeeds another one does.
		const three = cache.reload();
		pending[2]?.resolve('new');
		expect(await three).toBe('new');
		clock += 1000;
		const four = cache.reload();
		pending[3]?.resolve('newer');
		expect(await four).toBe('newer');
	});

	test('last: null until a load, then the last value, kept through a failed reload', async () => {
		const w = world();
		expect(w.cache.last()).toBeNull();
		await w.cache.get();
		expect(w.cache.last()).toBe(1);
		w.fail(true);
		await expect(w.cache.reload()).rejects.toThrow('down');
		expect(w.cache.last()).toBe(1);
	});

	test('last: a load that resolves after a newer one does not take its place', async () => {
		const pending: ((value: string) => void)[] = [];
		const cache = cached(() => new Promise<string>((resolve) => pending.push(resolve)), {
			ttlMs: TTL,
		});
		const older = cache.get();
		const newer = cache.reload();
		pending[1]?.('new');
		expect(await newer).toBe('new');
		pending[0]?.('old');
		expect(await older).toBe('old');
		expect(cache.last()).toBe('new');
	});

	test('without minGapMs the gap is MISS_REFRESH_MS', async () => {
		let clock = 1_000_000;
		let loads = 0;
		const cache = cached(async () => ++loads, { ttlMs: TTL, now: () => clock });
		await cache.reload();
		clock += MISS_REFRESH_MS - 1;
		expect(await cache.reload()).toBe(1);
		clock += 1;
		expect(await cache.reload()).toBe(2);
		expect(MISS_REFRESH_MS).toBe(30_000);
	});

	test('without now the real clock runs the ttl', async () => {
		setSystemTime(new Date(1_000_000));
		let loads = 0;
		const cache = cached(async () => ++loads, { ttlMs: TTL });
		await cache.get();
		expect(await cache.get()).toBe(1);
		setSystemTime(new Date(1_000_000 + TTL));
		expect(await cache.get()).toBe(2);
	});
});

describe('cachedBy', () => {
	test('every key has its own value and its own gap', async () => {
		let clock = 1_000_000;
		const loads: string[] = [];
		const of = cachedBy(async (key) => `${key}${loads.push(key)}`, {
			ttlMs: TTL,
			minGapMs: 1000,
			now: () => clock,
		});
		expect(await of('a').get()).toBe('a1');
		expect(await of('b').get()).toBe('b2');
		expect(await of('a').get()).toBe('a1');
		expect(await of('a').reload()).toBe('a3');
		clock += 1;
		expect(await of('b').reload()).toBe('b4');
		expect(await of('a').reload()).toBe('a3');
		expect(loads).toEqual(['a', 'b', 'a', 'b']);
	});
});
