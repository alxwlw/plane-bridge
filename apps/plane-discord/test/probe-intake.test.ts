// The `intake` subcommand of the bot probe, over a Plane at `fetch` level.
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';

import { DEFAULT_SCOPES, main } from '../scripts/probe-plane-app.ts';

let logs: string[];
let errors: string[];
let logSpy: ReturnType<typeof spyOn>;
let errSpy: ReturnType<typeof spyOn>;
beforeEach(() => {
	logs = [];
	errors = [];
	logSpy = spyOn(console, 'log').mockImplementation(
		(...a: unknown[]) => void logs.push(a.join(' ')),
	);
	errSpy = spyOn(console, 'error').mockImplementation(
		(...a: unknown[]) => void errors.push(a.join(' ')),
	);
});
afterEach(() => {
	logSpy.mockRestore();
	errSpy.mockRestore();
});

const INTAKE_GRANT = [...DEFAULT_SCOPES, 'projects.intakes:read', 'projects.intakes:write'];

type IntakeReply = { status: number; body?: unknown };
type IntakeCall = { method: string; path: string; body: string };

/**
 * The routes of the intake probe, at `fetch` level. A request lives from its POST to its DELETE. `over` replaces the
 * reply to `METHOD path`; null there makes the call throw.
 */
function intakePlane(over: Record<string, IntakeReply | null> = {}) {
	const calls: IntakeCall[] = [];
	let status: number | null = null;
	let sent = '';
	const record = () => ({
		id: 'rec-1',
		issue: 'item-9',
		status,
		source: 'IN_APP',
		external_id: null,
		issue_detail: { id: 'item-9', sequence_id: 12, external_id: null },
	});
	const route = (key: string, body: string): IntakeReply => {
		if (key === 'POST /auth/o/token/') {
			sent = new URLSearchParams(body).get('scope') ?? '';
			return { status: 200, body: { access_token: 'aaaaaaaaaaaa', expires_in: 60, scope: sent } };
		}
		if (key === 'POST /projects/p1/intake-issues/') {
			status = -2;
			return { status: 201, body: record() };
		}
		if (key === 'GET /projects/p1/') return { status: 200, body: { identifier: 'DX' } };
		if (key === 'GET /projects/p1/intake-issues/item-9/')
			return status === null ? { status: 404 } : { status: 200, body: record() };
		if (key === 'PATCH /projects/p1/intake-issues/item-9/')
			return { status: 400, body: { error: 'Use the intake status endpoint' } };
		if (key === 'GET /work-items/DX-12/') return { status: status === null ? 404 : 200, body: {} };
		if (key === 'PATCH /projects/p1/intake-issues/item-9/status/') {
			status = -1;
			return { status: 200, body: record() };
		}
		if (key === 'DELETE /projects/p1/intake-issues/item-9/') {
			status = null;
			return { status: 204 };
		}
		if (key === 'POST /projects/p1/work-items/item-9/comments/')
			return { status: 201, body: { id: 'c1' } };
		return { status: 404 };
	};
	const fetchFn = async (url: string, init?: RequestInit): Promise<Response> => {
		const method = init?.method ?? 'GET';
		const path = new URL(url).pathname.replace(/^\/api\/v1\/workspaces\/example-ws/, '');
		const body = String(init?.body ?? '');
		calls.push({ method, path, body });
		const key = `${method} ${path}`;
		const custom = over[key];
		if (custom === null) throw new TypeError('boom');
		const reply = custom ?? route(key, body);
		return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), {
			status: reply.status,
		});
	};
	return { calls, fetchFn };
}

const intakeEnv = {
	PROBE_PLANE_URL: 'https://plane.example.com',
	PROBE_WORKSPACE: 'example-ws',
	PROBE_PROJECT_ID: 'p1',
	PROBE_CLIENT_ID: 'cid',
	PROBE_CLIENT_SECRET: 'csecret',
	PROBE_INSTALLATION_ID: 'inst-1',
};
const intake = (plane: ReturnType<typeof intakePlane>, env: Record<string, string> = intakeEnv) =>
	main(['intake'], env, plane.fetchFn);
