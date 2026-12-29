import type { PlaneAuth } from '@alxwlw/plane-app';
import { PlaneApiError, planeHttp } from '@alxwlw/plane-app/http';
import { describe, expect, test } from 'bun:test';

import {
	type NewRelease,
	PLANE_HOOKS_SCOPES,
	PlaneClient,
	RELEASE_ITEMS_MAX,
	RELEASE_SCOPES,
} from '../src/plane.ts';
import { FakePlane } from './fake-plane.ts';

/** A fixed header in place of the bot token: these tests pin what the client sends, not how the token is made. */
const staticKeyAuth = (key: string): PlaneAuth => ({
	headers: () => Promise.resolve({ 'X-API-Key': key }),
	invalidate() {},
});

type Reply = { status: number; body?: unknown; raw?: string };
type Call = { url: string; method: string; body: unknown };

const ROOT = 'https://plane.test/api/v1/workspaces/example-ws';

function stub(replies: Reply[]) {
	const calls: Call[] = [];
	const fetch = async (url: string, init: RequestInit): Promise<Response> => {
		calls.push({
			url,
			method: init.method ?? 'GET',
			body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
		});
		const reply = replies.shift();
		if (!reply) throw new Error(`unexpected request ${init.method} ${url}`);
		const text = reply.raw ?? (reply.body === undefined ? '' : JSON.stringify(reply.body));
		return new Response(text, { status: reply.status });
	};
	const client = new PlaneClient(
		planeHttp({
			planeUrl: 'https://plane.test/',
			workspace: 'example-ws',
			auth: staticKeyAuth('key-1'),
			limiter: { acquire: async () => {} },
			fetch,
		}),
	);
	return { calls, client };
}

async function failure(promise: Promise<unknown>): Promise<unknown> {
	return promise.then(
		() => {
			throw new Error('expected a rejection');
		},
		(err: unknown) => err,
	);
}

// Most of the client is held by test/plane-contract.test.ts: the shared scenarios and those of this application. What
// they leave loose, and who holds it:
// - the identifier of a project against its name, which are equal on the tape: the runtime test of the real clients;
// - the sequence of a state: the delivery tests;
// - the default of a state: this file;
// - the id of a link, which no scenario reads: this file;
// - of a new work item, its description, priority, labels and external source, one value each on the tape: the
//   incident tests;
// - the external source a work item is looked up by, one value too: the incident tests;
// - the name of a new label, one value: the incident and runtime tests;
// - the HTML of an edited comment, one value: the preview tests;
// - which of several links of a work item createLink finds: the delivery tests;
// - releases, which no recording has: this file;
// - a 400 for a link that is not on the work item, and an archive list that does not hold the id: this file.
// The tests below hold what names this file, and rows no recording has.
describe('PlaneClient: чего нет в записях', () => {
	test('listStates: default берётся из строки', async () => {
		const row = (id: string, isDefault?: boolean) => ({
			id,
			name: id,
			group: 'backlog',
			sequence: 1,
			default: isDefault,
		});
		const { client } = stub([
			{ status: 200, body: [row('s1', false), row('s2', true), row('s3')] },
		]);
		expect((await client.listStates('p1')).map((s) => s.default)).toEqual([false, true, false]);
	});

	test('listLinks — id и url', async () => {
		const { client } = stub([
			{ status: 200, body: [{ id: 'k1', url: 'https://example.com/a', title: 'a' }] },
		]);
		expect(await client.listLinks('p1', 'w1')).toEqual([
			{ id: 'k1', url: 'https://example.com/a' },
		]);
	});

	test('createLink: другой 400 (URL в списке нет) — PlaneApiError 400', async () => {
		const { client } = stub([
			{ status: 400, body: { url: ['Enter a valid URL.'] } },
			{ status: 200, body: [{ id: 'k1', url: 'https://example.com/other' }] },
		]);
		const link = { url: 'https://github.com/acme/api/pull/12', title: 'GitHub: acme/api#12' };
		const err = await failure(client.createLink('p1', 'w1', link));
		expect(err).toBeInstanceOf(PlaneApiError);
		expect((err as PlaneApiError).status).toBe(400);
	});

	test('isWorkItemArchived: деталь 404 — решает, есть ли id в архивном списке', async () => {
		const { client } = stub([
			{ status: 404, raw: '<html>not found</html>' },
			{ status: 200, body: [{ id: 'w0' }, { id: 'w1' }, { id: 'w2' }] },
			{ status: 404, raw: '<html>not found</html>' },
			{ status: 200, body: [{ id: 'w0' }, { id: 'w2' }] },
		]);
		expect(await client.isWorkItemArchived('p1', 'w1')).toBe(true);
		expect(await client.isWorkItemArchived('p1', 'w1')).toBe(false);
	});

	// DX-330: the live Plane answers 403, not 404, for a work item the project does not have, and the client throws.
	test.failing('DX-330: isWorkItemArchived о задаче, которой в проекте нет, — false', async () => {
		expect(await new FakePlane().isWorkItemArchived('p-ops', 'nobody')).toBe(false);
	});
});

