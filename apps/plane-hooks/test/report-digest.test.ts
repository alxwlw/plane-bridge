import { describe, expect, test } from 'bun:test';

import type { By, HistoryRecord, ItemComment, ReportItem } from '../src/report/client.ts';
import { digestOf, needsRecords, type WeekData } from '../src/report/digest.ts';
import { weekOf } from '../src/report/week.ts';

// Monday 2026-12-28 00:00 to Monday 2027-01-04 00:00.
const week = weekOf('2026-12-28', 'UTC');
const BEFORE = '2026-12-01T09:00:00Z';
const TUE = '2026-12-29T10:00:00Z';
const WED = '2026-12-30T10:00:00Z';
const THU = '2026-12-31T10:00:00Z';
const AFTER = '2027-01-05T10:00:00Z';

const projects = [
	{ id: 'pw', identifier: 'WEB', name: 'web', modules: null },
	{ id: 'pa', identifier: 'APP', name: 'app', modules: null },
];
const states = new Map(
	[
		['backlog', 'Backlog', 'backlog'],
		['todo', 'Todo', 'unstarted'],
		['doing', 'In Progress', 'started'],
		['done', 'Done', 'completed'],
		['released', 'Released', 'completed'],
		['dropped', 'Cancelled', 'cancelled'],
	].map(([id = '', name = '', group = '']) => [id, { id, name, group }]),
);
const members = new Map(
	[
		['u-anna', 'Anna', false],
		['u-boris', 'Boris', false],
		['b-hooks', 'plane-hooks', true],
		['b-one', 'relay', true],
		['b-two', 'relay', true],
	].map(([id, name, bot]) => [
		String(id),
		{ id: String(id), name: String(name), bot: bot === true },
	]),
);

const hand = (actor: string): By => ({ actor, via: null });
const viaToken = (actor: string): By => ({ actor, via: { kind: 'api_token', name: null } });
const viaApp = (actor: string, name: string | null = 'helper'): By => ({
	actor,
	via: { kind: 'oauth_app', name },
});
const anna = hand('u-anna');
const boris = hand('u-boris');

const move = (at: string, from: string, to: string, by: By = anna): HistoryRecord => ({
	at,
	by,
	state: { from, to },
});
const edit = (at: string, by: By = anna): HistoryRecord => ({ at, by, state: null });
const comment = (at: string, by: By = anna): ItemComment => ({ at, by });

type Given = Partial<Omit<ReportItem, 'key' | 'projectId'>> & {
	history?: HistoryRecord[];
	comments?: ItemComment[];
	project?: string;
};

/** One work item of the week; `n` is its number in the project. */
const item = (n: number, given: Given = {}) => ({ n, given });

function data(...given: Array<ReturnType<typeof item>>): WeekData {
	const items: ReportItem[] = [];
	const records = new Map<string, { history: HistoryRecord[]; comments: ItemComment[] }>();
	for (const {
		n,
		given: { history = [], comments = [], project = 'pa', ...over },
	} of given) {
		const identifier = projects.find((p) => p.id === project)?.identifier ?? 'OLD';
		const id = `${project}-${n}`;
		items.push({
			id,
			key: `${identifier}-${n}`,
			name: `task ${n}`,
			projectId: project,
			stateId: 'todo',
			assignees: [],
			createdAt: BEFORE,
			created: anna,
			lastActivityAt: null,
			...over,
		});
		records.set(id, { history, comments });
	}
	return { projects, states, members, items, records, botId: 'b-hooks' };
}

const digest = (...given: Array<ReturnType<typeof item>>) => digestOf(data(...given), week);
const none = { closed: 0, cancelled: 0, moved: 0, commented: 0, created: 0 };
const ref = (n: number, identifier = 'APP') => ({ key: `${identifier}-${n}`, name: `task ${n}` });
const person = (result: ReturnType<typeof digestOf>, name: string) =>
	result.people.find((p) => p.name === name);
