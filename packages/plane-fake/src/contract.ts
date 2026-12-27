import type { PlaneHttp } from '@alxwlw/plane-app/http';
import { expect, test } from 'bun:test';

import { CLOSED } from './routes/archive.ts';
import { NO_DESCRIPTION, stripped } from './routes/items.ts';
import {
	ACCESS,
	collectionName,
	DECIDED,
	type Given,
	idOf,
	MISSING,
	type Scenario,
	type ScenarioSet,
	SOURCE,
	type World,
} from './scenario.ts';
import { httpOver, PlaneServer } from './server.ts';
import {
	differences,
	type Exchange,
	playback,
	readTape,
	recording,
	type Tape,
	tapeFile,
} from './tape.ts';

/** How to make the tape a scenario has not: the header of scripts/record.ts says the rest. */
const NOT_RECORDED =
	'not recorded: run `bun packages/plane-fake/scripts/record.ts` with PLANE_FAKE_URL, PLANE_FAKE_WORKSPACE and PLANE_FAKE_API_KEY set, then oxfmt over the tapes';

/**
 * For every scenario two tests: 'over the fake' (assertions, then `differences` is empty) and 'over the recording',
 * which fails when the scenario has no tape.
 */
export function contract<C>(client: (http: PlaneHttp) => C, sets: ScenarioSet<C>[]): void {
	for (const { dir, scenarios } of sets)
		for (const scenario of scenarios) {
			const tape = readTape(tapeFile(dir, scenario.name));
			test(`${scenario.name} over the fake`, () => overFake(client, scenario, tape));
			test(`${scenario.name} over the recording`, () => {
				if (tape === null) throw new Error(NOT_RECORDED);
				return overRecording(client, scenario, tape);
			});
		}
}

/** One run over a fake that holds what the scenario is given: its server afterwards, and what was asked. */
export async function rehearsed<C>(
	client: (http: PlaneHttp) => C,
	scenario: Scenario<C>,
): Promise<{ server: PlaneServer; exchanges: Exchange[] }> {
	const { server, world } = staged(scenario.given);
	const exchanges: Exchange[] = [];
	await scenario.run(client(httpOver(recording(server.fetch, exchanges))), world);
	return { server, exchanges };
}

/** `tape`: null when the scenario is not recorded, and then the answers of the fake are compared with nothing. */
export async function overFake<C>(
	client: (http: PlaneHttp) => C,
	scenario: Scenario<C>,
	tape: Tape | null,
): Promise<void> {
	const { exchanges } = await rehearsed(client, scenario);
	if (tape !== null) expect(differences(scenario.name, exchanges, tape.exchanges)).toEqual([]);
}

export async function overRecording<C>(
	client: (http: PlaneHttp) => C,
	scenario: Scenario<C>,
	tape: Tape,
): Promise<void> {
	const { http, left } = playback(tape);
	await scenario.run(client(http), tape.world);
	expect(left(), 'recorded requests the client did not send').toBe(0);
}

const MAIN = 'p-main';
const OTHER = 'p-other';
const ME = 'u-me';
// The states of a new project: recorded in 'a new project has a state of every group'.
export const NEW_STATES = [
	{ name: 'Backlog', group: 'backlog', sequence: 15_000, default: true },
	{ name: 'Todo', group: 'unstarted', sequence: 25_000 },
	{ name: 'In Progress', group: 'started', sequence: 35_000 },
	{ name: 'Done', group: 'completed', sequence: 45_000 },
	{ name: 'Cancelled', group: 'cancelled', sequence: 55_000 },
] as const;