const sequence = (plane: ReturnType<typeof intakePlane>) =>
	plane.calls.map((c) => `${c.method} ${c.path}`);
const deletes = (plane: ReturnType<typeof intakePlane>) =>
	plane.calls.filter((c) => c.method === 'DELETE').map((c) => c.path);

test('intake: every row ✓, 15 scopes asked, the request is made, decided and removed', async () => {
	const plane = intakePlane();
	expect(await intake(plane)).toBe(0);
	const out = logs.join('\n');
	for (const line of [
		'✓ token — variant «with scope» worked, prefix aaaaaa…, expires_in=60, scopes granted 15 of 15',
		'✓ create — 201, status=-2, source=IN_APP, external_id: dropped',
		'✓ read — record 200 status=-2, item by id 404, by key DX-12 200',
		'✓ comment — POST → 201',
		'✓ decline — PATCH → 200, status=-1',
		'✓ after decline — record 200 status=-1, item by id 404, by key DX-12 200',
		'✓ cleanup — DELETE → 204, then record 404, by key DX-12 404',
		'contract confirmed',
	])
		expect(out).toContain(line);
	expect(out).not.toContain('aaaaaaaaaaaa');
	expect(out).not.toContain('csecret');

	const token = new URLSearchParams(plane.calls[0]?.body);
	expect(token.get('scope')).toBe(INTAKE_GRANT.join(' '));
	const record = '/projects/p1/intake-issues/item-9/';
	expect(sequence(plane)).toEqual([
		'POST /auth/o/token/',
		'POST /projects/p1/intake-issues/',
		`GET ${record}`,
		'GET /projects/p1/work-items/item-9/',
		'GET /projects/p1/',
		'GET /work-items/DX-12/',
		'POST /projects/p1/work-items/item-9/comments/',
		`PATCH ${record}status/`,
		`GET ${record}`,
		'GET /projects/p1/work-items/item-9/',
		'GET /work-items/DX-12/',
		'GET /work-items/DX-12/',
		`DELETE ${record}`,
		`GET ${record}`,
		'GET /work-items/DX-12/',
	]);
	const created = JSON.parse(plane.calls[1]?.body ?? '{}');
	expect(created.issue).toEqual({
		name: expect.stringMatching(/^plane-discord probe [0-9a-f-]{36}$/),
		description_html: '<p>plane-discord probe</p>',
		external_id: created.issue.name.split(' ').at(-1),
		external_source: 'plane-discord-probe',
	});
	expect(out).toContain(`create: name «${created.issue.name}»`);
	expect(JSON.parse(plane.calls[6]?.body ?? '{}')).toEqual({
		comment_html: '<p>plane-discord probe</p>',
		external_id: created.issue.external_id,
		external_source: 'plane-discord-probe',
	});
	expect(JSON.parse(plane.calls[7]?.body ?? '{}')).toEqual({ status: -1 });
});

test('intake: PROBE_SCOPES replaces the default, a scope the token lacks is ✗ and the rows still run', async () => {
	const plane = intakePlane({
		'POST /auth/o/token/': {
			status: 200,
			body: { access_token: 'aaaaaaaaaaaa', scope: 'projects:read' },
		},
	});
	expect(await intake(plane, { ...intakeEnv, PROBE_SCOPES: 'projects:read x:write' })).toBe(1);
	expect(new URLSearchParams(plane.calls[0]?.body).get('scope')).toBe('projects:read x:write');
	expect(logs.join('\n')).toContain('✗ token — ');
	expect(logs.join('\n')).toContain('scopes granted 1 of 2, not granted: x:write');
	expect(logs.join('\n')).toContain('✓ create');
});

test('intake: a token answer without scopes is not held against it', async () => {
	const plane = intakePlane({
		'POST /auth/o/token/': { status: 200, body: { access_token: 'aaaaaaaaaaaa' } },
	});
	expect(await intake(plane)).toBe(0);
	expect(logs.join('\n')).toContain('the answer names no scopes');
});

