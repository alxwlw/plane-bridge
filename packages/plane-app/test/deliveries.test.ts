import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { LogEntry } from '@alxwlw/plane-kit/log';
import { Database } from 'bun:sqlite';
import { afterAll, expect, test } from 'bun:test';

import { Deliveries, type SilenceNews } from '../src/webhook.ts';

const T0 = Date.parse('2026-11-01T00:00:00.000Z');
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const dir = mkdtempSync(join(tmpdir(), 'plane-app-deliveries-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function fresh() {
	const db = new Database(':memory:');
	const deliveries = new Deliveries(db);
	const lines: LogEntry[] = [];
	/** One check of `initech`, 72 hours, started at T0, at the given moment. */
	const check = (
		now: number,
		over: Partial<Parameters<Deliveries['checkSilence']>[0]> = {},
	): Promise<void> =>
		deliveries.checkSilence({
			tenant: 'initech',
			silenceHours: 72,
			now,
			startedAt: T0,
			log: (entry) => lines.push(entry),
			...over,
		});
	return { db, deliveries, lines, check };
}

const silent = { event: 'plane.silent', level: 'error', tenant: 'initech', hours: 72 } as const;
const alive = { event: 'plane.alive', tenant: 'initech' } as const;

test('claim: первый раз true, повтор false, другой ключ true', () => {
	const { deliveries } = fresh();
	expect(deliveries.claim('plane:initech:a', T0)).toBe(true);
	expect(deliveries.claim('plane:initech:a', T0 + 1)).toBe(false);
	expect(deliveries.claim('plane:initech:b', T0 + 2)).toBe(true);
});

test('prune забывает ключи старше 30 суток', () => {
	const { deliveries } = fresh();
	deliveries.claim('k', T0);
	deliveries.prune(T0 + 30 * DAY);
	expect(deliveries.claim('k', T0 + 30 * DAY)).toBe(false);
	deliveries.prune(T0 + 30 * DAY + 1);
	expect(deliveries.claim('k', T0 + 30 * DAY + 1)).toBe(true);
});

test('ровно silenceHours — не тревога, на миллисекунду больше — тревога', async () => {
	const { deliveries, lines, check } = fresh();
	deliveries.touch('initech', T0 + HOUR);
	await check(T0 + 73 * HOUR);
	expect(lines).toEqual([]);
	await check(T0 + 73 * HOUR + 1);
	expect(lines).toStrictEqual([silent]);
});

test('тревога одна, возвращение одно, потом снова тревога', async () => {
	const { deliveries, lines, check } = fresh();
	await check(T0 + 72 * HOUR + 1);
	await check(T0 + 80 * HOUR);
	expect(lines).toStrictEqual([silent]);
	const back = T0 + 81 * HOUR;
	deliveries.touch('initech', back);
	await check(back + 1);
	expect(lines).toStrictEqual([silent, alive]);
	await check(back + 2);
	expect(lines).toStrictEqual([silent, alive]);
	await check(back + 72 * HOUR + 1);
	expect(lines).toStrictEqual([silent, alive, silent]);
});

test('доставка ровно в момент тревоги — не возвращение; на миллисекунду позже — возвращение', async () => {
	const { deliveries, lines, check } = fresh();
	const alerted = T0 + 72 * HOUR + 1;
	await check(alerted);
	deliveries.touch('initech', alerted);
	await check(alerted + 10);
	expect(lines).toStrictEqual([silent]);
	deliveries.touch('initech', alerted + 1);
	await check(alerted + 10);
	expect(lines).toStrictEqual([silent, alive]);
});

test('тенант без доставок считается от startedAt', async () => {
	const { lines, check } = fresh();
	const startedAt = T0 + 100 * HOUR;
	await check(startedAt + 72 * HOUR, { startedAt });
	expect(lines).toEqual([]);
	await check(startedAt + 72 * HOUR + 1, { startedAt });
	expect(lines).toStrictEqual([silent]);
});

test('у тенантов свои пороги и свои отметки', async () => {
	const { deliveries, lines, check } = fresh();
	await check(T0 + 2 * HOUR, { silenceHours: 1 });
	await check(T0 + 2 * HOUR, { tenant: 'other', silenceHours: 72 });
	expect(lines).toStrictEqual([{ ...silent, hours: 2 }]);
	// The delivery of one tenant is not the return of another.
	deliveries.touch('other', T0 + 3 * HOUR);
	await check(T0 + 3 * HOUR + 1, { silenceHours: 1 });
	expect(lines).toStrictEqual([{ ...silent, hours: 2 }]);
	// Nor does the open alert of one tenant hold back the alert of another, counted from its own delivery.
	await check(T0 + 76 * HOUR, { tenant: 'other', silenceHours: 72 });
	const both = [
		{ ...silent, hours: 2 },
		{ ...silent, tenant: 'other', hours: 73 },
	];
	expect(lines).toStrictEqual(both);
	// The mark of that alert is its own too: the next check stays quiet.
	await check(T0 + 77 * HOUR, { tenant: 'other', silenceHours: 72 });
	expect(lines).toStrictEqual(both);
	// The return of the second tenant clears its own mark: the next check says nothing more.
	deliveries.touch('other', T0 + 78 * HOUR);
	await check(T0 + 78 * HOUR + 1, { tenant: 'other', silenceHours: 72 });
	await check(T0 + 78 * HOUR + 2, { tenant: 'other', silenceHours: 72 });
	expect(lines).toStrictEqual([...both, { ...alive, tenant: 'other' }]);
});

test('tell идёт раньше строки лога и получает новость', async () => {
	const { db, deliveries, check } = fresh();
	const steps: string[] = [];
	/** `alerted_at` as stored when the line is written: the mark comes after it. */
	const marks: (number | null)[] = [];
	const stored = db.query<{ alerted_at: number | null }, []>(
		"SELECT alerted_at FROM heartbeat WHERE tenant = 'initech'",
	);
	const over = {
		log: (entry: LogEntry) => {
			steps.push(`log:${entry.event}`);
			marks.push(stored.get()?.alerted_at ?? null);
		},
		tell: async (news: SilenceNews) => {
			await Promise.resolve();
			steps.push(news.kind === 'silent' ? `tell:silent:${news.hours}` : 'tell:alive');
		},
	};
	await check(T0 + 73 * HOUR + 1, over);
	deliveries.touch('initech', T0 + 74 * HOUR);
	await check(T0 + 74 * HOUR + 1, over);
	expect(steps).toEqual(['tell:silent:73', 'log:plane.silent', 'tell:alive', 'log:plane.alive']);
	expect(marks).toEqual([null, T0 + 73 * HOUR + 1]);
});

test('tell бросил → ошибка у вызывающего, ни строки, ни отметки; следующая проверка повторяет', async () => {
	const { deliveries, lines, check } = fresh();
	const told: string[] = [];
	const failing = async () => {
		throw new Error('send failed');
	};
	const tell = async (news: SilenceNews) => void told.push(news.kind);

	await expect(check(T0 + 72 * HOUR + 1, { tell: failing })).rejects.toThrow('send failed');
	expect(lines).toEqual([]);
	await check(T0 + 72 * HOUR + 2, { tell });
	expect(told).toEqual(['silent']);
	expect(lines).toStrictEqual([silent]);

	deliveries.touch('initech', T0 + 80 * HOUR);
	await expect(check(T0 + 80 * HOUR + 1, { tell: failing })).rejects.toThrow('send failed');
	expect(lines).toStrictEqual([silent]);
	await check(T0 + 80 * HOUR + 2, { tell });
	expect(told).toEqual(['silent', 'alive']);
	expect(lines).toStrictEqual([silent, alive]);
});

test('heartbeat без alerted_at получает колонку, время доставки цело', async () => {
	const db = new Database(':memory:');
	db.run('CREATE TABLE heartbeat (tenant TEXT PRIMARY KEY, last_event_at INTEGER)');
	db.run('INSERT INTO heartbeat (tenant, last_event_at) VALUES (?, ?)', ['initech', T0]);
	const deliveries = new Deliveries(db);
	const lines: LogEntry[] = [];
	// startedAt is the moment of the check: a lost delivery time would mean no alert.
	const check = () =>
		deliveries.checkSilence({
			tenant: 'initech',
			silenceHours: 72,
			now: T0 + 73 * HOUR,
			startedAt: T0 + 73 * HOUR,
			log: (entry) => lines.push(entry),
		});
	await check();
	await check();
	expect(lines).toStrictEqual([{ ...silent, hours: 73 }]);
	expect(() => new Deliveries(db)).not.toThrow();
});

test('строки прежних баз discord и miro узнаются', async () => {
	const db = new Database(':memory:');
	db.run('CREATE TABLE seen (key TEXT PRIMARY KEY, at INTEGER NOT NULL)');
	db.run(
		`CREATE TABLE heartbeat (
			tenant TEXT PRIMARY KEY,
			last_event_at INTEGER,
			alerted_at INTEGER
		)`,
	);
	db.run('INSERT INTO seen (key, at) VALUES (?, ?)', ['plane:initech:k1', T0]);
	db.run('INSERT INTO heartbeat (tenant, last_event_at, alerted_at) VALUES (?, ?, ?)', [
		'initech',
		T0,
		T0 + 73 * HOUR,
	]);
	const deliveries = new Deliveries(db);
	const lines: LogEntry[] = [];
	const check = (now: number) =>
		deliveries.checkSilence({
			tenant: 'initech',
			silenceHours: 72,
			now,
			startedAt: T0,
			log: (entry) => lines.push(entry),
		});
	expect(deliveries.claim('plane:initech:k1', T0 + HOUR)).toBe(false);
	await check(T0 + 200 * HOUR);
	expect(lines).toEqual([]);
	deliveries.touch('initech', T0 + 74 * HOUR);
	await check(T0 + 200 * HOUR);
	expect(lines).toStrictEqual([alive]);
});

test('тревога переживает повторное открытие файла', async () => {
	const path = join(dir, 'state.db');
	const lines: LogEntry[] = [];
	const check = (deliveries: Deliveries, now: number) =>
		deliveries.checkSilence({
			tenant: 'initech',
			silenceHours: 72,
			now,
			startedAt: T0,
			log: (entry) => lines.push(entry),
		});
	const first = new Database(path, { create: true });
	await check(new Deliveries(first), T0 + 72 * HOUR + 1);
	first.close();

	const second = new Database(path);
	await check(new Deliveries(second), T0 + 200 * HOUR);
	second.close();
	expect(lines).toStrictEqual([silent]);
});
