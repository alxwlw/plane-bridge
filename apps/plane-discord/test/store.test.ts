import type { LogEntry } from '@alxwlw/plane-kit/log';
import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import type { ThreadLink } from '../src/thread-links.ts';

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

describe('Store.moveItem', () => {
	const APP = '999999999999999999';

	/** A store on disk and a second connection to its file, for what the interface cannot write or show. */
	function world() {
		const dir = mkdtempSync(join(tmpdir(), 'plane-discord-store-'));
		dirs.push(dir);
		const path = join(dir, 'state.sqlite');
		const store = new Store(path);
		const raw = new Database(path);
		const links = store.threadLinks({ applicationId: APP, log: () => {} });
		const bind = (threadId: string, over: Partial<ThreadLink> = {}) =>
			links.bind({
				tenant: 'acme',
				workItemId: 'item-1',
				channelId: 'chan-1',
				projectId: 'proj-1',
				...over,
				threadId,
			});
		/** [thread, project] of every bound thread. */
		const threads = () =>
			raw
				.query<{ thread_id: string; project_id: string | null }, []>(
					'SELECT thread_id, project_id FROM threads ORDER BY thread_id',
				)
				.all()
				.map((row) => [row.thread_id, row.project_id]);
		const message = (tenant: string, id: string) => store.getDiscordItem(tenant, id);
		const file = (tenant: string, workItemId: string) =>
			store.intakeRequests.file(
				{ tenant, workItemId, projectId: 'proj-1', channelId: 'chan-1', messageId: 'msg-1' },
				1,
			);
		const requested = (tenant: string) =>
			store.intakeRequests.due(tenant, 10).map((r) => [r.workItemId, r.projectId]);
		return { store, raw, bind, threads, message, file, requested };
	}

	test('every thread of the item takes the new project; other items and tenants keep theirs', () => {
		const w = world();
		w.bind('thread-1');
		// written before projects were recorded
		w.raw.run(
			"INSERT INTO threads (tenant, work_item_id, channel_id, thread_id) VALUES ('acme', 'item-1', 'chan-2', 'thread-2')",
		);
		w.bind('thread-3', { workItemId: 'item-2' });
		w.bind('thread-4', { tenant: 'other' });

		expect(w.store.moveItem('acme', 'item-1', 'proj-2')).toBe(2);
		expect(w.threads()).toEqual([
			['thread-1', 'proj-2'],
			['thread-2', 'proj-2'],
			['thread-3', 'proj-1'],
			['thread-4', 'proj-1'],
		]);
		// a repeated call changes nothing and counts the same threads
		expect(w.store.moveItem('acme', 'item-1', 'proj-2')).toBe(2);
		expect(w.store.moveItem('acme', 'item-9', 'proj-2')).toBe(0);
	});

	test('every message of the item takes the new project, and only those', () => {
		const w = world();
		w.store.putDiscordItem('acme', 'msg-1', 'proj-1', 'item-1');
		w.store.putDiscordItem('acme', 'msg-2', 'proj-1', 'item-1');
		w.store.putDiscordItem('acme', 'msg-3', 'proj-1', 'item-2');
		w.store.putDiscordItem('other', 'msg-1', 'proj-1', 'item-1');
		// no thread of it: the messages are not counted
		expect(w.store.moveItem('acme', 'item-1', 'proj-2')).toBe(0);
		expect([
			w.message('acme', 'msg-1'),
			w.message('acme', 'msg-2'),
			w.message('acme', 'msg-3'),
			w.message('other', 'msg-1'),
		]).toEqual([
			{ projectId: 'proj-2', workItemId: 'item-1' },
			{ projectId: 'proj-2', workItemId: 'item-1' },
			{ projectId: 'proj-1', workItemId: 'item-2' },
			{ projectId: 'proj-1', workItemId: 'item-1' },
		]);
	});

	test('the request of the item takes the new project, and only that one', () => {
		const w = world();
		w.file('acme', 'item-1');
		w.file('acme', 'item-2');
		w.file('other', 'item-1');
		expect(w.store.moveItem('acme', 'item-1', 'proj-2')).toBe(0);
		expect(w.requested('acme')).toEqual([
			['item-1', 'proj-2'],
			['item-2', 'proj-1'],
		]);
		expect(w.requested('other')).toEqual([['item-1', 'proj-1']]);
	});

	test.each(['threads', 'discord_items', 'intake_requests'])(
		'a write that %s refuses leaves the other two as they were',
		(table) => {
			const w = world();
			w.bind('thread-1');
			w.store.putDiscordItem('acme', 'msg-1', 'proj-1', 'item-1');
			w.file('acme', 'item-1');
			w.raw.run(
				`CREATE TRIGGER refuse BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(ABORT, 'refused'); END`,
			);
			expect(() => w.store.moveItem('acme', 'item-1', 'proj-2')).toThrow('refused');
			expect(w.threads()).toEqual([['thread-1', 'proj-1']]);
			expect(w.message('acme', 'msg-1')?.projectId).toBe('proj-1');
			expect(w.requested('acme')).toEqual([['item-1', 'proj-1']]);
		},
	);

	test('works on a store nobody asked for the thread links yet', () => {
		const store = new Store(':memory:');
		expect(store.moveItem('acme', 'item-1', 'proj-2')).toBe(0);
	});
});
