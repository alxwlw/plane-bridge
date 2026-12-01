import { describe, expect, test } from 'bun:test';
import type { PlaneAuth } from '../src/auth.ts';
import { isRow, optStr, PlaneApiError, planeHttp, str } from '../src/http.ts';

type Call = { url: string; init: RequestInit };
type Reply = { status: number; body?: unknown; text?: string };

const BASE = 'https://plane.example.com/api/v1/workspaces/example-ws';

function setup(replies: Array<Reply | ((init: RequestInit) => Promise<Response>)>) {
	const calls: Call[] = [];
	let invalidated = 0;
	let acquired = 0;
	const events: string[] = [];
	const auth: PlaneAuth = {
		headers: () => {
			events.push('headers');
			return Promise.resolve({ Authorization: 'Bearer tok' });
		},
		invalidate: () => {
			invalidated++;
		},
	};
	const fetch = (url: string, init: RequestInit): Promise<Response> => {
		calls.push({ url, init });
		events.push('fetch');
		const reply = replies.shift();
		if (reply === undefined) throw new Error('no reply left');
		if (typeof reply === 'function') return reply(init);
		return Promise.resolve(
			new Response(reply.text ?? JSON.stringify(reply.body ?? {}), { status: reply.status }),
		);
	};
	const limiter = {
		acquire: () => {
			acquired++;
			events.push('acquire');
			return Promise.resolve();
		},
	};
	const make = (extra: { timeoutMs?: number; maxPages?: number } = {}) =>
		planeHttp({
			planeUrl: 'https://plane.example.com/',
			workspace: 'example-ws',
			auth,
			limiter,
			fetch,
			...extra,
		});
	return {
		calls,
		events,
		make,
		invalidated: () => invalidated,
		acquired: () => acquired,
	};
}

const page = (results: unknown[], next: unknown = null) => ({
	status: 200,
	body: { results, next_page_results: next !== null, next_cursor: next },
});

describe('request', () => {
	test('builds the workspace URL with the query', async () => {
		const s = setup([{ status: 200, body: { ok: true } }]);
		const res = await s.make().request('GET', '/work-items/', { query: { pql: 'a = "b"' } });
		expect(res).toEqual({ status: 200, body: { ok: true } });
		expect(s.calls[0]?.url).toBe(`${BASE}/work-items/?pql=a+%3D+%22b%22`);
		expect(s.calls[0]?.init.method).toBe('GET');
		expect(s.calls[0]?.init.headers).toEqual({
			Authorization: 'Bearer tok',
			'Content-Type': 'application/json',
			Accept: 'application/json',
		});
		expect(s.calls[0]?.init.body).toBeUndefined();
		expect(s.calls[0]?.init.signal).toBeInstanceOf(AbortSignal);
	});

	test('a body is sent as JSON', async () => {
		const s = setup([{ status: 201, body: { id: 'x' } }]);
		await s.make().request('POST', '/comments/', { body: { comment_html: '<p>a</p>' } });
		expect(s.calls[0]?.init.body).toBe('{"comment_html":"<p>a</p>"}');
	});

	test('a 401 drops the token and retries once', async () => {
		const s = setup([{ status: 401 }, { status: 200, body: { n: 1 } }]);
		const res = await s.make().request('GET', '/projects/');
		expect(res).toEqual({ status: 200, body: { n: 1 } });
		expect(s.invalidated()).toBe(1);
		expect(s.calls).toHaveLength(2);

		const t = setup([{ status: 401 }, { status: 401 }]);
		const err = await t
			.make()
			.request('GET', '/projects/')
			.catch((e: unknown) => e);
		expect(err).toBeInstanceOf(PlaneApiError);
		expect((err as PlaneApiError).status).toBe(401);
		expect(t.calls).toHaveLength(2);
	});

	test('an allowed status returns, others throw without the body', async () => {
		const s = setup([{ status: 404, text: '<html>not found</html>' }]);
		expect(await s.make().request('GET', '/x/', { allowed: [404] })).toEqual({
			status: 404,
			body: null,
		});

		const t = setup([{ status: 500, text: 'secret-echo' }]);
		const err = (await t
			.make()
			.request('GET', '/x/', { query: { q: '1' } })
			.catch((e: unknown) => e)) as PlaneApiError;
		expect(err).toBeInstanceOf(PlaneApiError);
		expect(err.status).toBe(500);
		expect(err.message).toBe('Plane GET /x/ → 500');
		expect(err.message).not.toContain('secret-echo');
		expect(err.path).toBe('/x/');
	});

	test('a 2xx that is not JSON throws', async () => {
		const s = setup([{ status: 200, text: '<html></html>' }]);
		await expect(s.make().request('GET', '/x/')).rejects.toThrow('response is not JSON');
	});

	test('a refused connection or a timeout is status 0', async () => {
		const check = async (reply: Parameters<typeof setup>[0][number], timeoutMs?: number) => {
			const s = setup([reply]);
			const err = (await s
				.make({ timeoutMs })
				.request('PATCH', '/x/', { query: { q: '1' } })
				.catch((e: unknown) => e)) as PlaneApiError;
			expect(err).toBeInstanceOf(PlaneApiError);
			expect(err.status).toBe(0);
			expect(err.method).toBe('PATCH');
			expect(err.path).toBe('/x/');
		};
		await check(() => Promise.reject(new TypeError('fetch failed')));
		await check(
			(init) =>
				new Promise((_, reject) => {
					init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
				}),
			5,
		);
		await check(() =>
			Promise.resolve({
				ok: true,
				status: 200,
				text: () => Promise.reject(new TypeError('reset')),
			} as unknown as Response),
		);
	});

	test('the limiter is acquired before every attempt', async () => {
		const s = setup([{ status: 401 }, { status: 200 }]);
		await s.make().request('GET', '/x/');
		expect(s.acquired()).toBe(2);
		expect(s.events).toEqual(['acquire', 'headers', 'fetch', 'acquire', 'headers', 'fetch']);
	});
});

