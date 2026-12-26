import type { PlaneHttp } from '@alxwlw/plane-app/http';
import { expect, test } from 'bun:test';

import { CLOSED } from './routes/archive.ts';
import { NO_DESCRIPTION, stripped } from './routes/items.ts';
import {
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

/**
 * For every scenario two tests: 'over the fake' (assertions, then `differences` is empty) and 'over the recording'. The
 * second one is a todo as long as no scenario of the set has a tape, and a failure without one after that.
 */
export function contract<C>(client: (http: PlaneHttp) => C, sets: ScenarioSet<C>[]): void {
	for (const { dir, scenarios } of sets) {
		const all = scenarios.map((scenario) => ({
			scenario,
			tape: readTape(tapeFile(dir, scenario.name)),
		}));
		const recorded = all.some(({ tape }) => tape !== null);
		for (const { scenario, tape } of all) {
			test(`${scenario.name} over the fake`, () => overFake(client, scenario, tape));
			const second = `${scenario.name} over the recording`;
			if (tape !== null) test(second, () => overRecording(client, scenario, tape));
			else if (!recorded) test.todo(`${second}: not recorded yet`);
			// As a todo, a scenario added to a recorded set would stay unrecorded unseen.
			else
				test(second, () => {
					throw new Error('not recorded, and other scenarios of its set are');
				});
		}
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

/** `tape`: null while the scenario is not recorded, and then the answers of the fake are compared with nothing. */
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
		server.addProject({ id, identifier });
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
		if (item.archived && !CLOSED.has(state))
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
		if (item.archived) row.archived_at = server.itemTime();
		name(ref, row);
		world.key[ref] = `${project[home]}-${row.sequence_id}`;
	}
	for (const { ref, name: title, items } of given?.modules ?? [])
		name(ref, server.addModule({ project: MAIN, name: title, items: ids(items) }));
	server.relations = (given?.relations ?? []).map(({ from, to, type }) => ({
		from: idOf(world, from),
		to: idOf(world, to),
		type,
	}));
	for (const { ref, deleted } of given?.items ?? [])
		if (deleted) server.items.delete(idOf(world, ref));
	return { server, world };
}
