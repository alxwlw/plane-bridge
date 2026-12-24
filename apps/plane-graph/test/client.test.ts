// Adapted from apps/plane-miro/test/plane-client.test.ts.
import type { PlaneAuth } from '@alxwlw/plane-app';
import { PlaneApiError, planeHttp } from '@alxwlw/plane-app/http';
import { describe, expect, test } from 'bun:test';

import { DESCRIPTION_MAX, parseRelations, PlaneClient } from '../src/plane/client.ts';
import type { StateGroup } from '../src/contract.ts';
import { fixture } from './fixtures.ts';

type Reply = { status: number; body?: unknown; raw?: string };

const ROOT = 'https://plane.test/api/v1/workspaces/example-ws';
const body = (name: string): any => fixture(name).body;
const rows = (name: string): any[] => body(name).results;
/** A REST list page around `results`. */
const page = (results: unknown[], next: string | null) => ({
	results,
	next_page_results: next !== null,
	next_cursor: next ?? '100:1:0',
});

const auth: PlaneAuth = {
	headers: async () => ({ Authorization: 'Bearer tok' }),
	invalidate: () => {},
};

function stub(replies: Reply[]) {
	const calls: string[] = [];
	const fetch = async (url: string, init: RequestInit): Promise<Response> => {
		calls.push(url);
		const reply = replies.shift();
		if (!reply) throw new Error(`unexpected request ${init.method} ${url}`);
		const text = reply.raw ?? (reply.body === undefined ? '' : JSON.stringify(reply.body));
		return new Response(text, { status: reply.status });
	};
	const client = new PlaneClient(
		planeHttp({
			planeUrl: 'https://plane.test/',
			workspace: 'example-ws',
			auth,
			fetch,
			limiter: { acquire: async () => {} },
		}),
	);
	return { calls, client };
}

async function failure(promise: Promise<unknown>): Promise<unknown> {
	return promise.then(
		() => {
			throw new Error('expected a rejection');
		},
		(err: unknown) => err,
	);
}

describe('parseRelations', () => {
	test('parseRelations разворачивает блокирует и связана', () => {
		const relations = body('plane-relations');
		const blocking = (relations.blocking as string[])[0] as string;
		const blockedBy = (relations.blocked_by as string[])[0] as string;
		const relatesTo = (relations.relates_to as string[])[0] as string;
		const item = '00000000-0000-4000-8000-0000000000aa';
		expect(new Set([item, blocking, blockedBy, relatesTo]).size).toBe(3);
		expect(parseRelations(item, relations)).toEqual([
			{ from: blockedBy, to: item, type: 'blocks' },
			{ from: item, to: blocking, type: 'blocks' },
			// relates is symmetric: the smaller id first, whichever side the item is on
			{ from: relatesTo, to: item, type: 'relates' },
		]);
		expect(parseRelations('0', { relates_to: ['1'] })).toEqual([
			{ from: '0', to: '1', type: 'relates' },
		]);
	});

	test('прочие виды связей отбрасываются, повторы схлопываются', () => {
		expect(
			parseRelations('b', {
				blocking: ['c', 'c'],
				blocked_by: [],
				start_after: ['x'],
				start_before: ['x'],
				finish_after: ['x'],
				finish_before: ['x'],
				duplicate: ['x'],
				relates_to: ['a', 'a'],
			}),
		).toEqual([
			{ from: 'b', to: 'c', type: 'blocks' },
			{ from: 'a', to: 'b', type: 'relates' },
		]);
		expect(parseRelations('b', {})).toEqual([]);
	});

	test('тело не той формы — ошибка', () => {
		for (const bad of [null, [], 'x', { blocking: 'a' }, { blocked_by: [1] }, { relates_to: [''] }])
			expect(() => parseRelations('b', bad)).toThrow('Plane relations');
	});
});

