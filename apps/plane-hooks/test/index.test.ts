import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, spyOn, test } from 'bun:test';

import { setupState } from '../src/github/setup.ts';
import { createApp, startService } from '../src/index.ts';
import { Store } from '../src/store.ts';
import { serviceConfigOf, TEST_KEY_PEM, tenantOf } from './config-fixture.ts';
import { FakePlane, itemsOf } from './fake-plane.ts';

const EXAMPLE = readFileSync(join(import.meta.dir, '..', 'tenants.example.json'), 'utf8');
const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function envOf(db: string): Record<string, string> {
	return {
		PLANE_HOOKS_PLANE_URL: 'https://plane.example.com',
		PLANE_HOOKS_PUBLIC_URL: 'https://hooks.example.com',
		PLANE_HOOKS_DB: db,
		PLANE_HOOKS_ACME_PLANE_SECRET: 'plane-secret',
		PLANE_HOOKS_ACME_GRAFANA_TOKEN: `ph_${'b'.repeat(48)}`,
		PLANE_HOOKS_ACME_DOKPLOY_SECRET: 'dokploy-secret',
		PLANE_HOOKS_GH_ACME_PRIVATE_KEY: Buffer.from(TEST_KEY_PEM).toString('base64'),
		PLANE_HOOKS_GH_ACME_WEBHOOK_SECRET: 'gh-secret',
	};
}

/** A port nothing listens on right now. */
async function freePort(): Promise<number> {
	const probe = Bun.serve({ port: 0, fetch: () => new Response() });
	const port = probe.port as number;
	await probe.stop();
	return port;
}

