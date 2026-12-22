// Adapted from apps/plane-discord/src/watchdog.ts; the silence rule is plane-app's, the Miro token check is new.
import type { Log } from '@alxwlw/plane-kit/log';

import { MiroNotConnected } from './miro/rest.ts';
import type { TenantRuntime } from './runtime.ts';
import type { Store } from './store.ts';

/** The error's class name is all a log line gets: messages of failed calls may quote payloads. */
const errorName = (error: unknown): string => (error instanceof Error ? error.name : 'unknown');

/**
 * Per tenant: Plane silence (log only) and the Miro service token. One tenant's failure never stops the others.
 * Plane's own webhook status is not readable with a bot token (403, discord design §10), so silence is all there is.
 */
export async function checkHealth(deps: {
	runtimes: ReadonlyMap<string, TenantRuntime>;
	store: Store;
	log: Log;
	now: number;
	startedAt: number;
	/** Previous token state per tenant (true: valid), owned by the caller between ticks. */
	tokenOk: Map<string, boolean>;
}): Promise<void> {
	for (const [id, runtime] of deps.runtimes) {
		try {
			await deps.store.deliveries.checkSilence({
				tenant: id,
				silenceHours: runtime.tenant.silenceHours,
				now: deps.now,
				startedAt: deps.startedAt,
				log: deps.log,
			});
			await checkToken(deps, id, runtime);
		} catch (error) {
			deps.log({ event: 'watchdog.failed', level: 'error', tenant: id, error: errorName(error) });
		}
	}
}

/** Logs on a change of state only; a network error leaves the state as it was and goes to the caller. */
async function checkToken(
	deps: { log: Log; tokenOk: Map<string, boolean> },
	tenant: string,
	runtime: TenantRuntime,
): Promise<void> {
	let ok: boolean;
	let event = 'miro.token_invalid';
	try {
		ok = await runtime.miro.tokenValid();
	} catch (error) {
		if (!(error instanceof MiroNotConnected)) throw error;
		ok = false;
		event = 'miro.not_connected';
	}
	const before = deps.tokenOk.get(tenant);
	if (ok) {
		if (before === false) deps.log({ event: 'miro.token_ok', tenant });
	} else if (before !== false) deps.log({ event, level: 'error', tenant });
	deps.tokenOk.set(tenant, ok);
}
