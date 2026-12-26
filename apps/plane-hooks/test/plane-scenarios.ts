// What plane-hooks asks of Plane. The module loads outside `bun test` too: it registers no test itself.
import { join } from 'node:path';

import type { PlaneHttp } from '@alxwlw/plane-app/http';
import {
	idOf,
	numberOf,
	refusal,
	type Scenario,
	type ScenarioSet,
	shared,
	sharedDir,
	SOURCE,
} from '@alxwlw/plane-fake';
import { expect } from 'bun:test';

import { type NewComment, PlaneClient } from '../src/plane.ts';

export const client = (http: PlaneHttp) => new PlaneClient(http);

const archive: Scenario<PlaneClient> = {
	name: 'a closed work item is archived and brought back',
	given: {
		items: [
			{ ref: 'open', name: 'Archive: open', state: 'started' },
			{ ref: 'closed', name: 'Archive: closed', state: 'completed' },
		],
	},
	async run(plane, w) {
		const closed = idOf(w, 'closed');
		expect(await refusal(plane.archiveWorkItem(w.main, idOf(w, 'open')))).toBe(400);
		expect(await plane.isWorkItemArchived(w.main, closed)).toBe(false);
		await plane.archiveWorkItem(w.main, closed);
		expect(await plane.isWorkItemArchived(w.main, closed)).toBe(true);
		await plane.unarchiveWorkItem(w.main, closed);
		expect(await plane.isWorkItemArchived(w.main, closed)).toBe(false);
		expect(await refusal(plane.unarchiveWorkItem(w.main, closed))).toBe(404);
	},
};

const state: Scenario<PlaneClient> = {
	name: 'the state of a work item is set',
	given: { items: [{ ref: 'task', name: 'State: moved' }] },
	async run(plane, w) {
		const id = idOf(w, 'task');
		const read = { id, project: w.main, sequenceId: numberOf(w, 'task') };
		expect(await plane.getWorkItem(w.main, id)).toEqual({ ...read, state: w.state.backlog });
		await plane.setWorkItemState(w.main, id, w.state.started);
		expect(await plane.getWorkItem(w.main, id)).toEqual({ ...read, state: w.state.started });
	},
};

const stateOfArchived: Scenario<PlaneClient> = {
	name: 'the state of an archived work item is set',
	given: {
		items: [{ ref: 'archived', name: 'State: archived', state: 'completed', archived: true }],
	},
	async run(plane, w) {
		const id = idOf(w, 'archived');
		await plane.setWorkItemState(w.main, id, w.state.cancelled);
		// Plane shows no archived work item: it is brought back to be read.
		await plane.unarchiveWorkItem(w.main, id);
		expect((await plane.getWorkItem(w.main, id)).state).toBe(w.state.cancelled);
	},
};

const comments: Scenario<PlaneClient> = {
	name: 'comments are listed newest first and edited',
	given: { items: [{ ref: 'task', name: 'Comments: listed' }] },
	async run(plane, w) {
		const task = idOf(w, 'task');
		const write = async (comment: NewComment) =>
			(await plane.createComment(w.main, task, comment)).id;
		const mark = (externalId: string) => ({ external_id: externalId, external_source: SOURCE });
		const first = await write({ comment_html: '<p>first</p>', ...mark('listed-comment-1') });
		// A comment of a person has no external_id; no method of the client writes one like it.
		const second = await write({ comment_html: '<p>second</p>' } as NewComment);
		const third = await write({ comment_html: '<p>third</p>', ...mark('listed-comment-3') });

		const rows = await plane.listComments(w.main, task);
		const [newest, , oldest] = rows;
		const none = { external_id: null, external_source: null };
		expect(rows.map(({ created_at: _at, ...row }) => row)).toEqual([
			{ id: third, comment_html: '<p>third</p>', ...mark('listed-comment-3') },
			{ id: second, comment_html: '<p>second</p>', ...none },
			{ id: first, comment_html: '<p>first</p>', ...mark('listed-comment-1') },
		]);
		expect(Date.parse(newest?.created_at ?? '')).toBeGreaterThan(
			Date.parse(oldest?.created_at ?? ''),
		);

		await plane.updateComment(w.main, task, first, '<p>edited</p>');
		expect(await plane.listComments(w.main, task)).toEqual(
			rows.map((row) => (row.id === first ? { ...row, comment_html: '<p>edited</p>' } : row)),
		);
		// Not known yet: the status. The live Plane refuses the edit of an unknown comment, and not with the 404 of a read.
		const missing = plane.updateComment(w.main, task, w.missing, '<p>edited</p>');
		expect(await refusal(missing)).toBeGreaterThanOrEqual(400);
	},
};

const commentsOfNone: Scenario<PlaneClient> = {
	name: 'an unknown work item has no list of comments',
	async run(plane, w) {
		expect(await refusal(plane.listComments(w.main, w.missing))).toBe(403);
	},
};

const links: Scenario<PlaneClient> = {
	name: 'a link is listed',
	given: { items: [{ ref: 'task', name: 'Links: listed' }] },
	async run(plane, w) {
		const task = idOf(w, 'task');
		expect(await plane.listLinks(w.main, task)).toEqual([]);
		const urls = ['https://example.com/listed-link', 'https://example.com/listed-link-later'];
		for (const url of urls) await plane.createLink(w.main, task, { url, title: 'Listed link' });
		// Not known yet: the order of two links.
		const listed = (await plane.listLinks(w.main, task)).map((link) => link.url);
		expect(listed.toSorted()).toEqual(urls);
	},
};

const label: Scenario<PlaneClient> = {
	name: 'a label is made once',
	async run(plane, w) {
		const made = await plane.createLabel(w.main, 'made-once');
		expect(made.name).toBe('made-once');
		expect(await plane.listLabels(w.main)).toContainEqual(made);
		expect(await refusal(plane.createLabel(w.main, 'made-once'))).toBe(409);
	},
};

const statesOfNone: Scenario<PlaneClient> = {
	name: 'an unknown project is refused',
	async run(plane, w) {
		expect(await refusal(plane.listStates(w.missing))).toBe(403);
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
			shared.workItemByKey,
			shared.repeatedWorkItem,
			shared.workItemByExternalId,
			shared.repeatedComment,
			shared.repeatedLink,
		],
	},
	{
		dir: join(import.meta.dir, 'recordings'),
		scenarios: [
			archive,
			state,
			stateOfArchived,
			comments,
			commentsOfNone,
			links,
			label,
			statesOfNone,
		],
	},
];
