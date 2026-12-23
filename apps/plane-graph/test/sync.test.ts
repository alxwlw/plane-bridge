import { PlaneApiError } from '@alxwlw/plane-app/http';
import type { LogEntry } from '@alxwlw/plane-kit/log';
import { SerialQueue } from '@alxwlw/plane-kit/queue';
import { describe, expect, spyOn, test } from 'bun:test';

import type { AgentRunIn, CopyView } from '../src/contract.ts';
import { buildGraph } from '../src/graph.ts';
import type { PlaneEvent } from '../src/plane/webhook.ts';
import { Store } from '../src/store.ts';
import {
	acceptRun,
	checkMarks,
	createRefresher,
	createTenantSync,
	reconcile,
	refreshItem,
	type SyncDeps,
} from '../src/sync.ts';
import { copyOf, type CopySpec, idOf } from './copy-builder.ts';
import { FakePlane, seed } from './fake-plane.ts';
import { flush, handTimers } from './timers.ts';

const TENANT = 'acme';
const NOW = new Date('2026-11-01T10:00:00.000Z');

const SPEC: CopySpec = {
	tasks: [
		{ key: 'ABC-1', labels: ['код:api'], modules: ['Alpha'] },
		{ key: 'ABC-2', parent: 'ABC-1', modules: ['Alpha'] },
		{ key: 'DEF-1', closed: true },
	],
	edges: [
		['ABC-1', 'blocks', 'ABC-2'],
		['ABC-2', 'relates', 'DEF-1'],
	],
};

function setup(spec: CopySpec = SPEC) {
	const plane = new FakePlane();
	seed(plane, copyOf(spec));
	const store = new Store(':memory:');
	const logs: LogEntry[] = [];
	const reconciles: number[] = [];
	const deps: SyncDeps = {
		tenant: TENANT,
		plane,
		store,
		log: (e) => logs.push(e),
		now: () => NOW,
		requestReconcile: () => reconciles.push(1),
	};
	const queue = new SerialQueue({ log: () => {}, delaysMs: [] });
	const refresh = createRefresher(deps, queue);
	return { plane, store, logs, deps, queue, refresh, reconciles };
}

const touched = (projectId: string | null, ...ids: string[]): PlaneEvent => ({
	kind: 'item.touched',
	tenant: TENANT,
	eventKey: `k:${ids.join(',')}`,
	projectId,
	workItemIds: ids,
});

function run(over: Partial<AgentRunIn> = {}): AgentRunIn {
	return {
		runId: 'r1',
		kind: 'batch',
		startedAt: '2026-11-01T09:00:00Z',
		finishedAt: '2026-11-01T09:05:00Z',
		relationsAdded: [],
		labelsAdded: [],
		skipped: 0,
		costUsd: null,
		...over,
	};
}

const byId = <T extends { id: string }>(rows: T[]) =>
	[...rows].sort((a, b) => a.id.localeCompare(b.id));
const edgeKey = (e: { type: string; from: string; to: string }) => `${e.type}|${e.from}|${e.to}`;

/** The copy in a comparable order. */
function normalized(view: CopyView): CopyView {
	return {
		...view,
		projects: byId(view.projects),
		states: byId(view.states),
		labels: byId(view.labels),
		modules: byId(view.modules),
		items: byId(view.items),
		edges: [...view.edges].sort((a, b) => edgeKey(a).localeCompare(edgeKey(b))),
	};
}

describe('reconcile', () => {
	test('сверка заполняет копию', async () => {
		const { deps, store, logs } = setup();
		expect(await reconcile(deps)).toBe(true);
		const expected = copyOf({ ...SPEC, syncedAt: NOW.toISOString() });
		expect(normalized(store.copy(TENANT))).toEqual(normalized(expected));
		const done = logs.find((l) => l.event === 'sync.done');
		expect(done).toMatchObject({ tenant: TENANT, projects: 2, items: 3, edges: 2 });
	});

	test('оборванная сверка оставляет прежнюю копию', async () => {
		const { deps, store, plane, logs } = setup();
		await reconcile(deps);
		const before = store.copy(TENANT);
		plane.items.get(idOf('ABC-1'))!.name = 'Renamed';
		plane.failNext('getRelations', new PlaneApiError(500, 'GET', '/relations/'));
		expect(await reconcile(deps)).toBe(false);
		expect(store.copy(TENANT)).toEqual(before);
		const failed = logs.find((l) => l.event === 'sync.failed');
		expect(failed).toMatchObject({
			level: 'error',
			tenant: TENANT,
			error: 'Plane GET /relations/ → 500',
		});
	});
});