test('intake: a refused token stops everything, and only the request with scopes is made', async () => {
	const plane = intakePlane({
		'POST /auth/o/token/': { status: 400, body: { error: 'invalid_scope' } },
	});
	expect(await intake(plane)).toBe(1);
	expect(sequence(plane)).toEqual(['POST /auth/o/token/']);
	expect(logs.join('\n')).toContain('token with scope: 400 error=invalid_scope');
});

test('intake: where the answer holds the sent external_id, and whether it has the field', async () => {
	const cases: Array<[(sent: string) => Record<string, unknown>, string]> = [
		[(sent) => ({ issue_detail: { external_id: sent } }), 'external_id: kept'],
		// On the record itself, not on its work item.
		[(sent) => ({ external_id: sent, issue_detail: { external_id: null } }), 'external_id: kept'],
		[() => ({ issue_detail: { id: 'item-9' } }), 'external_id: no field'],
		[() => ({ issue_detail: null }), 'external_id: no field'],
		[() => ({}), 'external_id: no field'],
	];
	for (const [answer, said] of cases) {
		const plane = intakePlane();
		const echo = async (url: string, init?: RequestInit): Promise<Response> => {
			if (init?.method !== 'POST' || !url.endsWith('/intake-issues/'))
				return plane.fetchFn(url, init);
			const { issue } = JSON.parse(String(init.body));
			const body = { issue: 'item-9', status: -2, ...answer(issue.external_id) };
			return new Response(JSON.stringify(body), { status: 201 });
		};
		await main(['intake'], intakeEnv, echo);
		expect(logs.join('\n')).toContain(`✓ create — 201, status=-2, source=undefined, ${said}`);
		logs.length = 0;
	}
});

test('intake: without the identifier or the number there is no key, and nothing is confirmed by it', async () => {
	const without: Array<Record<string, IntakeReply>> = [
		{ 'POST /projects/p1/intake-issues/': { status: 201, body: { issue: 'item-9' } } },
		{ 'GET /projects/p1/': { status: 200, body: {} } },
		{
			'POST /projects/p1/intake-issues/': {
				status: 201,
				body: { issue: 'item-9', issue_detail: { sequence_id: null } },
			},
		},
		{ 'GET /projects/p1/': { status: 200, body: { identifier: null } } },
	];
	for (const over of without) {
		const plane = intakePlane(over);
		expect(await intake(plane)).toBe(1);
		const out = logs.join('\n');
		expect(sequence(plane).filter((c) => c.startsWith('GET /work-items/'))).toEqual([]);
		for (const row of ['✗ read', '✗ after decline', '✗ cleanup']) expect(out).toContain(row);
		expect(out).toMatch(
			/✗ cleanup — .*by key (DX-\?|\?-12) not read, the key did not find it before the removal, left: work item item-9/,
		);
		logs.length = 0;
	}
});

test('intake: a key that is not found and a record that is not read fail their rows', async () => {
	const hidden = intakePlane({ 'GET /work-items/DX-12/': { status: 404 } });
	expect(await intake(hidden)).toBe(1);
	expect(logs.join('\n')).toContain(
		'✗ read — record 200 status=-2, item by id 404, by key DX-12 404',
	);
	logs.length = 0;
	const unread = intakePlane({ 'GET /projects/p1/intake-issues/item-9/': { status: 500 } });
	expect(await intake(unread)).toBe(1);
	expect(logs.join('\n')).toContain('✗ read — record 500, item by id 404, by key DX-12 200');
	expect(logs.join('\n')).toContain(
		'✗ after decline — record 500, item by id 404, by key DX-12 200',
	);
});

test('intake: a create that Plane refuses leaves nothing to remove', async () => {
	for (const status of [400, 403, 429]) {
		const plane = intakePlane({ 'POST /projects/p1/intake-issues/': { status } });
		expect(await intake(plane)).toBe(1);
		expect(logs.join('\n')).toContain(`✗ create — POST /intake-issues/ → ${status}`);
		expect(logs.join('\n')).toContain('✓ cleanup — nothing to delete');
		expect(sequence(plane)).toEqual(['POST /auth/o/token/', 'POST /projects/p1/intake-issues/']);
		logs.length = 0;
	}
});

