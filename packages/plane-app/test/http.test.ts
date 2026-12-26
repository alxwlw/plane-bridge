import { describe, expect, spyOn, test } from 'bun:test';

import { type PlaneAuth, PlaneAuthError } from '../src/auth.ts';
import {
	isRow,
	num,
	optStr,
	path,
	PlaneApiError,
	type PlaneHttp,
	planeFailure,
	planeHttp,
	refIds,
	str,
} from '../src/http.ts';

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
	const make = (
		extra: {
			timeoutMs?: number;
			maxPages?: number;
			limiter?: { acquire: () => Promise<void> };
		} = {},
	) =>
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
		const res = await s.make().request('GET', path`/work-items/`, { query: { pql: 'a = "b"' } });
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
		await s.make().request('POST', path`/comments/`, { body: { comment_html: '<p>a</p>' } });
		expect(s.calls[0]?.init.body).toBe('{"comment_html":"<p>a</p>"}');
	});

	test('a 401 drops the token and retries once', async () => {
		const s = setup([{ status: 401 }, { status: 200, body: { n: 1 } }]);
		const res = await s.make().request('GET', path`/projects/`);
		expect(res).toEqual({ status: 200, body: { n: 1 } });
		expect(s.invalidated()).toBe(1);
		expect(s.calls).toHaveLength(2);
		expect(s.calls[1]?.url).toBe(`${BASE}/projects/`);

		const t = setup([{ status: 401 }, { status: 401 }]);
		const err = await t
			.make()
			.request('GET', path`/projects/`)
			.catch((e: unknown) => e);
		expect(err).toBeInstanceOf(PlaneApiError);
		expect((err as PlaneApiError).status).toBe(401);
		expect(t.calls).toHaveLength(2);
	});

	test('the retry after a 401 carries the fresh token', async () => {
		let n = 0;
		const sent: unknown[] = [];
		const http = planeHttp({
			planeUrl: 'https://plane.example.com',
			workspace: 'example-ws',
			auth: {
				headers: () => Promise.resolve({ Authorization: `Bearer tok-${n}` }),
				invalidate: () => {
					n++;
				},
			},
			limiter: { acquire: () => Promise.resolve() },
			fetch: (_url, init) => {
				sent.push((init.headers as Record<string, string>).Authorization);
				return Promise.resolve(new Response('{}', { status: sent.length === 1 ? 401 : 200 }));
			},
		});
		await http.request('GET', path`/projects/`);
		expect(sent).toEqual(['Bearer tok-0', 'Bearer tok-1']);
	});

	test('an allowed status returns, others throw without the body', async () => {
		const s = setup([{ status: 404, text: '<html>not found</html>' }]);
		expect(await s.make().request('GET', path`/x/`, { allowed: [404] })).toEqual({
			status: 404,
			body: null,
		});

		const t = setup([{ status: 500, text: 'secret-echo' }]);
		const err = (await t
			.make()
			.request('GET', path`/x/`, { query: { q: '1' } })
			.catch((e: unknown) => e)) as PlaneApiError;
		expect(err).toBeInstanceOf(PlaneApiError);
		expect(err.status).toBe(500);
		expect(err.message).toBe('Plane GET /x/ → 500');
		expect(err.message).not.toContain('secret-echo');
		expect(err.path).toBe('/x/');
	});

	test('a rate limit answer to a POST throws without the body', async () => {
		const s = setup([{ status: 429, text: '{"detail":"secret-echo"}' }]);
		const err = await s
			.make()
			.request('POST', path`/comments/`, { body: {} })
			.catch((e: unknown) => e);
		expect(err).toBeInstanceOf(PlaneApiError);
		expect((err as PlaneApiError).status).toBe(429);
		expect((err as PlaneApiError).message).toBe('Plane POST /comments/ → 429');
		expect(s.calls).toHaveLength(1);
	});

	test('every request asks the auth for its headers', async () => {
		let issued = 0;
		const sent: unknown[] = [];
		const http = planeHttp({
			planeUrl: 'https://plane.example.com',
			workspace: 'example-ws',
			auth: {
				headers: () => Promise.resolve({ Authorization: `Bearer tok-${++issued}` }),
				invalidate: () => {},
			},
			limiter: { acquire: () => Promise.resolve() },
			fetch: (_url, init) => {
				sent.push((init.headers as Record<string, string>).Authorization);
				return Promise.resolve(new Response('{}'));
			},
		});
		await http.request('GET', path`/projects/`);
		await http.request('GET', path`/projects/`);
		expect(sent).toEqual(['Bearer tok-1', 'Bearer tok-2']);
	});

	test('a 2xx that is not JSON throws', async () => {
		const s = setup([{ status: 200, text: '<html>secret-page</html>' }]);
		await expect(s.make().request('GET', path`/x/`)).rejects.toThrow(
			new Error('Plane GET /x/: response is not JSON'),
		);
	});

	test('a refused connection or a timeout is status 0', async () => {
		const check = async (reply: Parameters<typeof setup>[0][number], timeoutMs?: number) => {
			const s = setup([reply]);
			const err = (await s
				.make({ timeoutMs })
				.request('PATCH', path`/x/`, { query: { q: '1' } })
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
		await s.make().request('GET', path`/x/`);
		expect(s.acquired()).toBe(2);
		expect(s.events).toEqual(['acquire', 'headers', 'fetch', 'acquire', 'headers', 'fetch']);
	});
});

