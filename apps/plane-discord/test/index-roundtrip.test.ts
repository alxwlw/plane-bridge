// Plane → Discord → Plane on the assembled service: what the bot writes on one side does not come back to it.
import { afterEach, describe, expect, test } from 'bun:test';

import type { GatewayMessage } from '../src/discord/gateway.ts';
import { chatInputPayload } from './discord-harness.ts';
import { ask, CHANNEL, GUILD, post, running, signed, start, type world } from './index-world.ts';

const THREAD = '777777777777777771';

afterEach(async () => {
	for (const service of running.splice(0)) await service.stop();
});

/** A service whose thread is bound to LAB-7 by the real `/plane-link`. */
async function linked() {
	const s = start();
	const res = await ask(
		s.url(''),
		chatInputPayload({
			id: '900000000000000001',
			guildId: GUILD,
			name: 'plane-link',
			channel: { id: THREAD, type: 11, parent_id: CHANNEL },
			options: [{ name: 'key', type: 3, value: 'LAB-7' }],
		}),
	);
	expect(res.body).toEqual({ type: 5 });
	await s.service.idle();
	expect(s.w.entries().find((e) => e.event === 'ix.done')).toMatchObject({ result: 'linked' });
	return s;
}

const message = (over: Partial<GatewayMessage>): GatewayMessage => ({
	id: '888888888888888881',
	channelId: THREAD,
	guildId: GUILD,
	type: 0,
	content: 'from Discord',
	author: { id: '555555555555555551', name: 'mira', bot: false },
	webhookId: null,
	applicationId: null,
	attachments: [],
	mentions: [],
	...over,
});

const commentPosts = (w: ReturnType<typeof world>) =>
	w.planeRequests.filter((r) => r.method === 'POST' && r.path.endsWith('/comments/'));

/** The captured comment delivery, on the work item of the bound thread. */
const commentDelivery = (id: string, html: string, actorId?: string) =>
	signed('plane-app-comment-mentions', (b) => {
		b.data.id = id;
		b.data.issue = 'w1';
		b.data.comment_html = html;
		if (actorId !== undefined) b.activity.actor.id = actorId;
	});

describe('round trip: Plane → Discord → Plane', () => {
	test('a Plane comment is posted into the thread and its echo does not come back', async () => {
		const { w, service, url } = await linked();
		const executed: Array<{ path: string; threadId: string | null; content: string }> = [];
		const echo = (id: string, webhookId: string, content: string) =>
			w.gateways[0]!.opts.onMessage(
				message({
					id,
					content,
					webhookId,
					author: { id: webhookId, name: 'User5', bot: true },
				}),
			);
		w.behaviour.onExecute = (call) => {
			executed.push(call);
			echo('888888888888888882', 'wh-new', call.content);
		};

		const res = await post(
			url(''),
			commentDelivery('00000000-0000-4000-8000-000000000010', '<p>from Plane</p>'),
		);
		expect(res.status).toBe(200);
		await service.idle();

		expect(executed).toEqual([
			{ path: '/webhooks/wh-new/tok-new', threadId: THREAD, content: 'from Plane' },
		]);
		expect(commentPosts(w)).toHaveLength(0);
		const events = w.entries().map((e) => e.event);
		expect(events).not.toContain('sync.done');
		expect(events).not.toContain('job.dropped');

		// Control: the same message from a webhook that is not ours does become a comment.
		echo('888888888888888883', 'wh-other', 'from Plane');
		await service.idle();
		expect(commentPosts(w)).toHaveLength(1);
	});

	test('a message from the thread becomes a comment and its Plane webhook does not come back', async () => {
		const { w, service, url } = await linked();
		const executed: string[] = [];
		w.behaviour.onExecute = (call) => void executed.push(call.content);

		w.gateways[0]!.opts.onMessage(message({}));
		await service.idle();
		expect(commentPosts(w)).toHaveLength(1);
		const sent = JSON.parse(commentPosts(w)[0]!.body) as {
			comment_html: string;
			external_id: string;
		};
		expect(sent.external_id).toBe('w1:888888888888888881');

		await post(
			url(''),
			commentDelivery('00000000-0000-4000-8000-0000000000c1', sent.comment_html, 'bot-1'),
		);
		await service.idle();
		expect(executed).toEqual([]);
		expect(w.entries().filter((e) => e.event === 'notify.skip')).toMatchObject([{ reason: 'own' }]);

		// Control: the same comment by a person is posted into the thread.
		await post(url(''), commentDelivery('00000000-0000-4000-8000-0000000000c2', sent.comment_html));
		await service.idle();
		expect(executed).toHaveLength(1);
		expect(executed[0]).toContain('from Discord');
	});
});

describe('a work item transferred to another project', () => {
	test('the assembled service records it for the bound thread and posts nothing', async () => {
		const { w, service, url } = await linked();
		const before = w.discord.length;

		await post(
			url(''),
			signed('plane-app-workitem-created', (b) => {
				b.action = 'transferred';
				b.data = { id: 'w1', project: '00000000-0000-4000-8000-000000000012' };
				delete b.activity;
			}),
		);
		await service.idle();

		expect(w.entries().filter((e) => e.event === 'thread.moved')).toMatchObject([
			{ tenant: 'acme', item: 'w1', threads: 1 },
		]);
		expect(w.entries().filter((e) => e.event === 'job.dropped')).toEqual([]);
		expect(w.discord).toHaveLength(before);
	});
});
