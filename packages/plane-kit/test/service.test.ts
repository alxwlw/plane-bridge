import type { LogEntry } from '@alxwlw/plane-kit/log';
import { SerialQueue } from '@alxwlw/plane-kit/queue';
import { afterEach, describe, expect, jest, spyOn, test } from 'bun:test';
import net from 'node:net';
import { dirname, join } from 'node:path';
import process from 'node:process';

import { type App, serve, type ServeOptions, type Service } from '../src/service.ts';

type Parts = Parameters<typeof serve>[0];

const running: Service[] = [];
const sockets: net.Socket[] = [];

afterEach(async () => {
	jest.useRealTimers();
	for (const socket of sockets.splice(0)) socket.destroy();
	// The stops of the failing-step tests reject by design.
	await Promise.all(running.splice(0).map((service) => service.stop().catch(() => {})));
});

/** A service on a free port; `lines` collects its log. */
function start(parts: Partial<Parts> = {}, options: ServeOptions = {}) {
	const lines: LogEntry[] = [];
	const service = serve(
		{
			fetch: () => new Response('app'),
			log: (entry) => lines.push(entry),
			port: 0,
			tenants: [],
			...parts,
		},
		{ listenPort: 0, ...options },
	);
	running.push(service);
	const url = (path: string) => `http://127.0.0.1:${service.port}${path}`;
	return { service, lines, url };
}

const gate = () => {
	const { promise, resolve } = Promise.withResolvers<void>();
	return { wait: promise, open: () => resolve() };
};

/** Lets settled promises and pending I/O run; not faked by `jest.useFakeTimers`. */
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

const newQueue = () => new SerialQueue({ log: () => {} });

/** A raw connection: `received` grows as the server writes, `closed` settles when it hangs up. */
async function connect(port: number) {
	const socket = net.connect(port, '127.0.0.1');
	sockets.push(socket);
	const state = { received: '', closed: false };
	const closed = new Promise<void>((resolve) => {
		socket.on('close', () => {
			state.closed = true;
			resolve();
		});
	});
	socket.on('data', (chunk) => (state.received += String(chunk)));
	socket.on('error', () => {});
	await new Promise<void>((resolve, reject) => {
		socket.once('connect', () => resolve());
		socket.once('error', reject);
	});
	/** Resolves when the answer holds `text` or the server has hung up. */
	const until = async (text: string) => {
		while (!state.received.includes(text) && !state.closed)
			await Promise.race([closed, new Promise((resolve) => socket.once('data', resolve))]);
	};
	return { socket, state, closed, until };
}

const stoppedLine = (lines: LogEntry[]) => lines.filter((line) => line.event === 'stopped');

