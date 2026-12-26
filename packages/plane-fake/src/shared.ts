import { join } from 'node:path';

import type { Upsert } from '@alxwlw/plane-app/http';
import { expect } from 'bun:test';

import { idOf, keyOf, numberOf, refusal, type Scenario, SOURCE, type World } from './scenario.ts';

/** The tapes of `shared`: every client plays the same ones. */
export const sharedDir: string = join(import.meta.dir, '..', 'recordings');

type ItemRead = { id: string; sequenceId: number };
type NewItem = {
	name: string;
	description_html: string;
	// Two fields only plane-hooks sends: with one body for every client there is one tape.
	priority: 'none';
	labels: string[];
	external_id: string;
	external_source: string;
};
type NewComment = { comment_html: string; external_id: string; external_source: string };

type Projects = { listProjects(): Promise<{ id: string; identifier: string }[]> };
type States = {
	listStates(projectId: string): Promise<{ id: string; name: string | null; group: string }[]>;
};
type Labels = { listLabels(projectId: string): Promise<{ id: string; name: string }[]> };
type Members = { listMembers(): Promise<{ id: string; displayName: string }[]> };
type ItemById = { getWorkItem(projectId: string, workItemId: string): Promise<ItemRead | null> };
type ItemByKey = { getWorkItemByKey(key: string): Promise<ItemRead | null> };
type NewItems = { createWorkItem(projectId: string, item: NewItem): Promise<Upsert> };
type ItemByExternalId = {
	findWorkItemByExternalId(
		projectId: string,
		source: string,
		externalId: string,
	): Promise<{ id: string } | null>;
};
type NewComments = {
	createComment(projectId: string, workItemId: string, comment: NewComment): Promise<Upsert>;
};
type CommentByExternalId = {
	findCommentByExternalId(
		projectId: string,
		workItemId: string,
		source: string,
		externalIds: readonly string[],
	): Promise<{ id: string } | null>;
};
type NewLinks = {
	createLink(
		projectId: string,
		workItemId: string,
		link: { url: string; title: string },
	): Promise<'created' | 'exists'>;
};

const OTHER_SOURCE = `${SOURCE}-other`;

/** `{ id, sequenceId }` of what is given as `ref`, for a work item that was read. */
const given = (w: World, ref: string): ItemRead => ({
	id: idOf(w, ref),
	sequenceId: numberOf(w, ref),
});

/** What a read ends in when Plane does not show the work item: null for a client that allows a 404, else the status. */
const unshown = (call: Promise<ItemRead | null>): Promise<unknown> =>
	call.catch(() => refusal(call));

const projects: Scenario<Projects> = {
	name: 'projects are listed',
	async run(client, w) {
		const rows = await client.listProjects();
		const main = rows.find((row) => row.id === w.main);
		const other = rows.find((row) => row.id === w.other);
		expect(main?.identifier).toBe(w.identifier);
		expect(other?.identifier).toMatch(/\S/);
		expect(other?.identifier).not.toBe(w.identifier);
	},
};

const states: Scenario<States> = {
	name: 'a new project has a state of every group',
	async run(client, w) {
		const rows = await client.listStates(w.main);
		const five = (
			[
				['backlog', 'Backlog'],
				['unstarted', 'Todo'],
				['started', 'In Progress'],
				['completed', 'Done'],
				['cancelled', 'Cancelled'],
			] as const
		).map(([group, name]) => ({ id: w.state[group], name, group }));
		// In this order. Another Plane may have a state more.
		const listed = rows.filter((row) => five.some(({ id }) => id === row.id));
		expect(listed.map(({ id, name, group }) => ({ id, name, group }))).toEqual(five);
	},
};

const labels: Scenario<Labels> = {
	name: 'labels are listed',
	given: { labels: ['listed-one', 'listed-two'] },
	async run(client, w) {
		const rows = await client.listLabels(w.main);
		// The newest first. The project may hold labels of other scenarios.
		const mine = ['listed-two', 'listed-one'].map((name) => ({ id: idOf(w, name), name }));
		const listed = rows.filter((row) => mine.some(({ id }) => id === row.id));
		expect(listed.map(({ id, name }) => ({ id, name }))).toEqual(mine);
	},
};