describe('PlaneClient: чтение', () => {
	test('listWorkItems: путь и разбор строк', async () => {
		const all = rows('plane-work-items-page');
		const first = structuredClone(all[0]);
		first.parent = all[1].id;
		first.start_date = '2026-03-01';
		first.labels = ['lab-1', 'lab-2'];
		first.description_stripped = 'я'.repeat(DESCRIPTION_MAX + 50);
		const { calls, client } = stub([{ status: 200, body: page([first, all[1], all[2]], null) }]);
		const items = await client.listWorkItems('p1');
		expect(items.map((i) => i.id)).toEqual([all[0].id, all[1].id, all[2].id]);
		expect(items[0]).toEqual({
			id: all[0].id,
			projectId: all[0].project,
			sequenceId: 66,
			name: all[0].name,
			description: 'я'.repeat(DESCRIPTION_MAX),
			stateId: all[0].state,
			parentId: all[1].id,
			labelIds: ['lab-1', 'lab-2'],
			startDate: '2026-03-01',
			createdAt: all[0].created_at,
			updatedAt: all[0].updated_at,
		});
		expect(items[1]).toMatchObject({
			sequenceId: 65,
			parentId: null,
			labelIds: [],
			startDate: null,
		});
		expect(calls).toEqual([`${ROOT}/projects/p1/work-items/?per_page=100`]);
	});

	test('описание: description_stripped, иначе HTML без тегов; пробелы схлопнуты', async () => {
		const [a, b, c] = rows('plane-work-items-page');
		a.description_stripped = '';
		a.description_html = '<p>Один <b>два</b></p>\n<p>три</p>';
		b.description_stripped = null;
		b.description_html = null;
		c.description_stripped = 'готово';
		c.description_html = '<p>другое</p>';
		const { client } = stub([{ status: 200, body: page([a, b, c], null) }]);
		expect((await client.listWorkItems('p1')).map((i) => i.description)).toEqual([
			'Один два три',
			'',
			'готово',
		]);
	});

	test('строка задачи не той формы — ошибка с именем поля', async () => {
		const row = rows('plane-work-items-page')[0];
		const cases: Array<[(r: any) => void, string]> = [
			[(r) => (r.sequence_id = '1.5'), 'no integer field "sequence_id"'],
			[(r) => (r.state = null), '"state"'],
			[(r) => (r.parent = 7), '"parent"'],
			[(r) => (r.labels = [1]), '"labels"'],
			[(r) => delete r.created_at, '"created_at"'],
		];
		for (const [edit, needle] of cases) {
			const bad = structuredClone(row);
			edit(bad);
			const { client } = stub([{ status: 200, body: page([bad], null) }]);
			expect(((await failure(client.listWorkItems('p1'))) as Error).message).toContain(needle);
		}
	});

	test('start_date: нет поля, null, пустая строка и не строка — null, список читается', async () => {
		const row = rows('plane-work-items-page')[0];
		for (const value of [undefined, null, '', 7, {}]) {
			const r = structuredClone(row);
			if (value === undefined) delete r.start_date;
			else r.start_date = value;
			const { client } = stub([{ status: 200, body: page([r], null) }]);
			expect((await client.listWorkItems('p1'))[0]!.startDate).toBeNull();
		}
	});

	test('getWorkItem читает одну задачу; 404 — null', async () => {
		const row = rows('plane-work-items-page')[0];
		const { calls, client } = stub([
			{ status: 200, body: row },
			{ status: 404, raw: '<html>not found</html>' },
		]);
		expect(await client.getWorkItem('p1', row.id)).toMatchObject({ id: row.id, sequenceId: 66 });
		expect(await client.getWorkItem('p1', 'gone')).toBeNull();
		expect(calls).toEqual([
			`${ROOT}/projects/p1/work-items/${row.id}/`,
			`${ROOT}/projects/p1/work-items/gone/`,
		]);
		const other = stub([{ status: 500, body: { detail: 'SECRET-BODY' } }]);
		const err = await failure(other.client.getWorkItem('p1', 'x'));
		expect(err).toBeInstanceOf(PlaneApiError);
		expect(err).toMatchObject({ status: 500, method: 'GET', path: '/projects/p1/work-items/x/' });
		expect((err as Error).message).not.toContain('SECRET-BODY');
	});

	test('getWorkItem на ответе одной задачи: labels — объекты, id берутся из них', async () => {
		const single = body('plane-work-item');
		const { client } = stub([{ status: 200, body: single }]);
		expect(await client.getWorkItem(single.project, single.id)).toEqual({
			id: single.id,
			projectId: single.project,
			sequenceId: 151,
			name: 'Задача 1',
			description: 'Задача 3',
			stateId: single.state,
			parentId: null,
			labelIds: [single.labels[0].id],
			startDate: null,
			createdAt: '2026-10-28T18:56:07.788491Z',
			updatedAt: '2026-11-01T13:44:19.011767Z',
		});
	});

	test('getWorkItem: элемент labels без id или с не-строкой в id — ошибка', async () => {
		const single = body('plane-work-item');
		const good = single.labels[0];
		const cases: unknown[] = [{}, { ...good, id: '' }, { ...good, id: 1 }, null, 7, ''];
		for (const label of cases) {
			const { client } = stub([{ status: 200, body: { ...single, labels: [good, label] } }]);
			expect(
				((await failure(client.getWorkItem('p1', single.id))) as Error).message,
				JSON.stringify(label),
			).toBe('Plane response: "labels" is not a list of ids');
		}
	});

	test('getRelations читает /relations/ задачи и разбирает тело', async () => {
		const relations = body('plane-relations');
		const { calls, client } = stub([{ status: 200, body: relations }]);
		const edges = await client.getRelations('p1', 'i1');
		expect(edges).toEqual(parseRelations('i1', relations));
		expect(edges).toHaveLength(3);
		expect(calls[0]).toBe(`${ROOT}/projects/p1/work-items/i1/relations/`);
	});

	test('проекты, состояния, метки: поля строк и projectId из запроса', async () => {
		const { calls, client } = stub([
			{
				status: 200,
				body: page([{ id: 'p1', identifier: 'ABC', name: 'Alpha', archived_at: null }], null),
			},
			{ status: 200, body: page([{ id: 's1', name: 'Todo', group: 'unstarted' }], null) },
			{ status: 200, body: page(rows('plane-labels'), null) },
		]);
		expect(await client.listProjects()).toEqual([{ id: 'p1', identifier: 'ABC', name: 'Alpha' }]);
		expect(await client.listStates('p1')).toEqual([
			{ id: 's1', projectId: 'p1', name: 'Todo', group: 'unstarted' },
		]);
		const labels = await client.listLabels('p1');
		expect(labels).toHaveLength(3);
		expect(labels[0]).toEqual({
			id: rows('plane-labels')[0].id,
			projectId: 'p1',
			name: rows('plane-labels')[0].name,
		});
		expect(calls.map((url) => url.replace(ROOT, '').split('?')[0])).toEqual([
			'/projects/',
			'/projects/p1/states/',
			'/projects/p1/labels/',
		]);
		const bad = stub([
			{ status: 200, body: page([{ id: 's1', name: 'x', group: 'weird' }], null) },
		]);
		expect(((await failure(bad.client.listStates('p1'))) as Error).message).toContain(
			'state group',
		);
	});

	test('listModules берёт состав каждого модуля из module-issues', async () => {
		const mods = rows('plane-modules');
		const members = rows('plane-module-items');
		const { calls, client } = stub([
			{ status: 200, body: page(mods, null) },
			{ status: 200, body: page(members, null) },
			{ status: 200, body: page([], null) },
		]);
		const out = await client.listModules('p1');
		expect(out).toEqual([
			{ id: mods[0].id, projectId: 'p1', name: mods[0].name, itemIds: members.map((m) => m.id) },
			{ id: mods[1].id, projectId: 'p1', name: mods[1].name, itemIds: [] },
		]);
		expect(calls.map((url) => url.replace(ROOT, '').split('?')[0])).toEqual([
			'/projects/p1/modules/',
			`/projects/p1/modules/${mods[0].id}/module-issues/`,
			`/projects/p1/modules/${mods[1].id}/module-issues/`,
		]);
	});
});

