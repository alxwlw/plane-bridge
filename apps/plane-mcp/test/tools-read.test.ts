import { PlaneApiError } from '@alxwlw/plane-app/http';
import { describe, expect, test } from 'bun:test';

import type { CommentRow, ItemDetail } from '../src/plane.ts';
import { normalizeKey, type ToolDeps, type Workspace } from '../src/tools/common.ts';
import { itemCard, listProjects, myItems } from '../src/tools/read.ts';
import { type FakeCall, type FakeData, fakeApi } from './fake-api.ts';

const OWNER_ACME = '00000000-0000-4000-8000-000000000a01';
const OWNER_BETA = '00000000-0000-4000-8000-000000000b01';
const PROJECT = '00000000-0000-4000-8000-000000000011';
const MEMBER_ANA = '00000000-0000-4000-8000-000000000a02';
const MEMBER_BOB = '00000000-0000-4000-8000-000000000b02';

function detail(over: Partial<ItemDetail> & { sequenceId: number }): ItemDetail {
	return {
		id: `00000000-0000-4000-8000-${String(over.sequenceId).padStart(12, '0')}`,
		projectId: PROJECT,
		projectIdentifier: 'WEB',
		name: `Task ${over.sequenceId}`,
		stateName: 'Todo',
		stateGroup: 'unstarted',
		priority: 'none',
		targetDate: null,
		assignees: [],
		descriptionHtml: null,
		...over,
	};
}

function setup(acme: FakeData = {}, beta: FakeData = {}) {
	const a = fakeApi(acme);
	const b = fakeApi(beta);
	const workspaces: Workspace[] = [
		{ id: 'acme', slug: 'acme-ws', ownerId: OWNER_ACME, plane: a.api },
		{ id: 'beta', slug: 'beta-ws', ownerId: OWNER_BETA, plane: b.api },
	];
	const deps: ToolDeps = { workspaces, webUrl: 'https://plane.example.com' };
	return { deps, acmeCalls: a.calls, betaCalls: b.calls };
}

function data(result: { ok: boolean; data?: unknown; error?: string }): Record<string, unknown> {
	if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
	return result.data as Record<string, unknown>;
}

const names = (calls: FakeCall[]) => calls.map((c) => c.method);

describe('listProjects', () => {
	test('projects of both workspaces, in tenant order', async () => {
		const { deps } = setup(
			{
				projects: [
					{ id: 'p2', identifier: 'WEB', name: 'Website' },
					{ id: 'p1', identifier: 'API', name: 'Backend' },
				],
			},
			{ projects: [{ id: 'p3', identifier: 'OPS', name: 'Operations' }] },
		);
		expect(data(await listProjects(deps, {}))).toEqual({
			projects: [
				{ workspace: 'acme', identifier: 'API', name: 'Backend' },
				{ workspace: 'acme', identifier: 'WEB', name: 'Website' },
				{ workspace: 'beta', identifier: 'OPS', name: 'Operations' },
			],
		});
	});

	test('projects of one workspace are sorted by identifier whatever the input order', async () => {
		const { deps } = setup({
			projects: ['C', 'B', 'A', 'D'].map((identifier) => ({
				id: identifier,
				identifier,
				name: identifier,
			})),
		});
		const out = data(await listProjects(deps, { workspace: 'acme' }));
		expect((out.projects as { identifier: string }[]).map((p) => p.identifier)).toEqual([
			'A',
			'B',
			'C',
			'D',
		]);
	});

	test('no workspaces configured is an empty answer, not a failure', async () => {
		const deps: ToolDeps = { workspaces: [], webUrl: 'https://plane.example.com' };
		expect(await listProjects(deps, {})).toEqual({ ok: true, data: { projects: [] } });
		expect(await myItems(deps, {})).toEqual({ ok: true, data: { items: [] } });
	});

	test('a project title is cut to 255 code points', async () => {
		const { deps } = setup({ projects: [{ id: 'p', identifier: 'API', name: 'я'.repeat(300) }] });
		const out = data(await listProjects(deps, {}));
		expect((out.projects as { name: string }[])[0]?.name).toBe(`${'я'.repeat(254)}…`);
	});

	test('an unknown workspace id is an error naming the known ones', async () => {
		const { deps, acmeCalls } = setup();
		expect(await listProjects(deps, { workspace: 'gamma' })).toEqual({
			ok: false,
			error: 'unknown workspace "gamma": one of acme, beta',
		});
		expect(acmeCalls).toEqual([]);
	});

	test('one workspace down: the other answers with errors', async () => {
		const down = new PlaneApiError(503, 'GET', '/projects/');
		const { deps } = setup(
			{ projects: [{ id: 'p1', identifier: 'API', name: 'Backend' }] },
			{ errors: { projects: down } },
		);
		expect(data(await listProjects(deps, {}))).toEqual({
			projects: [{ workspace: 'acme', identifier: 'API', name: 'Backend' }],
			errors: [{ workspace: 'beta', error: 'PlaneApiError: Plane GET /projects/ → 503' }],
		});
	});

	test('both workspaces down is a failure naming both', async () => {
		const { deps } = setup(
			{ errors: { projects: new PlaneApiError(503, 'GET', '/projects/') } },
			{ errors: { projects: new PlaneApiError(401, 'GET', '/projects/') } },
		);
		expect(await listProjects(deps, {})).toEqual({
			ok: false,
			error:
				'acme: PlaneApiError: Plane GET /projects/ → 503; beta: PlaneApiError: Plane GET /projects/ → 401',
		});
	});

	test('with workspace: beta only beta is asked', async () => {
		const { deps, acmeCalls, betaCalls } = setup({}, { projects: [] });
		expect(data(await listProjects(deps, { workspace: 'beta' }))).toEqual({ projects: [] });
		expect(acmeCalls).toEqual([]);
		expect(names(betaCalls)).toEqual(['projects']);
	});
});

