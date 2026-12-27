import { path, PlaneApiError, type PlanePath } from '@alxwlw/plane-app/http';
import { describe, expect, test } from 'bun:test';

import { PlaneServer } from '../src/index.ts';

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
	const listed = (collection: string) => path`/collections/${collection}/pages/`;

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

	test('an unknown collection is 404 everywhere, and takes no page', async () => {
		const server = seeded();
		const http = server.http();
		const calls = [
			http.request('GET', path`/collections/none/`),
			http.request('GET', path`/collections/none/members/`),
			http.request('GET', listed('none')),
			http.request('POST', PAGES, { body: page('none', 'w1') }),
		];
		expect(await Promise.all(calls.map(status))).toEqual([404, 404, 404, 404]);
		expect(server.pages.size).toBe(0);
	});

	test('a page is made in its collection and read in the list of that one only', async () => {
		const server = seeded();
		const http = server.http();
		const made = await http.request('POST', PAGES, { body: page('c2', 'w1') });
		expect(made.status).toBe(201);
		const id = (made.body as { id: string }).id;
		const row = {
			id,
			name: 'page w1',
			access: 1,
			is_locked: true,
			archived_at: null,
			owned_by: server.botId,
		};
		// The answer to the POST carries the mark and not the collection.
		expect(made.body).toEqual({
			...row,
			description_html: '<p>text</p>',
			external_source: 'src',
			external_id: 'w1',
		});
		expect(server.pages.get(id)?.collection_id).toBe('c2');
		// A row of the list carries neither the mark nor the body.
		expect(await http.listAll(listed('c2'))).toEqual([
			{
				page_collection_id: expect.any(String),
				collection_id: 'c2',
				parent_id: null,
				page: { ...row, collection_id: 'c2' },
			},
		]);
		expect(await http.listAll(listed('c1'))).toEqual([]);
		const open = await http.request('POST', PAGES, { body: page('c1', 'w2') });
		expect(open.body).toMatchObject({ access: 0 });
	});

	test('a taken external id is 409 with the page; an archived page frees it and stays listed', async () => {
		const server = seeded();
		const http = server.http();
		const post = (body: Record<string, unknown>, route: PlanePath = PAGES) =>
			http.request('POST', route, { body, allowed: [409] });
		const first = (await post(page('c2', 'w1'))).body as { id: string };
		expect(await post(page('c1', 'w1'))).toEqual({
			status: 409,
			body: { error: 'refused', id: first.id },
		});
		expect((await post(page('c2', 'w2'))).status).toBe(201);
		expect((await post({ ...page('c2', 'w1'), external_source: 'else' })).status).toBe(201);
		const { external_id: _id, ...unmarked } = page('c2', 'w1');
		expect((await post(unmarked)).status).toBe(201);
		expect((await post(unmarked)).status).toBe(201);
		server.pages.get(first.id)!.archived_at = '2027-01-05T00:00:00Z';
		expect((await post(page('c2', 'w1'))).status).toBe(201);
		const rows = await http.listAll(listed('c2'));
		expect(rows.map((row) => (row.page as { id: string }).id)).toContain(first.id);
	});
});
