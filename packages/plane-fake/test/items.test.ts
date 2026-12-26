import { path, PlaneApiError, type PlanePath } from '@alxwlw/plane-app/http';
import { describe, expect, test } from 'bun:test';

import { PlaneServer } from '../src/index.ts';

function seeded() {
	const server = new PlaneServer();
	server.addProject({ id: 'p', identifier: 'ENG' });
	server.addProject({ id: 'q', identifier: 'OPS' });
	server.addState({ id: 'st-todo', project: 'p', name: 'Todo', group: 'unstarted' });
	server.addState({
		id: 'st-backlog',
		project: 'p',
		name: 'Backlog',
		group: 'backlog',
		default: true,
	});
	server.addState({ id: 'st-done', project: 'p', name: 'Done', group: 'completed' });
	server.addState({ id: 'st-no', project: 'p', name: 'Cancelled', group: 'cancelled' });
	server.addState({ id: 'st-q', project: 'q', name: 'Triage', group: 'backlog' });
	server.addState({ id: 'st-q2', project: 'q', name: 'Later', group: 'backlog' });
	return { server, http: server.http() };
}

const status = (call: Promise<unknown>) =>
	call.then(
		() => 0,
		(e: unknown) => (e instanceof PlaneApiError ? e.status : -1),
	);

