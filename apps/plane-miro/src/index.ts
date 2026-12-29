// Adapted from apps/plane-discord/src/index.ts.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Fetch } from '@alxwlw/plane-app';
import { planeWebhook } from '@alxwlw/plane-app/webhook';
import { jsonLog, type Log } from '@alxwlw/plane-kit/log';
import { SerialQueue } from '@alxwlw/plane-kit/queue';
import {
	type App,
	runProcess,
	serve,
	type ServeOptions,
	type Service,
} from '@alxwlw/plane-kit/service';

import { createApi } from './api.ts';
import { type Config, loadConfig, type Tenant } from './config.ts';
import { handleCommentLinks, handleLinkCreated } from './links.ts';
import { verifyIdToken } from './miro/jwt.ts';
import { miroOauthHandler } from './miro/oauth.ts';
import type { MiroApi } from './miro/rest.ts';
import type { PlaneApi } from './plane/client.ts';
import { parsePlaneDelivery, type PlaneEvent } from './plane/webhook.ts';
import { createRuntime, type TenantRuntime } from './runtime.ts';
import { createHandler } from './server.ts';
import { Store } from './store.ts';
import { checkHealth } from './watchdog.ts';
import { buildWeb, createWeb } from './web.ts';

const MINUTE_MS = 60_000;
const HEALTH_CHECK_MS = 15 * MINUTE_MS;
const PRUNE_MS = 24 * 60 * MINUTE_MS;
/**
 * Convert and bind may wait minutes on the Plane rate limiter: the idle timeout is lifted for them (see `longRequest`).
 * Measured on Bun 1.5.0 under the 10 s limit: a POST whose body has arrived is not cut while its handler runs; a GET,
 * an empty POST and a stalled body are cut at about 12 s. Lifting keeps a signed-in request alive while its body is
 * still arriving.
 */
const LONG_ROUTES: readonly string[] = ['/miro/api/convert', '/miro/api/bind'];
const BEARER = /^Bearer (\S+)$/;

/**
 * A work item transferred to another project: its cards and stickers record the new project, and the cards show
 * the new key. Safe to run again. The project is recorded, with no key, before Plane is asked: for a sticker left
 * on the former project "To Plane" would fail (Plane answers 403 there), or make a twin while it still answers 404.
 */
export async function handleTransferred(
	rt: TenantRuntime,
	store: Store,
	event: Extract<PlaneEvent, { kind: 'workitem.transferred' }>,
	log: Log,
): Promise<void> {
	const { workItemId, projectId } = event;
	const tenant = rt.tenant.id;
	const cards = store.cards.moved(tenant, workItemId, projectId);
	const stickers = store.moveSources(tenant, workItemId, projectId, '');
	const project = rt.project(projectId);
	// Into a hidden project: nothing of the item may reach Miro, and Plane is not asked about it.
	if (project === null) return store.cards.retire(rt, workItemId, log);
	if (cards + stickers === 0) return;
	// null proves nothing about the card (an archived item is 404 by id as well): it stays as it is.
	const item = await rt.read(project, workItemId);
	if (item === null) return;
	store.moveSources(tenant, workItemId, projectId, await rt.keyOf(item, item.sequenceId));
	await store.cards.refresh(rt, item, log);
}

export type AppDeps = {
	store: Store;
	/** The built pages of the front. */
	web: (url: URL) => Response | null;
	log: Log;
	now: () => number;
	fetch?: Fetch;
	/** Tests: Plane in memory instead of the real client. */
	plane?: (tenant: Tenant) => PlaneApi;
	/** Tests: Miro in memory instead of the real client. */
	miro?: (tenant: Tenant) => MiroApi;
};
export type ServiceOptions = ServeOptions &
	Partial<Omit<AppDeps, 'store' | 'web' | 'log'>> & {
		readFile?: (path: string) => string;
		write?: (line: string) => void;
		/** Default: <app>/web. */
		webDir?: string;
	};