describe('serve: start and requests', () => {
	test('starts in order', () => {
		const calls: string[] = [];
		const lines: LogEntry[] = [];
		const { service } = start(
			{
				log: (entry) => {
					calls.push(entry.event);
					lines.push(entry);
				},
				tenants: [{ id: 'acme' }],
				ticks: [
					{ name: 'warm', everyMs: 1_000, atStart: true, run: () => void calls.push('warm') },
					{ name: 'prune', everyMs: 2_000, run: () => void calls.push('prune') },
				],
				sources: [{ start: () => void calls.push('source started'), stop: () => {} }],
			},
			{
				every: (_tick, ms) => {
					calls.push(`every ${ms}`);
					return () => {};
				},
			},
		);
		expect(calls).toEqual(['listening', 'warm', 'every 1000', 'every 2000', 'source started']);
		expect(service.port).toBeGreaterThan(0);
		expect(lines).toEqual([{ event: 'listening', port: service.port, tenants: [{ id: 'acme' }] }]);
	});

	test('the server gets the port, the body limit, the idle timeout and no development mode', () => {
		const spy = spyOn(Bun, 'serve');
		try {
			const parts = { fetch: () => new Response(), log: () => {}, port: 0, tenants: [] };
			// No listenPort: the port of the app is used, 0 being a free one.
			running.push(serve(parts));
			start({ idleTimeoutS: 30 });
			start({ idleTimeoutS: 30 }, { idleTimeoutS: 2 });
			const given = spy.mock.calls.map(([options]) => options as { idleTimeout?: number });
			expect(given[0]).toMatchObject({
				port: 0,
				development: false,
				maxRequestBodySize: 8_388_608,
				idleTimeout: 10,
			});
			expect(given.map((options) => options.idleTimeout)).toEqual([10, 30, 2]);
		} finally {
			spy.mockRestore();
		}
	});

	test('/healthz is answered before the app', async () => {
		const asked: string[] = [];
		const { url } = start({
			fetch: (req) => {
				asked.push(new URL(req.url).pathname);
				return new Response('app');
			},
		});
		const get = await fetch(url('/healthz'));
		expect(get.status).toBe(200);
		expect(await get.text()).toBe('ok');
		expect(get.headers.get('content-type')).toBe('text/plain; charset=utf-8');
		expect((await fetch(url('/healthz'), { method: 'HEAD' })).status).toBe(200);
		const post = await fetch(url('/healthz'), { method: 'POST' });
		expect(post.status).toBe(405);
		expect(await post.text()).toBe('method not allowed');
		expect(asked).not.toContain('/healthz');
		// Only that path: its neighbours belong to the app.
		expect(await (await fetch(url('/healthz/deep'))).text()).toBe('app');
		expect(asked).toContain('/healthz/deep');
	});

	test('a throwing handler is a 500 without the message', async () => {
		const { url, lines } = start({
			fetch: (req) => {
				const error = new TypeError('secret-from-a-request');
				if (new URL(req.url).pathname === '/sync') throw error;
				return Promise.reject(error);
			},
		});
		for (const path of ['/sync', '/async']) {
			lines.length = 0;
			const res = await fetch(url(path));
			expect(res.status).toBe(500);
			expect(await res.text()).toBe('internal error');
			expect(lines).toEqual([
				{
					event: 'server.error',
					level: 'error',
					error: 'TypeError',
					at: expect.stringMatching(/^test\/service\.test\.ts:\d+$/),
				},
			]);
		}
	});

	/** Longer than any cut of a 1 s idle timeout: Bun sweeps every 4 s, so the cut comes within about 5 s. */
	const SLOW_MS = 6_500;

	test('an idle connection is cut, a long request is not', async () => {
		const { service } = start(
			{
				fetch: async (req) => {
					if (req.method === 'POST') return new Response(await req.text());
					await Bun.sleep(SLOW_MS);
					return new Response('slow answer');
				},
				longRequest: (req) => new URL(req.url).pathname === '/long',
			},
			{ idleTimeoutS: 1 },
		);
		const ask = async (path: string) => {
			const connection = await connect(service.port);
			connection.socket.write(`GET ${path} HTTP/1.1\r\nHost: x\r\n\r\n`);
			await connection.until('slow answer');
			return connection.state;
		};
		// The sender of the body hangs: the handler waits for it, the connection is idle.
		const stall = async () => {
			const connection = await connect(service.port);
			connection.socket.write('POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 10\r\n\r\n');
			await connection.closed;
			return connection.state;
		};
		const [long, short, stalled] = await Promise.all([ask('/long'), ask('/short'), stall()]);
		expect(long.received).toStartWith('HTTP/1.1 200');
		expect(long.received).toEndWith('slow answer');
		expect(short).toEqual({ received: '', closed: true });
		expect(stalled).toEqual({ received: '', closed: true });
	}, 10_000);

	test('after a long request the connection is under the timeout again', async () => {
		const { service } = start(
			{
				fetch: (req) => {
					if (new URL(req.url).pathname === '/throws') throw new TypeError('secret-from-a-request');
					return new Response('app');
				},
				longRequest: () => true,
			},
			{ idleTimeoutS: 1 },
		);
		const afterAnswer = async (path: string, answer: string) => {
			const connection = await connect(service.port);
			connection.socket.write(`GET ${path} HTTP/1.1\r\nHost: x\r\n\r\n`);
			await connection.until(answer);
			expect(connection.state).toMatchObject({ closed: false });
			connection.socket.write('GET / HTTP/1.1\r\n');
			// A connection left without a timeout is never closed: the test times out.
			await connection.closed;
		};
		await Promise.all([afterAnswer('/', 'app'), afterAnswer('/throws', 'internal error')]);
	}, 8_000);
});

