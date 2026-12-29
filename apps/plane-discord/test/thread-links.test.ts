import { PlaneApiError } from '@alxwlw/plane-app/http';
import type { LogEntry } from '@alxwlw/plane-kit/log';
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { GatewayMessage } from '../src/discord/gateway.ts';
import { DiscordApiError } from '../src/discord/rest.ts';
import { createRuntime } from '../src/runtime.ts';
import { Store } from '../src/store.ts';
import { ThreadLinks } from '../src/thread-links.ts';
import { configOf } from './config-fixture.ts';
import { addProjects, archive, FakePlane } from './fake-plane.ts';

const APP = '999999999999999999';
const LINK = {
	tenant: 'acme',
	workItemId: 'item-1',
	channelId: 'chan-1',
	threadId: 'thread-1',
};
const BOUND = { ...LINK, projectId: 'proj-1' };

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDb(): string {
	const dir = mkdtempSync(join(tmpdir(), 'plane-discord-links-'));
	dirs.push(dir);
	return join(dir, 'state.sqlite');
}

const runtimeOver = (plane: FakePlane) =>
	createRuntime(configOf().tenants[0]!, { planeUrl: 'https://plane.example.com', plane });

function setup() {
	const db = new Database(':memory:');
	const lines: LogEntry[] = [];
	const links = new ThreadLinks(db, { applicationId: APP, log: (entry) => lines.push(entry) });
	/** A row written before projects were recorded: the interface cannot write one. */
	const seedOld = (link: typeof LINK) =>
		db
			.query(
				'INSERT INTO threads (tenant, work_item_id, channel_id, thread_id) VALUES (?, ?, ?, ?)',
			)
			.run(link.tenant, link.workItemId, link.channelId, link.threadId);
	const rows = () =>
		db
			.query<
				{ tenant: string; work_item_id: string; thread_id: string; project_id: string | null },
				[]
			>('SELECT tenant, work_item_id, thread_id, project_id FROM threads ORDER BY thread_id')
			.all();
	return { db, links, lines, seedOld, rows };
}

describe('ThreadLinks.bind', () => {
	test('binds a free thread', () => {
		const { links } = setup();
		expect(links.bind({ ...BOUND, channelId: 'chan-2', threadId: 'thread-2' })).toBeNull();
		expect(links.bind(BOUND)).toBeNull();
		expect(links.ofItem('acme', 'item-1')).toEqual([
			LINK,
			{ ...LINK, channelId: 'chan-2', threadId: 'thread-2' },
		]);
		expect(links.ofItem('other', 'item-1')).toEqual([]);
		expect(links.ofItem('acme', 'item-2')).toEqual([]);
	});

	test('binding the same thread to the same item again changes nothing', () => {
		const { links, rows } = setup();
		links.bind(BOUND);
		expect(links.bind(BOUND)).toBeNull();
		expect(rows()).toEqual([
			{ tenant: 'acme', work_item_id: 'item-1', thread_id: 'thread-1', project_id: 'proj-1' },
		]);
	});

	test('a thread held by another item of the tenant is refused', () => {
		const { links, rows } = setup();
		links.bind(BOUND);
		expect(links.bind({ ...BOUND, workItemId: 'item-2', projectId: 'proj-2' })).toEqual(LINK);
		expect(rows()).toEqual([
			{ tenant: 'acme', work_item_id: 'item-1', thread_id: 'thread-1', project_id: 'proj-1' },
		]);
	});

	test('another thread of the item in the same channel replaces the first', () => {
		const { links } = setup();
		links.bind(BOUND);
		expect(links.bind({ ...BOUND, threadId: 'thread-2' })).toBeNull();
		expect(links.ofItem('acme', 'item-1')).toEqual([{ ...LINK, threadId: 'thread-2' }]);
	});

	test.each([
		['the same item', 'item-1'],
		['another item', 'item-2'],
	])('a thread recorded under another tenant id is taken over: %s', (_, workItemId) => {
		const { links } = setup();
		links.bind({ ...BOUND, tenant: 'acme-old' });
		expect(links.bind({ ...BOUND, workItemId })).toBeNull();
		expect(links.ofItem('acme', workItemId)).toEqual([{ ...LINK, workItemId }]);
		expect(links.ofItem('acme-old', 'item-1')).toEqual([]);
	});

	test('the item has a thread in the channel and the new one is recorded under another tenant id', () => {
		const { links, rows } = setup();
		links.bind(BOUND);
		links.bind({ ...BOUND, tenant: 'acme-old', threadId: 'thread-2' });
		expect(links.bind({ ...BOUND, threadId: 'thread-2', projectId: 'proj-2' })).toBeNull();
		expect(rows()).toEqual([
			{ tenant: 'acme', work_item_id: 'item-1', thread_id: 'thread-2', project_id: 'proj-2' },
		]);
	});

	test('a write that fails leaves the previous binding', () => {
		const { db, links } = setup();
		links.bind({ ...BOUND, tenant: 'acme-old' });
		db.run(
			"CREATE TRIGGER no_insert BEFORE INSERT ON threads BEGIN SELECT RAISE(ABORT, 'no'); END",
		);
		expect(() => links.bind(BOUND)).toThrow('no');
		expect(links.ofItem('acme-old', 'item-1')).toEqual([{ ...LINK, tenant: 'acme-old' }]);
	});
});

