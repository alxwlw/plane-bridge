import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';

import { Cards, type Spot } from '../src/cards.ts';
import { MiroApiError } from '../src/miro/rest.ts';
import {
	BOARD,
	cardUrl,
	frame,
	gateCreateAppCard,
	seedItem,
	sticky,
	synced,
	type World,
	world,
	linksOf,
	archive,
} from './world.ts';

const BOARD2 = 'uXjVb2=';

function setup(over: Parameters<typeof world>[0] = {}) {
	const w = world(over);
	seedItem(w.plane, 'w1', { name: 'Задача' });
	return w;
}
const elementOf = (w: World, id: string) => {
	const found = w.board.items.get(id);
	if (found === undefined) throw new Error(`no element ${id}`);
	return found;
};
const at = { boardId: BOARD, boardName: 'Доска' };
const ofSticker = (w: World, id = '101'): Spot => ({ ...at, sticker: elementOf(w, id) });
const near = (w: World, id: string | null): Spot => ({
	...at,
	near: id === null ? null : elementOf(w, id),
});
async function put(w: World, spot: Spot, workItemId = 'w1') {
	const project = w.rt.project('p1');
	const item = project === null ? null : await w.rt.read(project, workItemId);
	if (item === null) throw new Error(`cannot read ${workItemId}`);
	return w.store.cards.put(w.rt, item, spot, w.log);
}
const cardIdOf = async (w: World, spot: Spot, workItemId?: string) =>
	(await put(w, spot, workItemId))?.cardId as string;
const cardIds = (w: World) => w.miro.cardsOn(BOARD).map((c) => c.id);
const calls = (w: World, name: string) => w.miro.calls.filter((c) => c === name).length;
const stateOn = (w: World, cardId: string) =>
	w.miro.cardsOn(BOARD).find((c) => c.id === cardId)?.card.fields[0]?.value;
const owner = (w: World, cardId: string) => w.store.cards.owner('acme', BOARD, cardId);
const mine = { workItemId: 'w1', projectId: 'p1' };
const start = (w: World) => {
	const stored = w.plane.server.items.get('w1');
	if (stored === undefined) throw new Error('no w1');
	stored.state = 's-started';
};

describe('put: a new card', () => {
	test('a new card: the row, the link in the item, no second write', async () => {
		const w = setup();
		const done = await put(w, ofSticker(w));
		const [cardId] = cardIds(w) as [string];
		expect(cardIds(w)).toHaveLength(1);
		expect(done).toMatchObject({
			cardId,
			url: cardUrl(BOARD, cardId),
			item: { id: 'w1', name: 'Задача' },
		});
		expect(linksOf(w.plane, 'w1')).toEqual([
			{ url: cardUrl(BOARD, cardId), title: 'Miro: Доска / Фрейм' },
		]);
		expect(owner(w, cardId)).toEqual(mine);
		expect(w.miro.calls).not.toContain('updateAppCard');
	});

	const narrow = { type: 'text', html: '<p>x</p>', x: 0, y: 5, width: null, height: null };
	test.each([
		['a sticker that goes away: in its place', false, 'sticker', '101', [10, 20, '77']],
		['a sticker that stays: to its right', true, 'sticker', '101', [310, 20, '77']],
		['an element: to its right', false, 'near', '102', [600, 20, '77']],
		['an element without a width: 200 is taken', false, 'near', '110', [300, 5, null]],
		['no element: the centre of the board', false, 'near', null, [0, 0, null]],
	] as const)('where it goes: %s', async (_, keepSource, kind, id, [x, y, parentId]) => {
		const w = setup({ keepSource });
		w.board.items.set('110', { ...narrow, id: '110', parentId: null });
		await put(w, kind === 'sticker' ? ofSticker(w, id as string) : near(w, id));
		expect(w.miro.cardsOn(BOARD)[0]?.place).toEqual({ x, y, parentId });
	});

	test.each([
		['a frame itself', '77', 'Miro: Доска / Фрейм'],
		['an element in a frame', '101', 'Miro: Доска / Фрейм'],
		['a parent that is not a frame', 'orphan', 'Miro: Доска'],
		['a frame without a title', 'untitled', 'Miro: Доска'],
	])('the title of the link: %s', async (_, id, title) => {
		const w = setup();
		w.board.items.set('78', frame('78', ''));
		w.board.items.set('orphan', sticky('orphan', '<p>x</p>', 1, 2, '999'));
		w.board.items.set('untitled', sticky('untitled', '<p>x</p>', 1, 2, '78'));
		await put(w, near(w, id));
		expect(linksOf(w.plane, 'w1')?.[0]?.title).toBe(title);
	});

	test('the title of the link: without a frame Miro is not asked for one', async () => {
		const w = setup();
		await put(w, near(w, null));
		expect(linksOf(w.plane, 'w1')?.[0]?.title).toBe('Miro: Доска');
		expect(w.miro.calls).not.toContain('getFrameTitle');
	});

	test('the title of the link is at most 255 characters', async () => {
		const w = setup();
		w.board.items.set('79', frame('79', 'ф'.repeat(300)));
		await put(w, near(w, '79'));
		const title = linksOf(w.plane, 'w1')?.[0]?.title as string;
		expect(Array.from(title)).toHaveLength(255);
		expect(title.startsWith('Miro: Доска / ффф')).toBe(true);
	});
});

