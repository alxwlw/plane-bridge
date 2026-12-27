import { path, PlaneApiError } from '@alxwlw/plane-app/http';
import { describe, expect, test } from 'bun:test';

import { idOf, PlaneServer, staged } from '../src/index.ts';

function seeded(): PlaneServer {
	const server = new PlaneServer();
	server.addProject({ id: 'p', identifier: 'ENG' });
	server.addState({ id: 'st-todo', project: 'p', name: 'Todo', group: 'unstarted' });
	server.addState({ id: 'st-done', project: 'p', name: 'Done', group: 'completed' });
	server.addCollection({ id: 'c1', name: 'open', access: 0, owned_by_id: 'u1' });
	server.addCollection({ id: 'c2', name: 'closed', members: ['u2', 'u3'] });
	return server;
}

const status = async (call: Promise<unknown>): Promise<number> => {
	const error: unknown = await call.then(
		() => null,
		(e: unknown) => e,
	);
	if (!(error instanceof PlaneApiError)) throw new Error(`no PlaneApiError: ${String(error)}`);
	return error.status;
};

const history = (id: string) => path`/projects/p/work-items/${id}/activities/`;

describe('the history of a work item', () => {
	test('a work item begins with the record of its making', async () => {
		const server = seeded();
		const item = server.addItem({ project: 'p', created_by: 'u7' });
		expect(await server.http().listAll(history(item.id))).toEqual([
			{
				id: expect.any(String),
				project: 'p',
				issue: item.id,
				verb: 'created',
				field: null,
				old_value: null,
				new_value: null,
				old_identifier: null,
				new_identifier: null,
				actor: 'u7',
				created_at: item.created_at,
				created_via: { id: 'fake-token', kind: 'api_token' },
			},
		]);
		expect(item.last_activity_at).toBe(item.created_at);
	});

	test('a change of state is a record and moves the last activity; the same state again is neither', async () => {
		const server = seeded();
		const item = server.addItem({ project: 'p', state: 'st-todo' });
		const other = server.addItem({ project: 'p' });
		const http = server.http();
		const route = path`/projects/p/work-items/${item.id}/`;
		await http.request('PATCH', route, { body: { state: 'st-done' } });
		const rows = await http.listAll(history(item.id));
		expect(rows.map((row) => row.issue)).toEqual([item.id, item.id]);
		expect(rows[1]).toMatchObject({
			verb: 'updated',
			field: 'state',
			old_value: 'Todo',
			new_value: 'Done',
			old_identifier: 'st-todo',
			new_identifier: 'st-done',
			created_at: item.last_activity_at,
		});
		const moved = item.last_activity_at;
		expect(Date.parse(moved ?? '')).toBeGreaterThan(Date.parse(item.created_at));
		await http.request('PATCH', route, { body: { state: 'st-done' } });
		expect(await http.listAll(history(item.id))).toHaveLength(2);
		expect(item.last_activity_at).toBe(moved);
		expect(await http.listAll(history(other.id))).toHaveLength(1);
	});

	test('records come oldest first', async () => {
		const server = seeded();
		const item = server.addItem({ project: 'p' });
		server.addActivity({ issue: item.id, field: 'late', created_at: '2027-02-02T00:00:00Z' });
		server.addActivity({ issue: item.id, field: 'early', created_at: '2027-01-01T00:00:00Z' });
		const rows = await server.http().listAll(history(item.id));
		expect(rows.map((row) => row.field)).toEqual([null, 'early', 'late']);
	});

	test('a comment moves the last activity, not updated_at, and is no record', async () => {
		const server = seeded();
		const item = server.addItem({ project: 'p' });
		const http = server.http();
		await http.request('POST', path`/projects/p/work-items/${item.id}/comments/`, {
			body: { comment_html: '<p>x</p>' },
		});
		expect(Date.parse(item.last_activity_at ?? '')).toBeGreaterThan(Date.parse(item.created_at));
		expect(item.updated_at).toBe(item.created_at);
		expect(await http.listAll(history(item.id))).toHaveLength(1);
		expect(server.commentsOf(item.id)[0]?.created_via?.kind).toBe('api_token');
	});

	test('the history of a project the bot is not in is 403', async () => {
		const server = seeded();
		const item = server.addItem({ project: 'p' });
		server.forbidden.add('p');
		expect(await status(server.http().listAll(history(item.id)))).toBe(403);
	});

	test('the lists of work items give the fields asked for, and all without the query', async () => {
		const server = seeded();
		server.addItem({ project: 'p', name: 'open' });
		server.archive(server.addItem({ project: 'p', name: 'kept', state: 'st-done' }).id);
		const http = server.http();
		for (const [route, name] of [
			[path`/projects/p/work-items/`, 'open'],
			[path`/projects/p/archived-work-items/`, 'kept'],
		] as const) {
			const narrow = await http.listAll(route, { fields: 'id,name' });
			expect(narrow).toEqual([{ id: expect.any(String), name }]);
			expect((await http.listAll(route))[0]).toHaveProperty('sequence_id');
		}
	});

	test('a member says whether it is a bot in the list of members, not in a work item', async () => {
		const server = seeded();
		server.addMember({ id: 'u1' });
		server.addMember({ id: 'u2', is_bot: true });
		const item = server.addItem({ project: 'p', assignees: ['u2'] });
		const http = server.http();
		const members = await http.listAll(path`/members/`);
		expect(members.map((row) => [row.id, row.is_bot])).toEqual([
			['u1', false],
			['u2', true],
		]);
		const { body } = await http.request('GET', path`/projects/p/work-items/${item.id}/`);
		expect((body as { assignees: object[] }).assignees[0]).not.toHaveProperty('is_bot');
	});
});

