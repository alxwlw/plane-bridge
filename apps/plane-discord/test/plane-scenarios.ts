// What plane-discord asks of Plane. The module loads outside `bun test` too: it registers no test itself.
import { join } from 'node:path';

import { PlaneApiError, type PlaneHttp } from '@alxwlw/plane-app/http';
import {
	idOf,
	keyOf,
	numberOf,
	refusal,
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
		expect(await plane.getWorkItem(w.main, idOf(w, 'task'))).toEqual({
			id: idOf(w, 'task'),
			projectId: w.main,
			sequenceId: numberOf(w, 'task'),
			name: 'Discord: whole',
			stateId: w.state.unstarted,
			assignees: [w.me],
			priority: 'none',
			descriptionHtml: '<p>Discord reads the whole of it</p>',
			// The newest first.
			labels: [idOf(w, 'discord-two'), idOf(w, 'discord-one')],
		});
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
		expect(await refusal(plane.getComment(w.main, task, w.missing))).toBe(404);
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

const filed: Scenario<PlaneClient> = {
	name: 'a request is filed into Intake',
	async run(plane, w) {
		const request = { name: 'Discord: filed', description_html: '<p>a filed request</p>' };
		const { id } = await plane.createIntakeItem(w.main, request);
		expect(await plane.getIntakeItem(w.main, id)).toMatchObject({
			status: 'pending',
			duplicateOf: null,
			item: {
				id,
				projectId: w.main,
				name: request.name,
				descriptionHtml: request.description_html,
				labels: [],
			},
		});
		expect(await refusal(plane.getWorkItem(w.main, id))).toBe(404);
		// Unlike the read by id, the one by key shows a request with no decision yet.
		const filedAs = await plane.getIntakeItem(w.main, id);
		const key = `${w.identifier}-${filedAs?.item.sequenceId}`;
		expect(await plane.getWorkItemByKey(key)).toMatchObject({
			id,
			projectId: w.main,
			name: request.name,
		});
		const comment = await plane.createComment(w.main, id, {
			comment_html: '<p>on a request</p>',
			external_id: 'request-comment',
			external_source: SOURCE,
		});
		expect(comment.created).toBe(true);
		expect(await plane.findCommentByExternalId(w.main, id, SOURCE, ['request-comment'])).toEqual({
			id: comment.id,
		});
		// The other project has no Intake.
		const refused = { name: 'Discord: refused', description_html: '<p>nowhere</p>' };
		expect(await refusal(plane.createIntakeItem(w.other, refused))).toBe(400);
		expect(await plane.getIntakeItem(w.main, w.missing)).toBeNull();
	},
};

/**
 * A read whose answer is not known yet: what Plane shows passes, and so does its 404; the tape keeps which it was. No
 * answer at all, as for a request the tape has not, and any other refusal fail.
 */
const observed = (read: Promise<unknown>) =>
	read.catch((error: unknown) => {
		if (error instanceof PlaneApiError && error.status !== 404) throw error;
	});

/** A scenario with one request of each decision, so that a refusal of one does not lose the others. */
const accepted: Scenario<PlaneClient> = {
	name: 'a request is accepted',
	given: { requests: [{ ref: 'request', name: 'Discord: to accept', decided: 'accepted' }] },
	async run(plane, w) {
		const id = idOf(w, 'request');
		expect(await plane.getIntakeItem(w.main, id)).toMatchObject({
			status: 'accepted',
			duplicateOf: null,
		});
		expect((await plane.getWorkItem(w.main, id)).stateId).toBe(w.state.backlog);
		expect(await plane.getWorkItemByKey(keyOf(w, 'request'))).toMatchObject({ id });
	},
};

const declined: Scenario<PlaneClient> = {
	name: 'a request is declined',
	given: { requests: [{ ref: 'request', name: 'Discord: to decline', decided: 'declined' }] },
	async run(plane, w) {
		const id = idOf(w, 'request');
		expect(await plane.getIntakeItem(w.main, id)).toMatchObject({
			status: 'declined',
			duplicateOf: null,
		});
		// Not asserted: tightened from the tape after the recording.
		await observed(plane.getWorkItem(w.main, id));
		// Not asserted: tightened from the tape after the recording.
		await observed(plane.getWorkItemByKey(keyOf(w, 'request')));
	},
};

const snoozed: Scenario<PlaneClient> = {
	name: 'a request is snoozed',
	given: { requests: [{ ref: 'request', name: 'Discord: to snooze', decided: 'snoozed' }] },
	async run(plane, w) {
		expect(await plane.getIntakeItem(w.main, idOf(w, 'request'))).toMatchObject({
			status: 'snoozed',
			duplicateOf: null,
		});
		// Not asserted: tightened from the tape after the recording.
		await observed(plane.getWorkItem(w.main, idOf(w, 'request')));
		// Not asserted: tightened from the tape after the recording.
		await observed(plane.getWorkItemByKey(keyOf(w, 'request')));
	},
};

const duplicate: Scenario<PlaneClient> = {
	name: 'a request is a duplicate',
	given: {
		items: [{ ref: 'original', name: 'Discord: the original' }],
		requests: [
			{ ref: 'request', name: 'Discord: a duplicate', decided: 'duplicate', of: 'original' },
		],
	},
	async run(plane, w) {
		expect(await plane.getIntakeItem(w.main, idOf(w, 'request'))).toMatchObject({
			status: 'duplicate',
			duplicateOf: idOf(w, 'original'),
		});
		// Not asserted: tightened from the tape after the recording.
		await observed(plane.getWorkItem(w.main, idOf(w, 'request')));
		// Not asserted: tightened from the tape after the recording.
		await observed(plane.getWorkItemByKey(keyOf(w, 'request')));
	},
};

const labelled: Scenario<PlaneClient> = {
	name: 'a request carries its labels',
	given: {
		labels: ['discord-request-one', 'discord-request-two'],
		requests: [
			{
				ref: 'request',
				name: 'Discord: labelled request',
				labels: ['discord-request-one', 'discord-request-two'],
			},
		],
	},
	async run(plane, w) {
		const got = await plane.getIntakeItem(w.main, idOf(w, 'request'));
		// The order of the labels of a request is not promised.
		expect(got?.item.labels?.toSorted()).toEqual(
			[idOf(w, 'discord-request-one'), idOf(w, 'discord-request-two')].toSorted(),
		);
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
	{
		dir: join(import.meta.dir, 'recordings'),
		scenarios: [whole, comment, modules, filed, accepted, declined, snoozed, duplicate, labelled],
	},
];
