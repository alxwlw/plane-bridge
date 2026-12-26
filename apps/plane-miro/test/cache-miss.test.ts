// Lookups against a filled cache, after Plane has got something new: the runtime asks again.
import { describe, expect, test } from 'bun:test';

import { BOARD, placed, seedItem, synced, world } from './world.ts';

/** The world after the panel has listed the projects, with a project and its item added since. */
async function withNewProject() {
	const w = world();
	await w.call('GET', '/miro/api/projects');
	w.plane.server.addProject({ id: 'p-new', identifier: 'NEW', name: 'New' });
	seedItem(w.plane, 'wn', { projectId: 'p-new', sequenceId: 1, name: 'Fresh item' });
	return w;
}

async function found(q: string): Promise<unknown> {
	const w = await withNewProject();
	const res = await w.call('GET', `/miro/api/search?q=${encodeURIComponent(q)}`);
	return ((await res.json()) as { items: unknown }).items;
}

const fresh = [{ id: 'wn', projectId: 'p-new', key: 'NEW-1', name: 'Fresh item' }];

const item = {
	id: 'w1',
	projectId: 'p1',
	sequenceId: 7,
	name: 'Item',
	stateId: 's-started',
	assignees: ['u1'],
};

/** Work item w1 with a card on the board, built while Plane had nothing new. */
async function withCard() {
	const w = world();
	seedItem(w.plane, item.id, item);
	await placed(w, item.id);
	/** The values of the card's fields after a change of the item: state, then assignees. */
	const sync = async (over: { state?: string; assignees?: string[] }) => {
		Object.assign(w.plane.server.items.get(item.id)!, over);
		await synced(w, item.id);
		return w.miro.cardsOn(BOARD)[0]?.card.fields.map((f) => f.value);
	};
	return { w, sync };
}

describe('what appeared in Plane after the cache was filled', () => {
	test('search finds an item of a new project by key', async () => {
		expect(await found('new-1')).toEqual(fresh);
	});

	test('search finds an item of a new project by text', async () => {
		expect(await found('fresh')).toEqual(fresh);
	});

	test('a card shows a new state', async () => {
		const { w, sync } = await withCard();
		w.plane.server.addState({ id: 's-review', project: 'p1', name: 'Review', group: 'started' });
		expect((await sync({ state: 's-review' }))?.[0]).toBe('Review');
	});

	test('a card names a new member', async () => {
		const { w, sync } = await withCard();
		w.plane.server.addMember({ id: 'u3', display_name: 'Vera' });
		expect((await sync({ assignees: ['u3'] }))?.[1]).toBe('Vera');
	});
});
