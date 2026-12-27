import { describe, expect, test } from 'bun:test';

import { allowed, clean, foreign } from '../src/clean.ts';
import { type Exchange, type Given, SOURCE, type Tape, type World } from '../src/index.ts';
import { MISSING } from '../src/scenario.ts';

const uuid = (n: number) => `a1b2c3d4-0000-4aaa-9bbb-${String(n).padStart(12, '0')}`;
/** 1 is main, 2 other, 3 me, 4 the missing one, 5 the label, 6 the task, 7 the state: as the world names them. */
const placeholder = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [main, other, me, backlog, task, label] = [1, 2, 3, 4, 5, 6].map(uuid) as [
	string,
	string,
	string,
	string,
	string,
	string,
];
/** Of nothing the run made. */
const [stranger, theirs] = [91, 92].map(uuid) as [string, string];

const given: Given = {
	labels: ['red one'],
	items: [
		{
			ref: 'task',
			name: 'By key: open',
			start_date: '2026-02-03',
			description_html: '<p>two  <b>words</b></p>',
		},
	],
};
const world: World = {
	main,
	other,
	me,
	missing: MISSING,
	identifier: 'ZZFAKE',
	id: { 'red one': label, task },
	key: { task: 'ZZFAKE-7' },
	state: { backlog, unstarted: backlog, started: backlog, completed: backlog, cancelled: backlog },
};
const own = new Set([main, other, backlog, task, label]);

const step = (over: Partial<Exchange>): Exchange => ({
	method: 'GET',
	path: `/projects/${main}/work-items/`,
	query: {},
	status: 200,
	answer: null,
	...over,
});
const tapeOf = (...exchanges: Exchange[]): Tape => ({
	recorded: { edition: 'PLANE_COMMERCIAL', version: 'v4.1.0', at: '2026-12-26' },
	world,
	exchanges,
});
const page = (results: unknown[], over: Record<string, unknown> = {}) => ({
	results,
	count: results.length,
	total_count: 250,
	total_results: 250,
	total_pages: 3,
	next_page_results: true,
	prev_page_results: true,
	next_cursor: '100:1:0',
	extra_stats: null,
	...over,
});
const allow = allowed(given, []);
/** The answer of a single exchange, cleaned. */
const answered = (answer: unknown, allow_ = allow) =>
	clean(tapeOf(step({ answer })), own, allow_).exchanges[0]?.answer;