describe('myItems', () => {
	test('my items are sorted by due, nulls last, then priority, then key', async () => {
		const { deps } = setup(
			{
				items: [
					detail({ sequenceId: 5, assignees: [OWNER_ACME], targetDate: null, priority: 'urgent' }),
					detail({
						sequenceId: 3,
						assignees: [OWNER_ACME],
						targetDate: '2026-12-10',
						priority: 'low',
					}),
					detail({
						sequenceId: 2,
						assignees: [OWNER_ACME],
						targetDate: '2026-12-10',
						priority: 'high',
					}),
					detail({
						sequenceId: 4,
						assignees: [OWNER_ACME],
						targetDate: '2026-12-10',
						priority: 'high',
					}),
					detail({
						sequenceId: 1,
						assignees: [OWNER_ACME],
						targetDate: '2026-12-02',
						priority: 'none',
					}),
					detail({ sequenceId: 6, assignees: [OWNER_ACME], targetDate: null, priority: 'medium' }),
				],
			},
			{
				items: [
					detail({
						sequenceId: 7,
						projectIdentifier: 'OPS',
						assignees: [OWNER_BETA],
						targetDate: '2026-12-05',
					}),
				],
			},
		);
		const out = data(await myItems(deps, {}));
		expect((out.items as { key: string }[]).map((i) => i.key)).toEqual([
			'WEB-1',
			'OPS-7',
			'WEB-2',
			'WEB-4',
			'WEB-3',
			'WEB-5',
			'WEB-6',
		]);
		expect(out.truncated).toBeUndefined();
		expect(out.errors).toBeUndefined();
	});

	test('an item row carries the exact fields, the url and a clean title', async () => {
		const { deps } = setup({
			items: [
				detail({
					sequenceId: 9,
					assignees: [OWNER_ACME],
					name: 'Fix\u001b[31m login',
					stateName: 'In Progress',
					stateGroup: 'started',
					priority: 'high',
					targetDate: '2026-12-24',
				}),
			],
		});
		expect(data(await myItems(deps, { workspace: 'acme' }))).toEqual({
			items: [
				{
					key: 'WEB-9',
					workspace: 'acme',
					title: 'Fix[31m login',
					state: 'In Progress',
					stateGroup: 'started',
					priority: 'high',
					due: '2026-12-24',
					url: 'https://plane.example.com/acme-ws/browse/WEB-9/',
				},
			],
		});
	});

	test('my items: an unknown workspace is an error', async () => {
		const { deps, acmeCalls } = setup();
		expect(await myItems(deps, { workspace: 'gamma' })).toEqual({
			ok: false,
			error: 'unknown workspace "gamma": one of acme, beta',
		});
		expect(acmeCalls).toEqual([]);
	});

	test('my items order does not depend on the input order', async () => {
		const mk = (sequenceId: number, targetDate: string | null, priority: string) =>
			detail({ sequenceId, assignees: [OWNER_ACME], targetDate, priority });
		const rows = [
			mk(3, null, 'low'),
			mk(1, '2026-12-01', 'low'),
			mk(2, '2026-12-01', 'low'),
			mk(4, '2026-12-02', 'weird'),
			mk(5, '2026-12-02', 'none'),
			mk(6, '2026-12-02', 'urgent'),
		];
		const want = ['WEB-1', 'WEB-2', 'WEB-6', 'WEB-5', 'WEB-4', 'WEB-3'];
		for (const input of [
			rows,
			[...rows].reverse(),
			[rows[2]!, rows[5]!, rows[0]!, rows[3]!, rows[1]!, rows[4]!],
		]) {
			const { deps } = setup({ items: input });
			const out = data(await myItems(deps, {}));
			expect((out.items as { key: string }[]).map((i) => i.key)).toEqual(want);
		}
	});

	test('a title is cut to 255 code points', async () => {
		const { deps } = setup({
			items: [detail({ sequenceId: 1, assignees: [OWNER_ACME], name: 'я'.repeat(256) })],
		});
		const out = data(await myItems(deps, {}));
		expect((out.items as { title: string }[])[0]?.title).toBe(`${'я'.repeat(254)}…`);
	});

	test('my items are capped at 200 with truncated', async () => {
		const items = Array.from({ length: 205 }, (_, i) =>
			detail({ sequenceId: i + 1, assignees: [OWNER_ACME] }),
		);
		const { deps } = setup({ items });
		const out = data(await myItems(deps, {}));
		const keys = (out.items as { key: string }[]).map((i) => i.key);
		const expected = items
			.map((i) => `WEB-${i.sequenceId}`)
			.sort()
			.slice(0, 200);
		expect(keys).toEqual(expected);
		expect(out.truncated).toBe(true);
	});

	test('exactly 200 are not truncated', async () => {
		const items = Array.from({ length: 200 }, (_, i) =>
			detail({ sequenceId: i + 1, assignees: [OWNER_ACME] }),
		);
		const { deps } = setup({ items });
		const out = data(await myItems(deps, {}));
		expect(out.items as unknown[]).toHaveLength(200);
		expect(out.truncated).toBeUndefined();
	});

	test('my items ask each workspace for its own owner', async () => {
		const { deps, acmeCalls, betaCalls } = setup();
		await myItems(deps, {});
		expect(acmeCalls).toEqual([{ method: 'openItemsOf', args: [OWNER_ACME] }]);
		expect(betaCalls).toEqual([{ method: 'openItemsOf', args: [OWNER_BETA] }]);
	});

	test('one workspace down: the other answers with errors; both down fails', async () => {
		const down = new PlaneApiError(0, 'GET', '/work-items/');
		const one = setup(
			{ items: [detail({ sequenceId: 1, assignees: [OWNER_ACME] })] },
			{ errors: { openItemsOf: down } },
		);
		const out = data(await myItems(one.deps, {}));
		expect((out.items as unknown[]).length).toBe(1);
		expect(out.errors).toEqual([
			{ workspace: 'beta', error: 'PlaneApiError: Plane GET /work-items/ → 0' },
		]);
		const both = setup({ errors: { openItemsOf: down } }, { errors: { openItemsOf: down } });
		expect(await myItems(both.deps, {})).toEqual({
			ok: false,
			error:
				'acme: PlaneApiError: Plane GET /work-items/ → 0; beta: PlaneApiError: Plane GET /work-items/ → 0',
		});
	});
});

