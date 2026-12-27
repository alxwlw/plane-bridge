import { describe, expect, test } from 'bun:test';

import type { ReportItem, ReportProject, ReportState } from '../src/report/client.ts';
import { type FiledModule, moduleOrderOf } from '../src/report/modules.ts';

const DAY = 86_400_000;
const now = Date.parse('2027-01-04T06:00:00Z');

const project = (identifier: string): ReportProject => ({
	id: `id-${identifier}`,
	identifier,
	name: identifier.toLowerCase(),
	modules: null,
});
const GROUPS = ['backlog', 'unstarted', 'started', 'completed', 'cancelled'] as const;
const states = new Map<string, ReportState>(
	GROUPS.map((group) => [group, { id: group, name: `state ${group}`, group }]),
);

/** `age`: ms before `now` the item was created. */
const item = (n: number, stateId = 'backlog', age = 30 * DAY, identifier = 'APP'): ReportItem => ({
	id: `${identifier}-${n}`,
	key: `${identifier}-${n}`,
	name: `task ${n}`,
	projectId: `id-${identifier}`,
	stateId,
	assignees: [],
	createdAt: new Date(now - age).toISOString(),
	created: { actor: null, via: null },
	lastActivityAt: null,
});
const module = (name: string, status: string, items: readonly string[] = []): FiledModule => ({
	id: `m-${name}`,
	name,
	status,
	items,
});

const orderOf = (
	items: readonly ReportItem[],
	modules: Record<string, FiledModule[]> = { APP: [] },
	projects: readonly ReportProject[] = [project('APP')],
	unfiledAfterDays = 7,
) =>
	moduleOrderOf(
		{
			projects,
			states,
			items,
			modules: new Map(Object.entries(modules).map(([key, value]) => [`id-${key}`, value])),
		},
		{ now, unfiledAfterDays },
	);

const unfiledKeys = (order: ReturnType<typeof orderOf>) => order.unfiled.map((ref) => ref.key);
const idleNames = (order: ReturnType<typeof orderOf>) => order.idle.map((ref) => ref.name);

describe('unfiled', () => {
	test('an open item older than the threshold is told with its whole days', () => {
		const order = orderOf([
			item(1, 'backlog', 56 * DAY + 3_600_000),
			item(2, 'unstarted', 12 * DAY),
			item(3, 'started', 9 * DAY),
		]);
		expect(order.unfiled).toEqual([
			{ key: 'APP-1', name: 'task 1', days: 56 },
			{ key: 'APP-2', name: 'task 2', days: 12 },
			{ key: 'APP-3', name: 'task 3', days: 9 },
		]);
		expect(order.unfiledAfterDays).toBe(7);
	});

	test('a closed item and an item of an unknown state are not told', () => {
		const order = orderOf([
			item(1, 'completed'),
			item(2, 'cancelled'),
			item(3, 'gone'),
			item(4, 'backlog'),
		]);
		expect(unfiledKeys(order)).toEqual(['APP-4']);
	});

	test('exactly the threshold is not older than it, one millisecond more is', () => {
		const order = orderOf([item(1, 'backlog', 7 * DAY), item(2, 'backlog', 7 * DAY + 1)]);
		expect(order.unfiled).toEqual([{ key: 'APP-2', name: 'task 2', days: 7 }]);
	});

	test('the threshold is the one asked for', () => {
		const order = orderOf(
			[item(1, 'backlog', 2 * DAY), item(2, 'backlog', 4 * DAY)],
			{ APP: [] },
			[project('APP')],
			3,
		);
		expect(unfiledKeys(order)).toEqual(['APP-2']);
		expect(order.unfiledAfterDays).toBe(3);
	});

	test('an item of any module is filed, of a closed one too', () => {
		const order = orderOf([item(1), item(2), item(3)], {
			APP: [module('a', 'completed', ['APP-1']), module('b', 'planned', ['APP-2'])],
		});
		expect(unfiledKeys(order)).toEqual(['APP-3']);
	});

	test('a project that is not among the modules is left out, one with no module is not', () => {
		// The project that is off sorts first: leaving it out must not end the walk.
		const order = orderOf([item(1), item(2, 'backlog', 30 * DAY, 'AAA')], { APP: [] }, [
			project('APP'),
			project('AAA'),
		]);
		expect(unfiledKeys(order)).toEqual(['APP-1']);
	});

	test('by the identifier of the project, then the oldest first, then by the number', () => {
		const order = orderOf(
			[
				item(10, 'backlog', 20 * DAY, 'WEB'),
				item(9, 'backlog', 20 * DAY),
				item(2, 'backlog', 20 * DAY),
				item(30, 'backlog', 40 * DAY),
				item(1, 'backlog', 90 * DAY, 'WEB'),
			],
			{ WEB: [], APP: [] },
			[project('WEB'), project('APP')],
		);
		expect(unfiledKeys(order)).toEqual(['APP-30', 'APP-2', 'APP-9', 'WEB-1', 'WEB-10']);
	});
});

