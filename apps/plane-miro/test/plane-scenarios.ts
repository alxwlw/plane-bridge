// What plane-miro asks of Plane, for plane-contract.test.ts and for the script that records the answers of a live one.
import { join } from 'node:path';

import type { PlaneHttp } from '@alxwlw/plane-app/http';
import {
	idOf,
	keyOf,
	numberOf,
	refusal,
	type Scenario,
	type ScenarioSet,
	shared,
	sharedDir,
} from '@alxwlw/plane-fake';
import { expect } from 'bun:test';

import { PlaneClient } from '../src/plane/client.ts';

// No scenario asks for the bot of the installation.
export const client = (http: PlaneHttp) => new PlaneClient(http, 'inst-1');

const whole: Scenario<PlaneClient> = {
	name: 'plane-miro reads a whole work item',
	given: {
		items: [
			{
				ref: 'task',
				name: 'Miro: whole',
				state: 'started',
				assigned: true,
				description_html: '<p>Miro reads the whole of it</p>',
			},
		],
	},
	async run(plane, w) {
		expect(await plane.getWorkItem(w.main, idOf(w, 'task'))).toEqual({
			id: idOf(w, 'task'),
			projectId: w.main,
			sequenceId: numberOf(w, 'task'),
			name: 'Miro: whole',
			stateId: w.state.started,
			assignees: [w.me],
			descriptionHtml: '<p>Miro reads the whole of it</p>',
		});
	},
};

const search: Scenario<PlaneClient> = {
	name: 'work items are searched by a word and by key',
	given: {
		items: [
			{ ref: 'open', name: 'Miro: a Quetzalcoatlus to find' },
			{
				ref: 'archived',
				name: 'Miro: an archived quetzalcoatlus',
				state: 'completed',
				archived: true,
			},
		],
	},
	async run(plane, w) {
		const open = {
			id: idOf(w, 'open'),
			projectId: w.main,
			key: keyOf(w, 'open'),
			name: 'Miro: a Quetzalcoatlus to find',
		};
		// The case of the word does not matter; a key also finds the same number in other projects.
		const byWord = await plane.searchWorkItems('quetzalcoatlus');
		const byKey = await plane.searchWorkItems(open.key);
		const byArchivedKey = await plane.searchWorkItems(keyOf(w, 'archived'));
		expect(byWord).toContainEqual(open);
		expect(byKey).toContainEqual(open);
		for (const hits of [byWord, byArchivedKey])
			expect(hits.map((hit) => hit.id)).not.toContain(idOf(w, 'archived'));
	},
};

const searchNothing: Scenario<PlaneClient> = {
	name: 'an empty search finds nothing',
	given: { items: [{ ref: 'task', name: 'Miro: not searched for' }] },
	async run(plane) {
		expect(await plane.searchWorkItems('')).toEqual([]);
	},
};

const description: Scenario<PlaneClient> = {
	name: 'the description of a work item is replaced',
	given: {
		items: [{ ref: 'task', name: 'Miro: described', description_html: '<p>before</p>' }],
	},
	async run(plane, w) {
		const id = idOf(w, 'task');
		const before = await plane.getWorkItem(w.main, id);
		expect(before?.descriptionHtml).toBe('<p>before</p>');
		await plane.updateDescription(w.main, id, '<p>after</p>');
		expect(await plane.getWorkItem(w.main, id)).toEqual({
			...before!,
			descriptionHtml: '<p>after</p>',
		});
		expect(await refusal(plane.updateDescription(w.main, w.missing, '<p>after</p>'))).toBe(404);
	},
};

export const sets: ScenarioSet<PlaneClient>[] = [
	{
		dir: sharedDir,
		scenarios: [
			shared.projects,
			shared.states,
			shared.members,
			shared.workItem,
			shared.workItemGone,
			shared.workItemByKey,
			shared.repeatedWorkItem,
			shared.repeatedComment,
			shared.commentByExternalId,
			shared.repeatedLink,
		],
	},
	{
		dir: join(import.meta.dir, 'recordings'),
		scenarios: [whole, search, searchNothing, description],
	},
];
