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

// The shared scenarios and plane-scenarios.ts play what Plane answers over the client, on the fake and on the
// recordings. Here is the rest: two calls no scenario makes and rows the recordings do not hold.
describe('PlaneClient: чего нет в записях', () => {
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

	test('listMembers: без avatar_url берётся avatar', async () => {
		const { client } = stub([
			{
				status: 200,
				body: [{ id: 'u1', display_name: 'ann', avatar_url: null, avatar: '/media/c.png' }],
			},
		]);
		expect(await client.listMembers()).toEqual([
			{ id: 'u1', displayName: 'ann', avatarUrl: '/media/c.png' },
		]);
	});

	test('нужные комментарий и задача модуля — не первые в своих списках', async () => {
		const { client } = stub([
			{
				status: 200,
				body: [
					{ id: 'c1', external_source: 'discord', external_id: 'other' },
					{ id: 'c2', external_source: 'discord', external_id: 'm1' },
				],
			},
			{ status: 200, body: [{ id: 'other' }, { id: 'w1' }] },
		]);
		expect(await client.findCommentByExternalId('p1', 'w1', 'discord', ['m1'])).toEqual({
			id: 'c2',
		});
		expect(await client.getWorkItemModules('p1', 'w1', ['m-a'])).toEqual(['m-a']);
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

	test('метки строками тоже читаются', async () => {
		const { client } = stub([{ status: 200, body: { ...workItemRow, labels: ['l3', 'l4'] } }]);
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
