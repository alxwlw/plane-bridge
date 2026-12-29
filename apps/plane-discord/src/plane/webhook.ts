import { createHash } from 'node:crypto';

import { BadDelivery, obj, type PlaneDelivery, str } from '@alxwlw/plane-app/webhook';
import { isRecord } from '@alxwlw/plane-kit/record';

export type WorkItemSnapshot = {
	id: string;
	projectId: string;
	sequenceId: number;
	name: string;
	stateId: string;
	assignees: string[];
	descriptionHtml: string | null;
};
export type PlaneEvent =
	| {
			kind: 'workitem.created';
			tenant: string;
			eventKey: string;
			actorId: string;
			item: WorkItemSnapshot;
	  }
	| {
			kind: 'workitem.updated';
			tenant: string;
			eventKey: string;
			actorId: string;
			item: WorkItemSnapshot;
			previous: { stateId?: string; assignees?: string[]; descriptionHtml?: string | null };
	  }
	| {
			kind: 'comment.created';
			tenant: string;
			eventKey: string;
			actorId: string;
			projectId: string;
			workItemId: string;
			commentId: string;
			commentHtml: string | null;
	  }
	| {
			/** The work item moved to another project; its id stays. */
			kind: 'workitem.transferred';
			tenant: string;
			eventKey: string;
			workItemId: string;
			projectId: string;
	  }
	| {
			kind: 'agent.mention';
			tenant: string;
			eventKey: string;
			projectId: string;
			workItemId: string;
			commentId: string | null;
			runId: string;
	  };

type Obj = Record<string, unknown>;

function htmlOrNull(v: unknown, where: string): string | null {
	if (v === null || v === undefined) return null;
	if (typeof v !== 'string') throw new BadDelivery(`${where} is not a string`);
	return v;
}

/** A tracker's old_identifier / new_identifier: a uuid string, or null when there was none. */
function identifier(v: unknown, where: string): string | null {
	if (v === null || v === undefined || v === '') return null;
	if (typeof v !== 'string') throw new BadDelivery(`${where} is not a string`);
	return v;
}

function ids(v: unknown, where: string, objects: boolean): string[] {
	if (!Array.isArray(v)) throw new BadDelivery(`${where} is not an array`);
	return (v as unknown[]).map((entry) => {
		const id = objects ? (isRecord(entry) ? entry.id : undefined) : entry;
		if (typeof id !== 'string' || id === '') throw new BadDelivery(`${where} has a bad entry`);
		return id;
	});
}

function snapshot(data: Obj): WorkItemSnapshot {
	const sequenceId = data.sequence_id;
	if (typeof sequenceId !== 'number' || !Number.isSafeInteger(sequenceId) || sequenceId < 0)
		throw new BadDelivery('data.sequence_id is not an integer');
	return {
		id: str(data, 'id', 'data'),
		projectId: str(data, 'project', 'data'),
		sequenceId,
		name: str(data, 'name', 'data'),
		stateId: str(obj(data, 'state', 'data'), 'id', 'data.state'),
		assignees: ids(data.assignees, 'data.assignees', true),
		descriptionHtml: htmlOrNull(data.description_html, 'data.description_html'),
	};
}

/**
 * Only the item and its new project: nothing else of the body is relied on. The key holds the delivery id (see
 * `parsePlaneDelivery`).
 */
function transferred({ tenant, body, id }: PlaneDelivery): PlaneEvent {
	const data = obj(body, 'data', 'body');
	const workItemId = str(data, 'id', 'data');
	return {
		kind: 'workitem.transferred',
		tenant,
		eventKey: `issue.transferred:${workItemId}:${id}`,
		workItemId,
		projectId: str(data, 'project', 'data'),
	};
}

/**
 * A verified delivery → event; null for what the service ignores (other entities, delete, archive).
 * The signed body is authoritative: the unsigned x-plane-event header is not consulted.
 * The event key comes from the content, not from x-plane-delivery or a body hash: Plane sends many
 * changes as two deliveries with different ids and bodies (design §10). The exception is a transfer, keyed on
 * the delivery id (x-plane-delivery, or a digest of the body without that header): the body carries nothing
 * known that tells a second transfer to the same project (A → B → A → B) from a repeat, and two deliveries
 * of one transfer only give two harmless events.
 */
