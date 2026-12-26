import { planeHttp } from '@alxwlw/plane-app/http';
import { createHmac } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import type { LogEntry } from '@alxwlw/plane-kit/log';
import type { Service } from '@alxwlw/plane-kit/service';
import { afterEach, describe, expect, spyOn, test } from 'bun:test';

import { loadConfig, type Tenant } from '../src/config.ts';
import { type AppDeps, createApp, type ServiceOptions, startService } from '../src/index.ts';
import { MiroNotConnected } from '../src/miro/rest.ts';
import type { Fetch, PlaneAuth } from '../src/plane/auth.ts';
import { PlaneClient } from '../src/plane/client.ts';
import { CACHE_TTL_MS, createRuntime } from '../src/runtime.ts';
import { Store } from '../src/store.ts';
import { configOf, env, read } from './config-fixture.ts';
import { FakeMiro } from './fake-miro.ts';
import { FakePlane } from './fake-plane.ts';
import { fixture } from './fixtures.ts';
import { jwt, NOW_SEC, placed, sticky } from './world.ts';

const WORKSPACE = '00000000-0000-4000-8000-000000000002';
const PROJECT = '00000000-0000-4000-8000-000000000007';
const STATE = '00000000-0000-4000-8000-000000000004';
/** The state of the seeded item: not the delivery's one, so the card has to change. */
const BEFORE = '00000000-0000-4000-8000-000000000005';
const ITEM = '00000000-0000-4000-8000-000000000003';
const BOARD = 'uXjVb1=';
const WEBHOOK_SECRET = 'acme-webhook-secret';
const TENANTS = JSON.stringify({
	tenants: [
		{
			id: 'acme',
			workspace: 'example-ws',
			workspaceId: WORKSPACE,
			plane: { clientId: 'example-client-id', appInstallationId: 'inst-1' },
			miro: { teamId: '3458764500000000001' },
			embed: true,
			locale: 'ru',
		},
	],
});
const ENV: Record<string, string> = { ...env(), PLANE_MIRO_DB: ':memory:' };
const MIRO_SECRET = ENV.PLANE_MIRO_MIRO_CLIENT_SECRET as string;
const nowSec = () => Math.floor(Date.now() / 1000);
/** An id token the service accepts: the real clock, the app's secret, the tenant's team. */
const token = () => jwt({ exp: nowSec() + 600 }, MIRO_SECRET);

