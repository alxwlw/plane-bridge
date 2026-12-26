import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { convertItems } from '../src/convert.ts';
import { Store } from '../src/store.ts';
import { BOARD, seedItem, world } from './world.ts';

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tmpPath(): string {
	const dir = mkdtempSync(join(tmpdir(), 'plane-miro-upgrade-'));
	dirs.push(dir);
	return join(dir, 'state.sqlite');
}

/** The two tables as the former image creates them. */
const FORMER_SCHEMA = [
	`CREATE TABLE sources (
		tenant TEXT NOT NULL,
		board_id TEXT NOT NULL,
		item_id TEXT NOT NULL,
		work_item_id TEXT NOT NULL,
		project_id TEXT NOT NULL,
		key TEXT NOT NULL,
		card_id TEXT,
		PRIMARY KEY (tenant, board_id, item_id)
	)`,
	`CREATE TABLE cards (
		board_id TEXT NOT NULL,
		card_id TEXT NOT NULL,
		tenant TEXT NOT NULL,
		work_item_id TEXT NOT NULL,
		project_id TEXT NOT NULL,
		fields_hash TEXT,
		PRIMARY KEY (board_id, card_id)
	)`,
	'CREATE INDEX cards_by_item ON cards (tenant, work_item_id)',
];
const insertCard = (db: Database, cardId: string) =>
	db
		.query(
			`INSERT INTO cards (board_id, card_id, tenant, work_item_id, project_id, fields_hash)
			VALUES (?, ?, 'acme', 'w1', 'p1', NULL)`,
		)
		.run(BOARD, cardId);
const insertSource = (db: Database, itemId: string, cardId: string, tenant = 'acme', of = 'w1') =>
	db
		.query(
			`INSERT INTO sources (tenant, board_id, item_id, work_item_id, project_id, key, card_id)
			VALUES (?, ?, ?, ?, 'p1', 'LAB-7', ?)`,
		)
		.run(tenant, BOARD, itemId, of, cardId);

function raw<T>(path: string, run: (db: Database) => T): T {
	const db = new Database(path, { create: true });
	try {
		// seeding needs no durability, and an fsync per statement costs seconds on a busy machine
		db.run('PRAGMA synchronous = OFF');
		return run(db);
	} finally {
		db.close();
	}
}
const former = (path: string, run: (db: Database) => void = () => {}) =>
	raw(path, (db) => {
		for (const statement of FORMER_SCHEMA) db.run(statement);
		run(db);
	});
const stickerOf = (path: string, cardId: string) =>
	raw(
		path,
		(db) =>
			db
				.query<{ item_id: string | null }, [string]>('SELECT item_id FROM cards WHERE card_id = ?')
				.get(cardId)?.item_id,
	);

/** A card of work item w1 on the board, put there by hand: the database knows nothing of it. */
async function board() {
	const before = world({ keepSource: true });
	seedItem(before.plane, 'w1');
	const card = { title: 'LAB-7 x', status: 'connected' as const, fields: [] };
	const cardId = await before.miro.createAppCard(BOARD, card, { x: 0, y: 0, parentId: null });
	before.miro.calls.length = 0;
	return { before, cardId };
}

/** Converts sticker 101 on a new start: the card it answers with and what it asked of Miro. */
async function converted(path: string, before: ReturnType<typeof world>) {
	const store = new Store(path);
	const w = world({ keepSource: true }, { store, plane: before.plane, miro: before.miro });
	const request = { boardId: BOARD, boardName: 'Доска', projectId: 'p1', author: 'Аня' };
	const results = await convertItems(w.rt, store, { ...request, itemIds: ['101'] }, w.log);
	store.close();
	return results[0];
}

describe('a database of the former image', () => {
	test('a sticker converted by the former image keeps its card', async () => {
		const { before, cardId } = await board();
		const path = tmpPath();
		former(path, (db) => {
			insertSource(db, '101', cardId);
			insertCard(db, cardId);
		});
		expect(await converted(path, before)).toMatchObject({ ok: true, cardId });
		expect(before.miro.calls).not.toContain('createAppCard');
	}, 30_000);

	test('a row the former image wrote after a rollback is adopted on the next start', async () => {
		const { before, cardId } = await board();
		const path = tmpPath();
		new Store(path).close();
		raw(path, (db) => {
			insertSource(db, '101', cardId);
			insertCard(db, cardId);
		});
		expect(await converted(path, before)).toMatchObject({ ok: true, cardId });
		expect(before.miro.calls).not.toContain('createAppCard');
	}, 30_000);

	test('only the sticker of the same tenant, board, card and work item is adopted', () => {
		const path = tmpPath();
		former(path, (db) => {
			for (const cardId of ['900', '901', '902', '903']) insertCard(db, cardId);
			insertSource(db, 'other-tenant', '900', 'beta');
			insertSource(db, 'other-item', '901', 'acme', 'w2');
			insertSource(db, 'other-board', '902');
			db.run("UPDATE sources SET board_id = 'other=' WHERE item_id = 'other-board'");
			insertSource(db, 'own', '903');
		});
		new Store(path).close();
		expect(['900', '901', '902', '903'].map((id) => stickerOf(path, id))).toEqual([
			null,
			null,
			null,
			'own',
		]);
	}, 30_000);

	test('a card placed by this image keeps its sticker across a restart', async () => {
		const { before } = await board();
		const path = tmpPath();
		const first = await converted(path, before);
		expect(await converted(path, before)).toEqual(first);
		expect(before.miro.calls.filter((c) => c === 'createAppCard')).toHaveLength(1);
	}, 30_000);

	test("a sticker's new work item clears the card id the former image wrote", () => {
		const path = tmpPath();
		former(path, (db) => {
			insertSource(db, '101', '900');
		});
		const store = new Store(path);
		store.putSource('acme', BOARD, '101', { workItemId: 'w2', projectId: 'p1', key: 'LAB-8' });
		store.close();
		expect(raw(path, (db) => db.query('SELECT card_id FROM sources').all())).toEqual([
			{ card_id: null },
		]);
	}, 30_000);

	test('the former image can still work on the database', () => {
		const path = tmpPath();
		new Store(path).close();
		raw(path, (db) => {
			insertCard(db, '900');
			insertSource(db, '101', '900');
			expect(db.query('SELECT work_item_id, project_id, key, card_id FROM sources').all()).toEqual([
				{ work_item_id: 'w1', project_id: 'p1', key: 'LAB-7', card_id: '900' },
			]);
		});
	}, 30_000);
});
