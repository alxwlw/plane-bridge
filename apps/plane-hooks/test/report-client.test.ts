import type { PlaneAuth } from '@alxwlw/plane-app';
import { PlaneApiError, planeHttp } from '@alxwlw/plane-app/http';
import { describe, expect, test } from 'bun:test';

import { MODULES_SCOPE, REPORT_SCOPES, ReportClient } from '../src/report/client.ts';

const auth: PlaneAuth = {
	headers: () => Promise.resolve({ Authorization: 'Bearer t' }),
	invalidate() {},
};

type Reply = { status: number; body?: unknown };
type Call = { method: string; path: string; query: Record<string, string>; body: unknown };

const ROOT = '/api/v1/workspaces/example-ws';

function stub(...replies: Reply[]) {
	const calls: Call[] = [];
	const fetch = async (input: string, init: RequestInit): Promise<Response> => {
		const url = new URL(input);
		calls.push({
			method: init.method ?? 'GET',
			path: url.pathname.replace(ROOT, ''),
			query: Object.fromEntries(url.searchParams),
			body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
		});
		const reply = replies.shift();
		if (!reply) throw new Error(`unexpected request ${init.method} ${input}`);
		return new Response(reply.body === undefined ? '' : JSON.stringify(reply.body), {
			status: reply.status,
		});
	};
	const client = new ReportClient(
		planeHttp({
			planeUrl: 'https://plane.example.com',
			workspace: 'example-ws',
			auth,
			limiter: { acquire: async () => {} },
			fetch,
		}),
		'inst-1',
	);
	return { calls, client };
}

const ok = (body: unknown): Reply => ({ status: 200, body });
const rows = (...results: unknown[]): Reply => ok({ results, next_page_results: false });

const PROJECT = { id: 'p1', identifier: 'APP', name: 'app', modules: null };
const row = (id: string, sequence_id: number, over: Record<string, unknown> = {}) => ({
	id,
	sequence_id,
	name: `name of ${id}`,
	state: `state of ${id}`,
	assignees: [`assignee of ${id}`],
	created_at: '2027-01-01T10:00:00Z',
	created_by: `author of ${id}`,
	created_via: null,
	last_activity_at: '2027-01-02T10:00:00Z',
	...over,
});

