// What plane-graph asks of Plane. The module loads outside `bun test` too: it registers no test itself.
import { join } from 'node:path';

import type { PlaneHttp } from '@alxwlw/plane-app/http';
import {
	idOf,
	numberOf,
	type Scenario,
	type ScenarioSet,
	shared,
	sharedDir,
} from '@alxwlw/plane-fake';
import { expect } from 'bun:test';

import { PlaneClient } from '../src/plane/client.ts';

export const client = (http: PlaneHttp) => new PlaneClient(http);

const items: Scenario<PlaneClient> = {
	name: 'work items are listed newest first',
	given: {
		labels: ['graph-one', 'graph-two', 'graph-unused'],
		items: [
			{ ref: 'parent', name: 'Graph: the parent' },
			{
				ref: 'child',
				name: 'Graph: the child',
				state: 'started',
				labels: ['graph-one', 'graph-two'],
				parent: 'parent',
				start_date: '2026-02-03',
				description_html: '<p>Graph lists the child</p>',
			},
			{ ref: 'archived', name: 'Graph: archived', state: 'cancelled', archived: true },
		],
	},
	async run(plane, w) {
		const rows = await plane.listWorkItems(w.main);
		const [parent, child] = [idOf(w, 'parent'), idOf(w, 'child')];
		// Not known yet: in what order a list gives the labels of one work item. The two rows seen had them oldest first.
		const row = (id: string) => {
			const found = rows.find((one) => one.id === id);
			return { ...found, labelIds: found?.labelIds.toSorted() };
		};
		expect(row(parent)).toMatchObject({
			projectId: w.main,
			sequenceId: numberOf(w, 'parent'),
			name: 'Graph: the parent',
			description: '',
			stateId: w.state.backlog,
			parentId: null,
			labelIds: [],
			startDate: null,
		});
		expect(row(child)).toMatchObject({
			projectId: w.main,
			sequenceId: numberOf(w, 'child'),
			name: 'Graph: the child',
			description: 'Graph lists the child',
			stateId: w.state.started,
			parentId: parent,
			labelIds: [idOf(w, 'graph-one'), idOf(w, 'graph-two')].toSorted(),
			startDate: '2026-02-03',
		});
		// The project may hold work items of other scenarios.
		const mine = [parent, child, idOf(w, 'archived')];
		expect(rows.map((one) => one.id).filter((id) => mine.includes(id))).toEqual([child, parent]);
	},
};

const whole: Scenario<PlaneClient> = {
	name: 'plane-graph reads one work item as the list has it',
	given: {
		labels: ['graph-whole-one', 'graph-whole-two'],
		items: [
			{ ref: 'above', name: 'Graph: above the whole' },
			{
				ref: 'task',
				name: 'Graph: whole',
				state: 'unstarted',
				assigned: true,
				labels: ['graph-whole-one', 'graph-whole-two'],
				parent: 'above',
				start_date: '2026-03-04',
				description_html: '<p>Graph reads the whole of it</p>',
			},
		],
	},
	async run(plane, w) {
		const id = idOf(w, 'task');
		const listed = (await plane.listWorkItems(w.main)).find((row) => row.id === id);
		expect(await plane.getWorkItem(w.main, id)).toEqual({
			id,
			projectId: w.main,
			sequenceId: numberOf(w, 'task'),
			name: 'Graph: whole',
			description: 'Graph reads the whole of it',
			stateId: w.state.unstarted,
			parentId: idOf(w, 'above'),
			// The newest first.
			labelIds: [idOf(w, 'graph-whole-two'), idOf(w, 'graph-whole-one')],
			startDate: '2026-03-04',
			createdAt: listed?.createdAt ?? 'not listed',
			updatedAt: listed?.updatedAt ?? 'not listed',
		});
	},
};

const modules: Scenario<PlaneClient> = {
	name: 'modules are listed with their work items',
	given: {
		items: [
			{ ref: 'one', name: 'Graph: in both modules' },
			{ ref: 'two', name: 'Graph: in one module' },
			{ ref: 'none', name: 'Graph: in no module' },
		],
		modules: [
			{ ref: 'both', name: 'Graph: two work items', items: ['one', 'two'] },
			{ ref: 'single', name: 'Graph: one work item', items: ['one'] },
		],
	},
	async run(plane, w) {
		const rows = await plane.listModules(w.main);
		const [one, two] = [idOf(w, 'one'), idOf(w, 'two')];
		const projectId = w.main;
		const [both, single] = [idOf(w, 'both'), idOf(w, 'single')];
		// The newest module first, the oldest work item first. The project may hold modules of other scenarios.
		expect(rows.filter(({ id }) => id === both || id === single)).toEqual([
			{ id: single, projectId, name: 'Graph: one work item', itemIds: [one] },
			{ id: both, projectId, name: 'Graph: two work items', itemIds: [one, two] },
		]);
	},
};

const relations: Scenario<PlaneClient> = {
	name: 'relations are read from both ends',
	given: {
		items: [
			{ ref: 'blocker', name: 'Graph: blocks' },
			{ ref: 'blocked', name: 'Graph: is blocked' },
			{ ref: 'related', name: 'Graph: is related' },
		],
		relations: [
			{ from: 'blocker', to: 'blocked', type: 'blocks' },
			{ from: 'blocker', to: 'related', type: 'relates' },
		],
	},
	async run(plane, w) {
		const [blocker, blocked, related] = [
			idOf(w, 'blocker'),
			idOf(w, 'blocked'),
			idOf(w, 'related'),
		];
		const blocks = { from: blocker, to: blocked, type: 'blocks' as const };
		// Symmetric: plane-graph orders the pair by id.
		const pair = [blocker, related].toSorted();
		const relates = { from: pair[0]!, to: pair[1]!, type: 'relates' as const };
		expect(await plane.getRelations(w.main, blocker)).toEqual([blocks, relates]);
		expect(await plane.getRelations(w.main, blocked)).toEqual([blocks]);
		expect(await plane.getRelations(w.main, related)).toEqual([relates]);
	},
};

export const sets: ScenarioSet<PlaneClient>[] = [
	{
		dir: sharedDir,
		scenarios: [
			shared.projects,
			shared.states,
			shared.labels,
			shared.workItem,
			shared.workItemGone,
		],
	},
	{ dir: join(import.meta.dir, 'recordings'), scenarios: [items, whole, modules, relations] },
];