describe('work items', () => {
	test('one work item carries objects, a list carries ids', async () => {
		const { server, http } = seeded();
		server.addMember({ id: 'u1', display_name: 'Ada', avatar_url: '/a.png' });
		server.addLabel({ id: 'lab', project: 'p', name: 'bug' });
		server.addLabel({ id: 'lab-new', project: 'p', name: 'later' });
		const item = server.addItem({
			project: 'p',
			sequence_id: 7,
			assignees: ['u1', 'stranger'],
			labels: ['lab', 'gone', 'lab-new'],
		});
		const module = server.addModule({ project: 'p', name: 'M', items: [item.id] });
		const unreadable = server.addItem({ project: 'p', labels: null });
		const assignees = [
			{ id: 'u1', display_name: 'Ada', avatar_url: '/a.png', avatar: '' },
			{ id: 'stranger', display_name: 'stranger', avatar_url: null, avatar: '' },
		];
		// The newest label first, whatever the order they were given in; the list keeps that order.
		const labels = [
			{ id: 'lab-new', name: 'later' },
			{ id: 'lab', name: 'bug' },
			{ id: 'gone', name: 'gone' },
		];

		const byId = await http.request('GET', path`/projects/p/work-items/${item.id}/`);
		expect(byId.body).toMatchObject({ id: item.id, sequence_id: 7, assignees, labels });
		const byKey = await http.request('GET', path`/work-items/ENG-7/`);
		expect(byKey.body).toEqual(byId.body);
		const ids = { assignees: ['u1', 'stranger'], labels: ['lab', 'gone', 'lab-new'] };
		const list = await http.listAll(path`/projects/p/work-items/`);
		expect(list.find((row) => row.id === item.id)).toMatchObject(ids);
		const inModule = await http.listAll(path`/projects/p/modules/${module.id}/module-issues/`);
		expect(inModule).toHaveLength(1);
		expect(inModule[0]).toMatchObject({ id: item.id, ...ids });
		const none = await http.request('GET', path`/projects/p/work-items/${unreadable.id}/`);
		expect(none.body).toMatchObject({ labels: null });
	});

	test('an archived work item is hidden from reads and still holds its external_id', async () => {
		const { server, http } = seeded();
		const item = server.addItem({
			project: 'p',
			name: 'shelved',
			sequence_id: 3,
			external_source: 'src',
			external_id: 'x',
			archived_at: '2026-10-05T00:00:00Z',
		});
		const module = server.addModule({ project: 'p', name: 'M', items: [item.id] });
		const items = path`/projects/p/work-items/`;

		expect(await status(http.request('GET', path`/projects/p/work-items/${item.id}/`))).toBe(404);
		expect(await status(http.request('GET', path`/work-items/ENG-3/`))).toBe(404);
		expect(await http.listAll(items)).toEqual([]);
		expect(await http.listAll(path`/projects/p/modules/${module.id}/module-issues/`)).toEqual([]);
		const search = await http.request('GET', path`/work-items/search/`, {
			query: { search: 'shelved' },
		});
		expect(search.body).toEqual({ issues: [] });
		expect(await http.listAll(path`/projects/p/archived-work-items/`)).toMatchObject([
			{ id: item.id, archived_at: '2026-10-05T00:00:00Z' },
		]);
		expect(
			await http.upsert(items, { name: 'again', external_source: 'src', external_id: 'x' }),
		).toEqual({ id: item.id, created: false });
		const found = await http.request('GET', items, {
			query: { external_id: 'x', external_source: 'src' },
		});
		expect(found.body).toMatchObject({ id: item.id });
	});

	test('a lookup by external_id takes project, source and id together', async () => {
		const { server, http } = seeded();
		server.addItem({ project: 'q', external_source: 'src', external_id: 'x' });
		server.addItem({ project: 'p', external_source: 'other', external_id: 'x' });
		server.addItem({ project: 'p', external_source: 'src', external_id: 'y' });
		const mine = server.addItem({ project: 'p', external_source: 'src', external_id: 'x' });
		const get = (externalId: string) =>
			http.request('GET', path`/projects/p/work-items/`, {
				query: { external_id: externalId, external_source: 'src' },
				allowed: [404],
			});
		expect((await get('x')).body).toMatchObject({ id: mine.id, assignees: [] });
		expect((await get('z')).status).toBe(404);
		// Half of the pair is not a lookup: the list of this project, the other project's item left out.
		const halves: Record<string, string>[] = [
			{ external_id: 'x' },
			{ external_source: 'src' },
			{ external_id: '', external_source: 'src' },
		];
		for (const query of halves) {
			const res = await http.request('GET', path`/projects/p/work-items/`, { query });
			expect(res.body).toMatchObject({ total_count: 3 });
		}
	});

	test('two creations at once with one external_id make two work items', async () => {
		const { server, http } = seeded();
		const items = path`/projects/p/work-items/`;
		const body = { name: 'n', external_source: 'src', external_id: 'x' };
		const [a, b] = await Promise.all([http.upsert(items, body), http.upsert(items, body)]);
		expect([a, b]).toEqual([
			{ id: 'fake-w-1', created: true },
			{ id: 'fake-w-2', created: true },
		]);
		expect(await http.upsert(items, body)).toEqual({ id: 'fake-w-1', created: false });
		expect(server.createdItems.map((i) => i.id)).toEqual(['fake-w-1', 'fake-w-2']);
	});

	test('without both halves of the pair a repeat is not looked for', async () => {
		const { server, http } = seeded();
		const items = path`/projects/p/work-items/`;
		for (const body of [
			{ name: 'a', external_id: 'x' },
			{ name: 'b', external_source: 'src' },
			{ name: 'c', external_source: 'src', external_id: null },
			{ name: 'd', external_source: null, external_id: 'x' },
		]) {
			expect((await http.upsert(items, body)).created).toBe(true);
			expect((await http.upsert(items, body)).created).toBe(true);
		}
		expect(server.createdItems).toHaveLength(8);
		expect(server.createdItems.map((item) => item.name).slice(0, 3)).toEqual(['a', 'a', 'b']);
	});

	test('the same pair in another project or from another source is a new work item', async () => {
		const { http } = seeded();
		const body = { name: 'n', external_source: 'src', external_id: 'x' };
		await http.upsert(path`/projects/p/work-items/`, body);
		expect((await http.upsert(path`/projects/q/work-items/`, body)).created).toBe(true);
		const other = { ...body, external_source: 'other' };
		expect((await http.upsert(path`/projects/p/work-items/`, other)).created).toBe(true);
		const otherId = { ...body, external_id: 'y' };
		expect((await http.upsert(path`/projects/p/work-items/`, otherId)).created).toBe(true);
	});

	test('a new work item takes the default state and the next number of its project', async () => {
		const { server, http } = seeded();
		server.addLabel({ id: 'lab', project: 'p', name: 'bug' });
		server.addItem({ project: 'p', sequence_id: 40 });
		server.addItem({ project: 'p', sequence_id: 12 });
		const created = await http.request('POST', path`/projects/p/work-items/`, {
			body: {
				name: 'n',
				description_html: '<p>Hello <b>you</b></p>',
				priority: 'high',
				labels: ['lab'],
			},
		});
		expect(created.status).toBe(201);
		expect(created.body).toMatchObject({
			state: 'st-backlog',
			sequence_id: 41,
			project: 'p',
			priority: 'high',
			labels: ['lab'],
			assignees: [],
			description_html: '<p>Hello <b>you</b></p>',
			description_stripped: 'Hello you',
			external_id: null,
			external_source: null,
			parent: null,
			start_date: null,
			archived_at: null,
		});
		// No default state: the first one of the project.
		await http.upsert(path`/projects/q/work-items/`, { name: 'n' });
		expect(server.createdItems.at(-1)).toMatchObject({
			state: 'st-q',
			sequence_id: 1,
			priority: 'none',
			labels: [],
			description_html: '<p></p>',
			description_stripped: '',
		});
	});

	test('a patch changes the state or the description of one work item', async () => {
		const { server, http } = seeded();
		const item = server.addItem({ project: 'p', description_html: 'old' });
		const untouched = server.addItem({ project: 'p' });
		const created = item.updated_at;
		const route = path`/projects/p/work-items/${item.id}/`;
		await http.request('PATCH', route, { body: { state: 'st-done' } });
		expect(item).toMatchObject({ state: 'st-done', description_html: 'old' });
		expect(item.updated_at > created).toBe(true);
		await http.request('PATCH', route, { body: { description_html: '<p>new</p>' } });
		expect(item).toMatchObject({
			state: 'st-done',
			description_html: '<p>new</p>',
			description_stripped: 'new',
		});
		expect(untouched.state).toBe('st-backlog');
	});

	test('a label or a state that is not of the project is refused, and nothing is written', async () => {
		const { server, http } = seeded();
		server.addLabel({ id: 'lab', project: 'p', name: 'bug' });
		server.addLabel({ id: 'lab-q', project: 'q', name: 'other' });
		const pair = { external_source: 'src', external_id: 'x' };
		const item = server.addItem({ project: 'p', description_html: 'old', ...pair });
		const before = structuredClone(item);
		const post = (labels: unknown[], more = {}) =>
			status(
				http.request('POST', path`/projects/p/work-items/`, {
					body: { name: 'n', labels, ...more },
				}),
			);
		const patch = (state: string) =>
			status(
				http.request('PATCH', path`/projects/p/work-items/${item.id}/`, {
					body: { state, description_html: 'new' },
				}),
			);
		// One of another project, one nobody has, one beside a good one; before the taken pair is looked at.
		expect(await post(['lab-q'])).toBe(400);
		expect(await post(['gone'])).toBe(400);
		expect(await post(['lab', 'lab-q'])).toBe(400);
		expect(await post(['lab-q'], pair)).toBe(400);
		expect(await patch('st-q')).toBe(400);
		expect(await patch('gone')).toBe(400);
		expect([...server.items.values()]).toEqual([before]);
		expect(server.createdItems).toEqual([]);
		expect(await post(['lab'])).toBe(0);
		expect(await patch('st-done')).toBe(0);
	});

	test('the journal of created work items keeps what came through POST', async () => {
		const { server, http } = seeded();
		server.addLabel({ id: 'lab', project: 'p', name: 'bug' });
		const items = path`/projects/p/work-items/`;
		const body = { name: 'n', description_html: '<p>sent</p>', labels: ['lab'] };
		const { id } = await http.upsert(items, body);
		await http.request('PATCH', path`/projects/p/work-items/${id}/`, {
			body: { description_html: '<p>patched</p>' },
		});
		server.items.get(id)?.labels?.push('later');
		expect(server.createdItems).toMatchObject([
			{ id, description_html: '<p>sent</p>', labels: ['lab'] },
		]);
		expect(server.items.get(id)?.description_html).toBe('<p>patched</p>');
	});

	test('search matches the name or the number in any project', async () => {
		const { server, http } = seeded();
		const named = server.addItem({ project: 'p', sequence_id: 5, name: 'Fix the Pump' });
		const numbered = server.addItem({ project: 'q', sequence_id: 211, name: 'other' });
		server.addItem({ project: 'p', sequence_id: 21, name: 'valve' });
		const search = async (q: string) =>
			(
				(await http.request('GET', path`/work-items/search/`, { query: { search: q } })).body as {
					issues: Array<{ id: string }>;
				}
			).issues;
		expect(await search('pUMP')).toEqual([
			{
				id: named.id,
				name: 'Fix the Pump',
				sequence_id: 5,
				project__identifier: 'ENG',
				project_id: 'p',
			},
		] as never);
		expect((await search('ENG-211')).map((i) => i.id)).toEqual([numbered.id]);
		expect((await search('5 or 211')).map((i) => i.id)).toEqual([numbered.id, named.id]);
		expect(await search('2')).toEqual([]);
	});

	test('a key names one number of one project', async () => {
		const { server, http } = seeded();
		server.addItem({ project: 'q', sequence_id: 8 });
		server.addItem({ project: 'p', sequence_id: 9 });
		const mine = server.addItem({ project: 'p', sequence_id: 8 });
		const found = await http.request('GET', path`/work-items/ENG-8/`);
		expect(found.body).toMatchObject({ id: mine.id });
		expect(await status(http.request('GET', path`/work-items/ENG-99/`))).toBe(404);
	});

	test('a search without words finds nothing', async () => {
		const { server, http } = seeded();
		server.addItem({ project: 'p', name: 'valve' });
		const route = path`/work-items/search/`;
		expect((await http.request('GET', route)).body).toEqual({ issues: [] });
		const empty = await http.request('GET', route, { query: { search: '' } });
		expect(empty.body).toEqual({ issues: [] });
	});

	test('a search answers at most ten work items, the newest ones', async () => {
		const { server, http } = seeded();
		for (let i = 1; i <= 12; i++) server.addItem({ project: 'p', name: `pump ${i}` });
		const res = await http.request('GET', path`/work-items/search/`, {
			query: { search: 'pump' },
		});
		const { issues } = res.body as { issues: Array<{ name: string }> };
		expect(issues.map((i) => i.name)).toEqual(
			[12, 11, 10, 9, 8, 7, 6, 5, 4, 3].map((i) => `pump ${i}`),
		);
	});

	test('the work item list is newest first, the items of a module oldest first', async () => {
		const { server, http } = seeded();
		const at = (day: string) => ({ project: 'p', created_at: `2026-10-${day}T00:00:00.000Z` });
		const middle = server.addItem(at('02'));
		const oldest = server.addItem(at('01'));
		const newest = server.addItem(at('03'));
		const module = server.addModule({
			project: 'p',
			name: 'M',
			items: [newest.id, middle.id, oldest.id],
		});
		const ids = async (route: PlanePath) => (await http.listAll(route)).map((row) => row.id);
		expect(await ids(path`/projects/p/work-items/`)).toEqual([newest.id, middle.id, oldest.id]);
		expect(await ids(path`/projects/p/modules/${module.id}/module-issues/`)).toEqual([
			oldest.id,
			middle.id,
			newest.id,
		]);
	});

	test('an archived work item takes a state and stays archived', async () => {
		const { server, http } = seeded();
		const at = '2026-10-05T00:00:00Z';
		const item = server.addItem({ project: 'p', state: 'st-done', archived_at: at });
		const route = path`/projects/p/work-items/${item.id}/`;
		const patch = await http.request('PATCH', route, { body: { state: 'st-no' } });
		expect(patch.status).toBe(200);
		expect(item).toMatchObject({ state: 'st-no', archived_at: at });
		expect(await status(http.request('GET', route))).toBe(404);
	});

	test('relations are seen from the item asked', async () => {
		const { server, http } = seeded();
		const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((name) => server.addItem({ project: 'p', name }));
		server.relations.push(
			{ from: a!.id, to: b!.id, type: 'blocks' },
			{ from: c!.id, to: a!.id, type: 'blocks' },
			{ from: a!.id, to: d!.id, type: 'relates' },
			{ from: b!.id, to: c!.id, type: 'relates' },
		);
		const of = async (id: string) =>
			(await http.request('GET', path`/projects/p/work-items/${id}/relations/`)).body;
		const empty = {
			duplicate: [],
			start_after: [],
			start_before: [],
			finish_after: [],
			finish_before: [],
		};
		expect(await of(a!.id)).toEqual({
			...empty,
			blocking: [b!.id],
			blocked_by: [c!.id],
			relates_to: [d!.id],
		});
		expect(await of(d!.id)).toEqual({
			...empty,
			blocking: [],
			blocked_by: [],
			relates_to: [a!.id],
		});
	});

	test('the archived list holds the archived items of its project', async () => {
		const { server, http } = seeded();
		const at = '2026-10-05T00:00:00Z';
		server.addItem({ project: 'p' });
		server.addItem({ project: 'q', archived_at: at });
		const mine = server.addItem({ project: 'p', archived_at: at });
		const rows = await http.listAll(path`/projects/p/archived-work-items/`);
		expect(rows.map((row) => row.id)).toEqual([mine.id]);
	});

	test('archive and unarchive are changes of the work item', async () => {
		const { server, http } = seeded();
		const item = server.addItem({ project: 'p', state: 'st-done' });
		const made = item.updated_at;
		await http.request('POST', path`/projects/p/work-items/${item.id}/archive/`);
		const archived = item.updated_at;
		// Later than the moment of the archive itself: recorded in 'a work item is found by external id'.
		expect(archived > (item.archived_at ?? '')).toBe(true);
		expect(item.archived_at! > made).toBe(true);
		await http.request('DELETE', path`/projects/p/work-items/${item.id}/unarchive/`);
		expect(item.updated_at > archived).toBe(true);
	});

	test('the server archives as the route does; a work item nobody has throws', () => {
		const { server } = seeded();
		const item = server.addItem({ project: 'p', state: 'st-done' });
		const made = item.updated_at;
		server.archive(item.id);
		expect(item.archived_at! > made).toBe(true);
		expect(item.updated_at > item.archived_at!).toBe(true);
		expect(() => server.archive('none')).toThrow('fake Plane has no work item none');
	});

	test('archive needs a closed state; unarchive needs an archived item', async () => {
		const { server, http } = seeded();
		const item = server.addItem({ project: 'p' });
		const archive = path`/projects/p/work-items/${item.id}/archive/`;
		const unarchive = path`/projects/p/work-items/${item.id}/unarchive/`;
		expect(await status(http.request('POST', archive))).toBe(400);
		expect(item.archived_at).toBeNull();
		item.state = 'st-done';
		const done = await http.request('POST', archive);
		expect(done.status).toBe(200);
		expect(item.archived_at).toBeString();
		expect(done.body).toEqual({ archived_at: item.archived_at });
		expect((await http.request('DELETE', unarchive)).status).toBe(204);
		expect(item.archived_at).toBeNull();
		expect(await status(http.request('DELETE', unarchive))).toBe(404);
		item.state = 'st-no';
		expect((await http.request('POST', archive)).status).toBe(200);
		// An archived item again.
		expect((await http.request('POST', archive)).status).toBe(200);
	});
});