describe('the wiki', () => {
	const page = (collection: string, externalId: string) => ({
		name: `page ${externalId}`,
		description_html: '<p>text</p>',
		collection_id: collection,
		is_locked: true,
		external_source: 'src',
		external_id: externalId,
	});
	const PAGES = path`/pages/`;

	test('a collection says its access and its owner, and lists its members beside it', async () => {
		const server = seeded();
		server.addCollection({ id: 'c3', name: 'own', owned_by_id: 'u9' });
		const http = server.http();
		for (const [id, name, access, owner, members] of [
			['c1', 'open', 0, 'u1', []],
			['c2', 'closed', 1, server.botId, ['u2', 'u3']],
			// A private one lists its owner.
			['c3', 'own', 1, 'u9', ['u9']],
		] as const) {
			const read = await http.request('GET', path`/collections/${id}/`);
			expect(read.body).toEqual({ id, name, access, owned_by_id: owner });
			const rows = await http.listAll(path`/collections/${id}/members/`);
			expect(rows.map((row) => row.member)).toEqual([...members]);
			expect(new Set(rows.map((row) => row.id)).size).toBe(members.length);
		}
	});

	test('an unknown collection is 403 everywhere, and takes no page', async () => {
		const server = seeded();
		const http = server.http();
		const calls = [
			http.request('GET', path`/collections/none/`),
			http.request('GET', path`/collections/none/members/`),
			http.request('POST', PAGES, { body: page('none', 'w1') }),
		];
		expect(await Promise.all(calls.map(status))).toEqual([403, 403, 403]);
		expect(server.pages.size).toBe(0);
	});

	test('a page is made in its collection, with the access of it', async () => {
		const server = seeded();
		const http = server.http();
		const made = await http.request('POST', PAGES, { body: page('c2', 'w1') });
		expect(made.status).toBe(201);
		const id = (made.body as { id: string }).id;
		// The answer carries the mark and not the collection.
		expect(made.body).toEqual({
			id,
			name: 'page w1',
			access: 1,
			is_locked: true,
			archived_at: null,
			owned_by: server.botId,
			description_html: '<p>text</p>',
			external_source: 'src',
			external_id: 'w1',
		});
		expect(server.pages.get(id)?.collection_id).toBe('c2');
		const open = await http.request('POST', PAGES, { body: page('c1', 'w2') });
		expect(open.body).toMatchObject({ access: 0 });
	});

	test('a repeated external id is a second page', async () => {
		const server = seeded();
		const http = server.http();
		const first = await http.request('POST', PAGES, { body: page('c2', 'w1') });
		const second = await http.request('POST', PAGES, { body: page('c2', 'w1') });
		expect([first.status, second.status]).toEqual([201, 201]);
		expect(server.pages.size).toBe(2);
		expect((second.body as { id: string }).id).not.toBe((first.body as { id: string }).id);
	});

	test('the list of pages has every page, newest first, the archived too, without its mark and body', async () => {
		const server = seeded();
		const kept = server.addPage({ collection_id: 'c1', name: 'open', external_id: 'w1' });
		const gone = server.addPage({
			collection_id: 'c2',
			name: 'gone',
			archived_at: '2027-01-05T00:00:00Z',
		});
		expect(await server.http().listAll(PAGES)).toEqual([
			{ id: gone.id, name: 'gone', collection_id: 'c2', archived_at: '2027-01-05T00:00:00Z' },
			{ id: kept.id, name: 'open', collection_id: 'c1', archived_at: null },
		]);
	});
});

