// Adapted from apps/plane-discord/test/server-plane.test.ts.
import { createHmac } from 'node:crypto';

import { planeWebhook } from '@alxwlw/plane-app/webhook';
import { jsonLog, type LogEntry } from '@alxwlw/plane-kit/log';
import { describe, expect, test } from 'bun:test';

import { miroOauthHandler } from '../src/miro/oauth.ts';
import { parsePlaneDelivery } from '../src/plane/webhook.ts';
import { createHandler, type ServerDeps } from '../src/server.ts';
import { Store } from '../src/store.ts';
import { configOf } from './config-fixture.ts';
import { fixture } from './fixtures.ts';
import { jwt, world } from './world.ts';

const WORKSPACE = '00000000-0000-4000-8000-000000000002';
const SECRET = 'test-secret';
const tenants = [
	{ id: 'initech', workspaceId: WORKSPACE, webhookSecret: SECRET },
	{ id: 'other', workspaceId: 'other-ws', webhookSecret: 'other-secret' },
];

/** The server over a stand-in intake that records what reaches it. */
function setup() {
	const seen: Request[] = [];
	const answer = new Response('from the intake', { status: 202 });
	const logs: LogEntry[] = [];
	const handler = createHandler({
		webhook: async (req) => {
			seen.push(req);
			return answer;
		},
		log: (e) => logs.push(e),
	});
	return { handler, seen, answer, logs };
}

const URL_ = 'http://localhost/plane/webhook';
const sign = (raw: string, secret = SECRET) =>
	createHmac('sha256', secret).update(raw).digest('hex');
const post = (raw: string, signature: string | null) =>
	new Request(URL_, {
		method: 'POST',
		body: raw,
		headers: signature === null ? {} : { 'x-plane-signature': signature },
	});
const edited = (name: string, edit: (body: any) => void): string => {
	const body = structuredClone(fixture(name).body) as any;
	edit(body);
	return JSON.stringify(body);
};
const CHANGED = 'plane-issue-renamed';

describe('прочие маршруты', () => {
	test('POST /plane/webhook уходит в webhook, его ответ возвращается как есть; GET до него не доходит', async () => {
		const { handler, seen, answer, logs } = setup();
		const req = post('{}', null);
		expect(await handler(req)).toBe(answer);
		expect(seen).toHaveLength(1);
		expect(seen[0]).toBe(req);
		expect((await handler(new Request(URL_))).status).toBe(405);
		expect(seen).toHaveLength(1);
		expect(logs).toEqual([]);
	});

	test('GET /plane/webhook → 405; GET /healthz → ok; /nope → 404', async () => {
		const { handler, logs } = setup();
		const get = (path: string, method = 'GET') =>
			handler(new Request(`http://localhost${path}`, { method }));
		const notAllowed = await get('/plane/webhook');
		expect(notAllowed.status).toBe(405);
		expect((await get('/plane/webhook', 'PUT')).status).toBe(405);
		const health = await get('/healthz');
		expect(health.status).toBe(200);
		expect(await health.text()).toBe('ok');
		expect((await get('/nope')).status).toBe(404);
		expect((await get('/plane/webhook/')).status).toBe(404);
		expect(logs).toEqual([]);
	});
});

