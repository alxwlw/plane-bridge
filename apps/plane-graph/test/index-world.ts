// The service of index.test.ts and index-shell.test.ts: Plane in memory, a clock and timers driven by hand.
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { LogEntry } from '@alxwlw/plane-kit/log';
import type { Service } from '@alxwlw/plane-kit/service';

import type { CopyView } from '../src/contract.ts';
import { type ServiceOptions, startService } from '../src/index.ts';
import { copyOf, idOf } from './copy-builder.ts';
import { FakePlane } from './fake-plane.ts';
import { fixture } from './fixtures.ts';

export const WORKSPACE = '00000000-0000-4000-8000-000000000002';
export const WEBHOOK_SECRET = 'acme-webhook-secret';
export const READ_KEY = 'acme-read-key';
export const AGENT_KEY = 'acme-agent-key';
export const PLANE_SECRET = 'acme-plane-secret';
export const TENANTS = JSON.stringify({
	tenants: [
		{
			id: 'acme',
			workspaceSlug: 'example-ws',
			workspaceId: WORKSPACE,
			clientId: 'example-client-id',
			installationId: 'inst-1',
			locale: 'ru',
			areaPrefix: 'код:',
		},
	],
});
export const T0 = Date.parse('2026-11-01T10:00:00.000Z');
export const MIN = 60_000;
export const DAY = 24 * 60 * MIN;

export const dirs: string[] = [];
export const running: Service[] = [];
/** Stops the services of a test and removes its files: each spec file registers it as its `afterEach`. */
export async function cleanup(): Promise<void> {
	for (const service of running.splice(0)) await service.stop();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}

/** A second tenant beside `acme`, with a workspace and secrets of its own. */
export function addBeta(w: { options: ServiceOptions; env: Record<string, string> }): void {
	const acme = JSON.parse(TENANTS).tenants[0];
	const beta = {
		...acme,
		id: 'beta',
		workspaceSlug: 'second-ws',
		workspaceId: '00000000-0000-4000-8000-000000000003',
	};
	w.options.readFile = () => JSON.stringify({ tenants: [acme, beta] });
	Object.assign(w.env, {
		PLANE_GRAPH_BETA_PLANE_SECRET: 'beta-plane-secret',
		PLANE_GRAPH_BETA_WEBHOOK_SECRET: 'beta-webhook-secret',
		PLANE_GRAPH_BETA_READ_KEY: 'beta-read-key',
		PLANE_GRAPH_BETA_AGENT_KEY: 'beta-agent-key',
	});
}

/** Plane in memory with the content of a copy; relations are reported from both ends, like Plane does. */
function seed(plane: FakePlane, view: CopyView): void {
	plane.projects = structuredClone(view.projects);
	plane.states = structuredClone(view.states);
	plane.labels = structuredClone(view.labels);
	plane.modules = structuredClone(view.modules);
	plane.items = new Map(view.items.map((i) => [i.id, structuredClone(i)]));
	for (const e of view.edges) {
		for (const id of [e.from, e.to])
			plane.relations.set(id, [...(plane.relations.get(id) ?? []), e]);
	}
}

type Timer = { fire: () => void; ms: number; cancelled: boolean; fired: boolean };

/** One tenant on FakePlane; the clock, the reconcile timers and the periodic ticks are driven by hand. */
export function world(withRelation = false) {
	const plane = new FakePlane();
	seed(
		plane,
		copyOf({
			tasks: [{ key: 'ABC-1' }, { key: 'ABC-2' }, { key: 'ABC-3' }],
			edges: withRelation ? [['ABC-1', 'blocks', 'ABC-2']] : [['ABC-1', 'relates', 'ABC-3']],
		}),
	);
	const dir = mkdtempSync(join(tmpdir(), 'plane-graph-index-'));
	dirs.push(dir);
	const dbPath = join(dir, 'graph.sqlite');
	const clock = { ms: T0 };
	const lines: string[] = [];
	const timers: Timer[] = [];
	const ticks: Array<{ tick: () => void; ms: number }> = [];
	const options: ServiceOptions = {
		listenPort: 0,
		readFile: () => TENANTS,
		write: (line) => lines.push(line),
		now: () => clock.ms,
		plane: () => plane,
		after: (fire, ms) => {
			const timer: Timer = { fire: () => {}, ms, cancelled: false, fired: false };
			timer.fire = () => {
				timer.fired = true;
				fire();
			};
			timers.push(timer);
			return () => {
				timer.cancelled = true;
			};
		},
		every: (tick, ms) => {
			ticks.push({ tick, ms });
			return () => {};
		},
	};
	const env: Record<string, string> = {
		PLANE_GRAPH_PLANE_URL: 'https://plane.example.com',
		PLANE_GRAPH_PUBLIC_URL: 'https://plane-graph.example.com',
		PLANE_GRAPH_DB: dbPath,
		PLANE_GRAPH_ACME_PLANE_SECRET: PLANE_SECRET,
		PLANE_GRAPH_ACME_WEBHOOK_SECRET: WEBHOOK_SECRET,
		PLANE_GRAPH_ACME_READ_KEY: READ_KEY,
		PLANE_GRAPH_ACME_AGENT_KEY: AGENT_KEY,
	};
	const entries = (): LogEntry[] => lines.map((l) => JSON.parse(l) as LogEntry);
	/** The reconcile timer that is armed now (not cancelled, not fired). */
	const armed = (): Timer[] => timers.filter((t) => !t.cancelled && !t.fired);
	const tickOf = (ms: number) => ticks.find((t) => t.ms === ms)?.tick as () => void;
	return { plane, dbPath, clock, lines, entries, timers, armed, ticks, tickOf, options, env };
}

export async function start(w = world()) {
	const service = await startService(w.env, w.options);
	running.push(service);
	await service.idle();
	const url = (path: string) => `http://127.0.0.1:${service.port}${path}`;
	const graph = async () =>
		(await (await fetch(url(`/t/acme/graph.json?k=${READ_KEY}`))).json()) as {
			items: Array<{ key: string; closed: boolean }>;
		};
	return { w, service, url, graph };
}

export const sign = (raw: string) => createHmac('sha256', WEBHOOK_SECRET).update(raw).digest('hex');
/** The state-change delivery of the probe, re-signed with the tenant's secret and aimed at `key`. */
export function delivery(key: string, activityAt: string): RequestInit {
	const body = structuredClone(fixture('plane-issue-state').body) as any;
	body.data.id = idOf(key);
	body.data.project = 'project:ABC';
	body.data.last_activity_at = activityAt;
	const raw = JSON.stringify(body);
	return {
		method: 'POST',
		body: raw,
		headers: { 'x-plane-event': 'issue', 'x-plane-signature': sign(raw) },
	};
}
/** Lets pending microtasks and I/O callbacks run; no wall-clock wait. */
export const flush = async () => {
	for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};
export const count = (plane: FakePlane, method: string) =>
	plane.calls.filter((c) => c === method).length;