const app = (result: ReturnType<typeof digestOf>) =>
	result.projects.find((p) => p.identifier === 'APP');

describe('the state at the end of the week', () => {
	test('closed on Sunday and reopened after the week is closed, and not in progress', () => {
		const result = digest(
			item(1, {
				stateId: 'doing',
				history: [
					move('2027-01-03T23:59:59Z', 'doing', 'done'),
					move('2027-01-04T00:00:00Z', 'done', 'doing', boris),
				],
			}),
		);
		expect(app(result)?.closed.map((c) => c.key)).toEqual(['APP-1']);
		expect(app(result)?.started).toEqual([]);
		expect(person(result, 'Boris')).toBeUndefined();
	});

	test('the start of the week is in it and the end is not', () => {
		const result = digest(
			item(1, { stateId: 'done', history: [move('2027-01-04T00:00:00Z', 'doing', 'done')] }),
			item(2, { stateId: 'done', history: [move('2026-12-28T00:00:00Z', 'doing', 'done')] }),
		);
		expect(app(result)?.closed.map((c) => c.key)).toEqual(['APP-2']);
		expect(app(result)?.started.map((c) => c.key)).toEqual(['APP-1']);
	});

	test('with no change before the end, the first one after tells where it was', () => {
		const result = digest(
			item(1, {
				stateId: 'dropped',
				history: [move(AFTER, 'doing', 'done'), move('2027-01-06T10:00:00Z', 'done', 'dropped')],
			}),
		);
		expect(app(result)?.started.map((c) => c.key)).toEqual(['APP-1']);
		expect(result.people).toEqual([]);
	});

	test('with no change at all, the current state holds', () => {
		const result = digest(item(1, { stateId: 'doing' }), item(2, { stateId: 'done' }));
		expect(app(result)?.started).toEqual([{ ...ref(1), staleDays: 33 }]);
		expect(app(result)?.closed).toEqual([]);
	});

	test('closed, reopened and closed again is one closing, of the last one who did it', () => {
		const result = digest(
			item(1, {
				stateId: 'done',
				history: [
					move(TUE, 'doing', 'done'),
					move(WED, 'done', 'doing'),
					move(THU, 'doing', 'done', boris),
				],
			}),
		);
		expect(app(result)?.closed).toEqual([
			{ ...ref(1), by: { kind: 'person', name: 'Boris', token: false } },
		]);
		expect(person(result, 'Boris')?.counts).toEqual({ ...none, closed: 1 });
		expect(person(result, 'Anna')?.counts).toEqual({ ...none, moved: 2 });
		expect(person(result, 'Anna')?.closed).toEqual([]);
		expect(person(result, 'Anna')?.moved).toEqual([
			{ ...ref(1), from: 'In Progress', to: 'Done' },
			{ ...ref(1), from: 'Done', to: 'In Progress' },
		]);
	});

	test('from one completed state to another is a move, not a closing', () => {
		const result = digest(
			item(1, {
				stateId: 'released',
				history: [move(TUE, 'doing', 'done'), move(WED, 'done', 'released', boris)],
			}),
			item(2, { stateId: 'released', history: [move(WED, 'done', 'released', boris)] }),
		);
		expect(app(result)?.closed.map((c) => [c.key, c.by.name])).toEqual([['APP-1', 'Anna']]);
		expect(person(result, 'Boris')?.counts).toEqual({ ...none, moved: 2 });
	});

	test('closed in the week and open at its end is not closed', () => {
		const result = digest(
			item(1, {
				stateId: 'doing',
				history: [move(TUE, 'doing', 'done'), move(WED, 'done', 'doing')],
			}),
		);
		expect(app(result)?.closed).toEqual([]);
		expect(person(result, 'Anna')?.counts).toEqual({ ...none, moved: 2 });
	});

	test('created straight into Done is created and closed by its author', () => {
		const result = digest(
			item(1, { stateId: 'done', createdAt: TUE, created: boris }),
			item(2, {
				stateId: 'released',
				createdAt: TUE,
				created: boris,
				history: [move(WED, 'done', 'released')],
			}),
		);
		expect(person(result, 'Boris')?.counts).toEqual({ ...none, created: 2, closed: 2 });
		expect(person(result, 'Boris')?.closed).toEqual([ref(1), ref(2)]);
		expect(person(result, 'Anna')?.counts).toEqual({ ...none, moved: 1 });
	});

	test('created into Done, reopened and closed again is closed by the last one', () => {
		const result = digest(
			item(1, {
				stateId: 'done',
				createdAt: TUE,
				created: boris,
				history: [move(WED, 'done', 'todo'), move(THU, 'todo', 'done')],
			}),
		);
		expect(person(result, 'Boris')?.counts).toEqual({ ...none, created: 1 });
		expect(person(result, 'Anna')?.counts).toEqual({ ...none, closed: 1, moved: 1 });
	});

	test('a change before the week is not an act of it', () => {
		const result = digest(
			item(1, { stateId: 'doing', history: [move(BEFORE, 'todo', 'doing', boris)] }),
		);
		expect(result.people).toEqual([]);
	});

	test('with the record of the closing missing, no other move and no creation stand for it', () => {
		const result = digest(
			item(1, {
				stateId: 'released',
				createdAt: TUE,
				created: boris,
				history: [move(WED, 'todo', 'doing'), move(THU, 'done', 'released')],
			}),
		);
		expect(app(result)?.closed).toEqual([]);
		expect(person(result, 'Anna')?.counts).toEqual({ ...none, moved: 2 });
		expect(person(result, 'Boris')?.counts).toEqual({ ...none, created: 1 });
	});

	test('an item whose records are due and missing stops the report, by its key', () => {
		const given = data(item(7, { stateId: 'done', createdAt: TUE }));
		expect(() => digestOf({ ...given, records: new Map() }, week)).toThrow(/^No records of APP-7$/);
	});

	test('an item whose records are not due needs none', () => {
		const given = data(item(1, { lastActivityAt: BEFORE }));
		const result = digestOf({ ...given, records: new Map() }, week);
		expect([result.projects, result.people]).toEqual([[], []]);
	});

	test('cancelled goes by the same rules', () => {
		const result = digest(
			item(1, {
				stateId: 'dropped',
				history: [move(TUE, 'doing', 'dropped'), move(AFTER, 'dropped', 'todo')],
			}),
			item(2, { stateId: 'dropped', createdAt: TUE, created: boris }),
			item(3, { stateId: 'done', history: [move(TUE, 'dropped', 'done')] }),
		);
		expect(app(result)?.cancelled).toBe(2);
		expect(app(result)?.closed.map((c) => c.key)).toEqual(['APP-3']);
		expect(person(result, 'Anna')?.cancelled).toEqual([ref(1)]);
		expect(person(result, 'Anna')?.counts).toEqual({ ...none, cancelled: 1, closed: 1 });
		expect(person(result, 'Boris')?.cancelled).toEqual([ref(2)]);
	});

	test('a state that is not known is neither closed nor in progress', () => {
		const result = digest(
			item(1, { stateId: 'gone' }),
			item(2, { stateId: 'gone', history: [move(TUE, 'doing', 'gone')] }),
		);
		expect(app(result)?.closed).toEqual([]);
		expect(app(result)?.started).toEqual([]);
		expect(person(result, 'Anna')?.moved).toEqual([{ ...ref(2), from: 'In Progress', to: '?' }]);
	});

	test('history and comments in any order give the same answer', () => {
		const history = [
			move(TUE, 'todo', 'doing'),
			move(WED, 'doing', 'done', boris),
			move(AFTER, 'done', 'todo'),
			move('2027-01-06T10:00:00Z', 'todo', 'dropped'),
		];
		const comments = [comment(TUE), comment(BEFORE), comment(AFTER)];
		const sorted = digest(item(1, { history, comments }));
		const shuffled = digest(
			item(1, {
				history: [history[3]!, history[1]!, history[2]!, history[0]!],
				comments: comments.toReversed(),
			}),
		);
		expect(shuffled).toEqual(sorted);
		expect(app(sorted)?.closed.map((c) => c.by.name)).toEqual(['Boris']);
		// With no change before the end, the earliest of the later ones counts, however they came.
		const laterDone = digest(
			item(3, {
				stateId: 'dropped',
				history: [move('2027-01-06T10:00:00Z', 'todo', 'dropped'), move(AFTER, 'doing', 'todo')],
			}),
		);
		expect(app(laterDone)?.started.map((c) => c.key)).toEqual(['APP-3']);
	});

	test('an item created at the very end of the week is not in it', () => {
		const result = digest(
			item(1, { stateId: 'doing', createdAt: '2027-01-04T00:00:00Z', assignees: ['u-anna'] }),
		);
		expect([result.projects, result.people]).toEqual([[], []]);
	});

	test('an item created after the week is not in it', () => {
		const result = digest(item(1, { stateId: 'doing', createdAt: AFTER, assignees: ['u-anna'] }));
		expect(result.projects).toEqual([]);
		expect(result.people).toEqual([]);
	});
});