describe('itemCard', () => {
	test('a key is normalized: " web-31 " finds WEB-31', async () => {
		const { deps, acmeCalls } = setup({ items: [detail({ sequenceId: 31 })] });
		const out = data(await itemCard(deps, { key: ' web-31 ' }));
		expect(out.key).toBe('WEB-31');
		expect(acmeCalls[0]).toEqual({ method: 'itemByKey', args: ['WEB-31'] });
	});

	test('a malformed key is an error and no API call is made', async () => {
		for (const key of [
			'MR566',
			'MR-0',
			'',
			'..-1',
			'WEB-01',
			'ABCDEFGHIJKLM-1',
			'weß-1',
			'WEB-1/x',
		]) {
			const { deps, acmeCalls, betaCalls } = setup();
			expect(await itemCard(deps, { key })).toEqual({
				ok: false,
				error: 'key must look like ABC-123',
			});
			expect(acmeCalls).toEqual([]);
			expect(betaCalls).toEqual([]);
		}
	});

	test('normalizeKey accepts the boundary lengths', () => {
		expect(normalizeKey('ABCDEFGHIJKL-9')).toBe('ABCDEFGHIJKL-9');
		expect(normalizeKey('a1-10')).toBe('A1-10');
	});

	test('a key in both workspaces asks for workspace', async () => {
		const { deps } = setup(
			{ items: [detail({ sequenceId: 9 })] },
			{ items: [detail({ sequenceId: 9 })] },
		);
		expect(await itemCard(deps, { key: 'WEB-9' })).toEqual({
			ok: false,
			error: 'WEB-9 exists in acme and beta: pass workspace',
		});
	});

	test('with workspace: beta it is found there', async () => {
		const { deps, acmeCalls } = setup(
			{ items: [detail({ sequenceId: 9, name: 'In acme' })] },
			{ items: [detail({ sequenceId: 9, name: 'In beta' })] },
		);
		const out = data(await itemCard(deps, { key: 'WEB-9', workspace: 'beta' }));
		expect(out.title).toBe('In beta');
		expect(out.workspace).toBe('beta');
		expect(out.url).toBe('https://plane.example.com/beta-ws/browse/WEB-9/');
		expect(acmeCalls).toEqual([]);
	});

	test('an unknown workspace is an error and no call is made', async () => {
		const { deps, acmeCalls, betaCalls } = setup();
		expect(await itemCard(deps, { key: 'WEB-1', workspace: 'gamma' })).toEqual({
			ok: false,
			error: 'unknown workspace "gamma": one of acme, beta',
		});
		expect([...acmeCalls, ...betaCalls]).toEqual([]);
	});

	test('a missing key says where it was not found', async () => {
		const { deps } = setup();
		expect(await itemCard(deps, { key: 'WEB-9' })).toEqual({
			ok: false,
			error: 'no work item WEB-9 in acme, beta',
		});
	});

	test('a missing key in a healthy and a failed workspace says both', async () => {
		const { deps } = setup(
			{},
			{ errors: { itemByKey: new PlaneApiError(503, 'GET', '/work-items/WEB-9/') } },
		);
		expect(await itemCard(deps, { key: 'WEB-9' })).toEqual({
			ok: false,
			error:
				'no work item WEB-9 in acme; beta failed: PlaneApiError: Plane GET /work-items/WEB-9/ → 503',
		});
	});

	test('a key found in the healthy workspace is returned although the other one failed', async () => {
		const { deps } = setup(
			{ items: [detail({ sequenceId: 9 })] },
			{ errors: { itemByKey: new PlaneApiError(503, 'GET', '/work-items/WEB-9/') } },
		);
		expect(data(await itemCard(deps, { key: 'WEB-9' })).workspace).toBe('acme');
	});

	test('all workspaces failing names each', async () => {
		const err = new PlaneApiError(503, 'GET', '/x/');
		const { deps } = setup({ errors: { itemByKey: err } }, { errors: { itemByKey: err } });
		expect(await itemCard(deps, { key: 'WEB-9' })).toEqual({
			ok: false,
			error: 'acme: PlaneApiError: Plane GET /x/ → 503; beta: PlaneApiError: Plane GET /x/ → 503',
		});
	});

	test('the card text from Plane is plain', async () => {
		const item = detail({
			sequenceId: 1,
			descriptionHtml: '<p>a<script>x()</script>&amp;lt;b&gt;\u0000\u001b[31m</p>',
		});
		const { deps } = setup({ items: [item] });
		expect(data(await itemCard(deps, { key: 'WEB-1' })).description).toBe('ax()&lt;b>[31m');
	});

	test('control characters go, tab and newline stay, their neighbours stay', async () => {
		const item = detail({
			sequenceId: 1,
			name: 'a\u0008b\u0009c\u000bd\u007fe\u0080f\u009fg\u00a1h',
			descriptionHtml: '<p>a\u0008b\u0009c\u000bd\u007fe\u0080f\u009fg\u00a1h</p>',
		});
		const { deps } = setup({ items: [item] });
		const out = data(await itemCard(deps, { key: 'WEB-1' }));
		expect(out.description).toBe('ab\tcdefg\u00a1h');
		expect(out.title).toBe('ab\tcdefg\u00a1h');
	});

	test('the card text is cut by code points', async () => {
		const item = detail({
			sequenceId: 1,
			descriptionHtml: `<p>${'я'.repeat(3998)}😀😀z</p>`,
		});
		const { deps } = setup({ items: [item] });
		expect(data(await itemCard(deps, { key: 'WEB-1' })).description).toBe(`${'я'.repeat(3998)}😀…`);
	});

	test('paragraphs of the description stay on separate lines', async () => {
		const item = detail({ sequenceId: 1, descriptionHtml: '<p>one</p><p>two</p>' });
		const { deps } = setup({ items: [item] });
		expect(data(await itemCard(deps, { key: 'WEB-1' })).description).toBe('one\ntwo');
	});

	test('a description that is null is empty text', async () => {
		const { deps } = setup({ items: [detail({ sequenceId: 1, descriptionHtml: null })] });
		expect(data(await itemCard(deps, { key: 'WEB-1' })).description).toBe('');
	});

	test('the card shows the last five comments in order, unknown authors as unknown', async () => {
		const item = detail({ sequenceId: 1 });
		const comment = (n: number, actorId: string | null): CommentRow => ({
			id: `c${n}`,
			html: `<p>text ${n}</p>`,
			actorId,
			createdAt: `2026-11-0${n}T10:0${n}:00Z`,
		});
		const all = [
			comment(4, MEMBER_BOB),
			comment(1, MEMBER_ANA),
			comment(7, null),
			comment(3, '00000000-0000-4000-8000-0000000000ff'),
			comment(6, MEMBER_ANA),
			comment(2, MEMBER_BOB),
			comment(5, MEMBER_BOB),
		];
		const { deps, acmeCalls } = setup({
			items: [item],
			members: [
				{ id: MEMBER_ANA, displayName: 'Ana' },
				{ id: MEMBER_BOB, displayName: 'Bob' },
			],
			comments: { [item.id]: all },
		});
		const out = data(await itemCard(deps, { key: 'WEB-1' }));
		expect(out.comments).toEqual([
			{ author: 'unknown', at: '2026-11-03 10:03', text: 'text 3' },
			{ author: 'Bob', at: '2026-11-04 10:04', text: 'text 4' },
			{ author: 'Bob', at: '2026-11-05 10:05', text: 'text 5' },
			{ author: 'Ana', at: '2026-11-06 10:06', text: 'text 6' },
			{ author: 'unknown', at: '2026-11-07 10:07', text: 'text 7' },
		]);
		expect(out.commentsTotal).toBe(7);
		// The ids go to the client from Plane's own answer.
		expect(acmeCalls).toContainEqual({ method: 'comments', args: [PROJECT, item.id] });
	});

	test('a comment is cut to 1000 code points', async () => {
		const item = detail({ sequenceId: 1 });
		const { deps } = setup({
			items: [item],
			comments: {
				[item.id]: [
					{
						id: 'c1',
						html: `<p>${'я'.repeat(1001)}</p>`,
						actorId: null,
						createdAt: '2026-11-01T10:00:00Z',
					},
				],
			},
		});
		const comments = data(await itemCard(deps, { key: 'WEB-1' })).comments as { text: string }[];
		expect(comments[0]?.text).toBe(`${'я'.repeat(999)}…`);
	});

	test('assignees are display names', async () => {
		const item = detail({
			sequenceId: 1,
			assignees: [MEMBER_BOB, MEMBER_ANA, '00000000-0000-4000-8000-0000000000ee'],
		});
		const { deps } = setup({
			items: [item],
			members: [
				{ id: MEMBER_ANA, displayName: 'Ana' },
				{ id: MEMBER_BOB, displayName: 'Bob' },
			],
		});
		const out = data(await itemCard(deps, { key: 'WEB-1' }));
		expect(out.assignees).toEqual(['Bob', 'Ana', 'unknown']);
	});

	test('the card has exactly the documented keys', async () => {
		const { deps } = setup({
			items: [
				detail({
					sequenceId: 1,
					stateName: 'In Review',
					stateGroup: 'started',
					priority: 'low',
					targetDate: '2026-12-31',
				}),
			],
		});
		expect(data(await itemCard(deps, { key: 'WEB-1' }))).toEqual({
			key: 'WEB-1',
			workspace: 'acme',
			title: 'Task 1',
			state: 'In Review',
			stateGroup: 'started',
			priority: 'low',
			due: '2026-12-31',
			assignees: [],
			url: 'https://plane.example.com/acme-ws/browse/WEB-1/',
			description: '',
			comments: [],
			commentsTotal: 0,
		});
	});

	test('a failing comments call is an error with the described cause', async () => {
		const { deps } = setup({
			items: [detail({ sequenceId: 1 })],
			errors: { comments: new PlaneApiError(500, 'GET', '/comments/') },
		});
		expect(await itemCard(deps, { key: 'WEB-1' })).toEqual({
			ok: false,
			error: 'PlaneApiError: Plane GET /comments/ → 500',
		});
	});
});
