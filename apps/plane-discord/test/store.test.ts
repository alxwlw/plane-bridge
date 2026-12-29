import type { LogEntry } from '@alxwlw/plane-kit/log';
import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('Store', () => {
	test('discord item: put/get; тот же message id в другом тенанте → null', () => {
		const store = new Store(':memory:');
		store.putDiscordItem('acme', 'msg-1', 'proj-1', 'item-1');
		expect(store.getDiscordItem('acme', 'msg-1')).toEqual({
			projectId: 'proj-1',
			workItemId: 'item-1',
		});
		expect(store.getDiscordItem('other', 'msg-1')).toBeNull();
		expect(store.getDiscordItem('acme', 'msg-2')).toBeNull();
		store.putDiscordItem('acme', 'msg-1', 'proj-2', 'item-2');
		expect(store.getDiscordItem('acme', 'msg-1')).toEqual({
			projectId: 'proj-2',
			workItemId: 'item-2',
		});
	});

	test('moveDiscordItems: every message of the item takes the new project, and only those', () => {
		const store = new Store(':memory:');
		store.putDiscordItem('acme', 'msg-1', 'proj-1', 'item-1');
		store.putDiscordItem('acme', 'msg-2', 'proj-1', 'item-1');
		store.putDiscordItem('acme', 'msg-3', 'proj-1', 'item-2');
		store.putDiscordItem('other', 'msg-1', 'proj-1', 'item-1');
		store.moveDiscordItems('acme', 'item-1', 'proj-2');
		expect(
			[
				['acme', 'msg-1'],
				['acme', 'msg-2'],
				['acme', 'msg-3'],
				['other', 'msg-1'],
			].map(([tenant, message]) => store.getDiscordItem(tenant!, message!)),
		).toEqual([
			{ projectId: 'proj-2', workItemId: 'item-1' },
			{ projectId: 'proj-2', workItemId: 'item-1' },
			{ projectId: 'proj-1', workItemId: 'item-2' },
			{ projectId: 'proj-1', workItemId: 'item-1' },
		]);
	});

	test('файл на диске переживает close и повторное открытие', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'plane-discord-store-'));
		dirs.push(dir);
		const path = join(dir, 'state.sqlite');
		const first = new Store(path);
		first.deliveries.claim('k', 1000);
		first.putDiscordItem('acme', 'msg-1', 'proj-1', 'item-1');
		first.deliveries.touch('acme', 42);
		first.close();
		expect(() => first.deliveries.claim('k', 1500)).toThrow();
		const second = new Store(path);
		expect(second.deliveries.claim('k', 2000)).toBe(false);
		expect(second.getDiscordItem('acme', 'msg-1')).toEqual({
			projectId: 'proj-1',
			workItemId: 'item-1',
		});
		// the time of the delivery is kept: silent one millisecond past an hour after it, not earlier
		const lines: LogEntry[] = [];
		const check = (now: number) =>
			second.deliveries.checkSilence({
				tenant: 'acme',
				silenceHours: 1,
				now,
				startedAt: now,
				log: (entry) => lines.push(entry),
			});
		await check(3_600_042);
		expect(lines).toEqual([]);
		await check(3_600_043);
		expect(lines.map((l) => l.event)).toEqual(['plane.silent']);
		second.close();
	});

	test('close сворачивает WAL: файла -wal на диске нет', () => {
		const dir = mkdtempSync(join(tmpdir(), 'plane-discord-store-'));
		dirs.push(dir);
		const path = join(dir, 'state.sqlite');
		const store = new Store(path);
		store.deliveries.touch('acme', 1);
		store.close();
		expect(existsSync(`${path}-wal`)).toBe(false);
	});

	test('файловая база открывается в режиме WAL', () => {
		const dir = mkdtempSync(join(tmpdir(), 'plane-discord-store-'));
		dirs.push(dir);
		const path = join(dir, 'state.sqlite');
		new Store(path).close();
		const probe = new Database(path, { readonly: true });
		expect(
			probe.query<{ journal_mode: string }, []>('PRAGMA journal_mode').get()?.journal_mode,
		).toBe('wal');
		probe.close();
	});
});
