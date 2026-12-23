// Sync layer: Plane reader -> SQLite store. Reconcile, webhook-driven refreshes, agent mark checks.
import { failure, type Log } from '@alxwlw/plane-kit/log';
import { SerialQueue } from '@alxwlw/plane-kit/queue';

import type { AgentRunIn, CopyData, Edge, ItemRow, LabelRename, MarkKey } from './contract.ts';
import type { PlaneReader } from './plane/client.ts';
import type { PlaneEvent } from './plane/webhook.ts';
import type { Store } from './store.ts';

export interface SyncDeps {
	tenant: string;
	plane: PlaneReader;
	store: Store;
	log: Log;
	now: () => Date;
	/** Asks for an early reconcile (the copy lacks a state or project of a refreshed item). */
	requestReconcile: () => void;
}

/** The next reconcile starts no sooner than this after the previous one finished. */
const MIN_RECONCILE_GAP_MS = 10 * 60_000;
const RECONCILE_HOUR_UTC = 3;

const describeError = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * Reads the whole workspace into memory, then swaps the copy in one `replaceCopy`. Any failure logs
 * `sync.failed` (error) and returns false with the old copy untouched.
 *
 * Callers run it as a job of the tenant's `SerialQueue`, never beside it: `replaceCopy` after a long read
 * would overwrite `refreshItem` writes made meanwhile.
 */
export async function reconcile(d: SyncDeps): Promise<boolean> {
	const started = d.now().getTime();
	try {
		const projects = await d.plane.listProjects();
		const data: CopyData = {
			projects,
			states: [],
			labels: [],
			modules: [],
			items: [],
			edges: [],
		};
		for (const p of projects) {
			data.states.push(...(await d.plane.listStates(p.id)));
			data.labels.push(...(await d.plane.listLabels(p.id)));
			data.modules.push(...(await d.plane.listModules(p.id)));
			data.items.push(...(await d.plane.listWorkItems(p.id)));
		}
		// relations are read per item; both ends report an edge, so keep one of each
		const edges = new Map<string, Edge>();
		for (const item of data.items) {
			for (const e of await d.plane.getRelations(item.projectId, item.id)) {
				edges.set(`${e.type}|${e.from}|${e.to}`, e);
			}
		}
		data.edges = [...edges.values()];
		logRenames(d, d.store.replaceCopy(d.tenant, data, d.now().toISOString()));
		d.log({
			event: 'sync.done',
			tenant: d.tenant,
			projects: data.projects.length,
			items: data.items.length,
			edges: data.edges.length,
			ms: d.now().getTime() - started,
		});
	} catch (err) {
		d.log({ event: 'sync.failed', level: 'error', tenant: d.tenant, error: describeError(err) });
		return false;
	}
	checkMarks(d);
	return true;
}

/** Re-reads one item and its relations; an item Plane no longer returns is deleted from the copy. */
export async function refreshItem(d: SyncDeps, projectId: string, itemId: string): Promise<void> {
	const item = await d.plane.getWorkItem(projectId, itemId);
	if (item === null) {
		d.store.deleteItem(d.tenant, itemId);
		checkMarks(d, [itemId]);
		return;
	}
	const edges = await d.plane.getRelations(projectId, itemId);
	warnIfStale(d, item);
	await healLabels(d, item);
	d.store.putItem(d.tenant, item, edges);
	const neighbours = edges.map((e) => (e.from === itemId ? e.to : e.from));
	checkMarks(d, [itemId, ...neighbours]);
}

/**
 * A label id the copy does not know (the agent just created it): re-read the project's labels, one request,
 * so the item's areas and the agent's label marks resolve before the next reconcile.
 */
async function healLabels(d: SyncDeps, item: ItemRow): Promise<void> {
	if (item.labelIds.length === 0) return;
	const known = new Set(d.store.copy(d.tenant).labels.map((l) => l.id));
	if (item.labelIds.every((id) => known.has(id))) return;
	const labels = await d.plane.listLabels(item.projectId);
	logRenames(d, d.store.replaceProjectLabels(d.tenant, item.projectId, labels));
}

/** One line per renamed label; label names stay out of the log. */
function logRenames(d: SyncDeps, renames: readonly LabelRename[]): void {
	for (const r of renames) {
		d.log({
			event: 'label.renamed',
			tenant: d.tenant,
			projectId: r.projectId,
			labelId: r.labelId,
			marks: r.marks,
		});
	}
}

/** An item whose state or project the copy does not know is kept, but the copy is stale: ask for a reconcile. */
function warnIfStale(d: SyncDeps, item: ItemRow): void {
	const copy = d.store.copy(d.tenant);
	const knownState = copy.states.some((s) => s.id === item.stateId);
	const knownProject = copy.projects.some((p) => p.id === item.projectId);
	if (knownState && knownProject) return;
	d.log({
		event: 'sync.stale_copy',
		level: 'warn',
		tenant: d.tenant,
		workItemId: item.id,
		projectId: item.projectId,
		stateId: item.stateId,
	});
	d.requestReconcile();
}

