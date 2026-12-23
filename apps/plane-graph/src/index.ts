// Adapted from apps/plane-miro/src/index.ts.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { botTokenAuth, type Fetch } from '@alxwlw/plane-app';
import { planeHttp } from '@alxwlw/plane-app/http';
import { planeWebhook } from '@alxwlw/plane-app/webhook';
import { failure, jsonLog, type Log } from '@alxwlw/plane-kit/log';
import { SerialQueue } from '@alxwlw/plane-kit/queue';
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
import { parsePlaneDelivery, type PlaneEvent } from './plane/webhook.ts';
import { createHandler, type ServerDeps } from './server.ts';
import { Store } from './store.ts';
import { acceptRun, createRefresher, nextReconcileAt, reconcile, type SyncDeps } from './sync.ts';
import { checkHealth, newWatchdogState } from './watchdog.ts';
import { buildWeb } from './web.ts';

const MINUTE_MS = 60_000;
const HEALTH_CHECK_MS = 15 * MINUTE_MS;
const PRUNE_MS = 24 * 60 * MINUTE_MS;
/** An early reconcile waits until this long after the previous one finished. */
const MIN_RECONCILE_GAP_MS = 10 * MINUTE_MS;
export type AppDeps = {
	store: Store;
	/** The built pages: the `assets` of ServerDeps. */
	assets: ServerDeps['assets'];
	log: Log;
	now: () => number;
	fetch?: Fetch;
	/** Tests: Plane in memory instead of the real client. */
	plane?: (tenant: TenantConfig) => PlaneReader;
	/** Runs `fire` once after `ms`; returns the canceller. The reconcile timers use it; tests fire them by hand. */
	after?: (fire: () => void, ms: number) => () => void;
};
export type ServiceOptions = ServeOptions &
	Partial<Omit<AppDeps, 'store' | 'assets' | 'log'>> & {
		readFile?: (path: string) => string;
		write?: (line: string) => void;
		/** Default: <app>/web. */
		webDir?: string;
	};

/** The production `after`: a real timeout; the returned function cancels it. */
export function timeoutAfter(fire: () => void, ms: number): () => void {
	const timer = setTimeout(fire, ms);
	return () => clearTimeout(timer);
}

/**
 * One reconcile timer per tenant. A reconcile always runs as a job of the tenant's queue (never beside it), and
 * after each one the next is at `nextReconcileAt`: 03:00 UTC after a success, 10 minutes after a failure.
 * `request` (an item refresh found the copy stale) pulls the next one forward to the 10-minute mark after the
 * last finish; it does nothing while a reconcile is queued or running.
 */
function reconcileTimer(o: {
	tenant: string;
	deps: SyncDeps;
	queue: SerialQueue;
	log: Log;
	now: () => number;
	after: (fire: () => void, ms: number) => () => void;
}) {
	let cancel: (() => void) | null = null;
	let nextAt = Number.POSITIVE_INFINITY;
	let busy = false;
	let lastFinish: number | null = null;
	let stopped = false;

	function arm(at: number): void {
		cancel?.();
		nextAt = at;
		cancel = o.after(fire, Math.max(0, at - o.now()));
	}

	function fire(): void {
		cancel = null;
		nextAt = Number.POSITIVE_INFINITY;
		run();
	}

	function run(): void {
		if (busy || stopped) return;
		busy = true;
		try {
			o.queue.push(`reconcile:${o.tenant}`, async () => {
				let ok = false;
				try {
					ok = await reconcile(o.deps);
				} catch (error) {
					o.log({
						event: 'reconcile.failed',
						level: 'error',
						tenant: o.tenant,
						...failure(error),
					});
				} finally {
					// Every exit re-arms: a throw must not leave the tenant without a next reconcile.
					busy = false;
					lastFinish = o.now();
					if (!stopped) arm(nextReconcileAt(new Date(lastFinish), ok).getTime());
				}
			});
		} catch (error) {
			busy = false;
			o.log({
				event: 'reconcile.failed',
				level: 'error',
				tenant: o.tenant,
				...failure(error),
			});
			arm(o.now() + MIN_RECONCILE_GAP_MS);
		}
	}

	return {
		start: run,
		request(): void {
			if (busy || stopped) return;
			const at = Math.max(o.now(), (lastFinish ?? Number.NEGATIVE_INFINITY) + MIN_RECONCILE_GAP_MS);
			if (at < nextAt) arm(at);
		},
		stop(): void {
			stopped = true;
			cancel?.();
			cancel = null;
		},
	};
}

/**
 * What plane-graph is made of, on an open store: the handler, the watchdog and prune ticks, one reconcile timer
 * per tenant as a source, and `idle` over the tenants' queues.
 */
export function createApp(config: Config, deps: AppDeps): App {
	const { store, assets, log, now } = deps;
	const after = deps.after ?? timeoutAfter;
	const startedAt = now();

	const queues: SerialQueue[] = [];
	const refreshers = new Map<string, (event: PlaneEvent) => void>();
	const syncDeps = new Map<string, SyncDeps>();
	const timers = new Map<string, ReturnType<typeof reconcileTimer>>();
	for (const tenant of config.tenants.values()) {
		const plane =
			deps.plane?.(tenant) ??
			new PlaneClient(
				planeHttp({
					planeUrl: config.planeUrl,
					workspace: tenant.workspaceSlug,
					fetch: deps.fetch,
					auth: botTokenAuth({
						planeUrl: config.planeUrl,
						clientId: tenant.clientId,
						clientSecret: tenant.planeSecret,
						appInstallationId: tenant.installationId,
						scopes: PLANE_SCOPES,
						fetch: deps.fetch,
						now,
					}),
					// ~6 % of the ~5000/min the bot token showed (owner ruling R24, 2026-11-01; plane-hooks keeps 50).
					// About 100 refreshes take ~40 s, a reconcile ~3 min.
					limiter: new SlidingWindow({ max: 300, windowMs: 60_000 }),
					maxPages: 200,
				}),
			);
		const queue = new SerialQueue({
			log: ({ event, ...rest }) =>
				log({
					event,
					level: event === 'job.dropped' ? 'error' : 'warn',
					tenant: tenant.id,
					...rest,
				}),
		});
		const sync: SyncDeps = {
			tenant: tenant.id,
			plane,
			store,
			log,
			now: () => new Date(now()),
			requestReconcile: () => timers.get(tenant.id)?.request(),
		};
		queues.push(queue);
		syncDeps.set(tenant.id, sync);
		refreshers.set(tenant.id, createRefresher(sync, queue));
		timers.set(
			tenant.id,
			reconcileTimer({ tenant: tenant.id, deps: sync, queue, log, now, after }),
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
			accept: (event) => refreshers.get(event.tenant)?.(event),
			log,
			now,
		}),
		acceptRun: (tenant, run) => {
			const sync = syncDeps.get(tenant);
			const refresh = refreshers.get(tenant);
			if (sync === undefined || refresh === undefined) return Promise.reject(new Error('tenant'));
			return acceptRun(sync, run, refresh);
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
						tenants: config.tenants.keys(),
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
		sources: [...timers.values()],
		idle: async () => {
			await Promise.all(queues.map((q) => q.idle()));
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
