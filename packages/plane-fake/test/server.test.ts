import { path, PlaneApiError, type PlanePath } from '@alxwlw/plane-app/http';
import { describe, expect, test } from 'bun:test';

import { PlaneServer } from '../src/index.ts';

function seeded(): PlaneServer {
	const server = new PlaneServer();
	server.addProject({ id: 'p', identifier: 'ENG', name: 'Engine' });
	server.addState({ id: 'st-todo', project: 'p', name: 'Todo', group: 'unstarted' });
	return server;
}

/** The status and reason of the PlaneApiError the call rejects with. */
async function failure(call: Promise<unknown>): Promise<{ status: number; reason?: string }> {
	const error: unknown = await call.then(
		() => null,
		(e: unknown) => e,
	);
	if (!(error instanceof PlaneApiError)) throw new Error(`no PlaneApiError: ${String(error)}`);
	return { status: error.status, reason: error.reason };
}

/** `w1` in `p` under the review state, with two labels; `q` has other states, one label of the same name, and `r` is a third. */
function twoProjects() {
	const server = seeded();
	server.addProject({ id: 'q', identifier: 'OPS' });
	server.addProject({ id: 'r', identifier: 'SEC' });
	server.addState({ id: 'st-review', project: 'p', name: 'Review', group: 'started' });
	server.addState({ id: 'q-backlog', project: 'q', name: 'Backlog', group: 'backlog' });
	server.addState({
		id: 'q-ready',
		project: 'q',
		name: 'Ready',
		group: 'unstarted',
		default: true,
	});
	server.addState({ id: 'q-review', project: 'q', name: 'Review', group: 'started' });
	server.addLabel({ id: 'p-own', project: 'p', name: 'engine' });
	server.addLabel({ id: 'p-bug', project: 'p', name: 'bug' });
	server.addLabel({ id: 'q-other', project: 'q', name: 'ops' });
	server.addLabel({ id: 'q-bug', project: 'q', name: 'bug' });
	server.addItem({ project: 'q', id: 'q7', sequence_id: 7 });
	const item = server.addItem({
		project: 'p',
		id: 'w1',
		sequence_id: 3,
		state: 'st-review',
		labels: ['p-own', 'p-bug'],
		external_source: 's',
		external_id: 'x',
	});
	const http = server.http();
	const status = async (method: string, route: PlanePath, body?: Record<string, string>) =>
		(await http.request(method, route, { body, allowed: [400, 403, 404] })).status;
	return { server, http, item, status };
}