describe('PlaneClient: границы', () => {
	test('все шесть групп состояний принимаются', async () => {
		const groups: StateGroup[] = [
			'backlog',
			'unstarted',
			'started',
			'completed',
			'cancelled',
			'triage',
		];
		const { client } = stub([
			{
				status: 200,
				body: page(
					groups.map((group, i) => ({ id: `s${i}`, name: 'n', group })),
					null,
				),
			},
		]);
		expect((await client.listStates('p1')).map((s) => s.group)).toEqual(groups);
	});

	test('описание ровно 4000 символов не режется, 4001 режется; пара суррогатов не рвётся', async () => {
		const [a, b, c] = rows('plane-work-items-page');
		a.description_stripped = 'x'.repeat(4000);
		b.description_stripped = 'x'.repeat(4001);
		// the emoji takes UTF-16 units 3999 and 4000: cutting at 4000 would leave a lone high surrogate
		c.description_stripped = `${'x'.repeat(3999)}😀tail`;
		const { client } = stub([{ status: 200, body: page([a, b, c], null) }]);
		const [ra, rb, rc] = await client.listWorkItems('p1');
		expect(ra!.description).toBe('x'.repeat(4000));
		expect(rb!.description).toBe('x'.repeat(4000));
		expect(rc!.description).toBe('x'.repeat(3999));
		// a pair that ends exactly at the limit is whole: nothing is dropped
		const whole = stub([
			{
				status: 200,
				body: page([{ ...a, description_stripped: `${'x'.repeat(3998)}😀tail` }], null),
			},
		]);
		expect((await whole.client.listWorkItems('p1'))[0]!.description).toBe(`${'x'.repeat(3998)}😀`);
	});

	test('поля строки: пустая строка — не id; номер, parent и labels проверяются', async () => {
		const row = rows('plane-work-items-page')[0];
		const empty = stub([{ status: 200, body: page([{ id: '', name: 'n' }], null) }]);
		expect(((await failure(empty.client.listLabels('p1'))) as Error).message).toContain('"id"');
		for (const bad of [-1, 1.5, 2 ** 60, '1.5', '-1', '', null]) {
			const { client } = stub([{ status: 200, body: page([{ ...row, sequence_id: bad }], null) }]);
			expect(
				((await failure(client.listWorkItems('p1'))) as Error).message,
				JSON.stringify(bad),
			).toBe('Plane response: no integer field "sequence_id"');
		}
		const text = stub([{ status: 200, body: page([{ ...row, sequence_id: '12' }], null) }]);
		expect((await text.client.listWorkItems('p1'))[0]!.sequenceId).toBe(12);
		const zero = stub([{ status: 200, body: page([{ ...row, sequence_id: 0 }], null) }]);
		expect((await zero.client.listWorkItems('p1'))[0]!.sequenceId).toBe(0);
		const noLabels = structuredClone(row);
		delete noLabels.labels;
		const lost = stub([{ status: 200, body: page([noLabels], null) }]);
		expect(((await failure(lost.client.listWorkItems('p1'))) as Error).message).toContain(
			'"labels"',
		);
		const noParent = structuredClone(row);
		delete noParent.parent;
		const ok = stub([{ status: 200, body: page([noParent], null) }]);
		expect((await ok.client.listWorkItems('p1'))[0]!.parentId).toBeNull();
	});
});