describe('who did it', () => {
	const closed = (n: number, by: By) =>
		item(n, { stateId: 'done', history: [move(TUE, 'doing', 'done', by)] });

	test('by hand goes to the counts and lists, through a token to numbers only', () => {
		const result = digest(
			closed(1, anna),
			closed(2, viaToken('u-anna')),
			closed(3, viaApp('u-anna')),
		);
		expect(person(result, 'Anna')).toEqual({
			name: 'Anna',
			counts: { ...none, closed: 1 },
			token: { ...none, closed: 2 },
			closed: [ref(1)],
			cancelled: [],
			moved: [],
			commented: [],
			created: [],
			stale: [],
		});
		expect(app(result)?.closed.map((c) => c.by)).toEqual([
			{ kind: 'person', name: 'Anna', token: false },
			{ kind: 'person', name: 'Anna', token: true },
			{ kind: 'person', name: 'Anna', token: true },
		]);
		expect(result.marked).toBe(true);
	});

	test('a bot is a service, with or without a mark, and one name is one line', () => {
		const result = digest(
			closed(1, hand('b-two')),
			closed(2, viaApp('b-one')),
			closed(3, viaApp('b-hooks')),
		);
		expect(result.services).toEqual([
			{ name: 'plane-hooks', counts: { ...none, closed: 1 } },
			{ name: 'relay', counts: { ...none, closed: 2 } },
		]);
		expect(result.people).toEqual([]);
		expect(app(result)?.closed[0]?.by).toEqual({ kind: 'service', name: 'relay' });
	});

	test('an author who is not a member is a service of its application or a person by id', () => {
		const result = digest(closed(1, viaApp('x-app', 'deployer')), closed(2, viaToken('x-user')));
		expect(result.services).toEqual([{ name: 'deployer', counts: { ...none, closed: 1 } }]);
		expect(result.people.map((p) => [p.name, p.token.closed])).toEqual([['x-user', 1]]);
		const unnamed = digest(closed(3, viaApp('x-app', null)));
		expect(unnamed.services.map((s) => s.name)).toEqual(['x-app']);
	});

	test('two comments are two acts and one line, other edits are not counted', () => {
		const result = digest(
			item(1, { history: [edit(TUE), edit(WED)], comments: [comment(TUE), comment(WED)] }),
		);
		expect(person(result, 'Anna')?.counts).toEqual({ ...none, commented: 2 });
		expect(person(result, 'Anna')?.commented).toEqual([ref(1)]);
		expect(app(result)).toEqual({
			identifier: 'APP',
			name: 'app',
			closed: [],
			cancelled: 0,
			created: 0,
			started: [],
		});
	});

	test('a comment outside the week is not counted', () => {
		const result = digest(
			item(1, {
				comments: [comment(BEFORE), comment('2027-01-04T00:00:00Z'), comment(AFTER)],
			}),
		);
		expect(result.people).toEqual([]);
		expect(result.projects).toEqual([]);
	});

	test('an unmarked act of our own bot shows that tokens were not marked', () => {
		const result = digest(
			closed(1, viaToken('u-anna')),
			item(2, { comments: [comment(TUE, hand('b-hooks'))] }),
		);
		expect(result.marked).toBe(false);
		expect(person(result, 'Anna')?.counts).toEqual({ ...none, closed: 1 });
		expect(person(result, 'Anna')?.token).toEqual(none);
		expect(person(result, 'Anna')?.closed).toEqual([ref(1)]);
		expect(app(result)?.closed[0]?.by).toEqual({ kind: 'person', name: 'Anna', token: false });
	});

	test('an unmarked act of another bot shows nothing while another act is marked', () => {
		const result = digest(closed(1, viaToken('u-anna')), closed(2, hand('b-one')));
		expect(result.marked).toBe(true);
		expect(person(result, 'Anna')?.token).toEqual({ ...none, closed: 1 });
	});

	test('a marked act of our own bot shows nothing', () => {
		const result = digest(closed(1, viaToken('u-anna')), closed(2, viaApp('b-hooks')));
		expect(result.marked).toBe(true);
		expect(person(result, 'Anna')?.token).toEqual({ ...none, closed: 1 });
	});

	test('acts of persons with no mark on any act are not split', () => {
		const result = digest(closed(1, anna), closed(2, hand('b-one')));
		expect(result.marked).toBe(false);
	});

	test('a week with no act of a person and none of ours is marked', () => {
		expect(digest().marked).toBe(true);
		expect(digest(closed(1, hand('b-one'))).marked).toBe(true);
	});

	test('the closings of people and services add up to those of the projects', () => {
		const result = digest(
			closed(1, anna),
			closed(2, viaToken('u-anna')),
			closed(3, boris),
			closed(4, hand('b-one')),
			item(5, {
				project: 'pw',
				stateId: 'done',
				history: [move(TUE, 'doing', 'done', viaToken('u-boris'))],
			}),
			// The project of this one is not in the report: it counts nowhere.
			item(6, { project: 'old', stateId: 'done', history: [move(TUE, 'doing', 'done')] }),
		);
		const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
		expect(sum(result.projects.map((p) => p.closed.length))).toBe(5);
		expect(
			sum([
				...result.people.map((p) => p.counts.closed + p.token.closed),
				...result.services.map((s) => s.counts.closed),
			]),
		).toBe(5);
	});

	test('people go by name whichever acted first, and namesakes by id', () => {
		const given = data(
			closed(1, hand('u-2')),
			closed(2, hand('u-1')),
			closed(3, hand('u-1')),
			closed(4, hand('u-0')),
		);
		const named = (id: string, name: string) => [id, { id, name, bot: false }] as const;
		const result = digestOf(
			{
				...given,
				members: new Map([named('u-0', 'Boris'), named('u-1', 'Anna'), named('u-2', 'Anna')]),
			},
			week,
		);
		expect(result.people.map((p) => [p.name, p.counts.closed])).toEqual([
			['Anna', 2],
			['Anna', 1],
			['Boris', 1],
		]);
	});

	test('projects go by key, people by name, items by number', () => {
		const result = digest(
			item(2, { project: 'pw', created: boris, createdAt: TUE }),
			item(10, { created: boris, createdAt: TUE }),
			item(9, { created: boris, createdAt: TUE }),
			item(1, { created: anna, createdAt: TUE }),
		);
		expect(result.week).toEqual(week);
		expect(result.projects.map((p) => [p.identifier, p.created])).toEqual([
			['APP', 3],
			['WEB', 1],
		]);
		expect(result.people.map((p) => p.name)).toEqual(['Anna', 'Boris']);
		expect(person(result, 'Boris')?.created).toEqual([ref(9), ref(10), ref(2, 'WEB')]);
	});
});

