import { isRetryable, type QueueLog, retried, SerialQueue } from '@alxwlw/plane-kit/queue';
import { describe, expect, test } from 'bun:test';

type Entry = Parameters<QueueLog>[0];
const statusError = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });
/** A wrapped transport failure: isRetryable is duck-typed on a numeric status 0. */
const transportError = () => statusError(0);

function setup() {
	const logs: Entry[] = [];
	const sleeps: number[] = [];
	const queue = new SerialQueue({
		log: (e) => logs.push(e),
		sleep: async (ms) => {
			sleeps.push(ms);
			if (sleeps.length > 10) throw new Error('sleep storm');
		},
	});
	return { queue, logs, sleeps };
}

describe('SerialQueue', () => {
	test('задачи идут по одной и в порядке push', async () => {
		const { queue } = setup();
		const order: string[] = [];
		let active = 0;
		let maxActive = 0;
		for (const name of ['a', 'b', 'c']) {
			queue.push(name, async () => {
				active++;
				maxActive = Math.max(maxActive, active);
				await Promise.resolve();
				await Promise.resolve();
				order.push(name);
				active--;
			});
		}
		await queue.idle();
		expect(order).toEqual(['a', 'b', 'c']);
		expect(maxActive).toBe(1);
		expect(queue.size).toBe(0);
	});

	test('status 503 — повторы с задержками 1000, 5000, 30000, затем один job.dropped', async () => {
		const { queue, logs, sleeps } = setup();
		let calls = 0;
		queue.push('flaky', async () => {
			calls++;
			throw statusError(503);
		});
		await queue.idle();
		expect(calls).toBe(4);
		expect(sleeps).toEqual([1000, 5000, 30000]);
		expect(logs).toEqual([
			{ event: 'job.retry', level: 'warn', label: 'flaky', attempt: 1, error: 'HTTP 503' },
			{ event: 'job.retry', level: 'warn', label: 'flaky', attempt: 2, error: 'HTTP 503' },
			{ event: 'job.retry', level: 'warn', label: 'flaky', attempt: 3, error: 'HTTP 503' },
			{ event: 'job.dropped', level: 'error', label: 'flaky', attempt: 4, error: 'HTTP 503' },
		]);
	});

	test('the given delays are the ones the queue waits', async () => {
		const sleeps: number[] = [];
		const queue = new SerialQueue({
			log: () => {},
			delaysMs: [7],
			sleep: async (ms) => {
				sleeps.push(ms);
			},
		});
		queue.push('flaky', async () => {
			throw statusError(503);
		});
		await queue.idle();
		expect(sleeps).toEqual([7]);
	});

	test('status 404 — без повтора, job.dropped, следующая задача выполняется', async () => {
		const { queue, logs, sleeps } = setup();
		let bad = 0;
		let next = 0;
		queue.push('gone', async () => {
			bad++;
			throw statusError(404);
		});
		queue.push('after', async () => {
			next++;
		});
		await queue.idle();
		expect(bad).toBe(1);
		expect(next).toBe(1);
		expect(sleeps).toEqual([]);
		expect(logs).toEqual([
			{ event: 'job.dropped', level: 'error', label: 'gone', attempt: 1, error: 'HTTP 404' },
		]);
	});

	test('успех со второй попытки — один job.retry, без job.dropped', async () => {
		const { queue, logs, sleeps } = setup();
		let calls = 0;
		queue.push('once', async () => {
			calls++;
			if (calls === 1) throw statusError(429);
		});
		await queue.idle();
		expect(calls).toBe(2);
		expect(sleeps).toEqual([1000]);
		expect(logs).toEqual([
			{ event: 'job.retry', level: 'warn', label: 'once', attempt: 1, error: 'HTTP 429' },
		]);
	});

	test('без sleep — настоящая задержка по умолчанию: 503, затем успех — один job.retry, без job.dropped', async () => {
		const logs: Entry[] = [];
		const queue = new SerialQueue({ log: (e) => logs.push(e), delaysMs: [20] });
		let calls = 0;
		queue.push('real', async () => {
			calls++;
			if (calls === 1) throw statusError(503);
		});
		const t0 = Date.now();
		await queue.idle();
		expect(Date.now() - t0).toBeGreaterThanOrEqual(15);
		expect(calls).toBe(2);
		expect(logs).toEqual([
			{ event: 'job.retry', level: 'warn', label: 'real', attempt: 1, error: 'HTTP 503' },
		]);
	});

	test('log бросает на job.retry — следующая задача всё равно выполняется, idle резолвится', async () => {
		const queue = new SerialQueue({
			log: () => {
				throw new Error('log down');
			},
			sleep: async () => {},
		});
		let aCalls = 0;
		let bRan = false;
		queue.push('a', async () => {
			if (++aCalls === 1) throw statusError(503);
		});
		queue.push('b', async () => {
			bRan = true;
		});
		await queue.idle();
		expect(aCalls).toBe(2);
		expect(bRan).toBe(true);
		expect(queue.size).toBe(0);
	});

	test('log бросает на job.dropped — один вызов log, следующая задача выполняется, idle резолвится', async () => {
		let logCalls = 0;
		const queue = new SerialQueue({
			log: () => {
				logCalls++;
				throw new Error('log down');
			},
			sleep: async () => {},
		});
		let bRan = false;
		queue.push('a', async () => {
			throw statusError(404);
		});
		queue.push('b', async () => {
			bRan = true;
		});
		await queue.idle();
		expect(logCalls).toBe(1);
		expect(bRan).toBe(true);
		expect(queue.size).toBe(0);
	});

	test('враждебная ошибка и бросающий log — следующая задача выполняется', async () => {
		const queue = new SerialQueue({
			log: () => {
				throw new Error('log down');
			},
			sleep: async () => {},
		});
		let bRan = false;
		queue.push('a', async () => {
			throw Object.defineProperty(new Error('boom'), 'status', {
				get() {
					throw new Error('getter');
				},
			});
		});
		queue.push('b', async () => {
			bRan = true;
		});
		await queue.idle();
		expect(bRan).toBe(true);
		expect(queue.size).toBe(0);
	});

	describe('враждебная ошибка не обрывает drain', () => {
		async function run(thrown: () => unknown) {
			const unhandled: unknown[] = [];
			const onUnhandled = (reason: unknown) => unhandled.push(reason);
			process.on('unhandledRejection', onUnhandled);
			try {
				const { queue, logs } = setup();
				let bRan = false;
				queue.push('a', async () => {
					throw thrown();
				});
				queue.push('b', async () => {
					bRan = true;
				});
				await queue.idle();
				await new Promise((resolve) => setImmediate(resolve));
				return { bRan, size: queue.size, unhandled, logs };
			} finally {
				process.off('unhandledRejection', onUnhandled);
			}
		}

		test('Object.create(null)', async () => {
			const r = await run(() => Object.create(null));
			expect(r.bRan).toBe(true);
			expect(r.size).toBe(0);
			expect(r.unhandled).toEqual([]);
			expect(r.logs).toEqual([
				{ event: 'job.dropped', level: 'error', label: 'a', attempt: 1, error: 'unknown error' },
			]);
		});

		test('бросающий геттер status', async () => {
			const r = await run(() =>
				Object.defineProperty(new Error('boom'), 'status', {
					get() {
						throw new Error('getter');
					},
				}),
			);
			expect(r.bRan).toBe(true);
			expect(r.size).toBe(0);
			expect(r.unhandled).toEqual([]);
			expect(r.logs).toEqual([
				{ event: 'job.dropped', level: 'error', label: 'a', attempt: 1, error: 'getter' },
			]);
		});
	});

	test('счётчик попыток не переносится на следующую задачу', async () => {
		const { queue, logs } = setup();
		const calls = { a: 0, b: 0 };
		queue.push('a', async () => {
			if (++calls.a === 1) throw statusError(500);
		});
		queue.push('b', async () => {
			if (++calls.b === 1) throw statusError(500);
		});
		await queue.idle();
		expect(logs.map((l) => [l.label, l.attempt])).toEqual([
			['a', 1],
			['b', 1],
		]);
	});

	test('idle без задач разрешается сразу; push после idle снова запускает очередь', async () => {
		const { queue } = setup();
		await queue.idle();
		let ran = 0;
		queue.push('x', async () => {
			ran++;
		});
		await queue.idle();
		queue.push('y', async () => {
			ran++;
		});
		await queue.idle();
		expect(ran).toBe(2);
	});

	test('синхронный throw из задачи не ломает очередь', async () => {
		const { queue, logs } = setup();
		let ran = false;
		queue.push('sync', (() => {
			throw new Error('boom');
		}) as () => Promise<void>);
		queue.push('ok', async () => {
			ran = true;
		});
		await queue.idle();
		expect(ran).toBe(true);
		expect(logs).toEqual([
			{ event: 'job.dropped', level: 'error', label: 'sync', attempt: 1, error: 'boom' },
		]);
	});
});

