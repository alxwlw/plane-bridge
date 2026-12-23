// Adapted from apps/plane-miro/src/index.ts.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { botTokenAuth, type Fetch } from '@alxwlw/plane-app';
import { planeHttp } from '@alxwlw/plane-app/http';
import { planeWebhook } from '@alxwlw/plane-app/webhook';
import { jsonLog, type Log } from '@alxwlw/plane-kit/log';
import { SlidingWindow } from '@alxwlw/plane-kit/rate';
import {
	type App,
	runProcess,
	serve,
	type ServeOptions,
	type Service,
} from '@alxwlw/plane-kit/service';

import { type Config, loadConfig, PLANE_SCOPES, type TenantConfig } from './config.ts';
import { PlaneClient, type PlaneReader } from './plane/client.ts';
import { parsePlaneDelivery } from './plane/webhook.ts';
import { createHandler, type ServerDeps } from './server.ts';
import { Store } from './store.ts';
import { type After, createTenantSync, type TenantSync } from './sync.ts';
import { checkHealth, newWatchdogState } from './watchdog.ts';
import { buildWeb } from './web.ts';

const MINUTE_MS = 60_000;
const HEALTH_CHECK_MS = 15 * MINUTE_MS;
const PRUNE_MS = 24 * 60 * MINUTE_MS;
export type AppDeps = {
	store: Store;
	/** The built pages: the `assets` of ServerDeps. */
	assets: ServerDeps['assets'];
	log: Log;
	now: () => number;
	fetch?: Fetch;
	/** Tests: Plane in memory instead of the real client. */
	plane?: (tenant: TenantConfig) => PlaneReader;
	/** The waits of the tenant syncs; tests fire them by hand. */
	after?: After;
};
export type ServiceOptions = ServeOptions &
	Partial<Omit<AppDeps, 'store' | 'assets' | 'log'>> & {
		readFile?: (path: string) => string;
		write?: (line: string) => void;
		/** Default: <app>/web. */
		webDir?: string;
	};

/** The real Plane client of one tenant, under its bot token. */
function planeClient(
	config: Config,
	tenant: TenantConfig,
	deps: Pick<AppDeps, 'fetch' | 'now'>,
): PlaneReader {
	return new PlaneClient(
		planeHttp({
			planeUrl: config.planeUrl,
			workspace: tenant.workspace,
			fetch: deps.fetch,
			auth: botTokenAuth({
				planeUrl: config.planeUrl,
				clientId: tenant.auth.clientId,
				clientSecret: tenant.auth.clientSecret,
				appInstallationId: tenant.auth.appInstallationId,
				scopes: PLANE_SCOPES,
				fetch: deps.fetch,
				now: deps.now,
			}),
			// ~6 % of the ~5000/min the bot token showed (owner ruling R24, 2026-11-01; plane-hooks keeps 50).
			// About 100 refreshes take ~40 s, a reconcile about a minute per 300 work items.
			limiter: new SlidingWindow({ max: 300, windowMs: 60_000 }),
			maxPages: 200,
		}),
	);
}

/**
 * What plane-graph is made of, on an open store: the handler, the watchdog and prune ticks, one `TenantSync`
 * per tenant as a source, and `idle` over all of them.
 */
export function createApp(config: Config, deps: AppDeps): App {
	const { store, assets, log, now } = deps;
	const startedAt = now();

	const syncs = new Map<string, TenantSync>();
	for (const tenant of config.tenants.values()) {
		const plane = deps.plane?.(tenant) ?? planeClient(config, tenant, deps);
		syncs.set(
			tenant.id,
			createTenantSync({ tenant: tenant.id, plane, store, log, now, after: deps.after }),
		);
	}

	const handler = createHandler({
		config,
		store,
		log,
		now,
		assets,
		webhook: planeWebhook({
			tenants: config.tenants.values(),
			deliveries: store.deliveries,
			parse: parsePlaneDelivery,
			accept: (event) => syncs.get(event.tenant)?.accept(event),
			log,
			now,
		}),
		acceptRun: (tenant, run) => {
			const sync = syncs.get(tenant);
			if (sync === undefined) return Promise.reject(new Error('tenant'));
			return sync.acceptRun(run);
		},
	});

	const watchdog = newWatchdogState();
	return {
		fetch: handler,
		ticks: [
			{
				name: 'watchdog',
				everyMs: HEALTH_CHECK_MS,
				run: () =>
					checkHealth({
						tenants: config.tenants.values(),
						store,
						log,
						now: now(),
						startedAt,
						state: watchdog,
					}),
			},
			{
				name: 'prune',
				everyMs: PRUNE_MS,
				atStart: true,
				run: () => store.deliveries.prune(now()),
			},
		],
		sources: [...syncs.values()],
		idle: async () => {
			await Promise.all([...syncs.values()].map((s) => s.idle()));
		},
	};
}

/** Throws on a bad config (loadConfig lists every problem) or a failed web build; otherwise returns a running service. */
export async function startService(
	env: Record<string, string | undefined>,
	options: ServiceOptions = {},
): Promise<Service> {
	const config = loadConfig(env, options.readFile ?? ((path) => readFileSync(path, 'utf8')));
	const webDir = options.webDir ?? join(dirname(fileURLToPath(import.meta.url)), '..', 'web');
	// Built before anything is opened: a build error leaves no store and no port behind.
	const assets = await buildWeb(webDir);
	const log = jsonLog(options.write);
	const store = new Store(config.dbPath);
	const app = createApp(config, { ...options, store, assets, log, now: options.now ?? Date.now });
	return serve(
		{
			...app,
			log,
			port: config.port,
			tenants: [...config.tenants.values()].map((t) => ({
				id: t.id,
				locale: t.locale,
				areaPrefix: t.areaPrefix,
			})),
			close: () => store.close(),
		},
		options,
	);
}

if (import.meta.main) void runProcess(() => startService(process.env));
