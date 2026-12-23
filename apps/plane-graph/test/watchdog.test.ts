// Adapted from apps/plane-miro/test/watchdog.test.ts (silence rules); the stale-sync tests are new.
import type { LogEntry } from '@alxwlw/plane-kit/log';
import { describe, expect, test } from 'bun:test';

import type { CopyData } from '../src/contract.ts';
import { Store } from '../src/store.ts';
import { checkHealth, newWatchdogState } from '../src/watchdog.ts';

const HOUR = 3_600_000;
const EMPTY: CopyData = { projects: [], states: [], labels: [], modules: [], items: [], edges: [] };
const T0 = Date.parse('2026-11-01T00:00:00.000Z');

function setup(tenants: string[] = ['initech']) {
	const store = new Store(':memory:');
	const logs: LogEntry[] = [];
	const state = newWatchdogState();
	const check = (now: number, startedAt = 0) =>
		checkHealth({
			tenants: tenants.map((id) => ({ id, silenceHours: 72 })),
			store,
			log: (e) => logs.push(e),
			now,
			startedAt,
			state,
		});
	const synced = (tenant: string, at: number) =>
		store.replaceCopy(tenant, EMPTY, new Date(at).toISOString());
	/** Like `check`, but the copy was just synced: only the silence rules are under test. */
	const checkSilence = async (now: number, startedAt = 0) => {
		for (const t of tenants) synced(t, now);
		await check(now, startedAt);
	};
	return { store, logs, check, checkSilence, synced };
}

describe('checkHealth: тишина Plane', () => {
	test('тишина дольше 72 ч → plane.silent один раз, событие → plane.alive', async () => {
		const { store, checkSilence: check, logs } = setup();
		store.deliveries.touch('initech', 0);
		await check(73 * HOUR + 5);
		expect(logs).toEqual([{ event: 'plane.silent', level: 'error', tenant: 'initech', hours: 73 }]);
		await check(90 * HOUR);
		expect(logs).toHaveLength(1);
		store.deliveries.touch('initech', 91 * HOUR);
		await check(92 * HOUR);
		expect(logs.at(-1)).toEqual({ event: 'plane.alive', tenant: 'initech' });
		expect(logs).toHaveLength(2);
		await check(93 * HOUR);
		expect(logs).toHaveLength(2);
	});

	test('ровно 72 ч — ещё не тревога, на мс больше — тревога', async () => {
		const { store, checkSilence: check, logs } = setup();
		store.deliveries.touch('initech', 1_000);
		await check(1_000 + 72 * HOUR);
		expect(logs).toEqual([]);
		await check(1_000 + 72 * HOUR + 1);
		expect(logs).toHaveLength(1);
	});
});

describe('checkHealth: давность сверки', () => {
	test('сверке больше 26 ч → watchdog.stale_sync (error) с часами; ровно 26 ч — ещё нет', async () => {
		const { store, check, logs, synced } = setup();
		store.deliveries.touch('initech', T0 + 26 * HOUR);
		synced('initech', T0);
		await check(T0 + 26 * HOUR, T0);
		expect(logs).toEqual([]);
		await check(T0 + 26 * HOUR + 1, T0);
		expect(logs).toEqual([
			{ event: 'watchdog.stale_sync', level: 'error', tenant: 'initech', hours: 26 },
		]);
	});

	test('раз в сутки на тенант: через 24 ч − 1 мс тихо, через 24 ч снова с новыми часами', async () => {
		const { store, check, logs, synced } = setup();
		synced('initech', T0);
		const first = T0 + 27 * HOUR;
		store.deliveries.touch('initech', first);
		await check(first, T0);
		store.deliveries.touch('initech', first + 24 * HOUR - 1);
		await check(first + HOUR, T0);
		await check(first + 24 * HOUR - 1, T0);
		expect(logs).toHaveLength(1);
		store.deliveries.touch('initech', first + 24 * HOUR);
		await check(first + 24 * HOUR, T0);
		expect(logs).toEqual([
			{ event: 'watchdog.stale_sync', level: 'error', tenant: 'initech', hours: 27 },
			{ event: 'watchdog.stale_sync', level: 'error', tenant: 'initech', hours: 51 },
		]);
	});

	test('удачная сверка снимает тревогу: после неё до 26 ч тихо', async () => {
		const { store, check, logs, synced } = setup();
		synced('initech', T0);
		store.deliveries.touch('initech', T0 + 30 * HOUR);
		await check(T0 + 30 * HOUR, T0);
		expect(logs).toHaveLength(1);
		synced('initech', T0 + 30 * HOUR);
		store.deliveries.touch('initech', T0 + 56 * HOUR);
		await check(T0 + 56 * HOUR, T0);
		expect(logs).toHaveLength(1);
	});

	test('копия не сверялась ни разу: отсчёт от startedAt', async () => {
		const { store, check, logs } = setup();
		store.deliveries.touch('initech', T0 + 26 * HOUR);
		await check(T0 + 26 * HOUR, T0);
		expect(logs).toEqual([]);
		await check(T0 + 26 * HOUR + 1, T0);
		expect(logs.map((l) => l.event)).toEqual(['watchdog.stale_sync']);
	});

	test('тенанты независимы: у одного старая сверка, у другого свежая', async () => {
		const { store, check, logs, synced } = setup(['old', 'fresh']);
		synced('old', T0);
		synced('fresh', T0 + 20 * HOUR);
		for (const t of ['old', 'fresh']) store.deliveries.touch(t, T0 + 30 * HOUR);
		await check(T0 + 30 * HOUR, T0);
		expect(logs).toEqual([
			{ event: 'watchdog.stale_sync', level: 'error', tenant: 'old', hours: 30 },
		]);
	});

	test('сбой хранилища одного тенанта не останавливает остальных', async () => {
		const { store, check, logs, synced } = setup(['a', 'b']);
		synced('b', T0);
		for (const t of ['a', 'b']) store.deliveries.touch(t, T0 + 30 * HOUR);
		const real = store.copy.bind(store);
		store.copy = (tenant: string) => {
			if (tenant === 'a') throw new TypeError('db');
			return real(tenant);
		};
		await check(T0 + 30 * HOUR, T0);
		expect(logs).toEqual([
			{
				event: 'watchdog.failed',
				level: 'error',
				tenant: 'a',
				error: 'TypeError',
				at: expect.stringMatching(/^test\/watchdog\.test\.ts:\d+$/),
			},
			{ event: 'watchdog.stale_sync', level: 'error', tenant: 'b', hours: 30 },
		]);
	});

	test('отказ правила тишины у одного тенанта — watchdog.failed, остальные проверены', async () => {
		const { store, check, logs, synced } = setup(['a', 'b']);
		for (const t of ['a', 'b']) synced(t, T0);
		const real = store.deliveries.checkSilence.bind(store.deliveries);
		store.deliveries.checkSilence = async (silence) => {
			if (silence.tenant === 'a') throw new TypeError('db');
			return real(silence);
		};
		await check(T0 + 30 * HOUR, T0);
		expect(logs).toEqual([
			{
				event: 'watchdog.failed',
				level: 'error',
				tenant: 'a',
				error: 'TypeError',
				at: expect.stringMatching(/^test\/watchdog\.test\.ts:\d+$/),
			},
			{ event: 'watchdog.stale_sync', level: 'error', tenant: 'b', hours: 30 },
		]);
	});
});