describe('listAll', () => {
	test('follows the cursor and merges the query', async () => {
		const s = setup([page([{ id: 'a' }], 'c1'), page([{ id: 'b' }])]);
		const rows = await s.make().listAll(path`/work-items/`, { pql: 'x' });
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
		const s = setup([{ status: 200, body: [{ id: 'a' }, 5, 'junk', null, ['arr'], { id: 'b' }] }]);
		expect(await s.make().listAll(path`/projects/`)).toEqual([{ id: 'a' }, { id: 'b' }]);
	});

	test('an unexpected shape throws', async () => {
		for (const text of ['', '{"nope":1}', 'null', '"text"']) {
			const s = setup([{ status: 200, text }]);
			await expect(s.make().listAll(path`/projects/`)).rejects.toThrow(
				new Error('Plane GET /projects/: unexpected list shape'),
			);
		}
	});

	test('keeps rows of earlier pages when a bare array ends the list; drops non-rows', async () => {
		const s = setup([
			page([{ id: 'a' }, 7, [1], null], 'c1'),
			{ status: 200, body: [{ id: 'b' }] },
		]);
		expect(await s.make().listAll(path`/projects/`)).toEqual([{ id: 'a' }, { id: 'b' }]);
	});

	test('next_page_results false ends the list even with a cursor', async () => {
		const s = setup([
			{
				status: 200,
				body: { results: [{ id: 'a' }], next_page_results: false, next_cursor: 'c2' },
			},
		]);
		expect(await s.make().listAll(path`/projects/`)).toEqual([{ id: 'a' }]);
		expect(s.calls).toHaveLength(1);
	});

	test('without maxPages the list stops after 50 pages', async () => {
		let n = 0;
		const s = setup(
			Array.from({ length: 51 }, () => () => {
				n++;
				return Promise.resolve(
					new Response(
						JSON.stringify({ results: [], next_page_results: true, next_cursor: `c${n}` }),
					),
				);
			}),
		);
		await expect(s.make().listAll(path`/projects/`)).rejects.toThrow('more than 50 pages');
		expect(s.calls).toHaveLength(50);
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
		await expect(s.make({ maxPages: 2 }).listAll(path`/projects/`)).rejects.toThrow(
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
			await expect(s.make().listAll(path`/projects/`)).rejects.toThrow(
				'pagination does not advance',
			);
		}
		const s = setup([page([], 'c1'), page([], 'c1'), page([])]);
		await expect(s.make().listAll(path`/projects/`)).rejects.toThrow(
			new Error('Plane GET /projects/: pagination does not advance'),
		);
		expect(s.calls).toHaveLength(2);

		// A page that promises another one and has no cursor at all.
		const lost = setup([{ status: 200, body: { results: [], next_page_results: true } }]);
		await expect(lost.make().listAll(path`/projects/`)).rejects.toThrow(
			'pagination does not advance',
		);
	});
});