describe('what the fake fills in', () => {
	test('a record of a history nobody described has a moment, a mark and the project of its item', () => {
		const server = seeded();
		const item = server.addItem({ project: 'p' });
		const record = server.addActivity({ issue: item.id });
		expect(record).toEqual({
			id: expect.any(String),
			project: 'p',
			issue: item.id,
			verb: 'updated',
			field: null,
			old_value: null,
			new_value: null,
			old_identifier: null,
			new_identifier: null,
			actor: server.botId,
			created_at: expect.any(String),
			created_via: { id: 'fake-token', kind: 'api_token' },
		});
		expect(Date.parse(record.created_at)).toBeGreaterThan(Date.parse(item.created_at));
	});

	test('a record and a move of a work item the server does not have throw', () => {
		const server = seeded();
		expect(() => server.addActivity({ issue: 'none' })).toThrow('fake Plane has no work item none');
		expect(() => server.move('none', 'st-done')).toThrow('fake Plane has no work item none');
		expect(server.history.size).toBe(0);
	});

	test('a move between states the server does not have names none', () => {
		const server = seeded();
		const item = server.addItem({ project: 'p', state: 'gone' });
		server.move(item.id, 'nowhere');
		expect([...server.history.values()].at(-1)).toMatchObject({
			old_value: null,
			new_value: null,
			old_identifier: 'gone',
			new_identifier: 'nowhere',
		});
	});

	test('a page nobody described is open, not locked, and private outside a known collection', () => {
		const server = seeded();
		expect(server.addPage({ collection_id: 'elsewhere', name: 'n' })).toMatchObject({
			access: 1,
			is_locked: false,
			archived_at: null,
		});
	});

	test('a page posted without a name and a body has empty ones', async () => {
		const server = seeded();
		await server.http().request('POST', path`/pages/`, { body: { collection_id: 'c1' } });
		expect([...server.pages.values()]).toMatchObject([{ name: '', description_html: '<p></p>' }]);
	});

	test('a comment of the stage has its text and moves the last activity of its item', () => {
		const { server, world } = staged({
			items: [{ ref: 'task', name: 'task' }],
			comments: [{ ref: 'note', on: 'task', comment_html: '<p>note</p>' }],
		});
		const comment = server.comments.get(idOf(world, 'note'));
		expect(comment).toMatchObject({ comment_html: '<p>note</p>', issue: idOf(world, 'task') });
		expect(server.items.get(idOf(world, 'task'))?.last_activity_at).toBe(comment!.created_at);
	});

	test('a collection of an access nobody has seen is not taken for a private one', () => {
		expect(seeded().addCollection({ name: 'odd', access: 2 }).members).toEqual([]);
	});
});
