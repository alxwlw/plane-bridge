// What the specs of src/sync.ts share: the copy they start from, the events and runs they send, and one
// tenant behind `createTenantSync`. Nothing here reaches src/index.ts.
import type { LogEntry } from '@alxwlw/plane-kit/log';

import type { AgentRunIn } from '../src/contract.ts';
import type { PlaneEvent } from '../src/plane/webhook.ts';
import { Store } from '../src/store.ts';
import { createTenantSync } from '../src/sync.ts';
import { copyOf, type CopySpec } from './copy-builder.ts';
import { FakePlane, seed } from './fake-plane.ts';
import { handTimers } from './timers.ts';

export const TENANT = 'acme';
export const NOW = new Date('2026-11-01T10:00:00.000Z');

export const SPEC: CopySpec = {
	tasks: [
		{ key: 'ABC-1', labels: ['код:api'], modules: ['Alpha'] },
		{ key: 'ABC-2', parent: 'ABC-1', modules: ['Alpha'] },
		{ key: 'DEF-1', closed: true },
	],
	edges: [
		['ABC-1', 'blocks', 'ABC-2'],
		['ABC-2', 'relates', 'DEF-1'],
	],
};

export const touched = (projectId: string | null, ...ids: string[]): PlaneEvent => ({
	kind: 'item.touched',
	tenant: TENANT,
	eventKey: `k:${ids.join(',')}`,
	projectId,
	workItemIds: ids,
});

export function run(over: Partial<AgentRunIn> = {}): AgentRunIn {
	return {
		runId: 'r1',
		kind: 'batch',
		startedAt: '2026-11-01T09:00:00Z',
		finishedAt: '2026-11-01T09:05:00Z',
		relationsAdded: [],
		labelsAdded: [],
		skipped: 0,
		costUsd: null,
		...over,
	};
}

/** One tenant behind `createTenantSync`: the clock and the timers are driven by hand. */
export function tenantWorld(spec: CopySpec = SPEC) {
	const plane = new FakePlane();
	seed(plane, copyOf(spec));
	const store = new Store(':memory:');
	const logs: LogEntry[] = [];
	const clock = { ms: NOW.getTime() };
	const { timers, armed, after } = handTimers();
	const sync = createTenantSync({
		tenant: TENANT,
		plane,
		store,
		log: (e) => logs.push(e),
		now: () => clock.ms,
		after,
	});
	const ready = async () => {
		sync.start();
		await sync.idle();
	};
	return { plane, store, logs, clock, timers, armed, sync, ready };
}

export type World = ReturnType<typeof tenantWorld>;

/** Fires the armed reconcile timer and waits for the queue; the clock stays where it is. */
export async function fireReconcile(w: World): Promise<void> {
	const [timer] = w.armed();
	timer!.fire();
	await w.sync.idle();
}

/** The calls of `method` wait until `release`; `order` gets `start` and `end` of each. */
export function gate(w: World, method: 'getWorkItem' | 'listProjects', order: string[] = []) {
	let release = () => {};
	const open = new Promise<void>((resolve) => {
		release = resolve;
	});
	const real = w.plane[method].bind(w.plane) as (...args: string[]) => Promise<never>;
	w.plane[method] = (async (...args: string[]) => {
		order.push('start');
		await open;
		order.push('end');
		return real(...args);
	}) as never;
	return () => release();
}
