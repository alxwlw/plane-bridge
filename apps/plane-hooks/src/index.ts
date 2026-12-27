// Adapted from apps/plane-miro/src/index.ts.
import { readFileSync } from 'node:fs';

import type { Fetch } from '@alxwlw/plane-app';
import { jsonLog, type Log } from '@alxwlw/plane-kit/log';
import {
	type App,
	runProcess,
	serve,
	type ServeOptions,
	type Service,
} from '@alxwlw/plane-kit/service';

import {
	type GitHubAppConfig,
	INPUT_NAMES,
	loadServiceConfig,
	type ServiceConfig,
	type Tenant,
} from './config.ts';
import type { GitHubApp } from './github/app.ts';
import type { PlaneApi } from './plane.ts';
import {
	createReportRound,
	type ReportDeps,
	type ReportPlane,
	reportPlaneOf,
} from './report/index.ts';
import { createRuntimes, type Runtimes } from './runtime.ts';
import { createHandler } from './server.ts';
import { Store } from './store.ts';
import { checkHealth, watchdogState } from './watchdog.ts';

const MINUTE_MS = 60_000;
const HEALTH_CHECK_MS = 15 * MINUTE_MS;
const PRUNE_MS = 24 * 60 * MINUTE_MS;
const REPORT_MS = 15 * MINUTE_MS;
/**
 * Grafana batches are handled while the sender waits, and a batch may wait minutes on the Plane rate limit.
 * 240 (max 255) keeps such a request from being cut; GitHub, Vercel and Dokploy are answered at once anyway.
 */
const IDLE_TIMEOUT_S = 240;

export type AppDeps = {
	store: Store;
	log: Log;
	now: () => number;
	fetch?: Fetch;
	/** Tests: a Plane double per tenant instead of the bot-token client. */
	plane?: (tenant: Tenant) => PlaneApi;
	/** Tests: a GitHub App double instead of the real one. */
	githubApp?: (app: GitHubAppConfig) => GitHubApp;
	/** Tests: a double of the report's Plane instead of its bot-token client. */
	reportPlane?: (tenant: Tenant) => ReportPlane;
	/** The wait between retries, of the queue and of the report's reads; tests skip the real 1 s / 5 s / 30 s. */
	sleep?: (ms: number) => Promise<void>;
};
export type ServiceOptions = ServeOptions &
	Partial<Omit<AppDeps, 'store' | 'log'>> & {
		readFile?: (path: string) => string;
		write?: (line: string) => void;
	};

/**
 * What plane-hooks is made of, on an open store: the deliveries a previous run left pending are resumed, then the
 * handler, the watchdog, prune and report ticks, and `idle` over every tenant's queue.
 */
export function createApp(config: ServiceConfig, deps: AppDeps): App & { runtimes: Runtimes } {
	const { store, log, now } = deps;
	const doFetch: Fetch = deps.fetch ?? ((input, init) => fetch(input, init));
	const runtimes = createRuntimes(config, deps);
	const startedAt = now();
	const state = watchdogState();
	const reports = config.tenants.flatMap((tenant): ReportDeps[] => {
		const { weeklyReport } = tenant;
		if (weeklyReport === null) return [];
		const plane =
			deps.reportPlane?.(tenant) ?? reportPlaneOf(config, tenant, { fetch: doFetch, now });
		const { planeUrl } = config;
		return [{ tenant: { ...tenant, weeklyReport }, plane, planeUrl, now, sleep: deps.sleep }];
	});
	return {
		runtimes,
		fetch: createHandler({ config, runtimes, log, now, fetch: doFetch }),
		ticks: [
			{
				name: 'watchdog',
				everyMs: HEALTH_CHECK_MS,
				run: () => checkHealth({ runtimes, log, now: now(), startedAt, state }),
			},
			{
				name: 'prune',
				everyMs: PRUNE_MS,
				atStart: true,
				run: () => store.prune(new Date(now()).toISOString()),
			},
			// Not waited for by `idle`: a build writes nothing before its last request.
			...(reports.length === 0
				? []
				: [
						{
							name: 'report',
							everyMs: REPORT_MS,
							atStart: true,
							run: createReportRound({ reports, log, now }),
						},
					]),
		],
		idle: async () => {
			await Promise.all([...runtimes.tenants.values()].map((runtime) => runtime.queue.idle()));
		},
	};
}

/** Throws on a bad config (loadServiceConfig lists every problem); otherwise returns a running service. */
export function startService(
	env: Record<string, string | undefined>,
	options: ServiceOptions = {},
): Service {
	const config = loadServiceConfig(env, options.readFile ?? ((path) => readFileSync(path, 'utf8')));
	const log = jsonLog(options.write);
	const store = new Store(config.dbPath);
	const app = createApp(config, { ...options, store, log, now: options.now ?? Date.now });
	return serve(
		{
			...app,
			log,
			port: config.port,
			idleTimeoutS: IDLE_TIMEOUT_S,
			tenants: config.tenants.map((tenant) => ({
				id: tenant.id,
				inputs: [
					...(tenant.github.length > 0 ? ['github'] : []),
					...INPUT_NAMES.filter((input) => tenant.inputs[input] !== null),
				],
				apps: tenant.github.map((app) => app.name),
			})),
			close: () => store.close(),
		},
		options,
	);
}

if (import.meta.main) void runProcess(() => startService(process.env));