describe('маршруты установки приложения', () => {
	const build = (withConfig: boolean) => {
		const logs: LogEntry[] = [];
		const seen: string[] = [];
		const handler = createHandler({
			webhook: async (req) => {
				seen.push(new URL(req.url).pathname);
				return new Response('ok');
			},
			config: withConfig ? configOf() : undefined,
			log: (e) => logs.push(e),
		});
		return { handler, logs, seen };
	};

	test('GET /plane/setup и /plane/oauth/callback доходят до своих обработчиков', async () => {
		const { handler, logs } = build(true);
		const setup = await handler(new Request('http://x/plane/setup?tenant=acme'));
		expect(setup.status).toBe(302);
		expect(setup.headers.get('location')).toContain('/auth/o/authorize-app/?client_id=');
		const missing = await handler(new Request('http://x/plane/setup?tenant=nobody'));
		expect(missing.status).toBe(404);
		const callback = await handler(
			new Request('http://x/plane/oauth/callback?app_installation_id=inst-1'),
		);
		expect(callback.status).toBe(200);
		expect(await callback.text()).toBe('app_installation_id=inst-1\n');
		expect(logs).toEqual([{ event: 'plane.installed', appInstallationId: 'inst-1' }]);
	});

	test('с config прочие пути не перехватываются: POST /nope — 404, POST /plane/webhook доходит до вебхука', async () => {
		const { handler, logs, seen } = build(true);
		expect((await handler(new Request('http://x/nope', { method: 'POST' }))).status).toBe(404);
		const res = await handler(new Request('http://x/plane/webhook', { method: 'POST' }));
		expect(res.status).toBe(200);
		expect(seen).toEqual(['/plane/webhook']);
		expect(logs).toEqual([]);
	});

	test('не GET → 405; без config маршруты не существуют → 404', async () => {
		const { handler } = build(true);
		for (const path of ['/plane/setup?tenant=acme', '/plane/oauth/callback?app_installation_id=i'])
			expect((await handler(new Request(`http://x${path}`, { method: 'POST' }))).status).toBe(405);
		const bare = build(false).handler;
		for (const path of ['/plane/setup?tenant=acme', '/plane/oauth/callback?app_installation_id=i'])
			expect((await bare(new Request(`http://x${path}`))).status).toBe(404);
	});
});

describe('лог', () => {
	test('log бросает → сбой хука всё равно 500, callback установки — 200', async () => {
		let calls = 0;
		const handler = createHandler({
			webhook: async () => new Response('ok'),
			api: async () => {
				throw new Error('boom');
			},
			config: configOf(),
			log: () => {
				calls++;
				throw new Error('EPIPE');
			},
		});
		const failed = await handler(new Request('http://x/miro/api/projects'));
		expect(failed.status).toBe(500);
		const callback = await handler(
			new Request('http://x/plane/oauth/callback?app_installation_id=inst-1'),
		);
		expect(callback.status).toBe(200);
		expect(calls).toBe(2);
	});

	test('ни одна строка лога не содержит текст из тела доставки', async () => {
		const logs: LogEntry[] = [];
		const handler = createHandler({
			webhook: planeWebhook({
				tenants,
				deliveries: new Store(':memory:').deliveries,
				parse: parsePlaneDelivery,
				accept: () => {},
				log: (e) => logs.push(e),
			}),
			log: (e) => logs.push(e),
		});
		const TEXT = 'ТОП-СЕКРЕТНЫЙ-ТЕКСТ-9137';
		const make = (name: string, edit: (b: any) => void) => edited(name, edit);
		const bodies = [
			make('plane-comment-miro-link', (b) => {
				b.data.comment_html = `<p>${TEXT}</p>`;
				b.data.comment_stripped = TEXT;
			}),
			make(CHANGED, (b) => {
				b.data.name = TEXT;
				b.data.description_html = `<p>${TEXT}</p>`;
				b.data.id = '00000000-0000-4000-8000-0000000000aa';
			}),
			make('plane-issue-link-created', (b) => {
				b.data.name = TEXT;
				b.activity.new_value = `https://x.example/?token=${TEXT}`;
			}),
			make('plane-issue-deleted', (b) => {
				b.activity.old_value = TEXT;
			}),
			// rejected after verification: the text sits in a rejected delivery
			make(CHANGED, (b) => {
				b.data.name = TEXT;
				b.data.sequence_id = TEXT;
			}),
		];
		for (const body of bodies) {
			await handler(post(body, sign(body)));
			await handler(post(body, sign(body))); // duplicate path
			await handler(post(body, 'bad')); // bad signature path
		}
		await handler(post(`${TEXT}{`, null));
		expect(logs.length).toBeGreaterThan(8);
		const kinds = new Set(logs.map((l) => (l.reason as string | undefined) ?? l.event));
		expect([...kinds].sort()).toEqual(
			[
				'bad_payload',
				'bad_signature',
				'plane.accepted',
				'plane.duplicate',
				'unknown_workspace',
			].sort(),
		);
		for (const entry of logs) {
			const line = JSON.stringify(entry);
			expect(line).not.toContain(TEXT);
			expect(line).not.toContain(SECRET);
			expect(line).not.toContain('other-secret');
		}
	});
});

