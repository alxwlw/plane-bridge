import { PlaneApiError } from '@alxwlw/plane-app/http';
import { describeError, type Log } from '@alxwlw/plane-kit/log';
import { ttl } from '@alxwlw/plane-kit/ttl';

import { type PlaneApi, type Priority, type WorkItemRef } from './plane.ts';

export type Source = 'grafana' | 'vercel' | 'github' | 'dokploy';
export type IncidentLabel = 'alert' | 'deploy-failed';

/**
 * One event about one incident, whatever its origin. `key` names the incident
 * and becomes the work item's external_id; `occurrence` names one firing of it.
 */
export type IncidentSignal =
	| {
			status: 'firing';
			source: Source;
			key: string;
			occurrence: string;
			at: string;
			title: string;
			bodyHtml: string;
			/** Text of the firing marker comment. */
			noteHtml: string;
			priority: Extract<Priority, 'urgent' | 'high' | 'medium'>;
			label: IncidentLabel;
			/** Environment of an alert, for the Grafana annotation. */
			env?: string;
	  }
	| {
			status: 'resolved';
			source: Source;
			key: string;
			/** Absent for Vercel: derived from the work item's marker comments. */
			occurrence?: string;
			at: string;
			noteHtml: string;
			/** Same title as the firing work item: the annotation text of the resolution. */
			title?: string;
			env?: string;
	  };

/** One incident signal and the event name of its log line. */
export type IncidentReport = { event: string; signal: IncidentSignal };

/** The fields the Grafana annotation layers query. */
export type LineMark = {
	annotation: 'incident';
	title: string;
	env?: string;
};

export type IncidentAction = 'created' | 'commented' | 'reopened' | 'noop';
export type IncidentResult = { action: IncidentAction; workItemId: string | null };

export interface IncidentReporter {
	report(signal: IncidentSignal): Promise<IncidentResult>;
}

const CLOSED_GROUPS = new Set(['completed', 'cancelled']);
const META_TTL_MS = 10 * 60_000;
const FIRING = ':firing';
const RESOLVED = ':resolved';

/**
 * One Plane work item per incident key plus marker comments per occurrence
 * Every write carries an external_id, so a repeated
 * delivery is a no-op. For firing: work item creation is first, unarchive of an
 * archived item and the reopen check are next, marker is last (commit point).
 * Resolved never unarchives: an archived item takes the marker as it is.
 * Signals with the same key run strictly one after another: Plane's duplicate
 * check is read-then-insert, and two concurrent creates could both pass it.
 * Never closes or archives a work item.
 */
