import { describe, expect, test } from 'bun:test';
import { PlaneApiError, planeHttp } from '@alxwlw/plane-app/http';
import type { PlaneAuth } from '../src/plane/auth.ts';
import { PlaneClient } from '../src/plane/client.ts';

type Reply = { status: number; body?: unknown; raw?: string };
type Call = { url: string; method: string; headers: Record<string, string>; body: unknown };

const ROOT = 'https://plane.test/api/v1/workspaces/example-ws';

const auth: PlaneAuth = {
	headers: async () => ({ Authorization: 'Bearer tok' }),
	invalidate: () => {},
};

/** The client wired to the shared transport, with Plane replaced at fetch level. */
function stub(replies: Reply[]) {
	const calls: Call[] = [];
	const fetch = async (url: string, init: RequestInit): Promise<Response> => {
		calls.push({
			url,
			method: init.method ?? 'GET',
			headers: init.headers as Record<string, string>,
			body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
		});
		const reply = replies.shift();
		if (!reply) throw new Error(`unexpected request ${init.method} ${url}`);
		const text = reply.raw ?? (reply.body === undefined ? '' : JSON.stringify(reply.body));
		return new Response(text, { status: reply.status });
	};
	const http = planeHttp({
		planeUrl: 'https://plane.test/',
		workspace: 'example-ws',
		auth,
		fetch,
		limiter: { acquire: async () => {} },
	});
	return { calls, client: new PlaneClient(http, 'inst-1') };
}

async function failure(promise: Promise<unknown>): Promise<unknown> {
	return promise.then(
		() => {
			throw new Error('expected a rejection');
		},
		(err: unknown) => err,
	);
}

const workItemRow = {
	id: 'w1',
	project: 'p1',
	sequence_id: 40,
	name: 'Task',
	state: 's1',
	assignees: ['u1', 'u2'],
	priority: 'high',
	description_html: '<p>d</p>',
	labels: [] as unknown[],
};

describe('PlaneClient: создание', () => {
	test('createWorkItem: 201 → created true; 409 → created false и id существующей', async () => {
		const item = {
			name: 'n',
			description_html: '<p>d</p>',
			external_id: 'm1',
			external_source: 'discord',
		};
		const { calls, client } = stub([
			{ status: 201, body: { id: 'w1' } },
			{ status: 409, body: { id: 'w0', error: 'exists' } },
		]);
		expect(await client.createWorkItem('p1', item)).toEqual({ id: 'w1', created: true });
		expect(await client.createWorkItem('p1', item)).toEqual({ id: 'w0', created: false });
		expect(calls[0]?.method).toBe('POST');
		expect(calls[0]?.url).toBe(`${ROOT}/projects/p1/work-items/`);
		expect(calls[0]?.body).toEqual(item);
	});

	test('createComment: URL и тело; 409 → created false', async () => {
		const comment = { comment_html: '<p>c</p>', external_id: 'm1', external_source: 'discord' };
		const { calls, client } = stub([{ status: 409, body: { id: 'c0' } }]);
		expect(await client.createComment('p1', 'w1', comment)).toEqual({ id: 'c0', created: false });
		expect(calls[0]?.url).toBe(`${ROOT}/projects/p1/work-items/w1/comments/`);
		expect(calls[0]?.body).toEqual(comment);
	});

	test('createRunActivity: POST runs/{id}/activities/ с type response и body', async () => {
		const { calls, client } = stub([{ status: 201, body: { id: 'a1' } }]);
		await client.createRunActivity('run 1', 'Готово');
		expect(calls[0]?.method).toBe('POST');
		expect(calls[0]?.url).toBe(`${ROOT}/runs/run%201/activities/`);
		expect(calls[0]?.body).toEqual({
			type: 'response',
			content: { type: 'response', body: 'Готово' },
		});
	});
});