/**
 * Compares the agent's marks with the copy. Seen -> `confirmedAt` (first time only); gone after it was
 * seen -> `rejectedAt` and a log line; never seen -> nothing (the agent may be ahead of Plane).
 */
export function checkMarks(d: SyncDeps, itemIds?: readonly string[]): void {
	const marks = d.store.marks(d.tenant, itemIds);
	if (marks.length === 0) return;
	const copy = d.store.copy(d.tenant);
	const blocks = new Set(
		copy.edges.filter((e) => e.type === 'blocks').map((e) => `${e.from}|${e.to}`),
	);
	const labelName = new Map(copy.labels.map((l) => [l.id, l.name]));
	const labelsOf = new Map(
		copy.items.map((i) => [i.id, new Set(i.labelIds.map((id) => labelName.get(id)))]),
	);
	const present = (key: MarkKey): boolean =>
		key.kind === 'relation'
			? blocks.has(`${key.fromId}|${key.toId}`)
			: (labelsOf.get(key.itemId)?.has(key.label) ?? false);
	const nowIso = d.now().toISOString();
	for (const m of marks) {
		if (present(m)) {
			if (m.confirmedAt === null) d.store.setMark(d.tenant, m, { confirmedAt: nowIso });
		} else if (m.confirmedAt !== null && m.rejectedAt === null) {
			d.store.setMark(d.tenant, m, { rejectedAt: nowIso });
			d.log({
				event: 'mark.rejected',
				tenant: d.tenant,
				kind: m.kind,
				runId: m.runId,
				...(m.kind === 'relation' ? { fromId: m.fromId, toId: m.toId } : { itemId: m.itemId }),
			});
		}
	}
}

/**
 * Stores an agent run. A new run asks `refresh` (the function `createRefresher` returns) to re-read every task
 * it touched, so the marks get confirmed without waiting for a webhook. A repeated runId changes nothing.
 */
export function acceptRun(
	d: SyncDeps,
	run: AgentRunIn,
	refresh: (ev: PlaneEvent) => void,
): Promise<boolean> {
	// a throw (store failure) becomes a rejection, like in an async function
	return new Promise((resolve) => resolve(acceptRunNow(d, run, refresh)));
}

function acceptRunNow(d: SyncDeps, run: AgentRunIn, refresh: (ev: PlaneEvent) => void): boolean {
	if (!d.store.putRun(d.tenant, run, d.now().toISOString())) return false;
	const ids = new Set<string>();
	for (const r of run.relationsAdded) {
		ids.add(r.fromId);
		ids.add(r.toId);
	}
	for (const l of run.labelsAdded) ids.add(l.itemId);
	if (ids.size > 0) {
		refresh({
			kind: 'item.touched',
			tenant: d.tenant,
			eventKey: `agent-run:${run.runId}`,
			projectId: null,
			workItemIds: [...ids],
		});
	}
	return true;
}

/**
 * The `accept` of `planeWebhook`: turns Plane events into jobs of the tenant's queue. It never throws, the
 * delivery key is already claimed when it is called.
 */
export function createRefresher(d: SyncDeps, queue: SerialQueue): (ev: PlaneEvent) => void {
	// id -> project named by the events folded into the waiting job (null: none named it yet)
	const pending = new Map<string, string | null>();

	const refreshJob = (id: string) => {
		let named: string | null | undefined;
		return async () => {
			// Yield before leaving `pending`: events that arrive in this tick still fold into this read, later
			// ones (the read has started) schedule another. A retry keeps the project read the first time.
			await Promise.resolve();
			if (named === undefined) {
				named = pending.get(id) ?? null;
				pending.delete(id);
			}
			const projectId =
				named ?? d.store.copy(d.tenant).items.find((i) => i.id === id)?.projectId ?? null;
			if (projectId === null) {
				d.log({ event: 'plane.unknown_item', tenant: d.tenant, workItemId: id });
				return;
			}
			await refreshItem(d, projectId, id);
		};
	};

	const logEnqueueFailure = (err: unknown) =>
		d.log({
			event: 'sync.enqueue_failed',
			level: 'error',
			tenant: d.tenant,
			error: describeError(err),
		});

	return (ev) => {
		try {
			if (ev.kind === 'item.deleted') {
				queue.push(`delete:${ev.workItemId}`, () => {
					d.store.deleteItem(d.tenant, ev.workItemId);
					checkMarks(d, [ev.workItemId]);
					return Promise.resolve();
				});
				return;
			}
			for (const id of new Set(ev.workItemIds)) {
				if (pending.has(id)) {
					// the latest event names the project: an earlier one may be stale (the item moved)
					if (ev.projectId !== null) pending.set(id, ev.projectId);
					continue;
				}
				pending.set(id, ev.projectId);
				try {
					queue.push(`refresh:${id}`, refreshJob(id));
				} catch (err) {
					// nothing waits for this id: let the next event schedule it again, and go on with the others
					pending.delete(id);
					logEnqueueFailure(err);
				}
			}
		} catch (err) {
			logEnqueueFailure(err);
		}
	};
}

