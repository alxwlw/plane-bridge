// Adapted from apps/plane-miro/test/plane-client.test.ts.
import type { PlaneAuth } from '@alxwlw/plane-app';
import { PlaneApiError, planeHttp } from '@alxwlw/plane-app/http';
import { describe, expect, test } from 'bun:test';

import { DESCRIPTION_MAX, parseRelations, PlaneClient } from '../src/plane/client.ts';
import type { StateGroup } from '../src/contract.ts';
import { fixture } from './fixtures.ts';

type Reply = { status: number; body?: unknown };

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

/**
 * A client over `replies`, one per request. Paths and ordinary rows are held by the tapes of plane-scenarios.ts, except
 * the project name, `projectId` of states and labels, `created_at` and `updated_at`: sync.test.ts
 * «сверка заполняет копию» holds these.
 */
function stub(replies: Reply[]): PlaneClient {
	const fetch = async (url: string, init: RequestInit): Promise<Response> => {
		const reply = replies.shift();
		if (!reply) throw new Error(`unexpected request ${init.method} ${url}`);
		const text = reply.body === undefined ? '' : JSON.stringify(reply.body);
		return new Response(text, { status: reply.status });
	};
	return new PlaneClient(
		planeHttp({
			planeUrl: 'https://plane.test/',
			workspace: 'example-ws',
			auth,
			fetch,
			limiter: { acquire: async () => {} },
		}),
	);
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
	test('описание: description_stripped, иначе HTML без тегов; пробелы схлопнуты', async () => {
		const [a, b, c] = rows('plane-work-items-page');
		a.description_stripped = '';
		a.description_html = '<p>Один <b>два</b></p>\n<p>три</p>';
		b.description_stripped = null;
		b.description_html = null;
		c.description_stripped = 'готово';
		c.description_html = '<p>другое</p>';
		const client = stub([{ status: 200, body: page([a, b, c], null) }]);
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
			const client = stub([{ status: 200, body: page([bad], null) }]);
			expect(((await failure(client.listWorkItems('p1'))) as Error).message).toContain(needle);
		}
	});

	test('start_date: нет поля, null, пустая строка и не строка — null, список читается', async () => {
		const row = rows('plane-work-items-page')[0];
		for (const value of [undefined, null, '', 7, {}]) {
			const r = structuredClone(row);
			if (value === undefined) delete r.start_date;
			else r.start_date = value;
			const client = stub([{ status: 200, body: page([r], null) }]);
			expect((await client.listWorkItems('p1'))[0]!.startDate).toBeNull();
		}
	});

	// The tapes hold the 403 of a work item the project does not have; no tape holds a failing Plane.
	test('getWorkItem: отказ, кроме 404, — PlaneApiError', async () => {
		const client = stub([{ status: 500, body: { detail: 'refused' } }]);
		const err = await failure(client.getWorkItem('p1', 'x'));
		expect(err).toBeInstanceOf(PlaneApiError);
		expect(err).toMatchObject({ status: 500, method: 'GET', path: '/projects/p1/work-items/x/' });
	});

	test('getWorkItem: элемент labels без id или с не-строкой в id — ошибка', async () => {
		const single = body('plane-work-item');
		const good = single.labels[0];
		const cases: unknown[] = [{}, { ...good, id: '' }, { ...good, id: 1 }, null, 7, ''];
		for (const label of cases) {
			const client = stub([{ status: 200, body: { ...single, labels: [good, label] } }]);
			expect(
				((await failure(client.getWorkItem('p1', single.id))) as Error).message,
				JSON.stringify(label),
			).toBe('Plane response: "labels" is not a list of ids');
		}
	});

	test('неизвестная группа состояния — ошибка', async () => {
		const client = stub([
			{ status: 200, body: page([{ id: 's1', name: 'x', group: 'weird' }], null) },
		]);
		expect(((await failure(client.listStates('p1'))) as Error).message).toContain('state group');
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
		const client = stub([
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
		const client = stub([{ status: 200, body: page([a, b, c], null) }]);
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
		expect((await whole.listWorkItems('p1'))[0]!.description).toBe(`${'x'.repeat(3998)}😀`);
	});

	test('поля строки: пустая строка — не id; номер, parent и labels проверяются', async () => {
		const row = rows('plane-work-items-page')[0];
		const empty = stub([{ status: 200, body: page([{ id: '', name: 'n' }], null) }]);
		expect(((await failure(empty.listLabels('p1'))) as Error).message).toContain('"id"');
		for (const bad of [-1, 1.5, 2 ** 60, '1.5', '-1', '', null]) {
			const client = stub([{ status: 200, body: page([{ ...row, sequence_id: bad }], null) }]);
			expect(
				((await failure(client.listWorkItems('p1'))) as Error).message,
				JSON.stringify(bad),
			).toBe('Plane response: no integer field "sequence_id"');
		}
		const text = stub([{ status: 200, body: page([{ ...row, sequence_id: '12' }], null) }]);
		expect((await text.listWorkItems('p1'))[0]!.sequenceId).toBe(12);
		const zero = stub([{ status: 200, body: page([{ ...row, sequence_id: 0 }], null) }]);
		expect((await zero.listWorkItems('p1'))[0]!.sequenceId).toBe(0);
		const noLabels = structuredClone(row);
		delete noLabels.labels;
		const lost = stub([{ status: 200, body: page([noLabels], null) }]);
		expect(((await failure(lost.listWorkItems('p1'))) as Error).message).toContain('"labels"');
		const noParent = structuredClone(row);
		delete noParent.parent;
		const ok = stub([{ status: 200, body: page([noParent], null) }]);
		expect((await ok.listWorkItems('p1'))[0]!.parentId).toBeNull();
	});
});