describe('serve: ticks', () => {
	test('a tick runs every everyMs until the stop', async () => {
		jest.useFakeTimers();
		let runs = 0;
		const { service } = start({
			ticks: [{ name: 'prune', everyMs: 60_000, run: () => void runs++ }],
		});
		expect(runs).toBe(0);
		jest.advanceTimersByTime(59_999);
		expect(runs).toBe(0);
		jest.advanceTimersByTime(60_001);
		expect(runs).toBe(2);
		await service.stop();
		jest.advanceTimersByTime(600_000);
		expect(runs).toBe(2);
	});

	test('a failed tick is one line', async () => {
		let runs = 0;
		let fire = () => {};
		const { lines } = start(
			{
				ticks: [
					{
						name: 'watchdog',
						everyMs: 1_000,
						run: () => {
							runs++;
							if (runs === 1) throw new TypeError('secret-from-a-request');
							if (runs === 2) return Promise.reject(new RangeError('secret-from-a-request'));
							return undefined;
						},
					},
				],
			},
			{
				every: (tick) => {
					fire = tick;
					return () => {};
				},
			},
		);
		lines.length = 0;
		for (let i = 0; i < 3; i++) {
			fire();
			await turn();
		}
		const at = expect.stringMatching(/^test\/service\.test\.ts:\d+$/);
		expect(lines).toEqual([
			{ event: 'watchdog.failed', level: 'error', error: 'TypeError', at },
			{ event: 'watchdog.failed', level: 'error', error: 'RangeError', at },
		]);
		expect(runs).toBe(3);
	});

	test('a failed run at start is one line and the service starts', async () => {
		const { service, lines, url } = start({
			ticks: [
				{
					name: 'prune',
					everyMs: 60_000,
					atStart: true,
					run: () => {
						throw new TypeError('secret-from-a-request');
					},
				},
				{
					name: 'warm',
					everyMs: 60_000,
					atStart: true,
					run: () => Promise.reject(new RangeError('secret-from-a-request')),
				},
			],
		});
		await turn();
		expect(lines.map((line) => [line.event, line['error']])).toEqual([
			['listening', undefined],
			['prune.failed', 'TypeError'],
			['warm.failed', 'RangeError'],
		]);
		expect(service.port).toBeGreaterThan(0);
		expect((await fetch(url('/'))).status).toBe(200);
	});
});

