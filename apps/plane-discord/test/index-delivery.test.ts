// The assembled service when Discord does the work and its answer is lost: the queue's retry posts nothing twice.
import { afterEach, describe, expect, test } from 'bun:test';

import { chatInputPayload } from './discord-harness.ts';
import {
	ask,
	CHANNEL,
	delivery,
	GUILD,
	humanState,
	messages,
	post,
	running,
	signed,
	snowflake,
	start,
	world,
} from './index-world.ts';

const THREAD = '777777777777777771';
const ITEM = '00000000-0000-4000-8000-000000000021';
// The world's clock starts ahead of the system one. Set it years back: a service that dated its attempt by the system
// clock would then take what it has just made for something older.
const YEARS_MS = 100_000_000_000;

afterEach(async () => {
	for (const service of running.splice(0)) await service.stop();
});

function backdated() {
	const w = world();
	w.advance(-YEARS_MS);
	return w;
}

const of = (w: ReturnType<typeof world>, event: string) =>
	w.entries().filter((e) => e.event === event);
const calls = (w: ReturnType<typeof world>, method: string, path: string) =>
	w.discord.filter((c) => c.method === method && c.path === path);

describe('startService: a lost answer', () => {
	test('a forum post whose answer was lost is made once and keeps the item', async () => {
		const { w, service, url } = start(backdated());
		w.behaviour.channelType = 15;
		w.behaviour.loseAnswer = true;

		await post(url(''), delivery(ITEM));
		await service.idle();
		await post(
			url(''),
			signed('plane-app-workitem-state-done', (b) => {
				humanState(b);
				b.data.id = ITEM;
			}),
		);
		await service.idle();

		expect(calls(w, 'POST', `/channels/${CHANNEL}/threads`)).toHaveLength(1);
		expect(calls(w, 'GET', `/guilds/${GUILD}/threads/active`)).toHaveLength(1);
		const thread = w.threads[0]!.id;
		const closed = messages(w, thread);
		expect(closed).toHaveLength(1);
		expect(closed[0]!.body?.content).toContain('Задача закрыта');
		expect(of(w, 'job.retry')).toHaveLength(1);
		expect(of(w, 'notify.post_dup_skipped')).toMatchObject([{ thread }]);
		expect(of(w, 'job.dropped')).toEqual([]);
	}, 10_000);

	test('a comment whose answer was lost is posted into the thread once', async () => {
		const { w, service, url } = start(backdated());
		await ask(
			url(''),
			chatInputPayload({
				id: '900000000000000001',
				guildId: GUILD,
				name: 'plane-link',
				channel: { id: THREAD, type: 11, parent_id: CHANNEL },
				options: [{ name: 'key', type: 3, value: 'LAB-7' }],
			}),
		);
		await service.idle();
		expect(of(w, 'ix.done')).toMatchObject([{ result: 'linked' }]);
		// The webhook takes the first post, and the thread shows it, but the answer never arrives.
		w.behaviour.onExecute = ({ content }) => {
			w.behaviour.onExecute = null;
			w.behaviour.history = [{ id: snowflake(w.options.now()), webhook_id: 'wh-new', content }];
			throw new TypeError('network down');
		};

		await post(
			url(''),
			signed('plane-app-comment-mentions', (b) => {
				b.data.id = '00000000-0000-4000-8000-000000000022';
				b.data.issue = 'w1';
				b.data.comment_html = '<p>from Plane</p>';
			}),
		);
		await service.idle();

		expect(calls(w, 'POST', '/webhooks/wh-new/tok-new')).toHaveLength(1);
		expect(of(w, 'job.retry')).toHaveLength(1);
		expect(of(w, 'notify.thread_dup_skipped')).toMatchObject([{ thread: THREAD }]);
		expect(of(w, 'job.dropped')).toEqual([]);
	}, 10_000);
});
