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
	mentionHtml,
	PROJECT,
	route,
	runAll,
	S_DONE,
	S_STARTED,
	sent,
	setup,
	tenantOf,
	TEXT,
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
