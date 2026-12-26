import { type ItemRow, PlaneServer, type ReleaseRow, type Spied, spy } from '@alxwlw/plane-fake';

import { PlaneClient } from '../src/plane.ts';

/** [name, group, sequence]. The default state of a new work item is the one called Backlog. */
export type StateSpec = [string, string, number];

/** The states of a project the delivery sets do not describe. */
const PLAIN_STATES: StateSpec[] = [
	['Backlog', 'backlog', 15000],
	['In Progress', 'started', 35000],
	['Done', 'completed', 45000],
	['Cancelled', 'cancelled', 55000],
];
const PLAIN_IDS = ['st-backlog', 'st-started', 'st-done', 'st-cancelled'];

const MR_STATES: StateSpec[] = [
	['Backlog', 'backlog', 15000],
	['Todo', 'unstarted', 25000],
	['In Progress', 'started', 35000],
	['In Review', 'started', 37000],
	['On staging', 'started', 40000],
	['Done', 'completed', 45000],
	['Cancelled', 'cancelled', 55000],
];
const without = (names: string[]) => MR_STATES.filter(([name]) => !names.includes(name));

/** State sets of the delivery projects, keyed by identifier. */
const DELIVERY_STATES: Record<string, StateSpec[]> = {
	ENG: MR_STATES,
	OPS: without(['In Review', 'On staging']),
	QA: [...MR_STATES, ['Needs info', 'started', 38000], ['Ready for retest', 'started', 41000]],
	INC: MR_STATES,
};

/** The states of a project, in place of the ones it had. */
function setStates(
	server: PlaneServer,
	project: string,
	rows: StateSpec[],
	idOf: (name: string, index: number) => string,
): void {
	for (const state of server.states.values())
		if (state.project === project) server.states.delete(state.id);
	rows.forEach(([name, group, sequence], index) => {
		const id = idOf(name, index);
		server.addState({ id, project, name, group, sequence, default: name === 'Backlog' });
	});
}

/** The app's own client over a Plane in memory. Seed and read `server`; `calls` and `failNext` go by the client's method names. */
export class FakePlane extends PlaneClient {
	readonly server: PlaneServer;
	readonly calls: string[];
	readonly failNext: Spied<PlaneClient>['failNext'];

	/** `projects`: identifier → project id. The ids of the states are `st-done`, after the first project `st-done-inc`. */
	constructor(projects: Record<string, string> = { OPS: 'p-ops' }, server = new PlaneServer()) {
		super(server.http());
		this.server = server;
		Object.entries(projects).forEach(([identifier, id], nth) => {
			server.addProject({ id, identifier });
			const suffix = nth === 0 ? '' : `-${identifier.toLowerCase()}`;
			setStates(server, id, PLAIN_STATES, (_name, i) => `${PLAIN_IDS[i]}${suffix}`);
		});
		const spied = spy<PlaneClient>(this);
		this.calls = spied.calls;
		this.failNext = spied.failNext;
	}

	/**
	 * ENG, OPS, QA and INC with the delivery state sets (ids look like `eng-in-review`). `states` replaces the set
	 * of the projects it names.
	 */
	static delivery(states: Record<string, StateSpec[]> = {}): FakePlane {
		const plane = new FakePlane({ ENG: 'p-eng', OPS: 'p-ops', QA: 'p-qa', INC: 'p-inc' });
		for (const [identifier, rows] of Object.entries({ ...DELIVERY_STATES, ...states }))
			setStates(plane.server, `p-${identifier.toLowerCase()}`, rows, (name) =>
				`${identifier}-${name.replaceAll(' ', '-')}`.toLowerCase(),
			);
		return plane;
	}

	/** A work item by key (`ENG-12`) in the state called `state`; returns its id. */
	readonly addWorkItem = (key: string, state: string): string => {
		const [, identifier, number] = /^([A-Z0-9]+)-(\d+)$/.exec(key) ?? [];
		const project = [...this.server.projects.values()].find((p) => p.identifier === identifier)?.id;
		if (project === undefined) throw new Error(`no project for key ${key}`);
		const found = [...this.server.states.values()].find(
			(s) => s.project === project && s.name === state,
		);
		if (!found) throw new Error(`no state "${state}" in ${identifier}`);
		const sequence_id = Number(number);
		if (itemsOf(this).some((w) => w.project === project && w.sequence_id === sequence_id))
			throw new Error(`${key} exists`);
		return this.server.addItem({ project, state: found.id, sequence_id }).id;
	};
}

/** The work items, oldest first. These are the rows themselves: a change of one is a change in Plane. */
export const itemsOf = ({ server }: FakePlane): ItemRow[] => [...server.items.values()];
export const commentsIn = ({ server }: FakePlane) => [...server.comments.values()];
export const linksIn = ({ server }: FakePlane) => [...server.links.values()];
export const releasesIn = ({ server }: FakePlane): ReleaseRow[] => [...server.releases.values()];
export const labelsOf = ({ server }: FakePlane, project: string) =>
	[...server.labels.values()].filter((label) => label.project === project);
