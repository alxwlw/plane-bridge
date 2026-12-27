import { describe, expect, spyOn, test } from 'bun:test';

import { installationBot, installationHttp } from '../src/index.ts';
import { path, PlaneApiError, planeHttp } from '../src/http.ts';

type Reply = { status?: number; body: unknown };

function setup(replies: Reply[], installationId = 'inst-1') {
	const urls: string[] = [];
	const http = planeHttp({
		planeUrl: 'https://plane.example.com',
		workspace: 'example-ws',
		auth: { headers: () => Promise.resolve({}), invalidate: () => {} },
		limiter: { acquire: () => Promise.resolve() },
		fetch: (url) => {
			urls.push(String(url));
			const reply = replies.shift();
			if (reply === undefined) throw new Error('no reply left');
			return Promise.resolve(
				new Response(JSON.stringify(reply.body), { status: reply.status ?? 200 }),
			);
		},
	});
	return { urls, bot: installationBot(http, installationId) };
}

describe('installationBot', () => {
	test('one installation as an object', async () => {
		const s = setup([{ body: { app_bot: 'bot-1' } }]);
		expect(await s.bot()).toBe('bot-1');
		expect(s.urls).toEqual(['https://plane.example.com/auth/o/app-installation/?id=inst-1']);
	});

	test('an array: the row of this installation, not the first', async () => {
		const s = setup([
			{
				body: [
					{ id: 'other', app_bot: 'bot-9' },
					{ id: 'inst-1', app_bot: 'bot-1' },
				],
			},
		]);
		expect(await s.bot()).toBe('bot-1');
	});

	test('an array without this installation throws', async () => {
		const s = setup([{ body: [{ id: 'other', app_bot: 'bot-9' }] }]);
		await expect(s.bot()).rejects.toThrow(
			new Error('Plane app-installation: no row for this installation'),
		);
	});

	test('the second call and a parallel call send no request', async () => {
		const s = setup([{ body: { app_bot: 'bot-1' } }]);
		expect(await Promise.all([s.bot(), s.bot()])).toEqual(['bot-1', 'bot-1']);
		expect(await s.bot()).toBe('bot-1');
		expect(s.urls).toHaveLength(1);
	});

	test('the id is remembered with no expiry', async () => {
		let at = 0;
		// ttl takes Date.now when it is created: the spy has to be in place before installationBot.
		const now = spyOn(Date, 'now').mockImplementation(() => at);
		try {
			const s = setup([{ body: { app_bot: 'bot-1' } }]);
			expect(await s.bot()).toBe('bot-1');
			at = 86_400_000;
			expect(await s.bot()).toBe('bot-1');
			expect(s.urls).toHaveLength(1);
		} finally {
			now.mockRestore();
		}
	});

	test('a failure is not remembered', async () => {
		const s = setup([{ status: 500, body: {} }, { body: { app_bot: 'bot-1' } }]);
		await expect(s.bot()).rejects.toThrow('→ 500');
		expect(await s.bot()).toBe('bot-1');
		expect(s.urls).toHaveLength(2);
	});

	test('the id goes to the query encoded and never to the error text', async () => {
		const id = 'in/st 1&x=2';
		const s = setup([{ status: 500, body: {} }], id);
		const err = await s.bot().then(
			() => null,
			(e: unknown) => e,
		);
		expect(err).toBeInstanceOf(PlaneApiError);
		expect((err as PlaneApiError).message).toBe('Plane GET /auth/o/app-installation/ → 500');
		const url = new URL(s.urls[0] ?? '');
		expect(url.pathname).toBe('/auth/o/app-installation/');
		expect([...url.searchParams]).toEqual([['id', id]]);
	});
});