describe('PlaneClient: чтение', () => {
	test('getWorkItemByKey: 404 → null; найденная задача разобрана', async () => {
		const { calls, client } = stub([
			{ status: 404, raw: '<html>not found</html>' },
			{ status: 200, body: workItemRow },
		]);
		expect(await client.getWorkItemByKey('NOPE-1')).toBeNull();
		expect(await client.getWorkItemByKey('LAB-40')).toEqual({
			id: 'w1',
			projectId: 'p1',
			sequenceId: 40,
			name: 'Task',
			stateId: 's1',
			assignees: ['u1', 'u2'],
			labels: [],
			priority: 'high',
			descriptionHtml: '<p>d</p>',
		});
		expect(calls[0]?.url).toBe(`${ROOT}/work-items/NOPE-1/`);
	});

	test('getComment: поля из реального ответа GET комментария', async () => {
		const { calls, client } = stub([
			{
				status: 200,
				body: {
					id: 'c1',
					comment_html: '<p>hi</p>',
					actor: 'u9',
					external_source: 'discord',
					external_id: 'x7',
				},
			},
		]);
		expect(await client.getComment('p1', 'w1', 'c1')).toEqual({
			id: 'c1',
			html: '<p>hi</p>',
			actorId: 'u9',
			externalSource: 'discord',
			externalId: 'x7',
		});
		expect(calls[0]?.url).toBe(`${ROOT}/projects/p1/work-items/w1/comments/c1/`);
	});

	test('findWorkItemByExternalId: фильтр в query; 404 → null', async () => {
		const { calls, client } = stub([{ status: 200, body: { id: 'w5' } }, { status: 404 }]);
		expect(await client.findWorkItemByExternalId('p1', 'discord', 'm 1')).toEqual({ id: 'w5' });
		expect(await client.findWorkItemByExternalId('p1', 'discord', 'm2')).toBeNull();
		expect(calls[0]?.url).toBe(
			`${ROOT}/projects/p1/work-items/?external_id=m+1&external_source=discord`,
		);
	});

	test('findCommentByExternalId: из списка берётся строка со своим source и одним из id', async () => {
		const { calls, client } = stub([
			{
				status: 200,
				body: {
					results: [
						{ id: 'c1', external_source: 'discord', external_id: 'other' },
						{ id: 'c2', external_source: 'github', external_id: 'm1' },
						{ id: 'c3', external_source: 'discord', external_id: 'm1' },
					],
					next_page_results: false,
				},
			},
		]);
		expect(await client.findCommentByExternalId('p1', 'w1', 'discord', ['w1:m1', 'm1'])).toEqual({
			id: 'c3',
		});
		expect(calls.map((c) => c.url)).toEqual([
			`${ROOT}/projects/p1/work-items/w1/comments/?per_page=100`,
		]);
	});

	test('findCommentByExternalId: нет такого → null', async () => {
		const { client } = stub([
			{ status: 200, body: [{ id: 'c1', external_id: 'a', external_source: 'discord' }] },
		]);
		expect(await client.findCommentByExternalId('p1', 'w1', 'discord', ['zzz'])).toBeNull();
	});

	test('botUserId спрашивает установку тенанта', async () => {
		const { calls, client } = stub([
			{ status: 200, body: [{ id: 'inst-1', app_bot: 'bot-1', status: 'x' }] },
		]);
		expect(await client.botUserId()).toBe('bot-1');
		expect(await client.botUserId()).toBe('bot-1');
		expect(calls).toHaveLength(1);
		expect(calls[0]?.url).toBe('https://plane.test/auth/o/app-installation/?id=inst-1');
		expect(calls[0]?.headers.Authorization).toBe('Bearer tok');
	});

	test('getWorkItemModules: из двух модулей возвращает тот, в module-issues которого задача', async () => {
		const { calls, client } = stub([
			{ status: 200, body: { results: [{ id: 'other' }], next_page_results: false } },
			{ status: 200, body: { results: [{ id: 'y' }, { id: 'w1' }], next_page_results: false } },
		]);
		expect(await client.getWorkItemModules('p1', 'w1', ['m-a', 'm-b'])).toEqual(['m-b']);
		expect(calls.map((c) => c.url)).toEqual([
			`${ROOT}/projects/p1/modules/m-a/module-issues/?per_page=100`,
			`${ROOT}/projects/p1/modules/m-b/module-issues/?per_page=100`,
		]);
	});

	test('getWorkItemModules: строка module-issues — work item, задачу узнаёт только по id', async () => {
		const { client } = stub([{ status: 200, body: [{ id: 'w1' }] }]);
		expect(await client.getWorkItemModules('p1', 'w1', ['m-a'])).toEqual(['m-a']);
		const other = stub([{ status: 200, body: [{ id: 'x', issue: 'w1', issue_id: 'w1' }] }]);
		expect(await other.client.getWorkItemModules('p1', 'w1', ['m-a'])).toEqual([]);
	});

	test('getWorkItem: путь задачи проекта; 404 — ошибка, а не null', async () => {
		const { calls, client } = stub([{ status: 200, body: workItemRow }, { status: 404 }]);
		expect((await client.getWorkItem('p1', 'w1')).id).toBe('w1');
		expect(calls[0]?.url).toBe(`${ROOT}/projects/p1/work-items/w1/`);
		const err = await failure(client.getWorkItem('p1', 'w1'));
		expect(err).toBeInstanceOf(PlaneApiError);
		expect((err as PlaneApiError).status).toBe(404);
	});

	test('listProjects, listStates, listMembers: поля переименованы (display_name → displayName)', async () => {
		const { calls, client } = stub([
			{
				status: 200,
				body: [
					{ id: 'p1', identifier: 'LAB', name: 'Ops', extra: 1, archived_at: null },
					{ id: 'p2', identifier: 'OLD', name: 'Old', archived_at: '2026-01-01T00:00:00Z' },
					{ id: 'p3', identifier: 'NEW', name: 'New' },
				],
			},
			{ status: 200, body: { results: [{ id: 's1', name: 'Done', group: 'completed' }] } },
			{
				status: 200,
				body: [
					{ id: 'u1', display_name: 'ann', is_bot: false },
					{
						id: 'u2',
						display_name: 'bo',
						avatar_url: 'https://cdn.example.com/a.png',
						avatar: 'x',
					},
					{ id: 'u3', display_name: 'cy', avatar: '/media/c.png' },
					{ id: 'u4', display_name: 'di', avatar_url: null },
				],
			},
		]);
		expect(await client.listProjects()).toEqual([
			{ id: 'p1', identifier: 'LAB', name: 'Ops', archived: false },
			{ id: 'p2', identifier: 'OLD', name: 'Old', archived: true },
			{ id: 'p3', identifier: 'NEW', name: 'New', archived: false },
		]);
		expect(await client.listStates('p1')).toEqual([{ id: 's1', name: 'Done', group: 'completed' }]);
		expect(await client.listMembers()).toEqual([
			{ id: 'u1', displayName: 'ann', avatarUrl: null },
			{ id: 'u2', displayName: 'bo', avatarUrl: 'https://cdn.example.com/a.png' },
			{ id: 'u3', displayName: 'cy', avatarUrl: '/media/c.png' },
			{ id: 'u4', displayName: 'di', avatarUrl: null },
		]);
		expect(calls[1]?.url).toBe(`${ROOT}/projects/p1/states/?per_page=100`);
		expect(calls[2]?.url).toBe(`${ROOT}/members/?per_page=100`);
	});
});