describe('clean', () => {
	test('rows of others are dropped and the page counts what is left', () => {
		const rows = [
			{ id: theirs, name: 'x' },
			{ id: task },
			{ name: 'no id' },
			{ id: 7 },
			{ id: main },
		];
		const got = answered(page(rows)) as Record<string, unknown>;
		expect((got.results as unknown[]).length).toBe(2);
		expect(got).toEqual({
			results: [{ id: placeholder(6) }, { id: placeholder(1) }],
			count: 2,
			total_count: 2,
			total_results: 2,
			total_pages: 1,
			next_page_results: false,
			prev_page_results: false,
			next_cursor: 'text',
			extra_stats: null,
		});
		// Every list, at any depth; `me` is the one member that stays, as a row and as an id.
		expect(
			answered({
				assignees: [stranger, me],
				pairs: [[task], [theirs]],
				issues: [{ id: theirs }, { id: task, labels: [{ id: label }, { id: theirs }] }],
			}),
		).toEqual({
			assignees: [placeholder(3)],
			pairs: [[placeholder(6)], []],
			issues: [{ id: placeholder(6), labels: [{ id: placeholder(5) }] }],
		});
		expect(answered([{ id: me }, { id: stranger }])).toEqual([{ id: placeholder(3) }]);
	});

	test('the status of a request of Intake stays beside issue_detail, and no other number does', () => {
		const answer = {
			issue: task,
			status: -2,
			priority_rank: 7,
			issue_detail: { id: task, status: 4 },
		};
		const raw = tapeOf(
			step({ answer }),
			step({ answer: { id: task, status: 3 } }),
			// A text there goes by the rules of a text.
			step({ answer: { status: 'Jane Roe', issue_detail: null } }),
		);
		const tape = clean(raw, own, allow);
		expect(tape.exchanges.map((e) => e.answer)).toEqual([
			{
				issue: placeholder(6),
				status: -2,
				priority_rank: 0,
				issue_detail: { id: placeholder(6), status: 0 },
			},
			{ id: placeholder(6), status: 0 },
			{ status: 'text', issue_detail: null },
		]);
		expect(foreign(tape, allow)).toEqual([]);
		const numbers = foreign(raw, allow).filter((found) => / -?\d+$/.test(found));
		expect(numbers).toEqual(['priority_rank 7', 'status 4', 'status 3']);
		expect(foreign(raw, allow)).toContain('Jane Roe');
	});

	test('a name, a mail and a slug in fields nobody expected become text', () => {
		const raw = tapeOf(
			step({
				answer: {
					id: task,
					name: 'By key: open',
					created_by_name: 'Jane Roe',
					mails: ['jane@example.com'],
					workspace__slug: 'acme-team',
					cover: { image: 'https://plane.acme.example.com/cover.png', height: 120 },
					due: '2026-11-05',
					'Jane Roe': 'none',
					[stranger]: 4,
				},
			}),
		);
		const ids = [
			main,
			other,
			me,
			MISSING,
			label,
			task,
			backlog,
			backlog,
			backlog,
			backlog,
			backlog,
		];
		expect(foreign(raw, allow)).toEqual([
			// The ids of the world and of the path are not placeholders yet.
			...ids,
			main,
			task,
			'Jane Roe',
			'jane@example.com',
			'acme-team',
			'https://plane.acme.example.com/cover.png',
			'height 120',
			'2026-11-05',
			'Jane Roe',
			stranger,
			`${stranger} 4`,
		]);
		const tape = clean(raw, own, allow);
		expect(foreign(tape, allow)).toEqual([]);
		expect(tape.exchanges[0]?.answer).toEqual({
			id: placeholder(6),
			name: 'By key: open',
			created_by_name: 'text',
			mails: ['text'],
			workspace__slug: 'text',
			cover: { image: 'text', height: 0 },
			due: 'text',
			text: 'none',
			[placeholder(8)]: 0,
		});
	});

	test('one id is one placeholder in paths, answers and the world', () => {
		const tape = clean(
			tapeOf(
				step({
					path: `/projects/${main}/work-items/${task}/`,
					answer: { id: task, project: main },
				}),
				step({
					method: 'PATCH',
					path: `/projects/${main}/work-items/${task}/`,
					query: { of: label },
					body: { state: backlog, ids: [task, MISSING] },
				}),
			),
			own,
			allow,
		);
		// In the order they appear, the world first.
		expect(tape.world).toEqual({
			...world,
			main: placeholder(1),
			other: placeholder(2),
			me: placeholder(3),
			missing: placeholder(4),
			id: { 'red one': placeholder(5), task: placeholder(6) },
			state: {
				backlog: placeholder(7),
				unstarted: placeholder(7),
				started: placeholder(7),
				completed: placeholder(7),
				cancelled: placeholder(7),
			},
		});
		const at = `/projects/${placeholder(1)}/work-items/${placeholder(6)}/`;
		expect(tape.exchanges).toEqual([
			step({ path: at, answer: { id: placeholder(6), project: placeholder(1) } }),
			step({
				method: 'PATCH',
				path: at,
				query: { of: placeholder(5) },
				body: { state: placeholder(7), ids: [placeholder(6), placeholder(4)] },
			}),
		]);
	});

	test('moments keep their order', () => {
		const moments = {
			last: '2026-12-26T12:00:01Z',
			// The same second, told apart by the last digit only.
			second: '2026-12-26T12:00:00.123457Z',
			first: '2026-12-26T12:00:00.123456Z',
			// Earlier than its digits say, and the same moment in another notation.
			zone: '2026-12-26T13:00:00.123456+02:00',
			again: '2026-12-26T12:00:00.123456+00:00',
			whole: '2026-12-26T12:00:01.000Z',
			// Fewer digits as a number, and still the earliest.
			old: '1999-12-31T00:00:00Z',
			never: null,
			day: '2026-12-26',
			broken: '2026-99-99T12:00:00Z',
		};
		const asked = { since: '2026-12-26T09:00:00Z' };
		const tape = clean(tapeOf(step({ query: asked, answer: moments })), own, allow);
		expect(tape.exchanges[0]?.query).toEqual({ since: '2026-01-01T00:00:01Z' });
		expect(tape.exchanges[0]?.answer).toEqual({
			old: '2026-01-01T00:00:00Z',
			zone: '2026-01-01T00:00:02Z',
			first: '2026-01-01T00:00:03Z',
			again: '2026-01-01T00:00:03Z',
			second: '2026-01-01T00:00:04Z',
			last: '2026-01-01T00:00:05Z',
			whole: '2026-01-01T00:00:05Z',
			never: null,
			day: 'text',
			broken: 'text',
		});
		expect(foreign(tape, allow)).toEqual([]);
	});

	test('more than a minute of moments is still in order', () => {
		const rows = Array.from({ length: 62 }, (_, i) =>
			new Date(Date.parse('2026-12-26T12:00:00Z') + i * 60_000).toISOString(),
		);
		const got = answered({ rows }) as { rows: string[] };
		expect(got.rows.slice(-2)).toEqual(['2026-01-01T00:01:00Z', '2026-01-01T00:01:01Z']);
	});

	test('a request about a row of another scenario goes with the row', () => {
		const inside = `/projects/${main}/modules`;
		const tape = clean(
			tapeOf(
				step({ path: `${inside}/`, answer: page([{ id: theirs }, { id: label }]) }),
				step({ path: `${inside}/${theirs}/module-issues/`, answer: page([]) }),
				step({ path: `${inside}/${label}/module-issues/`, answer: page([]) }),
				step({ path: `${inside}/`, query: { ids: `${label},${theirs}` } }),
				step({ method: 'POST', path: `${inside}/`, body: { issues: [{ of: [theirs] }] } }),
				// Nobody made these two, and the scenario asks about them.
				step({ path: `/projects/${MISSING}/states/`, status: 403 }),
				step({ path: '/members/', query: { of: me } }),
			),
			own,
			allow,
		);
		expect(tape.exchanges.map((e) => e.path)).toEqual([
			`/projects/${placeholder(1)}/modules/`,
			`/projects/${placeholder(1)}/modules/${placeholder(5)}/module-issues/`,
			`/projects/${placeholder(4)}/states/`,
			'/members/',
		]);
	});

	test('the pages of one list become one, as the fake pages what is left', () => {
		const list = (cursor: string | null, id: string, over: Partial<Exchange> = {}) =>
			step({
				query: { per_page: '100', ...(cursor === null ? {} : { cursor }) },
				answer: page([{ id }, { id: theirs }]),
				...over,
			});
		const elsewhere = { path: `/projects/${other}/work-items/` };
		const steps = (...exchanges: Exchange[]) =>
			clean(tapeOf(...exchanges), own, allowed(given, [list(null, task)])).exchanges;

		const [one, ...more] = steps(list(null, task), list('100:1:0', label), list('100:2:0', main));
		expect(more).toEqual([]);
		expect(one?.query).toEqual({ per_page: '100' });
		expect(one?.answer).toMatchObject({
			results: [{ id: placeholder(6) }, { id: placeholder(5) }, { id: placeholder(1) }],
			total_count: 3,
			next_page_results: false,
		});
		// The same list asked again, the next page of another list, and one that is no page stay.
		expect(steps(list(null, task), list(null, task))).toHaveLength(2);
		expect(steps(list(null, task), list('100:1:0', task, elsewhere))).toHaveLength(2);
		expect(steps(list(null, task), { ...list('100:1:0', task), answer: null })).toHaveLength(2);
		expect(steps({ ...list(null, task), answer: [] }, list('100:1:0', task))).toHaveLength(2);
		const filtered = list('100:1:0', task);
		filtered.query.search = '100';
		expect(steps(list(null, task), filtered)).toHaveLength(2);
	});

	test('the kind of a value stays, and so do the numbers of a sequence', () => {
		const row = {
			id: task,
			sequence_id: 7,
			sequence: 15_000.5,
			sort_order: 65_535,
			empty: '',
			nothing: null,
			yes: true,
			list: [1, null, false, 'word', [2]],
			state: { sequence: '15000' },
			estimate: '15000',
			// A counter of something, and not of a page.
			count: 3,
		};
		expect(answered(row)).toEqual({
			...row,
			id: placeholder(6),
			sort_order: 0,
			list: [0, null, false, 'text', [0]],
			estimate: 'text',
			count: 0,
		});
		expect(answered({ sequence: 'Jane 5' })).toEqual({ sequence: 'text' });
	});

	test('what is known of the two projects and of a made-up key stays', () => {
		const sent = [step({ path: '/work-items/ZZNOPE-1/', query: { search: 'a word' } })];
		const list = allowed(given, sent);
		const tape = clean(
			tapeOf(
				step({ path: '/work-items/ZZFAKE-999999/', status: 404 }),
				step({ path: '/work-items/ZZFAKEB-7/', status: 404 }),
				step({ path: '/work-items/ZZNOPE-1/', status: 404 }),
				step({ path: '/work-items/ACME-12/', status: 404 }),
				step({ path: '/acme/work-items/', query: { search: 'a word', by: 'Jane' } }),
				step({ path: '/projects/', answer: [{ id: main, identifier: 'ZZFAKE', name: 'ACME' }] }),
			),
			own,
			list,
		);
		expect(tape.exchanges.map((e) => e.path)).toEqual([
			'/work-items/ZZFAKE-999999/',
			'/work-items/ZZFAKEB-7/',
			'/work-items/ZZNOPE-1/',
			'/work-items/text/',
			'/text/work-items/',
			'/projects/',
		]);
		expect(tape.exchanges[4]?.query).toEqual({ search: 'a word', by: 'text' });
		expect(tape.exchanges[5]?.answer).toEqual([
			{ id: placeholder(1), identifier: 'ZZFAKE', name: 'text' },
		]);
		expect(tape.world.identifier).toBe('ZZFAKE');
	});

	test('an edition and a version are kept only when they look like one', () => {
		const said = (edition: string, version: string) => {
			const raw = { ...tapeOf(), recorded: { edition, version, at: '2026-12-26' } };
			const tape = clean(raw, own, allow);
			expect(foreign(tape, allow)).toEqual([]);
			return [
				tape.recorded,
				foreign(raw, allow).filter((text) => [edition, version].includes(text)),
			];
		};
		expect(said('PLANE_COMMERCIAL', 'v4.1.0')).toEqual([
			{ edition: 'PLANE_COMMERCIAL', version: 'v4.1.0', at: '2026-12-26' },
			[],
		]);
		expect(said('Acme Plane', 'v4 of Jane')).toEqual([
			{ edition: 'text', version: 'text', at: '2026-12-26' },
			['Acme Plane', 'v4 of Jane'],
		]);
	});
});