const members: Scenario<Members> = {
	name: 'members are listed',
	async run(client, w) {
		const rows = await client.listMembers();
		expect(rows.find((row) => row.id === w.me)?.displayName).toMatch(/\S/);
	},
};

const workItem: Scenario<ItemById> = {
	name: 'a work item is read by id',
	given: {
		labels: ['read-by-id'],
		items: [
			{ ref: 'before', name: 'By id: the one before' },
			{ ref: 'task', name: 'By id: assigned', assigned: true, labels: ['read-by-id'] },
		],
	},
	async run(client, w) {
		expect(await client.getWorkItem(w.main, idOf(w, 'task'))).toMatchObject(given(w, 'task'));
	},
};

const workItemGone: Scenario<ItemById> = {
	name: 'an unknown, an archived and a deleted work item are not shown by id',
	given: {
		items: [
			{ ref: 'elsewhere', name: 'By id: elsewhere', project: 'other' },
			{ ref: 'archived', name: 'By id: archived', state: 'completed', archived: true },
			{ ref: 'deleted', name: 'By id: deleted', deleted: true },
		],
	},
	async run(client, w) {
		const read = (id: string) => client.getWorkItem(w.main, id);
		// Refused for every client: none of them allows a 403.
		expect(await refusal(read(w.missing))).toBe(403);
		expect(await refusal(read(idOf(w, 'elsewhere')))).toBe(403);
		expect([null, 404] as unknown[]).toContain(await unshown(read(idOf(w, 'archived'))));
		// Not known yet: whether a deleted one is refused as an unknown one or not shown as an archived one.
		expect([null, 403, 404] as unknown[]).toContain(await unshown(read(idOf(w, 'deleted'))));
	},
};

const workItemByKey: Scenario<ItemByKey> = {
	name: 'a work item is read by key',
	given: {
		items: [
			{ ref: 'before', name: 'By key: the one before' },
			{ ref: 'task', name: 'By key: open' },
			{ ref: 'archived', name: 'By key: archived', state: 'completed', archived: true },
			{ ref: 'deleted', name: 'By key: deleted', deleted: true },
		],
	},
	async run(client, w) {
		expect(await client.getWorkItemByKey(keyOf(w, 'task'))).toMatchObject(given(w, 'task'));
		// Neither a number no work item has nor a prefix no project has.
		expect(await client.getWorkItemByKey(`${w.identifier}-999999`)).toBeNull();
		expect(await client.getWorkItemByKey('ZZNOPE-1')).toBeNull();
		expect(await client.getWorkItemByKey(keyOf(w, 'archived'))).toBeNull();
		expect(await client.getWorkItemByKey(keyOf(w, 'deleted'))).toBeNull();
	},
};

const newItem = (name: string, externalId: string): NewItem => ({
	name,
	description_html: '<p>made by a scenario</p>',
	priority: 'none',
	labels: [],
	external_id: externalId,
	external_source: SOURCE,
});

const repeatedWorkItem: Scenario<NewItems> = {
	name: 'a repeated work item is the first one',
	given: {
		items: [
			{
				ref: 'archived',
				name: 'Repeated: archived',
				state: 'completed',
				external_id: 'repeated-item-archived',
				archived: true,
			},
		],
	},
	async run(client, w) {
		const first = await client.createWorkItem(w.main, newItem('Repeated: one', 'repeated-item'));
		expect(first.created).toBe(true);
		const again = newItem('Repeated: two', 'repeated-item');
		expect(await client.createWorkItem(w.main, again)).toEqual({ id: first.id, created: false });
		const archived = newItem('Repeated: three', 'repeated-item-archived');
		expect(await client.createWorkItem(w.main, archived)).toEqual({
			id: idOf(w, 'archived'),
			created: false,
		});
		// The id is unique within one project.
		const elsewhere = await client.createWorkItem(w.other, again);
		expect(elsewhere.created).toBe(true);
		expect(elsewhere.id).not.toBe(first.id);
	},
};

