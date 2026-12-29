import { PlaneApiError } from '@alxwlw/plane-app/http';
import { readDelivery } from '@alxwlw/plane-app/webhook';
import { describe, expect, test } from 'bun:test';

import type { CopyView } from '../src/contract.ts';
import { buildGraph } from '../src/graph.ts';
import { parsePlaneDelivery } from '../src/plane/webhook.ts';
import { copyOf, idOf } from './copy-builder.ts';
import {
	fireReconcile,
	gate,
	NOW,
	run,
	SPEC,
	TENANT,
	tenantWorld,
	touched,
	type World,
} from './sync-world.ts';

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

const MIN = 60_000;
/** A reconcile that ended at NOW: the daily one is next, or the retry after a failure. */
const DAILY = [Date.parse('2026-11-02T03:00:00.000Z') - NOW.getTime()];
const RETRY = [10 * MIN];
const delays = (w: World) => w.armed().map((t) => t.ms);

/** Takes one event of a task and waits for the queue. */
async function refresh(w: World, projectId: string | null, key: string) {
	w.sync.accept(touched(projectId, idOf(key)));
	await w.sync.idle();
}

/** Plane hides an archived work item: its read is 404. */
function archive(w: World, key: string) {
	w.plane.server.archive(idOf(key));
}

/** Plane drops the `blocks` relation between two work items. */
function unblock(w: World, from: string, to: string) {
	const { server } = w.plane;
	server.relations = server.relations.filter(
		(r) => r.type !== 'blocks' || r.from !== from || r.to !== to,
	);
}

/** The ids `getWorkItem` is asked for, in order. */
function reads(w: World): string[] {
	const ids: string[] = [];
	const real = w.plane.getWorkItem.bind(w.plane);
	w.plane.getWorkItem = (projectId, id) => {
		ids.push(id);
		return real(projectId, id);
	};
	return ids;
}

describe('reconcile', () => {
	test('сверка заполняет копию', async () => {
		const w = tenantWorld();
		await w.ready();
		expect(delays(w)).toEqual(DAILY);
		const seeded = copyOf({ ...SPEC, syncedAt: NOW.toISOString() });
		// Plane does not list the triage state of a project.
		const expected = { ...seeded, states: seeded.states.filter((s) => s.group !== 'triage') };
		expect(normalized(w.store.copy(TENANT))).toEqual(normalized(expected));
		const done = w.logs.find((l) => l.event === 'sync.done');
		expect(done).toMatchObject({ tenant: TENANT, projects: 2, items: 3, edges: 2 });
	});
});

describe('reconcile: модули', () => {
	test('модуль без задач остаётся в копии', async () => {
		const spec = { ...SPEC, moduleItems: { Empty: [] } };
		const w = tenantWorld(spec);
		await w.ready();
		expect(byId(w.store.copy(TENANT).modules)).toEqual(byId(copyOf(spec).modules));
	});
});

describe('reconcile: журнал', () => {
	test('sync.done несёт длительность по часам зависимостей', async () => {
		const w = tenantWorld();
		const list = w.plane.listProjects.bind(w.plane);
		w.plane.listProjects = () => {
			w.clock.ms += 250;
			return list();
		};
		await w.ready();
		expect(w.logs.find((l) => l.event === 'sync.done')).toMatchObject({ ms: 250 });
	});
});