/**
 * What plane-miro is made of, on an open store: the handler, the watchdog and prune ticks, and `idle` over the
 * delivery queue.
 */
export function createApp(
	config: Config,
	deps: AppDeps,
): App & { runtimes: ReadonlyMap<string, TenantRuntime> } {
	const { store, web, log, now } = deps;
	const doFetch: Fetch = deps.fetch ?? ((input, init) => fetch(input, init));
	const startedAt = now();

	const runtimes = new Map<string, TenantRuntime>();
	for (const tenant of config.tenants)
		runtimes.set(
			tenant.id,
			createRuntime(tenant, {
				planeUrl: config.planeUrl,
				store,
				fetch: deps.fetch,
				now,
				plane: deps.plane?.(tenant),
				miro: deps.miro?.(tenant),
			}),
		);

	const queue = new SerialQueue({ log });
	const job = (event: PlaneEvent, runtime: TenantRuntime): (() => Promise<void>) => {
		switch (event.kind) {
			case 'workitem.changed':
				return async () => {
					const item = runtime.visible(event.item);
					if (item !== null) await store.cards.refresh(runtime, item, log);
				};
			case 'workitem.deleted':
				return () => store.cards.retire(runtime, event.workItemId, log);
			case 'comment.created':
				return () => handleCommentLinks(runtime, store, event, log);
			case 'link.created':
				return () => handleLinkCreated(runtime, store, event, log);
			case 'workitem.transferred':
				return () => handleTransferred(runtime, store, event, log);
		}
	};
	// The label carries no work item id: it reaches the log on a retry or a drop.
	const enqueue = (event: PlaneEvent) => {
		const runtime = runtimes.get(event.tenant);
		if (runtime !== undefined) queue.push(`${event.kind}:${event.tenant}`, job(event, runtime));
	};

	const nowSec = () => Math.floor(now() / 1000);
	const handler = createHandler({
		webhook: planeWebhook({
			tenants: config.tenants,
			deliveries: store.deliveries,
			parse: parsePlaneDelivery,
			accept: enqueue,
			log,
			now,
		}),
		config,
		miroOauth: miroOauthHandler({ config, store, fetch: doFetch, log, now }),
		api: createApi({ config, runtimes, store, log, nowSec }),
		web,
		log,
	});

	/** A signed-in front's convert or bind: only these may outlive the idle timeout, so an anonymous stalled body cannot.
	 * The API also answers 401/403/405 before it reads a body, which keeps an anonymous stalled body under the timeout. */
	const longRequest = (req: Request): boolean => {
		if (req.method !== 'POST' || !LONG_ROUTES.includes(new URL(req.url).pathname)) return false;
		const token = BEARER.exec(req.headers.get('authorization') ?? '')?.[1];
		return (
			token !== undefined && verifyIdToken(token, { ...config.miro, nowSec: nowSec() }) !== null
		);
	};

	const tokenOk = new Map<string, boolean>();
	return {
		runtimes,
		fetch: handler,
		longRequest,
		ticks: [
			{
				name: 'watchdog',
				everyMs: HEALTH_CHECK_MS,
				run: () => checkHealth({ runtimes, store, log, now: now(), startedAt, tokenOk }),
			},
			{
				name: 'prune',
				everyMs: PRUNE_MS,
				atStart: true,
				run: () => store.deliveries.prune(now()),
			},
		],
		idle: () => queue.idle(),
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
	const web = createWeb(webDir, await buildWeb(webDir));
	const log = jsonLog(options.write);
	const store = new Store(config.dbPath);
	const app = createApp(config, { ...options, store, web, log, now: options.now ?? Date.now });
	return serve(
		{
			...app,
			log,
			port: config.port,
			tenants: config.tenants.map((t) => ({ id: t.id, locale: t.locale })),
			close: () => store.close(),
		},
		options,
	);
}

if (import.meta.main) void runProcess(() => startService(process.env));