describe('what the weekly report reads', () => {
	const collection = `/collections/${label}/`;

	test('the access of a read collection stays, and no other number does', () => {
		const answer = { id: label, access: 1, owned_by_id: me, sort_order: 7 };
		const raw = tapeOf(
			step({ path: collection, answer }),
			step({ path: `/collections/${label}/members/`, answer: [{ id: stranger, access: 2 }] }),
			step({ path: '/projects/', answer: [{ id: main, access: 3 }] }),
			step({ path: collection, answer: { id: label, access: 'Jane Roe' } }),
		);
		const tape = clean(raw, own, allow);
		expect(tape.exchanges.map((e) => e.answer)).toEqual([
			{ id: placeholder(5), access: 1, owned_by_id: placeholder(3), sort_order: 0 },
			[{ id: placeholder(8), access: 0 }],
			[{ id: placeholder(1), access: 0 }],
			{ id: placeholder(5), access: 'text' },
		]);
		expect(foreign(tape, allow)).toEqual([]);
		const numbers = foreign(raw, allow).filter((found) => / \d+$/.test(found));
		expect(numbers).toEqual(['sort_order 7', 'access 2', 'access 3']);
		expect(foreign(raw, allow)).toContain('Jane Roe');
	});

	test('the access of a page stays: in the answer to its making, its read and the list', () => {
		const made = { id: label, access: 1, is_locked: true, sort_order: 7 };
		const raw = tapeOf(
			step({ method: 'POST', path: '/pages/', status: 201, answer: made }),
			step({ path: `/pages/${label}/`, answer: made }),
			step({
				path: `/collections/${label}/pages/`,
				answer: page([{ page_collection_id: stranger, sort_order: 3, page: made }]),
			}),
		);
		const tape = clean(raw, own, allow);
		const kept = { id: placeholder(5), access: 1, is_locked: true, sort_order: 0 };
		const [post, read, list] = tape.exchanges.map((e) => e.answer) as [
			unknown,
			unknown,
			{ results: Array<{ page: unknown }> },
		];
		expect([post, read, list.results[0]?.page]).toEqual([kept, kept, kept]);
		expect(foreign(tape, allow)).toEqual([]);
		expect(foreign(raw, allow).filter((found) => found.startsWith('access '))).toEqual([]);
	});

	test('an access of a page that is no number goes by the rules of a text', () => {
		expect(answered({ id: task, is_locked: true, access: 'Jane Roe' })).toMatchObject({
			access: 'text',
		});
	});

	test('a read of a collection without a body, and an access elsewhere, are left to the rules', () => {
		const raw = tapeOf(
			step({ path: collection, status: 404, answer: null }),
			step({ path: '/projects/', answer: { id: main, access: 3 } }),
		);
		const tape = clean(raw, own, allow);
		expect(tape.exchanges.map((e) => e.answer)).toEqual([null, { id: placeholder(1), access: 0 }]);
		expect(foreign(tape, allow)).toEqual([]);
		expect(foreign(raw, allow)).toContain('access 3');
	});

	for (const [field, word] of [
		['kind', 'api_token'],
		['kind', 'oauth_app'],
		['verb', 'created'],
		['verb', 'updated'],
		['field', 'state'],
	] as const)
		test(`the word ${word} stays in ${field}, and the number beside it is 0`, () => {
			const answer = { [field]: word, epoch: 1700000000, other: word };
			expect(answered(answer)).toEqual({ [field]: word, epoch: 0, other: 'text' });
			expect(foreign(tapeOf(step({ answer: { [field]: word } })), allow)).not.toContain(word);
		});

	test('another word of those fields, and the name of an application, become text', () => {
		const answer = {
			created_via: { id: stranger, kind: 'oauth_app', name: 'acme-app', slug: 'acme' },
			kind: 'Jane',
			verb: 'deleted',
			field: 'assignees',
		};
		expect(answered(answer)).toEqual({
			created_via: { id: expect.any(String), kind: 'oauth_app', name: 'text', slug: 'text' },
			kind: 'text',
			verb: 'text',
			field: 'text',
		});
		expect(foreign(tapeOf(step({ answer })), allow)).toEqual(
			expect.arrayContaining(['acme-app', 'acme', 'Jane', 'deleted', 'assignees']),
		);
	});

	test('every row of a list of the run stays whole, of another list only the own ones', () => {
		const rows = [{ id: stranger, member: me }, { page: { id: theirs } }, { id: me }];
		const lists = [
			`/projects/${main}/work-items/${task}/activities/`,
			`/collections/${label}/members/`,
			`/collections/${label}/pages/`,
		];
		const others = [`/projects/${main}/work-items/${task}/comments/`, '/members/'];
		const tape = clean(
			tapeOf(...[...lists, ...others].map((path) => step({ path, answer: rows }))),
			own,
			allow,
		);
		expect(tape.exchanges.map((e) => (e.answer as unknown[]).length)).toEqual([3, 3, 3, 1, 1]);
		expect(foreign(tape, allow)).toEqual([]);
	});
});

