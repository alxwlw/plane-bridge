// Adapted from apps/plane-miro/test/index.test.ts.
import { createHmac } from 'node:crypto';
import {
	appendFileSync,
	cpSync,
	existsSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';

import type { LogEntry } from '@alxwlw/plane-kit/log';
import { SerialQueue } from '@alxwlw/plane-kit/queue';
import type { Service } from '@alxwlw/plane-kit/service';
import { afterEach, describe, expect, jest, spyOn, test } from 'bun:test';

import { PLANE_SCOPES } from '../src/config.ts';
import type { CopyView } from '../src/contract.ts';
import { type ServiceOptions, startService } from '../src/index.ts';
import { Store } from '../src/store.ts';
import { copyOf, idOf } from './copy-builder.ts';
import { FakePlane } from './fake-plane.ts';
import { fixture } from './fixtures.ts';

const WORKSPACE = '00000000-0000-4000-8000-000000000002';
const WEBHOOK_SECRET = 'acme-webhook-secret';
const READ_KEY = 'acme-read-key';
const AGENT_KEY = 'acme-agent-key';
const PLANE_SECRET = 'acme-plane-secret';
const TENANTS = JSON.stringify({
	tenants: [
		{
			id: 'acme',
			workspaceSlug: 'example-ws',
			workspaceId: WORKSPACE,
			clientId: 'example-client-id',
			installationId: 'inst-1',
			locale: 'ru',
			areaPrefix: 'код:',
		},
	],
});
const T0 = Date.parse('2026-11-01T10:00:00.000Z');
const MIN = 60_000;
const DAY = 24 * 60 * MIN;

const dirs: string[] = [];
const running: Service[] = [];
afterEach(async () => {
	for (const service of running.splice(0)) await service.stop();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A second tenant beside `acme`, with a workspace and secrets of its own. */
function addBeta(w: { options: ServiceOptions; env: Record<string, string> }): void {
	const acme = JSON.parse(TENANTS).tenants[0];
	const beta = {
		...acme,
		id: 'beta',
		workspaceSlug: 'second-ws',
		workspaceId: '00000000-0000-4000-8000-000000000003',
	};
	w.options.readFile = () => JSON.stringify({ tenants: [acme, beta] });
	Object.assign(w.env, {
		PLANE_GRAPH_BETA_PLANE_SECRET: 'beta-plane-secret',
		PLANE_GRAPH_BETA_WEBHOOK_SECRET: 'beta-webhook-secret',
		PLANE_GRAPH_BETA_READ_KEY: 'beta-read-key',
		PLANE_GRAPH_BETA_AGENT_KEY: 'beta-agent-key',
	});
}

/** Plane in memory with the content of a copy; relations are reported from both ends, like Plane does. */
function seed(plane: FakePlane, view: CopyView): void {
	plane.projects = structuredClone(view.projects);
	plane.states = structuredClone(view.states);
	plane.labels = structuredClone(view.labels);
	plane.modules = structuredClone(view.modules);
	plane.items = new Map(view.items.map((i) => [i.id, structuredClone(i)]));
	for (const e of view.edges) {
		for (const id of [e.from, e.to])
			plane.relations.set(id, [...(plane.relations.get(id) ?? []), e]);
	}
}

type Timer = { fire: () => void; ms: number; cancelled: boolean; fired: boolean };

/** One tenant on FakePlane; the clock, the reconcile timers and the periodic ticks are driven by hand. */
function world(withRelation = false) {
	const plane = new FakePlane();
	seed(
		plane,
		copyOf({
			tasks: [{ key: 'ABC-1' }, { key: 'ABC-2' }, { key: 'ABC-3' }],
			edges: withRelation ? [['ABC-1', 'blocks', 'ABC-2']] : [['ABC-1', 'relates', 'ABC-3']],
		}),
	);
	const dir = mkdtempSync(join(tmpdir(), 'plane-graph-index-'));
	dirs.push(dir);
	const dbPath = join(dir, 'graph.sqlite');
	const clock = { ms: T0 };
	const lines: string[] = [];
	const timers: Timer[] = [];
	const ticks: Array<{ tick: () => void; ms: number }> = [];
	const options: ServiceOptions = {
		listenPort: 0,
		readFile: () => TENANTS,
		write: (line) => lines.push(line),
		now: () => clock.ms,
		plane: () => plane,
		after: (fire, ms) => {
			const timer: Timer = { fire: () => {}, ms, cancelled: false, fired: false };
			timer.fire = () => {
				timer.fired = true;
				fire();
			};
			timers.push(timer);
			return () => {
				timer.cancelled = true;
			};
		},
		every: (tick, ms) => {
			ticks.push({ tick, ms });
			return () => {};
		},
	};
	const env: Record<string, string> = {
		PLANE_GRAPH_PLANE_URL: 'https://plane.example.com',
		PLANE_GRAPH_PUBLIC_URL: 'https://plane-graph.example.com',
		PLANE_GRAPH_DB: dbPath,
		PLANE_GRAPH_ACME_PLANE_SECRET: PLANE_SECRET,
		PLANE_GRAPH_ACME_WEBHOOK_SECRET: WEBHOOK_SECRET,
		PLANE_GRAPH_ACME_READ_KEY: READ_KEY,
		PLANE_GRAPH_ACME_AGENT_KEY: AGENT_KEY,
	};
	const entries = (): LogEntry[] => lines.map((l) => JSON.parse(l) as LogEntry);
	/** The reconcile timer that is armed now (not cancelled, not fired). */
	const armed = (): Timer[] => timers.filter((t) => !t.cancelled && !t.fired);
	const tickOf = (ms: number) => ticks.find((t) => t.ms === ms)?.tick as () => void;
	return { plane, dbPath, clock, lines, entries, timers, armed, ticks, tickOf, options, env };
}

async function start(w = world()) {
	const service = await startService(w.env, w.options);
	running.push(service);
	await service.idle();
	const url = (path: string) => `http://127.0.0.1:${service.port}${path}`;
	const graph = async () =>
		(await (await fetch(url(`/t/acme/graph.json?k=${READ_KEY}`))).json()) as {
			items: Array<{ key: string; closed: boolean }>;
		};
	return { w, service, url, graph };
}

const sign = (raw: string) => createHmac('sha256', WEBHOOK_SECRET).update(raw).digest('hex');
/** The state-change delivery of the probe, re-signed with the tenant's secret and aimed at `key`. */
function delivery(key: string, activityAt: string): RequestInit {
	const body = structuredClone(fixture('plane-issue-state').body) as any;
	body.data.id = idOf(key);
	body.data.project = 'project:ABC';
	body.data.last_activity_at = activityAt;
	const raw = JSON.stringify(body);
	return {
		method: 'POST',
		body: raw,
		headers: { 'x-plane-event': 'issue', 'x-plane-signature': sign(raw) },
	};
}
/** Lets pending microtasks and I/O callbacks run; no wall-clock wait. */
const flush = async () => {
	for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};
const count = (plane: FakePlane, method: string) => plane.calls.filter((c) => c === method).length;

describe('startService', () => {
	test('старт: /healthz → ok, строка listening с id тенантов, без секретов', async () => {
		const { w, url, service } = await start();
		const res = await fetch(url('/healthz'));
		expect(res.status).toBe(200);
		expect(await res.text()).toBe('ok');
		expect(w.entries().find((e) => e.event === 'listening')).toEqual({
			ts: expect.any(String),
			event: 'listening',
			port: service.port,
			tenants: [{ id: 'acme', locale: 'ru', areaPrefix: 'код:' }],
		});
		for (const secret of [WEBHOOK_SECRET, PLANE_SECRET, READ_KEY, AGENT_KEY, WORKSPACE])
			expect(w.lines.join('\n')).not.toContain(secret);
	});

	test('every Plane request of the real runtime goes to PLANE_URL when PLANE_WEB_URL is set', async () => {
		const urls: string[] = [];
		const w = world();
		w.options.plane = undefined;
		w.options.fetch = async (input) => {
			urls.push(String(input));
			if (String(input).endsWith('/auth/o/token/'))
				return new Response(JSON.stringify({ access_token: 't', expires_in: 3600 }));
			return new Response(JSON.stringify({ results: [], next_page_results: false }));
		};
		w.env.PLANE_GRAPH_PLANE_URL = 'https://api.example.com';
		w.env.PLANE_GRAPH_PLANE_WEB_URL = 'https://app.example.com';
		await start(w);
		expect(urls.length).toBeGreaterThan(1);
		expect(urls.filter((u) => !u.startsWith('https://api.example.com/'))).toEqual([]);
	});

	test('the listening line carries the locale and area prefix of an en tenant', async () => {
		const w = world();
		const en = JSON.stringify({
			tenants: [{ ...JSON.parse(TENANTS).tenants[0], locale: 'en', areaPrefix: 'area:' }],
		});
		const { service } = await start({ ...w, options: { ...w.options, readFile: () => en } });
		expect(w.entries().find((e) => e.event === 'listening')).toMatchObject({
			port: service.port,
			tenants: [{ id: 'acme', locale: 'en', areaPrefix: 'area:' }],
		});
	});

	test('старт сверяет копию и отдаёт граф', async () => {
		const { graph, w } = await start();
		expect((await graph()).items.map((i) => i.key).sort()).toEqual(['ABC-1', 'ABC-3']);
		expect(w.entries().find((e) => e.event === 'sync.done')).toMatchObject({
			tenant: 'acme',
			items: 3,
			edges: 1,
		});
	});

	test('подписанная доставка обновляет граф', async () => {
		const { w, url, graph, service } = await start(world(true));
		expect((await graph()).items.find((i) => i.key === 'ABC-1')?.closed).toBe(false);
		const item = w.plane.items.get(idOf('ABC-1'))!;
		item.stateId = 'state:ABC:completed';
		const res = await fetch(url('/plane/webhook'), delivery('ABC-1', '2026-11-01T10:05:00.000Z'));
		expect(res.status).toBe(200);
		await service.idle();
		expect((await graph()).items.find((i) => i.key === 'ABC-1')?.closed).toBe(true);
	});

	test('проход агента подтверждает метку', async () => {
		const { w, url, service } = await start(world(true));
		const reader = new Store(w.dbPath);
		expect(reader.marks('acme')).toEqual([]);
		const run = {
			runId: 'run-1',
			kind: 'batch',
			startedAt: '2026-11-01T09:00:00.000Z',
			finishedAt: '2026-11-01T09:30:00.000Z',
			relationsAdded: [{ fromId: idOf('ABC-1'), toId: idOf('ABC-2') }],
			labelsAdded: [],
			skipped: 0,
			costUsd: null,
		};
		const res = await fetch(url('/t/acme/agent-runs'), {
			method: 'POST',
			body: JSON.stringify(run),
			headers: { authorization: `Bearer ${AGENT_KEY}` },
		});
		expect(res.status).toBe(201);
		await service.idle();
		expect(reader.marks('acme')).toEqual([
			{
				kind: 'relation',
				fromId: idOf('ABC-1'),
				toId: idOf('ABC-2'),
				runId: 'run-1',
				addedAt: expect.any(String),
				confirmedAt: new Date(T0).toISOString(),
				rejectedAt: null,
			},
		]);
		reader.close();
	});

	test('доставка для чужого тенанта в очередь не попадает', async () => {
		const { w, url, service } = await start();
		const before = w.plane.calls.length;
		const body = structuredClone(fixture('plane-issue-state').body) as any;
		body.workspace_id = '00000000-0000-4000-8000-0000000000ff';
		const raw = JSON.stringify(body);
		await fetch(url('/plane/webhook'), {
			method: 'POST',
			body: raw,
			headers: { 'x-plane-signature': sign(raw) },
		});
		await service.idle();
		expect(w.plane.calls.length).toBe(before);
		expect(w.entries().find((e) => e.event === 'plane.rejected')).toMatchObject({
			reason: 'unknown_workspace',
		});
	});
});

describe('клиент Plane', () => {
	test('без подмены: токен бота по учётным данным тенанта, чтение воркспейса с этим токеном', async () => {
		const w = world();
		const calls: Array<{ url: string; init: RequestInit }> = [];
		w.options.plane = undefined;
		w.options.fetch = async (input, init) => {
			calls.push({ url: input, init });
			return input.endsWith('/auth/o/token/')
				? Response.json({ access_token: 'bot-token', expires_in: 3600 })
				: Response.json({ results: [], next_page_results: false });
		};
		await start(w);
		const [token, read] = calls;
		expect(token?.url).toBe('https://plane.example.com/auth/o/token/');
		expect(token?.init.headers).toMatchObject({
			Authorization: `Basic ${Buffer.from(`example-client-id:${PLANE_SECRET}`).toString('base64')}`,
		});
		const form = new URLSearchParams(token?.init.body as string);
		expect(form.get('app_installation_id')).toBe('inst-1');
		expect(form.get('scope')).toBe(PLANE_SCOPES.join(' '));
		expect(read?.url).toStartWith(
			'https://plane.example.com/api/v1/workspaces/example-ws/projects/',
		);
		expect(read?.init.headers).toMatchObject({ Authorization: 'Bearer bot-token' });
	});

	test('срок токена считается по часам сервиса: после него — новый токен', async () => {
		const w = world();
		let tokens = 0;
		w.options.plane = undefined;
		w.options.fetch = async (input) => {
			if (!input.endsWith('/auth/o/token/'))
				return Response.json({ results: [], next_page_results: false });
			tokens++;
			return Response.json({ access_token: 'bot-token', expires_in: 3600 });
		};
		const { service } = await start(w);
		expect(tokens).toBe(1);
		w.clock.ms += 2 * 3_600_000;
		w.armed()[0]?.fire();
		await service.idle();
		expect(tokens).toBe(2);
	});

	// A window of 50 requests a minute would hold the 51st for a minute, past the 5 s limit of a test.
	test('пределы graph доходят до транспорта: 200 страниц без ожидания окна', async () => {
		const w = world();
		let n = 0;
		const reads: string[] = [];
		w.options.plane = undefined;
		w.options.fetch = async (input) => {
			if (input.endsWith('/auth/o/token/'))
				return Response.json({ access_token: 'bot-token', expires_in: 3600 });
			reads.push(new URL(input).pathname);
			return Response.json({ results: [], next_page_results: true, next_cursor: `100:${++n}:0` });
		};
		await start(w);
		expect(reads).toHaveLength(200);
		expect(new Set(reads)).toEqual(new Set(['/api/v1/workspaces/example-ws/projects/']));
		expect(w.entries().find((e) => e.event === 'sync.failed')).toMatchObject({
			error: 'Plane GET /projects/: more than 200 pages',
		});
	});

	test('лимит бота: 300 запросов в минуту', async () => {
		const w = world();
		let n = 0;
		w.options.plane = undefined;
		w.options.drainMs = 0;
		w.options.fetch = async (input) => {
			if (input.endsWith('/auth/o/token/'))
				return Response.json({ access_token: 'bot-token', expires_in: 3600 });
			return Response.json({ results: [], next_page_results: true, next_cursor: `100:${++n}:0` });
		};
		// The window sleeps with Bun.sleep: caught here, so no timer of a minute outlives the test.
		const sleep = spyOn(Bun, 'sleep').mockImplementation(() => new Promise<void>(() => {}));
		try {
			await start(w);
			expect(n).toBe(200);
			// The retry of the failed reconcile: 100 more requests fit the window, the 301st waits.
			w.armed()[0]?.fire();
			for (let i = 0; i < 1000 && sleep.mock.calls.length === 0; i++) await flush();
			expect(n).toBe(300);
			const waits = sleep.mock.calls[0]?.[0] as number;
			expect(waits).toBeGreaterThan(55_000);
			expect(waits).toBeLessThanOrEqual(60_000);
		} finally {
			sleep.mockRestore();
		}
	});

	test('у каждого тенанта своё окно запросов', async () => {
		const w = world();
		addBeta(w);
		const reads: Record<string, number> = {};
		let n = 0;
		w.options.plane = undefined;
		w.options.drainMs = 0;
		w.options.fetch = async (input) => {
			if (input.endsWith('/auth/o/token/'))
				return Response.json({ access_token: 'bot-token', expires_in: 3600 });
			const slug = new URL(input).pathname.split('/')[4] as string;
			reads[slug] = (reads[slug] ?? 0) + 1;
			return Response.json({ results: [], next_page_results: true, next_cursor: `100:${++n}:0` });
		};
		// The window sleeps with Bun.sleep: caught here, so a shared window shows as a call and nothing hangs.
		const sleep = spyOn(Bun, 'sleep').mockImplementation(() => new Promise<void>(() => {}));
		try {
			const service = await startService(w.env, w.options);
			running.push(service);
			let idle = false;
			void service.idle().then(() => {
				idle = true;
			});
			for (let i = 0; i < 1000 && !idle && sleep.mock.calls.length === 0; i++) await flush();
			expect(sleep).not.toHaveBeenCalled();
			expect(reads).toEqual({ 'example-ws': 200, 'second-ws': 200 });
		} finally {
			sleep.mockRestore();
		}
	});
});

describe('сверка по таймеру', () => {
	test('после удачной сверки следующая — в 03:00 UTC', async () => {
		const { w } = await start();
		const [timer, ...rest] = w.armed();
		expect(rest).toEqual([]);
		expect(timer?.ms).toBe(Date.parse('2026-11-02T03:00:00.000Z') - T0);
	});

	test('сверка упала — следующая через 10 минут', async () => {
		const w = world();
		w.plane.failNext('listProjects', new Error('boom'));
		const { graph, service } = await start(w);
		expect((await graph()).items).toEqual([]);
		expect(w.entries().find((e) => e.event === 'sync.failed')).toMatchObject({
			level: 'error',
			tenant: 'acme',
		});
		const [timer, ...rest] = w.armed();
		expect(rest).toEqual([]);
		expect(timer?.ms).toBe(10 * MIN);
		w.clock.ms += 10 * MIN;
		timer?.fire();
		await service.idle();
		expect((await graph()).items.map((i) => i.key).sort()).toEqual(['ABC-1', 'ABC-3']);
		expect(count(w.plane, 'listProjects')).toBe(2);
	});

	const failed = (w: ReturnType<typeof world>) =>
		w.entries().filter((e) => e.event === 'reconcile.failed');
	const boom = () => {
		throw new TypeError('secret-from-a-request');
	};
	const line = () => ({
		ts: expect.any(String),
		event: 'reconcile.failed',
		level: 'error' as const,
		tenant: 'acme',
		error: 'TypeError',
		at: expect.stringMatching(/^test\/index\.test\.ts:\d+$/),
	});

	test('сверка бросила: reconcile.failed без текста ошибки, следующая через 10 минут', async () => {
		const marks = spyOn(Store.prototype, 'marks').mockImplementation(boom);
		try {
			const { w } = await start();
			expect(failed(w)).toEqual([line()]);
			expect(w.armed().map((t) => t.ms)).toEqual([10 * MIN]);
		} finally {
			marks.mockRestore();
		}
	});

	test('сверка не встала в очередь: reconcile.failed без текста ошибки, повтор через 10 минут', async () => {
		const push = spyOn(SerialQueue.prototype, 'push').mockImplementation(boom);
		try {
			const { w } = await start();
			expect(failed(w)).toEqual([line()]);
			expect(w.armed().map((t) => t.ms)).toEqual([10 * MIN]);
		} finally {
			push.mockRestore();
		}
	});

	test('сверка идёт задачей очереди тенанта: не рядом с обновлением задачи', async () => {
		const { w, url, service } = await start();
		const order: string[] = [];
		const realGet = w.plane.getWorkItem.bind(w.plane);
		const realList = w.plane.listProjects.bind(w.plane);
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		w.plane.getWorkItem = async (p, id) => {
			order.push('refresh:start');
			await gate;
			order.push('refresh:end');
			return realGet(p, id);
		};
		w.plane.listProjects = () => {
			order.push('reconcile');
			return realList();
		};
		await fetch(url('/plane/webhook'), delivery('ABC-1', '2026-11-01T10:06:00.000Z'));
		await flush();
		w.armed()[0]?.fire();
		await flush();
		expect(order).toEqual(['refresh:start']);
		release();
		await service.idle();
		expect(order).toEqual(['refresh:start', 'refresh:end', 'reconcile']);
	});

	/** An item in a state the copy does not know: its refresh asks for an early reconcile. */
	async function staleDelivery(
		w: ReturnType<typeof world>,
		url: (p: string) => string,
		at: string,
	) {
		w.plane.items.get(idOf('ABC-1'))!.stateId = 'state:ABC:unknown';
		await fetch(url('/plane/webhook'), delivery('ABC-1', at));
	}

	test('ранняя сверка: две просьбы подряд дают одну лишнюю сверку, через 10 минут после прошлой', async () => {
		const { w, url, service } = await start();
		await staleDelivery(w, url, '2026-11-01T10:01:00.000Z');
		await staleDelivery(w, url, '2026-11-01T10:02:00.000Z');
		await service.idle();
		expect(w.entries().filter((e) => e.event === 'sync.stale_copy')).toHaveLength(2);
		const [early, ...rest] = w.armed();
		expect(rest).toEqual([]);
		expect(early?.ms).toBe(10 * MIN);
		// the daily timer and one early timer: the second request did not arm another
		expect(w.timers).toHaveLength(2);
		w.clock.ms += 10 * MIN;
		early?.fire();
		await service.idle();
		expect(count(w.plane, 'listProjects')).toBe(2);
		expect(w.armed().map((t) => t.ms)).toEqual([
			Date.parse('2026-11-02T03:00:00.000Z') - w.clock.ms,
		]);
	});

	test('ранняя сверка в пределах 10 минут от прошлой ждёт отметки 10 минут', async () => {
		const { w, url, service } = await start();
		w.clock.ms += 3 * MIN;
		await staleDelivery(w, url, '2026-11-01T10:03:00.000Z');
		await service.idle();
		expect(w.armed().map((t) => t.ms)).toEqual([7 * MIN]);
	});

	test('ранняя сверка после 10 минут тишины начинается сразу', async () => {
		const { w, url, service } = await start();
		w.clock.ms += 30 * MIN;
		await staleDelivery(w, url, '2026-11-01T10:30:00.000Z');
		await service.idle();
		expect(w.armed().map((t) => t.ms)).toEqual([0]);
	});

	test('остановка снимает таймер сверки и не даёт новому взвестись', async () => {
		const { w, service } = await start();
		const [timer] = w.armed();
		await service.stop();
		running.splice(0);
		expect(timer?.cancelled).toBe(true);
		expect(w.armed()).toEqual([]);
	});

	test('остановка во время сверки: после её конца новый таймер не взводится', async () => {
		const w = world();
		w.options.drainMs = 0;
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const realList = w.plane.listProjects.bind(w.plane);
		w.plane.listProjects = async () => {
			await gate;
			return realList();
		};
		const service = await startService(w.env, w.options);
		await service.stop();
		release();
		await service.idle();
		expect(w.timers).toEqual([]);
	});
});

describe('периодические проверки', () => {
	test('сторож: тик через 15 минут пишет plane.silent и watchdog.stale_sync с часами', async () => {
		const { w } = await start();
		w.clock.ms += 100 * 3_600_000;
		w.tickOf(15 * MIN)();
		await flush();
		const alerts = w
			.entries()
			.filter((e) => e.event === 'plane.silent' || e.event === 'watchdog.stale_sync');
		expect(alerts).toEqual([
			{ ts: expect.any(String), event: 'plane.silent', level: 'error', tenant: 'acme', hours: 100 },
			{
				ts: expect.any(String),
				event: 'watchdog.stale_sync',
				level: 'error',
				tenant: 'acme',
				hours: 100,
			},
		]);
	});

	test('рестарт во время тишины не повторяет plane.silent; доставка после него — plane.alive', async () => {
		const of = (w: ReturnType<typeof world>, event: string) =>
			w.entries().filter((e) => e.event === event);
		const first = await start();
		await fetch(first.url('/plane/webhook'), delivery('ABC-1', '2026-11-01T10:00:00.000000Z'));
		await first.service.idle();
		first.w.clock.ms += 100 * 3_600_000;
		first.w.tickOf(15 * MIN)();
		await flush();
		expect(of(first.w, 'plane.silent')).toHaveLength(1);
		await first.service.stop();
		running.splice(0);

		// a world of its own, so that the ticks and the log are the second start's only
		const next = world();
		next.env.PLANE_GRAPH_DB = first.w.dbPath;
		next.clock.ms = first.w.clock.ms;
		const second = await start(next);
		next.tickOf(15 * MIN)();
		await flush();
		expect(of(next, 'plane.silent')).toEqual([]);
		expect(of(next, 'plane.alive')).toEqual([]);
		next.clock.ms += MIN;
		await fetch(second.url('/plane/webhook'), delivery('ABC-1', '2026-11-05T14:01:00.000000Z'));
		await second.service.idle();
		next.tickOf(15 * MIN)();
		await flush();
		expect(of(next, 'plane.alive')).toMatchObject([{ tenant: 'acme' }]);
		expect(of(next, 'plane.silent')).toEqual([]);
	});

	test('периоды: сторож 15 мин, чистка раз в сутки', async () => {
		const { w } = await start();
		expect(w.ticks.map((t) => t.ms)).toEqual([15 * MIN, DAY]);
	});

	test('чистка: при старте и раз в сутки удаляет ключи старше 30 суток', async () => {
		const w = world();
		const keys = new Store(w.dbPath);
		expect(keys.deliveries.claim('plane:acme:old', T0 - 31 * DAY)).toBe(true);
		await start(w);
		// gone right after the start, before any tick
		expect(keys.deliveries.claim('plane:acme:old', T0)).toBe(true);
		w.clock.ms += 31 * DAY;
		w.tickOf(DAY)();
		expect(keys.deliveries.claim('plane:acme:old', w.clock.ms)).toBe(true);
		keys.close();
	});

	test('тики, упавшие целиком, — строки watchdog.failed и prune.failed без текста ошибки', async () => {
		let broken = false;
		const w = world();
		w.options.now = () => {
			if (broken) throw new TypeError('secret-from-a-request');
			return T0;
		};
		await start(w);
		w.lines.length = 0;
		broken = true;
		for (const { tick } of w.ticks) {
			tick();
			await flush();
		}
		broken = false;
		expect(w.entries()).toEqual(
			['watchdog.failed', 'prune.failed'].map((event) => ({
				ts: expect.any(String),
				event,
				level: 'error',
				error: 'TypeError',
				at: expect.stringMatching(/^test\/index\.test\.ts:\d+$/),
			})),
		);
	});
});

describe('два тенанта', () => {
	/** Both tenants on a Plane of their own, whose reconcile waits until `release` of that tenant. */
	function twoTenants() {
		const w = world();
		addBeta(w);
		const planes = { acme: new FakePlane(), beta: new FakePlane() };
		const release = { acme: () => {}, beta: () => {} };
		for (const id of ['acme', 'beta'] as const) {
			const gate = new Promise<void>((resolve) => {
				release[id] = resolve;
			});
			const list = planes[id].listProjects.bind(planes[id]);
			planes[id].listProjects = async () => {
				await gate;
				return list();
			};
		}
		w.options.plane = (tenant) => planes[tenant.id as 'acme' | 'beta'];
		return { w, release };
	}
	const tenantsOf = (w: ReturnType<typeof world>, event: string) =>
		w
			.entries()
			.flatMap((e) => (e.event === event ? [e.tenant] : []))
			.sort();

	test('у каждого своя сверка на старте и свой таймер; остановка снимает оба', async () => {
		const { w, release } = twoTenants();
		release.acme();
		release.beta();
		const { service } = await start(w);
		expect(w.entries().find((e) => e.event === 'listening')).toMatchObject({
			tenants: [
				{ id: 'acme', locale: 'ru', areaPrefix: 'код:' },
				{ id: 'beta', locale: 'ru', areaPrefix: 'код:' },
			],
		});
		expect(tenantsOf(w, 'sync.done')).toEqual(['acme', 'beta']);
		const timers = w.armed();
		expect(timers).toHaveLength(2);
		await service.stop();
		running.splice(0);
		expect(timers.map((t) => t.cancelled)).toEqual([true, true]);
	});

	test('сторож проверяет обоих', async () => {
		const { w, release } = twoTenants();
		release.acme();
		release.beta();
		await start(w);
		w.clock.ms += 100 * 3_600_000;
		w.tickOf(15 * MIN)();
		await flush();
		expect(tenantsOf(w, 'plane.silent')).toEqual(['acme', 'beta']);
	});

	test.each([
		['acme', 'beta'],
		['beta', 'acme'],
	] as const)('остановка и idle ждут очереди обоих: сначала %s, потом %s', async (first, last) => {
		const { w, release } = twoTenants();
		const service = await startService(w.env, w.options);
		running.push(service);
		let idle = false;
		void service.idle().then(() => {
			idle = true;
		});
		let stopped = false;
		const stopping = service.stop().then(() => {
			stopped = true;
		});
		release[first]();
		await flush();
		expect({ idle, stopped }).toEqual({ idle: false, stopped: false });
		release[last]();
		await stopping;
		expect(idle).toBe(true);
		expect(w.entries().find((e) => e.event === 'stopped')).toEqual({
			ts: expect.any(String),
			event: 'stopped',
			drained: true,
		});
		// stopped before the reconciles ended: neither tenant arms a timer
		expect(w.timers).toEqual([]);
	});
});

describe('оболочка', () => {
	test('остановка закрывает порт, снимает тики и закрывает базу', async () => {
		const w = world();
		let cancelled = 0;
		w.options.every = () => () => void cancelled++;
		const { service, url } = await start(w);
		running.pop();
		const closed = spyOn(Store.prototype, 'close');
		try {
			await service.stop();
			expect(closed).toHaveBeenCalledTimes(1);
		} finally {
			closed.mockRestore();
		}
		expect(cancelled).toBe(2);
		await expect(fetch(url('/healthz'))).rejects.toThrow();
	});

	test('без listenPort порт берётся из конфига; таймаут простоя — 10 с, idleTimeoutS его меняет', async () => {
		const served = spyOn(Bun, 'serve').mockImplementation(
			(options) =>
				({
					port: (options as { port: number }).port,
					stop: async () => {},
				}) as unknown as ReturnType<typeof Bun.serve>,
		);
		try {
			const w = world();
			w.options.listenPort = undefined;
			w.env.PORT = '9123';
			const { service } = await start(w);
			expect(service.port).toBe(9123);
			w.options.idleTimeoutS = 3;
			await start(w);
			expect(served.mock.calls.map(([o]) => (o as { idleTimeout?: number }).idleTimeout)).toEqual([
				10, 3,
			]);
		} finally {
			for (const service of running.splice(0)) await service.stop();
			served.mockRestore();
		}
	});

	test('без after и now таймер сверки и часы настоящие, остановка таймер снимает', async () => {
		jest.useFakeTimers();
		jest.setSystemTime(T0);
		try {
			const w = world();
			w.options.after = undefined;
			w.options.now = undefined;
			const { service } = await start(w);
			expect(jest.getTimerCount()).toBe(1);
			jest.advanceTimersByTime(Date.parse('2026-11-02T03:00:00.000Z') - T0 - 1);
			expect(count(w.plane, 'listProjects')).toBe(1);
			jest.advanceTimersByTime(1);
			await service.idle();
			expect(count(w.plane, 'listProjects')).toBe(2);
			await service.stop();
			running.splice(0);
			expect(jest.getTimerCount()).toBe(0);
		} finally {
			jest.useRealTimers();
		}
	});

	test('логгер, который бросает, не роняет ни запуск, ни сбой маршрута, ни callback', async () => {
		const w = world();
		const events: string[] = [];
		w.options.write = (line) => {
			events.push((JSON.parse(line) as LogEntry).event);
			throw new Error('EPIPE');
		};
		const { url } = await start(w);
		const copy = spyOn(Store.prototype, 'copy').mockImplementation(() => {
			throw new Error('boom');
		});
		try {
			expect((await fetch(url(`/t/acme/graph.json?k=${READ_KEY}`))).status).toBe(500);
		} finally {
			copy.mockRestore();
		}
		const callback = await fetch(url('/plane/oauth/callback?app_installation_id=inst-1'));
		expect(callback.status).toBe(200);
		expect(events).toContain('http.failed');
		expect(events).toContain('plane.installed');
	});

	test('без readFile конфиг читается из файла PLANE_GRAPH_CONFIG', async () => {
		const w = world();
		const config = `${w.dbPath}.tenants.json`;
		writeFileSync(config, TENANTS);
		w.env.PLANE_GRAPH_CONFIG = config;
		w.options.readFile = undefined;
		await start(w);
		expect(w.entries().find((e) => e.event === 'listening')).toMatchObject({
			tenants: [{ id: 'acme', locale: 'ru' }],
		});
	});

	test('сервис отдаёт собранный фронт: /assets/graph.js', async () => {
		const { url } = await start();
		const res = await fetch(url('/assets/graph.js'));
		expect(res.status).toBe(200);
		expect(res.headers.get('content-type')).toContain('javascript');
		expect((await res.text()).length).toBeGreaterThan(0);
	});

	test('ошибка сборки фронта → исключение, база не открыта, журнал пуст', async () => {
		const w = world();
		const webDir = `${w.dbPath}.web`;
		cpSync(join(import.meta.dir, '..', 'web'), webDir, { recursive: true });
		appendFileSync(join(webDir, 'graph.ts'), '\nconst = ;\n');
		w.options.webDir = webDir;
		await expect(startService(w.env, w.options)).rejects.toThrow();
		expect(w.lines).toEqual([]);
		expect(existsSync(w.dbPath)).toBe(false);
	});

	test('запуск процесса с плохим конфигом → код 1 и имена переменных в stderr', async () => {
		// `--no-orphans`: a runner that is killed takes the process with it.
		const proc = Bun.spawn(
			[process.execPath, '--no-orphans', join(import.meta.dir, '..', 'src', 'index.ts')],
			{ env: { PATH: process.env.PATH ?? '' }, stdout: 'pipe', stderr: 'pipe' },
		);
		const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
		expect(code).toBe(1);
		expect(stderr).toContain('PLANE_GRAPH_PLANE_URL');
	});
});