describe('SerialQueue: размер и ожидание', () => {
	test('size считает выполняющуюся и ожидающие; idle не разрешается, пока задача идёт', async () => {
		const { queue } = setup();
		let release: () => void = () => {};
		queue.push('slow', () => new Promise<void>((resolve) => (release = resolve)));
		queue.push('next', async () => {});
		expect(queue.size).toBe(2);
		let idled = false;
		const waiting = queue.idle().then(() => (idled = true));
		await Promise.resolve();
		expect(idled).toBe(false);
		release();
		await waiting;
		expect(queue.size).toBe(0);
	});
});

describe('транспортный сбой (status 0)', () => {
	test('транспортный сбой (status 0) — повторяемая; status 401 — нет', () => {
		expect(isRetryable(transportError())).toBe(true);
		expect(isRetryable(statusError(401))).toBe(false);
	});

	test('задача бросает транспортный сбой (status 0) один раз, затем успех — выполнена дважды, задержка 1000', async () => {
		const { queue, logs, sleeps } = setup();
		let calls = 0;
		queue.push('blip', async () => {
			calls++;
			if (calls === 1) throw transportError();
		});
		await queue.idle();
		expect(calls).toBe(2);
		expect(sleeps).toEqual([1000]);
		expect(logs).toHaveLength(1);
		expect(logs[0]).toMatchObject({ event: 'job.retry', level: 'warn', label: 'blip', attempt: 1 });
	});
});