const failure = (promise: Promise<unknown>) =>
	promise.then(
		() => {
			throw new Error('expected a failure');
		},
		(e: unknown) => e as PlaneApiError,
	);

describe('path', () => {
	test('path encodes every interpolated value', () => {
		const built: string = path`/a/${'p/1'}/b/${'x?y z'}/`;
		expect(built).toBe('/a/p%2F1/b/x%3Fy%20z/');
		const plain: string = path`/projects/`;
		expect(plain).toBe('/projects/');
	});

	test('a dot segment is refused as a value', () => {
		for (const value of ['.', '..']) {
			expect(() => path`/projects/${value}/labels/`).toThrow(
				new Error('Plane path: a dot segment cannot be a value'),
			);
			expect(() => path`/projects/${'p1'}/work-items/${value}/`).toThrow('dot segment');
		}
		const kept: string = path`/a/${'a..b'}/${'...'}/${'.x'}/`;
		expect(kept).toBe('/a/a..b/.../.x/');
	});

	test('a plain string is not a path', () => {
		// Never called: `typecheck` is the assertion here, an unused directive fails it.
		const misuse = (http: PlaneHttp) => [
			// @ts-expect-error a plain string is not a PlanePath
			http.request('GET', '/projects/'),
			// @ts-expect-error a plain string is not a PlanePath
			http.listAll('/x/'),
			// @ts-expect-error a plain string is not a PlanePath
			http.upsert('/x/', {}),
		];
		expect(misuse).toBeInstanceOf(Function);
	});
});

describe('no answer', () => {
	const get = (error: unknown) =>
		failure(
			setup([() => Promise.reject(error)])
				.make()
				.request('GET', path`/projects/`, { query: { q: 'private' } }),
		);

	test('status 0 carries the code of a network error', async () => {
		const err = await get(
			Object.assign(new TypeError('connect https://secret.example'), { code: 'ECONNREFUSED' }),
		);
		expect(err).toBeInstanceOf(PlaneApiError);
		expect(err.reason).toBe('ECONNREFUSED');
		expect(err.message).toBe('Plane GET /projects/ → 0 (ECONNREFUSED)');
	});

	test('status 0 without a string code carries the name', async () => {
		const timeout = await get(new DOMException('The operation timed out.', 'TimeoutError'));
		expect(timeout.reason).toBe('TimeoutError');
		expect(timeout.message).toBe('Plane GET /projects/ → 0 (TimeoutError)');

		const empty = await get(Object.assign(new TypeError('no code'), { code: '' }));
		expect(empty.reason).toBe('TypeError');

		const thrown = await get('https://secret.example');
		expect(thrown.status).toBe(0);
		expect(thrown.reason).toBeUndefined();
		expect(thrown.message).toBe('Plane GET /projects/ → 0');

		const nothing = await get(undefined);
		expect(nothing.status).toBe(0);
		expect(nothing.reason).toBeUndefined();
	});

	test('an answered status has no reason', async () => {
		const err = await failure(
			setup([{ status: 500 }])
				.make()
				.request('GET', path`/projects/`),
		);
		expect(err.status).toBe(500);
		expect(err.reason).toBeUndefined();
		expect(err.message).toBe('Plane GET /projects/ → 500');
		// A reason belongs to the message of status 0 only.
		expect(new PlaneApiError(500, 'GET', '/x/', 'why').message).toBe('Plane GET /x/ → 500');
	});

	test('a body cut off in the middle is status 0', async () => {
		let chunks = 0;
		const body = new ReadableStream({
			pull(controller) {
				if (chunks++ === 0) controller.enqueue(new TextEncoder().encode('{"a":'));
				else controller.error(Object.assign(new TypeError('cut'), { code: 'ECONNRESET' }));
			},
		});
		const s = setup([() => Promise.resolve(new Response(body, { status: 200 }))]);
		const err = await failure(s.make().request('GET', path`/projects/`));
		expect(err.status).toBe(0);
		expect(err.reason).toBe('ECONNRESET');
	});
});

