// Adapted from apps/plane-discord/test/plane-client.test.ts.
import { PlaneApiError, planeHttp } from '@alxwlw/plane-app/http';
import { describe, expect, test } from 'bun:test';

import type { PlaneAuth } from '../src/plane/auth.ts';
import { PlaneClient } from '../src/plane/client.ts';
import { apiFixture } from './fixtures.ts';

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
};
const link = { url: 'https://miro.com/app/board/uXjVexample1=/', title: 'Miro: Доска' };

describe('PlaneClient: создание и запись', () => {
	test('createWorkItem: 201 → created true; 409 → created false и id существующей', async () => {
		const item = {
			name: 'n',
			description_html: '<p>d</p>',
			external_id: 'b1:i1',
			external_source: 'miro',
		};
		const { calls, client } = stub([
			{ status: 201, body: { id: 'w1' } },
			{ status: 409, body: { id: 'w-old', error: 'exists' } },
		]);
		expect(await client.createWorkItem('p1', item)).toEqual({ id: 'w1', created: true });
		expect(await client.createWorkItem('p1', item)).toEqual({ id: 'w-old', created: false });
		expect(calls[0]?.method).toBe('POST');
		expect(calls[0]?.url).toBe(`${ROOT}/projects/p1/work-items/`);
		expect(calls[0]?.body).toEqual(item);
	});

	test('createComment: URL и тело; 409 → created false', async () => {
		const comment = { comment_html: '<p>c</p>', external_id: 'm1', external_source: 'miro' };
		const { calls, client } = stub([{ status: 409, body: { id: 'c0' } }]);
		expect(await client.createComment('p1', 'w1', comment)).toEqual({ id: 'c0', created: false });
		expect(calls[0]?.url).toBe(`${ROOT}/projects/p1/work-items/w1/comments/`);
		expect(calls[0]?.body).toEqual(comment);
	});

	test('updateDescription: PATCH work-items/<id>/ c description_html', async () => {
		const { calls, client } = stub([{ status: 200, body: workItemRow }]);
		await client.updateDescription('p1', 'w1', '<p>x</p>');
		expect(calls).toHaveLength(1);
		expect(calls[0]?.method).toBe('PATCH');
		expect(calls[0]?.url).toBe(`${ROOT}/projects/p1/work-items/w1/`);
		expect(calls[0]?.body).toEqual({ description_html: '<p>x</p>' });
	});

	test('updateDescription: 404 → PlaneApiError, а не тихий успех', async () => {
		const { client } = stub([{ status: 404 }]);
		const err = await failure(client.updateDescription('p1', 'gone', '<p>x</p>'));
		expect((err as PlaneApiError).status).toBe(404);
	});

	test('createLink: 201 → created, тело {url, title}', async () => {
		const { calls, client } = stub([{ status: 201, body: { id: 'l1' } }]);
		expect(await client.createLink('p1', 'w1', link)).toBe('created');
		expect(calls).toHaveLength(1);
		expect(calls[0]?.method).toBe('POST');
		expect(calls[0]?.url).toBe(`${ROOT}/projects/p1/work-items/w1/links/`);
		expect(calls[0]?.body).toEqual(link);
	});

	test('createLink: 400 и такой URL уже есть в списке → exists', async () => {
		const { calls, client } = stub([
			{ status: 400, body: { error: 'url exists' } },
			{
				status: 200,
				body: [
					{ id: 'l0', url: 'https://other.example.com/' },
					{ id: 'l1', url: link.url },
				],
			},
		]);
		expect(await client.createLink('p1', 'w1', link)).toBe('exists');
		expect(calls[1]?.method).toBe('GET');
		expect(calls[1]?.url).toBe(`${ROOT}/projects/p1/work-items/w1/links/?per_page=100`);
		expect(calls).toHaveLength(2);
	});

	test('createLink: 400, а URL в списке нет → PlaneApiError 400', async () => {
		const { client } = stub([
			{ status: 400, body: { error: 'bad' } },
			{ status: 200, body: [{ id: 'l0', url: `${link.url}x` }] },
		]);
		const err = await failure(client.createLink('p1', 'w1', link));
		expect(err).toBeInstanceOf(PlaneApiError);
		expect(err).toMatchObject({ status: 400, method: 'POST' });
	});

	test('createLink: другой статус (500) → ошибка, список не запрашивается', async () => {
		const { calls, client } = stub([{ status: 500 }]);
		expect(((await failure(client.createLink('p1', 'w1', link))) as PlaneApiError).status).toBe(
			500,
		);
		expect(calls).toHaveLength(1);
	});
});