describe('jsonLog', () => {
	test('одна JSON-строка на запись: ts первым, поля записи следом, level сохраняется', () => {
		const lines: string[] = [];
		const log = jsonLog(
			(line) => lines.push(line),
			() => new Date('2026-10-22T12:00:00.000Z'),
		);
		log({ event: 'plane.rejected', level: 'error', reason: 'bad_signature', tenant: 'initech' });
		log({ event: 'plane.accepted', ms: 3, note: undefined });
		expect(lines).toEqual([
			'{"ts":"2026-10-22T12:00:00.000Z","event":"plane.rejected","level":"error","reason":"bad_signature","tenant":"initech"}',
			'{"ts":"2026-10-22T12:00:00.000Z","event":"plane.accepted","ms":3}',
		]);
	});
	test('по умолчанию пишет строку в stdout', () => {
		const written: string[] = [];
		const original = process.stdout.write;
		process.stdout.write = ((chunk: string) => {
			written.push(chunk);
			return true;
		}) as typeof process.stdout.write;
		try {
			jsonLog()({ event: 'x' });
		} finally {
			process.stdout.write = original;
		}
		expect(written).toHaveLength(1);
		expect(written[0]!.endsWith('\n')).toBe(true);
		expect(JSON.parse(written[0]!)).toMatchObject({ event: 'x' });
		expect(Date.now() - Date.parse(JSON.parse(written[0]!).ts)).toBeLessThan(60_000);
	});
});