describe('PlaneClient: ошибки', () => {
	test('по external_id: ошибка — без параметров запроса в сообщении', async () => {
		const { client } = stub([{ status: 429, body: { detail: 'throttled' } }]);
		const err = await failure(
			client.findWorkItemByExternalId('p1', 'vercel', 'deploy:prj_x:production:secret-branch'),
		);
		expect((err as Error).message).toBe('Plane GET /projects/p1/work-items/ → 429');
	});
	test('isWorkItemArchived: 429 на детали → PlaneApiError 429, список не читается', async () => {
		const { calls, client } = stub([{ status: 429, body: { error: 'slow down' } }]);
		const err = await failure(client.isWorkItemArchived('p1', 'w1'));
		expect((err as PlaneApiError).status).toBe(429);
		expect(calls).toHaveLength(1);
	});
});

describe('PlaneClient: разбор строк', () => {
	test('по ключу: 404 не с JSON → null', async () => {
		const { client } = stub([{ status: 404, raw: '<html>not found</html>' }]);
		expect(await client.getWorkItemByKey('OPS-99')).toBeNull();
	});

	test('getWorkItemByKey: sequence_id строкой — число', async () => {
		const { client } = stub([
			{ status: 200, body: { id: 'w12', project: 'p-ops', state: 's1', sequence_id: '12' } },
		]);
		expect((await client.getWorkItemByKey('OPS-12'))?.sequenceId).toBe(12);
	});
	test('listStates без sequence — ошибка разбора', async () => {
		const { client } = stub([
			{ status: 200, body: [{ id: 's1', name: 'Todo', group: 'unstarted', default: false }] },
		]);
		expect(await failure(client.listStates('p1'))).toBeInstanceOf(Error);
	});
	test('listStates: sequence строкой-числом (Plane Commercial v3.3.0) — число', async () => {
		const row = '"id": "s1", "name": "Todo", "group": "unstarted", "default": false';
		const { client } = stub([
			{ status: 200, raw: `[{${row}, "sequence": "25000"}, {${row}, "sequence": "15000.5"}]` },
		]);
		expect((await client.listStates('p1')).map((s) => s.sequence)).toEqual([25000, 15000.5]);
	});
	test('listStates: sequence не числом, пустой строкой или бесконечностью — ошибка разбора', async () => {
		const row = '"id": "s1", "name": "Todo", "group": "unstarted", "default": false';
		for (const seq of ['"abc"', '""', '" "', '"Infinity"', '"1e999"', '1e999', 'null', 'true']) {
			const bad = stub([{ status: 200, raw: `[{${row}, "sequence": ${seq}}]` }]);
			expect(await failure(bad.client.listStates('p1'))).toBeInstanceOf(Error);
		}
	});
	test('listComments: пустая или не строковая внешняя пара и нет comment_html — null', async () => {
		const at = '2026-10-06T10:00:00Z';
		const { client } = stub([
			{
				status: 200,
				body: [
					{ id: 'c1', external_id: 'x', external_source: 5, created_at: at },
					{ id: 'c2', external_id: '', external_source: '', created_at: at },
				],
			},
		]);
		const read = (await client.listComments('p1', 'w1')).map((c) => [
			c.external_id,
			c.external_source,
			c.comment_html,
		]);
		expect(read).toEqual([
			['x', null, null],
			[null, null, null],
		]);
	});
});

const release: NewRelease = {
	name: '2026-10-06 · 89abcde',
	status: 'released',
	release_date: '2026-10-06',
	external_source: 'github-deploy',
	external_id: 'example-org/app@89abcdef0123456789abcdef0123456789abcdef',
};