/** PlaneServer seeded with `given`, and its World. */
export function staged(given: Given | undefined): { server: PlaneServer; world: World } {
	const server = new PlaneServer();
	// The one behind the key had a picture when the scenarios were recorded.
	server.addMember({ id: ME, avatar_url: 'https://example.com/me.png' });
	server.botId = ME;
	const project = { [MAIN]: 'MAIN', [OTHER]: 'OTHER' };
	for (const [id, identifier] of Object.entries(project)) {
		server.addProject({ id, identifier, intake_view: id === MAIN });
		for (const state of NEW_STATES)
			server.addState({ ...state, id: `${id}-${state.group}`, project: id });
	}
	const world: World = {
		main: MAIN,
		other: OTHER,
		me: ME,
		missing: MISSING,
		identifier: project[MAIN],
		id: {},
		key: {},
		state: {
			backlog: `${MAIN}-backlog`,
			unstarted: `${MAIN}-unstarted`,
			started: `${MAIN}-started`,
			completed: `${MAIN}-completed`,
			cancelled: `${MAIN}-cancelled`,
		},
	};
	const name = (ref: string, { id }: { id: string }) => {
		if (world.id[ref] !== undefined) throw new Error(`the scenario is given ${ref} twice`);
		world.id[ref] = id;
	};
	const ids = (refs: string[] = []) => refs.map((ref) => idOf(world, ref));

	for (const label of given?.labels ?? [])
		name(label, server.addLabel({ project: MAIN, name: label }));
	for (const item of given?.items ?? []) {
		const { ref, state = 'backlog' } = item;
		const html = item.description_html ?? NO_DESCRIPTION;
		if (item.archived && !CLOSED.has(item.moved ?? state))
			throw new Error(`Plane archives a closed work item only: ${ref}`);
		if (item.archived && item.deleted)
			throw new Error(`a work item is archived or deleted, not both: ${ref}`);
		const home = item.project === 'other' ? OTHER : MAIN;
		const row = server.addItem({
			project: home,
			name: item.name,
			state: `${home}-${state}`,
			assignees: item.assigned ? [ME] : [],
			labels: ids(item.labels),
			parent: item.parent === undefined ? null : idOf(world, item.parent),
			start_date: item.start_date ?? null,
			description_html: html,
			description_stripped: stripped(html),
			external_id: item.external_id ?? null,
			external_source: item.external_id === undefined ? null : SOURCE,
		});
		if (item.moved !== undefined) server.move(row.id, `${home}-${item.moved}`);
		if (item.archived) server.archive(row.id);
		name(ref, row);
		world.key[ref] = `${project[home]}-${row.sequence_id}`;
	}
	for (const { ref, on, comment_html: html } of given?.comments ?? []) {
		const issue = idOf(world, on);
		const at = server.itemTime();
		name(ref, server.addComment({ issue, actor: ME, comment_html: html, created_at: at }));
		const item = server.items.get(issue);
		if (item !== undefined) item.last_activity_at = at;
	}
	for (const { ref, access } of given?.collections ?? []) {
		const row = { name: collectionName(ref), access: ACCESS[access] };
		name(ref, server.addCollection(row));
	}
	for (const { ref, collection, name: title, archived } of given?.pages ?? []) {
		const row = {
			collection_id: idOf(world, collection),
			name: title,
			archived_at: archived ? server.itemTime() : null,
		};
		name(ref, server.addPage(row));
	}
	for (const { ref, name: title, labels } of given?.requests ?? []) {
		const row = server.addRequest({ project: MAIN, name: title, labels: ids(labels) });
		name(ref, row);
		world.key[ref] = `${project[MAIN]}-${row.sequence_id}`;
	}
	for (const { ref, decided, of } of given?.requests ?? [])
		if (decided !== undefined)
			server.decide(
				idOf(world, ref),
				DECIDED[decided],
				of === undefined ? undefined : idOf(world, of),
			);
	for (const { ref, name: title, status, items } of given?.modules ?? [])
		name(ref, server.addModule({ project: MAIN, name: title, status, items: ids(items) }));
	server.relations = (given?.relations ?? []).map(({ from, to, type }) => ({
		from: idOf(world, from),
		to: idOf(world, to),
		type,
	}));
	for (const { ref, deleted } of given?.items ?? [])
		if (deleted) server.items.delete(idOf(world, ref));
	return { server, world };
}
