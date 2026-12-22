import { describe, expect, test } from 'bun:test';

import { deferredWork } from '../src/discord/deferred.ts';

/** Whether `waiting` has settled once every microtask already queued has run; the deferral timers have not. */
async function settled(waiting: Promise<void>): Promise<boolean> {
	let over = false;
	void waiting.then(() => (over = true));
	for (let i = 0; i < 20; i++) await Promise.resolve();
	return over;
}

describe('deferredWork', () => {
	test('работа стартует после ответа, не раньше', async () => {
		const { defer, idle } = deferredWork();
		const order: string[] = [];
		// What an interaction handler does: work is deferred, then the answer is handed up a chain of awaits.
		const answer = async () => {
			defer(async () => void order.push('work'));
			queueMicrotask(() => order.push('microtask'));
			return 'answer';
		};
		const respond = async () => await answer();
		await respond();
		order.push('answered');
		await idle();
		expect(order).toEqual(['microtask', 'answered', 'work']);
	});

	test('idle ждёт начатую и ещё не начатую работу', async () => {
		const { defer, idle } = deferredWork();
		const started = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		defer(async () => {
			started.resolve();
			await gate.promise;
		});
		// Asked before the work has started, then again while it runs.
		const early = idle();
		expect(await settled(early)).toBe(false);
		await started.promise;
		const late = idle();
		expect(await settled(late)).toBe(false);
		gate.resolve();
		await Promise.all([early, late]);
	});

	test('упавшая работа не отклоняет idle и не мешает второй', async () => {
		const { defer, idle } = deferredWork();
		let second = false;
		defer(async () => {
			throw new Error('boom');
		});
		defer(async () => {
			await Bun.sleep(20);
			second = true;
		});
		await idle();
		expect(second).toBe(true);
	});

	test('работа, поставленная из работы, тоже ожидается', async () => {
		const { defer, idle } = deferredWork();
		const done: string[] = [];
		defer(async () => {
			defer(async () => void done.push('inner'));
			done.push('outer');
		});
		await idle();
		expect(done).toEqual(['outer', 'inner']);
	});

	test('работы нет — idle завершён сразу', async () => {
		const { defer, idle } = deferredWork();
		expect(await settled(idle())).toBe(true);
		defer(async () => {});
		await idle();
		// A finished work is not kept.
		expect(await settled(idle())).toBe(true);
	});
});