export function createIncidentReporter(deps: {
	plane: PlaneApi;
	projectId: string;
	/** The tenant's labels of a new work item, after the label of the signal. */
	labels?: readonly string[];
}): IncidentReporter {
	const { plane, projectId, labels = [] } = deps;
	const states = ttl(() => plane.listStates(projectId), META_TTL_MS);
	// One cache per name: a tenant label that is also a signal label shares its lookup.
	const labelIds = new Map<string, () => Promise<string>>();
	const queues = new Map<string, Promise<unknown>>();

	function labelId(name: string): Promise<string> {
		let load = labelIds.get(name);
		if (load === undefined) {
			load = ttl(() => ensureLabel(name), META_TTL_MS);
			labelIds.set(name, load);
		}
		return load();
	}

	async function ensureLabel(name: string): Promise<string> {
		const existing = (await plane.listLabels(projectId)).find((label) => label.name === name);
		return existing ? existing.id : (await plane.createLabel(projectId, name)).id;
	}

	function serialized<T>(key: string, run: () => Promise<T>): Promise<T> {
		const previous = queues.get(key) ?? Promise.resolve();
		const result = previous.then(run);
		const tail = result.catch(() => undefined);
		queues.set(key, tail);
		void tail.then(() => {
			if (queues.get(key) === tail) queues.delete(key);
		});
		return result;
	}

	async function firing(
		signal: Extract<IncidentSignal, { status: 'firing' }>,
	): Promise<IncidentResult> {
		const item = await plane.createWorkItem(projectId, {
			name: signal.title,
			description_html: signal.bodyHtml,
			priority: signal.priority,
			// A label that cannot be read or created fails the signal: no work item goes in without it.
			labels: await Promise.all([...new Set([signal.label, ...labels])].map(labelId)),
			external_id: signal.key,
			external_source: signal.source,
		});
		const marker = {
			comment_html: signal.noteHtml,
			external_id: `${signal.key}:${signal.occurrence}${FIRING}`,
			external_source: signal.source,
		};
		if (item.created) {
			await plane.createComment(projectId, item.id, marker);
			return { action: 'created', workItemId: item.id };
		}
		// An archived item is hidden from the detail read, so it is brought back before the reopen check.
		// A lost unarchive response is harmless: the next delivery sees the item no longer archived.
		if (await plane.isWorkItemArchived(projectId, item.id)) {
			await plane.unarchiveWorkItem(projectId, item.id);
		}
		// The marker is the commit point and goes last: a delivery that failed before it redoes the
		// reopen check, one that failed after it (lost response) finds the marker and is a replay.
		const comments = await plane.listComments(projectId, item.id);
		if (comments.some((comment) => comment.external_id === marker.external_id)) {
			return { action: 'noop', workItemId: item.id };
		}
		const reopened = await reopenIfClosed(item.id);
		await plane.createComment(projectId, item.id, marker);
		return { action: reopened ? 'reopened' : 'commented', workItemId: item.id };
	}

	/** Moves a completed/cancelled work item back to the project's default state. */
	async function reopenIfClosed(workItemId: string): Promise<boolean> {
		let current: WorkItemRef;
		try {
			current = await plane.getWorkItem(projectId, workItemId);
		} catch (err) {
			// Safety net: firing unarchives first, but an item archived (or hidden) between that check and this
			// read answers 404 here — the marker is still written, the item is left as it is.
			if (err instanceof PlaneApiError && err.status === 404) return false;
			throw err;
		}
		const all = await states();
		// A state created after the cache was filled has no known group: treat it as open.
		const group = all.find((state) => state.id === current.state)?.group;
		if (group === undefined || !CLOSED_GROUPS.has(group)) return false;
		const initial = all.find((state) => state.default);
		if (!initial) throw new Error(`Plane project ${projectId} has no default state`);
		await plane.setWorkItemState(projectId, workItemId, initial.id);
		return true;
	}

	async function resolved(
		signal: Extract<IncidentSignal, { status: 'resolved' }>,
	): Promise<IncidentResult> {
		const item = await plane.findWorkItemByExternalId(projectId, signal.source, signal.key);
		if (item === null) return { action: 'noop', workItemId: null };
		const occurrence = signal.occurrence ?? (await openOccurrence(item.id, signal.key));
		if (occurrence === null) return { action: 'noop', workItemId: item.id };
		const marker = await plane.createComment(projectId, item.id, {
			comment_html: signal.noteHtml,
			external_id: `${signal.key}:${occurrence}${RESOLVED}`,
			external_source: signal.source,
		});
		return { action: marker.created ? 'commented' : 'noop', workItemId: item.id };
	}

	/** The latest (by created_at) firing occurrence of `key` with no resolved marker yet; null if none. */
	async function openOccurrence(workItemId: string, key: string): Promise<string | null> {
		const prefix = `${key}:`;
		const markers = (await plane.listComments(projectId, workItemId)).flatMap((comment) =>
			comment.external_id?.startsWith(prefix)
				? [{ externalId: comment.external_id, at: Date.parse(comment.created_at) }]
				: [],
		);
		const latestFiring = markers
			.filter((marker) => marker.externalId.endsWith(FIRING))
			.sort((a, b) => a.at - b.at)
			.at(-1);
		if (!latestFiring) return null;
		const occurrence = latestFiring.externalId.slice(prefix.length, -FIRING.length);
		return markers.some((marker) => marker.externalId === `${prefix}${occurrence}${RESOLVED}`)
			? null
			: occurrence;
	}

	return {
		report(signal) {
			return serialized(`${signal.source}\u0000${signal.key}`, () =>
				signal.status === 'firing' ? firing(signal) : resolved(signal),
			);
		},
	};
}

/** The tenant's incident project is not in its workspace: a config error that no retry clears. */
export class IncidentProjectMissing extends Error {
	constructor(readonly identifier: string) {
		super(`incident project ${identifier} not found`);
	}
}

/** Plane project id of an incident project identifier; a missing project throws IncidentProjectMissing. */
export async function resolveIncidentProject(plane: PlaneApi, identifier: string): Promise<string> {
	const project = (await plane.listProjects()).find((item) => item.identifier === identifier);
	if (!project) throw new IncidentProjectMissing(identifier);
	return project.id;
}

/**
 * Reports one incident signal and writes its line; a written report also gets the mark `annotate` gives for it.
 * A failure is returned, not thrown: the HTTP path answers 502, a job rethrows it for the queue.
 */
export async function reportLogged(
	ctx: { tenant: string; incidents: IncidentReporter; log: Log },
	report: IncidentReport,
	options: {
		/** The mark of a written report, by its action; a failed one has none. */
		annotate?: (action: string) => LineMark | undefined;
		/** True — the caller writes its own line for this error. */
		quiet?: (error: unknown) => boolean;
	} = {},
): Promise<{ ok: true } | { ok: false; error: unknown }> {
	const { event, signal } = report;
	const started = performance.now();
	const line = { event, tenant: ctx.tenant, source: signal.source, key: signal.key };
	try {
		const result = await ctx.incidents.report(signal);
		ctx.log({
			...line,
			action: result.action,
			workItemId: result.workItemId,
			ms: since(started),
			...options.annotate?.(result.action),
		});
		return { ok: true };
	} catch (error) {
		if (options.quiet?.(error) !== true) {
			ctx.log({
				...line,
				level: 'error',
				action: 'error',
				workItemId: null,
				ms: since(started),
				error: describeError(error),
			});
		}
		return { ok: false, error };
	}
}

function since(started: number): number {
	return Math.round(performance.now() - started);
}
