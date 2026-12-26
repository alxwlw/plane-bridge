// The built application over a signed delivery: what a hidden project does to the card of its work item.
import { createHmac } from 'node:crypto';

import { describe, expect, test } from 'bun:test';

import { fixture } from './fixtures.ts';
import { BOARD, placed, seedItem, world } from './world.ts';

/**
 * A card of work item w1 put on the board while its project was visible, then the same database, Plane and board
 * behind a config that hides the project.
 */
async function hidden() {
	const before = world();
	seedItem(before.plane, 'w1');
	const cardId = await placed(before, 'w1');
	return { w: world({ hiddenProjects: ['p1'] }, before), cardId };
}
type Hidden = Awaited<ReturnType<typeof hidden>>['w'];

/** Delivers the fixture, addressed to the tenant and to w1, and waits for its job. */
async function deliver(w: Hidden, name: string, data: Record<string, unknown>) {
	const body = structuredClone(fixture(name).body) as {
		workspace_id: string;
		data: Record<string, unknown>;
	};
	body.workspace_id = w.tenant.workspaceId;
	Object.assign(body.data, { id: 'w1' }, data);
	const raw = JSON.stringify(body);
	const signature = createHmac('sha256', w.tenant.webhookSecret).update(raw).digest('hex');
	const res = await w.fetch(
		new Request('http://x/plane/webhook', {
			method: 'POST',
			body: raw,
			headers: { 'x-plane-event': 'issue', 'x-plane-signature': signature },
		}),
	);
	expect(res.status).toBe(200);
	await w.idle();
}

describe('a work item of a hidden project', () => {
	test('a change in a hidden project leaves its card alone', async () => {
		const { w } = await hidden();
		await deliver(w, 'plane-issue-state', { project: 'p1', state: { id: 's-started' } });
		expect(w.logs.find((e) => e.event === 'plane.accepted')).toMatchObject({
			kind: 'workitem.changed',
		});
		expect(w.logs.filter((e) => e.level === 'error' || e.level === 'warn')).toEqual([]);
		expect(w.plane.calls).toEqual([]);
		expect(w.miro.calls).toEqual([]);
	});

	test('a deleted item of a hidden project still turns its card disabled', async () => {
		const { w, cardId } = await hidden();
		await deliver(w, 'plane-issue-deleted', {});
		expect(w.miro.cardsOn(BOARD)[0]?.card.status).toBe('disabled');
		expect(w.store.cards.owner('acme', BOARD, cardId)).toBeNull();
	});
});
