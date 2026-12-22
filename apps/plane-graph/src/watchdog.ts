// Adapted from apps/plane-miro/src/watchdog.ts; the silence rule is plane-app's, the stale-sync check is new.
import type { Log } from '@alxwlw/plane-kit/log';

import type { Store } from './store.ts';

const HOUR_MS = 3_600_000;
/** A tenant without a delivery for longer than this is silent (plane-miro's default). */
export const SILENCE_HOURS = 72;
/** The daily reconcile runs every 24 h; two missed hours of slack, then the copy counts as stale. */
export const STALE_SYNC_HOURS = 26;
const STALE_ALERT_EVERY_MS = 24 * HOUR_MS;

/** State between ticks, owned by the caller; it lives in memory, so a restart may repeat its alert. */
export type WatchdogState = {
	/** Tenant -> when `watchdog.stale_sync` was last logged. */
	staleAt: Map<string, number>;
};
export const newWatchdogState = (): WatchdogState => ({
	staleAt: new Map(),
});

/** The error's class name is all a log line gets: messages of failed calls may quote payloads. */
const errorName = (error: unknown): string => (error instanceof Error ? error.name : 'unknown');

/**
 * Per tenant: webhook silence and the age of the last successful reconcile (log lines only).
 * One tenant's failure never stops the others.
 */
export async function checkHealth(deps: {
	tenants: Iterable<string>;
	store: Store;
	log: Log;
	now: number;
	startedAt: number;
	state: WatchdogState;
}): Promise<void> {
	for (const id of deps.tenants) {
		try {
			await deps.store.deliveries.checkSilence({
				tenant: id,
				silenceHours: SILENCE_HOURS,
				now: deps.now,
				startedAt: deps.startedAt,
				log: deps.log,
			});
			checkStaleSync(deps, id);
		} catch (error) {
			deps.log({ event: 'watchdog.failed', level: 'error', tenant: id, error: errorName(error) });
		}
	}
}

function checkStaleSync(
	deps: { store: Store; log: Log; now: number; startedAt: number; state: WatchdogState },
	tenant: string,
): void {
	const { store, log, now, state } = deps;
	// A copy that was never synced is counted from the start, like a tenant without events.
	const parsed = Date.parse(store.copy(tenant).syncedAt ?? '');
	const last = Number.isNaN(parsed) ? deps.startedAt : parsed;
	const age = now - last;
	if (age <= STALE_SYNC_HOURS * HOUR_MS) return;
	const alertedAt = state.staleAt.get(tenant);
	if (alertedAt !== undefined && now - alertedAt < STALE_ALERT_EVERY_MS) return;
	log({
		event: 'watchdog.stale_sync',
		level: 'error',
		tenant,
		hours: Math.floor(age / HOUR_MS),
	});
	state.staleAt.set(tenant, now);
}
