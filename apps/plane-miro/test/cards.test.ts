import { describe, expect, test } from 'bun:test';

import { MiroApiError, MiroNotConnected } from '../src/miro/rest.ts';
import { BOARD, placed, seedItem, type World, world } from './world.ts';

const BOARD2 = 'uXjVb2=';

type Over = Partial<{
	projectId: string;
	name: string;
	stateId: string;
	assignees: string[];
}>;

/** The row of work item w1 in the Plane behind the world. */
function row(w: World) {
	const found = w.plane.server.items.get('w1');
	if (found === undefined) throw new Error('no w1');
	return found;
}

/** The pass for work item w1 as Plane has it now, with `over` on top. */
function snapshot(w: World, over: Over = {}) {
	const {
		id,
		project: projectId,
		sequence_id: sequenceId,
		name,
		state: stateId,
		assignees,
	} = row(w);
	const stored = { id, projectId, sequenceId, name, stateId, assignees: [...assignees] };
	const pass = w.rt.visible({ ...stored, ...over });
	if (pass === null) throw new Error('hidden');
	return pass;
}
const refresh = (w: World, over: Over = {}) =>
	w.store.cards.refresh(w.rt, snapshot(w, over), w.log);
const retire = (w: World) => w.store.cards.retire(w.rt, 'w1', w.log);

/**
 * Work item w1 with a card on each of two boards, written while it was in Backlog with no assignees; since then it
 * is In Progress and assigned to u1.
 */
async function setup() {
	const w = world();
	w.miro.addBoard(BOARD2, 'Вторая');
	seedItem(w.plane, 'w1', { name: 'Задача' });
	const first = await placed(w, 'w1', BOARD);
	const second = await placed(w, 'w1', BOARD2);
	Object.assign(row(w), { state: 's-started', assignees: ['u1'] });
	return { w, first, second };
}
type Setup = Awaited<ReturnType<typeof setup>>;

const patches = (calls: readonly string[]) => calls.filter((c) => c === 'updateAppCard');
/** The ids of the two cards that still have a row. */
const kept = ({ w, first, second }: Setup) =>
	[
		[BOARD, first],
		[BOARD2, second],
	].flatMap(([board, card]) =>
		w.store.cards.owner('acme', board as string, card as string) === null ? [] : [card],
	);
const stateOn = (w: World, board: string) => w.miro.cardsOn(board)[0]?.card.fields[0]?.value;
const statusOn = (w: World, board: string) => w.miro.cardsOn(board)[0]?.card.status;
const unavailable = () => new MiroApiError(503, 'PATCH', '/v2/boards/{board}/app_cards/{id}');

/** `setup` with a card of tenant beta for the same work item, on the same database and board. */
async function setupWithBeta() {
	const s = await setup();
	const beta = world({ id: 'beta' }, s.w);
	const betaCard = await placed(beta, 'w1');
	const onBoard = () => s.w.miro.cardsOn(BOARD).find((c) => c.id === betaCard)?.card;
	return { ...s, betaCard, onBoard };
}

