// Comments on a request that has no decision yet: the thread gets them, and so do the people they name.
import { describe, expect, test } from 'bun:test';

import {
	ALICE,
	bindThread,
	CAROL,
	comment,
	D_ALICE,
	FORUM,
	ID,
	mentionHtml,
	PROJECT,
	route,
	runAll,
	sent,
	setup,
	tenantOf,
} from './notify-world.ts';

const REQUEST = ID(150);
const THREAD = '140000000000000001';

describe('a comment on a request without a decision', () => {
	test('it reaches the bound thread, and the person it mentions gets a message', async () => {
		const w = setup([route(FORUM)], { ...tenantOf([route(FORUM)]), createIn: 'intake' });
		w.plane.server.projects.get(PROJECT)!.intake_view = true;
		w.plane.server.addRequest({
			id: REQUEST,
			project: PROJECT,
			sequence_id: 42,
			name: 'Sign in fails',
		});
		bindThread(w.links, FORUM, THREAD, REQUEST);
		const event = { ...comment(mentionHtml(ALICE), CAROL), workItemId: REQUEST };
		await runAll(await w.notify(event));
		expect(w.discord.callsOf('executeWebhook').map((call) => [call[2], call[3]])).toEqual([
			[THREAD, { content: `<@${D_ALICE}> привет`, username: 'Carol' }],
		]);
		expect(w.discord.callsOf('openDm')).toEqual([[D_ALICE]]);
		expect(sent(w.discord).map(([, message]) => message.content)).toEqual([
			expect.stringContaining('**LAB-42** Sign in fails'),
		]);
	});
});
