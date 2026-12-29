import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

import { readBounded } from '@alxwlw/plane-kit/body';
import type { Log } from '@alxwlw/plane-kit/log';
import { isRecord } from '@alxwlw/plane-kit/record';

import type { Deliveries } from './deliveries.ts';

export { Deliveries, type SilenceNews } from './deliveries.ts';

export const MAX_PLANE_BODY = 4 * 1024 * 1024;

export type WebhookTenant = { id: string; workspaceId: string; webhookSecret: string };

/** A delivery with a verified signature. */
export type PlaneDelivery = {
	tenant: string;
	event: string;
	action: string;
	body: Record<string, unknown>;
	/** x-plane-delivery; without the header, a digest of the raw body. */
	id: string;
};

/** A verified delivery that does not have the documented shape. Messages name fields, never values. */
export class BadDelivery extends Error {}

function parseJson(raw: string): unknown {
	try {
		return JSON.parse(raw);
	} catch {
		return undefined;
	}
}

const digest = (text: string): string =>
	createHash('sha256').update(text).digest('hex').slice(0, 32);

/** An event or action name longer than this is left out of the log: it is text, not a name. */
const MAX_NAME = 40;

/** `{ [field]: name }` for the log, or nothing for a name that is too long. */
const named = (field: string, name: string): Record<string, string> =>
	name.length > MAX_NAME ? {} : { [field]: name };
const eventNames = ({ event, action }: PlaneDelivery): Record<string, string> => ({
	...named('on', event),
	...named('action', action),
});

const FIELD = /^[a-z][a-z0-9_]{0,39}$/i;
const MAX_FIELDS = 20;

/** The type of a value and the names of its fields, for the log: no value, and no key that may be text. */
function shape(value: unknown): string {
	if (value === undefined) return 'missing';
	if (value === null) return 'null';
	if (Array.isArray(value)) return 'array';
	if (!isRecord(value)) return typeof value;
	const names = Object.keys(value).filter((key) => FIELD.test(key));
	return `object (${names.sort().slice(0, MAX_FIELDS).join(', ')})`;
}

function toDelivery(tenant: string, headers: Headers, raw: string, body: unknown): PlaneDelivery {
	if (!isRecord(body)) throw new BadDelivery('body is not an object');
	const { event, action } = body;
	if (typeof event !== 'string' || typeof action !== 'string')
		throw new BadDelivery(
			`event or action is not a string: event is ${shape(event)}, action is ${shape(action)}; body is ${shape(body)}`,
		);
	// An empty header counts as missing: one id for all such deliveries would make them duplicates.
	return { tenant, event, action, body, id: headers.get('x-plane-delivery') || digest(raw) };
}

/**
 * Raw request → delivery, for the parser tests. planeWebhook builds its delivery by the same step, from the
 * body it has already parsed to pick the tenants.
 */
export function readDelivery(tenant: string, headers: Headers, raw: string): PlaneDelivery {
	return toDelivery(tenant, headers, raw, parseJson(raw));
}

/** A non-empty string field of a delivery; throws BadDelivery naming `where.key`. */
export function str(obj: Record<string, unknown>, key: string, where: string): string {
	const v = obj[key];
	if (typeof v !== 'string' || v === '') throw new BadDelivery(`${where}.${key} is not a string`);
	return v;
}

/** An object field of a delivery; throws BadDelivery naming `where.key`. */
export function obj(
	parent: Record<string, unknown>,
	key: string,
	where: string,
): Record<string, unknown> {
	const v = parent[key];
	if (!isRecord(v)) throw new BadDelivery(`${where}.${key} is not an object`);
	return v;
}

const SIGNATURE = /^[0-9a-f]{64}$/i;

/** HMAC-SHA256 hex of the raw body, timing-safe; malformed or missing signature → false. */
function verifyPlaneSignature(
	secret: string,
	signatureHex: string | null,
	raw: Uint8Array,
): boolean {
	if (signatureHex === null || !SIGNATURE.test(signatureHex)) return false;
	const expected = createHmac('sha256', secret).update(raw).digest();
	return timingSafeEqual(expected, Buffer.from(signatureHex, 'hex'));
}

const ok = () => new Response('ok', { status: 200 });

/**
 * Handler of POST /plane/webhook. Every delivery is answered 200, accepted or not: a non-2xx makes Plane
 * count a failure and disable the webhook after five. What cannot be accepted is logged with level error.
 */