describe('ReportClient', () => {
	test('asks for the eight scopes of the report', () => {
		expect(REPORT_SCOPES).toEqual([
			'projects:read',
			'projects.states:read',
			'projects.work_items:read',
			'projects.work_items.comments:read',
			'projects.work_items.activities:read',
			'workspaces.members:read',
			'wiki.pages:read',
			'wiki.pages:write',
		]);
	});

	test('the scope of the modules part is not among them', () => {
		expect(MODULES_SCOPE).toBe('projects.modules:read');
		expect(REPORT_SCOPES).not.toContain(MODULES_SCOPE);
	});

	test('the bot is the app_bot of the installation', async () => {
		const { calls, client } = stub(ok({ app_bot: 'bot-7' }));
		expect(await client.botId()).toBe('bot-7');
		expect(calls[0]).toMatchObject({
			path: '/auth/o/app-installation/',
			query: { id: 'inst-1' },
		});
	});

	test('an item archived between the two reads is returned once, as the archived list has it', async () => {
		const { client } = stub(
			rows(row('a', 1), row('b', 2)),
			rows(row('a', 1, { state: 'state read later' })),
			rows(row('b', 2)),
		);

		const items = await client.items(PROJECT);

		expect(items.map((item) => [item.id, item.stateId])).toEqual([
			['a', 'state read later'],
			['b', 'state of b'],
		]);
	});

	test('a later read of an item stands over an earlier one', async () => {
		const { client } = stub(
			rows(row('a', 1)),
			rows(row('a', 1, { state: 'archived state' })),
			rows(row('a', 1, { state: 'state of the last read' })),
		);

		expect((await client.items(PROJECT)).map((item) => item.stateId)).toEqual([
			'state of the last read',
		]);
	});

	test('a null actor, author and state of a record are taken as unknown', async () => {
		const record = { created_at: '2027-01-01T10:00:00Z', actor: null, created_via: null };
		const { client } = stub(
			rows({ ...record, field: 'state', old_identifier: null, new_identifier: 'n' }),
			rows({ ...record, field: 'state', old_identifier: 'o', new_identifier: null }),
			rows(record),
			rows(row('w1', 1, { created_by: null })),
			rows(),
			rows(),
		);
		const at = record.created_at;
		const unknown = { actor: null, via: null };

		expect(await client.history('p1', 'w1')).toEqual([
			{ at, by: unknown, state: { from: null, to: 'n' } },
		]);
		expect(await client.history('p1', 'w1')).toEqual([
			{ at, by: unknown, state: { from: 'o', to: null } },
		]);
		expect(await client.comments('p1', 'w1')).toEqual([{ at, by: unknown }]);
		expect((await client.items(PROJECT))[0]?.created).toEqual(unknown);
	});

	test.each(['actor', 'old_identifier', 'new_identifier'])(
		'a record without the field %s is still an error',
		async (field) => {
			const record: Record<string, unknown> = {
				created_at: '2027-01-01T10:00:00Z',
				actor: 'u',
				field: 'state',
				old_identifier: 'o',
				new_identifier: 'n',
			};
			delete record[field];
			const { client } = stub(rows(record));

			const failed = await client.history('p1', 'w1').then(() => null, String);

			expect(failed).toContain(`no string field "${field}"`);
		},
	);

	test('an item without its author is still an error', async () => {
		const { client } = stub(rows(row('w1', 1, { created_by: undefined })), rows(), rows());
		const failed = await client.items(PROJECT).then(() => null, String);
		expect(failed).toContain('no string field "created_by"');
	});

	test('an archived project is left out', async () => {
		const { client } = stub(
			rows(
				{ id: 'p1', identifier: 'APP', name: 'app', archived_at: null },
				{ id: 'p2', identifier: 'OLD', name: 'old', archived_at: '2026-12-01T00:00:00Z' },
				{ id: 'p3', identifier: 'WEB', name: 'web' },
			),
		);
		expect(await client.projects()).toEqual([
			{ id: 'p1', identifier: 'APP', name: 'app', modules: null },
			{ id: 'p3', identifier: 'WEB', name: 'web', modules: null },
		]);
	});

	test('a project says whether it has modules on; one that does not say is unknown', async () => {
		const project = (id: string, over: Record<string, unknown>) => ({
			id,
			identifier: id,
			name: id,
			...over,
		});
		const { client } = stub(
			rows(
				project('on', { module_view: true }),
				project('off', { module_view: false }),
				project('silent', {}),
				project('empty', { module_view: null }),
			),
		);

		expect((await client.projects()).map((one) => [one.id, one.modules])).toEqual([
			['on', true],
			['off', false],
			['silent', null],
			['empty', null],
		]);
	});

	test('a module has its name and status', async () => {
		const { calls, client } = stub(
			rows({ id: 'm1', name: 'Sign-in', status: 'in-progress', total_issues: 3 }),
		);
		expect(await client.modules('p1')).toEqual([
			{ id: 'm1', name: 'Sign-in', status: 'in-progress' },
		]);
		expect(calls.map((c) => [c.method, c.path])).toEqual([['GET', '/projects/p1/modules/']]);
	});

	test('a module without its status is an error', async () => {
		const { client } = stub(rows({ id: 'm1', name: 'Sign-in' }));
		const failed = await client.modules('p1').then(() => null, String);
		expect(failed).toContain('no string field "status"');
	});

	test('the work items of a module are their ids in the order of Plane, every page read', async () => {
		const { calls, client } = stub(
			ok({
				results: [{ id: 'w2' }, { id: 'w1' }],
				next_page_results: true,
				next_cursor: 'second',
			}),
			rows({ id: 'w3' }),
		);
		expect(await client.moduleItems('p1', 'm1')).toEqual(['w2', 'w1', 'w3']);
		const route = '/projects/p1/modules/m1/module-issues/';
		expect(calls.map((c) => [c.method, c.path, c.query.cursor])).toEqual([
			['GET', route, undefined],
			['GET', route, 'second'],
		]);
	});

	/** `count` rows of a module, `w<from>` and on. */
	const members = (from: number, count: number) =>
		Array.from({ length: count }, (_, i) => ({ id: `w${from + i}` }));

	test('a module of fewer work items than a page is read once', async () => {
		const { calls, client } = stub(rows(...members(1, 99)));

		expect(await client.moduleItems('p1', 'm1')).toHaveLength(99);
		expect(calls).toHaveLength(1);
	});

	test('a module of a page of work items or more is read twice and the reads are joined', async () => {
		const { calls, client } = stub(rows(...members(1, 100)), rows(...members(2, 100)));

		expect(await client.moduleItems('p1', 'm1')).toEqual(members(1, 101).map((one) => one.id));
		expect(calls).toHaveLength(2);
	});

	test('a state has its name and group', async () => {
		const { calls, client } = stub(rows({ id: 's1', name: 'Todo', group: 'unstarted' }));
		expect(await client.states('p1')).toEqual([{ id: 's1', name: 'Todo', group: 'unstarted' }]);
		expect(calls[0]?.path).toBe('/projects/p1/states/');
	});

	test('both lists of work items are asked for the same fields and joined', async () => {
		const { calls, client } = stub(
			rows(row('w1', 617)),
			rows(
				row('w2', 598, {
					created_via: { id: 'a', kind: 'api_token' },
					last_activity_at: null,
					assignees: [],
				}),
			),
			rows(),
		);
		const items = await client.items(PROJECT);
		const fields =
			'id,sequence_id,name,state,assignees,created_at,created_by,created_via,last_activity_at';
		expect(calls.map((c) => [c.path, c.query.fields])).toEqual([
			['/projects/p1/work-items/', fields],
			['/projects/p1/archived-work-items/', fields],
			['/projects/p1/work-items/', fields],
		]);
		expect(items).toEqual([
			{
				id: 'w1',
				key: 'APP-617',
				name: 'name of w1',
				projectId: 'p1',
				stateId: 'state of w1',
				assignees: ['assignee of w1'],
				createdAt: '2027-01-01T10:00:00Z',
				created: { actor: 'author of w1', via: null },
				lastActivityAt: '2027-01-02T10:00:00Z',
			},
			{
				id: 'w2',
				key: 'APP-598',
				name: 'name of w2',
				projectId: 'p1',
				stateId: 'state of w2',
				assignees: [],
				createdAt: '2027-01-01T10:00:00Z',
				created: { actor: 'author of w2', via: { kind: 'api_token', name: null } },
				lastActivityAt: null,
			},
		]);
	});

	test('a change of state carries its two ids, another record none; the token is named', async () => {
		const record = (field: string | null, created_via: unknown) => ({
			created_at: '2027-01-03T10:00:00Z',
			actor: 'u1',
			created_via,
			field,
			old_identifier: 'from-1',
			new_identifier: 'to-1',
		});
		const { calls, client } = stub(
			rows(
				record('state', { id: 'a', kind: 'oauth_app', name: 'acme-app', slug: 'acme' }),
				record('labels', { id: 'b', kind: 'api_token' }),
				record(null, null),
			),
		);
		const at = '2027-01-03T10:00:00Z';
		expect(await client.history('p1', 'w1')).toEqual([
			{
				at,
				by: { actor: 'u1', via: { kind: 'oauth_app', name: 'acme-app' } },
				state: { from: 'from-1', to: 'to-1' },
			},
			{ at, by: { actor: 'u1', via: { kind: 'api_token', name: null } }, state: null },
			{ at, by: { actor: 'u1', via: null }, state: null },
		]);
		expect(calls[0]?.path).toBe('/projects/p1/work-items/w1/activities/');
	});

	test('a comment has its moment and who wrote it', async () => {
		const { calls, client } = stub(
			rows({
				created_at: '2027-01-02T08:00:00Z',
				actor: 'u2',
				created_by: 'somebody else',
				created_via: { kind: 'api_token' },
			}),
		);
		expect(await client.comments('p1', 'w1')).toEqual([
			{ at: '2027-01-02T08:00:00Z', by: { actor: 'u2', via: { kind: 'api_token', name: null } } },
		]);
		expect(calls[0]?.path).toBe('/projects/p1/work-items/w1/comments/');
	});

	test('a member is a bot by is_bot, and is called by the display name, the full name or the id', async () => {
		const { client } = stub(
			ok([
				{ id: 'm1', display_name: 'anna', first_name: 'Anna', last_name: 'A', is_bot: false },
				{ id: 'm2', display_name: '', first_name: 'Boris', last_name: 'B', is_bot: true },
				{ id: 'm3', display_name: '', first_name: '', last_name: 'Solo' },
				{ id: 'm4', display_name: '', first_name: '', last_name: '' },
			]),
		);
		expect(await client.members()).toEqual([
			{ id: 'm1', name: 'anna', bot: false },
			{ id: 'm2', name: 'Boris B', bot: true },
			{ id: 'm3', name: 'Solo', bot: false },
			{ id: 'm4', name: 'm4', bot: false },
		]);
	});

	test('a collection says its owner and its members as Plane lists them', async () => {
		const { calls, client } = stub(
			ok({ id: 'c1', access: 0, owned_by_id: 'u0' }),
			ok([]),
			ok({ id: 'c2', access: 1, owned_by_id: 'u9' }),
			ok([
				{ id: 'row-2', member: 'u2' },
				{ id: 'row-3', member: 'u9' },
			]),
		);
		expect(await client.collection('c1')).toEqual({ private: false, owner: 'u0', members: [] });
		expect(await client.collection('c2')).toEqual({
			private: true,
			owner: 'u9',
			members: ['u2', 'u9'],
		});
		expect(calls.map((c) => c.path)).toEqual([
			'/collections/c1/',
			'/collections/c1/members/',
			'/collections/c2/',
			'/collections/c2/members/',
		]);
	});

	test('an access nobody has seen is not a private collection', async () => {
		for (const access of [2, -1]) {
			const { client } = stub(ok({ id: 'c1', access, owned_by_id: 'u1' }), ok([]));
			expect([access, (await client.collection('c1'))?.private]).toEqual([access, false]);
		}
	});

	test('a collection without its owner is an error, not an empty owner', async () => {
		for (const owned_by_id of [undefined, null, '']) {
			const { client } = stub(ok({ id: 'c1', access: 1, owned_by_id }), ok([]));
			const failed = await client.collection('c1').then(() => null, String);
			expect(failed).toContain('no string field "owned_by_id"');
		}
	});

	test('a collection Plane does not show is null, 403 or 404, and asks for no members', async () => {
		for (const status of [403, 404]) {
			const hidden = stub({ status, body: { detail: 'x' } });
			expect([status, await hidden.client.collection('c1')]).toEqual([status, null]);
			expect(hidden.calls).toHaveLength(1);
		}
	});

	test('another failure of the read of a collection is an error', async () => {
		const { calls, client } = stub({ status: 500, body: {} });
		const error: unknown = await client.collection('c1').catch((e: unknown) => e);
		expect(error).toBeInstanceOf(PlaneApiError);
		expect((error as PlaneApiError).status).toBe(500);
		expect(calls).toHaveLength(1);
	});

	test('a collection without an access is not taken for a private one', async () => {
		const { client } = stub(ok({ id: 'c1', owned_by_id: 'u1' }), ok([]));
		const failed = await client.collection('c1').then(() => null, String);
		expect(failed).toContain('no number field "access"');
	});

	test('a page of a week is found among all pages, by its collection and exact title', async () => {
		const row = (id: string, collection_id: string | null, name: string, archived_at?: string) => ({
			id,
			collection_id,
			name,
			archived_at: archived_at ?? null,
		});
		const { calls, client } = stub(
			ok({
				results: [
					row('a', 'c1', 'the title'),
					row('b', 'c1', 'the title and more'),
					row('e', 'c2', 'the title'),
					row('f', null, 'the title'),
					row('d', 'c1', ''),
				],
				next_page_results: true,
				next_cursor: 'second',
			}),
			rows(row('c', 'c1', 'the title', '2027-01-05T00:00:00Z')),
		);
		expect(await client.findPages('c1', 'the title')).toEqual([
			{ id: 'a', archived: false },
			{ id: 'c', archived: true },
		]);
		expect(calls.map((c) => [c.path, c.query.cursor])).toEqual([
			['/pages/', undefined],
			['/pages/', 'second'],
		]);
	});

	test('a row that does not say its collection is an error, not a week without a page', async () => {
		const { client } = stub(rows({ id: 'a', name: 'the title', archived_at: null }));
		const failed = await client.findPages('c1', 'the title').then(() => null, String);
		expect(failed).toContain('no field "collection_id"');
	});

	test('a page is created locked, in the collection, marked as ours', async () => {
		const { calls, client } = stub({ status: 201, body: { id: 'page-1' } });
		const page = { title: 't', html: '<p>h</p>', collection: 'c1', externalId: 'week-1' };
		expect(await client.createPage(page)).toEqual({ id: 'page-1' });
		expect(calls).toEqual([
			{
				method: 'POST',
				path: '/pages/',
				query: {},
				body: {
					name: 't',
					description_html: '<p>h</p>',
					collection_id: 'c1',
					is_locked: true,
					external_source: 'plane-hooks',
					external_id: 'week-1',
				},
			},
		]);
	});

	test('a page that failed with 500 is not sent again', async () => {
		const { calls, client } = stub({ status: 500 });
		const page = { title: 't', html: 'h', collection: 'c1', externalId: 'week-1' };
		const error: unknown = await client.createPage(page).catch((e: unknown) => e);
		expect((error as PlaneApiError).status).toBe(500);
		expect(calls).toHaveLength(1);
	});
});