describe('PlaneClient: чтение', () => {
	test('getWorkItem: 404 → null; найденная задача разобрана без priority', async () => {
		const { calls, client } = stub([
			{ status: 404, raw: '<html>gone</html>' },
			{ status: 200, body: workItemRow },
		]);
		expect(await client.getWorkItem('p1', 'gone')).toBeNull();
		expect(await client.getWorkItem('p1', 'w1')).toEqual({
			id: 'w1',
			projectId: 'p1',
			sequenceId: 40,
			name: 'Task',
			stateId: 's1',
			assignees: ['u1', 'u2'],
			descriptionHtml: '<p>d</p>',
		});
		expect(calls[1]?.url).toBe(`${ROOT}/projects/p1/work-items/w1/`);
	});

	test('getWorkItemByKey: 404 → null; найденная задача разобрана', async () => {
		const { calls, client } = stub([
			{ status: 404, raw: '<html>not found</html>' },
			{ status: 200, body: workItemRow },
		]);
		expect(await client.getWorkItemByKey('NOPE-1')).toBeNull();
		expect((await client.getWorkItemByKey('LAB-40'))?.sequenceId).toBe(40);
		expect(calls[0]?.url).toBe(`${ROOT}/work-items/NOPE-1/`);
	});

	test('searchWorkItems: ответ пробы → ключ из идентификатора проекта и номера', async () => {
		const { calls, client } = stub([{ status: 200, body: apiFixture('plane-search') }]);
		const hits = await client.searchWorkItems('x y');
		expect(calls[0]?.url).toBe(`${ROOT}/work-items/search/?search=x+y`);
		expect(hits[0]).toEqual({
			id: expect.any(String),
			projectId: expect.any(String),
			key: expect.stringMatching(/^[A-Z][A-Z0-9]*-\d+$/),
			name: expect.any(String),
		});
		// Distinct projects with the same number stay distinct hits.
		expect(hits.map((h) => h.key)).toEqual([
			'ACME-103',
			'ACME-102',
			'ACME-57',
			'BETA-57',
			'GAMMA-12',
			'DELTA-46',
		]);
		expect(hits[3]?.projectId).not.toBe(hits[2]?.projectId);
		expect(hits[3]?.name).toBe('Name4');
	});

	test('searchWorkItems: нет issues или строка без поля — ошибка формы, пустой список — []', async () => {
		const { client } = stub([
			{ status: 200, body: { issues: [] } },
			{ status: 200, body: { nope: 1 } },
			{ status: 200, body: { issues: [{ id: 'a', name: 'n', sequence_id: 1, project_id: 'p' }] } },
		]);
		expect(await client.searchWorkItems('q')).toEqual([]);
		expect(String(await failure(client.searchWorkItems('q')))).toContain('unexpected search shape');
		expect(String(await failure(client.searchWorkItems('q')))).toContain('project__identifier');
	});

	test('searchWorkItems: не-объекты в issues отбрасываются; строка без sequence_id — ошибка, а не NaN', async () => {
		const row = {
			id: 'a',
			name: 'n',
			sequence_id: 1,
			project__identifier: 'ACME',
			project_id: 'p',
		};
		const { client } = stub([
			{ status: 200, body: { issues: [null, 'x', [], row] } },
			{ status: 200, body: { issues: [{ ...row, sequence_id: undefined }] } },
			{
				status: 200,
				body: { issues: [{ ...row, project__identifier: 'LAB', sequence_id: '40' }] },
			},
		]);
		expect(await client.searchWorkItems('q')).toEqual([
			{ id: 'a', projectId: 'p', key: 'ACME-1', name: 'n' },
		]);
		expect(String(await failure(client.searchWorkItems('q')))).toContain('sequence_id');
		expect((await client.searchWorkItems('q'))[0]?.key).toBe('LAB-40');
	});

	test('findCommentByExternalId: из списка берётся строка со своим source и одним из id', async () => {
		const { calls, client } = stub([
			{
				status: 200,
				body: {
					results: [
						{ id: 'c1', external_source: 'miro', external_id: 'other' },
						{ id: 'c2', external_source: 'github', external_id: 'm1' },
						{ id: 'c3', external_source: 'miro', external_id: 'm1' },
					],
					next_page_results: false,
				},
			},
		]);
		expect(await client.findCommentByExternalId('p1', 'w1', 'miro', ['w1:m1', 'm1'])).toEqual({
			id: 'c3',
		});
		expect(calls.map((c) => c.url)).toEqual([
			`${ROOT}/projects/p1/work-items/w1/comments/?per_page=100`,
		]);
	});

	test('findCommentByExternalId: нет такого → null', async () => {
		const { client } = stub([
			{ status: 200, body: [{ id: 'c1', external_id: 'a', external_source: 'miro' }] },
		]);
		expect(await client.findCommentByExternalId('p1', 'w1', 'miro', ['zzz'])).toBeNull();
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

	test('listProjects, listStates, listMembers: поля переименованы (display_name → displayName), archived по archived_at', async () => {
		const { calls, client } = stub([
			{
				status: 200,
				body: [
					{ id: 'p1', identifier: 'LAB', name: 'Ops', archived_at: null, extra: 1 },
					{ id: 'p2', identifier: 'OLD', name: 'Old', archived_at: '2026-10-01T00:00:00Z' },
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
					{ id: 'u5', display_name: 'ed', avatar_url: '', avatar: '/media/e.png' },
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
			{ id: 'u5', displayName: 'ed', avatarUrl: '/media/e.png' },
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
		expect((await client.getWorkItem('p1', 'w1'))?.sequenceId).toBe(40);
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
		expect((await client.getWorkItem('p1', 'w1'))?.assignees).toEqual(['u1', 'u2']);
		expect((await client.getWorkItemByKey('LAB-40'))?.assignees).toEqual(['u1', 'u2']);
		expect((await client.getWorkItem('p1', 'w1'))?.assignees).toEqual(['u3', 'u4']);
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
		expect((await client.getWorkItem('p1', 'w1'))?.assignees).toEqual(['u1']);
		expect(String(await failure(client.getWorkItem('p1', 'w1')))).toContain('Plane response: no');
		expect(String(await failure(client.getWorkItem('p1', 'w1')))).toContain('Plane response: no');
	});
});
