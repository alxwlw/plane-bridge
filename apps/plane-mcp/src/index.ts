import { readFileSync } from 'node:fs';

import { botTokenAuth, type Fetch } from '@alxwlw/plane-app';
import { planeHttp } from '@alxwlw/plane-app/http';
import { jsonLog, type Log } from '@alxwlw/plane-kit/log';
import { SlidingWindow } from '@alxwlw/plane-kit/rate';
import { type App, serve, type ServeOptions, type Service } from '@alxwlw/plane-kit/service';

import { type Config, loadConfig, PLANE_SCOPES } from './config.ts';
import { planeMcpClient } from './plane.ts';
import { createHandler } from './server.ts';
import type { Workspace } from './tools/common.ts';

/**
 * Bun cuts a connection idle this long, and a tool call shows no bytes until its answer: measured on Bun 1.4.5, a
 * 12 s call under the default 10 s gets ECONNRESET. A call may wait on the rate limit (50 a minute) and on several
 * Plane pages, so the limit sits near Bun's maximum (255).
 */
export const IDLE_TIMEOUT_S = 240;

export type AppDeps = {
	log: Log;
	fetch?: Fetch;
	/** Tests: the clock of every tenant's rate window (default performance.now and Bun.sleep). */
	rateClock?: { now: () => number; sleep: (ms: number) => Promise<void> };
};
export type ServiceOptions = ServeOptions &
	Omit<AppDeps, 'log'> & {
		readFile?: (path: string) => string;
		write?: (line: string) => void;
	};

/**
 * What plane-mcp is made of: the HTTP handler over a Plane client per tenant, and `idle` over the tool calls in
 * flight, those whose client has hung up included. No ticks, sources or queue.
 */
export function createApp(config: Config, deps: AppDeps): App {
	const { log, fetch } = deps;
	const workspaces: Workspace[] = config.tenants.map((tenant) => {
		const auth = botTokenAuth({
			planeUrl: config.planeUrl,
			...tenant.auth,
			scopes: PLANE_SCOPES,
			fetch,
		});
		const http = planeHttp({
			planeUrl: config.planeUrl,
			workspace: tenant.workspace,
			auth,
			// One window per tenant: a busy workspace never slows another one down.
			limiter: new SlidingWindow({ max: 50, windowMs: 60_000, ...deps.rateClock }),
			fetch,
		});
		return {
			id: tenant.id,
			slug: tenant.workspace,
			ownerId: tenant.ownerId,
			plane: planeMcpClient(http),
		};
	});
	const calls = new Set<Promise<unknown>>();
	return {
		fetch: createHandler({
			deps: { workspaces, webUrl: config.planeWebUrl },
			allowedHosts: config.allowedHosts,
			log,
			calls,
		}),
		idle: async () => {
			while (calls.size > 0) await Promise.allSettled(calls);
		},
	};
}

/** Rejects on a bad config (loadConfig lists every problem, naming variables, never values). */
export function startService(
	env: Record<string, string | undefined>,
	options: ServiceOptions = {},
): Promise<Service> {
	// Nothing in the start is asynchronous; Promise.try turns a throw into the rejection callers await.
	return Promise.try(() => {
		const config = loadConfig(env, options.readFile ?? ((path) => readFileSync(path, 'utf8')));
		const log = jsonLog(options.write);
		const app = createApp(config, { ...options, log });
		return serve(
			{
				...app,
				log,
				port: config.port,
				idleTimeoutS: IDLE_TIMEOUT_S,
				tenants: config.tenants.map((tenant) => ({ id: tenant.id, workspace: tenant.workspace })),
			},
			options,
		);
	});
}