describe('ThreadLinks.bindOpened', () => {
	const refused = (threadId: string, workItemId: string) => ({
		event: 'thread.not_bound',
		level: 'warn' as const,
		tenant: 'acme',
		item: workItemId,
		channel: 'chan-1',
		thread: threadId,
	});

	test('binds the thread the bot opened', () => {
		const { links, lines, rows } = setup();
		links.bindOpened(BOUND);
		expect(links.ofItem('acme', 'item-1')).toEqual([LINK]);
		expect(rows()[0]?.project_id).toBe('proj-1');
		expect(lines).toEqual([]);
	});

	test('a thread the item already has in the channel stays', () => {
		const { links, lines } = setup();
		links.bind(BOUND);
		links.bindOpened({ ...BOUND, threadId: 'thread-2' });
		expect(links.ofItem('acme', 'item-1')).toEqual([LINK]);
		expect(lines).toEqual([refused('thread-2', 'item-1')]);
	});

	test('the new thread is already bound to another item', () => {
		const { links, lines } = setup();
		links.bind(BOUND);
		links.bind({ ...BOUND, workItemId: 'item-2', threadId: 'thread-2' });
		links.bindOpened({ ...BOUND, threadId: 'thread-2' });
		expect(links.ofItem('acme', 'item-1')).toEqual([LINK]);
		expect(links.ofItem('acme', 'item-2')).toEqual([
			{ ...LINK, workItemId: 'item-2', threadId: 'thread-2' },
		]);
		expect(lines).toEqual([refused('thread-2', 'item-1')]);
	});

	test('the new thread is bound to another item and the item has none in the channel', () => {
		const { links, lines } = setup();
		links.bind({ ...BOUND, workItemId: 'item-2', threadId: 'thread-2' });
		links.bindOpened({ ...BOUND, workItemId: 'item-3', threadId: 'thread-2' });
		expect(links.ofItem('acme', 'item-3')).toEqual([]);
		expect(links.ofItem('acme', 'item-2')).toEqual([
			{ ...LINK, workItemId: 'item-2', threadId: 'thread-2' },
		]);
		expect(lines).toEqual([refused('thread-2', 'item-3')]);
	});
});