describe('PlaneServer', () => {
	test('an unknown route, query parameter or body field is refused by name', async () => {
		const server = seeded();
		const http = server.http();
		const items = path`/projects/p/work-items/`;
		expect(await failure(http.request('GET', path`/projects/p/nothing/`))).toEqual({
			status: 0,
			reason: 'fake Plane has no route GET /projects/:project/nothing/',
		});
		expect(await failure(http.request('DELETE', path`/projects/p/states/`))).toEqual({
			status: 0,
			reason: 'fake Plane has no route DELETE /projects/:project/states/',
		});
		expect(await failure(http.request('GET', items, { query: { colour: 'x' } }))).toEqual({
			status: 0,
			reason: 'fake Plane has no query colour',
		});
		expect(
			await failure(http.request('POST', items, { body: { name: 'n', colour: 'x' } })),
		).toEqual({ status: 0, reason: 'fake Plane has no field colour' });
		expect(server.items.size).toBe(0);
		expect(await failure(http.request('GET', path`/projects/p/nothing/i/`))).toEqual({
			status: 0,
			reason: 'fake Plane has no route GET /projects/:project/nothing/i/',
		});
		// The installation route lives at the origin, every other one under the workspace.
		expect(
			await failure(http.request('GET', path`/auth/o/app-installation/`, { query: { id: 'i' } })),
		).toEqual({
			status: 0,
			reason: 'fake Plane has no route GET /auth/o/app-installation/',
		});
		expect(await failure(http.request('GET', path`/projects/`, { base: 'origin' }))).toEqual({
			status: 0,
			reason: 'fake Plane has no route GET /projects/',
		});
	});

	test('a path cut short of its route, or without the last slash, is refused', async () => {
		const server = seeded();
		const item = server.addItem({ project: 'p' });
		const http = server.http();
		const refused = (route: string) => ({ status: 0, reason: `fake Plane has no route ${route}` });

		expect(await failure(http.request('GET', path`/projects/p`))).toEqual(
			refused('GET /projects/:project'),
		);
		expect(await failure(http.request('GET', path`/projects/p/states`))).toEqual(
			refused('GET /projects/:project/states'),
		);
		expect(await failure(http.request('GET', path`/work-items`))).toEqual(
			refused('GET /work-items'),
		);
		const body = { comment_html: 'x' };
		const cut = http.request('POST', path`/projects/p/work-items/${item.id}`, { body });
		expect(await failure(cut)).toEqual(refused(`POST /projects/:project/work-items/:item`));
		expect(server.comments.size).toBe(0);
	});

	test('a body that is not an object is refused', async () => {
		const server = seeded();
		const http = server.http();
		const labels = path`/projects/p/labels/`;
		for (const [body, kind] of [
			[[{ name: 'bug', colour: 'x' }], 'array'],
			['bug', 'string'],
			[null, 'null'],
		]) {
			expect(await failure(http.request('POST', labels, { body }))).toEqual({
				status: 0,
				reason: `fake Plane has no body ${String(kind)}`,
			});
		}
		expect(server.labels.size).toBe(0);
	});

	test('the routes are those the four clients call', () => {
		expect([...PlaneServer.routes].sort()).toEqual(
			[
				'GET /auth/o/app-installation/',
				'GET /projects/',
				'GET /members/',
				'GET /projects/:project/states/',
				'GET /projects/:project/labels/',
				'POST /projects/:project/labels/',
				'GET /projects/:project/work-items/',
				'POST /projects/:project/work-items/',
				'GET /projects/:project/work-items/:item/',
				'PATCH /projects/:project/work-items/:item/',
				'GET /work-items/search/',
				'GET /work-items/:key/',
				'GET /projects/:project/work-items/:item/comments/',
				'POST /projects/:project/work-items/:item/comments/',
				'GET /projects/:project/work-items/:item/comments/:comment/',
				'PATCH /projects/:project/work-items/:item/comments/:comment/',
				'GET /projects/:project/work-items/:item/links/',
				'POST /projects/:project/work-items/:item/links/',
				'POST /projects/:project/work-items/:item/archive/',
				'DELETE /projects/:project/work-items/:item/unarchive/',
				'GET /projects/:project/archived-work-items/',
				'GET /projects/:project/modules/',
				'GET /projects/:project/modules/:module/module-issues/',
				'GET /projects/:project/work-items/:item/relations/',
				'GET /releases/',
				'POST /releases/',
				'PATCH /releases/:release/changelog/',
				'POST /releases/:release/work-items/',
				'POST /runs/:run/activities/',
				'POST /projects/:project/intake-issues/',
				'GET /projects/:project/intake-issues/:item/',
				'GET /projects/:project/work-items/:item/activities/',
				'GET /collections/:collection/',
				'GET /collections/:collection/members/',
				'GET /pages/',
				'POST /pages/',
			].sort(),
		);
	});

	test('a transferred work item reads through its new project only, under the next number of it', async () => {
		const { server, http, status } = twoProjects();
		server.transfer('w1', 'q');

		const old = path`/projects/p/work-items/w1/`;
		expect(await http.request('GET', old, { allowed: [403] })).toStrictEqual({
			status: 403,
			body: { detail: expect.any(String) },
		});
		expect(await status('PATCH', old, { state: 'st-todo' })).toBe(403);
		const read = await http.request('GET', path`/projects/q/work-items/w1/`);
		expect(read.status).toBe(200);
		expect(read.body).toMatchObject({ project: 'q', sequence_id: 8, state: 'q-review' });
		expect(read.body).not.toHaveProperty('former');
		expect(await status('GET', path`/work-items/ENG-3/`)).toBe(404);
		expect(await status('GET', path`/work-items/OPS-8/`)).toBe(200);
		expect(await status('GET', path`/projects/r/work-items/w1/`)).toBe(403);
		expect(await status('GET', path`/projects/r/work-items/w1/comments/`)).toBe(403);
		expect(await http.listAll(path`/projects/p/work-items/`)).toEqual([]);
		// The number stays taken in both.
		expect(server.addItem({ project: 'p' }).sequence_id).toBe(4);
		expect(server.addItem({ project: 'q' }).sequence_id).toBe(9);
	});

	test('a transfer keeps what has a namesake and drops the rest; children and relations stay', () => {
		const { server, item } = twoProjects();
		const child = server.addItem({ project: 'p', parent: 'w1' });
		server.relations = [{ from: 'w1', to: child.id, type: 'blocks' }];
		const comment = server.addComment({ issue: 'w1' });
		const link = server.addLink({ issue: 'w1', url: 'https://example.com/1' });
		const before = structuredClone(item);
		server.transfer('w1', 'q');

		expect(item).toStrictEqual({
			...before,
			project: 'q',
			sequence_id: 8,
			state: 'q-review',
			labels: ['q-bug'],
			updated_at: expect.any(String),
			last_activity_at: item.updated_at,
		});
		expect(item.updated_at > child.created_at).toBe(true);
		expect([child.project, child.parent]).toEqual(['p', 'w1']);
		expect(server.relations).toEqual([{ from: 'w1', to: child.id, type: 'blocks' }]);
		expect([comment.project, link.project]).toEqual(['q', 'q']);
		expect([...server.history.values()].filter((row) => row.issue === 'w1').at(-1)).toMatchObject({
			verb: 'transferred',
			field: 'project',
			project: 'q',
			old_value: null,
			new_value: null,
			created_at: item.updated_at,
		});
	});

	test('a state without a namesake becomes the default one, else the first; unreadable labels stay so', () => {
		const { server, item } = twoProjects();
		item.state = 'st-todo';
		item.labels = null;
		server.transfer('w1', 'q');
		expect([item.state, item.labels]).toEqual(['q-ready', null]);

		// `r` has no default state.
		server.addState({ id: 'r-first', project: 'r', name: 'Open', group: 'unstarted' });
		server.addState({ id: 'r-second', project: 'r', name: 'Shut', group: 'completed' });
		server.transfer('w1', 'r');
		expect([item.state, item.sequence_id]).toEqual(['r-first', 1]);

		server.addProject({ id: 'bare', identifier: 'BARE' });
		server.transfer('w1', 'bare');
		expect(item.state).toBe('');
	});

	test('a transfer to its own project changes nothing; an unknown work item or project throws', () => {
		const { server, item } = twoProjects();
		const before = structuredClone(item);
		const records = server.history.size;
		expect(server.wasIn('w1', 'p')).toBe(false);
		server.transfer('w1', 'p');
		expect(item).toStrictEqual(before);
		expect(server.history.size).toBe(records);
		expect(() => server.transfer('none', 'q')).toThrow('fake Plane has no work item none');
		expect(() => server.transfer('w1', 'none')).toThrow('fake Plane has no project none');
		expect(item).toStrictEqual(before);
	});

	test.each([
		['not read there', false, 403, 403],
		['read there before it left', true, 404, 200],
	])('under a former project that had %s', async (_name, read, refused, listed) => {
		const { server, status } = twoProjects();
		server.addComment({ id: 'old', issue: 'w1' });
		const at = path`/projects/p/work-items/w1/`;
		if (read) expect(await status('GET', at)).toBe(200);
		server.transfer('w1', 'q');
		const under = (rest: string) => `${at}${rest}` as PlanePath;
		const asked: Array<[number, string, PlanePath, Record<string, string>?]> = [
			[refused, 'GET', at],
			[refused, 'PATCH', at, { state: 'st-todo' }],
			[listed, 'GET', under('comments/')],
			[201, 'POST', under('comments/'), { comment_html: '<p>x</p>' }],
			[refused, 'GET', under('comments/old/')],
			[refused, 'PATCH', under('comments/old/'), { comment_html: '<p>x</p>' }],
			[listed, 'GET', under('links/')],
			[refused, 'POST', under('links/'), { url: 'https://example.com/', title: 'x' }],
			[refused, 'GET', under('relations/')],
			[refused, 'GET', under('activities/')],
			[refused, 'POST', under('archive/')],
			[refused, 'DELETE', under('unarchive/')],
		];
		for (const [expected, method, route, body] of asked)
			expect([method, route, await status(method, route, body)]).toEqual([method, route, expected]);
		const known = PlaneServer.routes.filter((route) => route.includes('/work-items/:item/'));
		expect(asked).toHaveLength(known.length);
	});

	test('a work item transferred back reads through its first project, and the second is the former one', async () => {
		const { server, http, status } = twoProjects();
		server.transfer('w1', 'q');
		server.transfer('w1', 'p');
		expect([server.wasIn('w1', 'p'), server.wasIn('w1', 'q')]).toEqual([false, true]);
		const read = await http.request('GET', path`/projects/p/work-items/w1/`);
		expect(read.body).toMatchObject({ project: 'p', sequence_id: 4 });
		expect(await status('GET', path`/projects/q/work-items/w1/`)).toBe(403);
		expect(await status('GET', path`/projects/q/work-items/w1/comments/`)).toBe(403);
		expect(await status('GET', path`/work-items/ENG-3/`)).toBe(404);
	});

	test('the read by id that counts is one that answered 200, in the project the item then left', async () => {
		const { server, status } = twoProjects();
		const inP = path`/projects/p/work-items/w1/`;
		const inQ = path`/projects/q/work-items/w1/`;
		// Refused: no read.
		server.archive('w1');
		expect(await status('GET', inP)).toBe(404);
		server.items.get('w1')!.archived_at = null;
		server.transfer('w1', 'q');
		expect([server.readBefore('w1', 'p'), await status('GET', inP)]).toEqual([false, 403]);
		// The read in `q` speaks of `q` only.
		expect(await status('GET', inQ)).toBe(200);
		server.transfer('w1', 'p');
		expect([server.readBefore('w1', 'q'), server.readBefore('w1', 'p')]).toEqual([true, false]);
		// And not of the next stay in `p`, in which nothing read the item.
		server.transfer('w1', 'q');
		expect([server.readBefore('w1', 'p'), await status('GET', inP)]).toEqual([false, 403]);
		expect(server.readBefore('none', 'p')).toBe(false);
	});

	test('a list comes in pages', async () => {
		const server = seeded();
		for (let i = 1; i <= 250; i++) server.addItem({ project: 'p', name: `item ${i}` });
		const http = server.http();
		const all = await http.listAll(path`/projects/p/work-items/`);
		expect(all.map((row) => row.sequence_id)).toEqual(
			Array.from({ length: 250 }, (_, i) => 250 - i),
		);

		const page = async (query: Record<string, string>) =>
			(await http.request('GET', path`/projects/p/work-items/`, { query })).body as Record<
				string,
				unknown
			> & { results: Array<{ name: string }> };
		const first = await page({ per_page: '100' });
		expect(first.results).toHaveLength(100);
		expect(first).toMatchObject({
			next_page_results: true,
			next_cursor: '100:1:0',
			total_count: 250,
			count: 100,
		});
		const last = await page({ per_page: '100', cursor: '100:2:0' });
		expect(last.results.map((r) => r.name).slice(0, 2)).toEqual(['item 50', 'item 49']);
		expect(last).toMatchObject({ next_page_results: false, total_count: 250, count: 50 });
		// A last page that is full has no next one.
		const full = await page({ per_page: '125', cursor: '125:1:0' });
		expect(full).toMatchObject({ next_page_results: false, count: 125 });
		const whole = await page({});
		expect(whole).toMatchObject({ next_cursor: '1000:1:0', count: 250 });
	});

	test('an answer is a copy', async () => {
		const server = seeded();
		const item = server.addItem({ project: 'p', name: 'before', labels: ['l1'] });
		const http = server.http();
		const route = path`/projects/p/work-items/`;
		const first = await http.listAll(route);
		item.name = 'after';
		item.labels?.push('l2');
		expect(first[0]).toMatchObject({ name: 'before', labels: ['l1'] });
		expect((await http.listAll(route))[0]).toMatchObject({ name: 'after', labels: ['l1', 'l2'] });
	});

	test('a project the bot is not in and an unknown one answer 403; an unknown key prefix 404', async () => {
		const server = seeded();
		server.addProject({ id: 'closed', identifier: 'SEC' });
		server.addItem({ project: 'closed', sequence_id: 4 });
		server.forbidden.add('closed');
		const item = server.addItem({ project: 'p' });
		const http = server.http();
		const status = async (route: PlanePath) => (await failure(http.request('GET', route))).status;

		expect(await status(path`/projects/closed/states/`)).toBe(403);
		expect(await status(path`/work-items/SEC-4/`)).toBe(403);
		expect(await status(path`/work-items/SEC-99/`)).toBe(403);
		expect(await status(path`/projects/nope/states/`)).toBe(403);
		expect(await status(path`/work-items/NOPE-1/`)).toBe(404);
		expect(await status(path`/work-items/word/`)).toBe(404);
		expect(await status(path`/work-items/SEC-4x/`)).toBe(404);
		server.addProject({ id: 'q', identifier: 'OPS' });
		// A work item asked through another project is refused as an unknown one.
		expect(await status(path`/projects/p/work-items/missing/`)).toBe(403);
		expect(await status(path`/projects/q/work-items/${item.id}/`)).toBe(403);
		item.archived_at = '2026-10-05T00:00:00Z';
		expect(await status(path`/projects/q/work-items/${item.id}/`)).toBe(403);
		expect(await status(path`/projects/p/work-items/${item.id}/`)).toBe(404);
		// A module nobody has, and one asked through another project, have no work items: an empty page, not a refusal.
		const open = server.addItem({ project: 'p' });
		const module = server.addModule({ project: 'p', name: 'M', items: [open.id] });
		const none = { status: 200, body: { results: [], total_count: 0 } };
		for (const route of [
			path`/projects/p/modules/missing/module-issues/`,
			path`/projects/q/modules/${module.id}/module-issues/`,
		])
			expect(await http.request('GET', route)).toMatchObject(none);
	});

	test('an unknown work item is 403 on every route under it', async () => {
		const http = seeded().http();
		const at = path`/projects/p/work-items/missing/`;
		const under = (rest: string) => `${at}${rest}` as PlanePath;
		const asked: Array<[string, PlanePath, Record<string, string>?]> = [
			['GET', at],
			['PATCH', at, { state: 'st-todo' }],
			['GET', under('comments/')],
			['POST', under('comments/'), { comment_html: '<p>x</p>' }],
			['GET', under('comments/none/')],
			['PATCH', under('comments/none/'), { comment_html: '<p>x</p>' }],
			['GET', under('links/')],
			['POST', under('links/'), { url: 'https://example.com/', title: 'x' }],
			['GET', under('relations/')],
			['GET', under('activities/')],
			['POST', under('archive/')],
			['DELETE', under('unarchive/')],
		];
		for (const [method, route, body] of asked) {
			const { status } = await failure(http.request(method, route, { body }));
			expect([method, route, status]).toEqual([method, route, 403]);
		}
		const known = PlaneServer.routes.filter((route) => route.includes('/work-items/:item/'));
		expect(asked).toHaveLength(known.length);
	});

	test('a refusal carries the fields Plane sends with its status', async () => {
		const server = seeded();
		const item = server.addItem({ project: 'p' });
		const http = server.http();
		const refused = async (method: string, route: PlanePath, body?: Record<string, string>) =>
			http.request(method, route, { body, allowed: [400, 403, 404, 409] });
		const error = expect.any(String);

		expect(await refused('GET', path`/projects/nope/states/`)).toStrictEqual({
			status: 403,
			body: { detail: error },
		});
		expect(await refused('GET', path`/projects/p/work-items/missing/`)).toStrictEqual({
			status: 403,
			body: { detail: error },
		});
		expect(await refused('GET', path`/work-items/ENG-99/`)).toStrictEqual({
			status: 404,
			body: { error },
		});
		const archive = path`/projects/p/work-items/${item.id}/archive/`;
		// The refusal of an archive is of another shape than the rest.
		expect(await refused('POST', archive)).toStrictEqual({
			status: 400,
			body: { error_code: expect.any(Number), error_message: error },
		});

		const pair = { external_source: 's', external_id: 'x' };
		const comments = path`/projects/p/work-items/${item.id}/comments/`;
		for (const [route, body] of [
			[path`/projects/p/work-items/`, { name: 'n', ...pair }],
			[comments, { comment_html: 'c', ...pair }],
		] as const) {
			const { body: first } = await refused('POST', route, body);
			const { id } = first as { id: string };
			expect(await refused('POST', route, body)).toStrictEqual({
				status: 409,
				body: { error, id },
			});
		}
	});

	test('projects, members, states, labels, modules and the installation answer their rows', async () => {
		const server = seeded();
		server.addProject({ id: 'q', identifier: 'OPS', archived_at: '2026-10-01T00:00:00Z' });
		server.addMember({ id: 'u1', display_name: 'Ada', avatar_url: '/a.png' });
		server.addMember({ id: 'u2' });
		server.addState({ id: 'st-2', project: 'q', name: 'Other', group: 'started' });
		server.addLabel({ id: 'lab-q', project: 'q', name: 'other' });
		server.addModule({ id: 'mod-q', project: 'q', name: 'Elsewhere' });
		const module = server.addModule({ project: 'p', name: 'M1' });
		const http = server.http();

		expect(await http.listAll(path`/projects/`)).toEqual([
			{
				id: 'p',
				identifier: 'ENG',
				name: 'Engine',
				archived_at: null,
				intake_view: false,
				module_view: true,
			},
			{
				id: 'q',
				identifier: 'OPS',
				name: 'OPS',
				archived_at: '2026-10-01T00:00:00Z',
				intake_view: false,
				module_view: true,
			},
		]);
		// Not a page: a bare array, whatever is asked of it.
		const members = await http.request('GET', path`/members/`, { query: { per_page: '1' } });
		expect(members.body).toEqual([
			{ id: 'u1', display_name: 'Ada', avatar_url: '/a.png', avatar: '', is_bot: false },
			{ id: 'u2', display_name: 'u2', avatar_url: null, avatar: '', is_bot: false },
		]);
		expect(await http.listAll(path`/projects/p/states/`)).toEqual([
			{
				id: 'st-todo',
				project: 'p',
				name: 'Todo',
				group: 'unstarted',
				sequence: 10000,
				default: false,
			},
		]);
		const label = await http.request('POST', path`/projects/p/labels/`, {
			body: { name: 'bug', color: '#000000' },
		});
		expect(label).toEqual({ status: 201, body: { id: 'fake-l-1', project: 'p', name: 'bug' } });
		expect(await http.listAll(path`/projects/p/labels/`)).toEqual([
			{ id: 'fake-l-1', project: 'p', name: 'bug' },
		]);
		expect(module.id).toBe('fake-m-1');
		expect(await http.listAll(path`/projects/p/modules/`)).toEqual([
			{ id: 'fake-m-1', project: 'p', name: 'M1', status: 'planned' },
		]);
		server.botId = 'bot-7';
		const bot = await http.request('GET', path`/auth/o/app-installation/`, {
			query: { id: 'inst-3' },
			base: 'origin',
		});
		expect(bot.body).toEqual({ id: 'inst-3', app_bot: 'bot-7' });
	});

	test('a project is listed with the modules it was seeded with, a module with its status', async () => {
		const server = new PlaneServer();
		server.addProject({ id: 'p', identifier: 'ENG', module_view: false });
		server.addModule({ id: 'mod-1', project: 'p', name: 'M1', status: 'paused' });
		server.addModule({ id: 'mod-2', project: 'p', name: 'M2', status: undefined });
		const http = server.http();

		expect(await http.listAll(path`/projects/`)).toMatchObject([{ module_view: false }]);
		expect(await http.listAll(path`/projects/p/modules/`)).toEqual([
			{ id: 'mod-2', project: 'p', name: 'M2', status: 'planned' },
			{ id: 'mod-1', project: 'p', name: 'M1', status: 'paused' },
		]);
	});

	test('labels and modules are listed newest first, states by their sequence', async () => {
		const server = seeded();
		const http = server.http();
		const ids = async (route: PlanePath) => (await http.listAll(route)).map((row) => row.id);
		for (const id of ['b', 'a', 'c']) {
			server.addLabel({ id: `lab-${id}`, project: 'p', name: id });
			server.addModule({ id: `mod-${id}`, project: 'p', name: id });
		}
		expect(await ids(path`/projects/p/labels/`)).toEqual(['lab-c', 'lab-a', 'lab-b']);
		expect(await ids(path`/projects/p/modules/`)).toEqual(['mod-c', 'mod-a', 'mod-b']);
		const state = { project: 'p', name: 'S', group: 'started' };
		server.addState({ ...state, id: 'st-last', sequence: 90_000 });
		server.addState({ ...state, id: 'st-first', sequence: 5000 });
		expect(await ids(path`/projects/p/states/`)).toEqual(['st-first', 'st-todo', 'st-last']);
	});

	test('a second label of one name in a project is 409 with the id of the first', async () => {
		const server = seeded();
		server.addProject({ id: 'q', identifier: 'OPS' });
		server.addLabel({ id: 'lab-q', project: 'q', name: 'bug' });
		const http = server.http();
		const labels = path`/projects/p/labels/`;
		const post = (name: string) =>
			http.request('POST', labels, { body: { name, color: '#000000' }, allowed: [409] });

		expect((await post('bug')).status).toBe(201);
		expect(await post('bug')).toEqual({
			status: 409,
			body: {
				error: 'Label with the same name already exists in the project',
				id: 'fake-l-1',
				name: 'bug',
			},
		});
		expect((await post('Bug')).status).toBe(201);
		expect(await http.listAll(labels)).toHaveLength(2);
	});

	test('a release is created every time, takes a changelog and work items once', async () => {
		const server = seeded();
		const item = server.addItem({ project: 'p' });
		const other = server.addItem({ project: 'p' });
		const http = server.http();
		const release = {
			name: 'v1',
			status: 'released',
			release_date: '2026-10-07',
			external_source: 'gh',
			external_id: 'v1',
		};
		const first = await http.upsert(path`/releases/`, release);
		const second = await http.upsert(path`/releases/`, release);
		expect([first, second]).toEqual([
			{ id: 'fake-r-1', created: true },
			{ id: 'fake-r-2', created: true },
		]);
		await http.request('PATCH', path`/releases/fake-r-1/changelog/`, {
			body: { description_html: '<p>log</p>' },
		});
		const attach = path`/releases/fake-r-1/work-items/`;
		await http.request('POST', attach, { body: { work_item_ids: [item.id] } });
		await http.request('POST', attach, { body: { work_item_ids: [other.id] } });
		await http.request('POST', attach, { body: { work_item_ids: [item.id] } });
		expect(server.releases.get('fake-r-1')).toMatchObject({
			changelog: '<p>log</p>',
			work_items: [item.id, other.id],
		});
		expect(await http.listAll(path`/releases/`)).toEqual([
			{ id: 'fake-r-1', ...release },
			{ id: 'fake-r-2', ...release },
		]);
		const missing = http.request('PATCH', path`/releases/none/changelog/`, {
			body: { description_html: '' },
		});
		expect((await failure(missing)).status).toBe(404);
		const attachMissing = http.request('POST', path`/releases/none/work-items/`, {
			body: { work_item_ids: [] },
		});
		expect((await failure(attachMissing)).status).toBe(404);
	});

	test('a seed fills what it was not given', async () => {
		const server = new PlaneServer();
		server.addProject({ id: 'p', identifier: 'ENG' });
		server.addProject({ id: 'q', identifier: 'OPS' });
		const stateless = server.addItem({ project: 'p' });
		expect(stateless).toEqual({
			id: 'fake-w-1',
			project: 'p',
			sequence_id: 1,
			name: 'item fake-w-1',
			state: '',
			priority: 'none',
			assignees: [],
			labels: [],
			description_html: '<p></p>',
			description_stripped: '',
			external_source: null,
			external_id: null,
			parent: null,
			start_date: null,
			archived_at: null,
			created_at: '2026-10-06T00:00:01.000Z',
			updated_at: '2026-10-06T00:00:01.000Z',
			created_by: 'bot-1',
			created_via: { id: 'fake-token', kind: 'api_token' },
			last_activity_at: '2026-10-06T00:00:01.000Z',
		});
		expect(server.addItem({ project: 'p' }).created_at).toBe('2026-10-06T00:00:02.000Z');
		const worded = server.addItem({ project: 'p', description_html: '<p>Two <b>words</b></p>' });
		expect(worded.description_stripped).toBe('Two words');
		const none = server.addItem({ project: 'p', description_html: null });
		expect([none.description_html, none.description_stripped]).toEqual([null, null]);
		server.addState({ id: 'a', project: 'p', name: 'A', group: 'backlog' });
		const second = server.addState({ id: 'b', project: 'p', name: 'B', group: 'started' });
		const elsewhere = server.addState({ id: 'c', project: 'q', name: 'C', group: 'backlog' });
		expect([second.sequence, elsewhere.sequence]).toEqual([20_000, 10_000]);
		const module = server.addModule({ project: 'p', name: 'M' });
		const http = server.http();
		expect(await http.listAll(path`/projects/p/modules/${module.id}/module-issues/`)).toEqual([]);
		expect(() => server.addComment({ issue: 'none' })).toThrow('fake Plane has no work item none');
		expect(() => server.addLink({ issue: 'none', url: 'u' })).toThrow(
			'fake Plane has no work item none',
		);
	});

	test('the transport has no rate limit, and fetch reads a request without a method', async () => {
		const server = seeded();
		const http = server.http();
		// More than the 50 a minute planeHttp allows by default.
		for (let i = 0; i < 60; i++) await http.request('GET', path`/projects/`);
		const res = await server.fetch('http://plane.fake/api/v1/workspaces/w/projects/', {});
		expect(await res.json()).toMatchObject({ total_count: 1 });
	});

	test('a failure of the fake itself is not answered as Plane', async () => {
		const server = seeded();
		const item = server.addItem({ project: 'p' });
		const broken = new Error('broken');
		broken.name = 'Broken';
		server.linksOf = () => {
			throw broken;
		};
		const call = server.http().listAll(path`/projects/p/work-items/${item.id}/links/`);
		expect(await failure(call)).toEqual({ status: 0, reason: 'Broken' });
	});

	test('a run activity is kept', async () => {
		const server = seeded();
		const res = await server.http().request('POST', path`/runs/run-9/activities/`, {
			body: { type: 'response', content: { type: 'response', body: 'done' } },
		});
		expect(res.status).toBe(201);
		await server.http().request('POST', path`/runs/run-10/activities/`, {
			body: { type: 'response' },
		});
		expect(server.activities).toEqual([
			{ run: 'run-9', body: 'done' },
			{ run: 'run-10', body: '' },
		]);
	});
});
