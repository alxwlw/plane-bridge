import { PlaneApiError } from '@alxwlw/plane-app/http';

export type StateGroup = 'backlog' | 'unstarted' | 'started' | 'completed' | 'cancelled';
/** What Plane holds before the scenario. Two projects, `main` and `other`, with the states of a new project, always exist. */
export type Given = {
	labels?: string[]; // names, in `main`
	/** Made in this order; `parent` is a `ref` above. `external_id` comes with SOURCE. */
	items?: Array<{
		ref: string;
		name: string;
		project?: 'other';
		/** Default: backlog. */
		state?: StateGroup;
		assigned?: true;
		labels?: string[];
		parent?: string;
		start_date?: string;
		description_html?: string;
		external_id?: string;
		/** Plane archives a closed work item only. */
		archived?: true;
		/** Made, and deleted when all that is given is there; `ref` still names its id and its key. Not with `archived`. */
		deleted?: true;
		/** The state is changed after the making, so the history has a record of it. */
		moved?: 'started' | 'completed';
	}>;
	/** Comments on the items (`on`: a `ref` above), made after them. */
	comments?: Array<{ ref: string; on: string; comment_html: string }>;
	/** Wiki collections of the one behind the requests, under the names `collectionName` gives. */
	collections?: Array<{ ref: string; access: 'public' | 'private' }>;
	/** Pages in the collections (`collection`: a `ref` above). */
	pages?: Array<{ ref: string; collection: string; name: string; archived?: true }>;
	/** A module without `status` is as Plane makes it, in the backlog. */
	modules?: Array<{ ref: string; name: string; status?: string; items: string[] }>;
	relations?: Array<{ from: string; to: string; type: 'blocks' | 'relates' }>;
	/**
	 * Requests of Intake in `main`, made after the items; then each is decided. `of`: what a duplicate repeats, one of the
	 * items, for Plane takes no request there.
	 */
	requests?: Array<{
		ref: string;
		name: string;
		labels?: string[];
		decided?: keyof typeof DECIDED;
		of?: string;
	}>;
};
/** The number Plane gives a request for each decision; a snoozed one is still to be decided. */
export const DECIDED = { accepted: 1, declined: -1, snoozed: 0, duplicate: 2 } as const;
/** Ids of what is given, by `ref`, by label name; `me` is the member the items are assigned to. */
export type World = {
	main: string;
	other: string;
	/** Also the user behind the requests. */
	me: string;
	missing: string; // a UUID nothing has
	identifier: string; // of `main`
	id: Record<string, string>;
	key: Record<string, string>;
	state: Record<StateGroup, string>; // of `main`
};
export type Scenario<C> = { name: string; given?: Given; run(client: C, w: World): Promise<void> };
/** Scenarios whose tapes lie in one directory. */
export type ScenarioSet<C> = { dir: string; scenarios: Scenario<C>[] };
/** The external_source of everything a scenario makes. */
export const SOURCE = 'plane-fake';
/** The two projects a run on a live Plane makes. A tape shows them, as it does the keys of their work items. */
export const IDENTIFIER = { main: 'ZZFAKE', other: 'ZZFAKEB' } as const;
/** Every collection of a run begins so: the recorder refuses to start beside one. */
export const COLLECTION_PREFIX = `${IDENTIFIER.main} `;
export const collectionName = (ref: string): string => `${COLLECTION_PREFIX}${ref}`;
/** The `access` of a collection: 0 is public, 1 private (recorded in 'report: a private collection says so'). */
export const ACCESS = { public: 0, private: 1 } as const;
/** The `missing` of every World. */
export const MISSING = 'ffffffff-ffff-4fff-8fff-ffffffffffff';

function named(ids: Record<string, string>, ref: string): string {
	const found = ids[ref];
	if (found === undefined) throw new Error(`the scenario is given no ${ref}`);
	return found;
}

/** The id of what is given as `ref`, or of the label of that name. */
export const idOf = (w: World, ref: string): string => named(w.id, ref);

/** `MAIN-7` of the work item given as `ref`. */
export const keyOf = (w: World, ref: string): string => named(w.key, ref);

/** The 7 of `MAIN-7`. */
export const numberOf = (w: World, ref: string): number => Number(keyOf(w, ref).split('-').at(-1));

/** The status Plane refuses a call with. A call that succeeds, or gets no answer at all, throws. */
export async function refusal(call: Promise<unknown>): Promise<number> {
	const error = await call.then(
		() => new Error('the call was not refused'),
		(e: unknown) => e,
	);
	// Status 0 is no answer of Plane: a request the fake or the tape does not know.
	if (!(error instanceof PlaneApiError) || error.status === 0) throw error;
	return error.status;
}
