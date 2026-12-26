// What plane-discord asks of Plane, for plane-contract.test.ts and for the script that records the answers of a live one.
import { join } from 'node:path';

import type { PlaneHttp } from '@alxwlw/plane-app/http';
import {
	idOf,
	numberOf,
	type Scenario,
	type ScenarioSet,
	shared,
	sharedDir,
	SOURCE,
} from '@alxwlw/plane-fake';
import { expect } from 'bun:test';

import { PlaneClient } from '../src/plane/client.ts';

// No scenario asks for the bot of the installation.
export const client = (http: PlaneHttp) => new PlaneClient(http, 'inst-1');

const whole: Scenario<PlaneClient> = {
	name: 'plane-discord reads a whole work item',
	given: {
		labels: ['discord-one', 'discord-two', 'discord-unused'],
		items: [
			{
				ref: 'task',
				name: 'Discord: whole',
				state: 'unstarted',
				assigned: true,
				labels: ['discord-one', 'discord-two'],
				description_html: '<p>Discord reads the whole of it</p>',
			},
		],
	},
	async run(plane, w) {
		const { labels, ...item } = await plane.getWorkItem(w.main, idOf(w, 'task'));
		expect(item).toEqual({
			id: idOf(w, 'task'),
			projectId: w.main,
			sequenceId: numberOf(w, 'task'),
			name: 'Discord: whole',
			stateId: w.state.unstarted,
			assignees: [w.me],
			priority: 'none',
			descriptionHtml: '<p>Discord reads the whole of it</p>',
		});
		// Plane promises no order of them.
		const given = [idOf(w, 'discord-one'), idOf(w, 'discord-two')];
		expect(labels?.toSorted()).toEqual(given.toSorted());
	},
};

const comment: Scenario<PlaneClient> = {
	name: 'one comment is read',
	given: { items: [{ ref: 'task', name: 'Discord: commented' }] },
	async run(plane, w) {
		const task = idOf(w, 'task');
		const write = (text: string, externalId: string) =>
			plane.createComment(w.main, task, {
				comment_html: `<p>${text}</p>`,
				external_id: externalId,
				external_source: SOURCE,
			});
		const { id } = await write('the one read', 'read-comment');
		await write('another', 'read-comment-another');
		expect(await plane.getComment(w.main, task, id)).toEqual({
			id,
			html: '<p>the one read</p>',
			actorId: w.me,
			externalSource: SOURCE,
			externalId: 'read-comment',
		});
	},
};

const modules: Scenario<PlaneClient> = {
	name: 'the modules of a work item are found',
	given: {
		items: [
			{ ref: 'task', name: 'Discord: in a module' },
			{ ref: 'neighbour', name: 'Discord: in the other module' },
		],
		modules: [
			{ ref: 'without', name: 'Discord: without it', items: ['neighbour'] },
			{ ref: 'with', name: 'Discord: with it', items: ['neighbour', 'task'] },
		],
	},
	async run(plane, w) {
		const both = [idOf(w, 'without'), idOf(w, 'with')];
		expect(await plane.getWorkItemModules(w.main, idOf(w, 'task'), both)).toEqual([
			idOf(w, 'with'),
		]);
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
			shared.workItemByExternalId,
			shared.repeatedComment,
			shared.commentByExternalId,
		],
	},
	{ dir: join(import.meta.dir, 'recordings'), scenarios: [whole, comment, modules] },
];
