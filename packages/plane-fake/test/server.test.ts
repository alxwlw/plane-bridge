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
			].sort(),
		);
	});

	test('a list comes in pages', async () => {
		const server = seeded();
		for (let i = 1; i <= 250; i++) server.addItem({ project: 'p', name: `item ${i}` });
		const http = server.http();
		const all = await http.listAll(path`/projects/p/work-items/`);
		expect(all.map((row) => row.sequence_id)).toEqual(Array.from({ length: 250 }, (_, i) => i + 1));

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
		expect(last.results.map((r) => r.name).slice(0, 2)).toEqual(['item 201', 'item 202']);
		expect(last).toMatchObject({ next_page_results: false, total_count: 250, count: 50 });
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

	test('a project the bot is not in answers 403, an unknown one 404', async () => {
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
		expect(await status(path`/projects/nope/states/`)).toBe(404);
		expect(await status(path`/work-items/NOPE-1/`)).toBe(404);
		expect(await status(path`/work-items/word/`)).toBe(404);
		expect(await status(path`/projects/p/work-items/missing/`)).toBe(404);
		expect(await status(path`/projects/p/modules/missing/module-issues/`)).toBe(404);
		server.addProject({ id: 'q', identifier: 'OPS' });
		// An item, or a module, asked through another project is not there.
		expect(await status(path`/projects/q/work-items/${item.id}/`)).toBe(404);
		const module = server.addModule({ project: 'p', name: 'M' });
		expect(await status(path`/projects/q/modules/${module.id}/module-issues/`)).toBe(404);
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
			{ id: 'p', identifier: 'ENG', name: 'Engine', archived_at: null },
			{ id: 'q', identifier: 'OPS', name: 'OPS', archived_at: '2026-10-01T00:00:00Z' },
		]);
		expect(await http.listAll(path`/members/`)).toEqual([
			{ id: 'u1', display_name: 'Ada', avatar_url: '/a.png' },
			{ id: 'u2', display_name: 'u2', avatar_url: null },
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
			{ id: 'fake-m-1', project: 'p', name: 'M1' },
		]);
		server.botId = 'bot-7';
		const bot = await http.request('GET', path`/auth/o/app-installation/`, {
			query: { id: 'inst-3' },
			base: 'origin',
		});
		expect(bot.body).toEqual({ id: 'inst-3', app_bot: 'bot-7' });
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
		await http.request('POST', attach, { body: { work_item_ids: [item.id, other.id] } });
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

	test('a run activity is kept', async () => {
		const server = seeded();
		const res = await server.http().request('POST', path`/runs/run-9/activities/`, {
			body: { type: 'response', content: { type: 'response', body: 'done' } },
		});
		expect(res.status).toBe(201);
		expect(server.activities).toEqual([{ run: 'run-9', body: 'done' }]);
	});
});
