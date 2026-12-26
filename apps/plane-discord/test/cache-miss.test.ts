// Lookups against a filled cache, after Plane has got something new: the runtime asks again.
import { describe, expect, test } from 'bun:test';

import { chatInputPayload } from './discord-harness.ts';
import {
	GUILD,
	MAPPED,
	P_LAB,
	setup as interactions,
	THREAD,
	type World,
} from './interactions-world.ts';
import {
	agentMention,
	bindThread,
	CAROL,
	comment,
	created,
	FORUM,
	ID,
	ITEM,
	mentionTag,
	PROJECT,
	runAll,
	sent,
	setup as notifier,
	TEXT,
	route,
} from './notify-world.ts';
import { addProjects, type FakePlane, setMembers } from './fake-plane.ts';

const P_NEW = '00000000-0000-4000-8000-0000000000a4';
const DAVE = ID(14);
const EVE = ID(15);
const NOTIFY_THREAD = '140000000000000001';

const member = (id: string, displayName: string) => ({ id, displayName, avatarUrl: null });

const slash = (w: World, name: string, key: string, channel?: Record<string, unknown>) =>
	w.ask(
		chatInputPayload({
			id: w.ids.next(),
			guildId: GUILD,
			name,
			channel,
			options: [{ name: 'key', type: 3, value: key }],
		}),
	);

/** A work item in a state of its project; a second call with the same id replaces it. */
const seedItem = (
	plane: FakePlane,
	id: string,
	project: string,
	number: number,
	assignees: string[] = [],
) =>
	plane.server.addItem({
		id,
		project,
		sequence_id: number,
		name: 'Починить вход',
		assignees,
	});

describe('what appeared in Plane after the cache was filled', () => {
	test('/plane-link names the item of a new project that holds the thread', async () => {
		const w = await interactions();
		addProjects(w.plane, [{ id: P_NEW, identifier: 'NEW', name: 'New', archived: false }]);
		w.plane.server.addState({ id: 's-new', project: P_NEW, name: 'Todo', group: 'unstarted' });
		seedItem(w.plane, 'w40', P_LAB, 40);
		seedItem(w.plane, 'new1', P_NEW, 1);
		w.links.bind({
			tenant: 'initech',
			workItemId: 'new1',
			channelId: MAPPED,
			threadId: THREAD,
			projectId: P_NEW,
		});
		w.advance(30_000);
		await slash(w, 'plane-link', 'LAB-40', { id: THREAD, type: 11, parent_id: MAPPED });
		await w.settle();
		expect(w.discord.callsOf('followup')).toEqual([
			['tok-900000000000000001', { content: 'Тред уже привязан к NEW-1.', ephemeral: true }],
		]);
	});

	test('a new member is named in a channel message', async () => {
		const w = notifier([route(TEXT)]);
		await runAll(await w.notify(created({}, CAROL)));
		w.plane.server.addMember({ id: DAVE, display_name: 'Dave' });
		await runAll(await w.notify({ ...created({}, DAVE), eventKey: 'issue.created:y' }));
		const content = sent(w.discord)[1]?.[1].content;
		expect(content).toContain('Dave');
		expect(content).not.toContain('кто-то');
	});

	test('a failed reload costs only the event of the unknown person', async () => {
		const w = notifier([route(TEXT)]);
		await runAll(await w.notify(created({}, CAROL)));
		w.plane.listMembers = () => Promise.reject(new Error('members down'));
		await expect(w.notify({ ...created({}, DAVE), eventKey: 'issue.created:y' })).rejects.toThrow(
			'members down',
		);
		await runAll(await w.notify({ ...created({}, CAROL), eventKey: 'issue.created:z' }));
		expect(sent(w.discord)).toHaveLength(2);
		expect(sent(w.discord)[1]?.[1].content).toContain('Carol');
	});

	test('a new member is named in a thread comment', async () => {
		const w = notifier([route(FORUM)]);
		bindThread(w.links, FORUM, NOTIFY_THREAD);
		await runAll(await w.notify(comment('<p>раз</p>', CAROL)));
		for (const { id, displayName } of [member(DAVE, 'Dave'), member(EVE, 'Eve')])
			w.plane.server.addMember({ id, display_name: displayName });
		await runAll(
			await w.notify({ ...comment(`<p>${mentionTag(EVE)}</p>`, DAVE), eventKey: 'comment:c2' }),
		);
		expect(w.discord.callsOf('executeWebhook')[1]?.[3]).toEqual({
			content: '@Eve',
			username: 'Dave',
		});
	});

	test('a new member who mentions the bot in a comment is named', async () => {
		const w = notifier([route(TEXT)]);
		await runAll(await w.notify(created({}, CAROL)));
		w.plane.server.addMember({ id: DAVE, display_name: 'Dave' });
		w.plane.server.addComment({
			id: ID(200),
			issue: ITEM,
			actor: DAVE,
			comment_html: '<p>Привет</p>',
		});
		await runAll(await w.notify(agentMention()));
		expect(sent(w.discord)[1]?.[1].content).toContain('Упомянули бота · Dave\n');
	});

	test('/plane names a new assignee', async () => {
		const w = await interactions();
		setMembers(w.plane, member('plane-user-2', 'Мира'));
		seedItem(w.plane, 'w40', P_LAB, 40, ['plane-user-2']);
		await slash(w, 'plane', 'LAB-40');
		await w.settle();
		w.plane.server.addMember({ id: 'plane-user-3', display_name: 'Дана' });
		seedItem(w.plane, 'w40', P_LAB, 40, ['plane-user-3']);
		await slash(w, 'plane', 'LAB-40');
		await w.settle();
		const [, reply] = w.discord.callsOf('editOriginal')[1] as [
			string,
			{ embeds: { fields: { value: string }[] }[] },
		];
		expect(reply.embeds[0]?.fields[1]?.value).toBe('Дана');
	});
});
