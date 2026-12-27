// What was done in a week and by whom, from the history of the work items. No network and no clock.
import type {
	By,
	HistoryRecord,
	ItemComment,
	ReportItem,
	ReportMember,
	ReportProject,
	ReportState,
} from './client.ts';
import type { Week } from './week.ts';

export type WeekData = {
	projects: readonly ReportProject[];
	/** Of every project, by id. */
	states: ReadonlyMap<string, ReportState>;
	members: ReadonlyMap<string, ReportMember>;
	items: readonly ReportItem[];
	/** Of every item `needsRecords` names: digestOf throws when one is missing. */
	records: ReadonlyMap<
		string,
		{ history: readonly HistoryRecord[]; comments: readonly ItemComment[] }
	>;
	/** Our own bot: its unmarked act shows a Plane that did not mark tokens yet. */
	botId: string;
};

export type ItemRef = { key: string; name: string };
export type Doer =
	| { kind: 'person'; name: string; token: boolean }
	| { kind: 'service'; name: string };
/** Acts, not items: two comments on one item are two. */
export type Counts = {
	closed: number;
	cancelled: number;
	moved: number;
	commented: number;
	created: number;
};
export type ProjectDigest = {
	identifier: string;
	name: string;
	closed: Array<ItemRef & { by: Doer }>;
	cancelled: number;
	created: number;
	started: Array<ItemRef & { staleDays: number | null }>;
};
export type PersonDigest = {
	name: string;
	counts: Counts;
	token: Counts;
	closed: ItemRef[];
	cancelled: ItemRef[];
	moved: Array<ItemRef & { from: string; to: string }>;
	commented: ItemRef[];
	created: ItemRef[];
	stale: Array<ItemRef & { staleDays: number }>;
};
export type Digest = {
	week: Week;
	projects: ProjectDigest[];
	people: PersonDigest[];
	services: Array<{ name: string; counts: Counts }>;
	/** false: Plane did not mark tokens that week, and `token` of everyone is zero. */
	marked: boolean;
};

const DAY = 86_400_000;
/** Whole days without movement from which an item is told as stale. */
const STALE_DAYS = 14;

export function needsRecords(item: ReportItem, week: Week, states: WeekData['states']): boolean {
	// Unknown activity is read, not taken for none.
	if (item.lastActivityAt === null || Date.parse(item.lastActivityAt) >= week.start) return true;
	const group = states.get(item.stateId)?.group;
	return group === 'started' || (group === 'unstarted' && item.assignees.length > 0);
}

/** Who stands behind an act: a person, by id, or a service. */
type Who =
	| { kind: 'person'; id: string; name: string; token: boolean }
	| { kind: 'service'; name: string };

/**
 * What Plane did by itself, as the auto-close of a project does: its record has no old state and names the creator of the
 * project, who did nothing. Told apart by identity.
 */
const AUTOMATION: By = { actor: null, via: null };
/** A person Plane names nobody for: all of them are this one. */
const UNKNOWN = '?';

const asPlaneDid = (record: HistoryRecord): HistoryRecord =>
	record.state?.from === null ? { ...record, by: AUTOMATION } : record;

function whoIs(by: By, members: WeekData['members']): Who {
	if (by === AUTOMATION) return { kind: 'service', name: 'Plane' };
	const actor = by.actor ?? UNKNOWN;
	const member = members.get(actor);
	if (member?.bot) return { kind: 'service', name: member.name };
	if (!member && by.via?.kind === 'oauth_app') {
		return { kind: 'service', name: by.via.name ?? actor };
	}
	return { kind: 'person', id: actor, name: member?.name ?? actor, token: by.via !== null };
}

/** One act of the week, as Plane tells it. */
type Act = { by: By } & (
	| { kind: 'closed' | 'cancelled' | 'commented' | 'created' }
	| { kind: 'moved'; from: string; to: string }
);

type ItemWeek = {
	ref: ItemRef;
	assignees: readonly string[];
	acts: Act[];
	/** Group of the state at the end of the week; undefined: a state that is not known. */
	group: string | undefined;
	staleDays: number | null;
};

type Change = HistoryRecord & { state: NonNullable<HistoryRecord['state']> };

const byTime = (a: { at: string }, b: { at: string }) => Date.parse(a.at) - Date.parse(b.at);