describe('idle', () => {
	const items = [item(1, 'completed'), item(2, 'cancelled'), item(3, 'started')];
	const idle = (status: string, ids: string[]) =>
		idleNames(orderOf(items, { APP: [module('a', status, ids)] }));

	for (const status of ['planned', 'backlog', 'paused', 'in-progress', 'on-hold']) {
		test(`an open module (${status}) with every item closed is told`, () => {
			expect(idle(status, ['APP-1', 'APP-2'])).toEqual(['a']);
		});
		test(`an open module (${status}) with an open item is not`, () => {
			expect(idle(status, ['APP-1', 'APP-3'])).toEqual([]);
		});
	}

	test('an empty module is told only while it is in progress', () => {
		expect(idle('in-progress', [])).toEqual(['a']);
		for (const status of ['planned', 'backlog', 'paused', 'on-hold']) {
			expect(idle(status, [])).toEqual([]);
		}
	});

	test('a closed module is not told', () => {
		expect(idle('completed', ['APP-1'])).toEqual([]);
		expect(idle('cancelled', [])).toEqual([]);
	});

	test('an id the list of items does not hold keeps the module out', () => {
		expect(idle('in-progress', ['APP-99'])).toEqual([]);
		expect(idle('planned', ['APP-1', 'APP-99'])).toEqual([]);
	});

	test('names its project and itself', () => {
		const order = orderOf([], { APP: [module('a', 'in-progress')] });
		expect(order.idle).toEqual([
			{ project: { id: 'id-APP', identifier: 'APP' }, id: 'm-a', name: 'a' },
		]);
	});
});

describe('leftovers', () => {
	test('a closed module with open items names them alone, by the number', () => {
		const items = [item(10, 'started'), item(9, 'completed'), item(2, 'unstarted')];
		const ids = ['APP-10', 'APP-9', 'APP-99', 'APP-2'];
		const order = orderOf(items, {
			APP: [module('done', 'completed', ids), module('dropped', 'cancelled', ['APP-10'])],
		});
		expect(order.leftovers).toEqual([
			{
				project: { id: 'id-APP', identifier: 'APP' },
				id: 'm-done',
				name: 'done',
				open: [
					{ key: 'APP-2', name: 'task 2' },
					{ key: 'APP-10', name: 'task 10' },
				],
			},
			{
				project: { id: 'id-APP', identifier: 'APP' },
				id: 'm-dropped',
				name: 'dropped',
				open: [{ key: 'APP-10', name: 'task 10' }],
			},
		]);
	});

	test('a closed module with closed or unknown items only is not told', () => {
		const order = orderOf([item(1, 'completed')], {
			APP: [module('a', 'completed', ['APP-1']), module('b', 'cancelled', ['APP-99'])],
		});
		expect(order.leftovers).toEqual([]);
	});

	test('an open module is not told, a closed one with the same item is', () => {
		const order = orderOf([item(1, 'started')], {
			APP: [module('open', 'in-progress', ['APP-1']), module('shut', 'completed', ['APP-1'])],
		});
		expect(order.leftovers.map((ref) => ref.name)).toEqual(['shut']);
		expect(order.idle).toEqual([]);
	});
});

test('modules are told by the identifier of the project, then by their name', () => {
	const modules = {
		WEB: [module('alpha', 'in-progress'), module('old', 'completed', ['WEB-1'])],
		APP: [
			module('beta', 'in-progress'),
			module('Gamma', 'completed', ['APP-1']),
			module('Alpha', 'in-progress'),
			module('delta', 'completed', ['APP-1']),
		],
	};
	const order = orderOf([item(1), item(1, 'backlog', 30 * DAY, 'WEB')], modules, [
		project('WEB'),
		project('APP'),
	]);
	const told = (refs: typeof order.idle) =>
		refs.map((ref) => `${ref.project.identifier} ${ref.name}`);
	expect(told(order.idle)).toEqual(['APP Alpha', 'APP beta', 'WEB alpha']);
	expect(told(order.leftovers)).toEqual(['APP delta', 'APP Gamma', 'WEB old']);
});