describe('listAll', () => {
	test('follows the cursor and merges the query', async () => {
		const s = setup([page([{ id: 'a' }], 'c1'), page([{ id: 'b' }])]);
		const rows = await s.make().listAll('/work-items/', { pql: 'x' });
		expect(rows).toEqual([{ id: 'a' }, { id: 'b' }]);
		const q = (i: number) => new URL(s.calls[i]?.url ?? '').searchParams;
		expect(s.calls[0]?.init.method).toBe('GET');
		expect(s.calls[0]?.url.startsWith(`${BASE}/work-items/?`)).toBe(true);
		expect(q(0).get('per_page')).toBe('100');
		expect(q(0).get('cursor')).toBeNull();
		expect(q(1).get('per_page')).toBe('100');
		expect(q(1).get('cursor')).toBe('c1');
		expect(q(1).get('pql')).toBe('x');
	});

	test('takes a bare array as the whole list', async () => {
		const s = setup([{ status: 200, body: [{ id: 'a' }, 5, { id: 'b' }] }]);
		expect(await s.make().listAll('/projects/')).toEqual([{ id: 'a' }, { id: 'b' }]);
	});

	test('an unexpected shape throws', async () => {
		for (const text of ['{"nope":1}', 'null', '"text"']) {
			const s = setup([{ status: 200, text }]);
			await expect(s.make().listAll('/projects/')).rejects.toThrow('unexpected list shape');
		}
	});

	test('keeps rows of earlier pages when a bare array ends the list; drops non-rows', async () => {
		const s = setup([page([{ id: 'a' }, 7, [1]], 'c1'), { status: 200, body: [{ id: 'b' }] }]);
		expect(await s.make().listAll('/projects/')).toEqual([{ id: 'a' }, { id: 'b' }]);
	});

	test('more than maxPages throws', async () => {
		let n = 0;
		const s = setup(
			[1, 2, 3].map(() => () => {
				n++;
				return Promise.resolve(
					new Response(
						JSON.stringify({ results: [], next_page_results: true, next_cursor: `c${n}` }),
					),
				);
			}),
		);
		await expect(s.make({ maxPages: 2 }).listAll('/projects/')).rejects.toThrow(
			'more than 2 pages',
		);
		expect(s.calls).toHaveLength(2);
	});

	test('pagination that does not advance throws', async () => {
		for (const cursor of ['', null, 5]) {
			const s = setup([
				{
					status: 200,
					body: { results: [{ id: 'a' }], next_page_results: true, next_cursor: cursor },
				},
			]);
			await expect(s.make().listAll('/projects/')).rejects.toThrow('pagination does not advance');
		}
		const s = setup([page([], 'c1'), page([], 'c1')]);
		await expect(s.make().listAll('/projects/')).rejects.toThrow('pagination does not advance');
	});
});

test('the global fetch is the default', async () => {
	const real = globalThis.fetch;
	const urls: string[] = [];
	globalThis.fetch = ((url: string) => {
		urls.push(url);
		return Promise.resolve(new Response('{}'));
	}) as unknown as typeof fetch;
	try {
		const auth: PlaneAuth = { headers: () => Promise.resolve({}), invalidate: () => {} };
		const http = planeHttp({
			planeUrl: 'https://plane.example.com',
			workspace: 'example-ws',
			auth,
			limiter: { acquire: () => Promise.resolve() },
		});
		await http.request('GET', '/projects/');
	} finally {
		globalThis.fetch = real;
	}
	expect(urls).toEqual([`${BASE}/projects/`]);
});

test('isRow accepts objects only', () => {
	expect(isRow({})).toBe(true);
	expect(isRow([])).toBe(false);
	expect(isRow(null)).toBe(false);
	expect(isRow('x')).toBe(false);
});

test('str and optStr', () => {
	expect(str({ a: 'x' }, 'a')).toBe('x');
	expect(() => str({ a: '' }, 'a')).toThrow('Plane response: no string field "a"');
	expect(() => str(null, 'a')).toThrow('no string field');
	expect(optStr({ a: 'x' }, 'a')).toBe('x');
	expect(optStr({ a: '' }, 'a')).toBeNull();
	expect(optStr({ a: 1 }, 'a')).toBeNull();
	expect(optStr(undefined, 'a')).toBeNull();
});