/** `now` is the end of the last reconcile; the mark is the gap after it. ok -> the first 03:00 UTC not before the mark, else the mark. */
function nextReconcileAt(now: Date, lastOk: boolean): Date {
	const mark = new Date(now.getTime() + MIN_RECONCILE_GAP_MS);
	if (!lastOk) return mark;
	const next = new Date(mark);
	next.setUTCHours(RECONCILE_HOUR_UTC, 0, 0, 0);
	if (next.getTime() < mark.getTime()) next.setUTCDate(next.getUTCDate() + 1);
	return next;
}

/** Runs `fire` once after `ms`; returns the canceller. */
export type After = (fire: () => void, ms: number) => () => void;

function timeoutAfter(fire: () => void, ms: number): () => void {
	const timer = setTimeout(fire, ms);
	return () => clearTimeout(timer);
}

/** The copy of one tenant kept in step with Plane. A `Source` of the shell. */
export type TenantSync = {
	/** The first reconcile; from then on the module schedules the next one itself. */
	start: () => void;
	/** No reconcile starts from here on; one that is running goes on. */
	stop: () => void;
	/** The `accept` of `planeWebhook`: never throws. */
	accept: (event: PlaneEvent) => void;
	/** true: a new run; false: a runId seen before. */
	acceptRun: (run: AgentRunIn) => Promise<boolean>;
	/** Resolves when the queue of the tenant is empty. */
	idle: () => Promise<void>;
};

/**
 * One queue per tenant: a reconcile is always a job of it, never beside an item refresh, because
 * `replaceCopy` after a long read would overwrite the writes made meanwhile. The next reconcile starts no
 * sooner than 10 minutes after the previous one finished: after a failure at that mark, after a success at
 * the first 03:00 UTC not before it, and earlier only on the request of a refresh that found the copy stale.
 */
export function createTenantSync(o: {
	tenant: string;
	plane: PlaneReader;
	store: Store;
	log: Log;
	now: () => number;
	/** Every wait of the module goes through it; default: `setTimeout`. */
	after?: After;
}): TenantSync {
	const { tenant, store, log, now } = o;
	const after = o.after ?? timeoutAfter;
	const queue = new SerialQueue({
		log: ({ event, ...rest }) =>
			log({ event, level: event === 'job.dropped' ? 'error' : 'warn', tenant, ...rest }),
		sleep: (ms) => new Promise((resolve) => after(resolve, ms)),
	});
	const deps: SyncDeps = {
		tenant,
		plane: o.plane,
		store,
		log,
		now: () => new Date(now()),
		requestReconcile,
	};
	const accept = createRefresher(deps, queue);

	let lastFinish = Number.NEGATIVE_INFINITY;
	// the armed timer and its moment
	let cancel: (() => void) | null = null;
	let nextAt = Number.POSITIVE_INFINITY;
	// a reconcile is queued or running
	let busy = false;
	let stopped = false;

	function arm(at: number): void {
		cancel?.();
		nextAt = at;
		cancel = after(queueReconcile, Math.max(0, at - now()));
	}

	function queueReconcile(): void {
		if (busy) return;
		busy = true;
		queue.push(`reconcile:${tenant}`, async () => {
			// stopped while it waited for its turn
			if (stopped) return;
			let ok = false;
			try {
				ok = await reconcile(deps);
			} catch (error) {
				log({ event: 'reconcile.failed', level: 'error', tenant, ...failure(error) });
			} finally {
				// Every exit re-arms: a throw must not leave the tenant without a next reconcile.
				finished(ok);
			}
		});
	}

	function finished(ok: boolean): void {
		busy = false;
		lastFinish = now();
		// `stop` may have come during the reconcile
		if (!stopped) arm(nextReconcileAt(new Date(lastFinish), ok).getTime());
	}

	/** Pulls the next reconcile forward to the 10-minute mark, or to now when the mark has passed. */
	function requestReconcile(): void {
		if (busy || stopped) return;
		const at = lastFinish + MIN_RECONCILE_GAP_MS;
		if (at < nextAt) arm(at);
	}

	return {
		start: queueReconcile,
		stop: () => {
			stopped = true;
			cancel?.();
		},
		accept,
		acceptRun: (run) => acceptRun(deps, run, accept),
		idle: () => queue.idle(),
	};
}
