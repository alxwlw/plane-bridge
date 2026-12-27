// A workspace with one project, one reader and a private collection, and what a test sends to it.
import type { Fetch } from '@alxwlw/plane-app';
import { planeHttp } from '@alxwlw/plane-app/http';
import { type ItemRow, PlaneServer } from '@alxwlw/plane-fake';

import type { Tenant, WeeklyReport } from '../src/config.ts';
import { ReportClient } from '../src/report/client.ts';
import { type ReportDeps, weekOf } from '../src/report/index.ts';
import { tenantOf } from './config-fixture.ts';

export const COLLECTION = '11111111-2222-4333-8444-aaaaaaaaaaaa';
export const READER = '22222222-3333-4444-8555-bbbbbbbbbbbb';
export const STRANGER = '33333333-4444-4555-8666-cccccccccccc';
/** Monday 2026-12-28 to Monday 2027-01-04. */
export const WEEK = weekOf('2026-12-28', 'UTC');
export const IN_WEEK = '2026-12-30T10:00:00.000Z';
export const BEFORE = '2026-12-01T10:00:00.000Z';
/** The Monday after the week, when its report is due in UTC. */
export const DUE = Date.parse('2027-01-04T06:00:00.000Z');
const PLANE_URL = 'https://plane.example.com';

export function reportServer(): PlaneServer {
	const server = new PlaneServer();
	server.addMember({ id: server.botId, display_name: 'plane-hooks', is_bot: true });
	server.addMember({ id: READER, display_name: 'Anna' });
	server.addMember({ id: STRANGER, display_name: 'Boris' });
	server.addProject({ id: 'p1', identifier: 'APP', name: 'app' });
	for (const [id, name, group] of [
		['todo', 'Todo', 'unstarted'],
		['doing', 'In Progress', 'started'],
		['done', 'Done', 'completed'],
	] as const)
		server.addState({ id, project: 'p1', name, group });
	server.addCollection({
		id: COLLECTION,
		name: 'Weekly reports',
		members: [server.botId, READER],
	});
	return server;
}

/** A work item of APP: closed in the week unless told otherwise. */
export function addItem(server: PlaneServer, over: Partial<ItemRow> = {}): ItemRow {
	return server.addItem({
		project: 'p1',
		state: 'done',
		created_at: IN_WEEK,
		last_activity_at: IN_WEEK,
		created_by: READER,
		created_via: null,
		...over,
	});
}

/** The report's client over `server`, with every request told to `calls` and the most in flight to `peak`. */
export function reportClient(server: PlaneServer) {
	const calls: string[] = [];
	const peak = { now: 0, most: 0 };
	const fetch: Fetch = async (input, init) => {
		calls.push(
			`${init.method ?? 'GET'} ${new URL(input).pathname.replace(/^.*\/workspaces\/fake/, '')}`,
		);
		peak.most = Math.max(peak.most, ++peak.now);
		try {
			await new Promise((resolve) => setImmediate(resolve));
			return await server.fetch(input, init);
		} finally {
			peak.now--;
		}
	};
	const http = planeHttp({
		planeUrl: 'http://plane.fake',
		workspace: 'fake',
		auth: { headers: () => Promise.resolve({}), invalidate: () => undefined },
		limiter: { acquire: () => Promise.resolve() },
		fetch,
	});
	return { plane: new ReportClient(http, 'installation'), calls, peak };
}

export function reportTenant(
	over: Partial<Tenant> = {},
	report: Partial<WeeklyReport> = {},
): ReportDeps['tenant'] {
	return {
		...tenantOf({ locale: 'en', ...over }),
		weeklyReport: {
			collection: COLLECTION,
			readers: [READER],
			from: WEEK.monday,
			timeZone: 'UTC',
			modules: null,
			...report,
		},
	};
}

export function reportDeps(plane: ReportDeps['plane'], over: Partial<ReportDeps> = {}) {
	const sleeps: number[] = [];
	const deps: ReportDeps = {
		tenant: reportTenant(),
		plane,
		planeUrl: PLANE_URL,
		now: () => DUE,
		sleep: async (ms) => {
			sleeps.push(ms);
		},
		...over,
	};
	return { deps, sleeps };
}