describe('retry and limiter', () => {
	test('a second 401 in a row throws without a third request', async () => {
		const s = setup([{ status: 401 }, { status: 401 }, { status: 200 }]);
		const err = await failure(s.make().request('GET', path`/projects/`));
		expect(err.status).toBe(401);
		expect(s.calls).toHaveLength(2);
		expect(s.invalidated()).toBe(1);
	});

	test('a network failure of the retry after a 401 is status 0', async () => {
		const reset = Object.assign(new TypeError('reset'), { code: 'ECONNRESET' });
		const s = setup([{ status: 401 }, () => Promise.reject(reset)]);
		const err = await failure(s.make().request('GET', path`/projects/`));
		expect(err.status).toBe(0);
		expect(err.reason).toBe('ECONNRESET');
		expect(s.calls).toHaveLength(2);
	});

	test('waiting for the limiter does not eat the timeout', async () => {
		const s = setup([
			(init) =>
				init.signal?.aborted === true
					? Promise.reject(init.signal.reason)
					: Promise.resolve(new Response('{"ok":true}')),
		]);
		// AbortSignal.timeout runs on the real clock, so the wait has to be real too.
		const http = s.make({ timeoutMs: 40, limiter: { acquire: () => Bun.sleep(60) } });
		expect(await http.request('GET', path`/projects/`)).toEqual({
			status: 200,
			body: { ok: true },
		});
	});

	const withDefaultLimiter = () => {
		let sent = 0;
		const make = () =>
			planeHttp({
				planeUrl: 'https://plane.example.com',
				workspace: 'example-ws',
				auth: { headers: () => Promise.resolve({}), invalidate: () => {} },
				fetch: () => {
					sent++;
					return Promise.resolve(new Response('{}'));
				},
			});
		const send = (http: PlaneHttp, count: number) =>
			Array.from({ length: count }, () => http.request('GET', path`/projects/`));
		return { make, send, sent: () => sent };
	};

	test('without a limiter 50 requests go at once and the 51st waits', async () => {
		// The window sleeps with Bun.sleep: caught here, so no timer of a minute outlives the test.
		const sleep = spyOn(Bun, 'sleep').mockImplementation(() => new Promise<void>(() => {}));
		try {
			const s = withDefaultLimiter();
			const all = s.send(s.make(), 51);
			await Promise.all(all.slice(0, 50));
			// Everything the 51st could do without waiting for the window has run after one turn of the loop.
			await new Promise((resolve) => setImmediate(resolve));
			expect(s.sent()).toBe(50);
			expect(sleep).toHaveBeenCalledTimes(1);
			const waits = sleep.mock.calls[0]?.[0] as number;
			expect(waits).toBeGreaterThan(55_000);
			expect(waits).toBeLessThanOrEqual(60_000);
		} finally {
			sleep.mockRestore();
		}
	});

	test('every instance has its own default window', async () => {
		const s = withDefaultLimiter();
		await Promise.all(s.send(s.make(), 50));
		await Promise.all(s.send(s.make(), 50));
		expect(s.sent()).toBe(100);
	});
});