describe('PlaneClient: разбор строк', () => {
	test('задача без sequence_id — ошибка, а не 0; строка с числом читается', async () => {
		const { sequence_id: _drop, ...broken } = workItemRow;
		const { client } = stub([
			{ status: 200, body: broken },
			{ status: 200, body: { ...workItemRow, sequence_id: '40' } },
		]);
		expect(String(await failure(client.getWorkItem('p1', 'w1')))).toContain('sequence_id');
		expect((await client.getWorkItem('p1', 'w1')).sequenceId).toBe(40);
	});

	test('getWorkItem и getWorkItemByKey отдают id исполнителей из объектов и из строк', async () => {
		// One work item carries member objects, a list carries ids (live answer: plane-graph's plane-work-item.json).
		const objects = [
			{ id: 'u1', first_name: 'One', last_name: '', avatar_url: null, display_name: 'one' },
			{ id: 'u2' },
		];
		const { client } = stub([
			{ status: 200, body: { ...workItemRow, assignees: objects } },
			{ status: 200, body: { ...workItemRow, assignees: objects } },
			{ status: 200, body: { ...workItemRow, assignees: ['u3', 'u4'] } },
		]);
		expect((await client.getWorkItem('p1', 'w1')).assignees).toEqual(['u1', 'u2']);
		expect((await client.getWorkItemByKey('LAB-40'))?.assignees).toEqual(['u1', 'u2']);
		expect((await client.getWorkItem('p1', 'w1')).assignees).toEqual(['u3', 'u4']);
	});

	test('поля: нет строки или пустая строка — ошибка; исполнитель без id отбрасывается', async () => {
		const { client } = stub([
			{ status: 200, body: [{ id: 'p1', identifier: '', name: 'n' }] },
			{ status: 200, body: [{ identifier: 'A', name: 'n' }] },
			{
				status: 200,
				body: { ...workItemRow, assignees: ['u1', null, 5, '', { id: '' }, { display_name: 'x' }] },
			},
			{ status: 200, body: [] },
			{ status: 200 },
		]);
		expect(String(await failure(client.listProjects()))).toContain('"identifier"');
		expect(String(await failure(client.listProjects()))).toContain('"id"');
		expect((await client.getWorkItem('p1', 'w1')).assignees).toEqual(['u1']);
		expect(String(await failure(client.getWorkItem('p1', 'w1')))).toContain('Plane response: no');
		expect(String(await failure(client.getWorkItem('p1', 'w1')))).toContain('Plane response: no');
	});

	test('getWorkItem и getWorkItemByKey отдают id меток из объектов и из строк', async () => {
		const objects = [{ id: 'l1', name: 'one', color: '#000000' }, { id: 'l2' }];
		const { client } = stub([
			{ status: 200, body: { ...workItemRow, labels: objects } },
			{ status: 200, body: { ...workItemRow, labels: objects } },
			{ status: 200, body: { ...workItemRow, labels: ['l3', 'l4'] } },
		]);
		expect((await client.getWorkItem('p1', 'w1')).labels).toEqual(['l1', 'l2']);
		expect((await client.getWorkItemByKey('LAB-40'))?.labels).toEqual(['l1', 'l2']);
		expect((await client.getWorkItem('p1', 'w1')).labels).toEqual(['l3', 'l4']);
	});

	test('без поля labels или с элементом без id — null', async () => {
		const unreadable = [
			undefined,
			null,
			'l1',
			[{ name: 'no id' }],
			['l1', 5],
			[{ id: '' }],
			['l1', null],
		];
		const { client } = stub(
			unreadable.map((labels) => ({ status: 200, body: { ...workItemRow, labels } })),
		);
		for (const _ of unreadable) expect((await client.getWorkItem('p1', 'w1')).labels).toBeNull();
	});

	test('getComment: пустой или не строковый external_id → null', async () => {
		const base = { id: 'c1', comment_html: '<p>x</p>', actor: 'u1' };
		const { client } = stub([
			{ status: 200, body: { ...base, external_id: '', external_source: 7 } },
		]);
		const got = await client.getComment('p1', 'w1', 'c1');
		expect([got.externalId, got.externalSource]).toEqual([null, null]);
	});
});