describe('isRetryable', () => {
	test('5xx, 429, TypeError, TimeoutError, AbortError — да', () => {
		expect(isRetryable(statusError(500))).toBe(true);
		expect(isRetryable(statusError(599))).toBe(true);
		expect(isRetryable(statusError(429))).toBe(true);
		expect(isRetryable(new TypeError('fetch failed'))).toBe(true);
		expect(isRetryable(new DOMException('t', 'TimeoutError'))).toBe(true);
		expect(isRetryable(new DOMException('a', 'AbortError'))).toBe(true);
	});

	test('4xx, обычная ошибка, не-объект — нет', () => {
		expect(isRetryable(statusError(499))).toBe(false);
		expect(isRetryable(statusError(400))).toBe(false);
		expect(isRetryable(new Error('x'))).toBe(false);
		expect(isRetryable('str')).toBe(false);
		expect(isRetryable(null)).toBe(false);
		expect(isRetryable(undefined)).toBe(false);
	});
});

describe('retried', () => {
	/** A job that fails with each of `failures` in turn, then answers. */
	function job(...failures: unknown[]) {
		const state = { calls: 0 };
		const sleeps: number[] = [];
		const run = async () => {
			const failure = failures[state.calls++];
			if (failure !== undefined) throw failure;
			return `answer of call ${state.calls}`;
		};
		const sleep = async (ms: number) => {
			sleeps.push(ms);
		};
		return { state, sleeps, run, sleep };
	}

	test('503, 429, status 0 and a timeout are repeated after 1, 5 and 30 seconds; the last one is thrown', async () => {
		const last = new DOMException('late', 'TimeoutError');
		const flaky = job(statusError(503), statusError(429), transportError(), last);
		await expect(retried(flaky.run, { sleep: flaky.sleep })).rejects.toBe(last);
		expect(flaky.state.calls).toBe(4);
		expect(flaky.sleeps).toEqual([1000, 5000, 30000]);
	});

	test('a 403 is thrown at once', async () => {
		const refused = statusError(403);
		const flaky = job(refused);
		await expect(retried(flaky.run, { sleep: flaky.sleep })).rejects.toBe(refused);
		expect(flaky.state.calls).toBe(1);
		expect(flaky.sleeps).toEqual([]);
	});

	test('the value of the call that succeeds is returned, and each repeat is told', async () => {
		const first = statusError(503);
		const second = statusError(500);
		const flaky = job(first, second);
		const told: unknown[] = [];
		const value = await retried(flaky.run, {
			sleep: flaky.sleep,
			onRetry: (error, attempt) => told.push([error, attempt]),
		});
		expect(value).toBe('answer of call 3');
		expect(flaky.sleeps).toEqual([1000, 5000]);
		expect(told).toEqual([
			[first, 1],
			[second, 2],
		]);
	});

	test('given delays replace the three default ones', async () => {
		const failure = statusError(503);
		const flaky = job(failure, failure);
		await expect(retried(flaky.run, { delaysMs: [7], sleep: flaky.sleep })).rejects.toBe(failure);
		expect(flaky.sleeps).toEqual([7]);
	});

	test('without a sleep it waits the delay', async () => {
		const flaky = job(statusError(503));
		const from = Date.now();
		expect(await retried(flaky.run, { delaysMs: [20] })).toBe('answer of call 2');
		expect(Date.now() - from).toBeGreaterThanOrEqual(15);
	});
});
