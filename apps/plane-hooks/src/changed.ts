// The log line of a state that changed, for the watchdog and the report's tick.
import type { Log } from '@alxwlw/plane-kit/log';

/** Logs `bad` when the state turns bad (or is bad on the first check), `good` when it turns good again. */
export function changed<K>(
	deps: { log: Log },
	map: Map<K, boolean>,
	key: K,
	ok: boolean,
	lines: { bad: Parameters<Log>[0]; good: Parameters<Log>[0] },
): void {
	const before = map.get(key);
	if (!ok && before !== false) deps.log(lines.bad);
	if (ok && before === false) deps.log(lines.good);
	map.set(key, ok);
}