describe('serve: stop', () => {
	test('waits for a request in flight and for the work it queued', async () => {
		const queue = newQueue();
		const entered = gate();
		const release = gate();
		const calls: string[] = [];
		const { service, url } = start({
			fetch: async () => {
				entered.open();
				await release.wait;
				queue.push('job', async () => {
					await turn();
					calls.push('job done');
				});
				return new Response('accepted');
			},
			idle: () => queue.idle(),
			close: () => void calls.push('close'),
		});
		const answer = fetch(url('/'));
		await entered.wait;
		let stopped = false;
		const stop = service.stop().then(() => (stopped = true));
		await Bun.sleep(20);
		expect({ stopped, calls }).toEqual({ stopped: false, calls: [] });
		release.open();
		await stop;
		expect(calls).toEqual(['job done', 'close']);
		expect((await answer).status).toBe(200);
	});

	test('waits for a request whose body is still arriving', async () => {
		const queue = newQueue();
		const entered = gate();
		const calls: string[] = [];
		const { service } = start({
			fetch: async (req) => {
				entered.open();
				const body = await req.text();
				queue.push('job', async () => void calls.push(`job ${body}`));
				return new Response('accepted');
			},
			idle: () => queue.idle(),
			close: () => void calls.push('close'),
		});
		const connection = await connect(service.port);
		connection.socket.write('POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 8\r\n\r\nhalf');
		await entered.wait;
		const stop = service.stop();
		await Bun.sleep(20);
		expect(calls).toEqual([]);
		connection.socket.write('full');
		await stop;
		expect(calls).toEqual(['job halffull', 'close']);
		await connection.until('accepted');
		expect(connection.state.received).toStartWith('HTTP/1.1 200');
	});

	/** A request whose handler waits on `release`, then queues a job; its sender hangs up. */
	const hungUp = async (fail = false) => {
		const queue = newQueue();
		const entered = gate();
		const release = gate();
		const calls: string[] = [];
		const { service, lines } = start({
			fetch: async () => {
				entered.open();
				await release.wait;
				queue.push('job', async () => {
					await turn();
					calls.push('job done');
				});
				if (fail) throw new TypeError('secret-from-a-request');
				return new Response('accepted');
			},
			idle: () => queue.idle(),
			close: () => void calls.push('close'),
		});
		const connection = await connect(service.port);
		connection.socket.write('GET / HTTP/1.1\r\nHost: x\r\n\r\n');
		await entered.wait;
		return { service, lines, calls, release, connection };
	};

	test.each(['before', 'after'])(
		'waits for a handler whose sender hung up %s the stop',
		async (when) => {
			const { service, lines, calls, release, connection } = await hungUp();
			if (when === 'before') {
				connection.socket.destroy();
				await Bun.sleep(20);
			}
			const stop = service.stop();
			connection.socket.destroy();
			await Bun.sleep(20);
			expect(calls).toEqual([]);
			release.open();
			await stop;
			expect(calls).toEqual(['job done', 'close']);
			expect(lines.at(-1)).toEqual({ event: 'stopped', drained: true });
		},
	);

	test('a handler that fails after its sender hung up does not fail the stop', async () => {
		const { service, lines, calls, release, connection } = await hungUp(true);
		connection.socket.destroy();
		await Bun.sleep(20);
		lines.length = 0;
		const stop = service.stop();
		await Bun.sleep(20);
		release.open();
		await expect(stop).resolves.toBeUndefined();
		expect(calls).toEqual(['job done', 'close']);
		// Bun does not call `error()` for a sender that is gone: no `server.error` either.
		expect(lines).toEqual([{ event: 'stopped', drained: true }]);
	});

	test('a handler that never ends is given up after drainMs', async () => {
		const entered = gate();
		let closed = 0;
		const { service, lines } = start(
			{
				fetch: () => {
					entered.open();
					return new Promise<Response>(() => {});
				},
				close: () => void closed++,
			},
			{ drainMs: 20 },
		);
		const connection = await connect(service.port);
		connection.socket.write('GET / HTTP/1.1\r\nHost: x\r\n\r\n');
		await entered.wait;
		connection.socket.destroy();
		await Bun.sleep(20);
		await service.stop();
		expect(closed).toBe(1);
		expect(lines.at(-1)).toEqual({ event: 'stopped', level: 'warn', drained: false });
	});

	test('a finished handler is not kept', async () => {
		const spy = spyOn(Promise, 'allSettled');
		try {
			const { service, url } = start({
				fetch: (req) => {
					if (new URL(req.url).pathname === '/throws') throw new TypeError('secret-from-a-request');
					return new Response('ok');
				},
			});
			await (await fetch(url('/'))).text();
			await (await fetch(url('/throws'))).text();
			await service.stop();
			// What the stop waits for: a server that runs for weeks must not collect its requests.
			expect(spy.mock.calls.map(([handlers]) => [...handlers])).toEqual([[]]);
		} finally {
			spy.mockRestore();
		}
	});

	test('stops in order', async () => {
		const entered = gate();
		const release = gate();
		const calls: string[] = [];
		const { service, lines, url } = start(
			{
				fetch: async () => {
					entered.open();
					await release.wait;
					calls.push('request done');
					return new Response('ok');
				},
				ticks: [{ name: 'prune', everyMs: 1_000, run: () => {} }],
				// A source that takes its time: nothing waits for it.
				sources: [
					{
						start: () => {},
						stop: () => {
							calls.push('source stopped');
							return new Promise<void>(() => {});
						},
					},
				],
				idle: async () => void calls.push('idle'),
				close: () => void calls.push('close'),
			},
			{ every: () => () => void calls.push('tick cancelled') },
		);
		const answer = fetch(url('/'));
		await entered.wait;
		const stop = service.stop();
		release.open();
		await stop;
		await answer;
		expect(calls).toEqual(['tick cancelled', 'source stopped', 'request done', 'idle', 'close']);
		expect(lines.at(-1)).toEqual({ event: 'stopped', drained: true });
	});

	test('refuses new connections at once', async () => {
		const release = gate();
		const { service } = start({ idle: () => release.wait });
		const stop = service.stop();
		await expect(connect(service.port)).rejects.toMatchObject({ code: 'ECONNREFUSED' });
		release.open();
		await stop;
	});

	test('gives up after drainMs', async () => {
		let closed = 0;
		const { service, lines } = start(
			{ idle: () => new Promise<void>(() => {}), close: () => void closed++ },
			{ drainMs: 20 },
		);
		await service.stop();
		expect(closed).toBe(1);
		expect(lines.at(-1)).toEqual({ event: 'stopped', level: 'warn', drained: false });
	});

	test('leaves no timer behind', async () => {
		jest.useFakeTimers();
		const { service } = start({ ticks: [{ name: 'prune', everyMs: 1_000, run: () => {} }] });
		expect(jest.getTimerCount()).toBe(1);
		await service.stop();
		expect(jest.getTimerCount()).toBe(0);
	});

	test('the limit is 8 s by default', async () => {
		jest.useFakeTimers();
		const { service } = start({ idle: () => new Promise<void>(() => {}) });
		let stopped = false;
		const stop = service.stop().then(() => (stopped = true));
		jest.advanceTimersByTime(7_999);
		await turn();
		expect(stopped).toBe(false);
		jest.advanceTimersByTime(1);
		await turn();
		expect(stopped).toBe(true);
		await stop;
	});

	test('a second stop joins the first', async () => {
		const release = gate();
		let closed = 0;
		const { service, lines } = start({ idle: () => release.wait, close: () => void closed++ });
		const first = service.stop();
		const second = service.stop();
		expect(second).toBe(first);
		release.open();
		await first;
		expect(service.stop()).toBe(first);
		expect(closed).toBe(1);
		expect(stoppedLine(lines)).toHaveLength(1);
	});

	test('idle is the idle of the app', async () => {
		const release = gate();
		const { service } = start({ idle: () => release.wait });
		let idle = false;
		const waiting = service.idle().then(() => (idle = true));
		await turn();
		expect(idle).toBe(false);
		release.open();
		await waiting;
		expect(idle).toBe(true);
	});

	const boom = new TypeError('secret-from-a-request');
	const failureLine = {
		event: 'stop.failed',
		level: 'error',
		error: 'TypeError',
		at: expect.stringMatching(/^test\/service\.test\.ts:\d+$/),
	} as const;
	const throwing = () => {
		throw boom;
	};
	const rejecting = () => Promise.reject(boom);
	const source = (stop: () => void | Promise<void>): App['sources'] => [{ start: () => {}, stop }];

	test.each([
		['a source that throws', { sources: source(throwing) }, true],
		['a source that rejects', { sources: source(rejecting) }, true],
		['an idle that throws', { idle: throwing }, false],
		['an idle that rejects', { idle: rejecting }, false],
		['a close that throws', { close: throwing }, true],
	])('a failed step does not skip the rest: %s', async (_name, parts, drained) => {
		let closed = 0;
		const { service, lines } = start({ close: () => void closed++, ...parts });
		lines.length = 0;
		await expect(service.stop()).rejects.toBe(boom);
		if (!('close' in parts)) expect(closed).toBe(1);
		expect(lines).toEqual([
			failureLine,
			drained
				? { event: 'stopped', drained: true }
				: { event: 'stopped', level: 'warn', drained: false },
		]);
	});

	test('every failed step has its line and the first error is the one rejected', async () => {
		const later = new RangeError('secret-from-a-request');
		const { service, lines } = start({
			sources: source(throwing),
			close: () => {
				throw later;
			},
		});
		lines.length = 0;
		await expect(service.stop()).rejects.toBe(boom);
		expect(lines.map((line) => [line.event, line['error']])).toEqual([
			['stop.failed', 'TypeError'],
			['stop.failed', 'RangeError'],
			['stopped', undefined],
		]);
	});

	test('a source that throws does not leave the next one running', async () => {
		let stopped = 0;
		const { service } = start({
			sources: [
				{ start: () => {}, stop: throwing },
				{ start: () => {}, stop: () => void stopped++ },
			],
		});
		await expect(service.stop()).rejects.toBe(boom);
		expect(stopped).toBe(1);
	});

	test('a source that rejects after the stop is logged and changes nothing', async () => {
		const late = Promise.withResolvers<void>();
		const { service, lines } = start({ sources: source(() => late.promise) });
		lines.length = 0;
		const stop = service.stop();
		await stop;
		late.reject(boom);
		await turn();
		await expect(stop).resolves.toBeUndefined();
		expect(lines).toEqual([{ event: 'stopped', drained: true }, failureLine]);
	});
});

