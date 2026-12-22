// Adapted from apps/plane-miro/test/server-plane.test.ts: the routes and the log; the intake is tested in plane-app.
import { createHmac } from 'node:crypto';

import { planeWebhook } from '@alxwlw/plane-app/webhook';
import type { LogEntry } from '@alxwlw/plane-kit/log';
import { describe, expect, test } from 'bun:test';

import { type Config, PLANE_SCOPES, type TenantConfig } from '../src/config.ts';
import { parsePlaneDelivery } from '../src/plane/webhook.ts';
import { createHandler, type ServerDeps } from '../src/server.ts';
import { Store } from '../src/store.ts';
import { fixture } from './fixtures.ts';

const WORKSPACE = '00000000-0000-4000-8000-000000000002';
const SECRET = 'test-secret';
const tenant = (id: string, workspaceId: string, webhookSecret: string): TenantConfig => ({
	id,
	workspaceSlug: 'example-ws',
	workspaceId,
	clientId: 'client&id',
	installationId: 'inst',
	planeSecret: 'plane-secret',
	webhookSecret,
	readKey: 'read-key',
	agentKey: 'agent-key',
	locale: 'ru',
	areaPrefix: 'код:',
});
const config = (): Config => ({
	planeUrl: 'https://plane.example.com',
	planeWebUrl: 'https://plane.example.com',
	publicUrl: 'https://plane-graph.example.com',
	dbPath: ':memory:',
	port: 8080,
	tenants: new Map([
		['initech', tenant('initech', WORKSPACE, SECRET)],
		['other', tenant('other', '00000000-0000-4000-8000-0000000000ff', 'other-secret')],
	]),
});

/** The server over a stand-in intake that records what reaches it. */
function setup(over: Partial<ServerDeps> = {}) {
	const seen: Request[] = [];
	const answer = new Response('from the intake', { status: 202 });
	const logs: LogEntry[] = [];
	const handler = createHandler({
		config: config(),
		store: new Store(':memory:'),
		webhook: async (req) => {
			seen.push(req);
			return answer;
		},
		log: (e) => logs.push(e),
		now: () => 1_000,
		assets: new Map(),
		acceptRun: async () => true,
		...over,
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
const TOUCH = 'plane-relation-created';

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
		expect((await get('/plane/webhook')).status).toBe(405);
		expect((await get('/plane/webhook', 'PUT')).status).toBe(405);
		const health = await get('/healthz');
		expect(health.status).toBe(200);
		expect(await health.text()).toBe('ok');
		const nope = await get('/nope');
		expect(nope.status).toBe(404);
		expect(nope.headers.get('content-type')).toBe('text/plain; charset=utf-8');
		expect(nope.headers.get('x-content-type-options')).toBe('nosniff');
		expect((await get('/plane/webhook/')).status).toBe(404);
		expect(logs).toEqual([]);
	});
});

describe('маршруты установки приложения', () => {
	test('GET /plane/setup ведёт на экран согласия со всеми скоупами; чужой тенант — 404', async () => {
		const { handler } = setup();
		const res = await handler(new Request('http://x/plane/setup?tenant=initech'));
		expect(res.status).toBe(302);
		const location = new URL(res.headers.get('location')!);
		expect(location.origin + location.pathname).toBe(
			'https://plane.example.com/auth/o/authorize-app/',
		);
		expect(location.searchParams.get('client_id')).toBe('client&id');
		expect(location.searchParams.get('redirect_uri')).toBe(
			'https://plane-graph.example.com/plane/oauth/callback',
		);
		expect(location.searchParams.get('scope')).toBe(PLANE_SCOPES.join(' '));
		expect((await handler(new Request('http://x/plane/setup?tenant=nobody'))).status).toBe(404);
		expect((await handler(new Request('http://x/plane/setup'))).status).toBe(404);
	});

	test('GET /plane/oauth/callback называет installation id и пишет plane.installed', async () => {
		const { handler, logs } = setup();
		const res = await handler(
			new Request('http://x/plane/oauth/callback?app_installation_id=inst-1'),
		);
		expect(res.status).toBe(200);
		expect(await res.text()).toBe('app_installation_id=inst-1\n');
		expect(logs).toEqual([{ event: 'plane.installed', appInstallationId: 'inst-1' }]);
		const missing = await handler(new Request('http://x/plane/oauth/callback'));
		expect(missing.status).toBe(400);
	});

	test('не GET → 405', async () => {
		const { handler } = setup();
		for (const path of [
			'/plane/setup?tenant=initech',
			'/plane/oauth/callback?app_installation_id=i',
		])
			expect((await handler(new Request(`http://x${path}`, { method: 'POST' }))).status).toBe(405);
	});
});

describe('лог', () => {
	test('log бросает → сбой маршрута всё равно 500, callback установки — 200', async () => {
		let calls = 0;
		const store = new Store(':memory:');
		store.copy = () => {
			throw new Error('boom');
		};
		const { handler } = setup({
			store,
			log: () => {
				calls++;
				throw new Error('EPIPE');
			},
		});
		const failed = await handler(new Request('http://x/t/initech/graph.json?k=read-key'));
		expect(failed.status).toBe(500);
		const callback = await handler(
			new Request('http://x/plane/oauth/callback?app_installation_id=inst-1'),
		);
		expect(callback.status).toBe(200);
		expect(calls).toBe(2);
	});

	test('ни одна строка лога не содержит текст, имена, почту автора и секреты из доставки', async () => {
		const logs: LogEntry[] = [];
		const { handler } = setup({
			webhook: planeWebhook({
				tenants: config().tenants.values(),
				deliveries: new Store(':memory:').deliveries,
				parse: parsePlaneDelivery,
				accept: () => {},
				log: (e) => logs.push(e),
			}),
			log: (e) => logs.push(e),
		});
		const TEXT = 'ТОП-СЕКРЕТНЫЙ-ТЕКСТ-9137';
		const EMAIL = 'secret.author@example.org';
		const bodies = [
			edited(TOUCH, (b) => {
				b.data.name = TEXT;
				b.data.description_html = `<p>${TEXT}</p>`;
				b.activity.actor.email = EMAIL;
				b.activity.actor.display_name = TEXT;
				b.activity.old_value = TEXT;
				b.activity.new_value = TEXT;
			}),
			edited('plane-relation-deleted', (b) => {
				b.activity.old_value = TEXT;
				b.activity.actor.email = EMAIL;
			}),
			edited('plane-issue-deleted', (b) => {
				b.activity.actor.email = EMAIL;
				b.activity.actor.first_name = TEXT;
			}),
			// rejected after verification: the text sits in a rejected delivery
			edited(TOUCH, (b) => {
				b.data.name = TEXT;
				b.activity.actor.email = EMAIL;
				delete b.data.project;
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
			expect(line).not.toContain(EMAIL);
			expect(line).not.toContain(SECRET);
			expect(line).not.toContain('other-secret');
		}
	});
});