describe('refresh', () => {
	test("another tenant's card of the same work item is not written", async () => {
		const s = await setupWithBeta();
		// renamed after beta's card was written too: its row no longer matches what acme writes
		row(s.w).name = 'Переименована';
		await refresh(s.w);
		expect(patches(s.w.miro.calls)).toHaveLength(2);
		expect(s.onBoard()?.title).toBe('LAB-7 Задача');
		expect(s.w.store.cards.owner('beta', BOARD, s.betaCard)).not.toBeNull();
	});

	test('a new state reaches the cards on both boards, and the next refresh writes nothing', async () => {
		const { w } = await setup();
		await refresh(w);
		expect(patches(w.miro.calls)).toHaveLength(2);
		for (const board of [BOARD, BOARD2])
			expect(w.miro.cardsOn(board)[0]?.card).toMatchObject({
				title: 'LAB-7 Задача',
				fields: [{ value: 'In Progress', fillColor: '#fff3bf' }, { value: 'Аня' }],
			});
		expect(w.logs).toEqual([]);
		w.miro.calls.length = 0;
		await refresh(w);
		expect(w.miro.calls).toEqual([]);
	});

	test('an item without cards: no call of Plane or Miro', async () => {
		const w = world();
		seedItem(w.plane, 'w1');
		await refresh(w);
		expect(w.plane.calls).toEqual([]);
		expect(w.miro.calls).toEqual([]);
	});

	test('a card deleted by hand: its row goes, the other is updated, nothing is thrown', async () => {
		const s = await setup();
		s.w.miro.boards.get(BOARD)?.cards.delete(s.first);
		await refresh(s.w);
		expect(kept(s)).toEqual([s.second]);
		expect(stateOn(s.w, BOARD2)).toBe('In Progress');
		expect(s.w.logs).toEqual([
			{ event: 'card.gone', tenant: 'acme', boardId: BOARD, cardId: s.first },
		]);
	});

	test('503 on one card: the other is updated, then the error; the retry touches only the first', async () => {
		const { w } = await setup();
		const error = unavailable();
		w.miro.failNext('updateAppCard', error);
		await expect(refresh(w)).rejects.toBe(error);
		expect(patches(w.miro.calls)).toHaveLength(2);
		expect(stateOn(w, BOARD2)).toBe('In Progress');
		expect(stateOn(w, BOARD)).toBe('Backlog');
		w.miro.calls.length = 0;
		await refresh(w);
		expect(patches(w.miro.calls)).toHaveLength(1);
		w.miro.calls.length = 0;
		await refresh(w);
		expect(w.miro.calls).toEqual([]);
	});

	test('400 on one card: card.update_failed, the other is updated, the refused one is written again', async () => {
		const s = await setup();
		s.w.miro.failNext('updateAppCard', new MiroApiError(400, 'PATCH', '/p'));
		await refresh(s.w);
		expect(s.w.logs).toEqual([
			{
				event: 'card.update_failed',
				level: 'error',
				tenant: 'acme',
				boardId: BOARD,
				cardId: s.first,
				status: 400,
			},
		]);
		expect(kept(s)).toEqual([s.first, s.second]);
		expect(stateOn(s.w, BOARD2)).toBe('In Progress');
		s.w.miro.calls.length = 0;
		await refresh(s.w);
		expect(patches(s.w.miro.calls)).toHaveLength(1);
		expect(stateOn(s.w, BOARD)).toBe('In Progress');
	});

	test('a broken connection (TypeError) on one card: the other is updated, then the error', async () => {
		const { w } = await setup();
		const error = new TypeError('fetch failed');
		w.miro.failNext('updateAppCard', error);
		await expect(refresh(w)).rejects.toBe(error);
		expect(stateOn(w, BOARD2)).toBe('In Progress');
		expect(w.logs).toEqual([]);
	});

	test('two retryable failures: the first one is thrown', async () => {
		const { w } = await setup();
		const error = unavailable();
		w.miro.failNext('updateAppCard', error);
		w.miro.failNext('updateAppCard', unavailable());
		await expect(refresh(w)).rejects.toBe(error);
		expect(patches(w.miro.calls)).toHaveLength(2);
	});

	test('no Miro token: one miro.not_connected line, nothing is thrown, the rows stay', async () => {
		const s = await setup();
		s.w.miro.failNext('updateAppCard', new MiroNotConnected());
		await refresh(s.w);
		expect(s.w.logs).toEqual([{ event: 'miro.not_connected', level: 'error', tenant: 'acme' }]);
		expect(patches(s.w.miro.calls)).toHaveLength(1);
		expect(kept(s)).toEqual([s.first, s.second]);
	});

	test('no Miro token after a retryable failure ends the run without an error', async () => {
		const { w } = await setup();
		w.miro.failNext('updateAppCard', unavailable());
		w.miro.failNext('updateAppCard', new MiroNotConnected());
		await refresh(w);
		expect(w.logs).toEqual([{ event: 'miro.not_connected', level: 'error', tenant: 'acme' }]);
	});

	test('an unexpected error is thrown at once', async () => {
		const { w } = await setup();
		const error = new RangeError('bug');
		w.miro.failNext('updateAppCard', error);
		await expect(refresh(w)).rejects.toBe(error);
		expect(patches(w.miro.calls)).toHaveLength(1);
	});

	test('a project Plane does not have: the error comes before Miro is called', async () => {
		const { w } = await setup();
		await expect(refresh(w, { projectId: 'p-nowhere' })).rejects.toThrow();
		expect(w.miro.calls).toEqual([]);
	});
});

describe('retire', () => {
	test("another tenant's card of the same work item is left alone", async () => {
		const s = await setupWithBeta();
		await retire(s.w);
		expect(patches(s.w.miro.calls)).toHaveLength(2);
		expect(s.onBoard()?.status).toBe('connected');
		expect(s.w.store.cards.owner('beta', BOARD, s.betaCard)).not.toBeNull();
	});

	test('the cards turn disabled and are forgotten', async () => {
		const s = await setup();
		await retire(s.w);
		expect(statusOn(s.w, BOARD)).toBe('disabled');
		expect(statusOn(s.w, BOARD2)).toBe('disabled');
		expect(kept(s)).toEqual([]);
	});

	test('a project hidden since does not keep the cards of a deleted item', async () => {
		const s = await setup();
		const after = world({ hiddenProjects: ['p1'] }, s.w);
		await after.store.cards.retire(after.rt, 'w1', after.log);
		expect(statusOn(s.w, BOARD)).toBe('disabled');
		expect(kept(s)).toEqual([]);
	});

	test('a card no longer on the board: its row goes, the other turns disabled', async () => {
		const s = await setup();
		s.w.miro.boards.get(BOARD)?.cards.delete(s.first);
		await retire(s.w);
		expect(kept(s)).toEqual([]);
		expect(statusOn(s.w, BOARD2)).toBe('disabled');
	});

	test('503 on the first: its row stays, the second turns disabled, then the error; the retry finishes', async () => {
		const s = await setup();
		const error = unavailable();
		s.w.miro.failNext('updateAppCard', error);
		await expect(retire(s.w)).rejects.toBe(error);
		expect(kept(s)).toEqual([s.first]);
		expect(statusOn(s.w, BOARD2)).toBe('disabled');
		await retire(s.w);
		expect(statusOn(s.w, BOARD)).toBe('disabled');
		expect(kept(s)).toEqual([]);
	});

	test('403 on the first: card.update_failed and its row goes, the second turns disabled', async () => {
		const s = await setup();
		s.w.miro.failNext('updateAppCard', new MiroApiError(403, 'PATCH', '/p'));
		await retire(s.w);
		expect(s.w.logs).toEqual([
			{
				event: 'card.update_failed',
				level: 'error',
				tenant: 'acme',
				boardId: BOARD,
				cardId: s.first,
				status: 403,
			},
		]);
		expect(kept(s)).toEqual([]);
		expect(statusOn(s.w, BOARD2)).toBe('disabled');
	});

	test('no Miro token: miro.not_connected, the rows stay, nothing is thrown', async () => {
		const s = await setup();
		s.w.miro.failNext('updateAppCard', new MiroNotConnected());
		await retire(s.w);
		expect(s.w.logs).toEqual([{ event: 'miro.not_connected', level: 'error', tenant: 'acme' }]);
		expect(kept(s)).toEqual([s.first, s.second]);
	});
});