export function planeWebhook<E extends { kind: string; eventKey: string }>(opts: {
	/**
	 * Several tenants may name one `workspaceId`, compared ignoring case: a delivery goes to each of them whose
	 * secret signed it. Whether an app allows that is up to its config, see `webhook()` of the config.
	 */
	tenants: Iterable<WebhookTenant>;
	deliveries: Deliveries;
	/**
	 * null: the app ignores this delivery. Throws BadDelivery on a bad shape. `kind`, `eventKey` and the message
	 * of BadDelivery go to the log, so they carry no text of the delivery.
	 */
	parse: (delivery: PlaneDelivery) => E | null;
	/**
	 * Called after the key is claimed, so it must not throw and must not be async: an event lost here does not
	 * come back, a repeated delivery is a duplicate.
	 */
	accept: (event: E) => void;
	log: Log;
	now?: () => number;
}): (req: Request) => Promise<Response> {
	const { deliveries } = opts;
	const now = opts.now ?? Date.now;
	const byWorkspace = new Map<string, [WebhookTenant, ...WebhookTenant[]]>();
	for (const tenant of opts.tenants) {
		const key = tenant.workspaceId.toLowerCase();
		const listed = byWorkspace.get(key);
		if (listed) listed.push(tenant);
		else byWorkspace.set(key, [tenant]);
	}
	// Logging is best-effort: a throwing sink (EPIPE on stdout) must not turn a delivery into a 5xx.
	const log: Log = (entry) => {
		try {
			opts.log(entry);
		} catch {
			// nothing else to do with a broken log
		}
	};
	const rejected = (reason: string, extra: Record<string, string | undefined> = {}) => {
		log({ event: 'plane.rejected', level: 'error', reason, ...extra });
		return ok();
	};

	/** One tenant's share of a delivery: its own heartbeat, parse, dedup key and accept. */
	function deliver(
		tenant: string,
		headers: Headers,
		raw: string,
		body: unknown,
		started: number,
	): void {
		deliveries.touch(tenant, now());
		let delivery: PlaneDelivery | undefined;
		let event: E | null;
		try {
			delivery = toDelivery(tenant, headers, raw, body);
			event = opts.parse(delivery);
		} catch (error) {
			if (!(error instanceof BadDelivery)) throw error;
			// Without a delivery the message itself names the shape of the body.
			const seen =
				delivery === undefined ? {} : { ...eventNames(delivery), data: shape(delivery.body.data) };
			rejected('bad_payload', { tenant, detail: error.message, ...seen });
			return;
		}
		if (event === null) {
			log({ event: 'plane.ignored', tenant, ...eventNames(delivery) });
			return;
		}
		if (!deliveries.claim(`plane:${tenant}:${event.eventKey}`, now())) {
			log({ event: 'plane.duplicate', tenant, kind: event.kind, eventKey: event.eventKey });
			return;
		}
		opts.accept(event);
		log({
			event: 'plane.accepted',
			tenant,
			kind: event.kind,
			eventKey: event.eventKey,
			ms: now() - started,
		});
	}

	async function webhook(req: Request): Promise<Response> {
		const started = now();
		const bytes = await readBounded(req, MAX_PLANE_BODY);
		if (bytes === null) return rejected('too_large');
		const raw = new TextDecoder().decode(bytes);
		// workspace_id is read before verification only to pick the tenants.
		const body = parseJson(raw);
		const workspaceId =
			isRecord(body) && typeof body.workspace_id === 'string' ? body.workspace_id : null;
		const tenants = workspaceId === null ? undefined : byWorkspace.get(workspaceId.toLowerCase());
		if (!tenants) return rejected('unknown_workspace', { workspaceId: workspaceId?.slice(0, 64) });
		const signature = req.headers.get('x-plane-signature');
		const signed = tenants.filter((t) => verifyPlaneSignature(t.webhookSecret, signature, bytes));
		if (signed.length === 0) return rejected('bad_signature', { tenant: tenants[0].id });
		for (const { id } of signed) {
			// One tenant's failure must not cost the others theirs: the 200 means Plane will not send it again.
			try {
				deliver(id, req.headers, raw, body, started);
			} catch {
				// Never leak the error text: it may quote the delivery.
				rejected('internal', { tenant: id });
			}
		}
		return ok();
	}

	return async (req) => {
		try {
			return await webhook(req);
		} catch {
			// Never leak the error text: it may quote the delivery.
			return rejected('internal');
		}
	};
}