describe('put: a card on record', () => {
	test('a card on record is updated without looking at the hash', async () => {
		const w = setup();
		const cardId = await cardIdOf(w, ofSticker(w));
		w.miro.calls.length = 0;
		expect(await cardIdOf(w, ofSticker(w))).toBe(cardId);
		expect(calls(w, 'updateAppCard')).toBe(1);
		expect(calls(w, 'createAppCard')).toBe(0);
		// after a change too: one write, and its hash is on record
		start(w);
		w.miro.calls.length = 0;
		await put(w, ofSticker(w));
		expect(calls(w, 'updateAppCard')).toBe(1);
		expect(stateOn(w, cardId)).toBe('In Progress');
		await synced(w, 'w1');
		expect(calls(w, 'updateAppCard')).toBe(1);
	});

	test('each sticker has its own card', async () => {
		const w = setup();
		const first = await cardIdOf(w, ofSticker(w, '101'));
		const second = await cardIdOf(w, ofSticker(w, '102'));
		expect(second).not.toBe(first);
		await w.miro.deleteItem(BOARD, first);
		w.miro.calls.length = 0;
		const next = await cardIdOf(w, ofSticker(w, '101'));
		expect([first, second]).not.toContain(next);
		expect(cardIds(w)).toEqual([second, next]);
		expect(owner(w, first)).toBeNull();
		expect(owner(w, second)).toEqual(mine);
		// the dead card was tried, the other sticker's was not
		expect(calls(w, 'updateAppCard')).toBe(1);
	});

	test("a board link is content with a sticker's card, a sticker is not with a link's", async () => {
		const w = setup();
		const sticked = await cardIdOf(w, ofSticker(w));
		start(w);
		expect(await cardIdOf(w, near(w, '102'))).toBe(sticked);
		expect(calls(w, 'createAppCard')).toBe(1);
		expect(stateOn(w, sticked)).toBe('In Progress');

		const other = setup();
		const linked = await cardIdOf(other, near(other, null));
		expect(await cardIdOf(other, ofSticker(other))).not.toBe(linked);
		expect(cardIds(other)).toHaveLength(2);
	});

	test('only a card of this tenant, work item and board is taken', async () => {
		const w = setup();
		w.miro.addBoard(BOARD2, 'Вторая');
		seedItem(w.plane, 'w2', { sequenceId: 8 });
		const beta = world({ id: 'beta' }, w);
		const theirs = await cardIdOf(beta, near(beta, null));
		const another = await cardIdOf(w, near(w, null), 'w2');
		const elsewhere = await cardIdOf(w, { boardId: BOARD2, boardName: 'Вторая', near: null });
		w.miro.calls.length = 0;
		const own = await cardIdOf(w, near(w, null));
		expect([theirs, another, elsewhere]).not.toContain(own);
		expect(calls(w, 'updateAppCard')).toBe(0);
		expect(calls(w, 'createAppCard')).toBe(1);
	});

	test.each([503, 403])(
		'a dead card is forgotten even when Miro refuses the new one (%i)',
		async (status) => {
			const w = setup();
			const dead = await cardIdOf(w, ofSticker(w));
			await w.miro.deleteItem(BOARD, dead);
			const error = new MiroApiError(status, 'POST', '/v2/boards/{board}/app_cards');
			w.miro.failNext('createAppCard', error);
			await expect(put(w, ofSticker(w))).rejects.toBe(error);
			expect(owner(w, dead)).toBeNull();
			expect(w.logs).toEqual([
				{ event: 'card.gone', tenant: 'acme', boardId: BOARD, cardId: dead },
			]);
			const next = await cardIdOf(w, ofSticker(w));
			expect(cardIds(w)).toEqual([next]);
		},
	);

	test('a read-only board: the error comes out, the row stays, nothing new is placed', async () => {
		const w = setup();
		const cardId = await cardIdOf(w, ofSticker(w));
		const error = new MiroApiError(403, 'PATCH', '/v2/boards/{board}/app_cards/{id}');
		w.miro.failNext('updateAppCard', error);
		await expect(put(w, ofSticker(w))).rejects.toBe(error);
		expect(owner(w, cardId)).toEqual(mine);
		expect(calls(w, 'createAppCard')).toBe(1);
		expect(await cardIdOf(w, ofSticker(w))).toBe(cardId);
	});
});