describe('what the card shows', () => {
	/** Puts the card of w1, changes the item and refreshes; the card as the board has it. */
	async function shown(
		over: { state?: string; name?: string; assignees?: string[] },
		before: (w: World) => void = () => {},
	) {
		const w = world();
		seedItem(w.plane, 'w1', { name: 'Сделать' });
		before(w);
		await placed(w, 'w1');
		Object.assign(row(w), over);
		await refresh(w);
		return w.miro.cardsOn(BOARD)[0]?.card;
	}

	test('the state with its colour and the assignees separated by commas', async () => {
		expect(await shown({ state: 's-started', assignees: ['u1', 'u2'] })).toEqual({
			title: 'LAB-7 Сделать',
			status: 'connected',
			fields: [
				{ value: 'In Progress', fillColor: '#fff3bf', textColor: '#1a1a1a' },
				{ value: 'Аня, Борис' },
			],
		});
	});

	test('no assignees and an unknown state: a dash in both fields', async () => {
		expect((await shown({ state: 'nope', assignees: [] }))?.fields).toEqual([
			{ value: '—' },
			{ value: '—' },
		]);
	});

	test('an unknown assignee is left out; only unknown ones give a dash', async () => {
		expect((await shown({ assignees: ['u2', 'ghost'] }))?.fields[1]).toEqual({ value: 'Борис' });
		expect((await shown({ name: 'Иначе', assignees: ['ghost'] }))?.fields[1]).toEqual({
			value: '—',
		});
	});

	test('a state of an unknown group has its name and no colour', async () => {
		expect((await shown({ state: 's-odd' }))?.fields[0]).toEqual({ value: 'Особый' });
	});

	test.each([
		['backlog', '#e6e6e6'],
		['unstarted', '#dbe4ff'],
		['started', '#fff3bf'],
		['completed', '#d3f9d8'],
		['cancelled', '#ffe3e3'],
	])('the group %s is filled with %s', async (group, fillColor) => {
		const card = await shown({ state: 's-new' }, (w) =>
			w.plane.server.addState({ id: 's-new', project: 'p1', name: 'State', group }),
		);
		expect(card?.fields[0]).toEqual({ value: 'State', fillColor, textColor: '#1a1a1a' });
	});
});

describe('owner', () => {
	test('a card of the tenant names its work item; another tenant, board or id names nothing', async () => {
		const { w, first, second } = await setup();
		expect(w.store.cards.owner('acme', BOARD, first)).toEqual({
			workItemId: 'w1',
			projectId: 'p1',
		});
		expect(w.store.cards.owner('beta', BOARD, first)).toBeNull();
		expect(w.store.cards.owner('acme', BOARD2, first)).toBeNull();
		expect(w.store.cards.owner('acme', BOARD, second)).toBeNull();
		expect(w.store.cards.owner('acme', BOARD, '999')).toBeNull();
	});
});

describe('Cards.moved', () => {
	test('records the new project for every card of the item, not of another item, and counts them', async () => {
		const { w, first, second } = await setup();
		seedItem(w.plane, 'w2', { sequenceId: 8 });
		const other = await placed(w, 'w2', BOARD);

		expect(w.store.cards.moved('beta', 'w1', 'p2')).toBe(0);
		expect(w.store.cards.owner('acme', BOARD, first)?.projectId).toBe('p1');
		expect(w.store.cards.moved('acme', 'w1', 'p2')).toBe(2);
		expect(w.store.cards.owner('acme', BOARD, first)).toEqual({
			workItemId: 'w1',
			projectId: 'p2',
		});
		expect(w.store.cards.owner('acme', BOARD2, second)?.projectId).toBe('p2');
		expect(w.store.cards.owner('acme', BOARD, other)?.projectId).toBe('p1');
		expect(w.miro.calls).toEqual([]);
	});
});
