// Adapted from apps/plane-miro/src/plane/webhook.ts.
import { BadDelivery, obj, type PlaneDelivery, str } from '@alxwlw/plane-app/webhook';

/**
 * A delivery only says which work item to re-read: the item is parsed from REST, never from the body
 * (the body carries `state` as an object, REST as a UUID). The relation's second item gets its own delivery.
 */
export type PlaneEvent =
	| {
			kind: 'item.touched';
			tenant: string;
			eventKey: string;
			projectId: string | null;
			workItemIds: string[];
	  }
	| { kind: 'item.deleted'; tenant: string; eventKey: string; workItemId: string };

/**
 * A transfer to another project; the work item keeps its id. Only the item and its new project are taken:
 * nothing else of the body is relied on. The key holds the delivery id (see `parsePlaneDelivery`).
 */
function transferred({ tenant, body, id }: PlaneDelivery): PlaneEvent {
	const data = obj(body, 'data', 'body');
	const workItemId = str(data, 'id', 'data');
	return {
		kind: 'item.touched',
		tenant,
		eventKey: `issue.touched:${workItemId}:transferred:${id}`,
		projectId: str(data, 'project', 'data'),
		workItemIds: [workItemId],
	};
}

/**
 * A verified delivery → event; null for what the service ignores (comments, other entities, other actions).
 * The signed body is authoritative: the unsigned x-plane-event header is not consulted.
 * Probe findings (design §10): a relation has no event of its own. Adding one arrives as issue/updated,
 * removing one as issue/deleted with data = {id} and activity.field naming the relation — the item lives.
 * Only activity.field "issue" is a real deletion.
 * A transfer is keyed on the delivery id (x-plane-delivery, or a digest of the body without that header), not
 * on last_activity_at: nothing but the item and its new project is relied on, and those do not tell a second
 * transfer to the same project (A → B → A → B) from a repeat. Two deliveries of one transfer only give two
 * reads of the item.
 */
export function parsePlaneDelivery(delivery: PlaneDelivery): PlaneEvent | null {
	const { tenant, event, action, body } = delivery;
	// Everything the service ignores is decided before the shape of data is demanded.
	if (event !== 'issue') return null;
	// The sign of a transfer (here and the `updated` form below) is inferred. A transfer is recognised on a live v4.2.1
	// (2026-12-29); which of the two forms its body has is not known.
	if (action === 'transferred') return transferred(delivery);
	if (action !== 'created' && action !== 'updated' && action !== 'deleted') return null;

	const activity = obj(body, 'activity', 'body');
	const field = activity.field;
	if (field !== null && typeof field !== 'string')
		throw new BadDelivery('activity.field is not a string');
	if (action === 'updated' && field === 'project') return transferred(delivery);
	const data = obj(body, 'data', 'body');
	const id = str(data, 'id', 'data');

	if (action === 'deleted') {
		if (field === 'issue')
			return { kind: 'item.deleted', tenant, eventKey: `issue.deleted:${id}`, workItemId: id };
		// A relation (or link, module…) removed: data holds only the id. The body has no timestamp, so the
		// key is the delivery id (without the header, a digest of the body): a retry is a duplicate, a second
		// removal is not.
		return {
			kind: 'item.touched',
			tenant,
			eventKey: `issue.touched:${id}:${field ?? ''}:${delivery.id}`,
			projectId: null,
			workItemIds: [id],
		};
	}
	return {
		kind: 'item.touched',
		tenant,
		eventKey: `issue.touched:${id}:${field ?? ''}:${str(data, 'last_activity_at', 'data')}`,
		projectId: str(data, 'project', 'data'),
		workItemIds: [id],
	};
}