describe('put: the item meanwhile', () => {
	test('the item changed while the card was being placed: the card shows the change', async () => {
		const w = setup();
		const gate = gateCreateAppCard(w.miro);
		const pending = put(w, ofSticker(w));
		await gate.entered;
		start(w);
		// no row yet: the sync of this change finds nothing
		await synced(w, 'w1');
		gate.open();
		const done = await pending;
		expect(done?.item.stateId).toBe('s-started');
		expect(stateOn(w, done?.cardId as string)).toBe('In Progress');
		await synced(w, 'w1');
		expect(calls(w, 'updateAppCard')).toBe(1);
	});

	test('a sync that ran after the row was made is not written a second time', async () => {
		const w = setup();
		const createLink = w.plane.createLink.bind(w.plane);
		w.plane.createLink = async (projectId, workItemId, link) => {
			start(w);
			await synced(w, 'w1');
			return createLink(projectId, workItemId, link);
		};
		const cardId = await cardIdOf(w, ofSticker(w));
		expect(stateOn(w, cardId)).toBe('In Progress');
		expect(calls(w, 'updateAppCard')).toBe(1);
	});

	test.failing(
		'the item vanished while the card was being placed: null, no write (DX-330)',
		async () => {
			const w = setup();
			// after the link: Plane refuses the link of a deleted item too, and this is about the read
			const link = w.plane.createLink.bind(w.plane);
			w.plane.createLink = async (projectId, workItemId, body) => {
				const made = await link(projectId, workItemId, body);
				w.plane.server.items.delete('w1');
				return made;
			};
			expect(await put(w, ofSticker(w))).toBeNull();
			expect(w.miro.calls).not.toContain('updateAppCard');
		},
	);

	test('the item archived while the card was being placed: null, no write', async () => {
		const w = setup();
		const gate = gateCreateAppCard(w.miro);
		const pending = put(w, ofSticker(w));
		await gate.entered;
		archive(w.plane, 'w1');
		gate.open();
		expect(await pending).toBeNull();
		expect(w.miro.calls).not.toContain('updateAppCard');
	});

	test('the card was deleted while it was being placed, and the item changed', async () => {
		const w = setup();
		const create = w.miro.createAppCard.bind(w.miro);
		let first = '';
		w.miro.createAppCard = async (boardId, card, place) => {
			const made = await create(boardId, card, place);
			if (first === '') {
				first = made;
				w.miro.boards.get(boardId)?.cards.delete(made);
				start(w);
			}
			return made;
		};
		await expect(put(w, ofSticker(w))).rejects.toMatchObject({
			name: 'MiroApiError',
			status: 404,
			method: 'PATCH',
			path: expect.stringContaining('/app_cards/'),
		});
		expect(owner(w, first)).toBeNull();
		expect(w.logs).toEqual([{ event: 'card.gone', tenant: 'acme', boardId: BOARD, cardId: first }]);
		const next = await cardIdOf(w, ofSticker(w));
		expect(next).not.toBe(first);
		expect(cardIds(w)).toEqual([next]);
	});

	/** Holds the second `memberNames`, the one of the card as of the fresh read, until `open()`. */
	function gateSecondCard(w: World) {
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const names = w.rt.memberNames.bind(w.rt);
		let asked = 0;
		w.rt.memberNames = async (ids) => {
			if (++asked === 2) {
				entered.resolve();
				await gate.promise;
			}
			return names(ids);
		};
		return { entered: entered.promise, open: () => gate.resolve() };
	}
	const gone = { name: 'MiroApiError', status: 404, method: 'PATCH' };

	test('the card was retired before the second write: it stays disabled', async () => {
		const w = setup();
		const gate = gateSecondCard(w);
		const pending = put(w, ofSticker(w));
		await gate.entered;
		w.plane.server.items.delete('w1');
		await w.store.cards.retire(w.rt, 'w1', w.log);
		gate.open();
		await expect(pending).rejects.toMatchObject(gone);
		expect(w.miro.cardsOn(BOARD).map((c) => c.card.status)).toEqual(['disabled']);
		// the one of retire
		expect(calls(w, 'updateAppCard')).toBe(1);
	});

	test('a sync found the card gone before the second write: it is not written again', async () => {
		const w = setup();
		const gate = gateSecondCard(w);
		const pending = put(w, ofSticker(w));
		await gate.entered;
		const [cardId] = cardIds(w) as [string];
		w.miro.boards.get(BOARD)?.cards.delete(cardId);
		start(w);
		await synced(w, 'w1');
		gate.open();
		await expect(pending).rejects.toMatchObject(gone);
		// the one of the sync
		expect(calls(w, 'updateAppCard')).toBe(1);
		expect(w.logs.filter((l) => l.event === 'card.gone')).toHaveLength(1);
	});

	test('a row without a hash is a row: the card is written', async () => {
		const w = setup();
		const db = new Database(':memory:');
		// what `Cards` reads of the store's table when it opens
		db.run('CREATE TABLE sources (tenant, board_id, item_id, work_item_id, card_id)');
		const cards = new Cards(db);
		const createLink = w.plane.createLink.bind(w.plane);
		w.plane.createLink = async (projectId, workItemId, link) => {
			db.run('UPDATE cards SET fields_hash = NULL');
			return createLink(projectId, workItemId, link);
		};
		const item = await w.rt.read(w.rt.project('p1')!, 'w1');
		const done = await cards.put(w.rt, item!, ofSticker(w), w.log);
		expect(done?.cardId).toBe(cardIds(w)[0] as string);
		expect(calls(w, 'updateAppCard')).toBe(1);
	});
});