test('intake: a create with an unknown outcome is ✗ in cleanup, with the name to look for', async () => {
	// No answer at all, a failure of the server or of its gateway, and a success that names no item.
	for (const reply of [null, { status: 500 }, { status: 504 }, { status: 201, body: {} }]) {
		const plane = intakePlane({ 'POST /projects/p1/intake-issues/': reply });
		expect(await intake(plane)).toBe(1);
		const out = logs.join('\n');
		const name = /create: name «([^»]+)»/.exec(out)?.[1];
		expect(out).toContain(`✗ cleanup — may be left: name «${name}»`);
		expect(out).not.toContain('✓ cleanup');
		expect(sequence(plane)).toEqual(['POST /auth/o/token/', 'POST /projects/p1/intake-issues/']);
		logs.length = 0;
	}
});

test('intake: a removal that throws names the work item', async () => {
	const plane = intakePlane({ 'DELETE /projects/p1/intake-issues/item-9/': null });
	expect(await intake(plane)).toBe(1);
	expect(logs.join('\n')).toContain('✗ cleanup — TypeError: boom, may be left: work item item-9');
});

test('intake: a refused removal is ✗ though the record and the key are gone after it', async () => {
	const plane = intakePlane({ 'DELETE /projects/p1/intake-issues/item-9/': { status: 403 } });
	let removed = false;
	const gone = async (url: string, init?: RequestInit): Promise<Response> => {
		removed ||= init?.method === 'DELETE';
		return removed && init?.method !== 'DELETE'
			? new Response('{}', { status: 404 })
			: plane.fetchFn(url, init);
	};
	expect(await main(['intake'], intakeEnv, gone)).toBe(1);
	expect(logs.join('\n')).toContain(
		'✗ cleanup — DELETE → 403, then record 404, by key DX-12 404, left: work item item-9',
	);
});

test('intake: a key that never found the item does not show that it went', async () => {
	const plane = intakePlane({ 'GET /work-items/DX-12/': { status: 404 } });
	expect(await intake(plane)).toBe(1);
	expect(logs.join('\n')).toContain(
		'✗ cleanup — DELETE → 204, then record 404, by key DX-12 404, the key did not find it before the removal, left: work item item-9',
	);
});

test('intake: a key that finds the item only while it is pending does not show that it went', async () => {
	const plane = intakePlane();
	let declined = false;
	const loses = async (url: string, init?: RequestInit): Promise<Response> => {
		declined ||= init?.method === 'PATCH';
		return declined && url.endsWith('/work-items/DX-12/')
			? new Response('{}', { status: 404 })
			: plane.fetchFn(url, init);
	};
	expect(await main(['intake'], intakeEnv, loses)).toBe(1);
	const out = logs.join('\n');
	expect(out).toContain('✓ read — record 200 status=-2, item by id 404, by key DX-12 200');
	expect(out).toContain(
		'✗ cleanup — DELETE → 204, then record 404, by key DX-12 404, the key did not find it before the removal, left: work item item-9',
	);
});

test('intake: the request is removed though the read by key before the removal throws', async () => {
	const plane = intakePlane();
	let reads = 0;
	const drops = async (url: string, init?: RequestInit): Promise<Response> =>
		url.endsWith('/work-items/DX-12/') && ++reads === 3
			? Promise.reject(new TypeError('boom'))
			: plane.fetchFn(url, init);
	expect(await main(['intake'], intakeEnv, drops)).toBe(1);
	expect(deletes(plane)).toEqual(['/projects/p1/intake-issues/item-9/']);
	expect(logs.join('\n')).toContain(
		'✗ cleanup — DELETE → 204, then record 404, by key DX-12 404, the key did not find it before the removal, left: work item item-9',
	);
});

test('intake: what is thrown and is no Error is said as it is', async () => {
	const plane = intakePlane();
	const breaks = async (url: string, init?: RequestInit): Promise<Response> => {
		if (init?.method === 'DELETE') return Promise.reject('cut off');
		return plane.fetchFn(url, init);
	};
	expect(await main(['intake'], intakeEnv, breaks)).toBe(1);
	expect(logs.join('\n')).toContain('✗ cleanup — cut off, may be left: work item item-9');
});