describe('обновление задачи и очередь событий', () => {
	test('событие обновляет задачу и её рёбра', async () => {
		const w = tenantWorld();
		await w.ready();
		w.plane.server.items.get(idOf('ABC-1'))!.name = 'Renamed';
		w.plane.server.relations.push({ from: idOf('DEF-1'), to: idOf('ABC-1'), type: 'blocks' });
		await refresh(w, 'project:ABC', 'ABC-1');
		const copy = w.store.copy(TENANT);
		expect(copy.items.find((i) => i.id === idOf('ABC-1'))?.name).toBe('Renamed');
		expect(copy.edges.map(edgeKey).sort()).toEqual(
			[
				`blocks|${idOf('ABC-1')}|${idOf('ABC-2')}`,
				`blocks|${idOf('DEF-1')}|${idOf('ABC-1')}`,
				`relates|${idOf('ABC-2')}|${idOf('DEF-1')}`,
			].sort(),
		);
	});

	// DX-330: Plane answers 403, not 404, for a work item the project no longer has, and the read is dropped.
	test.failing('DX-330: удалённая задача удаляется с рёбрами', async () => {
		const w = tenantWorld();
		await w.ready();
		w.plane.server.items.delete(idOf('ABC-2'));
		await refresh(w, 'project:ABC', 'ABC-2');
		const copy = w.store.copy(TENANT);
		expect(copy.items.map((i) => i.id).sort()).toEqual([idOf('ABC-1'), idOf('DEF-1')]);
		expect(copy.edges).toEqual([]);
	});

	test('заархивированная задача удаляется с рёбрами', async () => {
		const w = tenantWorld();
		await w.ready();
		archive(w, 'ABC-2');
		await refresh(w, 'project:ABC', 'ABC-2');
		const copy = w.store.copy(TENANT);
		expect(copy.items.map((i) => i.id).sort()).toEqual([idOf('ABC-1'), idOf('DEF-1')]);
		expect(copy.edges).toEqual([]);
	});

	test('удаление по событию убирает задачу и проверяет метки', async () => {
		const w = tenantWorld();
		await w.ready();
		await w.sync.acceptRun(
			run({ relationsAdded: [{ fromId: idOf('ABC-1'), toId: idOf('ABC-2') }] }),
		);
		await w.sync.idle();
		w.sync.accept({
			kind: 'item.deleted',
			tenant: TENANT,
			eventKey: 'd',
			workItemId: idOf('ABC-2'),
		});
		await w.sync.idle();
		expect(w.store.copy(TENANT).items.map((i) => i.id)).not.toContain(idOf('ABC-2'));
		expect(w.store.rejected(TENANT).relations).toEqual([
			{ fromId: idOf('ABC-1'), toId: idOf('ABC-2') },
		]);
	});

	test('очередь склеивает повторы', async () => {
		const w = tenantWorld();
		await w.ready();
		w.plane.calls.length = 0;
		for (let i = 0; i < 3; i++) w.sync.accept(touched('project:ABC', idOf('ABC-1')));
		await w.sync.idle();
		expect(w.plane.calls.filter((c) => c === 'getWorkItem')).toHaveLength(1);
	});

	test('всплеск: 100 задач и 10 повторов первой — по одному чтению на задачу', async () => {
		const tasks = Array.from({ length: 100 }, (_, i) => ({ key: `ABC-${i + 1}` }));
		const w = tenantWorld({ tasks, edges: [] });
		await w.ready();
		w.plane.calls.length = 0;
		const read = reads(w);
		// one tick: Plane sends a status change twice (fields `state_id` and `state`)
		for (const t of tasks) w.sync.accept(touched('project:ABC', idOf(t.key)));
		for (let i = 0; i < 10; i++) w.sync.accept(touched('project:ABC', idOf('ABC-1')));
		await w.sync.idle();
		expect(w.plane.calls.filter((c) => c === 'getWorkItem')).toHaveLength(100);
		expect(w.plane.calls.filter((c) => c === 'getRelations')).toHaveLength(100);
		expect(read.filter((id) => id === idOf('ABC-1'))).toHaveLength(1);
		expect(new Set(read).size).toBe(100);
	});

	test('событие после начала чтения ставит ещё одно чтение', async () => {
		const w = tenantWorld();
		await w.ready();
		w.plane.calls.length = 0;
		w.sync.accept(touched('project:ABC', idOf('ABC-1')));
		// the first job has left `pending` once its read is under way
		for (let i = 0; i < 100 && w.plane.calls.length === 0; i++) await Promise.resolve();
		expect(w.plane.calls).toEqual(['getWorkItem']);
		w.sync.accept(touched('project:ABC', idOf('ABC-1')));
		await w.sync.idle();
		expect(w.plane.calls.filter((c) => c === 'getWorkItem')).toHaveLength(2);
	});

	test('снятие связи без проекта: задача в копии', async () => {
		const w = tenantWorld();
		await w.ready();
		// ABC-1 blocked ABC-2; only ABC-2 relates DEF-1 is left
		w.plane.server.relations = w.plane.server.relations.filter((r) => r.type === 'relates');
		w.plane.calls.length = 0;
		await refresh(w, null, 'ABC-1');
		expect(w.plane.calls).toEqual(['getWorkItem', 'getRelations']);
		expect(w.store.copy(TENANT).edges.map(edgeKey)).toEqual([
			`relates|${idOf('ABC-2')}|${idOf('DEF-1')}`,
		]);
	});

	test('снятие связи без проекта: задачи нет в копии', async () => {
		const w = tenantWorld();
		await w.ready();
		w.plane.calls.length = 0;
		w.sync.accept(touched(null, 'item:nowhere'));
		await w.sync.idle();
		expect(w.plane.calls).toEqual([]);
		expect(w.logs.filter((l) => l.event === 'plane.unknown_item')).toEqual([
			{ event: 'plane.unknown_item', tenant: TENANT, workItemId: 'item:nowhere' },
		]);
	});

	test('задача с неизвестным состоянием кладётся в копию и просит сверку', async () => {
		const w = tenantWorld();
		await w.ready();
		w.plane.server.items.get(idOf('ABC-1'))!.state = 'state:new';
		await refresh(w, 'project:ABC', 'ABC-1');
		expect(w.store.copy(TENANT).items.find((i) => i.id === idOf('ABC-1'))?.stateId).toBe(
			'state:new',
		);
		expect(w.logs.filter((l) => l.event === 'sync.stale_copy')).toEqual([
			{
				event: 'sync.stale_copy',
				level: 'warn',
				tenant: TENANT,
				workItemId: idOf('ABC-1'),
				projectId: 'project:ABC',
				stateId: 'state:new',
			},
		]);
		expect(delays(w)).toEqual(RETRY);
	});

	test('задача с неизвестным проектом просит сверку', async () => {
		const w = tenantWorld();
		await w.ready();
		w.plane.server.addProject({ id: 'project:new', identifier: 'NEW' });
		w.plane.server.items.get(idOf('ABC-1'))!.project = 'project:new';
		await refresh(w, 'project:new', 'ABC-1');
		expect(delays(w)).toEqual(RETRY);
	});

	test('известные состояние и проект не просят сверку', async () => {
		const w = tenantWorld();
		await w.ready();
		await refresh(w, 'project:ABC', 'ABC-1');
		expect(delays(w)).toEqual(DAILY);
		expect(w.logs.filter((l) => l.event === 'sync.stale_copy')).toEqual([]);
	});

	test('позднее событие с проектом дополняет ожидающее без проекта', async () => {
		const w = tenantWorld();
		await w.ready();
		w.store.deleteItem(TENANT, idOf('ABC-1'));
		const read = reads(w);
		const release = gate(w, 'getWorkItem');
		// holds the queue while the two events of ABC-1 wait
		w.sync.accept(touched('project:DEF', idOf('DEF-1')));
		w.sync.accept(touched(null, idOf('ABC-1')));
		w.sync.accept(touched('project:ABC', idOf('ABC-1')));
		release();
		await w.sync.idle();
		expect(w.store.copy(TENANT).items.map((i) => i.id)).toContain(idOf('ABC-1'));
		expect(read.filter((id) => id === idOf('ABC-1'))).toHaveLength(1);
	});

	test('позднее событие без проекта не стирает проект ожидающего', async () => {
		const w = tenantWorld();
		await w.ready();
		w.store.deleteItem(TENANT, idOf('ABC-1'));
		const release = gate(w, 'getWorkItem');
		// holds the queue while the two events of ABC-1 wait
		w.sync.accept(touched('project:DEF', idOf('DEF-1')));
		w.sync.accept(touched('project:ABC', idOf('ABC-1')));
		w.sync.accept(touched(null, idOf('ABC-1')));
		release();
		await w.sync.idle();
		expect(w.store.copy(TENANT).items.map((i) => i.id)).toContain(idOf('ABC-1'));
		expect(w.logs.filter((l) => l.event === 'plane.unknown_item')).toEqual([]);
	});

	test('позднее событие с другим проектом заменяет ожидающее', async () => {
		const w = tenantWorld();
		await w.ready();
		w.store.deleteItem(TENANT, idOf('ABC-1'));
		const read = reads(w);
		const release = gate(w, 'getWorkItem');
		w.sync.accept(touched('project:DEF', idOf('DEF-1')));
		w.sync.accept(touched('project:OLD', idOf('ABC-1')));
		w.sync.accept(touched('project:ABC', idOf('ABC-1')));
		release();
		await w.sync.idle();
		// a read with the old project would be refused and the item stay missing
		expect(w.store.copy(TENANT).items.map((i) => i.id)).toContain(idOf('ABC-1'));
		expect(read.filter((id) => id === idOf('ABC-1'))).toHaveLength(1);
	});

	test('ошибка Plane в событии не выбрасывается из обработчика', async () => {
		const w = tenantWorld();
		await w.ready();
		w.plane.failNext('getWorkItem', new PlaneApiError(404, 'GET', '/x'));
		expect(() => w.sync.accept(touched('project:ABC', idOf('ABC-1')))).not.toThrow();
		await w.sync.idle();
		// the dropped read leaves nothing behind: the next event of the task reads it again
		const read = reads(w);
		await refresh(w, 'project:ABC', 'ABC-1');
		expect(read).toEqual([idOf('ABC-1')]);
	});
});

