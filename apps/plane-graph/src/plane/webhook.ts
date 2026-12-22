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
 * A verified delivery → event; null for what the service ignores (comments, other entities, other actions).
 * The signed body is authoritative: the unsigned x-plane-event header is not consulted.
 * Probe findings (design §10): a relation has no event of its own. Adding one arrives as issue/updated,
 * removing one as issue/deleted with data = {id} and activity.field naming the relation — the item lives.
 * Only activity.field "issue" is a real deletion.
 */
export function parsePlaneDelivery(delivery: PlaneDelivery): PlaneEvent | null {
	const { tenant, event, action, body } = delivery;
	// Everything the service ignores is decided before the shape of data is demanded.
	if (event !== 'issue') return null;
	if (action !== 'created' && action !== 'updated' && action !== 'deleted') return null;

	const activity = obj(body, 'activity', 'body');
	const field = activity.field;
	if (field !== null && typeof field !== 'string')
		throw new BadDelivery('activity.field is not a string');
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
