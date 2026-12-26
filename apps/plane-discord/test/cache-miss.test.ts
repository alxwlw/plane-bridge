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

const item = (id: string, projectId: string, sequenceId: number, assignees: string[] = []) => ({
	id,
	projectId,
	sequenceId,
	name: 'Починить вход',
	stateId: '',
	assignees,
	priority: 'none',
	descriptionHtml: null,
});

describe('what appeared in Plane after the cache was filled', () => {
	test('/plane-link names the item of a new project that holds the thread', async () => {
		const w = await interactions();
		w.plane.projects = [
			...w.plane.projects,
			{ id: P_NEW, identifier: 'NEW', name: 'New', archived: false },
		];
		w.plane.items.set('w40', item('w40', P_LAB, 40));
		w.plane.items.set('new1', item('new1', P_NEW, 1));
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
		w.plane.members = [...w.plane.members, member(DAVE, 'Dave')];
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
		w.plane.members = [...w.plane.members, member(DAVE, 'Dave'), member(EVE, 'Eve')];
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
		w.plane.members = [...w.plane.members, member(DAVE, 'Dave')];
		w.plane.comments.push({
			id: ID(200),
			html: '<p>Привет</p>',
			actorId: DAVE,
			externalSource: null,
			externalId: null,
			projectId: PROJECT,
			workItemId: ITEM,
		});
		await runAll(await w.notify(agentMention()));
		expect(sent(w.discord)[1]?.[1].content).toContain('Упомянули бота · Dave\n');
	});

	test('/plane names a new assignee', async () => {
		const w = await interactions();
		w.plane.members = [member('plane-user-2', 'Мира')];
		w.plane.items.set('w40', item('w40', P_LAB, 40, ['plane-user-2']));
		await slash(w, 'plane', 'LAB-40');
		await w.settle();
		w.plane.members = [...w.plane.members, member('plane-user-3', 'Дана')];
		w.plane.items.set('w40', item('w40', P_LAB, 40, ['plane-user-3']));
		await slash(w, 'plane', 'LAB-40');
		await w.settle();
		const [, reply] = w.discord.callsOf('editOriginal')[1] as [
			string,
			{ embeds: { fields: { value: string }[] }[] },
		];
		expect(reply.embeds[0]?.fields[1]?.value).toBe('Дана');
	});
});