describe('ThreadLinks.dropIfGone', () => {
	const failureOf = (status: number, code: number | null) =>
		new DiscordApiError(status, 'POST', '/channels/thread-1/messages', code);
	const other = { ...LINK, workItemId: 'item-2', threadId: 'thread-2' };

	test.each([
		[404, 10003, true],
		[400, 10003, true],
		[403, 10003, true],
		[429, 10003, false],
		[500, 10003, false],
		[399, 10003, true],
		[0, null, false],
		[404, null, false],
		[404, 10008, false],
		[404, 10015, false],
	])('status %p, code %p → gone %p', (status, code, gone) => {
		const { links, lines } = setup();
		links.bind(BOUND);
		links.bind({ ...other, projectId: 'proj-1' });
		expect(links.dropIfGone(LINK, failureOf(status, code))).toBe(gone);
		expect(links.ofItem('acme', 'item-1')).toEqual(gone ? [] : [LINK]);
		expect(links.ofItem('acme', 'item-2')).toEqual([other]);
		expect(lines).toEqual(
			gone
				? [
						{
							event: 'notify.thread_gone',
							level: 'warn',
							tenant: 'acme',
							channel: 'chan-1',
							thread: 'thread-1',
						},
					]
				: [],
		);
	});

	test('a link that is no longer current: the thread bound since stays', () => {
		const { links } = setup();
		links.bind(BOUND);
		links.bind({ ...BOUND, threadId: 'thread-2' });
		expect(links.dropIfGone(LINK, failureOf(400, 10003))).toBe(true);
		expect(links.ofItem('acme', 'item-1')).toEqual([{ ...LINK, threadId: 'thread-2' }]);
	});

	test('an error that is not from the Discord API', () => {
		const { links, lines } = setup();
		links.bind(BOUND);
		const error = Object.assign(new Error('gone'), {
			status: 404,
			code: 10003,
			reason: 'no_channel',
		});
		expect(links.dropIfGone(LINK, error)).toBe(false);
		expect(links.ofItem('acme', 'item-1')).toEqual([LINK]);
		expect(lines).toEqual([]);
	});
});

