import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createApp } from '../src/index.ts';
import type { FiledRequest } from '../src/intake-requests.ts';
import { Store } from '../src/store.ts';
import { configOf } from './config-fixture.ts';

const DAY = 24 * 60 * 60_000;

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const request = (workItemId: string, over: Partial<FiledRequest> = {}): FiledRequest => ({
	tenant: 'acme',
	workItemId,
	projectId: `project-of-${workItemId}`,
	channelId: `channel-of-${workItemId}`,
	messageId: `message-of-${workItemId}`,
	...over,
});

const ids = (rows: FiledRequest[]) => rows.map((r) => r.workItemId);

describe('intake_requests', () => {
	test('a filed request is read back with every field', () => {
		const { intakeRequests } = new Store(':memory:');
		intakeRequests.file(request('a'), 10);
		expect(intakeRequests.due('acme', 5)).toEqual([request('a')]);
	});

	test('filing again leaves the request as it was, its time included', () => {
		const { intakeRequests } = new Store(':memory:');
		intakeRequests.file(request('b'), 20);
		intakeRequests.file(request('a'), 10);
		intakeRequests.file(request('a', { channelId: 'another' }), 30);
		expect(intakeRequests.due('acme', 5)).toEqual([request('a'), request('b')]);
	});

	test('due: the never asked first, then those asked about longest ago, up to the limit', () => {
		const { intakeRequests } = new Store(':memory:');
		for (const [i, id] of ['a', 'b', 'c', 'd'].entries()) intakeRequests.file(request(id), i);
		intakeRequests.asked(request('a'), 200);
		intakeRequests.asked(request('b'), 100);
		expect(ids(intakeRequests.due('acme', 10))).toEqual(['c', 'd', 'b', 'a']);
		expect(ids(intakeRequests.due('acme', 3))).toEqual(['c', 'd', 'b']);
		intakeRequests.asked(request('c'), 300);
		expect(ids(intakeRequests.due('acme', 10))).toEqual(['d', 'b', 'a', 'c']);
	});

	test('a tenant sees and touches its own requests only', () => {
		const { intakeRequests } = new Store(':memory:');
		const theirs = request('a', { tenant: 'other', channelId: 'theirs' });
		intakeRequests.file(request('a'), 1);
		intakeRequests.file(theirs, 2);
		intakeRequests.file(request('b'), 3);
		intakeRequests.asked(theirs, 100);
		expect(ids(intakeRequests.due('acme', 10))).toEqual(['a', 'b']);
		intakeRequests.close(theirs);
		expect(intakeRequests.due('other', 10)).toEqual([]);
		expect(ids(intakeRequests.due('acme', 10))).toEqual(['a', 'b']);
	});

	test('close drops that request alone', () => {
		const { intakeRequests } = new Store(':memory:');
		intakeRequests.file(request('a'), 1);
		intakeRequests.file(request('b'), 2);
		intakeRequests.close(request('a'));
		expect(ids(intakeRequests.due('acme', 10))).toEqual(['b']);
	});

	test('prune keeps a request filed 90 days ago and drops one a millisecond older', () => {
		const { intakeRequests } = new Store(':memory:');
		intakeRequests.file(request('old'), 999);
		intakeRequests.file(request('edge'), 1000);
		// Asking about a request does not make it younger.
		intakeRequests.asked(request('old'), 90 * DAY);
		intakeRequests.prune(90 * DAY + 1000);
		expect(ids(intakeRequests.due('acme', 10))).toEqual(['edge']);
	});

	test('another store on the same file sees the requests', () => {
		const dir = mkdtempSync(join(tmpdir(), 'intake-'));
		dirs.push(dir);
		const path = join(dir, 'state.db');
		const first = new Store(path);
		first.intakeRequests.file(request('a'), 1);
		first.close();
		const second = new Store(path);
		expect(second.intakeRequests.due('acme', 10)).toEqual([request('a')]);
		second.close();
	});

	test('the prune tick of the service drops the old requests', async () => {
		const store = new Store(':memory:');
		store.intakeRequests.file(request('old'), 0);
		store.intakeRequests.file(request('young'), 50 * DAY);
		const app = createApp(configOf(), {
			store,
			log: () => {},
			now: () => 100 * DAY,
			gateway: () => ({ start: () => {}, stop: async () => {} }),
		});
		await app.ticks!.find((tick) => tick.name === 'prune')!.run();
		expect(ids(store.intakeRequests.due('acme', 10))).toEqual(['young']);
	});
});