test('intake: a work item that the key still finds after the removal is ✗', async () => {
	const plane = intakePlane({ 'GET /work-items/DX-12/': { status: 200, body: {} } });
	expect(await intake(plane)).toBe(1);
	expect(logs.join('\n')).toContain(
		'✗ cleanup — DELETE → 204, then record 404, by key DX-12 200, left: work item item-9',
	);
});

test('intake: after a refused decline the pending request is ✗', async () => {
	const plane = intakePlane({
		'PATCH /projects/p1/intake-issues/item-9/status/': { status: 403 },
	});
	expect(await intake(plane)).toBe(1);
	expect(logs.join('\n')).toContain(
		'✗ after decline — record 200 status=-2, item by id 404, by key DX-12 200',
	);
	expect(logs.join('\n')).toContain('mismatches: 2');
});

test('intake: the key is read after the decline too', async () => {
	let reads = 0;
	const plane = intakePlane();
	// Found before the decline only.
	const forgets = async (url: string, init?: RequestInit): Promise<Response> =>
		url.endsWith('/work-items/DX-12/') && ++reads === 2
			? new Response('{}', { status: 404 })
			: plane.fetchFn(url, init);
	expect(await main(['intake'], intakeEnv, forgets)).toBe(1);
	expect(logs.join('\n')).toContain(
		'✗ after decline — record 200 status=-1, item by id 404, by key DX-12 404',
	);
});

test('intake: a row that fails or throws does not stop the next ones, and the request is removed', async () => {
	const plane = intakePlane({
		'GET /projects/p1/': null,
		'POST /projects/p1/work-items/item-9/comments/': { status: 403 },
		'PATCH /projects/p1/intake-issues/item-9/status/': { status: 403, body: { error: 'no role' } },
	});
	expect(await intake(plane)).toBe(1);
	const out = logs.join('\n');
	expect(out).toContain('✗ read — TypeError: boom');
	expect(out).toContain('✗ comment — POST → 403');
	expect(out).toContain('✗ decline — PATCH → 403 error=no role');
	expect(out).toContain('✗ after decline — TypeError: boom');
	expect(out).toContain('✗ cleanup — TypeError: boom, may be left: work item item-9');
	expect(out).toContain('mismatches: 5');
	expect(deletes(plane)).toEqual(['/projects/p1/intake-issues/item-9/']);
});

test('intake: a request that is shown as a work item is ✗ in both reads', async () => {
	const plane = intakePlane({
		'GET /projects/p1/work-items/item-9/': { status: 200, body: {} },
	});
	expect(await intake(plane)).toBe(1);
	expect(logs.join('\n')).toContain(
		'✗ read — record 200 status=-2, item by id 200, by key DX-12 200',
	);
	expect(logs.join('\n')).toContain('✗ after decline — record 200 status=-1, item by id 200');
});

test('intake: a removal that does not happen is ✗ with the id', async () => {
	const record = '/projects/p1/intake-issues/item-9/';
	const cases: Array<[Record<string, IntakeReply>, string]> = [
		[{ [`DELETE ${record}`]: { status: 403 } }, 'DELETE → 403, then record 200, by key DX-12 200'],
		[{ [`GET ${record}`]: { status: 500 } }, 'DELETE → 204, then record 500, by key DX-12 404'],
	];
	for (const [over, said] of cases) {
		const plane = intakePlane(over);
		expect(await intake(plane)).toBe(1);
		expect(logs.join('\n')).toContain(`✗ cleanup — ${said}, left: work item item-9`);
		logs.length = 0;
	}
});

test('intake: no PROBE_PROJECT_ID is ✗ env; an argument too many is a usage error', async () => {
	const plane = intakePlane();
	expect(await intake(plane, { ...intakeEnv, PROBE_PROJECT_ID: '' })).toBe(1);
	expect(logs.join('\n')).toContain('✗ env — PROBE_PROJECT_ID is not set');
	expect(sequence(plane)).toEqual(['POST /auth/o/token/']);
	expect(await main(['intake', 'x'], intakeEnv, plane.fetchFn)).toBe(2);
	expect(errors.join('\n')).toContain('bun scripts/probe-plane-app.ts intake');
});