describe('метки агента', () => {
	test('метка агента: не видна → видна → пропала', async () => {
		const w = tenantWorld();
		const { plane, store, sync } = w;
		await w.ready();
		const a = idOf('ABC-2');
		const b = idOf('DEF-1');
		const labelId = 'label:ABC:код:x';
		plane.server.addLabel({ id: labelId, project: 'project:ABC', name: 'код:x' });
		await fireReconcile(w);
		const accepted = await sync.acceptRun(
			run({
				relationsAdded: [{ fromId: a, toId: b }],
				labelsAdded: [{ itemId: a, label: 'код:x' }],
			}),
		);
		expect(accepted).toBe(true);
		await sync.idle();
		// Plane has neither the link nor the label yet
		expect(store.marks(TENANT).map((m) => [m.confirmedAt, m.rejectedAt])).toEqual([
			[null, null],
			[null, null],
		]);

		// both appear
		plane.server.relations.push({ from: a, to: b, type: 'blocks' });
		plane.server.items.get(a)!.labels = [labelId];
		await refresh(w, 'project:ABC', 'ABC-2');
		expect(store.marks(TENANT).map((m) => [m.confirmedAt, m.rejectedAt])).toEqual([
			[NOW.toISOString(), null],
			[NOW.toISOString(), null],
		]);

		// both vanish
		unblock(w, a, b);
		plane.server.items.get(a)!.labels = [];
		await refresh(w, 'project:ABC', 'ABC-2');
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
		const w = tenantWorld();
		const { plane, store, sync } = w;
		await w.ready();
		const b = idOf('ABC-2');
		plane.server.addLabel({ id: 'label:ABC:код:web', project: 'project:ABC', name: 'код:web' });
		plane.server.items.get(b)!.labels!.push('label:ABC:код:web');
		await sync.acceptRun(run({ labelsAdded: [{ itemId: b, label: 'код:web' }] }));
		await sync.idle();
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
		plane.server.items.get(b)!.labels = [];
		await refresh(w, 'project:ABC', 'ABC-2');
		expect(store.rejected(TENANT).labels).toEqual([{ itemId: b, label: 'код:web' }]);
	});

	test('метка, переименованная в Plane, не отвергает пометку агента', async () => {
		const w = tenantWorld({ tasks: [{ key: 'ABC-2', labels: ['код:web'] }] });
		const { plane, store, sync, logs } = w;
		await w.ready();
		await sync.acceptRun(run({ labelsAdded: [{ itemId: idOf('ABC-2'), label: 'код:web' }] }));
		await sync.idle();
		expect(store.marks(TENANT).map((m) => m.confirmedAt)).toEqual([NOW.toISOString()]);

		plane.server.labels.get('label:ABC:код:web')!.name = 'код:app';
		await fireReconcile(w);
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

	test('рядом с известной меткой новая всё равно подтягивается', async () => {
		const w = tenantWorld({ tasks: [{ key: 'ABC-2', labels: ['код:web'] }] });
		const { plane, store } = w;
		await w.ready();
		plane.server.addLabel({ id: 'label:ABC:код:new', project: 'project:ABC', name: 'код:new' });
		plane.server.items.get(idOf('ABC-2'))!.labels!.push('label:ABC:код:new');
		await refresh(w, 'project:ABC', 'ABC-2');
		expect(store.copy(TENANT).labels.map((l) => l.name)).toContain('код:new');
	});

	test('переименование видно в логе и тогда, когда метки перечитаны ради одной задачи', async () => {
		const w = tenantWorld({ tasks: [{ key: 'ABC-2', labels: ['код:web'] }] });
		const { plane, logs } = w;
		await w.ready();
		plane.server.labels.get('label:ABC:код:web')!.name = 'код:app';
		plane.server.addLabel({ id: 'label:ABC:код:new', project: 'project:ABC', name: 'код:new' });
		plane.server.items.get(idOf('ABC-2'))!.labels!.push('label:ABC:код:new');
		await refresh(w, 'project:ABC', 'ABC-2');
		expect(logs.filter((l) => l.event === 'label.renamed').map((l) => l.labelId)).toEqual([
			'label:ABC:код:web',
		]);
	});

	test('связь в обратную сторону не подтверждает пометку агента', async () => {
		const w = tenantWorld();
		const { plane, store, sync } = w;
		await w.ready();
		const [a, b] = [idOf('ABC-1'), idOf('ABC-2')];
		plane.server.relations = [{ type: 'blocks', from: b, to: a }];
		await sync.acceptRun(run({ relationsAdded: [{ fromId: a, toId: b }] }));
		await sync.idle();
		expect(store.marks(TENANT).map((m) => m.confirmedAt)).toEqual([null]);
	});

	test('известная метка не добавляет запрос меток', async () => {
		const w = tenantWorld();
		await w.ready();
		w.plane.calls.length = 0;
		await refresh(w, 'project:ABC', 'ABC-1');
		expect(w.plane.calls).not.toContain('listLabels');
	});

	test('обновление задачи проверяет метки соседей по связи', async () => {
		// the neighbours sit on both ends of the edges of ABC-2
		const w = tenantWorld({
			tasks: [
				{ key: 'ABC-1', labels: ['код:api'] },
				{ key: 'ABC-2' },
				{ key: 'DEF-1', labels: ['код:web'] },
			],
			edges: SPEC.edges,
		});
		await w.ready();
		// stored without a read of its tasks, so nothing has checked these marks yet
		w.store.putRun(
			TENANT,
			run({
				labelsAdded: [
					{ itemId: idOf('ABC-1'), label: 'код:api' },
					{ itemId: idOf('DEF-1'), label: 'код:web' },
				],
			}),
			'x',
		);
		await refresh(w, 'project:ABC', 'ABC-2');
		expect(w.store.marks(TENANT).map((m) => m.confirmedAt)).toEqual([
			NOW.toISOString(),
			NOW.toISOString(),
		]);
	});

	test('отвергнутая метка логируется без названий', async () => {
		const w = tenantWorld();
		const { sync, logs } = w;
		await w.ready();
		const a = idOf('ABC-1');
		const b = idOf('ABC-2');
		await sync.acceptRun(run({ relationsAdded: [{ fromId: a, toId: b }] }));
		await sync.idle();
		unblock(w, a, b);
		await refresh(w, 'project:ABC', 'ABC-1');
		expect(logs.filter((l) => l.event === 'mark.rejected')).toEqual([
			{ event: 'mark.rejected', tenant: TENANT, kind: 'relation', runId: 'r1', fromId: a, toId: b },
		]);
	});

	test('повторная проверка не сбрасывает подтверждение и отказ', async () => {
		const w = tenantWorld();
		const { store, sync } = w;
		await w.ready();
		const a = idOf('ABC-1');
		const b = idOf('ABC-2');
		await sync.acceptRun(run({ relationsAdded: [{ fromId: a, toId: b }] }));
		await sync.idle();
		const first = store.marks(TENANT)[0]!.confirmedAt;
		expect(first).toBe(NOW.toISOString());
		await refresh(w, 'project:ABC', 'ABC-1');
		expect(store.marks(TENANT)[0]).toMatchObject({ confirmedAt: first, rejectedAt: null });
	});

	test('подтверждение ставится один раз и не сдвигается', async () => {
		const w = tenantWorld();
		const { store, sync } = w;
		await w.ready();
		await sync.acceptRun(run({ relationsAdded: [{ fromId: idOf('ABC-1'), toId: idOf('ABC-2') }] }));
		await sync.idle();
		w.clock.ms += 24 * 60 * MIN;
		await refresh(w, 'project:ABC', 'ABC-1');
		expect(store.marks(TENANT)[0]?.confirmedAt).toBe(NOW.toISOString());
	});

	test('сверка проверяет метки: связь исчезла из Plane', async () => {
		const w = tenantWorld();
		const { plane, store } = w;
		await w.ready();
		store.putRun(
			TENANT,
			run({ relationsAdded: [{ fromId: idOf('ABC-1'), toId: idOf('ABC-2') }] }),
			'x',
		);
		await fireReconcile(w);
		expect(store.marks(TENANT)[0]).toMatchObject({
			confirmedAt: NOW.toISOString(),
			rejectedAt: null,
		});
		unblock(w, idOf('ABC-1'), idOf('ABC-2'));
		await fireReconcile(w);
		expect(store.marks(TENANT)[0]?.rejectedAt).toBe(NOW.toISOString());
	});

	// DX-330: the 403 of a deleted work item drops the read, so nothing checks its marks.
	test.failing('DX-330: задача удалена до чтения: подтверждённая метка отвергается', async () => {
		const w = tenantWorld();
		const { plane, store, sync } = w;
		await w.ready();
		await sync.acceptRun(run({ relationsAdded: [{ fromId: idOf('ABC-1'), toId: idOf('ABC-2') }] }));
		await sync.idle();
		plane.server.items.delete(idOf('ABC-2'));
		await refresh(w, 'project:ABC', 'ABC-2');
		expect(store.rejected(TENANT).relations).toEqual([
			{ fromId: idOf('ABC-1'), toId: idOf('ABC-2') },
		]);
	});

	test('задача заархивирована до чтения: подтверждённая метка отвергается', async () => {
		const w = tenantWorld();
		const { store, sync } = w;
		await w.ready();
		await sync.acceptRun(run({ relationsAdded: [{ fromId: idOf('ABC-1'), toId: idOf('ABC-2') }] }));
		await sync.idle();
		archive(w, 'ABC-2');
		await refresh(w, 'project:ABC', 'ABC-2');
		expect(store.rejected(TENANT).relations).toEqual([
			{ fromId: idOf('ABC-1'), toId: idOf('ABC-2') },
		]);
	});

	test('метка на задачу вне копии не подтверждается', async () => {
		const w = tenantWorld();
		const { store, sync } = w;
		await w.ready();
		await sync.acceptRun(run({ labelsAdded: [{ itemId: 'item:nowhere', label: 'код:x' }] }));
		await sync.idle();
		// no read ends in a check of an unknown task: the reconcile checks every mark
		await fireReconcile(w);
		expect(store.marks(TENANT)[0]).toMatchObject({ confirmedAt: null, rejectedAt: null });
	});

	test('отказ ставится один раз', async () => {
		const w = tenantWorld();
		const { store, logs } = w;
		await w.ready();
		const a = idOf('ABC-1');
		store.putRun(TENANT, run({ relationsAdded: [{ fromId: a, toId: idOf('DEF-1') }] }), 'x');
		store.setMark(
			TENANT,
			{ kind: 'relation', fromId: a, toId: idOf('DEF-1') },
			{ confirmedAt: 'c', rejectedAt: 'r' },
		);
		await refresh(w, 'project:ABC', 'ABC-1');
		expect(store.marks(TENANT)[0]?.rejectedAt).toBe('r');
		expect(logs.filter((l) => l.event === 'mark.rejected')).toEqual([]);
	});

	test('проход с одними метками просит чтение их задач', async () => {
		const w = tenantWorld();
		await w.ready();
		await w.sync.acceptRun(run({ labelsAdded: [{ itemId: 'solo', label: 'код:x' }] }));
		await w.sync.idle();
		expect(w.logs.filter((l) => l.event === 'plane.unknown_item')).toEqual([
			{ event: 'plane.unknown_item', tenant: TENANT, workItemId: 'solo' },
		]);
	});

	test('пустой проход не просит чтения', async () => {
		const w = tenantWorld();
		await w.ready();
		const calls = [...w.plane.calls];
		const logs = [...w.logs];
		expect(await w.sync.acceptRun(run())).toBe(true);
		await w.sync.idle();
		expect(w.plane.calls).toEqual(calls);
		// a read of a task the copy lacks calls nothing, but says so in the log
		expect(w.logs).toEqual(logs);
	});

	test('повтор прохода не перечитывает задачи', async () => {
		const w = tenantWorld();
		await w.ready();
		const r = run({ relationsAdded: [{ fromId: idOf('ABC-1'), toId: idOf('ABC-2') }] });
		expect(await w.sync.acceptRun(r)).toBe(true);
		await w.sync.idle();
		const calls = [...w.plane.calls];
		expect(await w.sync.acceptRun(r)).toBe(false);
		await w.sync.idle();
		expect(w.plane.calls).toEqual(calls);
	});

	test('новый проход просит чтение каждой задачи один раз', async () => {
		const w = tenantWorld();
		await w.ready();
		const read = reads(w);
		await w.sync.acceptRun(
			run({
				runId: 'r9',
				relationsAdded: [
					{ fromId: idOf('ABC-1'), toId: idOf('ABC-2') },
					{ fromId: idOf('ABC-2'), toId: idOf('DEF-1') },
				],
				labelsAdded: [{ itemId: idOf('ABC-1'), label: 'код:x' }],
			}),
		);
		await w.sync.idle();
		expect(read).toEqual([idOf('ABC-1'), idOf('ABC-2'), idOf('DEF-1')]);
		// the run names no project: each task is read in its own, or it would be deleted
		expect(w.store.copy(TENANT).items).toHaveLength(3);
	});

	test('база недоступна: проход агента отклоняется, а не бросает', async () => {
		const { store, sync, ready } = tenantWorld();
		await ready();
		store.close();
		let answer: Promise<boolean> | undefined;
		expect(() => {
			answer = sync.acceptRun(run());
		}).not.toThrow();
		await expect(answer).rejects.toThrow();
	});
});

describe('a work item transferred to another project', () => {
	const SPEC_MOVE = {
		tasks: [{ key: 'ABC-1', labels: ['area:api'] }, { key: 'ABC-2' }, { key: 'DEF-1' }],
		edges: [['ABC-1', 'blocks', 'ABC-2'] as [string, 'blocks', string]],
	};
	const moved = idOf('ABC-1');

	/** The webhook of the transfer, as the service parses it. */
	const webhook = (projectId: string) =>
		parsePlaneDelivery(
			readDelivery(
				TENANT,
				new Headers({ 'x-plane-delivery': 'd1' }),
				JSON.stringify({
					event: 'issue',
					action: 'transferred',
					data: { id: moved, project: projectId },
				}),
			),
		)!;
	const rows = (w: World) => w.store.copy(TENANT).items.filter((i) => i.id === moved);
	const BLOCKS = [`blocks|${moved}|${idOf('ABC-2')}`];

	test('one row in the new project: new number, same relation, labels of the new project', async () => {
		const w = tenantWorld(SPEC_MOVE);
		await w.ready();
		expect(rows(w).map((i) => [i.projectId, i.sequenceId])).toEqual([['project:ABC', 1]]);
		// made after the reconcile: the copy learns it only by reading the labels of the new project
		w.plane.server.addLabel({ id: 'label:DEF:area:api', project: 'project:DEF', name: 'area:api' });
		w.plane.server.transfer(moved, 'project:DEF');

		w.sync.accept(webhook('project:DEF'));
		await w.sync.idle();

		expect(rows(w).map((i) => [i.projectId, i.sequenceId, i.labelIds])).toEqual([
			['project:DEF', 2, ['label:DEF:area:api']],
		]);
		expect(w.store.copy(TENANT).edges.map(edgeKey)).toEqual(BLOCKS);
		expect(w.store.copy(TENANT).labels).toContainEqual({
			id: 'label:DEF:area:api',
			projectId: 'project:DEF',
			name: 'area:api',
		});
		expect(w.logs.filter((l) => l.event === 'sync.stale_copy')).toEqual([]);
	});

	test('a project the copy does not know: the row is kept and a reconcile is asked for', async () => {
		const w = tenantWorld(SPEC_MOVE);
		await w.ready();
		w.plane.server.addProject({ id: 'project:new', identifier: 'NEW' });
		w.plane.server.addState({
			id: 'state:new:started',
			project: 'project:new',
			name: 'State started',
			group: 'started',
		});
		w.plane.server.transfer(moved, 'project:new');

		w.sync.accept(webhook('project:new'));
		await w.sync.idle();

		expect(rows(w).map((i) => [i.projectId, i.sequenceId])).toEqual([['project:new', 1]]);
		expect(w.store.copy(TENANT).edges.map(edgeKey)).toEqual(BLOCKS);
		expect(w.logs.filter((l) => l.event === 'sync.stale_copy')).toMatchObject([
			{ workItemId: moved, projectId: 'project:new' },
		]);
		expect(delays(w)).toEqual(RETRY);
	});

	// A former project answers 403, and 404 when it had read the item shortly before the transfer.
	test.each([
		['403 fails its job', false, []],
		['404 drops the item', true, [moved]],
	])(
		'a read of the former project that was under way: %s, the transfer brings the new row',
		async (_name, read, gone) => {
			const w = tenantWorld(SPEC_MOVE);
			await w.ready();
			if (read) w.plane.server.noteRead(moved);
			const projects: string[] = [];
			const real = w.plane.getWorkItem.bind(w.plane);
			w.plane.getWorkItem = (projectId, id) => {
				projects.push(projectId);
				return real(projectId, id);
			};
			const order: string[] = [];
			const release = gate(w, 'getWorkItem', order);
			const deleted: string[] = [];
			const drop = w.store.deleteItem.bind(w.store);
			w.store.deleteItem = (tenant, id) => {
				deleted.push(id);
				drop(tenant, id);
			};
			w.sync.accept(touched('project:ABC', moved));
			for (let i = 0; i < 100 && order.length === 0; i++) await Promise.resolve();
			expect(order).toEqual(['start']);
			w.plane.server.transfer(moved, 'project:DEF');
			w.sync.accept(webhook('project:DEF'));
			release();
			await w.sync.idle();

			expect(projects).toEqual(['project:ABC', 'project:DEF']);
			expect(deleted).toEqual(gone);
			expect(w.logs.filter((l) => l.event === 'job.dropped')).toHaveLength(read ? 0 : 1);
			expect(rows(w).map((i) => [i.projectId, i.sequenceId])).toEqual([['project:DEF', 2]]);
			expect(w.store.copy(TENANT).edges.map(edgeKey)).toEqual(BLOCKS);
		},
	);
});
