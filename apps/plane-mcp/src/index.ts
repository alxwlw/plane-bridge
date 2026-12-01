import type { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';

import { botTokenAuth, type Fetch } from '@alxwlw/plane-app';
import { planeHttp } from '@alxwlw/plane-app/http';
import { jsonLog, type Log } from '@alxwlw/plane-kit/log';
import { SlidingWindow } from '@alxwlw/plane-kit/rate';

import { loadConfig, PLANE_SCOPES } from './config.ts';
import { planeMcpClient } from './plane.ts';
import { createHandler } from './server.ts';
import type { Workspace } from './tools/common.ts';

/**
 * Bun cuts a connection idle this long, and a tool call shows no bytes until its answer: measured on Bun 1.4.5, a
 * 12 s call under the default 10 s gets ECONNRESET. A call may wait on the rate limit (50 a minute) and on several
 * Plane pages, so the limit sits near Bun's maximum (255).
 */
export const IDLE_TIMEOUT_S = 240;

export type Service = { port: number; stop: () => Promise<void> };

/** A failing stdout (EPIPE) must not take a response or the process down. */
function safe(log: Log): Log {
	return (entry) => {
		try {
			log(entry);
		} catch {
			// nothing else to do with a broken log
		}
	};
}

type ServiceOptions = {
	readFile?: (path: string) => string;
	fetch?: Fetch;
	write?: (line: string) => void;
	/** Tests: 0 picks a free port. */
	listenPort?: number;
	/** Tests: Bun's idle timeout in seconds (default IDLE_TIMEOUT_S). */
	idleTimeoutS?: number;
	/** Tests: the clock of every tenant's rate window (default performance.now and Bun.sleep). */
	rateClock?: { now: () => number; sleep: (ms: number) => Promise<void> };
};

/** Rejects on a bad config (loadConfig lists every problem, naming variables, never values). */
export function startService(
	env: Record<string, string | undefined>,
	opts: ServiceOptions = {},
): Promise<Service> {
	// Nothing in the start is asynchronous yet; Promise.try turns a throw into the rejection callers await.
	return Promise.try(() => serve(env, opts));
}

function serve(env: Record<string, string | undefined>, opts: ServiceOptions): Service {
	const config = loadConfig(env, opts.readFile ?? ((path) => readFileSync(path, 'utf8')));
	const log = safe(jsonLog(opts.write));
	const workspaces: Workspace[] = config.tenants.map((tenant) => {
		const auth = botTokenAuth({
			planeUrl: config.planeUrl,
			...tenant.auth,
			scopes: PLANE_SCOPES,
			fetch: opts.fetch,
		});
		const http = planeHttp({
			planeUrl: config.planeUrl,
			workspace: tenant.workspace,
			auth,
			// One window per tenant: a busy workspace never slows another one down.
			limiter: new SlidingWindow({ max: 50, windowMs: 60_000, ...opts.rateClock }),
			fetch: opts.fetch,
		});
		return {
			id: tenant.id,
			slug: tenant.workspace,
			ownerId: tenant.ownerId,
			plane: planeMcpClient(http),
		};
	});
	const handler = createHandler({
		deps: { workspaces, webUrl: config.planeWebUrl },
		allowedHosts: config.allowedHosts,
		log,
	});
	const server = Bun.serve({
		port: opts.listenPort ?? config.port,
		// Never Bun's development error page: it shows the message, source lines and paths to the caller.
		development: false,
		idleTimeout: opts.idleTimeoutS ?? IDLE_TIMEOUT_S,
		fetch: handler,
	});
	const port = server.port ?? 0;
	log({
		event: 'listening',
		port,
		tenants: config.tenants.map((tenant) => ({ id: tenant.id, workspace: tenant.workspace })),
	});
	// Graceful: new connections are refused at once, a call in flight finishes (idle keep-alive ones do not hold it).
	return { port, stop: () => server.stop() };
}

/** Wires the process-level handlers: a stray rejection is one log line with its class name, SIGTERM and SIGINT shut down. */
export function installProcessHandlers(proc: EventEmitter, log: Log, shutdown: () => void): void {
	// A rejection nobody awaits must not kill the process; its message may quote data, so only the class goes out.
	proc.on('unhandledRejection', (reason: unknown) =>
		log({
			event: 'unhandled.rejection',
			level: 'error',
			error: reason instanceof Error ? reason.name : 'unknown',
		}),
	);
	proc.on('SIGTERM', shutdown);
	proc.on('SIGINT', shutdown);
}

/** The process: only `src/main.ts` calls it. */
export async function main(): Promise<void> {
	let service: Service | undefined;
	installProcessHandlers(process, safe(jsonLog()), () => {
		(service?.stop() ?? Promise.resolve()).catch(() => {}).finally(() => process.exit(0));
	});
	try {
		service = await startService(process.env);
	} catch (err) {
		process.stderr.write(`${err instanceof Error ? err.message : 'startup failed'}\n`);
		process.exit(1);
	}
}
