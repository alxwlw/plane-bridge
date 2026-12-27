// A week as Plane tells it now, and the page made of it. Nothing here writes.
import { retried } from '@alxwlw/plane-kit/queue';

import type { Tenant, WeeklyReport } from '../config.ts';
import type { HistoryRecord, ItemComment, ReportItem, ReportPlane, ReportState } from './client.ts';
import { type Digest, digestOf, needsRecords, type WeekData } from './digest.ts';
import { pageHtml, pageTitle } from './page.ts';
import type { Week } from './week.ts';

export type ReportDeps = {
	tenant: Tenant & { weeklyReport: WeeklyReport };
	plane: ReportPlane;
	planeUrl: string;
	now: () => number;
	/** Tests skip the real 1 s / 5 s / 30 s. */
	sleep?: (ms: number) => Promise<void>;
};

export type BuiltReport = { title: string; html: string; digest: Digest; items: number };

/** A read of Plane, repeated after a passing failure. Only reads go through it: a creation is never repeated. */
export const readAgain = <T>(deps: Pick<ReportDeps, 'sleep'>, read: () => Promise<T>): Promise<T> =>
	retried(read, { sleep: deps.sleep });

/** Requests of one build that may be in flight: each job below sends one at a time. */
const IN_FLIGHT = 5;

/** Runs the jobs, IN_FLIGHT at a time. After a failure no further job starts, and the first failure is thrown. */
async function run(jobs: ReadonlyArray<() => Promise<void>>): Promise<void> {
	const left = [...jobs];
	let failed: { error: unknown } | undefined;
	const worker = async () => {
		for (let job = left.shift(); job && !failed; job = left.shift()) {
			try {
				await job();
			} catch (error) {
				failed ??= { error };
			}
		}
	};
	await Promise.all(Array.from({ length: IN_FLIGHT }, worker));
	if (failed) throw failed.error;
}

/** Everything of the week. Any read that stays failed fails the whole: there is no partial report. */
async function weekData(deps: ReportDeps, week: Week): Promise<WeekData> {
	const { plane } = deps;
	const read = <T>(of: () => Promise<T>) => readAgain(deps, of);

	const botId = await read(() => plane.botId());
	const projects = await read(() => plane.projects());
	const members = await read(() => plane.members());

	const states = new Map<string, ReportState>();
	const items: ReportItem[] = [];
	await run(
		projects.flatMap((project) => [
			async () => {
				for (const state of await read(() => plane.states(project.id))) states.set(state.id, state);
			},
			async () => {
				items.push(...(await read(() => plane.items(project))));
			},
		]),
	);

	const needed = items.filter((item) => needsRecords(item, week, states));
	const records = new Map<string, { history: HistoryRecord[]; comments: ItemComment[] }>();
	await run(
		needed.flatMap(({ id, projectId }) => {
			const of: { history: HistoryRecord[]; comments: ItemComment[] } = {
				history: [],
				comments: [],
			};
			records.set(id, of);
			return [
				async () => {
					of.history = await read(() => plane.history(projectId, id));
				},
				async () => {
					of.comments = await read(() => plane.comments(projectId, id));
				},
			];
		}),
	);

	return {
		botId,
		projects,
		states,
		members: new Map(members.map((member) => [member.id, member])),
		items,
		records,
	};
}

export async function buildReport(deps: ReportDeps, week: Week): Promise<BuiltReport> {
	const data = await weekData(deps, week);
	const digest = digestOf(data, week);
	const { tenant } = deps;
	return {
		title: pageTitle(week, tenant.locale),
		html: pageHtml(digest, {
			planeUrl: deps.planeUrl,
			workspace: tenant.workspace,
			locale: tenant.locale,
			timeZone: tenant.weeklyReport.timeZone,
			builtAt: deps.now(),
			incidentProject: tenant.incidents?.project ?? null,
			modules: null,
		}),
		digest,
		items: data.items.length,
	};
}