/** The process of service-process.ts: its two streams, read as they come. */
function spawn(mode: string) {
	const child = Bun.spawn([process.execPath, join('test', 'service-process.ts')], {
		cwd: dirname(import.meta.dir),
		env: { ...process.env, MODE: mode },
		// Held open by this process: the child ends itself when the pipe does.
		stdin: 'pipe',
		stdout: 'pipe',
		stderr: 'pipe',
	});
	const read = (stream: ReadableStream<Uint8Array>) => {
		const state = { text: '' };
		const waiting = new Set<() => void>();
		const decoder = new TextDecoder();
		const done = (async () => {
			for await (const chunk of stream) {
				state.text += decoder.decode(chunk, { stream: true });
				for (const wake of waiting) wake();
			}
		})();
		/** Resolves once `mark` has been written. */
		const until = async (mark: string) => {
			while (!state.text.includes(mark)) {
				const { promise, resolve } = Promise.withResolvers<void>();
				waiting.add(resolve);
				await promise;
				waiting.delete(resolve);
			}
		};
		return { state, until, done };
	};
	const out = read(child.stdout);
	const err = read(child.stderr);
	const exit = async () => {
		const code = await child.exited;
		await Promise.all([out.done, err.done]);
		return { code, out: out.state.text, err: err.state.text };
	};
	const lines = () =>
		out.state.text
			.split('\n')
			.filter(Boolean)
			.map((line) => JSON.parse(line) as Record<string, unknown>);
	return { child, out, err, exit, lines };
}

