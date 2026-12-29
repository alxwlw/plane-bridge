import { readFileSync } from 'node:fs';

import type { Fetch } from '@alxwlw/plane-app';
import { planeFailure } from '@alxwlw/plane-app/http';
import { planeWebhook } from '@alxwlw/plane-app/webhook';
import { failure, jsonLog, type Log } from '@alxwlw/plane-kit/log';
import { SerialQueue } from '@alxwlw/plane-kit/queue';
import {
	type App,
	runProcess,
	serve,
	type ServeOptions,
	type Service,
} from '@alxwlw/plane-kit/service';

import { type Config, describeTenants, loadConfig } from './config.ts';
import { deferredWork } from './discord/deferred.ts';
import { Gateway, type GatewayMessage, INTENTS } from './discord/gateway.ts';
import { createInteractionHandler } from './discord/interactions.ts';
import { createPoster } from './discord/poster.ts';
import { DiscordRest } from './discord/rest.ts';
import { createIntakeWatch } from './intake-watch.ts';
import { createNotifier } from './notify.ts';
import { parsePlaneDelivery, type PlaneEvent } from './plane/webhook.ts';
import { createRuntime, type Runtime } from './runtime.ts';
import { createHandler } from './server.ts';
import { Store } from './store.ts';
import { createThreadSync } from './thread-sync.ts';
import { checkSilence } from './watchdog.ts';

const MINUTE_MS = 60_000;
const SILENCE_CHECK_MS = 15 * MINUTE_MS;
const WARM_MS = 10 * MINUTE_MS;
const PRUNE_MS = 24 * 60 * MINUTE_MS;
const INTAKE_MS = 5 * MINUTE_MS;

/** The Gateway client as the service uses it; tests inject a fake instead of dialing Discord. */
export type GatewayLike = { start: () => void; stop: () => Promise<void> };
export type GatewayFactory = (opts: {
	token: string;
	intents: number;
	onMessage: (message: GatewayMessage) => void;
	log: Log;
}) => GatewayLike;
export type AppDeps = {
	store: Store;
	log: Log;
	now: () => number;
	fetch?: Fetch;
	/** Default: the real Gateway client. */
	gateway?: GatewayFactory;
};
export type ServiceOptions = ServeOptions &
	Partial<Omit<AppDeps, 'store' | 'log'>> & {
		readFile?: (path: string) => string;
		write?: (line: string) => void;
	};

/**
 * What plane-discord is made of, on an open store: the handler, the warm-up, watchdog, prune and intake ticks, the
 * Gateway, and `idle` over the delivery queue and the work that runs after an interaction is answered.
 */
export function createApp(config: Config, deps: AppDeps): App {
	const { store, log, now } = deps;
	const startedAt = now();

	const runtimes = new Map<string, Runtime>();
	const runtimesByGuild = new Map<string, Runtime>();
	for (const tenant of config.tenants) {
		const runtime = createRuntime(tenant, { planeUrl: config.planeUrl, fetch: deps.fetch, now });
		runtimes.set(tenant.id, runtime);
		runtimesByGuild.set(tenant.guildId, runtime);
	}

	const discord = new DiscordRest({
		botToken: config.discord.botToken,
		applicationId: config.discord.applicationId,
		fetch: deps.fetch,
	});
	const links = store.threadLinks({ applicationId: config.discord.applicationId, log });
	const poster = createPoster({
		discord,
		applicationId: config.discord.applicationId,
		links,
		log,
		now,
	});
	const notify = createNotifier({
		runtimes,
		links,
		store,
		poster,
		planeUrl: config.planeUrl,
		planeWebUrl: config.planeWebUrl,
		log,
	});
	const queue = new SerialQueue({ log });
	// An event becomes one "expand" job: the Plane lookups (retried as a whole), then every send as its own job.
	const enqueue = (event: PlaneEvent) =>
		queue.push(`expand:${event.eventKey}`, async () => {
			for (const delivery of await notify(event)) queue.push(delivery.label, delivery.run);
		});

	const deferred = deferredWork();
	const interactions = createInteractionHandler({
		publicKey: config.discord.publicKey,
		runtimesByGuild,
		discord,
		store,
		links,
		planeWebUrl: config.planeWebUrl,
		log,
		now,
		defer: deferred.defer,
	});
	const handler = createHandler({
		webhook: planeWebhook({
			tenants: config.tenants,
			deliveries: store.deliveries,
			parse: parsePlaneDelivery,
			accept: enqueue,
			log,
			now,
		}),
		interactions,
		config,
		log,
	});

	// Thread sync is a side feature: a dead Gateway (gateway.fatal) never takes the HTTP service down.
	const threadSync = createThreadSync({ runtimes, links, store, log, now });
	const gateway = (deps.gateway ?? ((opts) => new Gateway(opts)))({
		token: config.discord.botToken,
		intents: INTENTS.GUILDS | INTENTS.GUILD_MESSAGES | INTENTS.MESSAGE_CONTENT,
		onMessage: (message) => {
			// Most guild messages are not in a bound thread, and our own echo is nothing to sync: keep both out of the queue
			// shared with Plane deliveries.
			if (links.incoming(message) === null) return;
			queue.push(`sync:${message.id}`, () => threadSync(message));
		},
		log,
	});

	const intakeWatch = createIntakeWatch({
		runtimes,
		requests: store.intakeRequests,
		links,
		discord,
		push: (label, run) => queue.push(label, run),
		planeWebUrl: config.planeWebUrl,
		log,
		now,
	});

	// Startup waits for no network: the warm-up (projects, the bot user) runs in the background and may fail.
	const warm = async () => {
		await Promise.all(
			[...runtimes].map(async ([tenant, runtime]) => {
				try {
					await runtime.warm();
					log({ event: 'warm.ok', tenant });
				} catch (error) {
					log({
						event: 'warm.failed',
						level: 'warn',
						tenant,
						...failure(error),
						...planeFailure(error),
					});
				}
			}),
		);
	};

	return {
		fetch: handler,
		ticks: [
			{ name: 'warm', everyMs: WARM_MS, atStart: true, run: warm },
			{
				name: 'watchdog',
				everyMs: SILENCE_CHECK_MS,
				run: () =>
					checkSilence({
						tenants: config.tenants,
						store,
						discord,
						log,
						now: now(),
						startedAt,
					}),
			},
			{
				name: 'prune',
				everyMs: PRUNE_MS,
				atStart: true,
				run: () => {
					store.deliveries.prune(now());
					store.intakeRequests.prune(now());
				},
			},
			// At the start too: a decision taken while the service was down is told then.
			{ name: 'intake', everyMs: INTAKE_MS, atStart: true, run: intakeWatch },
		],
		sources: [gateway],
		idle: async () => {
			await Promise.all([queue.idle(), deferred.idle()]);
		},
	};
}

/** Throws on a bad config (loadConfig lists every problem); otherwise returns a running service. */
export function startService(
	env: Record<string, string | undefined>,
	options: ServiceOptions = {},
): Service {
	const config = loadConfig(env, options.readFile ?? ((path) => readFileSync(path, 'utf8')));
	const log = jsonLog(options.write);
	const store = new Store(config.dbPath);
	const app = createApp(config, { ...options, store, log, now: options.now ?? Date.now });
	return serve(
		{
			...app,
			log,
			port: config.port,
			tenants: describeTenants(config),
			close: () => store.close(),
		},
		options,
	);
}

if (import.meta.main) void runProcess(() => startService(process.env));
