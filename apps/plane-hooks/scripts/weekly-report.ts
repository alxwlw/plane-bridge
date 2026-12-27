#!/usr/bin/env bun
/**
 * The weekly report of one week, by hand, with the config and env of the service:
 *   bun scripts/weekly-report.ts --tenant <id> --week <Monday YYYY-MM-DD> [--dry-run]
 * Prints `created <url>`, or `exists <url>` when a page of the week that is not archived is there. `--dry-run` prints the
 * HTML and the numbers and writes nothing. Any finished week can be built, one before `from` too.
 * Exit 0; 1 when no page could be made, with the reason as the log tells it; 2 on bad usage or a week that is not over.
 */
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

import { loadServiceConfig, type ServiceConfig, type Tenant } from '../src/config.ts';
import {
	buildReport,
	type BuiltReport,
	isMonday,
	publishReport,
	type ReportDeps,
	type ReportPlane,
	reportPlaneOf,
	weekOf,
	whyFailed,
} from '../src/report/index.ts';

export const USAGE =
	'usage: bun scripts/weekly-report.ts --tenant <id> --week <Monday YYYY-MM-DD> [--dry-run]';

function argsOf(args: string[]) {
	try {
		return parseArgs({
			args,
			options: {
				tenant: { type: 'string' },
				week: { type: 'string' },
				'dry-run': { type: 'boolean' },
			},
			strict: true,
			allowPositionals: false,
		}).values;
	} catch {
		return null;
	}
}

function numbers({ digest, modules, items }: BuiltReport): string {
	let [closed, cancelled, created, started] = [0, 0, 0, 0];
	for (const project of digest.projects) {
		closed += project.closed.length;
		cancelled += project.cancelled;
		created += project.created;
		started += project.started.length;
	}
	const week = `closed=${closed} cancelled=${cancelled} created=${created} started=${started} items=${items}`;
	if (!modules) return week;
	const { unfiled, idle, leftovers } = modules;
	return `${week} unfiled=${unfiled.length} idle=${idle.length} leftovers=${leftovers.length}`;
}

export async function weeklyReport(
	args: string[],
	deps: {
		config: ServiceConfig;
		plane: (tenant: Tenant) => ReportPlane;
		now: () => number;
		print: (line: string) => void;
		/** Tests skip the real waits between the retries of a read. */
		sleep?: (ms: number) => Promise<void>;
	},
): Promise<number> {
	const { config, now, print, sleep } = deps;
	const values = argsOf(args);
	const tenant = config.tenants.find((one) => one.id === values?.tenant);
	const monday = values?.week ?? '';
	const weeklyReport = tenant?.weeklyReport;
	if (!tenant || !weeklyReport || !isMonday(monday)) {
		print(USAGE);
		return 2;
	}
	const week = weekOf(monday, weeklyReport.timeZone);
	if (now() < week.end) {
		print('the week is not over');
		return 2;
	}
	const report: ReportDeps = {
		tenant: { ...tenant, weeklyReport },
		plane: deps.plane(tenant),
		planeUrl: config.planeUrl,
		now,
		sleep,
	};
	try {
		if (values?.['dry-run']) {
			const built = await buildReport(report, week);
			print(built.html);
			print(numbers(built));
			return 0;
		}
		// An archived page does not count: that is how a week is built again.
		const { kind, pageId } = await publishReport(report, week, { over: true });
		const workspace = encodeURIComponent(tenant.workspace);
		print(`${kind} ${config.planeUrl}/${workspace}/wiki/${pageId}/`);
		return 0;
	} catch (error) {
		const why = Object.entries(whyFailed(error)).map(([key, value]) => `${key}=${value}`);
		print(`failed: ${why.join(' ')}`);
		return 1;
	}
}

if (import.meta.main) {
	const config = loadServiceConfig(process.env, (path) => readFileSync(path, 'utf8'));
	const code = await weeklyReport(process.argv.slice(2), {
		config,
		plane: (tenant) => reportPlaneOf(config, tenant, { now: Date.now }),
		now: Date.now,
		print: (line) => console.log(line),
	});
	process.exit(code);
}