describe('the counters of a page', () => {
	test('one is replaced only where Plane sent its kind', () => {
		const raw = page([{ id: task }, { id: theirs }], {
			count: '2',
			total_count: null,
			total_results: 'Jane',
			total_pages: null,
			next_page_results: null,
			prev_page_results: 'no',
		});
		const got = answered(raw);
		expect(got).toMatchObject({
			count: 'text',
			total_count: null,
			total_results: 'text',
			total_pages: null,
			next_page_results: null,
			prev_page_results: 'text',
		});
		expect(foreign(tapeOf(step({ answer: got })), allow).filter((t) => t === 'Jane')).toEqual([]);
	});
});

describe('allowed', () => {
	test('the constants of the scenario, what it sends and what Plane derives from it', () => {
		const list = allowed(given, [
			step({
				path: `/projects/${main}/work-items/ZZNOPE-1/`,
				query: { external_id: 'sent-id', since: '2026-12-26T12:00:00Z' },
				body: { comment_html: '<p>made by it</p>', labels: [label], of: { title: 'A link' } },
			}),
		]);
		const own_ = 'red one|task|By key: open|2026-02-03|<p>two  <b>words</b></p>|two words';
		const sent = 'ZZNOPE-1|sent-id|<p>made by it</p>|made by it|A link';
		const names = 'Backlog|Todo|In Progress|Done|Cancelled|Triage';
		const groups = 'backlog|unstarted|started|completed|cancelled|triage';
		const always = `text|${SOURCE}|ZZFAKE|ZZFAKEB|<p></p>|urgent|high|medium|low|none`;
		const expected = [own_, sent, names, groups, always].flatMap((line) => line.split('|'));
		expect(
			[...list].filter((text) => !['', 'projects', 'work-items'].includes(text)).toSorted(),
		).toEqual(expected.toSorted());
	});
});