describe('ThreadLinks.projectOf', () => {
	const projects = ['proj-a', 'proj-b', 'proj-c'].map((id) => ({
		id,
		identifier: id.toUpperCase(),
		name: id,
		archived: false,
	}));

	/** `item-1` lives in `home`; `proj-a` is the first project Plane is asked about. */
	function world(home = 'proj-a') {
		const plane = new FakePlane();
		addProjects(plane, projects);
		plane.server.addItem({
			id: 'item-1',
			project: home,
			sequence_id: 7,
			name: 'Item',
			state: 'state-1',
		});
		const list = spyOn(plane, 'listProjects');
		const rt = runtimeOver(plane);
		/** Runs `change` while the first question to Plane is in flight. */
		const meanwhile = (change: () => void) => {
			const ask = plane.getWorkItem.bind(plane);
			let done = false;
			plane.getWorkItem = async (projectId, workItemId) => {
				if (!done) {
					done = true;
					change();
				}
				return ask(projectId, workItemId);
			};
		};
		return { ...setup(), plane, rt, list, meanwhile };
	}

	test('a recorded project is answered without Plane', async () => {
		const { links, rt, plane, list } = world();
		links.bind(BOUND);
		const ask = spyOn(plane, 'getWorkItem');
		expect(await links.projectOf(rt, LINK)).toBe('proj-1');
		expect(ask).not.toHaveBeenCalled();
		expect(list).not.toHaveBeenCalled();
	});

	test('an old row: the project is found and recorded', async () => {
		const { links, rt, plane, seedOld, rows } = world();
		seedOld(LINK);
		seedOld({ ...LINK, channelId: 'chan-2', threadId: 'thread-2' });
		const ask = spyOn(plane, 'getWorkItem');
		expect(await links.projectOf(rt, LINK)).toBe('proj-a');
		expect(ask).toHaveBeenCalledTimes(1);
		expect(rows().map((r) => r.project_id)).toEqual(['proj-a', null]);
		expect(await links.projectOf(rt, LINK)).toBe('proj-a');
		expect(ask).toHaveBeenCalledTimes(1);
	});

	test.failing('DX-330: an old row: the item of the second project is found', async () => {
		const { links, rt, plane, seedOld, rows } = world('proj-b');
		seedOld(LINK);
		const ask = spyOn(plane, 'getWorkItem');
		expect(await links.projectOf(rt, LINK)).toBe('proj-b');
		expect(ask).toHaveBeenCalledTimes(2);
		expect(rows()[0]?.project_id).toBe('proj-b');
	});

	test('an old row whose item is archived in the only project', async () => {
		const { links, rt, plane, seedOld, rows } = world();
		for (const id of ['proj-b', 'proj-c']) plane.server.projects.delete(id);
		archive(plane, 'item-1');
		seedOld(LINK);
		const ask = spyOn(plane, 'getWorkItem');
		expect(await links.projectOf(rt, LINK)).toBeNull();
		expect(ask).toHaveBeenCalledTimes(1);
		expect(rows()[0]?.project_id).toBeNull();
		expect(await links.projectOf(rt, LINK)).toBeNull();
		expect(ask).toHaveBeenCalledTimes(2);
	});

	test.failing('DX-330: an old row whose item is nowhere', async () => {
		const { links, rt, plane, seedOld, rows } = world();
		const lost = { ...LINK, workItemId: 'item-9' };
		seedOld(lost);
		const ask = spyOn(plane, 'getWorkItem');
		expect(await links.projectOf(rt, lost)).toBeNull();
		expect(ask).toHaveBeenCalledTimes(3);
		expect(rows()[0]?.project_id).toBeNull();
		expect(await links.projectOf(rt, lost)).toBeNull();
		expect(ask).toHaveBeenCalledTimes(6);
	});

	test('a failure of Plane other than 404 is thrown', async () => {
		const { links, rt, plane, seedOld, rows } = world();
		seedOld(LINK);
		plane.getWorkItem = async () => {
			throw new PlaneApiError(500, 'GET', '/work-items/');
		};
		const error = await links.projectOf(rt, LINK).then(
			() => null,
			(thrown: unknown) => thrown,
		);
		expect(error).toBeInstanceOf(PlaneApiError);
		expect((error as PlaneApiError).status).toBe(500);
		expect(rows()[0]?.project_id).toBeNull();
	});

	test('a 404 that is not from Plane is thrown', async () => {
		const { links, rt, plane, seedOld } = world();
		seedOld(LINK);
		const foreign = Object.assign(new Error('not plane'), { status: 404 });
		plane.getWorkItem = async () => {
			throw foreign;
		};
		await expect(links.projectOf(rt, LINK)).rejects.toBe(foreign);
	});

	test('a thread bound anew while Plane is asked keeps its new link: the item got another thread', async () => {
		const { links, rt, seedOld, rows, meanwhile } = world();
		seedOld(LINK);
		meanwhile(() => links.bind({ ...LINK, threadId: 'thread-2', projectId: 'proj-manual' }));
		expect(await links.projectOf(rt, LINK)).toBe('proj-a');
		expect(rows()).toEqual([
			{ tenant: 'acme', work_item_id: 'item-1', thread_id: 'thread-2', project_id: 'proj-manual' },
		]);
	});

	test('a thread bound anew while Plane is asked keeps its new link: the thread got another item', async () => {
		const { links, rt, seedOld, meanwhile, rows } = world();
		seedOld(LINK);
		meanwhile(() => {
			links.bind({ ...LINK, threadId: 'thread-2', projectId: 'proj-1' });
			links.bind({ ...LINK, workItemId: 'item-2', projectId: 'proj-manual' });
		});
		expect(await links.projectOf(rt, LINK)).toBe('proj-a');
		expect(rows()[0]).toEqual({
			tenant: 'acme',
			work_item_id: 'item-2',
			thread_id: 'thread-1',
			project_id: 'proj-manual',
		});
	});

	test('a project recorded for the same binding while Plane is asked stays', async () => {
		const { links, rt, seedOld, rows, meanwhile } = world();
		seedOld(LINK);
		meanwhile(() => links.bind({ ...LINK, projectId: 'proj-manual' }));
		expect(await links.projectOf(rt, LINK)).toBe('proj-a');
		expect(rows()[0]?.project_id).toBe('proj-manual');
	});

	test('an old row of another item on the same thread is not written', async () => {
		const { db, links, rt, seedOld, rows, meanwhile } = world();
		seedOld(LINK);
		meanwhile(() => db.run("UPDATE threads SET work_item_id = 'item-2'"));
		await links.projectOf(rt, LINK);
		expect(rows()[0]?.project_id).toBeNull();
	});

	test('the project of another item that holds the thread now is not answered', async () => {
		const { links, rt } = world();
		links.bind({ ...BOUND, workItemId: 'item-2' });
		expect(await links.projectOf(rt, LINK)).toBe('proj-a');
	});
});