describe('installationHttp', () => {
	type Sent = { method: string; url: string; auth: string; body: string };

	/** Plane in two answers: a token `tok-N` that lives an hour, and a list that always has a next page. */
	function world(more: { now?: () => number; limiter?: { acquire: () => Promise<void> } } = {}) {
		const sent: Sent[] = [];
		const events: string[] = [];
		let tokens = 0;
		let pages = 0;
		const fetch = (url: string, init: RequestInit): Promise<Response> => {
			const headers = init.headers as Record<string, string>;
			sent.push({
				method: String(init.method),
				url,
				auth: headers.Authorization ?? '',
				body: String(init.body ?? ''),
			});
			if (url.endsWith('/auth/o/token/'))
				return Promise.resolve(
					Response.json({ access_token: `tok-${++tokens}`, expires_in: 3600 }),
				);
			events.push('GET');
			return Promise.resolve(
				Response.json({ results: [], next_page_results: true, next_cursor: `c${++pages}` }),
			);
		};
		const make = (opts: { maxPages?: number } = {}) =>
			installationHttp({
				planeUrl: 'https://plane.example.com',
				tenant: {
					workspace: 'example-ws',
					auth: { clientId: 'cid', clientSecret: 'sec', appInstallationId: 'inst-1' },
				},
				scopes: ['a:read', 'b:write'],
				fetch,
				now: more.now,
				limiter: more.limiter,
				maxPages: opts.maxPages,
			});
		return { sent, events, make, tokens: () => tokens };
	}

	test('asks for a token with the scopes, then calls the workspace with it', async () => {
		const w = world();
		await w.make().request('GET', path`/projects/`);
		const [token, call] = w.sent;
		expect(token?.method).toBe('POST');
		expect(token?.url).toBe('https://plane.example.com/auth/o/token/');
		expect(token?.auth).toBe(`Basic ${btoa('cid:sec')}`);
		const form = new URLSearchParams(token?.body);
		expect(form.get('app_installation_id')).toBe('inst-1');
		expect(form.get('scope')).toBe('a:read b:write');
		expect(call?.url).toBe('https://plane.example.com/api/v1/workspaces/example-ws/projects/');
		expect(call?.auth).toBe('Bearer tok-1');
	});

	test('the token is renewed by the given clock', async () => {
		let at = 0;
		const w = world({ now: () => at });
		const http = w.make();
		await http.request('GET', path`/projects/`);
		at = 2_999_000;
		await http.request('GET', path`/projects/`);
		expect(w.tokens()).toBe(1);
		at = 3_000_000;
		await http.request('GET', path`/projects/`);
		expect(w.tokens()).toBe(2);
	});

	test('the given limiter is awaited and maxPages stops a long list', async () => {
		const w = world({
			limiter: {
				acquire: async () => {
					await Bun.sleep(0);
					w.events.push('slot');
				},
			},
		});
		await expect(w.make({ maxPages: 2 }).listAll(path`/projects/`)).rejects.toThrow(
			'more than 2 pages',
		);
		expect(w.events).toEqual(['slot', 'GET', 'slot', 'GET']);
	});

	test('the given timeoutMs cuts a call that gets no answer; the token request keeps its own', async () => {
		const signals: string[] = [];
		const http = installationHttp({
			planeUrl: 'https://plane.example.com',
			tenant: {
				workspace: 'example-ws',
				auth: { clientId: 'cid', clientSecret: 'sec', appInstallationId: 'inst-1' },
			},
			scopes: ['a:read'],
			timeoutMs: 5,
			fetch: (url, init) => {
				if (url.endsWith('/auth/o/token/'))
					return Bun.sleep(20).then(() => {
						signals.push(`token aborted: ${init.signal?.aborted}`);
						return Response.json({ access_token: 't', expires_in: 3600 });
					});
				return new Promise((_, reject) => {
					init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
				});
			},
		});

		await expect(http.request('GET', path`/projects/`)).rejects.toMatchObject({ status: 0 });
		expect(signals).toEqual(['token aborted: false']);
	});

	// The defaults of planeHttp: 50 requests a minute in a window of this instance, 50 pages.
	test('without a limiter and maxPages a list stops after 50 pages', async () => {
		const w = world();
		await expect(w.make().listAll(path`/projects/`)).rejects.toThrow('more than 50 pages');
	});
});