describe('without movement', () => {
	const staleDays = (given: Given) =>
		app(digest(item(1, { stateId: 'doing', ...given })))?.started[0]?.staleDays;
	// 14 days before the end of the week.
	const EDGE = '2026-12-21T00:00:00Z';

	test('is told from 14 whole days before the end of the week', () => {
		expect(staleDays({ createdAt: '2026-12-21T01:00:00Z' })).toBeNull();
		expect(staleDays({ createdAt: EDGE })).toBe(14);
		expect(staleDays({ createdAt: '2026-12-19T01:00:00Z' })).toBe(15);
	});

	test('the creation is a movement even when a service made it', () => {
		expect(staleDays({ created: hand('b-one'), createdAt: '2026-12-22T00:00:00Z' })).toBeNull();
	});

	test.each([
		['a comment by hand', { comments: [comment(WED)] }],
		['an edit through a token', { history: [edit(WED, viaToken('u-anna'))] }],
		['a change of state', { history: [move(WED, 'todo', 'doing')] }],
	])('%s is a movement', (_, given) => {
		expect(staleDays(given)).toBeNull();
	});

	test.each([
		['a comment of a bot', { comments: [comment(WED, viaApp('b-hooks'))] }],
		['an edit of an unknown application', { history: [edit(WED, viaApp('x-app'))] }],
		['a comment after the week', { comments: [comment(AFTER)] }],
		['a comment at the very end of the week', { comments: [comment('2027-01-04T00:00:00Z')] }],
	])('%s is not', (_, given) => {
		expect(staleDays(given)).toBe(33);
	});

	test('the latest movement counts, in any order', () => {
		expect(staleDays({ comments: [comment(EDGE), comment(BEFORE)] })).toBe(14);
		expect(staleDays({ comments: [comment(BEFORE), comment(EDGE)] })).toBe(14);
	});

	test('the assignees of an open item get a line, and a section for it alone', () => {
		const result = digest(
			item(1, { assignees: ['u-anna', 'u-boris', 'b-hooks'] }),
			item(2, { stateId: 'doing', assignees: ['x-user'] }),
			item(3, { stateId: 'backlog', assignees: ['u-anna'] }),
			item(4, { stateId: 'done', assignees: ['u-anna'] }),
		);
		expect(result.people.map((p) => [p.name, p.stale])).toEqual([
			['Anna', [{ ...ref(1), staleDays: 33 }]],
			['Boris', [{ ...ref(1), staleDays: 33 }]],
			['x-user', [{ ...ref(2), staleDays: 33 }]],
		]);
		expect(person(result, 'Anna')?.counts).toEqual(none);
	});

	test('an assignee of an item that moved gets no section', () => {
		const result = digest(item(1, { createdAt: '2026-12-22T00:00:00Z', assignees: ['u-boris'] }));
		expect(result.people).toEqual([]);
	});

	test('a section holds both the acts and the stale items of one person', () => {
		const result = digest(
			item(1, { assignees: ['u-anna'] }),
			item(2, { comments: [comment(TUE)] }),
		);
		expect(result.people).toHaveLength(1);
		expect(person(result, 'Anna')?.counts).toEqual({ ...none, commented: 1 });
		expect(person(result, 'Anna')?.stale.map((s) => s.key)).toEqual(['APP-1']);
	});
});

