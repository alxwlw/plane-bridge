// The shell of startService: two tenants, the stop, the defaults and the process. The rest is in index.test.ts.
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';

import type { LogEntry } from '@alxwlw/plane-kit/log';
import { afterEach, describe, expect, jest, spyOn, test } from 'bun:test';

import { startService } from '../src/index.ts';
import { Store } from '../src/store.ts';
import { copyOf, idOf } from './copy-builder.ts';
import { FakePlane, seed } from './fake-plane.ts';
import {
	addBeta,
	AGENT_KEY,
	BETA_AGENT_KEY,
	BETA_WEBHOOK_SECRET,
	BETA_WORKSPACE,
	cleanup,
	count,
	DAY,
	delivery,
	dirs,
	MIN,
	READ_KEY,
	running,
	start,
	T0,
	TENANTS,
	world,
} from './index-world.ts';
import { run } from './sync-world.ts';
import { flush } from './timers.ts';

afterEach(cleanup);

describe('два тенанта', () => {
	/** Both tenants on a Plane of their own, whose reconcile waits until `release` of that tenant. */
	function twoTenants() {
		const w = world();
		addBeta(w);
		const planes = { acme: new FakePlane(), beta: new FakePlane() };
		const release = { acme: () => {}, beta: () => {} };
		for (const id of ['acme', 'beta'] as const) {
			seed(planes[id], copyOf({ tasks: [{ key: 'ABC-1' }, { key: 'ABC-2' }], edges: [] }));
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
		return { w, planes, release };
	}
	const tenantsOf = (w: ReturnType<typeof world>, event: string) =>
		w
			.entries()
			.flatMap((e) => (e.event === event ? [e.tenant] : []))
			.sort();

	/** Both tenants started and reconciled. */
	async function startedTwo() {
		const { w, planes, release } = twoTenants();
		release.acme();
		release.beta();
		return { planes, ...(await start(w)) };
	}

	test.each([
		['acme', undefined, { acme: 1, beta: 0 }],
		['beta', { workspaceId: BETA_WORKSPACE, secret: BETA_WEBHOOK_SECRET }, { acme: 0, beta: 1 }],
	] as const)('доставку тенанта %s читает только он', async (_id, to, reads) => {
		const { planes, service, url } = await startedTwo();
		await fetch(url('/plane/webhook'), delivery('ABC-1', '2026-11-01T10:00:00Z', to));
		await service.idle();
		expect({
			acme: count(planes.acme, 'getWorkItem'),
			beta: count(planes.beta, 'getWorkItem'),
		}).toEqual(reads);
	});

	test.each([
		['acme', AGENT_KEY, { acme: 1, beta: 0 }],
		['beta', BETA_AGENT_KEY, { acme: 0, beta: 1 }],
	] as const)('прогон агента тенанта %s достаётся только ему', async (id, key, marks) => {
		const { w, service, url } = await startedTwo();
		const relation = { fromId: idOf('ABC-1'), toId: idOf('ABC-2') };
		const res = await fetch(url(`/t/${id}/agent-runs`), {
			method: 'POST',
			body: JSON.stringify(run({ relationsAdded: [relation] })),
			headers: { authorization: `Bearer ${key}` },
		});
		expect(res.status).toBe(201);
		await service.idle();
		const reader = new Store(w.dbPath);
		expect({ acme: reader.marks('acme').length, beta: reader.marks('beta').length }).toEqual(marks);
		reader.close();
	});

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

	test('порог тишины у каждого тенанта свой', async () => {
		const { w, release } = twoTenants();
		// `beta` is a copy of `acme` without the key: only `acme` gets a threshold of its own.
		const file = JSON.parse(w.options.readFile!('')) as { tenants: Record<string, unknown>[] };
		file.tenants[0]!.silenceHours = 24;
		w.options.readFile = () => JSON.stringify(file);
		release.acme();
		release.beta();
		await start(w);
		w.clock.ms += 25 * 3_600_000;
		w.tickOf(15 * MIN)();
		await flush();
		expect(tenantsOf(w, 'plane.silent')).toEqual(['acme']);
		w.clock.ms += 48 * 3_600_000;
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
		const set = spyOn(globalThis, 'setTimeout');
		// Counted by the calls: the timer count also holds the time limit of each request of the transport, until it is
		// run out or collected.
		const waits = () => set.mock.calls.map(([, ms]) => ms);
		const daily = Date.parse('2026-11-02T03:00:00.000Z') - T0;
		try {
			const w = world();
			w.options.after = undefined;
			w.options.now = undefined;
			const { service } = await start(w);
			expect(waits()).toEqual([daily]);
			const limit = 10_000;
			jest.advanceTimersByTime(limit);
			expect(jest.getTimerCount()).toBe(1);
			jest.advanceTimersByTime(daily - limit - 1);
			expect(count(w.plane, 'listProjects')).toBe(1);
			jest.advanceTimersByTime(1);
			await service.idle();
			expect(count(w.plane, 'listProjects')).toBe(2);
			expect(waits()).toEqual([daily, DAY]);
			await service.stop();
			running.splice(0);
			jest.advanceTimersByTime(limit);
			expect(jest.getTimerCount()).toBe(0);
		} finally {
			set.mockRestore();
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
		const webDir = mkdtempSync(join(tmpdir(), 'plane-graph-shell-web-'));
		dirs.push(webDir);
		const entry = join(webDir, 'graph.ts');
		// the control: with a valid entry the same directory builds and the service starts
		writeFileSync(entry, 'console.log(1);\n');
		const valid = world();
		valid.options.webDir = webDir;
		await start(valid);

		writeFileSync(entry, 'const = ;\n');
		const w = world();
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