describe('startService', () => {
	test('пример конфига поднимается: строка listening с тенантом, входами и App; база в PLANE_HOOKS_DB', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'plane-hooks-index-'));
		dirs.push(dir);
		// A done delivery 15 days old is pruned at the start, a pending one is kept for the queue.
		const seeded = join(dir, 'hooks.sqlite');
		const store = new Store(seeded);
		const old = store.inboxAdd('acme', 'github', 'd-old', 'p', '2026-10-01T00:00:00Z') as number;
		store.inboxDone(old);
		store.inboxAdd('acme', 'github', 'd-pending', 'p', '2026-10-01T00:00:00Z');
		store.close();

		const lines: string[] = [];
		const ticks: Array<{ ms: number; tick: () => void }> = [];
		const fetches: string[] = [];
		const service = startService(
			{ ...envOf(seeded), PLANE_HOOKS_CONFIG: '/config/tenants.json' },
			{
				readFile: (path) => {
					if (path !== '/config/tenants.json') throw new Error(`unexpected ${path}`);
					return EXAMPLE;
				},
				write: (line) => lines.push(line),
				listenPort: 0,
				now: () => Date.parse('2026-10-29T00:00:00Z'),
				every: (tick, ms) => {
					ticks.push({ ms, tick });
					return () => {};
				},
				fetch: async (url) => {
					fetches.push(url);
					return new Response('{}', { status: 503 });
				},
			},
		);
		try {
			const listening = lines.map((line) => JSON.parse(line)).find((e) => e.event === 'listening');
			expect(listening).toEqual({
				ts: expect.any(String),
				event: 'listening',
				port: service.port,
				tenants: [{ id: 'acme', inputs: ['github', 'grafana', 'dokploy'], apps: ['acme'] }],
			});
			const health = await fetch(`http://localhost:${service.port}/healthz`);
			expect(await health.text()).toBe('ok');
			expect(ticks.map((t) => t.ms)).toEqual([15 * 60_000, 24 * 60 * 60_000]);
			expect(fetches).toEqual([]);
		} finally {
			await service.stop();
		}
		const after = new Store(seeded);
		expect(after.inboxAdd('acme', 'github', 'd-old', 'p', '2026-10-29T00:00:00Z')).not.toBeNull();
		// The pending row survived the prune and went to the queue, which could not parse its payload.
		expect(after.inboxFailedList().map((job) => [job.kind, job.at])).toEqual([
			['github', '2026-10-01T00:00:00.000Z'],
		]);
		after.close();
	});

	test('остановка ждёт задачу в работе, а не закрывает базу под ней', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'plane-hooks-index-'));
		dirs.push(dir);
		const file = join(dir, 'hooks.sqlite');
		const seeded = new Store(file);
		const pull = {
			repo: 'acme/api',
			number: 1,
			url: 'https://github.com/acme/api/pull/1',
			title: 'no key here',
			body: '',
			head: 'h',
			base: 'main',
			draft: false,
			state: 'open',
			merged: false,
			mergeSha: null,
		};
		seeded.inboxAdd(
			'acme',
			'github',
			'd-live',
			JSON.stringify({ kind: 'pull_request', action: 'opened', pull }),
			'2026-10-29T00:00:00Z',
		);
		seeded.close();

		// The pending job starts at once and waits for Plane's project list until `release` is called.
		const plane = FakePlane.delivery();
		const listProjects = plane.listProjects.bind(plane);
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let reached = () => {};
		const started = new Promise<void>((resolve) => {
			reached = resolve;
		});
		plane.listProjects = async () => {
			reached();
			await gate;
			return listProjects();
		};
		const service = startService(envOf(file), {
			readFile: () => EXAMPLE,
			write: () => {},
			listenPort: 0,
			now: () => Date.parse('2026-10-29T00:00:00Z'),
			every: () => () => {},
			plane: () => plane,
			sleep: async () => {},
		});
		await started;
		let stopped = false;
		const stopping = service.stop().then(() => {
			stopped = true;
		});
		// Turns of the event loop: a stop that skipped the queue would have finished within them.
		for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
		expect(stopped).toBe(false);
		release();
		await stopping;
		expect(stopped).toBe(true);

		const after = new Store(file);
		expect(after.inboxPending()).toEqual([]);
		expect(after.inboxFailedList()).toEqual([]);
		// The job ended as done, so a repeat of its delivery is a duplicate.
		expect(after.inboxAdd('acme', 'github', 'd-live', 'p', '2026-10-29T00:00:00Z')).toBeNull();
		after.close();
	});

	test('остановка ждёт запрос в работе: все алерты пачки Grafana записаны', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'plane-hooks-index-'));
		dirs.push(dir);
		// A slow Plane: the batch is still being written when the stop begins.
		const plane = FakePlane.delivery();
		const createWorkItem = plane.createWorkItem.bind(plane);
		const entered = Promise.withResolvers<void>();
		plane.createWorkItem = async (projectId, item) => {
			entered.resolve();
			await Bun.sleep(50);
			return createWorkItem(projectId, item);
		};
		const service = startService(envOf(join(dir, 'hooks.sqlite')), {
			readFile: () => EXAMPLE,
			write: () => {},
			listenPort: 0,
			every: () => () => {},
			plane: () => plane,
			sleep: async () => {},
		});
		const reply = fetch(`http://localhost:${service.port}/hooks/acme/grafana`, {
			method: 'POST',
			headers: { authorization: `Bearer ph_${'b'.repeat(48)}` },
			body: JSON.stringify({
				alerts: ['one', 'two', 'three'].map((fingerprint) => ({
					status: 'firing',
					fingerprint,
					labels: { alertname: fingerprint, severity: 'warning' },
					annotations: {},
					startsAt: '2026-10-06T10:00:00Z',
				})),
			}),
		});
		try {
			await entered.promise;
			await service.stop();
			expect(
				itemsOf(plane)
					.filter((item) => item.project === 'p-inc')
					.map((item) => item.external_id),
			).toEqual(['one', 'two', 'three']);
			expect((await reply).status).toBe(200);
		} finally {
			// The batch outlives the stop: it ends here, not under the next test.
			await reply;
			await service.stop();
		}
	});

	test('тики: окно тишины и доставок считается от сборки, состояние одно на все тики', async () => {
		const lines: string[] = [];
		const ticks = new Map<number, () => void>();
		const windows: string[] = [];
		let clock = Date.parse('2026-10-29T00:00:00Z');
		const service = startService(envOf(':memory:'), {
			readFile: () => EXAMPLE,
			write: (line) => lines.push(line),
			listenPort: 0,
			now: () => clock,
			every: (tick, ms) => {
				ticks.set(ms, tick);
				return () => {};
			},
			plane: () => FakePlane.delivery(),
			githubApp: (config) => ({
				config,
				client: () => {
					throw new Error('unused');
				},
				installationFor: async () => null,
				health: async (since) => {
					windows.push(since);
					return { appOk: true, failed: 2 };
				},
			}),
		});
		const logged = () =>
			lines
				.map((line) => JSON.parse(line))
				.filter((e) => e.event !== 'listening')
				.map((e) => [e.event, e.input ?? e.app, e.hours ?? e.failed]);
		try {
			clock += 25 * 3_600_000;
			for (let i = 0; i < 2; i++) {
				ticks.get(15 * 60_000)?.();
				await new Promise((resolve) => setImmediate(resolve));
			}
			expect(logged()).toEqual([
				['input.silent', 'github', 25],
				['github.deliveries_failed', 'acme', 2],
			]);
			expect(windows).toEqual(['2026-10-29T00:00:00.000Z', '2026-10-30T01:00:00.000Z']);
		} finally {
			await service.stop();
		}
	});

	test('тик чистки убирает старое и после старта, сбой — строка prune.failed; остановка закрывает базу', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'plane-hooks-index-'));
		dirs.push(dir);
		const file = join(dir, 'hooks.sqlite');
		const lines: string[] = [];
		const ticks = new Map<number, () => void>();
		let clock = Date.parse('2026-10-29T00:00:00Z');
		const closed = spyOn(Store.prototype, 'close');
		try {
			const service = startService(envOf(file), {
				readFile: () => EXAMPLE,
				write: (line) => lines.push(line),
				listenPort: 0,
				now: () => clock,
				every: (tick, ms) => {
					ticks.set(ms, tick);
					return () => {};
				},
			});
			const beside = new Store(file);
			const done = beside.inboxAdd('acme', 'github', 'd-later', 'p', '2026-10-28T00:00:00Z');
			beside.inboxDone(done as number);
			clock += 15 * 24 * 3_600_000;
			ticks.get(24 * 60 * 60_000)?.();
			expect(
				beside.inboxAdd('acme', 'github', 'd-later', 'p', '2026-11-13T00:00:00Z'),
			).not.toBeNull();
			beside.close();

			clock = Number.NaN;
			lines.length = 0;
			ticks.get(24 * 60 * 60_000)?.();
			await new Promise((resolve) => setImmediate(resolve));
			const [line] = lines.map((entry) => JSON.parse(entry));
			// The clock of the log is its own: only the app's is broken here.
			expect(line).toEqual({
				ts: expect.any(String),
				event: 'prune.failed',
				level: 'error',
				error: 'RangeError',
				at: expect.stringMatching(/src\/index\.ts:\d+$/),
			});
			closed.mockClear();
			await service.stop();
			expect(closed).toHaveBeenCalledTimes(1);
		} finally {
			closed.mockRestore();
		}
	});

	test('без listenPort порт берётся из конфига; таймаут простоя — 240 с', async () => {
		const served = spyOn(Bun, 'serve').mockImplementation(
			(options) =>
				({
					port: (options as { port: number }).port,
					stop: async () => {},
				}) as unknown as ReturnType<typeof Bun.serve>,
		);
		try {
			const service = startService(
				{ ...envOf(':memory:'), PORT: '9123' },
				{ readFile: () => EXAMPLE, write: () => {}, every: () => () => {} },
			);
			expect(service.port).toBe(9123);
			expect(served.mock.calls[0]?.[0]).toMatchObject({ port: 9123, idleTimeout: 240 });
			await service.stop();
		} finally {
			served.mockRestore();
		}
	});

	test('тенант без GitHub App: в строке listening нет входа github', async () => {
		const file = JSON.parse(EXAMPLE);
		file.tenants[0].github = [];
		delete file.tenants[0].delivery;
		delete file.tenants[0].checks;
		delete file.tenants[0].dokploy;
		delete file.tenants[0].silenceHours;
		const lines: string[] = [];
		const service = startService(envOf(':memory:'), {
			readFile: () => JSON.stringify(file),
			write: (line) => lines.push(line),
			listenPort: 0,
			every: () => () => {},
		});
		try {
			expect(JSON.parse(lines[0] as string).tenants).toEqual([
				{ id: 'acme', inputs: ['grafana', 'dokploy'], apps: [] },
			]);
		} finally {
			await service.stop();
		}
	});

	test('без подмены fetch обмен кода GitHub App идёт настоящим fetch', async () => {
		const store = new Store(':memory:');
		const now = Date.parse('2026-10-29T00:00:00Z');
		const app = createApp(serviceConfigOf(), { store, log: () => {}, now: () => now });
		const real = spyOn(globalThis, 'fetch').mockImplementation(
			(async () => new Response('{}', { status: 404 })) as unknown as typeof fetch,
		);
		try {
			const state = setupState(tenantOf(), now / 1000);
			const res = await app.fetch(
				new Request(`https://hooks.example.com/github/callback?code=abc&state=${state}`),
			);
			expect(res.status).toBe(400);
			expect(real.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
				['https://api.github.com/app-manifests/abc/conversions', 'POST'],
			]);
		} finally {
			real.mockRestore();
			store.close();
		}
	});

	test('запуск модулем: строка listening, по SIGTERM строка stopped и код 0', async () => {
		// `--no-orphans`: a runner that is killed takes the server with it, which has no end of its own.
		const child = Bun.spawn([process.execPath, '--no-orphans', join('src', 'index.ts')], {
			cwd: join(import.meta.dir, '..'),
			env: {
				...envOf(':memory:'),
				PLANE_HOOKS_CONFIG: join(import.meta.dir, '..', 'tenants.example.json'),
				// A free port: the process takes it from the config, as in the image.
				PORT: String(await freePort()),
			},
			stdout: 'pipe',
			stderr: 'pipe',
		});
		try {
			let out = '';
			const decoder = new TextDecoder();
			for await (const chunk of child.stdout) {
				const first = out === '';
				out += decoder.decode(chunk, { stream: true });
				// The handlers are set before the service starts: the first line says a signal will be heard.
				if (first) child.kill('SIGTERM');
			}
			expect(await child.exited).toBe(0);
			expect(
				out
					.split('\n')
					.filter(Boolean)
					.map((line) => JSON.parse(line).event),
			).toEqual(['listening', 'stopped']);
		} finally {
			child.kill('SIGKILL');
		}
	});

	test('idle ждёт очереди всех тенантов, а не только первого', async () => {
		const store = new Store(':memory:');
		const plane = FakePlane.delivery();
		const listProjects = plane.listProjects.bind(plane);
		const release = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		plane.listProjects = async () => {
			entered.resolve();
			await release.promise;
			return listProjects();
		};
		const app = createApp(serviceConfigOf([tenantOf(), tenantOf({ id: 'beta', github: [] })]), {
			store,
			log: () => {},
			now: () => Date.parse('2026-10-29T00:00:00Z'),
			plane: (tenant) => (tenant.id === 'beta' ? plane : FakePlane.delivery()),
			sleep: async () => {},
		});
		const pull = {
			repo: 'acme/api',
			number: 1,
			url: 'https://github.com/acme/api/pull/1',
			title: 'no key here',
			body: '',
			head: 'h',
			base: 'main',
			draft: false,
			state: 'open',
			merged: false,
			mergeSha: null,
		};
		app.runtimes.tenants
			.get('beta')
			?.submit('github', 'd-beta', { kind: 'pull_request', action: 'opened', pull });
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

	test('тик сторожа, отклонённый целиком, — строка watchdog.failed', async () => {
		const lines: string[] = [];
		let watchdog: (() => void) | undefined;
		let broken = false;
		const service = startService(envOf(':memory:'), {
			readFile: () => EXAMPLE,
			write: (line) => lines.push(line),
			listenPort: 0,
			now: () => {
				if (broken) throw new TypeError('secret-from-a-request');
				return Date.parse('2026-10-29T00:00:00Z');
			},
			every: (tick, ms) => {
				if (ms === 15 * 60_000) watchdog = tick;
				return () => {};
			},
		});
		try {
			lines.length = 0;
			broken = true;
			watchdog?.();
			await new Promise((resolve) => setImmediate(resolve));
			expect(lines.map((line) => JSON.parse(line))).toEqual([
				{
					ts: expect.any(String),
					event: 'watchdog.failed',
					level: 'error',
					error: 'TypeError',
					at: expect.stringMatching(/^test\/index\.test\.ts:\d+$/),
				},
			]);
		} finally {
			await service.stop();
		}
	});

	test('плохой конфиг — одна ошибка с переменными, без значений', () => {
		const env = envOf(':memory:');
		const start = () =>
			startService(
				{ ...env, PLANE_HOOKS_ACME_PLANE_SECRET: '', PLANE_HOOKS_ACME_DOKPLOY_SECRET: ' ' },
				{ readFile: () => EXAMPLE, listenPort: 0, write: () => {} },
			);
		expect(start).toThrow(
			'plane-hooks: missing env PLANE_HOOKS_ACME_PLANE_SECRET; PLANE_HOOKS_ACME_DOKPLOY_SECRET is set but empty: unset it or give it a value',
		);
	});

	test('тик сторожа: сбой проверки — строка watchdog.failed, процесс живёт', async () => {
		const lines: string[] = [];
		let watchdog: (() => void) | undefined;
		const service = startService(envOf(':memory:'), {
			readFile: () => EXAMPLE,
			write: (line) => lines.push(line),
			listenPort: 0,
			every: (tick, ms) => {
				if (ms === 15 * 60_000) watchdog = tick;
				return () => {};
			},
			fetch: async () => {
				throw new TypeError('fetch failed');
			},
		});
		try {
			watchdog?.();
			const settled = () => lines.some((l) => l.includes('"event":"github.app_unreachable"'));
			for (let i = 0; i < 50 && !settled(); i++)
				await new Promise((resolve) => setImmediate(resolve));
			const events = lines.map((line) => JSON.parse(line)).filter((e) => e.event !== 'listening');
			expect(events).toEqual([
				{
					ts: expect.any(String),
					event: 'watchdog.failed',
					level: 'error',
					tenant: 'acme',
					check: 'plane',
					error: 'PlaneAuthError',
					at: expect.stringMatching(/plane-app\/src\/auth\.ts:\d+$/),
				},
				{
					ts: expect.any(String),
					event: 'github.app_unreachable',
					level: 'error',
					tenant: 'acme',
					app: 'acme',
				},
			]);
		} finally {
			await service.stop();
		}
	});
});