const running: Service[] = [];
const dirs: string[] = [];
afterEach(async () => {
	for (const service of running.splice(0)) await service.stop();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A database file the test opens beside the service. */
function dbFile(): string {
	const dir = mkdtempSync(join(tmpdir(), 'plane-miro-index-'));
	dirs.push(dir);
	return join(dir, 'miro.sqlite');
}

/** A card of work item ITEM in `store`, placed by a runtime of its own: the service's caches stay cold. */
async function seedCard(w: ReturnType<typeof world>, store: Store, tenant: Tenant) {
	w.plane.items.set(ITEM, {
		id: ITEM,
		projectId: PROJECT,
		sequenceId: 102,
		name: 'plane-miro probe A2',
		stateId: BEFORE,
		assignees: [],
		descriptionHtml: null,
	});
	const { plane, miro } = w;
	const rt = createRuntime(tenant, { planeUrl: 'https://plane.example.com', store, plane, miro });
	const logs: LogEntry[] = [];
	await placed({ rt, store, miro, plane, logs, log: (e) => logs.push(e) }, ITEM);
}

/** `seedCard` into a database file the service opens afterwards. */
async function seeded(w: ReturnType<typeof world>): Promise<Record<string, string>> {
	const file = dbFile();
	const store = new Store(file);
	await seedCard(w, store, loadConfig(ENV, read(TENANTS)).tenants[0] as Tenant);
	store.close();
	return { ...ENV, PLANE_MIRO_DB: file };
}

/** The service's options with FakePlane and FakeMiro behind the tenant. */
function world() {
	const plane = new FakePlane();
	plane.projects = [{ id: PROJECT, identifier: 'LAB', name: 'Лаборатория', archived: false }];
	plane.states.set(PROJECT, [
		{ id: STATE, name: 'In Progress', group: 'started' },
		{ id: BEFORE, name: 'Backlog', group: 'backlog' },
	]);
	const miro = new FakeMiro();
	miro.addBoard(BOARD, 'Доска');
	const lines: string[] = [];
	const entries = (): LogEntry[] => lines.map((l) => JSON.parse(l) as LogEntry);
	const ticks: Array<{ tick: () => void; ms: number }> = [];
	const options: ServiceOptions = {
		listenPort: 0,
		readFile: read(TENANTS),
		write: (line) => lines.push(line),
		every: (tick, ms) => {
			ticks.push({ tick, ms });
			return () => {};
		},
		plane: () => plane,
		miro: () => miro,
	};
	return { plane, miro, lines, entries, ticks, options };
}

async function start(w = world(), environment: Record<string, string> = ENV) {
	const service = await startService(environment, w.options);
	running.push(service);
	return { w, service, url: (path: string) => `http://127.0.0.1:${service.port}${path}` };
}

const sign = (raw: string, secret = WEBHOOK_SECRET) =>
	createHmac('sha256', secret).update(raw).digest('hex');
/** The state-change delivery of the probe, re-signed with the tenant's secret. */
function stateDelivery(mutate: (body: any) => void = () => {}): RequestInit {
	const body = structuredClone(fixture('plane-issue-state').body) as any;
	mutate(body);
	const raw = JSON.stringify(body);
	return {
		method: 'POST',
		body: raw,
		headers: { 'x-plane-event': 'issue', 'x-plane-signature': sign(raw) },
	};
}

describe('startService', () => {
	test('сервис: /healthz → ok, строка listening с id тенантов без воркспейсов и секретов', async () => {
		const { w, url, service } = await start();
		const res = await fetch(url('/healthz'));
		expect(res.status).toBe(200);
		expect(await res.text()).toBe('ok');
		const listening = w.entries().find((e) => e.event === 'listening');
		expect(listening).toEqual({
			ts: expect.any(String),
			event: 'listening',
			port: service.port,
			tenants: [{ id: 'acme', locale: 'ru' }],
		});
		for (const secret of [WEBHOOK_SECRET, MIRO_SECRET, 'acme-plane-secret', WORKSPACE])
			expect(w.lines.join('\n')).not.toContain(secret);
	});

	test('PLANE_WEB_URL only changes links: every Plane request of the real runtime goes to PLANE_URL', async () => {
		const urls: string[] = [];
		const w = world();
		w.options.plane = undefined;
		w.options.miro = undefined;
		w.options.fetch = async (input) => {
			urls.push(input);
			if (input.endsWith('/auth/o/token/'))
				return new Response(JSON.stringify({ access_token: 't', expires_in: 3600 }));
			return new Response(
				JSON.stringify({
					results: [{ id: PROJECT, identifier: 'LAB', name: 'Лаборатория' }],
					next_page_results: false,
				}),
			);
		};
		const { url } = await start(w, {
			...ENV,
			PLANE_MIRO_PLANE_URL: 'https://api.example.com',
			PLANE_MIRO_PLANE_WEB_URL: 'https://app.example.com',
		});
		const res = await fetch(url('/miro/api/projects'), {
			headers: { authorization: `Bearer ${token()}` },
		});
		expect(res.status).toBe(200);
		expect(urls.length).toBeGreaterThan(1);
		expect(urls.filter((u) => !u.startsWith('https://api.example.com/'))).toEqual([]);
	});

	test('the listening line carries the locale of each tenant', async () => {
		const w = world();
		w.options.readFile = read(TENANTS.replace('"locale":"ru"', '"locale":"en"'));
		const { service } = await start(w);
		expect(w.entries().find((e) => e.event === 'listening')).toMatchObject({
			port: service.port,
			tenants: [{ id: 'acme', locale: 'en' }],
		});
	});

	test('сервис: подписанная доставка смены статуса → карточка на доске обновлена', async () => {
		const w = world();
		const { service, url } = await start(w, await seeded(w));
		const res = await fetch(url('/plane/webhook'), stateDelivery());
		expect(res.status).toBe(200);
		await service.idle();
		expect(w.miro.calls).toContain('updateAppCard');
		expect(w.miro.cardsOn(BOARD)[0]?.card).toMatchObject({
			title: 'LAB-102 plane-miro probe A2',
			fields: [{ value: 'In Progress', fillColor: '#fff3bf' }, { value: '—' }],
		});
		expect(w.entries().find((e) => e.event === 'plane.accepted')).toMatchObject({
			tenant: 'acme',
			kind: 'workitem.changed',
		});
	});

	test('workspaceId конфига в верхнем регистре: доставка с id строчными принимается', async () => {
		const w = world();
		const lower = '0000000e-0000-4000-8000-00000000000f';
		w.options.readFile = read(TENANTS.replace(WORKSPACE, lower.toUpperCase()));
		const { service, url } = await start(w);
		const res = await fetch(
			url('/plane/webhook'),
			stateDelivery((body) => {
				body.workspace_id = lower;
			}),
		);
		expect(res.status).toBe(200);
		await service.idle();
		expect(w.entries().filter((e) => e.event === 'plane.rejected')).toEqual([]);
		expect(w.entries().find((e) => e.event === 'plane.accepted')).toMatchObject({
			tenant: 'acme',
			kind: 'workitem.changed',
		});
	});

	test('сервис: удаление задачи → карточка disabled', async () => {
		const w = world();
		const { service, url } = await start(w, await seeded(w));
		const body = structuredClone(fixture('plane-issue-deleted').body) as any;
		body.workspace_id = WORKSPACE;
		body.data.id = ITEM;
		const raw = JSON.stringify(body);
		await fetch(url('/plane/webhook'), {
			method: 'POST',
			body: raw,
			headers: { 'x-plane-event': 'issue', 'x-plane-signature': sign(raw) },
		});
		await service.idle();
		expect(w.miro.cardsOn(BOARD)[0]?.card.status).toBe('disabled');
	});

	test('сервис: ссылка на Miro в комментарии и в «Ссылках» задачи ставит карточку на доску', async () => {
		const w = world();
		const linkBoard = 'uXjVexample1=';
		w.miro.addBoard(linkBoard, 'Общая');
		const COMMENT_PROJECT = '00000000-0000-4000-8000-000000000006';
		const LINK_PROJECT = '00000000-0000-4000-8000-000000000008';
		w.plane.projects.push(
			{ id: COMMENT_PROJECT, identifier: 'CMT', name: 'Комментарии', archived: false },
			{ id: LINK_PROJECT, identifier: 'LNK', name: 'Ссылки', archived: false },
		);
		for (const [id, projectId, sequenceId] of [
			['00000000-0000-4000-8000-000000000008', COMMENT_PROJECT, 11],
			['00000000-0000-4000-8000-000000000003', LINK_PROJECT, 22],
		] as const)
			w.plane.items.set(id, {
				id,
				projectId,
				sequenceId,
				name: 'Задача',
				stateId: 's-none',
				assignees: [],
				descriptionHtml: null,
			});
		const { service, url } = await start(w);
		for (const name of ['plane-comment-miro-link', 'plane-issue-link-created']) {
			const body = structuredClone(fixture(name).body) as any;
			body.workspace_id = WORKSPACE;
			const raw = JSON.stringify(body);
			const res = await fetch(url('/plane/webhook'), {
				method: 'POST',
				body: raw,
				headers: { 'x-plane-event': body.event, 'x-plane-signature': sign(raw) },
			});
			expect(res.status).toBe(200);
		}
		await service.idle();
		expect(w.miro.cardsOn(linkBoard).map((c) => c.card.title)).toEqual([
			'CMT-11 Задача',
			'LNK-22 Задача',
		]);
	});

	test('сервис: /miro/panel отдаёт страницу, /miro/api/projects без JWT → 401', async () => {
		const { url } = await start();
		const panel = await fetch(url('/miro/panel'));
		expect(panel.status).toBe(200);
		expect(panel.headers.get('content-security-policy')).toBe('frame-ancestors https://miro.com');
		expect(await panel.text()).toContain('<');
		const asset = await fetch(url('/miro/assets/panel.js'));
		expect(asset.status).toBe(200);
		expect(asset.headers.get('content-type')).toContain('javascript');
		const anonymous = await fetch(url('/miro/api/projects'));
		expect(anonymous.status).toBe(401);
		const signed = await fetch(url('/miro/api/projects'), {
			headers: { authorization: `Bearer ${token()}` },
		});
		expect(signed.status).toBe(200);
		expect(await signed.json()).toMatchObject({
			projects: [{ id: PROJECT, identifier: 'LAB' }],
		});
	});

	test('сервис: /miro/setup и /plane/setup подключены, чужой путь → 404', async () => {
		const { url } = await start();
		const miro = await fetch(url('/miro/setup?tenant=acme'), { redirect: 'manual' });
		expect(miro.status).toBe(302);
		expect(miro.headers.get('location')).toContain('miro.com');
		const plane = await fetch(url('/plane/setup?tenant=acme'), { redirect: 'manual' });
		expect(plane.status).toBe(302);
		expect((await fetch(url('/nope'))).status).toBe(404);
	});

	test('плохой конфиг → исключение с именами переменных, порт не занят, журнал пуст', async () => {
		const w = world();
		const { PLANE_MIRO_ACME_WEBHOOK_SECRET: _a, PLANE_MIRO_PUBLIC_URL: _b, ...partial } = ENV;
		const file = dbFile();
		const failed = await startService({ ...partial, PLANE_MIRO_DB: file }, w.options).catch(
			(error: Error) => error,
		);
		expect(failed).toBeInstanceOf(Error);
		expect((failed as Error).message).toContain('PLANE_MIRO_ACME_WEBHOOK_SECRET');
		expect((failed as Error).message).toContain('PLANE_MIRO_PUBLIC_URL');
		expect(w.lines).toEqual([]);
		expect(existsSync(file)).toBe(false);
	});

	test('без readFile конфиг читается из файла PLANE_MIRO_CONFIG', async () => {
		const config = join(dirname(dbFile()), 'tenants.json');
		writeFileSync(config, TENANTS);
		const w = world();
		w.options.readFile = undefined;
		await start(w, { ...ENV, PLANE_MIRO_CONFIG: config });
		expect(w.entries().find((e) => e.event === 'listening')).toMatchObject({
			tenants: [{ id: 'acme', locale: 'ru' }],
		});
	});

	test('ошибка сборки фронта → исключение, порт не открыт, журнал пуст', async () => {
		const webDir = dirname(dbFile());
		for (const name of ['app', 'panel', 'card']) {
			writeFileSync(join(webDir, `${name}.ts`), 'console.log(1);\n');
			writeFileSync(join(webDir, `${name}.html`), '');
		}
		// контроль: с целыми заглушками тот же каталог собирается и сервис стартует
		const valid = world();
		valid.options.webDir = webDir;
		await start(valid);
		writeFileSync(join(webDir, 'panel.ts'), 'const = ;\n');
		const w = world();
		w.options.webDir = webDir;
		const file = dbFile();
		await expect(startService({ ...ENV, PLANE_MIRO_DB: file }, w.options)).rejects.toThrow();
		expect(w.lines).toEqual([]);
		expect(existsSync(file)).toBe(false);
	});

	test('запуск процесса с плохим конфигом → код 1 и имена переменных в stderr', async () => {
		// `--no-orphans`: a runner that is killed takes the process with it.
		const proc = Bun.spawn(
			[process.execPath, '--no-orphans', join(import.meta.dir, '..', 'src', 'index.ts')],
			{
				env: { PATH: process.env.PATH ?? '' },
				stdout: 'pipe',
				stderr: 'pipe',
			},
		);
		const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
		expect(code).toBe(1);
		expect(stderr).toContain('PLANE_MIRO_PLANE_URL');
	});

	test('логгер, который бросает, не роняет ни запуск, ни ответ', async () => {
		const w = world();
		w.options.write = () => {
			throw new Error('EPIPE');
		};
		const { url } = await start(w);
		expect((await fetch(url('/healthz'))).status).toBe(200);
	});
});

describe('startService: сквозная конвертация дольше idleTimeout (F3)', () => {
	const STICKERS = 11;
	const itemIds = Array.from({ length: STICKERS }, (_, i) => String(201 + i));
	const planeFetch: Fetch = async (input, init) => {
		const path = new URL(input).pathname.replace(/^.*\/workspaces\/[^/]+/, '');
		const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
		const list = (rows: unknown[]) => reply({ results: rows, next_page_results: false });
		if (path === '/projects/') return list([{ id: 'p1', identifier: 'LAB', name: 'Лаборатория' }]);
		if (path === '/projects/p1/states/')
			return list([{ id: 's1', name: 'Backlog', group: 'backlog' }]);
		if (init.method === 'POST' && path === '/projects/p1/work-items/')
			return reply({ id: `w-${(JSON.parse(String(init.body)) as any).external_id}` }, 201);
		if (init.method === 'POST' && path.endsWith('/links/')) return reply({}, 201);
		if (init.method === 'GET' && path.startsWith('/projects/p1/work-items/'))
			return reply({
				id: path.split('/')[4],
				project: 'p1',
				sequence_id: 7,
				name: 'Задача',
				state: 's1',
				assignees: [],
				description_html: '<p></p>',
			});
		if (init.method === 'PATCH') return reply({});
		return reply({}, 404);
	};
	const auth: PlaneAuth = { headers: async () => ({}), invalidate() {} };
	/** Stands in for the real 50-per-minute window: every Plane request waits, so the whole call outlives the idle timeout. */
	const SLOW_MS = 100;
	const slow = { acquire: () => new Promise<void>((resolve) => setTimeout(resolve, SLOW_MS)) };

	function slowWorld() {
		const w = world();
		w.options.idleTimeoutS = 1;
		w.options.plane = (tenant) =>
			new PlaneClient(
				planeHttp({
					planeUrl: 'https://plane.example.com',
					workspace: tenant.workspace,
					auth,
					fetch: planeFetch,
					limiter: slow,
				}),
				'inst-1',
			);
		const board = w.miro.boards.get(BOARD);
		for (const id of itemIds) board?.items.set(id, sticky(id, `<p>Стикер ${id}</p>`, 10, 20, null));
		return w;
	}

	// Не сторож снятия таймаута: тело этого POST уже пришло, и Bun 1.5.0 его не рвёт. Сторож — «зависшим телом».
	test('11 стикеров, реальный PlaneClient с медленным лимитером, idleTimeout 1 с → 200 и 11 результатов', async () => {
		const { url } = await start(slowWorld());
		const started = Date.now();
		const res = await fetch(url('/miro/api/convert'), {
			method: 'POST',
			headers: { authorization: `Bearer ${token()}` },
			body: JSON.stringify({ boardId: BOARD, projectId: 'p1', author: 'Аня', itemIds }),
		});
		const elapsed = Date.now() - started;
		expect(res.status).toBe(200);
		const { results } = (await res.json()) as { results: Array<{ ok: boolean; key: string }> };
		expect(results).toHaveLength(STICKERS);
		expect(results.every((r) => r.ok)).toBe(true);
		// longer than the idle timeout plus Bun's slack of about 2 s
		expect(elapsed).toBeGreaterThan(4_000);
	}, 30_000);
});

describe('createApp', () => {
	const build = (over: Partial<AppDeps> = {}) => {
		const store = new Store(':memory:');
		const app = createApp(configOf(), {
			store,
			web: () => null,
			log: () => {},
			now: () => NOW_SEC * 1000,
			plane: () => new FakePlane(),
			miro: () => new FakeMiro(),
			...over,
		});
		return { app, store };
	};

	test('longRequest: convert и bind с действительным JWT — долгие, остальные — нет', () => {
		const { app, store } = build();
		const long = (path: string, auth: string | null, method = 'POST') =>
			app.longRequest?.(
				new Request(`https://plane-miro.example.com${path}`, {
					method,
					headers: auth === null ? {} : { authorization: `Bearer ${auth}` },
				}),
			);
		for (const path of ['/miro/api/convert', '/miro/api/bind']) {
			expect(long(path, jwt()), path).toBe(true);
			expect(long(path, null), path).toBe(false);
			expect(long(path, jwt({}, 'another-secret')), path).toBe(false);
			expect(long(path, jwt(), 'GET'), path).toBe(false);
		}
		expect(long('/miro/api/search', jwt())).toBe(false);
		store.close();
	});

	test('без подмены fetch обмен кода Miro идёт настоящим fetch', async () => {
		const { app, store } = build();
		const real = spyOn(globalThis, 'fetch').mockImplementation(
			(async () => new Response('{}', { status: 401 })) as unknown as typeof fetch,
		);
		try {
			const setup = await app.fetch(new Request('http://x/miro/setup?tenant=acme'));
			const state = new URL(setup.headers.get('location') as string).searchParams.get('state');
			await app.fetch(
				new Request(
					`http://x/miro/oauth/callback?code=c1&state=${encodeURIComponent(state ?? '')}`,
				),
			);
			expect(real.mock.calls).toHaveLength(1);
			expect(String(real.mock.calls[0]?.[0])).toStartWith('https://api.miro.com/');
		} finally {
			real.mockRestore();
			store.close();
		}
	});

	test('настоящий MiroClient берёт токен из базы, что отдана createApp', async () => {
		const sent: Array<string | null> = [];
		const { app, store } = build({ miro: undefined });
		store.putMiroToken('3458764500000000001', '42', 'token-from-the-store');
		const real = spyOn(globalThis, 'fetch').mockImplementation((async (
			_url: string,
			init?: RequestInit,
		) => {
			sent.push(new Headers(init?.headers).get('authorization'));
			return new Response('{}');
		}) as unknown as typeof fetch);
		try {
			expect(await app.runtimes.get('acme')?.miro.tokenValid()).toBe(true);
			expect(sent).toEqual(['Bearer token-from-the-store']);
		} finally {
			real.mockRestore();
			store.close();
		}
	});

	test('кеш проектов runtime стареет по часам createApp', async () => {
		let clock = NOW_SEC * 1000;
		const plane = new FakePlane();
		const { app, store } = build({ now: () => clock, plane: () => plane });
		const runtime = app.runtimes.get('acme');
		await runtime?.projects();
		await runtime?.projects();
		clock += CACHE_TTL_MS + 1;
		await runtime?.projects();
		expect(plane.calls.filter((call) => call.startsWith('listProjects'))).toHaveLength(2);
		store.close();
	});

	test('idle не разрешается, пока задача очереди не выполнена', async () => {
		const w = world();
		const release = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		const store = new Store(':memory:');
		const config = configOf();
		const tenant = config.tenants[0];
		if (tenant !== undefined) {
			tenant.workspaceId = WORKSPACE;
			tenant.webhookSecret = WEBHOOK_SECRET;
		}
		await seedCard(w, store, tenant as Tenant);
		w.plane.listStates = async () => {
			entered.resolve();
			await release.promise;
			return [];
		};
		const app = createApp(config, {
			store,
			web: () => null,
			log: () => {},
			now: () => NOW_SEC * 1000,
			plane: () => w.plane,
			miro: () => w.miro,
		});
		await app.fetch(new Request('http://x/plane/webhook', stateDelivery()));
		await entered.promise;
		let idle = false;
		const waiting = app.idle?.().then(() => (idle = true));
		for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
		expect(idle).toBe(false);
		release.resolve();
		await waiting;
		expect(idle).toBe(true);
		store.close();
	});
});

describe('startService: таймеры', () => {
	test('периоды: сторож 15 мин, чистка раз в сутки', async () => {
		const { w } = await start();
		expect(w.ticks.map((t) => t.ms)).toEqual([15 * 60_000, 24 * 60 * 60_000]);
		// the watchdog does not run at the start
		expect(w.miro.calls).toEqual([]);
	});

	test('тик сторожа: нет токена Miro → miro.not_connected один раз за два тика', async () => {
		const w = world();
		w.miro.failNext('tokenValid', new MiroNotConnected());
		w.miro.failNext('tokenValid', new MiroNotConnected());
		await start(w);
		for (let i = 0; i < 2; i++) {
			w.ticks[0]?.tick();
			for (let j = 0; j < 4; j++) await new Promise((resolve) => setImmediate(resolve));
		}
		expect(w.miro.calls.filter((c) => c === 'tokenValid')).toHaveLength(2);
		expect(w.entries().filter((e) => e.event === 'miro.not_connected')).toMatchObject([
			{ level: 'error', tenant: 'acme' },
		]);
	});

	test('доставка отмечается по часам сервиса: тишина считается от неё', async () => {
		const HOUR = 60 * 60_000;
		let clock = 2_400 * HOUR;
		const w = world();
		w.options.now = () => clock;
		const { service, url } = await start(w);
		clock += 10 * HOUR;
		await fetch(url('/plane/webhook'), stateDelivery());
		await service.idle();
		clock += 73 * HOUR;
		w.ticks[0]?.tick();
		for (let j = 0; j < 4; j++) await new Promise((resolve) => setImmediate(resolve));
		expect(w.entries().filter((e) => e.event === 'plane.silent')).toMatchObject([
			{ tenant: 'acme', hours: 73 },
		]);
	});

	test('задача очереди не выполнена → job.dropped на уровне error с меткой <kind>:<tenant>', async () => {
		const w = world();
		const environment = await seeded(w);
		w.plane.listStates = () => Promise.reject(new Error('x'));
		const { service, url } = await start(w, environment);
		await fetch(url('/plane/webhook'), stateDelivery());
		await service.idle();
		expect(w.entries().find((e) => e.event === 'job.dropped')).toMatchObject({
			level: 'error',
			label: 'workitem.changed:acme',
		});
	});

	test('тик чистки: ключ дедупликации старше 30 суток забыт, моложе — нет', async () => {
		const DAY = 24 * 60 * 60_000;
		let clock = 100 * DAY;
		const w = world();
		w.options.now = () => clock;
		const file = dbFile();
		const earlier = new Store(file);
		expect(earlier.deliveries.claim('stale', clock - 31 * DAY)).toBe(true);
		earlier.close();
		await start(w, { ...ENV, PLANE_MIRO_DB: file });
		const store = new Store(file);
		// pruned right at the start, before any tick
		expect(store.deliveries.claim('stale', clock)).toBe(true);
		expect(store.deliveries.claim('old', clock)).toBe(true);
		clock += DAY + 3_600_000;
		expect(store.deliveries.claim('edge', clock)).toBe(true);
		clock += 2 * DAY - 3_600_000;
		expect(store.deliveries.claim('young', clock)).toBe(true);
		clock += 28 * DAY;
		w.ticks[1]?.tick();
		// aged 29 d 23 h: still inside the window
		expect(store.deliveries.claim('edge', clock)).toBe(false);
		expect(store.deliveries.claim('old', clock)).toBe(true);
		expect(store.deliveries.claim('young', clock)).toBe(false);
		store.close();
	});

	test('тик чистки на закрытом хранилище → prune.failed, а не исключение', async () => {
		const w = world();
		const { service } = await start(w);
		running.pop();
		await service.stop();
		w.ticks[1]?.tick();
		expect(w.entries().find((e) => e.event === 'prune.failed')).toMatchObject({ level: 'error' });
	});
});

describe('startService: остановка', () => {
	test('stop: порт закрыт, таймеры сняты, хранилище закрыто', async () => {
		const w = world();
		let cancelled = 0;
		w.options.every = () => () => void cancelled++;
		const closed = spyOn(Store.prototype, 'close');
		const { service } = await start(w);
		running.pop();
		try {
			await service.stop();
			expect(closed).toHaveBeenCalledTimes(1);
		} finally {
			closed.mockRestore();
		}
		expect(cancelled).toBe(2);
		await new Promise<void>((resolve, reject) => {
			const socket = connect(service.port, '127.0.0.1');
			socket.on('connect', () => {
				socket.destroy();
				reject(new Error('the port still accepts connections'));
			});
			socket.on('error', () => resolve());
		});
	});
});

describe('startService: оболочка', () => {
	test('convert с действительным JWT и зависшим телом idleTimeout не отсекает', async () => {
		const w = world();
		w.options.idleTimeoutS = 1;
		const { service } = await start(w);
		const socket = connect(service.port, '127.0.0.1');
		const closed = new Promise<boolean>((resolve) => socket.on('close', () => resolve(true)));
		socket.on('error', () => {});
		socket.write(
			`POST /miro/api/convert HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${token()}\r\nContent-Length: 10\r\n\r\n`,
		);
		try {
			// Bun sweeps every 4 s: a connection left under a 1 s timeout is cut within about 5 s.
			expect(await Promise.race([closed, Bun.sleep(6_000).then(() => false)])).toBe(false);
		} finally {
			socket.destroy();
		}
	}, 15_000);

	test('остановка ждёт событие в очереди: карточка обновлена, drained: true', async () => {
		const w = world();
		const environment = await seeded(w);
		const release = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		const listStates = w.plane.listStates.bind(w.plane);
		w.plane.listStates = async (projectId) => {
			entered.resolve();
			await release.promise;
			return listStates(projectId);
		};
		const { service, url } = await start(w, environment);
		await fetch(url('/plane/webhook'), stateDelivery());
		await entered.promise;
		let stopped = false;
		const stopping = service.stop().then(() => {
			stopped = true;
		});
		// Turns of the event loop: a stop that skipped the queue would have finished within them.
		for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
		expect(stopped).toBe(false);
		release.resolve();
		await stopping;
		expect(w.miro.calls).toContain('updateAppCard');
		expect(w.entries().find((e) => e.event === 'stopped')).toMatchObject({ drained: true });
	});

	test('тики, упавшие целиком, — строки watchdog.failed и prune.failed', async () => {
		let broken = false;
		const w = world();
		w.options.now = () => {
			if (broken) throw new TypeError('secret-from-a-request');
			return NOW_SEC * 1000;
		};
		await start(w);
		w.lines.length = 0;
		broken = true;
		for (const { tick } of w.ticks) {
			tick();
			await new Promise((resolve) => setImmediate(resolve));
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

	test('без listenPort порт берётся из конфига; таймаут простоя — 10 с', async () => {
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
			const service = await startService({ ...ENV, PORT: '9123' }, w.options);
			expect(service.port).toBe(9123);
			expect(served.mock.calls[0]?.[0]).toMatchObject({ port: 9123, idleTimeout: 10 });
			await service.stop();
		} finally {
			served.mockRestore();
		}
	});
});
