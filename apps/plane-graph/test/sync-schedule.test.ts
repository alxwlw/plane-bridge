// The reconcile schedule of one tenant, through `createTenantSync`: the clock and the timers are driven by hand.
import { PlaneApiError } from '@alxwlw/plane-app/http';
import { describe, expect, spyOn, test } from 'bun:test';

import { idOf } from './copy-builder.ts';
import { TENANT, tenantWorld, touched } from './sync-world.ts';
import { flush } from './timers.ts';

describe('расписание сверки', () => {
	const MIN = 60_000;
	type World = ReturnType<typeof tenantWorld>;

	const reconciles = (w: World) => w.plane.calls.filter((c) => c === 'listProjects').length;
	const lines = (w: World, event: string) => w.logs.filter((l) => l.event === event);
	const delays = (w: World) => w.armed().map((t) => t.ms);
	/** The delays of one timer set for the given moment, counted from the clock of the world. */
	const until = (w: World, iso: string) => [Date.parse(iso) - w.clock.ms];
	/** The armed reconcile timer comes due. */
	async function due(w: World) {
		const [timer] = w.armed();
		w.clock.ms += timer!.ms;
		timer!.fire();
		await w.sync.idle();
	}
	/** ABC-1 in a state the copy does not know: its refresh asks for an early reconcile. */
	const unknownState = (w: World) => {
		w.plane.items.get(idOf('ABC-1'))!.stateId = 'state:ABC:unknown';
	};
	const touch = (w: World) => w.sync.accept(touched('project:ABC', idOf('ABC-1')));

	/** The next call of `method` waits until `release`. */
	function gate(w: World, method: 'getWorkItem' | 'listProjects', order: string[] = []) {
		let release = () => {};
		const open = new Promise<void>((resolve) => {
			release = resolve;
		});
		const real = w.plane[method].bind(w.plane) as (...args: string[]) => Promise<never>;
		w.plane[method] = (async (...args: string[]) => {
			order.push('start');
			await open;
			order.push('end');
			return real(...args);
		}) as never;
		return () => release();
	}

	test.each([
		['2026-11-01T05:00:00.000Z', '2026-11-02T03:00:00.000Z'],
		['2026-11-01T02:00:00.000Z', '2026-11-01T03:00:00.000Z'],
		['2026-11-01T03:00:00.000Z', '2026-11-02T03:00:00.000Z'],
		['2026-11-01T02:50:00.000Z', '2026-11-01T03:00:00.000Z'],
		['2026-11-01T02:50:00.001Z', '2026-11-02T03:00:00.000Z'],
		['2026-11-01T02:55:00.000Z', '2026-11-02T03:00:00.000Z'],
	])('удача в %s — следующая в %s', async (finish, next) => {
		const w = tenantWorld();
		w.clock.ms = Date.parse(finish);
		await w.ready();
		expect(delays(w)).toEqual(until(w, next));
	});

	test('сбой — через 10 минут, повтор заполняет копию', async () => {
		const w = tenantWorld();
		w.plane.failNext('listProjects', new PlaneApiError(500, 'GET', '/projects/'));
		await w.ready();
		expect(w.store.copy(TENANT).items).toEqual([]);
		expect(lines(w, 'sync.failed')).toMatchObject([{ level: 'error', tenant: TENANT }]);
		expect(delays(w)).toEqual([10 * MIN]);
		await due(w);
		expect(w.store.copy(TENANT).items).toHaveLength(3);
		expect(reconciles(w)).toBe(2);
	});

	test('сбой за сбоем — каждый раз через 10 минут', async () => {
		const w = tenantWorld();
		w.plane.failNext('listProjects', new Error('boom'));
		w.plane.failNext('listProjects', new Error('boom'));
		await w.ready();
		expect(delays(w)).toEqual([10 * MIN]);
		await due(w);
		expect(delays(w)).toEqual([10 * MIN]);
		await due(w);
		expect(delays(w)).toEqual(until(w, '2026-11-02T03:00:00.000Z'));
		expect(reconciles(w)).toBe(3);
	});

	test('исключение после замены копии: следующая через 10 минут', async () => {
		const w = tenantWorld();
		spyOn(w.store, 'marks').mockImplementation(() => {
			throw new TypeError('secret-from-a-request');
		});
		await w.ready();
		expect(lines(w, 'reconcile.failed')).toEqual([
			{
				event: 'reconcile.failed',
				level: 'error',
				tenant: TENANT,
				error: 'TypeError',
				at: expect.stringMatching(/^test\/sync-schedule\.test\.ts:\d+$/),
			},
		]);
		expect(delays(w)).toEqual([10 * MIN]);
	});

	test('журнал бросает на строке о сбое — следующая сверка всё равно взведена', async () => {
		const w = tenantWorld();
		spyOn(w.store, 'marks').mockImplementation(() => {
			throw new TypeError('secret-from-a-request');
		});
		const push = w.logs.push.bind(w.logs);
		spyOn(w.logs, 'push').mockImplementation((entry) => {
			if (entry.event === 'reconcile.failed') throw new Error('EPIPE');
			return push(entry);
		});
		await w.ready();
		expect(delays(w)).toEqual([10 * MIN]);
	});

	test('две просьбы подряд дают одну сверку', async () => {
		const w = tenantWorld();
		await w.ready();
		unknownState(w);
		touch(w);
		await w.sync.idle();
		touch(w);
		await w.sync.idle();
		expect(lines(w, 'sync.stale_copy')).toHaveLength(2);
		// the daily timer and one early timer: the second request did not arm another
		expect(w.timers).toHaveLength(2);
		expect(delays(w)).toEqual([10 * MIN]);
		await due(w);
		expect(reconciles(w)).toBe(2);
		expect(delays(w)).toEqual(until(w, '2026-11-02T03:00:00.000Z'));
	});

	test('просьба до первой сверки взводит её сразу', async () => {
		const w = tenantWorld();
		w.sync.accept(touched('project:ABC', idOf('ABC-1')));
		await w.sync.idle();
		expect(delays(w)).toEqual([0]);
		await due(w);
		expect(w.store.copy(TENANT).items).toHaveLength(3);
		expect(reconciles(w)).toBe(1);
	});

	test('таймер, взведённый до start, второй сверки не добавляет', async () => {
		const w = tenantWorld();
		touch(w);
		await w.sync.idle();
		const [early] = w.armed();
		const release = gate(w, 'listProjects');
		w.sync.start();
		early!.fire();
		release();
		await w.sync.idle();
		expect(reconciles(w)).toBe(1);
	});

	test.each([
		[3, 7],
		[30, 0],
	])('просьба через %i мин после сверки ждёт ещё %i мин', async (passed, wait) => {
		const w = tenantWorld();
		await w.ready();
		w.clock.ms += passed * MIN;
		unknownState(w);
		touch(w);
		await w.sync.idle();
		expect(delays(w)).toEqual([wait * MIN]);
	});

	test('просьба, пока сверка ждёт в очереди, второй не добавляет', async () => {
		const w = tenantWorld();
		await w.ready();
		unknownState(w);
		const release = gate(w, 'getWorkItem');
		touch(w);
		await flush();
		w.armed()[0]!.fire();
		release();
		await w.sync.idle();
		expect(lines(w, 'sync.stale_copy')).toHaveLength(1);
		expect(reconciles(w)).toBe(2);
		// the daily timer and the one armed after the queued reconcile
		expect(w.timers).toHaveLength(2);
		expect(delays(w)).toEqual(until(w, '2026-11-02T03:00:00.000Z'));
	});

	test('сверка не идёт рядом с обновлением задачи', async () => {
		const w = tenantWorld();
		await w.ready();
		const order: string[] = [];
		const release = gate(w, 'getWorkItem', order);
		const list = w.plane.listProjects.bind(w.plane);
		w.plane.listProjects = () => {
			order.push('reconcile');
			return list();
		};
		touch(w);
		await flush();
		w.armed()[0]!.fire();
		await flush();
		expect(order).toEqual(['start']);
		release();
		await w.sync.idle();
		expect(order).toEqual(['start', 'end', 'reconcile']);
	});

	test('повтор чтения ждёт через after и держит проект', async () => {
		const w = tenantWorld();
		await w.ready();
		// without the copy only the event names the project
		w.store.deleteItem(TENANT, idOf('ABC-1'));
		w.plane.failNext('getWorkItem', new PlaneApiError(500, 'GET', '/x'));
		touch(w);
		await flush();
		expect(lines(w, 'job.retry')).toEqual([
			{
				event: 'job.retry',
				level: 'warn',
				tenant: TENANT,
				label: `refresh:${idOf('ABC-1')}`,
				attempt: 1,
				error: 'Plane GET /x → 500',
			},
		]);
		const pause = w.armed().find((t) => t.ms === 1_000);
		expect(pause).toBeDefined();
		pause!.fire();
		await w.sync.idle();
		expect(w.store.copy(TENANT).items.map((i) => i.id)).toContain(idOf('ABC-1'));
		expect(lines(w, 'plane.unknown_item')).toEqual([]);
	});

	test('брошенное задание очереди — job.dropped уровня error', async () => {
		const w = tenantWorld();
		await w.ready();
		w.plane.failNext('getWorkItem', new PlaneApiError(404, 'GET', '/x'));
		touch(w);
		await w.sync.idle();
		expect(lines(w, 'job.dropped')).toEqual([
			{
				event: 'job.dropped',
				level: 'error',
				tenant: TENANT,
				label: `refresh:${idOf('ABC-1')}`,
				attempt: 1,
				error: 'Plane GET /x → 404',
			},
		]);
	});

	test('остановка снимает таймер', async () => {
		const w = tenantWorld();
		await w.ready();
		const [timer] = w.armed();
		w.sync.stop();
		expect(timer?.cancelled).toBe(true);
		expect(w.armed()).toEqual([]);
	});

	test('остановка во время сверки: новый таймер не взводится', async () => {
		const w = tenantWorld();
		const release = gate(w, 'listProjects');
		w.sync.start();
		w.sync.stop();
		release();
		await w.sync.idle();
		expect(lines(w, 'sync.done')).toHaveLength(1);
		expect(w.timers).toEqual([]);
	});

	test('остановка: сверка из очереди не начинается', async () => {
		const w = tenantWorld();
		await w.ready();
		const release = gate(w, 'getWorkItem');
		touch(w);
		await flush();
		w.armed()[0]!.fire();
		w.sync.stop();
		release();
		await w.sync.idle();
		expect(reconciles(w)).toBe(1);
		expect(lines(w, 'sync.done')).toHaveLength(1);
		expect(w.armed()).toEqual([]);
	});

	test('обновление во время остановки доходит, но сверку не просит', async () => {
		const w = tenantWorld();
		await w.ready();
		unknownState(w);
		const release = gate(w, 'getWorkItem');
		touch(w);
		await flush();
		w.sync.stop();
		release();
		await w.sync.idle();
		expect(w.store.copy(TENANT).items.find((i) => i.id === idOf('ABC-1'))?.stateId).toBe(
			'state:ABC:unknown',
		);
		expect(lines(w, 'sync.stale_copy')).toHaveLength(1);
		expect(w.armed()).toEqual([]);
	});
});