export function parsePlaneDelivery(delivery: PlaneDelivery): PlaneEvent | null {
	const { tenant, event, action, body } = delivery;
	// Everything the service ignores is decided before the shape of data is demanded.
	if (event === 'agent_run_create') {
		if (action !== 'created') return null;
		const data = obj(body, 'data', 'body');
		const runId = str(obj(data, 'agent_run', 'data'), 'id', 'data.agent_run');
		const comment = data.comment_id;
		if (comment !== null && comment !== undefined && typeof comment !== 'string')
			throw new BadDelivery('data.comment_id is not a string');
		return {
			kind: 'agent.mention',
			tenant,
			eventKey: `agent_run:${runId}`,
			projectId: str(data, 'project_id', 'data'),
			workItemId: str(data, 'issue_id', 'data'),
			commentId: typeof comment === 'string' && comment !== '' ? comment : null,
			runId,
		};
	}
	if (event !== 'issue' && event !== 'issue_comment') return null;
	// The sign of a transfer (here and the `updated` form below) is inferred. A transfer is recognised on a live v4.2.1
	// (2026-12-29); which of the two forms its body has is not known.
	if (event === 'issue' && action === 'transferred') return transferred(delivery);
	if (action !== 'created' && action !== 'updated') return null;
	const activity = obj(body, 'activity', 'body');
	const field = activity.field;
	if (field !== null && typeof field !== 'string')
		throw new BadDelivery('activity.field is not a string');
	if (event === 'issue' && action === 'updated' && field === 'project')
		return transferred(delivery);

	if (event === 'issue_comment') {
		if (action !== 'created') return null;
		const data = obj(body, 'data', 'body');
		const commentId = str(data, 'id', 'data');
		return {
			kind: 'comment.created',
			tenant,
			eventKey: `comment.created:${commentId}`,
			actorId: str(obj(activity, 'actor', 'activity'), 'id', 'activity.actor'),
			projectId: str(data, 'project', 'data'),
			workItemId: str(data, 'issue', 'data'),
			commentId,
			commentHtml: htmlOrNull(data.comment_html, 'data.comment_html'),
		};
	}

	if (action === 'created') {
		// A module added to a work item arrives as issue/created with field "modules" (delivery 102).
		if (field !== null) return null;
		const data = obj(body, 'data', 'body');
		const item = snapshot(data);
		return {
			kind: 'workitem.created',
			tenant,
			eventKey: `issue.created:${item.id}`,
			actorId: str(obj(activity, 'actor', 'activity'), 'id', 'activity.actor'),
			item,
		};
	}

	// issue/updated reaches us from two producers (Plane webhook_task.py): `model_activity` (:503), the
	// "machine" twin with field = the request key (state_id, assignee_ids, description_html) and
	// identifiers always null, and `webhook_activity` (:418, fed by the issue_activities_task.py
	// trackers), the "human" twin with field state / assignees / description and the identifiers set.
	// The UI sends both; the REST v1 PATCH (api/views/issue.py:1477) sends only the human one. So
	// state and assignees are taken from the human twin (track_state :273, track_assignees :610 — one
	// activity per person added or removed) and their machine twins are dropped, or a UI change
	// would notify twice. Description: the human twin (track_description :97) has no HTML to diff, so
	// the machine twin description_html stays the source; known gap: mentions added to a description
	// through the API send no DM.
	if (field !== 'state' && field !== 'assignees' && field !== 'description_html') return null;
	const data = obj(body, 'data', 'body');
	const item = snapshot(data);
	const old = activity.old_value;
	const previous: { stateId?: string; assignees?: string[]; descriptionHtml?: string | null } = {};
	let changed: [unknown, unknown];
	if (field === 'description_html') {
		previous.descriptionHtml = htmlOrNull(old, 'activity.old_value');
		changed = [old ?? null, activity.new_value ?? null];
	} else {
		const oldId = identifier(activity.old_identifier, 'activity.old_identifier');
		const newId = identifier(activity.new_identifier, 'activity.new_identifier');
		if (field === 'state') {
			// A work item created without a state arrives with old_identifier null: no previous state.
			if (oldId !== null) previous.stateId = oldId;
		} else {
			// Only a person added is news (removal notifies nobody). The snapshot is the state after the
			// change, so the state before is the snapshot without that person.
			if (newId === null) return null;
			previous.assignees = item.assignees.filter((id) => id !== newId);
		}
		changed = [oldId, newId];
	}
	// last_activity_at alone could merge two quick changes of one field (or two people added by one
	// request); the values tell them apart, and a re-sent delivery carries the same ones.
	const change = createHash('sha256').update(JSON.stringify(changed)).digest('hex').slice(0, 16);
	return {
		kind: 'workitem.updated',
		tenant,
		eventKey: `issue.updated:${item.id}:${field}:${str(data, 'last_activity_at', 'data')}:${change}`,
		actorId: str(obj(activity, 'actor', 'activity'), 'id', 'activity.actor'),
		item,
		previous,
	};
}
