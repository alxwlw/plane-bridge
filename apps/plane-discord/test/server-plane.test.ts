import { createHmac } from 'node:crypto';

import { planeWebhook } from '@alxwlw/plane-app/webhook';
import type { LogEntry } from '@alxwlw/plane-kit/log';
import { describe, expect, test } from 'bun:test';

import { PLANE_SCOPES } from '../src/config.ts';
import { parsePlaneDelivery } from '../src/plane/webhook.ts';
import { createHandler } from '../src/server.ts';
import { Store } from '../src/store.ts';
import { configOf } from './config-fixture.ts';
import { fixture } from './fixtures.ts';

const WORKSPACE = '00000000-0000-4000-8000-000000000002';
const SECRET = 'test-secret';
const tenants = [
	{ id: 'initech', workspaceId: WORKSPACE, webhookSecret: SECRET },
	{ id: 'other', workspaceId: 'other-ws', webhookSecret: 'other-secret' },
];

/** The server over a stand-in intake that records what reaches it. */
function setup() {
	const seen: Request[] = [];
	const logs: LogEntry[] = [];
	const answer = new Response('from the intake', { status: 202 });
	const handler = createHandler({
		webhook: async (req) => {
			seen.push(req);
			return answer;
		},
		interactions: async () => new Response('unused'),
		config: configOf(),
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

describe('прочие маршруты', () => {
	test('POST /plane/webhook уходит в webhook, его ответ возвращается как есть; GET до него не доходит', async () => {
		const { handler, seen, answer, logs } = setup();
		const req = post('{}', null);
		expect(await handler(req)).toBe(answer);
		expect(seen).toEqual([req]);
		expect(seen[0]).toBe(req);
		expect((await handler(new Request(URL_))).status).toBe(405);
		expect(seen).toHaveLength(1);
		expect(logs).toEqual([]);
	});

	test('GET /plane/webhook → 405; /nope → 404', async () => {
		const { handler, logs } = setup();
		const get = (path: string, method = 'GET') =>
			handler(new Request(`http://localhost${path}`, { method }));
		const notAllowed = await get('/plane/webhook');
		expect(notAllowed.status).toBe(405);
		expect((await get('/plane/webhook', 'PUT')).status).toBe(405);
		expect((await get('/nope')).status).toBe(404);
		expect((await get('/plane/webhook/')).status).toBe(404);
		expect(logs).toEqual([]);
	});
});

describe('маршруты установки приложения', () => {
	const build = () => {
		const logs: LogEntry[] = [];
		const handler = createHandler({
			webhook: async () => new Response('ok'),
			interactions: async () => new Response('unused'),
			config: configOf(),
			log: (e) => logs.push(e),
		});
		return { handler, logs };
	};

	test('GET /plane/setup и /plane/oauth/callback доходят до своих обработчиков', async () => {
		const { handler, logs } = build();
		const setup = await handler(new Request('http://x/plane/setup?tenant=acme'));
		expect(setup.status).toBe(302);
		const location = new URL(setup.headers.get('location')!);
		expect(location.origin + location.pathname).toBe(
			'https://plane.example.com/auth/o/authorize-app/',
		);
		expect(location.searchParams.get('client_id')).toBe('client&id');
		expect(location.searchParams.get('redirect_uri')).toBe(
			'https://plane-discord.example.com/plane/oauth/callback',
		);
		expect(location.searchParams.get('scope')).toBe(PLANE_SCOPES.join(' '));
		const missing = await handler(new Request('http://x/plane/setup?tenant=nobody'));
		expect(missing.status).toBe(404);
		const callback = await handler(
			new Request('http://x/plane/oauth/callback?app_installation_id=inst-1'),
		);
		expect(callback.status).toBe(200);
		expect(await callback.text()).toBe('app_installation_id=inst-1\n');
		expect(logs).toEqual([{ event: 'plane.installed', appInstallationId: 'inst-1' }]);
	});

	test('/plane/setup просит скоупы того тенанта, что назван в запросе', async () => {
		const config = configOf();
		const [acme] = config.tenants;
		const triaged = {
			...acme!,
			id: 'triaged',
			createIn: 'intake' as const,
			auth: { ...acme!.auth, clientId: 'triaged-client' },
		};
		const handler = createHandler({
			webhook: async () => new Response('ok'),
			interactions: async () => new Response('unused'),
			config: { ...config, tenants: [acme!, triaged] },
			log: () => {},
		});
		const asked = async (tenant: string) => {
			const res = await handler(new Request(`http://x/plane/setup?tenant=${tenant}`));
			const url = new URL(res.headers.get('location')!);
			return [url.searchParams.get('client_id'), url.searchParams.get('scope')];
		};
		expect(await asked('acme')).toEqual(['client&id', PLANE_SCOPES.join(' ')]);
		expect(await asked('triaged')).toEqual([
			'triaged-client',
			`${PLANE_SCOPES.join(' ')} projects.intakes:read projects.intakes:write`,
		]);
	});

	test('не GET → 405', async () => {
		const { handler } = build();
		for (const path of ['/plane/setup?tenant=acme', '/plane/oauth/callback?app_installation_id=i'])
			expect((await handler(new Request(`http://x${path}`, { method: 'POST' }))).status).toBe(405);
	});
});

describe('лог', () => {
	test('ни одна строка лога не содержит текст из тела доставки', async () => {
		const logs: LogEntry[] = [];
		const log = (entry: LogEntry) => logs.push(entry);
		const store = new Store(':memory:');
		const webhook = planeWebhook({
			tenants,
			deliveries: store.deliveries,
			parse: parsePlaneDelivery,
			accept: () => {},
			log,
		});
		const handler = createHandler({
			webhook,
			interactions: async () => new Response('unused'),
			config: configOf(),
			log,
		});
		const TEXT = 'ТОП-СЕКРЕТНЫЙ-ТЕКСТ-9137';
		const make = (name: string, edit: (b: any) => void) => edited(name, edit);
		const bodies = [
			make('plane-app-comment-mentions', (b) => {
				b.data.comment_html = `<p>${TEXT}</p>`;
				b.data.comment_stripped = TEXT;
			}),
			make('plane-app-workitem-created', (b) => {
				b.data.name = TEXT;
				b.data.description_html = `<p>${TEXT}</p>`;
				b.data.id = '00000000-0000-4000-8000-0000000000aa';
			}),
			make('plane-app-workitem-state-done', (b) => {
				b.data.name = TEXT;
				b.activity.field = 'description_html';
				b.activity.old_value = `<p>${TEXT}</p>`;
			}),
			// rejected after verification: the text sits in a rejected delivery
			make('plane-app-workitem-created', (b) => {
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
