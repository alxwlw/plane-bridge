import { createHmac } from 'node:crypto';

import { planeWebhook } from '@alxwlw/plane-app/webhook';
import { jsonLog, type LogEntry } from '@alxwlw/plane-kit/log';
import { describe, expect, test } from 'bun:test';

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
		const handler = createHandler({
			webhook: async () => new Response('ok'),
			config: withConfig ? configOf() : undefined,
			log: (e) => logs.push(e),
		});
		return { handler, logs };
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
	test('log бросает → сбой interactions всё равно 500, callback установки — 200', async () => {
		let calls = 0;
		const handler = createHandler({
			webhook: async () => new Response('ok'),
			interactions: async () => {
				throw new Error('boom');
			},
			config: configOf(),
			log: () => {
				calls++;
				throw new Error('EPIPE');
			},
		});
		const failed = await handler(new Request('http://x/discord/interactions', { method: 'POST' }));
		expect(failed.status).toBe(500);
		const callback = await handler(
			new Request('http://x/plane/oauth/callback?app_installation_id=inst-1'),
		);
		expect(callback.status).toBe(200);
		expect(calls).toBe(2);
	});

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
		const handler = createHandler({ webhook, log });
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