describe('upsert and origin', () => {
	test('upsert: 201 is created, 409 is the existing object, anything else throws', async () => {
		const s = setup([
			{ status: 201, body: { id: 'new' } },
			{ status: 409, body: { id: 'old' } },
			{ status: 400, body: { id: 'bad' } },
			{ status: 409, body: { error: 'exists' } },
		]);
		const http = s.make();
		const send = () => http.upsert(path`/comments/`, { external_id: 'e1' });
		expect(await send()).toEqual({ id: 'new', created: true });
		expect(s.calls[0]?.init.method).toBe('POST');
		expect(s.calls[0]?.url).toBe(`${BASE}/comments/`);
		expect(s.calls[0]?.init.body).toBe('{"external_id":"e1"}');
		expect(await send()).toEqual({ id: 'old', created: false });
		const err = await failure(send());
		expect(err).toBeInstanceOf(PlaneApiError);
		expect(err.status).toBe(400);
		await expect(send()).rejects.toThrow('Plane response: no string field "id"');
	});

	test('base origin starts at planeUrl', async () => {
		const s = setup([{ status: 200 }]);
		await s.make().request('GET', path`/auth/o/app-installation/`, {
			query: { id: 'inst-1' },
			base: 'origin',
		});
		expect(s.calls[0]?.url).toBe('https://plane.example.com/auth/o/app-installation/?id=inst-1');
	});
});

test('the workspace slug is encoded', async () => {
	const urls: string[] = [];
	const http = planeHttp({
		planeUrl: 'https://plane.example.com',
		workspace: 'ex/ws',
		auth: { headers: () => Promise.resolve({}), invalidate: () => {} },
		limiter: { acquire: () => Promise.resolve() },
		fetch: (url) => {
			urls.push(url);
			return Promise.resolve(new Response('{}'));
		},
	});
	await http.request('GET', path`/projects/`);
	expect(urls).toEqual(['https://plane.example.com/api/v1/workspaces/ex%2Fws/projects/']);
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
		await http.request('GET', path`/projects/`);
	} finally {
		globalThis.fetch = real;
	}
	expect(urls).toEqual([`${BASE}/projects/`]);
});

test('planeFailure gives the status and the reason of a failed Plane call only', () => {
	const silent = new PlaneApiError(0, 'GET', '/projects/', 'ECONNREFUSED');
	expect(planeFailure(silent)).toStrictEqual({ status: 0, reason: 'ECONNREFUSED' });
	// Strict: a `reason` key holding undefined is not the same as no key.
	expect(planeFailure(new PlaneApiError(500, 'GET', '/projects/'))).toStrictEqual({ status: 500 });
	for (const other of [new PlaneAuthError(0), new TypeError('x'), { status: 0 }, 'x', undefined])
		expect(planeFailure(other)).toStrictEqual({});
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

test('refIds reads ids and objects with an id, in order; anything else is dropped', () => {
	const mixed = [
		'a',
		{ id: 'b', display_name: 'B' },
		'',
		null,
		5,
		{ id: '' },
		{ id: 7 },
		{},
		['c'],
		'd',
	];
	expect(refIds({ assignees: mixed }, 'assignees')).toEqual(['a', 'b', 'd']);
	for (const row of [
		{ assignees: null },
		{ assignees: 'a' },
		{ assignees: { id: 'a' } },
		{},
		null,
		'x',
	])
		expect(refIds(row, 'assignees')).toEqual([]);
});

test('num accepts a finite number or a numeric string', () => {
	for (const [value, read] of [
		[0, 0],
		[12, 12],
		[-1, -1],
		[1.5, 1.5],
		['15000', 15_000],
		[' 7 ', 7],
		['1.5', 1.5],
		['-1', -1],
	] as const)
		expect(num({ sequence_id: value }, 'sequence_id')).toBe(read);

	const refused = new Error('Plane response: no number field "sequence_id"');
	for (const value of ['', '  ', 'abc', '12abc', 'Infinity', Infinity, NaN, null, true, [1]])
		expect(() => num({ sequence_id: value }, 'sequence_id')).toThrow(refused);
	for (const row of [{}, null, undefined, 'x', 7, [1]])
		expect(() => num(row, 'sequence_id')).toThrow(refused);
});