const events = (out: string) =>
	out
		.split('\n')
		.filter(Boolean)
		.map((line) => (JSON.parse(line) as { event: string }).event);

describe('runProcess', () => {
	const children: Array<ReturnType<typeof spawn>> = [];
	const run = (mode: string) => {
		const started = spawn(mode);
		children.push(started);
		return started;
	};
	afterEach(() => {
		for (const { child } of children.splice(0)) child.kill('SIGKILL');
	});

	test.each(['SIGTERM', 'SIGINT'] as const)('%s stops the service and exits 0', async (signal) => {
		const service = run('plain');
		await service.out.until('listening');
		service.child.kill(signal);
		const { code, out } = await service.exit();
		expect(code).toBe(0);
		expect(events(out)).toEqual(['listening', 'stopped']);
	});

	test('a second signal does not cut the drain', async () => {
		const service = run('slow');
		await service.out.until('listening');
		service.child.kill('SIGTERM');
		await service.err.until('stopping');
		service.child.kill('SIGTERM');
		const { code, out } = await service.exit();
		expect(code).toBe(0);
		expect(out).toContain('"drained":true');
		expect(events(out)).toEqual(['listening', 'stopped']);
	});

	test('a failed stop exits 1', async () => {
		const service = run('close-throws');
		await service.out.until('listening');
		service.child.kill('SIGTERM');
		const { code, out } = await service.exit();
		expect(code).toBe(1);
		expect(events(out)).toEqual(['listening', 'stop.failed', 'stopped']);
	});

	test('a stray rejection is one line and the process lives', async () => {
		const service = run('reject');
		await service.out.until('unhandled.rejection');
		const [listening, rejection] = service.lines();
		expect(rejection).toEqual({
			ts: expect.any(String),
			event: 'unhandled.rejection',
			level: 'error',
			error: 'TypeError',
			at: expect.stringMatching(/^test\/service-process\.ts:\d+$/),
		});
		expect((await fetch(`http://127.0.0.1:${String(listening?.['port'])}/healthz`)).status).toBe(
			200,
		);
		expect(service.out.state.text).not.toContain('secret');
		expect(service.err.state.text).not.toContain('secret');
	});

	test.each([
		['start-throws', 'PORT is missing\n'],
		['start-rejects', 'PORT is missing\n'],
		['start-throws-a-string', 'startup failed\n'],
	])('a failed start prints its message and exits 1: %s', async (mode, printed) => {
		expect(await run(mode).exit()).toEqual({ code: 1, out: '', err: printed });
	});

	test('a signal before the service is up exits 0', async () => {
		const service = run('hang');
		await service.err.until('starting');
		service.child.kill('SIGTERM');
		expect(await service.exit()).toEqual({ code: 0, out: '', err: 'starting\n' });
	});
});