describe('маршруты Miro', () => {
	type Hooks = Partial<Pick<ServerDeps, 'miroOauth' | 'api' | 'web'>>;
	const build = (hooks: Hooks) => {
		const logs: LogEntry[] = [];
		const handler = createHandler({
			webhook: async () => new Response('ok'),
			log: (e) => logs.push(e),
			...hooks,
		});
		return { handler, logs };
	};
	const get = (handler: (req: Request) => Promise<Response>, path: string, method = 'GET') =>
		handler(new Request(`http://x${path}`, { method }));
	const OAUTH = ['/miro/setup?tenant=acme', '/miro/oauth/callback?code=c'];
	const WEB = ['/miro/app', '/miro/panel', '/miro/card', '/miro/assets/panel.js'];

	test('без хуков все пути Miro — 404', async () => {
		const { handler, logs } = build({});
		for (const path of [...OAUTH, ...WEB, '/miro/api/projects', '/miro/api/search?q=x'])
			expect((await get(handler, path)).status, path).toBe(404);
		expect(logs).toEqual([]);
	});

	test('miroOauth получает запрос и URL setup и callback; ответ хука возвращается как есть', async () => {
		const seen: string[] = [];
		const { handler } = build({
			miroOauth: async (req, url) => {
				seen.push(`${req.method} ${url.pathname}${url.search}`);
				return new Response('oauth', { status: 302, headers: { location: '/somewhere' } });
			},
		});
		for (const path of OAUTH) {
			const res = await get(handler, path);
			expect(res.status).toBe(302);
			expect(res.headers.get('location')).toBe('/somewhere');
		}
		expect(seen).toEqual(['GET /miro/setup?tenant=acme', 'GET /miro/oauth/callback?code=c']);
		// other /miro/ paths do not reach it
		expect((await get(handler, '/miro/oauthx')).status).toBe(404);
		expect(seen).toHaveLength(2);
	});

	test('createHandler с miroOauthHandler: setup — 302, callback — токен, другой метод — 405', async () => {
		const config = configOf();
		const store = new Store(':memory:');
		const fetched: string[] = [];
		const { handler } = build({
			miroOauth: miroOauthHandler({
				config,
				store,
				log: () => {},
				fetch: async (url) => {
					fetched.push(url);
					return Response.json({
						access_token: 'at-1',
						team_id: '3458764500000000001',
						user_id: '42',
					});
				},
			}),
		});
		const setupRes = await get(handler, '/miro/setup?tenant=acme');
		expect(setupRes.status).toBe(302);
		const state = new URL(setupRes.headers.get('location')!).searchParams.get('state')!;
		const done = await get(
			handler,
			`/miro/oauth/callback?code=c1&state=${encodeURIComponent(state)}`,
		);
		expect(done.status).toBe(302);
		expect(done.headers.get('location')).toBe(
			`https://miro.com/app-install-completed/?client_id=${config.miro.clientId}&team_id=3458764500000000001`,
		);
		expect(store.getMiroToken('3458764500000000001')).toBe('at-1');
		expect((await get(handler, '/miro/oauth/callback?code=c1', 'POST')).status).toBe(405);
		expect(fetched.length).toBe(1);
	});

	test('api получает все методы под /miro/api/, и только их', async () => {
		const seen: string[] = [];
		const { handler } = build({
			api: async (req, url) => {
				seen.push(`${req.method} ${url.pathname}`);
				return Response.json({ ok: true });
			},
		});
		expect(await (await get(handler, '/miro/api/projects')).json()).toEqual({ ok: true });
		await get(handler, '/miro/api/convert', 'POST');
		await get(handler, '/miro/api/bind', 'POST');
		expect(seen).toEqual([
			'GET /miro/api/projects',
			'POST /miro/api/convert',
			'POST /miro/api/bind',
		]);
		for (const path of ['/miro/api', '/miro/apix/projects', '/miro/app/api/x'])
			expect((await get(handler, path)).status, path).toBe(404);
		expect(seen).toHaveLength(3);
	});

	test('createHandler с createApi: JWT в заголовке → JSON, без него → 401 и ни одного вызова Plane', async () => {
		const w = world();
		const { handler } = build({ api: w.api });
		const ok = await handler(
			new Request('http://x/miro/api/projects', { headers: { authorization: `Bearer ${jwt()}` } }),
		);
		expect(ok.status).toBe(200);
		expect(ok.headers.get('content-type')).toBe('application/json; charset=utf-8');
		expect(((await ok.json()) as { projects: { id: string }[] }).projects.map((p) => p.id)).toEqual(
			['p1'],
		);
		const calls = w.plane.calls.length;
		const denied = await handler(new Request('http://x/miro/api/projects'));
		expect([denied.status, await denied.json()]).toEqual([401, { error: 'unauthorized' }]);
		expect(w.plane.calls).toHaveLength(calls);
		const post = await handler(
			new Request('http://x/miro/api/convert', { method: 'POST', body: '{}' }),
		);
		expect(post.status).toBe(401);
		expect(w.miro.calls).toEqual([]);
	});

	test('web: страница из хука; null → 404; не GET → 405 без вызова хука', async () => {
		const seen: string[] = [];
		const { handler } = build({
			web: (url) => {
				seen.push(url.pathname);
				return url.pathname === '/miro/assets/panel.js' ? null : new Response('page');
			},
		});
		for (const path of ['/miro/app', '/miro/panel', '/miro/card']) {
			const res = await get(handler, path);
			expect([res.status, await res.text()]).toEqual([200, 'page']);
		}
		expect((await get(handler, '/miro/assets/panel.js')).status).toBe(404);
		expect((await get(handler, '/miro/assets/other.js')).status).toBe(200);
		expect(seen).toEqual([
			'/miro/app',
			'/miro/panel',
			'/miro/card',
			'/miro/assets/panel.js',
			'/miro/assets/other.js',
		]);
		seen.length = 0;
		expect((await get(handler, '/miro/app', 'POST')).status).toBe(405);
		expect(seen).toEqual([]);
		expect((await get(handler, '/miro/panels')).status).toBe(404);
		expect((await get(handler, '/miro/assets')).status).toBe(404);
	});

	test('хук бросает → 500 без текста ошибки, в логе http.failed с маршрутом', async () => {
		const boom = () => {
			throw new Error('SECRET-ERROR-TEXT');
		};
		const { handler, logs } = build({
			miroOauth: async () => boom(),
			api: async () => boom(),
			web: boom,
		});
		for (const [path, route] of [
			['/miro/setup?tenant=acme', 'miro_oauth'],
			['/miro/api/projects', 'api'],
			['/miro/app', 'web'],
		] as const) {
			logs.length = 0;
			const res = await get(handler, path);
			expect(res.status).toBe(500);
			expect(await res.text()).toBe('internal error');
			expect(logs).toEqual([{ event: 'http.failed', level: 'error', route, reason: 'internal' }]);
		}
	});

	test('вебхук и healthz не зависят от хуков Miro', async () => {
		const { handler } = build({
			api: async () => new Response('api'),
			web: () => new Response('web'),
		});
		expect(await (await get(handler, '/healthz')).text()).toBe('ok');
		expect((await get(handler, '/plane/webhook')).status).toBe(405);
	});
});
