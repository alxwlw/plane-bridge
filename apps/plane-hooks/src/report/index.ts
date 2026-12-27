// What the rest of the service, and its scripts, see of the weekly report.
import { type Fetch, installationHttp, PlaneAuthError } from '@alxwlw/plane-app';
import { PlaneApiError, planeFailure } from '@alxwlw/plane-app/http';
import { failure, type Log } from '@alxwlw/plane-kit/log';
import { SlidingWindow } from '@alxwlw/plane-kit/rate';

import type { ServiceConfig, Tenant } from '../config.ts';
import { MODULES_SCOPE, REPORT_SCOPES, ReportClient, type ReportPlane } from './client.ts';
import type { ReportDeps } from './collect.ts';
import { publishReport, ReportRefused } from './publish.ts';
import { dueWeek } from './week.ts';

export type { ReportPlane } from './client.ts';
export { buildReport, type BuiltReport } from './collect.ts';
export { dueWeek, isMonday, isTimeZone, type Week, weekOf } from './week.ts';
export { publishReport, type ReportDeps, ReportRefused };

/**
 * Pages of 100 rows. `GET /pages/` lists every page of the workspace, and the items of a large project are long lists
 * too: the default of 50 pages is too few. A list longer than this one throws, for an unread list must not be taken for
 * "no page of the week".
 */
const MAX_PAGES = 1000;

/**
 * The probe made a page of 700 links under this limit; how long that took was not measured. A creation that answers too
 * late is a page made and a failure logged, so the default of 10 s is not relied on.
 */
const TIMEOUT_MS = 60_000;

/**
 * The client of a tenant's report: its own token and 300 requests per minute. The token has REPORT_SCOPES, and
 * MODULES_SCOPE too when the report has the modules part.
 */
export function reportPlaneOf(
	config: ServiceConfig,
	tenant: Tenant,
	deps: { fetch?: Fetch; now: () => number },
): ReportPlane {
	const http = installationHttp({
		planeUrl: config.planeUrl,
		tenant,
		scopes: tenant.weeklyReport?.modules ? [...REPORT_SCOPES, MODULES_SCOPE] : REPORT_SCOPES,
		fetch: deps.fetch,
		now: deps.now,
		limiter: new SlidingWindow({ max: 300, windowMs: 60_000 }),
		maxPages: MAX_PAGES,
		timeoutMs: TIMEOUT_MS,
	});
	return new ReportClient(http, tenant.auth.appInstallationId);
}

/** The fields of a `report.failed` line: none of them holds a title, a name, a path or an id. */
export function whyFailed(error: unknown) {
	if (error instanceof ReportRefused) return { reason: error.reason };
	if (error instanceof PlaneApiError) return planeFailure(error);
	// A token Plane refused (scopes not granted) must not look like a refused call.
	if (error instanceof PlaneAuthError) return { reason: 'token', status: error.status };
	return failure(error);
}

/** One round over the tenants that have a report. A round that starts while another runs does nothing. */
export function createReportRound(deps: {
	reports: readonly ReportDeps[];
	log: Log;
	now: () => number;
}): () => Promise<void> {
	const { log } = deps;
	/** tenant → the last week whose page is there. The truth is in Plane: a restart asks it once. */
	const done = new Map<string, string>();
	/** tenant → the causes written, each with its week, since the last success. */
	const written = new Map<string, Set<string>>();
	let running = false;

	async function turn(report: ReportDeps): Promise<void> {
		const { id: tenant, weeklyReport } = report.tenant;
		const week = dueWeek(deps.now(), weeklyReport.timeZone);
		const { monday } = week;
		if (monday < weeklyReport.from || done.get(tenant) === monday) return;
		try {
			const { kind, pageId, items } = await publishReport(report, week);
			done.set(tenant, monday);
			if (written.delete(tenant)) log({ event: 'report.recovered', tenant, week: monday });
			if (kind === 'created') log({ event: 'report.created', tenant, week: monday, items, pageId });
		} catch (error) {
			const why = whyFailed(error);
			// One line for a cause in a week: a new cause and a new week are told, a cause that comes back is not.
			const cause = JSON.stringify([monday, why]);
			const causes = written.get(tenant) ?? new Set();
			if (causes.has(cause)) return;
			written.set(tenant, causes.add(cause));
			log({ event: 'report.failed', level: 'error', tenant, week: monday, ...why });
		}
	}

	return async () => {
		if (running) return;
		running = true;
		try {
			for (const report of deps.reports) await turn(report);
		} finally {
			running = false;
		}
	};
}
