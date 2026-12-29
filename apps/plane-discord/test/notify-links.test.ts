// What the notifier decides about the thread of a work item and about its own changes: a mention made outside a
// comment goes into the thread, and the bot's own change is skipped.
import { describe, expect, test } from 'bun:test';

import {
	agentMention,
	BOB,
	BOT,
	comment,
	created,
	FORUM,
	ID,
	ITEM,
	mentionHtml,
	OTHER_PROJECT,
	PROJECT,
	route,
	runAll,
	S_DONE,
	S_STARTED,
	sent,
	setup,
	tenantOf,
	TEXT,
	transferred,
	updated,
	bindThread,
} from './notify-world.ts';

/** A forum route with the work item already bound to the thread `t1`. */
function linked() {
	const w = setup([route(FORUM)]);
	bindThread(w.links, FORUM, 't1');
	return w;
}

describe('createNotifier: thread links', () => {
	test('a mention outside a comment is not left to the thread', async () => {
		const w = linked();
		await runAll(await w.notify(agentMention(null)));
		expect(sent(w.discord).map(([channel]) => channel)).toEqual(['t1']);
		expect(w.plane.server.activities.at(-1)?.body).toBe(`→ Discord: ${FORUM}`);
	});

	test.each([
		['created', created({ assignees: [BOB] }, BOT)],
		['updated', updated({ stateId: S_STARTED }, { stateId: S_DONE }, BOT)],
		['comment', comment(mentionHtml(BOB), BOT)],
	])(
		'the bot’s own change is skipped before Plane is asked about the item (%s)',
		async (_, event) => {
			const channels = [route(TEXT)];
			const w = setup(channels, {
				...tenantOf(channels),
				hiddenLabels: [{ projectId: PROJECT, labelId: ID(40) }],
			});
			let asked = 0;
			const read = w.plane.getWorkItem.bind(w.plane);
			w.plane.getWorkItem = async (...args) => {
				asked++;
				return read(...args);
			};
			expect(await w.notify(event)).toEqual([]);
			expect(asked).toBe(0);
			expect(w.logs).toEqual([
				{ event: 'notify.skip', tenant: 'initech', reason: 'own', eventKey: event.eventKey },
			]);
		},
	);

	test('the bot’s own change in a hidden project keeps the reason hidden_project', async () => {
		const channels = [route(TEXT)];
		const w = setup(channels, { ...tenantOf(channels), hiddenProjects: [PROJECT] });
		let asked = 0;
		w.plane.botUserId = async () => {
			asked++;
			return BOT;
		};
		expect(await w.notify(created({ assignees: [BOB] }, BOT))).toEqual([]);
		expect(asked).toBe(0);
		expect(w.logs.map((e) => [e.event, e.reason])).toEqual([['notify.skip', 'hidden_project']]);
	});
});

describe('createNotifier: a work item transferred to another project', () => {
	/** `ITEM` with two bound threads and one message of Discord, `ID(101)` beside it with one of each. */
	function world(over: { hiddenProjects?: string[] } = {}) {
		const channels = [route(FORUM), route(TEXT)];
		const w = setup(channels, { ...tenantOf(channels), ...over });
		bindThread(w.links, FORUM, 't1');
		bindThread(w.links, TEXT, 't2');
		bindThread(w.links, FORUM, 't3', ID(101));
		w.store.putDiscordItem('initech', 'msg-1', PROJECT, ITEM);
		w.store.putDiscordItem('initech', 'msg-2', PROJECT, ID(101));
		/** The project recorded for a bound thread; no `locate` is needed for a row that has one. */
		const recorded = (workItemId: string, threadId: string) =>
			w.links.projectOf(
				{ locate: async () => null },
				{ tenant: 'initech', workItemId, channelId: FORUM, threadId },
			);
		return { ...w, recorded };
	}

	/** Every way the handler could ask Plane about the event. */
	function silent(plane: ReturnType<typeof world>['plane']) {
		const asked: string[] = [];
		plane.botUserId = async () => (asked.push('botUserId'), BOT);
		plane.getWorkItem = async () => {
			asked.push('getWorkItem');
			throw new Error('unexpected');
		};
		return asked;
	}

	test('threads and messages of the item take the new project; nothing is published', async () => {
		const w = world();
		const asked = silent(w.plane);
		expect(await w.notify(transferred(OTHER_PROJECT))).toEqual([]);
		expect(await w.recorded(ITEM, 't1')).toBe(OTHER_PROJECT);
		expect(await w.recorded(ITEM, 't2')).toBe(OTHER_PROJECT);
		expect(await w.recorded(ID(101), 't3')).toBe(PROJECT);
		expect(w.store.getDiscordItem('initech', 'msg-1')?.projectId).toBe(OTHER_PROJECT);
		expect(w.store.getDiscordItem('initech', 'msg-2')?.projectId).toBe(PROJECT);
		expect(w.logs).toEqual([{ event: 'thread.moved', tenant: 'initech', item: ITEM, threads: 2 }]);
		expect(w.discord.calls).toEqual([]);
		expect(asked).toEqual([]);
	});

	test('a hidden destination is recorded all the same, so the thread is hidden from now on', async () => {
		const w = world({ hiddenProjects: [OTHER_PROJECT] });
		expect(await w.notify(transferred(OTHER_PROJECT))).toEqual([]);
		expect(await w.recorded(ITEM, 't1')).toBe(OTHER_PROJECT);
		expect(w.store.getDiscordItem('initech', 'msg-1')?.projectId).toBe(OTHER_PROJECT);
		expect(w.logs.map((e) => e.event)).toEqual(['thread.moved']);
		expect(w.discord.calls).toEqual([]);
	});

	test('an item with no thread: the messages move, no thread.moved line', async () => {
		const w = world();
		w.store.putDiscordItem('initech', 'msg-3', PROJECT, ID(102));
		expect(await w.notify(transferred(OTHER_PROJECT, ID(102)))).toEqual([]);
		expect(w.store.getDiscordItem('initech', 'msg-3')?.projectId).toBe(OTHER_PROJECT);
		expect(w.logs).toEqual([]);
	});

	test('a tenant that is not configured changes nothing', async () => {
		const w = world();
		expect(await w.notify({ ...transferred(OTHER_PROJECT), tenant: 'acme' })).toEqual([]);
		expect(await w.recorded(ITEM, 't1')).toBe(PROJECT);
		expect(w.logs.map((e) => [e.event, e.reason])).toEqual([['notify.skip', 'unknown_tenant']]);
	});
});
