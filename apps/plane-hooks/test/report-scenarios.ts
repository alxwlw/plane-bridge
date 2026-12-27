// What the weekly report asks of Plane. The module loads outside `bun test` too: it registers no test itself.
import { join } from 'node:path';

import type { PlaneHttp } from '@alxwlw/plane-app/http';
import {
	idOf,
	keyOf,
	type Scenario,
	type ScenarioSet,
	type StateGroup,
	type World,
} from '@alxwlw/plane-fake';
import { expect } from 'bun:test';

import { ReportClient, type ReportPlane, type ReportProject } from '../src/report/client.ts';

/** The installation is asked by no scenario: the recorder has no bot token. */
export const client = (http: PlaneHttp): ReportPlane => new ReportClient(http, 'installation');

const main = (w: World): ReportProject => ({
	id: w.main,
	identifier: w.identifier,
	name: w.identifier,
	modules: true,
});

/** The item given as `ref`, among those the client lists. */
async function listed(plane: ReportPlane, w: World, ref: string) {
	const items = await plane.items(main(w));
	const item = items.find((one) => one.id === idOf(w, ref));
	if (item === undefined) throw new Error(`${ref} is not listed`);
	expect(item.key).toBe(keyOf(w, ref));
	return item;
}

const moment = (text: string | null): number => Date.parse(text ?? '');

const DONE: StateGroup = 'completed';

const changed: Scenario<ReportPlane> = {
	name: 'report: a change of state is in the history',
	given: { items: [{ ref: 'done', name: 'Report: closed', moved: 'completed' }] },
	async run(plane, w) {
		const id = idOf(w, 'done');
		const history = await plane.history(w.main, id);
		expect(history.map((record) => record.state?.to ?? null)).toEqual([null, w.state[DONE]]);
		expect(await plane.comments(w.main, id)).toEqual([]);
		const item = await listed(plane, w, 'done');
		expect(item.stateId).toBe(w.state[DONE]);
		expect(moment(item.lastActivityAt)).toBeGreaterThanOrEqual(moment(item.createdAt));
	},
};

const commented: Scenario<ReportPlane> = {
	name: 'report: a comment moves the last activity only',
	given: {
		items: [{ ref: 'task', name: 'Report: commented' }],
		comments: [{ ref: 'note', on: 'task', comment_html: '<p>report note</p>' }],
	},
	async run(plane, w) {
		const id = idOf(w, 'task');
		const comments = await plane.comments(w.main, id);
		expect(comments.map((comment) => comment.by.actor)).toEqual([w.me]);
		const item = await listed(plane, w, 'task');
		expect(moment(item.lastActivityAt)).toBeGreaterThan(moment(item.createdAt));
		// The record of the making, and none for the comment.
		const history = await plane.history(w.main, id);
		expect(history.map((record) => record.state)).toEqual([null]);
	},
};

const archived: Scenario<ReportPlane> = {
	name: 'report: an archived work item is listed',
	given: {
		items: [{ ref: 'kept', name: 'Report: archived', state: 'completed', archived: true }],
	},
	async run(plane, w) {
		const item = await listed(plane, w, 'kept');
		expect(moment(item.lastActivityAt)).toBeGreaterThanOrEqual(moment(item.createdAt));
	},
};

const collections: Scenario<ReportPlane> = {
	name: 'report: a private collection says so',
	given: {
		collections: [
			{ ref: 'report-open', access: 'public' },
			{ ref: 'report-closed', access: 'private' },
		],
	},
	async run(plane, w) {
		// The one who made a collection owns it: Plane lists the owner of a private one and nobody of an open one.
		expect(await plane.collection(idOf(w, 'report-open'))).toEqual({
			private: false,
			owner: w.me,
			members: [],
		});
		expect(await plane.collection(idOf(w, 'report-closed'))).toEqual({
			private: true,
			owner: w.me,
			members: [w.me],
		});
		expect(await plane.collection(w.missing)).toBeNull();
	},
};

const pages: Scenario<ReportPlane> = {
	name: 'report: a page of the week is found',
	given: {
		collections: [
			{ ref: 'report-weeks', access: 'private' },
			{ ref: 'report-elsewhere', access: 'private' },
		],
		pages: [
			{
				ref: 'report-old',
				collection: 'report-weeks',
				name: 'Report: an old week',
				archived: true,
			},
			// The title of the week, in a collection that is not asked about.
			{ ref: 'report-stray', collection: 'report-elsewhere', name: 'Report: a week' },
		],
	},
	async run(plane, w) {
		const collection = idOf(w, 'report-weeks');
		const title = 'Report: a week';
		const { id } = await plane.createPage({
			title,
			html: '<p>report week</p>',
			collection,
			externalId: 'report-scenario-week',
		});
		expect(await plane.findPages(collection, title)).toEqual([{ id, archived: false }]);
		expect(await plane.findPages(collection, 'Report: an old week')).toEqual([
			{ id: idOf(w, 'report-old'), archived: true },
		]);
		expect(await plane.findPages(collection, 'Report: another week')).toEqual([]);
	},
};

const modules: Scenario<ReportPlane> = {
	name: 'report: modules tell their status and their work items',
	given: {
		items: [{ ref: 'filed', name: 'Report: filed' }],
		modules: [
			{ ref: 'running', name: 'Report: running', status: 'in-progress', items: ['filed'] },
			{ ref: 'finished', name: 'Report: finished', status: 'completed', items: [] },
		],
	},
	async run(plane, w) {
		const modules = await plane.modules(w.main);
		const of = (ref: string) => modules.find((one) => one.id === idOf(w, ref));
		expect(of('running')).toMatchObject({ name: 'Report: running', status: 'in-progress' });
		expect(of('finished')).toMatchObject({ name: 'Report: finished', status: 'completed' });
		expect(await plane.moduleItems(w.main, idOf(w, 'running'))).toEqual([idOf(w, 'filed')]);
		expect(await plane.moduleItems(w.main, idOf(w, 'finished'))).toEqual([]);
	},
};

export const sets: ScenarioSet<ReportPlane>[] = [
	{
		dir: join(import.meta.dir, 'recordings'),
		scenarios: [changed, commented, archived, collections, pages, modules],
	},
];