describe('ThreadLinks.moved', () => {
	test('every thread of the item takes the new project; other items and tenants keep theirs', () => {
		const { links, rows, seedOld } = setup();
		links.bind(BOUND);
		// written before projects were recorded
		seedOld({ ...LINK, channelId: 'chan-2', threadId: 'thread-2' });
		links.bind({ ...BOUND, workItemId: 'item-2', threadId: 'thread-3' });
		links.bind({ ...BOUND, tenant: 'other', threadId: 'thread-4' });

		expect(links.moved('acme', 'item-1', 'proj-2')).toBe(2);
		expect(rows().map((r) => [r.thread_id, r.project_id])).toEqual([
			['thread-1', 'proj-2'],
			['thread-2', 'proj-2'],
			['thread-3', 'proj-1'],
			['thread-4', 'proj-1'],
		]);
		// a repeated call changes nothing and counts the same threads
		expect(links.moved('acme', 'item-1', 'proj-2')).toBe(2);
		expect(links.moved('acme', 'item-9', 'proj-2')).toBe(0);
	});
});

describe('ThreadLinks.incoming', () => {
	const message = (over: Partial<GatewayMessage> = {}): GatewayMessage => ({
		id: 'msg-1',
		channelId: 'thread-1',
		guildId: 'guild-1',
		type: 0,
		content: 'text',
		author: { id: 'person-1', name: 'Person', bot: false },
		webhookId: null,
		applicationId: null,
		attachments: [],
		mentions: [],
		...over,
	});

	function bound() {
		const world = setup();
		world.links.bind(BOUND);
		world.links.rememberWebhook('chan-1', { id: 'wh-own', token: 'tok-1' });
		return world;
	}

	test('a message in a thread without a link', () => {
		expect(bound().links.incoming(message({ channelId: 'thread-9' }))).toBeNull();
	});

	test.each([
		['a person', {}],
		['a webhook of somebody else', { webhookId: 'wh-other' }],
		['another application', { applicationId: '888888888888888888' }],
		['a message of type 18', { type: 18 }],
	])('%s → the link', (_, over) => {
		expect(bound().links.incoming(message(over))).toEqual(LINK);
	});

	test.each([
		['our application', { applicationId: APP }],
		['our bot as the author', { author: { id: APP, name: 'Plane', bot: true } }],
		['a remembered webhook', { webhookId: 'wh-own' }],
	])('%s → null', (_, over) => {
		expect(bound().links.incoming(message(over))).toBeNull();
	});

	test('a webhook replaced in its channel is no longer ours', () => {
		const { links } = bound();
		links.rememberWebhook('chan-1', { id: 'wh-new', token: 'tok-2' });
		expect(links.incoming(message({ webhookId: 'wh-own' }))).toEqual(LINK);
		expect(links.incoming(message({ webhookId: 'wh-new' }))).toBeNull();
	});

	test('a webhook remembered for another channel leaves the former one', () => {
		const world = setup();
		world.links.bind(BOUND);
		world.links.rememberWebhook('chan-1', { id: 'wh-1', token: 'tok-1' });
		world.links.rememberWebhook('chan-3', { id: 'wh-3', token: 'tok-3' });
		world.links.rememberWebhook('chan-2', { id: 'wh-1', token: 'tok-1' });
		expect(world.links.webhookOf('chan-2')).toEqual({ id: 'wh-1', token: 'tok-1' });
		expect(world.links.webhookOf('chan-1')).toBeNull();
		expect(world.links.webhookOf('chan-3')).toEqual({ id: 'wh-3', token: 'tok-3' });
		expect(world.links.incoming(message({ webhookId: 'wh-1' }))).toBeNull();
	});
});

