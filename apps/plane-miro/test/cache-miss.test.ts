// Lookups against a filled cache, after Plane has got something new: the runtime asks again.
import { describe, expect, test } from 'bun:test';

import { cardFor, fieldsHash } from '../src/card.ts';
import { syncWorkItem } from '../src/sync.ts';
import { BOARD, seedItem, world } from './world.ts';

/** The world after the panel has listed the projects, with a project and its item added since. */
async function withNewProject() {
	const w = world();
	await w.call('GET', '/miro/api/projects');
	w.plane.projects.push({ id: 'p-new', identifier: 'NEW', name: 'New', archived: false });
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
	const seen = w.rt.visible(item);
	if (seen === null) throw new Error('hidden');
	const card = await cardFor(w.rt, seen);
	w.miro.boards.get(BOARD)?.cards.set('900', { card, place: { x: 0, y: 0, parentId: null } });
	w.store.putCard({
		tenant: 'acme',
		boardId: BOARD,
		cardId: '900',
		workItemId: 'w1',
		projectId: 'p1',
		fieldsHash: fieldsHash(card),
	});
	/** The values of the card's fields after a change of the item: state, then assignees. */
	const sync = async (over: Partial<typeof item>) => {
		await syncWorkItem(
			w.rt,
			w.store,
			{ kind: 'workitem.changed', tenant: 'acme', eventKey: 'e1', item: { ...item, ...over } },
			w.log,
		);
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
		w.plane.states.get('p1')?.push({ id: 's-review', name: 'Review', group: 'started' });
		expect((await sync({ stateId: 's-review' }))?.[0]).toBe('Review');
	});

	test('a card names a new member', async () => {
		const { w, sync } = await withCard();
		w.plane.members.push({ id: 'u3', displayName: 'Vera', avatarUrl: null });
		expect((await sync({ assignees: ['u3'] }))?.[1]).toBe('Vera');
	});
});
