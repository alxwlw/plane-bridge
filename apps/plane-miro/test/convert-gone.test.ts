// The sticker's recorded work item is no longer there: the conversion makes a new one in the recorded project.
import { PlaneApiError } from '@alxwlw/plane-app/http';
import { describe, expect, test } from 'bun:test';

import { convertItems, type ConvertRequest } from '../src/convert.ts';
import { BOARD, linksOf, world } from './world.ts';

const req = (ids: string[], over: Partial<ConvertRequest> = {}): ConvertRequest => ({
	boardId: BOARD,
	boardName: 'Доска',
	projectId: 'p1',
	author: 'Аня',
	itemIds: ids,
	...over,
});
/** What the card viewer of the front answers for the card. */
async function viewed(w: ReturnType<typeof world>, cardId: string) {
	const query = `board=${encodeURIComponent(BOARD)}&item=${cardId}`;
	const res = await w.call('GET', `/miro/api/card?${query}`);
	return { status: res.status, body: (await res.json()) as unknown };
}
const addP2 = (w: ReturnType<typeof world>) => {
	w.plane.server.addProject({ id: 'p2', identifier: 'TWO', name: 'Второй' });
	w.plane.server.addState({ id: 's2', project: 'p2', name: 'Todo', group: 'unstarted' });
};

describe('convertItems: the recorded item is gone', () => {
	/** The recorded item goes away as `gone` says, then its sticker is converted again, naming another project. */
	const recreated = async (gone: (w: ReturnType<typeof world>) => void) => {
		const w = world({ keepSource: true });
		addP2(w);
		const old = (await convertItems(w.rt, w.store, req(['101']), w.log))[0] as { cardId: string };
		gone(w);
		const r = (await convertItems(w.rt, w.store, req(['101'], { projectId: 'p2' }), w.log))[0];
		expect(r).toMatchObject({ ok: true, key: 'LAB-2' });
		expect(w.plane.server.createdItems.map((i) => [i.id, i.project])).toEqual([
			['fake-w-1', 'p1'],
			['fake-w-2', 'p1'],
		]);
		const next = (r as { cardId: string }).cardId;
		expect(next).not.toBe(old.cardId);
		expect(w.store.getSource('acme', BOARD, '101')).toMatchObject({
			workItemId: 'fake-w-2',
			projectId: 'p1',
			key: 'LAB-2',
		});
		expect(linksOf(w.plane, 'fake-w-2')?.[0]?.url).toContain(next);
		// the new card is the new item's and the sticker's
		expect(await viewed(w, next)).toMatchObject({ status: 200, body: { key: 'LAB-2' } });
		expect((await convertItems(w.rt, w.store, req(['101']), w.log))[0]).toMatchObject({
			cardId: next,
		});
	};
	const remove = (w: ReturnType<typeof world>) => void w.plane.server.items.delete('fake-w-1');

	test.failing('a deleted item is made again in the recorded project (DX-330)', () =>
		recreated(remove),
	);

	// Plane refuses the read of a deleted item (DX-330); the rule is what follows a read that finds none.
	test('after a read that finds no item: a new item in the recorded project, with a new source and card', () =>
		recreated((w) => {
			remove(w);
			const read = w.plane.getWorkItem.bind(w.plane);
			w.plane.getWorkItem = async (projectId, workItemId) =>
				workItemId === 'fake-w-1' ? null : read(projectId, workItemId);
		}));

	test('the new item is the source before its first read: a failed read leaves it recorded', async () => {
		const w = world({ keepSource: true });
		await convertItems(w.rt, w.store, req(['101']), w.log);
		remove(w);
		// the recorded item is not found, and the read of the new one fails
		w.plane.getWorkItem = async (_projectId, workItemId) => {
			if (workItemId === 'fake-w-1') return null;
			throw new PlaneApiError(503, 'GET', '/x');
		};
		expect((await convertItems(w.rt, w.store, req(['101']), w.log))[0]).toMatchObject({
			error: 'plane_failed',
		});
		expect(w.store.getSource('acme', BOARD, '101')).toMatchObject({
			workItemId: 'fake-w-2',
			key: '',
		});
	});
});
