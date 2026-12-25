// What the notifier does with the thread of a work item: the known defects, failing until they are fixed.
import { describe, expect, test } from 'bun:test';

import { DiscordApiError } from '../src/discord/rest.ts';
import {
	agentMention,
	created,
	FORUM,
	ITEM,
	PROJECT,
	route,
	runAll,
	sent,
	setup,
} from './notify-world.ts';

/** A forum route with the work item already bound to the thread `t1`. */
function linked() {
	const w = setup([route(FORUM)]);
	w.store.putThread('initech', ITEM, FORUM, 't1', PROJECT);
	return w;
}
const refusal = (status: number, code: number | null) =>
	new DiscordApiError(status, 'POST', '/channels/:id', code);

describe('createNotifier: thread links', () => {
	test.failing('a thread linked by hand while the bot opens a post stays linked', async () => {
		const w = setup([route(FORUM)]);
		const create = w.discord.createForumPost.bind(w.discord);
		w.discord.createForumPost = async (...args) => {
			const made = await create(...args);
			w.store.putThread('initech', ITEM, FORUM, 'by-hand', PROJECT);
			return made;
		};
		await runAll(await w.notify(created()));
		expect(w.store.getThread('initech', ITEM, FORUM)).toBe('by-hand');
	});

	test.failing('a deleted thread is unbound even when Discord refuses the new post', async () => {
		const w = linked();
		w.discord.failures.set('sendMessage', refusal(404, 10003));
		w.discord.failures.set('createForumPost', refusal(403, 50013));
		const deliveries = await w.notify(created());
		await expect(runAll(deliveries)).rejects.toMatchObject({ status: 403, code: 50013 });
		expect(w.store.getThread('initech', ITEM, FORUM)).toBeNull();
	});

	test.failing('status 400 with code 10003 means a deleted thread here too', async () => {
		const w = linked();
		w.discord.failOnce.set('sendMessage', refusal(400, 10003));
		await runAll(await w.notify(created()));
		expect(w.discord.callsOf('createForumPost')).toHaveLength(1);
		expect(w.store.getThread('initech', ITEM, FORUM)).toBe('d1');
	});

	for (const code of [null, 10008])
		test.failing(
			`a 404 that does not name the channel keeps the thread and opens no second post (code ${code})`,
			async () => {
				const w = linked();
				w.discord.failOnce.set('sendMessage', refusal(404, code));
				const deliveries = await w.notify(created());
				await expect(runAll(deliveries)).rejects.toBeInstanceOf(DiscordApiError);
				expect(w.discord.callsOf('createForumPost')).toEqual([]);
				expect(w.store.getThread('initech', ITEM, FORUM)).toBe('t1');
			},
		);

	test.failing('a mention outside a comment is not left to the thread', async () => {
		const w = linked();
		await runAll(await w.notify(agentMention(null)));
		expect(sent(w.discord).map(([channel]) => channel)).toEqual(['t1']);
		expect(w.plane.activities.at(-1)?.body).toBe(`→ Discord: ${FORUM}`);
	});
});
