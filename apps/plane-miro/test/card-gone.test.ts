import { describe, expect, test } from 'bun:test';

import { bindItem, convertItems } from '../src/convert.ts';
import { handleCommentLinks } from '../src/links.ts';
import type { PlaneEvent } from '../src/plane/webhook.ts';
import { BOARD, cardUrl, placed, seedItem, type World, world, linksOf } from './world.ts';

const commentWithBoardLink: Extract<PlaneEvent, { kind: 'comment.created' }> = {
	kind: 'comment.created',
	tenant: 'acme',
	eventKey: 'c1',
	actorId: 'u1',
	projectId: 'p1',
	workItemId: 'w1',
	commentId: 'cm1',
	commentHtml: `<p><a href="https://miro.com/app/board/${BOARD}/">x</a></p>`,
};
const cardIds = (w: World) => w.miro.cardsOn(BOARD).map((c) => c.id);
const goneLogs = (w: World) => w.logs.filter((e) => e.event === 'card.gone');
const goneLog = (cardId: string) => ({
	event: 'card.gone',
	tenant: 'acme',
	boardId: BOARD,
	cardId,
});

describe('a card deleted on the board while the work item stayed the same', () => {
	test('"To Plane" on its sticker again puts a new card', async () => {
		const w = world({ keepSource: true });
		const convert = async () => {
			const request = { boardId: BOARD, boardName: 'Доска', projectId: 'p1', author: 'Аня' };
			const results = await convertItems(w.rt, w.store, { ...request, itemIds: ['101'] }, w.log);
			return results[0] as { ok: boolean; cardId: string };
		};
		const old = await convert();
		await w.miro.deleteItem(BOARD, old.cardId);
		const next = await convert();
		const again = await convert();
		expect(next.ok).toBe(true);
		expect(next.cardId).not.toBe(old.cardId);
		expect(again.cardId).toBe(next.cardId);
		expect(cardIds(w)).toEqual([next.cardId]);
		expect(goneLogs(w)).toEqual([goneLog(old.cardId)]);
		expect(linksOf(w.plane, 'fake-w-1')?.map((l) => l.url)).toEqual([
			cardUrl(BOARD, old.cardId),
			cardUrl(BOARD, next.cardId),
		]);
	});

	test('a new board link puts a new card', async () => {
		const w = world({ keepSource: true });
		seedItem(w.plane, 'w1');
		const old = await placed(w, 'w1');
		await w.miro.deleteItem(BOARD, old);
		await handleCommentLinks(w.rt, w.store, commentWithBoardLink, w.log);
		expect(cardIds(w)).toHaveLength(1);
		expect(cardIds(w)[0]).not.toBe(old);
		expect(goneLogs(w)).toEqual([goneLog(old)]);
		expect(w.logs.at(-1)).toEqual({
			event: 'link.card_placed',
			tenant: 'acme',
			boardId: BOARD,
			cardId: cardIds(w)[0],
		});
	});

	test('a board link takes the card that is still there', async () => {
		const w = world({ keepSource: true });
		seedItem(w.plane, 'w1');
		for (const itemId of ['101', '102']) {
			const request = { boardId: BOARD, boardName: 'Доска', itemId, projectId: 'p1' };
			await bindItem(w.rt, w.store, { ...request, workItemId: 'w1', author: 'Аня' }, w.log);
		}
		const [first, second] = cardIds(w).toSorted() as [string, string];
		await w.miro.deleteItem(BOARD, first);
		await handleCommentLinks(w.rt, w.store, commentWithBoardLink, w.log);
		expect(w.miro.calls.filter((c) => c === 'createAppCard')).toHaveLength(2);
		expect(w.logs.at(-1)).toEqual({
			event: 'link.card_placed',
			tenant: 'acme',
			boardId: BOARD,
			cardId: second,
		});
	});
});