describe('ThreadLinks echo and webhooks', () => {
	test('isOwnActor is true for the bot only', async () => {
		const { links } = setup();
		const rt = runtimeOver(new FakePlane());
		expect(await links.isOwnActor(rt, 'bot-1')).toBe(true);
		expect(await links.isOwnActor(rt, 'person-1')).toBe(false);
	});

	test('webhookOf answers the webhook remembered for the channel', () => {
		const { links } = setup();
		expect(links.webhookOf('chan-1')).toBeNull();
		links.rememberWebhook('chan-1', { id: 'wh-1', token: 'tok-1' });
		expect(links.webhookOf('chan-1')).toEqual({ id: 'wh-1', token: 'tok-1' });
		expect(links.webhookOf('chan-2')).toBeNull();
		links.rememberWebhook('chan-1', { id: 'wh-2', token: 'tok-2' });
		expect(links.webhookOf('chan-1')).toEqual({ id: 'wh-2', token: 'tok-2' });
	});
});

describe('ThreadLinks schema through Store', () => {
	const opts = { applicationId: APP, log: () => {} };
	const columns = (path: string) => {
		const probe = new Database(path, { readonly: true });
		const names = probe
			.query<{ name: string }, []>('PRAGMA table_info(threads)')
			.all()
			.map((c) => c.name);
		probe.close();
		return names;
	};

	test('a database without project_id gets the column once, its rows intact', async () => {
		const path = tempDb();
		const old = new Database(path, { create: true });
		old.run(
			`CREATE TABLE threads (
				tenant TEXT NOT NULL,
				work_item_id TEXT NOT NULL,
				channel_id TEXT NOT NULL,
				thread_id TEXT NOT NULL UNIQUE,
				PRIMARY KEY (tenant, work_item_id, channel_id)
			)`,
		);
		old.run("INSERT INTO threads VALUES ('acme', 'item-1', 'chan-1', 'thread-1')");
		old.close();
		const all = ['tenant', 'work_item_id', 'channel_id', 'thread_id', 'project_id'];
		const first = new Store(path);
		expect(first.threadLinks(opts).ofItem('acme', 'item-1')).toEqual([LINK]);
		first.close();
		expect(columns(path)).toEqual(all);
		const second = new Store(path);
		expect(second.threadLinks(opts).ofItem('acme', 'item-1')).toEqual([LINK]);
		second.close();
		expect(columns(path)).toEqual(all);
	});

	test('a database without the webhooks table gets it', () => {
		const path = tempDb();
		const old = new Database(path, { create: true });
		old.run('CREATE TABLE seen (key TEXT PRIMARY KEY, at INTEGER NOT NULL)');
		old.close();
		const store = new Store(path);
		const links = store.threadLinks(opts);
		links.rememberWebhook('chan-1', { id: 'wh-1', token: 'tok-1' });
		expect(links.webhookOf('chan-1')).toEqual({ id: 'wh-1', token: 'tok-1' });
		store.close();
	});

	test('a link survives close and a second open', () => {
		const path = tempDb();
		const first = new Store(path);
		first.threadLinks(opts).bind(BOUND);
		first.close();
		const second = new Store(path);
		expect(second.threadLinks(opts).ofItem('acme', 'item-1')).toEqual([LINK]);
		second.close();
	});
});