/** An item that exists at the end of the week. */
function itemWeek(item: ReportItem, data: WeekData, week: Week): ItemWeek {
	const { history = [], comments = [] } = data.records.get(item.id) ?? {};
	const inWeek = (at: string) => Date.parse(at) >= week.start && Date.parse(at) < week.end;
	const stateOf = (id: string | null) => (id === null ? undefined : data.states.get(id));
	const stateName = (id: string | null) => stateOf(id)?.name ?? '?';

	const records = history.map(asPlaneDid);
	const changes = records.filter((r): r is Change => r.state !== null).toSorted(byTime);
	const before = changes.filter((c) => Date.parse(c.at) < week.end);
	// An unknown state stays unknown: the current one is taken only for an item with no change at all.
	const createdIn = changes[0] ? changes[0].state.from : item.stateId;
	// The last change before the end; else where the first later one started; else where it is now.
	const lastChange = before.at(-1);
	const endState = lastChange ? lastChange.state.to : createdIn;
	const group = stateOf(endState)?.group;
	const closing: 'closed' | 'cancelled' | null =
		group === 'completed' ? 'closed' : group === 'cancelled' ? 'cancelled' : null;
	const changed = before.filter((c) => inWeek(c.at));
	// The closing and the last move into its group within the week, if there was one.
	const entry =
		closing === null
			? undefined
			: {
					kind: closing,
					change: changed.findLast(
						(c) => stateOf(c.state.to)?.group === group && stateOf(c.state.from)?.group !== group,
					),
				};

	const acts: Act[] = changed.map((c) =>
		entry?.change === c
			? { kind: entry.kind, by: c.by }
			: { kind: 'moved', by: c.by, from: stateName(c.state.from), to: stateName(c.state.to) },
	);
	if (inWeek(item.createdAt)) {
		acts.push({ kind: 'created', by: item.created });
		if (entry && !entry.change && stateOf(createdIn)?.group === group) {
			acts.push({ kind: entry.kind, by: item.created });
		}
	}
	for (const c of comments) if (inWeek(c.at)) acts.push({ kind: 'commented', by: c.by });

	// Movement is what persons did, by hand or through a token; the creation counts whoever made it.
	const moved = [...records, ...comments]
		.filter((r) => whoIs(r.by, data.members).kind === 'person')
		.map((r) => Date.parse(r.at))
		.filter((at) => at < week.end);
	const last = moved.reduce((a, b) => Math.max(a, b), Date.parse(item.createdAt));
	const days = Math.floor((week.end - last) / DAY);

	return {
		ref: { key: item.key, name: item.name },
		assignees: item.assignees,
		acts,
		group,
		staleDays: days >= STALE_DAYS ? days : null,
	};
}

/** Whether Plane marked the tokens in the acts of the week. */
function isMarked(acts: readonly Act[], data: WeekData): boolean {
	if (acts.some((a) => a.by.actor === data.botId && a.by.via === null)) return false;
	const persons = acts.some((a) => whoIs(a.by, data.members).kind === 'person');
	return !persons || acts.some((a) => a.by.via !== null);
}

const zero = (): Counts => ({ closed: 0, cancelled: 0, moved: 0, commented: 0, created: 0 });
const personOf = (name: string): PersonDigest => ({
	name,
	counts: zero(),
	token: zero(),
	closed: [],
	cancelled: [],
	moved: [],
	commented: [],
	created: [],
	stale: [],
});

function got<V>(map: Map<string, V>, key: string, make: () => V): V {
	const value = map.get(key) ?? make();
	map.set(key, value);
	return value;
}

export const names = new Intl.Collator('en');
/** The number in the key: APP-12 → 12. */
export const keyNumber = (item: { key: string }) =>
	Number(item.key.slice(item.key.lastIndexOf('-') + 1));

/** A history that was not read must not be guessed from the current state. */
function requireRecords(data: WeekData, week: Week): void {
	const missing = data.items.find(
		(i) => needsRecords(i, week, data.states) && !data.records.has(i.id),
	);
	if (missing) throw new Error(`No records of ${missing.key}`);
}

export function digestOf(data: WeekData, week: Week): Digest {
	requireRecords(data, week);
	// Items of a project outside the list are left out of every number.
	const projects = data.projects
		.toSorted((a, b) => names.compare(a.identifier, b.identifier))
		.map((project) => ({
			project,
			items: data.items
				.filter((i) => i.projectId === project.id && Date.parse(i.createdAt) < week.end)
				.toSorted((a, b) => keyNumber(a) - keyNumber(b))
				.map((i) => itemWeek(i, data, week)),
		}));
	const marked = isMarked(
		projects.flatMap((p) => p.items.flatMap((i) => i.acts)),
		data,
	);

	const people = new Map<string, PersonDigest>();
	const services = new Map<string, Counts>();
	const result: ProjectDigest[] = [];
	for (const { project, items } of projects) {
		const digest: ProjectDigest = {
			identifier: project.identifier,
			name: project.name,
			closed: [],
			cancelled: 0,
			created: 0,
			started: [],
		};
		for (const { ref, assignees, acts, group, staleDays } of items) {
			if (group === 'started') digest.started.push({ ...ref, staleDays });
			if ((group === 'started' || group === 'unstarted') && staleDays !== null) {
				for (const id of assignees) {
					const member = data.members.get(id);
					if (member?.bot) continue;
					got(people, id, () => personOf(member?.name ?? id)).stale.push({ ...ref, staleDays });
				}
			}
			for (const act of acts) {
				const who = whoIs(act.by, data.members);
				const token = who.kind === 'person' && marked && who.token;
				if (act.kind === 'closed') {
					const by: Doer = who.kind === 'service' ? who : { kind: 'person', name: who.name, token };
					digest.closed.push({ ...ref, by });
				}
				if (act.kind === 'cancelled') digest.cancelled++;
				if (act.kind === 'created') digest.created++;

				if (who.kind === 'service') {
					got(services, who.name, zero)[act.kind]++;
					continue;
				}
				const person = got(people, who.id, () => personOf(who.name));
				if (token) {
					person.token[act.kind]++;
					continue;
				}
				person.counts[act.kind]++;
				if (act.kind === 'moved') person.moved.push({ ...ref, from: act.from, to: act.to });
				// One line for an item, however many comments: the acts of an item come together.
				else if (person[act.kind].at(-1)?.key !== ref.key) {
					person[act.kind].push(ref);
				}
			}
		}
		if (digest.started.length > 0 || items.some((i) => i.acts.length > 0)) result.push(digest);
	}

	return {
		week,
		projects: result,
		people: [...people]
			.toSorted(([a, one], [b, two]) => names.compare(one.name, two.name) || names.compare(a, b))
			.map(([, person]) => person),
		services: [...services]
			.toSorted(([a], [b]) => names.compare(a, b))
			.map(([name, counts]) => ({ name, counts })),
		marked,
	};
}