const workItemByExternalId: Scenario<ItemByExternalId> = {
	name: 'a work item is found by external id',
	given: {
		items: [
			{ ref: 'before', name: 'By external id: the one before', external_id: 'found-item-before' },
			{ ref: 'task', name: 'By external id: open', external_id: 'found-item' },
			{
				ref: 'archived',
				name: 'By external id: archived',
				state: 'completed',
				external_id: 'found-item-archived',
				archived: true,
			},
		],
	},
	async run(client, w) {
		const find = (externalId: string) =>
			client.findWorkItemByExternalId(w.main, SOURCE, externalId);
		expect(await find('found-item')).toEqual({ id: idOf(w, 'task') });
		expect(await find('found-item-nobody-has')).toBeNull();
		expect(await find('found-item-archived')).toEqual({ id: idOf(w, 'archived') });
	},
};

const repeatedComment: Scenario<NewComments> = {
	name: 'a repeated comment is the first one',
	given: {
		items: [
			{ ref: 'one', name: 'Repeated comment: one' },
			{ ref: 'two', name: 'Repeated comment: two' },
			{ ref: 'elsewhere', name: 'Repeated comment: elsewhere', project: 'other' },
		],
	},
	async run(client, w) {
		const comment = {
			comment_html: '<p>made by a scenario</p>',
			external_id: 'repeated-comment',
			external_source: SOURCE,
		};
		const one = idOf(w, 'one');
		const first = await client.createComment(w.main, one, comment);
		expect(first.created).toBe(true);
		const repeated = { id: first.id, created: false };
		expect(await client.createComment(w.main, one, comment)).toEqual(repeated);
		// Unique across the project, not within one work item.
		expect(await client.createComment(w.main, idOf(w, 'two'), comment)).toEqual(repeated);

		const foreign = { ...comment, external_source: OTHER_SOURCE };
		const bySource = await client.createComment(w.main, one, foreign);
		const byProject = await client.createComment(w.other, idOf(w, 'elsewhere'), comment);
		expect([bySource.created, byProject.created]).toEqual([true, true]);
		expect([bySource.id, byProject.id]).not.toContain(first.id);
	},
};

const commentByExternalId: Scenario<NewComments & CommentByExternalId> = {
	name: 'a comment is found by external id',
	given: {
		items: [
			{ ref: 'one', name: 'Found comment: one' },
			{ ref: 'two', name: 'Found comment: two' },
		],
	},
	async run(client, w) {
		const [one, two] = [idOf(w, 'one'), idOf(w, 'two')];
		const write = async (item: string, externalId: string) => {
			const comment = {
				comment_html: '<p>made by a scenario</p>',
				external_id: externalId,
				external_source: SOURCE,
			};
			return { id: (await client.createComment(w.main, item, comment)).id };
		};
		const onOne = await write(one, 'found-comment-one');
		const onTwo = await write(two, 'found-comment-two');
		const find = (item: string, source: string, ...externalIds: string[]) =>
			client.findCommentByExternalId(w.main, item, source, externalIds);

		expect(await find(one, SOURCE, 'found-comment-nobody-has', 'found-comment-one')).toEqual(onOne);
		expect(await find(two, SOURCE, 'found-comment-two')).toEqual(onTwo);
		// The comment of another work item, and the same id under another source, are not found.
		expect(await find(two, SOURCE, 'found-comment-one')).toBeNull();
		expect(await find(one, OTHER_SOURCE, 'found-comment-one')).toBeNull();
	},
};

const repeatedLink: Scenario<NewLinks> = {
	name: 'a repeated link exists',
	given: {
		items: [
			{ ref: 'one', name: 'Repeated link: one' },
			{ ref: 'two', name: 'Repeated link: two' },
		],
	},
	async run(client, w) {
		const link = { url: 'https://example.com/repeated-link', title: 'Repeated link' };
		expect(await client.createLink(w.main, idOf(w, 'one'), link)).toBe('created');
		expect(await client.createLink(w.main, idOf(w, 'one'), link)).toBe('exists');
		expect(await client.createLink(w.main, idOf(w, 'two'), link)).toBe('created');
	},
};

/** The operations more than one client has, each over the methods it calls. */
export const shared = {
	projects,
	states,
	labels,
	members,
	workItem,
	workItemGone,
	workItemByKey,
	repeatedWorkItem,
	workItemByExternalId,
	repeatedComment,
	commentByExternalId,
	repeatedLink,
};