describe('reconcile: журнал', () => {
	test('sync.done несёт длительность по часам зависимостей', async () => {
		const { deps, logs } = setup();
		const times = [0, 250].map((ms) => new Date(NOW.getTime() + ms));
		let i = 0;
		await reconcile({ ...deps, now: () => times[Math.min(i++, 1)]! });
		expect(logs.find((l) => l.event === 'sync.done')).toMatchObject({ ms: 250 });
	});
});

describe('refreshItem и очередь событий', () => {
	test('событие обновляет задачу и её рёбра', async () => {
		const { deps, store, plane, refresh, queue } = setup();
		await reconcile(deps);
		plane.items.get(idOf('ABC-1'))!.name = 'Renamed';
		plane.relations.set(idOf('ABC-1'), [
			{ from: idOf('ABC-1'), to: idOf('ABC-2'), type: 'blocks' },
			{ from: idOf('DEF-1'), to: idOf('ABC-1'), type: 'blocks' },
		]);
		refresh(touched('project:ABC', idOf('ABC-1')));
		await queue.idle();
		const copy = store.copy(TENANT);
		expect(copy.items.find((i) => i.id === idOf('ABC-1'))?.name).toBe('Renamed');
		expect(copy.edges.map(edgeKey).sort()).toEqual(
			[
				`blocks|${idOf('ABC-1')}|${idOf('ABC-2')}`,
				`blocks|${idOf('DEF-1')}|${idOf('ABC-1')}`,
				`relates|${idOf('ABC-2')}|${idOf('DEF-1')}`,
			].sort(),
		);
	});

	test('исчезнувшая задача удаляется с рёбрами', async () => {
		const { deps, store, plane } = setup();
		await reconcile(deps);
		plane.items.delete(idOf('ABC-2'));
		await refreshItem(deps, 'project:ABC', idOf('ABC-2'));
		const copy = store.copy(TENANT);
		expect(copy.items.map((i) => i.id).sort()).toEqual([idOf('ABC-1'), idOf('DEF-1')]);
		expect(copy.edges).toEqual([]);
	});

	test('удаление по событию убирает задачу и проверяет метки', async () => {
		const { deps, store, refresh, queue } = setup();
		await reconcile(deps);
		store.putRun(
			TENANT,
			run({ relationsAdded: [{ fromId: idOf('ABC-1'), toId: idOf('ABC-2') }] }),
			'x',
		);
		checkMarks(deps);
		refresh({ kind: 'item.deleted', tenant: TENANT, eventKey: 'd', workItemId: idOf('ABC-2') });
		await queue.idle();
		expect(store.copy(TENANT).items.map((i) => i.id)).not.toContain(idOf('ABC-2'));
		expect(store.rejected(TENANT).relations).toEqual([
			{ fromId: idOf('ABC-1'), toId: idOf('ABC-2') },
		]);
	});

	test('очередь склеивает повторы', async () => {
		const { deps, plane, refresh, queue } = setup();
		await reconcile(deps);
		plane.calls = [];
		for (let i = 0; i < 3; i++) refresh(touched('project:ABC', idOf('ABC-1')));
		await queue.idle();
		expect(plane.calls.filter((c) => c === 'getWorkItem')).toHaveLength(1);
	});

	test('всплеск: 100 задач и 10 повторов первой — по одному чтению на задачу', async () => {
		const tasks = Array.from({ length: 100 }, (_, i) => ({ key: `ABC-${i + 1}` }));
		const { deps, plane, refresh, queue } = setup({ tasks, edges: [] });
		await reconcile(deps);
		plane.calls = [];
		const read: string[] = [];
		const getWorkItem = plane.getWorkItem.bind(plane);
		plane.getWorkItem = (projectId, id) => (read.push(id), getWorkItem(projectId, id));
		// one tick: Plane sends a status change twice (fields `state_id` and `state`)
		for (const t of tasks) refresh(touched('project:ABC', idOf(t.key)));
		for (let i = 0; i < 10; i++) refresh(touched('project:ABC', idOf('ABC-1')));
		await queue.idle();
		expect(plane.calls.filter((c) => c === 'getWorkItem')).toHaveLength(100);
		expect(plane.calls.filter((c) => c === 'getRelations')).toHaveLength(100);
		expect(read.filter((id) => id === idOf('ABC-1'))).toHaveLength(1);
		expect(new Set(read).size).toBe(100);
	});

	test('событие после начала чтения ставит ещё одно чтение', async () => {
		const { deps, plane, refresh, queue } = setup();
		await reconcile(deps);
		plane.calls = [];
		refresh(touched('project:ABC', idOf('ABC-1')));
		// the first job has yielded and left `pending`: its read is under way
		await Promise.resolve();
		await Promise.resolve();
		refresh(touched('project:ABC', idOf('ABC-1')));
		await queue.idle();
		expect(plane.calls.filter((c) => c === 'getWorkItem')).toHaveLength(2);
	});

	test('снятие связи без проекта: задача в копии', async () => {
		const { deps, store, plane, refresh, queue } = setup();
		await reconcile(deps);
		plane.relations.set(idOf('ABC-1'), []);
		plane.relations.set(idOf('ABC-2'), [
			{ from: idOf('ABC-2'), to: idOf('DEF-1'), type: 'relates' },
		]);
		plane.calls = [];
		refresh(touched(null, idOf('ABC-1')));
		await queue.idle();
		expect(plane.calls).toEqual(['getWorkItem', 'getRelations']);
		expect(store.copy(TENANT).edges.map(edgeKey)).toEqual([
			`relates|${idOf('ABC-2')}|${idOf('DEF-1')}`,
		]);
	});

	test('снятие связи без проекта: задачи нет в копии', async () => {
		const { deps, plane, refresh, queue, logs } = setup();
		await reconcile(deps);
		plane.calls = [];
		refresh(touched(null, 'item:nowhere'));
		await queue.idle();
		expect(plane.calls).toEqual([]);
		expect(logs.filter((l) => l.event === 'plane.unknown_item')).toEqual([
			{ event: 'plane.unknown_item', tenant: TENANT, workItemId: 'item:nowhere' },
		]);
	});

	test('задача с неизвестным состоянием кладётся в копию и просит сверку', async () => {
		const { deps, store, plane, logs, reconciles } = setup();
		await reconcile(deps);
		const item = plane.items.get(idOf('ABC-1'))!;
		item.stateId = 'state:new';
		await refreshItem(deps, 'project:ABC', idOf('ABC-1'));
		expect(store.copy(TENANT).items.find((i) => i.id === idOf('ABC-1'))?.stateId).toBe('state:new');
		expect(logs.filter((l) => l.event === 'sync.stale_copy')).toEqual([
			{
				event: 'sync.stale_copy',
				level: 'warn',
				tenant: TENANT,
				workItemId: idOf('ABC-1'),
				projectId: 'project:ABC',
				stateId: 'state:new',
			},
		]);
		expect(reconciles).toHaveLength(1);
	});

	test('задача с неизвестным проектом просит сверку', async () => {
		const { deps, plane, reconciles } = setup();
		await reconcile(deps);
		plane.items.get(idOf('ABC-1'))!.projectId = 'project:new';
		await refreshItem(deps, 'project:new', idOf('ABC-1'));
		expect(reconciles).toHaveLength(1);
	});

	test('известные состояние и проект не просят сверку', async () => {
		const { deps, reconciles, logs } = setup();
		await reconcile(deps);
		await refreshItem(deps, 'project:ABC', idOf('ABC-1'));
		expect(reconciles).toHaveLength(0);
		expect(logs.filter((l) => l.event === 'sync.stale_copy')).toEqual([]);
	});

	test('позднее событие с проектом дополняет ожидающее без проекта', async () => {
		const { deps, store, plane, refresh, queue } = setup();
		await reconcile(deps);
		store.deleteItem(TENANT, idOf('ABC-1'));
		plane.calls = [];
		let release!: () => void;
		queue.push('blocker', () => new Promise<void>((resolve) => (release = resolve)));
		refresh(touched(null, idOf('ABC-1')));
		refresh(touched('project:ABC', idOf('ABC-1')));
		release();
		await queue.idle();
		expect(store.copy(TENANT).items.map((i) => i.id)).toContain(idOf('ABC-1'));
		expect(plane.calls.filter((c) => c === 'getWorkItem')).toHaveLength(1);
	});

	test('позднее событие с другим проектом заменяет ожидающее', async () => {
		const { deps, store, plane, refresh, queue } = setup();
		await reconcile(deps);
		store.deleteItem(TENANT, idOf('ABC-1'));
		plane.calls = [];
		let release!: () => void;
		queue.push('blocker', () => new Promise<void>((resolve) => (release = resolve)));
		refresh(touched('project:OLD', idOf('ABC-1')));
		refresh(touched('project:ABC', idOf('ABC-1')));
		release();
		await queue.idle();
		// a read with the old project would get null and delete the item
		expect(store.copy(TENANT).items.map((i) => i.id)).toContain(idOf('ABC-1'));
		expect(plane.calls.filter((c) => c === 'getWorkItem')).toHaveLength(1);
	});

	test('сбой push не оставляет задачу в ожидающих', async () => {
		const { deps, plane, queue } = setup();
		await reconcile(deps);
		let first = true;
		const flaky = {
			push: (label: string, job: () => Promise<void>) => {
				if (first) {
					first = false;
					throw new Error('boom');
				}
				queue.push(label, job);
			},
		} as unknown as SerialQueue;
		const refresh = createRefresher(deps, flaky);
		plane.calls = [];
		refresh(touched('project:ABC', idOf('ABC-1')));
		refresh(touched('project:ABC', idOf('ABC-1')));
		await queue.idle();
		expect(plane.calls.filter((c) => c === 'getWorkItem')).toHaveLength(1);
	});

	test('сбой push одной задачи не отменяет остальные в событии', async () => {
		const { deps, plane, queue, logs } = setup();
		await reconcile(deps);
		let first = true;
		const flaky = {
			push: (label: string, job: () => Promise<void>) => {
				if (first) {
					first = false;
					throw new Error('boom');
				}
				queue.push(label, job);
			},
		} as unknown as SerialQueue;
		const refresh = createRefresher(deps, flaky);
		plane.calls = [];
		refresh(touched('project:ABC', idOf('ABC-1'), idOf('ABC-2')));
		await queue.idle();
		expect(plane.calls.filter((c) => c === 'getWorkItem')).toHaveLength(1);
		expect(logs.filter((l) => l.event === 'sync.enqueue_failed')).toHaveLength(1);
	});

	test('сбой постановки в очередь логируется и не выбрасывается', () => {
		const { deps, logs } = setup();
		const broken = {
			push: () => {
				throw new Error('boom');
			},
		} as unknown as SerialQueue;
		const refresh = createRefresher(deps, broken);
		expect(() => refresh(touched('project:ABC', idOf('ABC-1')))).not.toThrow();
		expect(logs).toEqual([
			{ event: 'sync.enqueue_failed', level: 'error', tenant: TENANT, error: 'boom' },
		]);
	});

	test('ошибка Plane в событии не выбрасывается из обработчика', async () => {
		const { deps, plane, refresh, queue } = setup();
		await reconcile(deps);
		plane.failNext('getWorkItem', new PlaneApiError(404, 'GET', '/x'));
		expect(() => refresh(touched('project:ABC', idOf('ABC-1')))).not.toThrow();
		await queue.idle();
	});
});

