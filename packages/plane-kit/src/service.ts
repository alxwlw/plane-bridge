import process from 'node:process';

import { failure, jsonLog, type Log, type LogValue } from './log.ts';

/** Docker kills a container 10 s after SIGTERM: what the app opened must be closed before that. */
const DRAIN_MS = 8_000;
/** Seconds Bun waits on an idle connection: a stalled body must not hold a request for ever. */
const IDLE_TIMEOUT_S = 10;
/** Above the body limits of the apps, so an oversized request gets their answer instead of Bun's own 413. */
const MAX_REQUEST_BODY = 8 * 1024 * 1024;

/** Runs `tick` every `ms`; returns the canceller. */
export type Every = (tick: () => void, ms: number) => () => void;

export type Tick = {
	/** A run that throws or rejects is logged as `<name>.failed`. */
	name: string;
	everyMs: number;
	run: () => void | Promise<void>;
	/** Also run once, right after the port is open. */
	atStart?: boolean;
};

/**
 * Makes work on its own: started once the port is open, stopped before the drain. A `start` that throws makes `serve`
 * throw with the port open and the ticks running.
 */
export type Source = { start: () => void; stop: () => void | Promise<void> };

/** What an app is made of; the order in which the parts start and stop belongs to `serve`. */
export type App = {
	fetch: (req: Request) => Response | Promise<Response>;
	/** A request that may outlive the idle timeout. */
	longRequest?: (req: Request) => boolean;
	ticks?: readonly Tick[];
	sources?: readonly Source[];
	/** Resolves when no accepted work is left: queued jobs, and work that goes on behind a streamed response. */
	idle?: () => Promise<void>;
};

/** Tests: a free port, a short drain, ticks driven by hand. */
export type ServeOptions = {
	listenPort?: number;
	drainMs?: number;
	idleTimeoutS?: number;
	every?: Every;
};

export type Service = { port: number; idle: () => Promise<void>; stop: () => Promise<void> };

const intervalEvery: Every = (tick, ms) => {
	const timer = setInterval(tick, ms);
	return () => clearInterval(timer);
};

const plain = (status: number, body: string) =>
	new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } });

/**
 * A running service: the port, `/healthz`, the ticks and the sources of an app, and a stop that waits for the
 * accepted work up to a limit.
 */
export function serve(
	app: App & {
		log: Log;
		port: number;
		/** Seconds; default 10. */
		idleTimeoutS?: number;
		/** The `tenants` of the `listening` line. */
		tenants: LogValue;
		/** Closes what the app opened; the last step of the stop. */
		close?: () => void;
	},
	options: ServeOptions = {},
): Service {
	const idleTimeoutS = options.idleTimeoutS ?? app.idleTimeoutS ?? IDLE_TIMEOUT_S;
	const answer = async (req: Request, srv: Bun.Server<unknown>) => {
		if (!app.longRequest?.(req)) return app.fetch(req);
		srv.timeout(req, 0);
		try {
			return await app.fetch(req);
		} finally {
			// The connection may stay open for the next request: it goes back under the normal timeout.
			srv.timeout(req, idleTimeoutS);
		}
	};
	// The handlers still running: the server forgets a request whose connection is gone, its handler goes on.
	const running = new Set<Promise<Response>>();
	const server = Bun.serve({
		port: options.listenPort ?? app.port,
		development: false,
		maxRequestBodySize: MAX_REQUEST_BODY,
		idleTimeout: idleTimeoutS,
		fetch(req, srv) {
			if (new URL(req.url).pathname === '/healthz')
				return req.method === 'GET' || req.method === 'HEAD'
					? plain(200, 'ok')
					: plain(405, 'method not allowed');
			const answered = answer(req, srv);
			running.add(answered);
			const done = () => void running.delete(answered);
			answered.then(done, done);
			return answered;
		},
		error(error) {
			app.log({ event: 'server.error', level: 'error', ...failure(error) });
			return plain(500, 'internal error');
		},
	});
	const port = server.port ?? 0;
	app.log({ event: 'listening', port, tenants: app.tenants });

	const fire = async ({ name, run }: Tick) => {
		try {
			await run();
		} catch (error) {
			app.log({ event: `${name}.failed`, level: 'error', ...failure(error) });
		}
	};
	const ticks = app.ticks ?? [];
	for (const tick of ticks) if (tick.atStart) void fire(tick);
	const every = options.every ?? intervalEvery;
	const cancels = ticks.map((tick) => every(() => void fire(tick), tick.everyMs));
	for (const source of app.sources ?? []) source.start();

	const stop = async () => {
		let first: { error: unknown } | undefined;
		const failed = (error: unknown) => {
			app.log({ event: 'stop.failed', level: 'error', ...failure(error) });
			first ??= { error };
		};
		for (const cancel of cancels) cancel();
		for (const source of app.sources ?? []) {
			// Not awaited: a source may take its time to hang up, and it makes no work from here on.
			try {
				Promise.resolve(source.stop()).catch(failed);
			} catch (error) {
				failed(error);
			}
		}
		// The requests in flight first: a request queues its work before it answers. `server.stop()` waits for the
		// connections, so the handlers of a sender that hung up are awaited apart; their failures are not the stop's.
		const drain = async () => {
			let clean = true;
			for (const step of [
				() => server.stop(),
				() => Promise.allSettled(running),
				() => app.idle?.(),
			]) {
				try {
					await step();
				} catch (error) {
					failed(error);
					clean = false;
				}
			}
			return clean;
		};
		let giveUp: ReturnType<typeof setTimeout> | undefined;
		const drained = await Promise.race([
			drain(),
			new Promise<boolean>((resolve) => {
				giveUp = setTimeout(resolve, options.drainMs ?? DRAIN_MS, false);
			}),
		]);
		clearTimeout(giveUp);
		try {
			app.close?.();
		} catch (error) {
			failed(error);
		}
		app.log(drained ? { event: 'stopped', drained } : { event: 'stopped', level: 'warn', drained });
		if (first) throw first.error;
	};
	let stopping: Promise<void> | undefined;

	return {
		port,
		idle: async () => app.idle?.(),
		stop: () => (stopping ??= stop()),
	};
}

/** The process: signals, stray rejections, the exit code. Resolves once the service is up. */
export async function runProcess(start: () => Service | Promise<Service>): Promise<void> {
	const log = jsonLog();
	let service: Service | undefined;
	// A second signal gets the same stop, so it does not cut the drain.
	const shutdown = () => {
		if (service === undefined) process.exit(0);
		service.stop().then(
			() => process.exit(0),
			() => process.exit(1),
		);
	};
	// A rejection nobody awaits must not kill the process.
	process.on('unhandledRejection', (reason) =>
		log({ event: 'unhandled.rejection', level: 'error', ...failure(reason) }),
	);
	process.on('SIGTERM', shutdown);
	process.on('SIGINT', shutdown);
	try {
		service = await start();
	} catch (error) {
		// A config error names env vars and JSON paths, never values.
		process.stderr.write(`${error instanceof Error ? error.message : 'startup failed'}\n`);
		process.exit(1);
	}
}