describe('PlaneClient: релизы', () => {
	test('findReleaseByExternalId: путь списка и id найденного', async () => {
		const { calls, client } = stub([
			{
				status: 200,
				body: {
					results: [
						{ id: 'r1', external_source: 'github-deploy', external_id: 'example-org/app@other' },
						{ id: 'r2', external_source: 'github-deploy', external_id: release.external_id },
						{ id: 'r9', external_source: null, external_id: null },
					],
					next_page_results: false,
				},
			},
		]);
		expect(await client.findReleaseByExternalId('github-deploy', release.external_id)).toEqual({
			id: 'r2',
		});
		expect(calls[0]?.url).toBe(`${ROOT}/releases/?per_page=100`);
	});

	test('поиск: совпадает только пара source + id', async () => {
		const { client } = stub([
			{
				status: 200,
				body: [{ id: 'r1', external_source: 'manual', external_id: release.external_id }],
			},
		]);
		expect(await client.findReleaseByExternalId('github-deploy', release.external_id)).toBeNull();
	});

	test('создание: POST /releases/, 201 → created:true; 409 → id существующего', async () => {
		const { calls, client } = stub([
			{ status: 201, body: { id: 'r1' } },
			{ status: 409, body: { error: 'exists', id: 'r1' } },
		]);
		// The source is the caller's: not the one this file uses everywhere else.
		const other = { ...release, external_source: 'manual-deploy' };
		expect(await client.createRelease(other)).toEqual({ id: 'r1', created: true });
		expect(calls[0]).toMatchObject({ url: `${ROOT}/releases/`, method: 'POST', body: other });
		expect(await client.createRelease(other)).toEqual({ id: 'r1', created: false });
	});

	test('changelog: PATCH /releases/{id}/changelog/ с description_html', async () => {
		const { calls, client } = stub([{ status: 200, body: { id: 'c1' } }]);
		await client.updateReleaseChangelog('r1', '<p>x</p>');
		expect(calls[0]).toMatchObject({
			url: `${ROOT}/releases/r1/changelog/`,
			method: 'PATCH',
			body: { description_html: '<p>x</p>' },
		});
	});

	test('привязка задач: POST /releases/{id}/work-items/ с work_item_ids', async () => {
		const { calls, client } = stub([{ status: 200, body: null }]);
		await client.addReleaseWorkItems('r1', ['w1', 'w2']);
		expect(calls[0]).toMatchObject({
			url: `${ROOT}/releases/r1/work-items/`,
			method: 'POST',
			body: { work_item_ids: ['w1', 'w2'] },
		});
	});

	test('привязка: пустой список — ни одного запроса; больше лимита — RangeError до запроса', async () => {
		const { calls, client } = stub([]);
		await client.addReleaseWorkItems('r1', []);
		const many = Array.from({ length: RELEASE_ITEMS_MAX + 1 }, (_, i) => `w${i}`);
		expect(await failure(client.addReleaseWorkItems('r1', many))).toBeInstanceOf(RangeError);
		expect(calls).toEqual([]);
	});

	test('403 на релизы (токен — Guest) → PlaneApiError 403', async () => {
		const { client } = stub([{ status: 403, body: { detail: 'forbidden' } }]);
		const err = await failure(client.createRelease(release));
		expect(err).toBeInstanceOf(PlaneApiError);
		expect((err as PlaneApiError).status).toBe(403);
	});
});

describe('PlaneClient: бот-токен Plane App', () => {
	test('скоупы Plane App — ровно десять', () => {
		expect(PLANE_HOOKS_SCOPES).toEqual([
			'projects:read',
			'projects.work_items:read',
			'projects.work_items:write',
			'projects.work_items.comments:read',
			'projects.work_items.comments:write',
			'projects.work_items.links:read',
			'projects.work_items.links:write',
			'projects.states:read',
			'projects.labels:read',
			'projects.labels:write',
		]);
	});

	test('скоупы релизов — отдельно: без галочек в приложении Plane отказал бы в общем токене', () => {
		expect(RELEASE_SCOPES).toEqual([
			'releases:read',
			'releases:write',
			'releases.work_items:write',
		]);
		expect(PLANE_HOOKS_SCOPES.filter((scope) => scope.startsWith('releases'))).toEqual([]);
	});
});