describe('needsRecords', () => {
	const needs = (over: Partial<ReportItem>) => {
		const [one] = data(item(1, over)).items;
		return needsRecords(one!, week, states);
	};
	const quiet = { lastActivityAt: '2026-12-27T23:59:59Z' };

	test('an item with activity from the start of the week, or unknown activity', () => {
		expect(needs({ ...quiet, stateId: 'done' })).toBe(false);
		expect(needs({ lastActivityAt: '2026-12-28T00:00:00Z', stateId: 'done' })).toBe(true);
		expect(needs({ lastActivityAt: null, stateId: 'done' })).toBe(true);
	});

	test('an item in progress, or assigned and not started', () => {
		expect(needs({ ...quiet, stateId: 'doing' })).toBe(true);
		expect(needs({ ...quiet, stateId: 'todo', assignees: ['u-anna'] })).toBe(true);
		expect(needs({ ...quiet, stateId: 'todo' })).toBe(false);
		expect(needs({ ...quiet, stateId: 'backlog', assignees: ['u-anna'] })).toBe(false);
		expect(needs({ ...quiet, stateId: 'gone', assignees: ['u-anna'] })).toBe(false);
	});
});

describe('what Plane wrote itself and what nobody is named for', () => {
	const nobody: By = { actor: null, via: null };
	/** The auto-close of a project: no old state, the project's creator as the actor. */
	const autoClose = (at: string, to: string, by: By = boris): HistoryRecord => ({
		at,
		by,
		state: { from: null, to },
	});

	test('an auto-close in the week closes the item, by the service Plane', () => {
		const result = digest(
			item(1, { stateId: 'done', history: [autoClose(TUE, 'done')] }),
			item(2, { stateId: 'dropped', history: [autoClose(TUE, 'dropped', viaToken('u-boris'))] }),
		);

		expect(app(result)?.closed).toEqual([{ ...ref(1), by: { kind: 'service', name: 'Plane' } }]);
		expect(app(result)?.cancelled).toBe(1);
		expect(result.services).toEqual([
			{ name: 'Plane', counts: { ...none, closed: 1, cancelled: 1 } },
		]);
		expect(result.people).toEqual([]);
		// It says nothing about tokens.
		expect(result.marked).toBe(true);
	});

	test('an auto-close is no movement of a person', () => {
		const result = digest(item(1, { stateId: 'doing', history: [autoClose(TUE, 'doing')] }));

		expect(app(result)?.started).toEqual([{ ...ref(1), staleDays: 33 }]);
	});

	test('an auto-close does not show that Plane marked the tokens', () => {
		const result = digest(
			item(1, {
				stateId: 'done',
				history: [autoClose(TUE, 'done', viaToken('u-boris'))],
				comments: [comment(WED)],
			}),
		);

		expect(result.marked).toBe(false);
	});

	test('after an auto-close past the week, where the item was is not known', () => {
		const result = digest(
			item(1, { stateId: 'done', history: [autoClose(AFTER, 'done')] }),
			item(2, { stateId: 'doing', history: [autoClose(AFTER, 'done')] }),
			item(3, {
				stateId: 'done',
				createdAt: TUE,
				created: anna,
				history: [autoClose(AFTER, 'done')],
			}),
		);

		expect(app(result)?.closed).toEqual([]);
		expect(app(result)?.started).toEqual([]);
		expect(person(result, 'Anna')?.counts).toEqual({ ...none, created: 1 });
	});

	test('a change to an unknown state leaves the item neither closed nor in progress', () => {
		const result = digest(
			item(1, {
				stateId: 'doing',
				history: [{ at: TUE, by: anna, state: { from: 'doing', to: null } }],
			}),
		);

		expect(app(result)?.started).toEqual([]);
		expect(person(result, 'Anna')?.moved).toEqual([{ ...ref(1), from: 'In Progress', to: '?' }]);
	});

	test('people with no id are one person shown as ?, an app keeps its name', () => {
		const byApp: By = { actor: null, via: { kind: 'oauth_app', name: 'helper' } };
		const unnamed: By = { actor: null, via: { kind: 'oauth_app', name: null } };
		const result = digest(
			item(1, { createdAt: TUE, created: nobody, comments: [comment(WED, nobody)] }),
			item(2, { comments: [comment(WED, byApp), comment(THU, unnamed)] }),
		);

		expect(result.people.map((p) => [p.name, p.counts])).toEqual([
			['?', { ...none, created: 1, commented: 1 }],
		]);
		expect(result.services.map((service) => service.name)).toEqual(['?', 'helper']);
	});
});