describe('foreign', () => {
	test('what clean would have replaced is named wherever it is', () => {
		const clear = clean(tapeOf(step({ answer: page([]) })), own, allow);
		const [exchange] = clear.exchanges as [Exchange];
		const found = (over: Partial<Exchange>) =>
			foreign({ ...clear, exchanges: [{ ...exchange, ...over }] }, allow);
		expect(found({})).toEqual([]);
		expect(found({ path: '/acme/projects/Jane/' })).toEqual(['acme', 'Jane']);
		expect(found({ query: { by: 'Jane' } })).toEqual(['Jane']);
		expect(found({ body: [{ name: 'Jane' }] })).toEqual(['Jane']);
		expect(found({ answer: page([], { total_count: 12 }) })).toEqual(
			['count 0', 'total_count 12', 'total_results 250', 'total_pages 3', '100:1:0'].slice(1),
		);
		expect(found({ answer: { 'Jane Roe': null, rows: [5, stranger] } })).toEqual([
			'Jane Roe',
			'rows 5',
			stranger,
		]);
		expect(found({ answer: { sequence_id: 5, at: '2026-12-26T12:00:00Z' } })).toEqual([
			'2026-12-26T12:00:00Z',
		]);
		expect(
			foreign({ ...clear, world: { ...clear.world, key: { task: 'ACME-1' } } }, allow),
		).toEqual(['ACME-1']);
	});

	test('a field, a day and a method that clean does not write are named', () => {
		const clear = clean(tapeOf(step({ answer: page([]) })), own, allow);
		const [exchange] = clear.exchanges as [Exchange];
		const found = (over: object) => foreign({ ...clear, ...over } as Tape, allow);
		const inExchange = (over: object) => found({ exchanges: [{ ...exchange, ...over }] });
		const recorded = (over: object) => found({ recorded: { ...clear.recorded, ...over } });
		expect(foreign(clear, allow)).toEqual([]);
		expect(found({ note: 'Jane Roe' })).toEqual(['note']);
		expect(recorded({ by: 'Jane Roe' })).toEqual(['by']);
		expect(inExchange({ 'Jane Roe': null })).toEqual(['Jane Roe']);
		for (const at of ['Jane Roe', '2026-12-26 Jane', 'on 2026-12-26'])
			expect(recorded({ at })).toEqual([at]);
		for (const method of ['Jane Roe', 'GET Jane', 'PUT'])
			expect(inExchange({ method })).toEqual([method]);
		for (const method of ['GET', 'POST', 'PATCH', 'DELETE'])
			expect(inExchange({ method })).toEqual([]);
		for (const status of ['Jane Roe', 4915_1234_567, 200.5])
			expect(inExchange({ status })).toEqual([`status ${status}`]);
	});
});
