// Timers driven by hand, for the tests of the reconcile schedule. Nothing here reaches src/index.ts.
import type { After } from '../src/sync.ts';

export type Timer = { fire: () => void; ms: number; cancelled: boolean; fired: boolean };

/** `armed`: the timers that are neither cancelled nor fired. */
export function handTimers(): { timers: Timer[]; armed: () => Timer[]; after: After } {
	const timers: Timer[] = [];
	const after: After = (fire, ms) => {
		const timer: Timer = { fire: () => {}, ms, cancelled: false, fired: false };
		timer.fire = () => {
			timer.fired = true;
			fire();
		};
		timers.push(timer);
		return () => {
			timer.cancelled = true;
		};
	};
	const armed = (): Timer[] => timers.filter((t) => !t.cancelled && !t.fired);
	return { timers, armed, after };
}

/** Lets pending microtasks and I/O callbacks run; no wall-clock wait. */
export const flush = async (): Promise<void> => {
	for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};