describe('метки агента', () => {
	test('метка агента: не видна → видна → пропала', async () => {
		const { deps, store, plane, queue, refresh } = setup();
		await reconcile(deps);
		const a = idOf('ABC-2');
		const b = idOf('DEF-1');
		const labelId = 'label:ABC:код:x';
		plane.labels.push({ id: labelId, projectId: 'project:ABC', name: 'код:x' });
		await reconcile(deps);
		const accepted = await acceptRun(
			deps,
			run({
				relationsAdded: [{ fromId: a, toId: b }],
				labelsAdded: [{ itemId: a, label: 'код:x' }],
			}),
			refresh,
		);
		expect(accepted).toBe(true);
		await queue.idle();
		// Plane has neither the link nor the label yet
		expect(store.marks(TENANT).map((m) => [m.confirmedAt, m.rejectedAt])).toEqual([
			[null, null],
			[null, null],
		]);

		// both appear
		plane.relations.set(a, [{ from: a, to: b, type: 'blocks' }]);
		plane.relations.set(b, [{ from: a, to: b, type: 'blocks' }]);
		plane.items.get(a)!.labelIds = [labelId];
		await refreshItem(deps, 'project:ABC', a);
		expect(store.marks(TENANT).map((m) => [m.confirmedAt, m.rejectedAt])).toEqual([
			[NOW.toISOString(), null],
			[NOW.toISOString(), null],
		]);

		// both vanish
		plane.relations.set(a, []);
		plane.relations.set(b, []);
		plane.items.get(a)!.labelIds = [];
		await refreshItem(deps, 'project:ABC', a);
		expect(store.marks(TENANT).map((m) => [m.confirmedAt, m.rejectedAt])).toEqual([
			[NOW.toISOString(), NOW.toISOString()],
			[NOW.toISOString(), NOW.toISOString()],
		]);
		expect(store.rejected(TENANT)).toEqual({
			relations: [{ fromId: a, toId: b }],
			labels: [{ itemId: a, label: 'код:x' }],
		});
	});

	test('метка, созданная агентом после сверки, подтягивается при обновлении задачи', async () => {
		const { deps, store, plane, queue, refresh } = setup();
		await reconcile(deps);
		const b = idOf('ABC-2');
		plane.labels.push({ id: 'label:ABC:код:web', projectId: 'project:ABC', name: 'код:web' });
		plane.items.get(b)!.labelIds.push('label:ABC:код:web');
		await acceptRun(deps, run({ labelsAdded: [{ itemId: b, label: 'код:web' }] }), refresh);
		await queue.idle();
		const view = store.copy(TENANT);
		const areas = buildGraph(view, {
			webUrl: 'https://plane.example',
			workspaceSlug: 'w',
			areaPrefix: 'код:',
			locale: 'ru',
			lastRun: null,
			now: NOW,
		}).items.find((i) => i.key === 'ABC-2')?.areas;
		expect(areas).toEqual(['код:web']);
		expect(store.marks(TENANT).map((m) => m.confirmedAt)).toEqual([NOW.toISOString()]);

		// the owner takes the label away before the next reconcile
		plane.items.get(b)!.labelIds = [];
		await refreshItem(deps, 'project:ABC', b);
		expect(store.rejected(TENANT).labels).toEqual([{ itemId: b, label: 'код:web' }]);
	});

	test('метка, переименованная в Plane, не отвергает пометку агента', async () => {
		const { deps, store, plane, queue, refresh, logs } = setup({
			tasks: [{ key: 'ABC-2', labels: ['код:web'] }],
		});
		await reconcile(deps);
		await acceptRun(
			deps,
			run({ labelsAdded: [{ itemId: idOf('ABC-2'), label: 'код:web' }] }),
			refresh,
		);
		await queue.idle();
		expect(store.marks(TENANT).map((m) => m.confirmedAt)).toEqual([NOW.toISOString()]);

		plane.labels.find((l) => l.id === 'label:ABC:код:web')!.name = 'код:app';
		await reconcile(deps);
		expect(store.rejected(TENANT).labels).toEqual([]);
		expect(store.marks(TENANT).map((m) => m.kind === 'label' && [m.label, m.confirmedAt])).toEqual([
			['код:app', NOW.toISOString()],
		]);
		expect(logs.filter((l) => l.event === 'label.renamed')).toEqual([
			{
				event: 'label.renamed',
				tenant: TENANT,
				projectId: 'project:ABC',
				labelId: 'label:ABC:код:web',
				marks: 1,
			},
		]);
	});

	test('известная метка не добавляет запрос меток', async () => {
		const { deps, plane } = setup();
		await reconcile(deps);
		plane.calls = [];
		await refreshItem(deps, 'project:ABC', idOf('ABC-1'));
		expect(plane.calls).not.toContain('listLabels');
	});

	test('отвергнутая метка логируется без названий', async () => {
		const { deps, store, plane, logs } = setup();
		await reconcile(deps);
		const a = idOf('ABC-1');
		const b = idOf('ABC-2');
		store.putRun(TENANT, run({ relationsAdded: [{ fromId: a, toId: b }] }), 'x');
		checkMarks(deps);
		plane.relations.set(a, []);
		plane.relations.set(b, []);
		await refreshItem(deps, 'project:ABC', a);
		expect(logs.filter((l) => l.event === 'mark.rejected')).toEqual([
			{ event: 'mark.rejected', tenant: TENANT, kind: 'relation', runId: 'r1', fromId: a, toId: b },
		]);
	});

	test('повторная проверка не сбрасывает подтверждение и отказ', async () => {
		const { deps, store } = setup();
		await reconcile(deps);
		const a = idOf('ABC-1');
		const b = idOf('ABC-2');
		store.putRun(TENANT, run({ relationsAdded: [{ fromId: a, toId: b }] }), 'x');
		checkMarks(deps);
		const first = store.marks(TENANT)[0]!.confirmedAt;
		checkMarks(deps, [a]);
		expect(store.marks(TENANT)[0]).toMatchObject({ confirmedAt: first, rejectedAt: null });
	});

	test('подтверждение ставится один раз и не сдвигается', async () => {
		const { deps, store } = setup();
		await reconcile(deps);
		store.putRun(
			TENANT,
			run({ relationsAdded: [{ fromId: idOf('ABC-1'), toId: idOf('ABC-2') }] }),
			'x',
		);
		checkMarks(deps);
		const later = { ...deps, now: () => new Date('2026-11-02T10:00:00.000Z') };
		checkMarks(later);
		expect(store.marks(TENANT)[0]?.confirmedAt).toBe(NOW.toISOString());
	});

	test('сверка проверяет метки: связь исчезла из Plane', async () => {
		const { deps, store, plane } = setup();
		await reconcile(deps);
		store.putRun(
			TENANT,
			run({ relationsAdded: [{ fromId: idOf('ABC-1'), toId: idOf('ABC-2') }] }),
			'x',
		);
		await reconcile(deps);
		expect(store.marks(TENANT)[0]).toMatchObject({
			confirmedAt: NOW.toISOString(),
			rejectedAt: null,
		});
		plane.relations.set(idOf('ABC-1'), []);
		plane.relations.set(idOf('ABC-2'), []);
		await reconcile(deps);
		expect(store.marks(TENANT)[0]?.rejectedAt).toBe(NOW.toISOString());
	});

	test('задача исчезла при чтении: подтверждённая метка отвергается', async () => {
		const { deps, store, plane } = setup();
		await reconcile(deps);
		store.putRun(
			TENANT,
			run({ relationsAdded: [{ fromId: idOf('ABC-1'), toId: idOf('ABC-2') }] }),
			'x',
		);
		checkMarks(deps);
		plane.items.delete(idOf('ABC-2'));
		await refreshItem(deps, 'project:ABC', idOf('ABC-2'));
		expect(store.rejected(TENANT).relations).toEqual([
			{ fromId: idOf('ABC-1'), toId: idOf('ABC-2') },
		]);
	});

	test('метка на задачу вне копии не подтверждается', async () => {
		const { deps, store } = setup();
		await reconcile(deps);
		store.putRun(TENANT, run({ labelsAdded: [{ itemId: 'item:nowhere', label: 'код:x' }] }), 'x');
		checkMarks(deps);
		expect(store.marks(TENANT)[0]).toMatchObject({ confirmedAt: null, rejectedAt: null });
	});

	test('отказ ставится один раз', async () => {
		const { deps, store, logs } = setup();
		await reconcile(deps);
		const a = idOf('ABC-1');
		store.putRun(TENANT, run({ relationsAdded: [{ fromId: a, toId: idOf('DEF-1') }] }), 'x');
		store.setMark(
			TENANT,
			{ kind: 'relation', fromId: a, toId: idOf('DEF-1') },
			{ confirmedAt: 'c', rejectedAt: 'r' },
		);
		checkMarks(deps);
		expect(store.marks(TENANT)[0]?.rejectedAt).toBe('r');
		expect(logs.filter((l) => l.event === 'mark.rejected')).toEqual([]);
	});

	test('проход с одними метками просит чтение их задач', async () => {
		const { deps } = setup();
		const events: PlaneEvent[] = [];
		await acceptRun(deps, run({ labelsAdded: [{ itemId: 'solo', label: 'код:x' }] }), (ev) =>
			events.push(ev),
		);
		expect(events.map((e) => (e.kind === 'item.touched' ? e.workItemIds : []))).toEqual([['solo']]);
	});

	test('пустой проход не просит чтения', async () => {
		const { deps } = setup();
		const events: PlaneEvent[] = [];
		expect(await acceptRun(deps, run(), (ev) => events.push(ev))).toBe(true);
		expect(events).toEqual([]);
	});

	test('повтор прохода не перечитывает задачи', async () => {
		const { deps, plane, queue, refresh } = setup();
		await reconcile(deps);
		const r = run({ relationsAdded: [{ fromId: idOf('ABC-1'), toId: idOf('ABC-2') }] });
		expect(await acceptRun(deps, r, refresh)).toBe(true);
		await queue.idle();
		const calls = [...plane.calls];
		expect(await acceptRun(deps, r, refresh)).toBe(false);
		await queue.idle();
		expect(plane.calls).toEqual(calls);
	});

	test('новый проход просит чтение каждой задачи один раз', async () => {
		const { deps } = setup();
		const events: PlaneEvent[] = [];
		const r = run({
			runId: 'r9',
			relationsAdded: [
				{ fromId: 'a', toId: 'b' },
				{ fromId: 'b', toId: 'c' },
			],
			labelsAdded: [{ itemId: 'a', label: 'код:x' }],
		});
		await acceptRun(deps, r, (ev) => events.push(ev));
		expect(events).toEqual([
			{
				kind: 'item.touched',
				tenant: TENANT,
				eventKey: 'agent-run:r9',
				projectId: null,
				workItemIds: ['a', 'b', 'c'],
			},
		]);
	});
});

/** One tenant behind `createTenantSync`: the clock and the timers are driven by hand. */
function tenantWorld(spec: CopySpec = SPEC) {
	const plane = new FakePlane();
	seed(plane, copyOf(spec));
	const store = new Store(':memory:');
	const logs: LogEntry[] = [];
	const clock = { ms: NOW.getTime() };
	const { timers, armed, after } = handTimers();
	const sync = createTenantSync({
		tenant: TENANT,
		plane,
		store,
		log: (e) => logs.push(e),
		now: () => clock.ms,
		after,
	});
	const ready = async () => {
		sync.start();
		await sync.idle();
	};
	return { plane, store, logs, clock, timers, armed, sync, ready };
}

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
				at: expect.stringMatching(/^test\/sync\.test\.ts:\d+$/),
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
