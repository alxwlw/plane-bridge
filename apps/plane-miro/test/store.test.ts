// Adapted from apps/plane-discord/test/store.test.ts.
import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tmpPath(): string {
	const dir = mkdtempSync(join(tmpdir(), 'plane-miro-store-'));
	dirs.push(dir);
	return join(dir, 'state.sqlite');
}

describe('Store: источники, токены', () => {
	test('источник читается только своим тенантом', () => {
		const s = new Store(':memory:');
		s.putSource('acme', 'uXjVb1=', '101', { workItemId: 'w1', projectId: 'p1', key: 'LAB-1' });
		expect(s.getSource('acme', 'uXjVb1=', '101')).toEqual({
			workItemId: 'w1',
			projectId: 'p1',
			key: 'LAB-1',
		});
		expect(s.getSource('beta', 'uXjVb1=', '101')).toBeNull();
	});

	test('повторный putSource заменяет задачу', () => {
		const s = new Store(':memory:');
		s.putSource('acme', 'uXjVb1=', '101', { workItemId: 'w1', projectId: 'p1', key: 'LAB-1' });
		s.putSource('acme', 'uXjVb1=', '101', { workItemId: 'w2', projectId: 'p2', key: 'LAB-2' });
		expect(s.getSource('acme', 'uXjVb1=', '101')).toEqual({
			workItemId: 'w2',
			projectId: 'p2',
			key: 'LAB-2',
		});
	});

	test('токен Miro команды заменяется новым', () => {
		const s = new Store(':memory:');
		s.putMiroToken('3458764500000000001', '1', 'old');
		s.putMiroToken('3458764500000000001', '2', 'new');
		expect(s.getMiroToken('3458764500000000001')).toBe('new');
		expect(s.getMiroToken('3458764500000000002')).toBeNull();
	});
});

describe('Store: a work item transferred to another project', () => {
	test('moveSources: project and key of every sticker of that item of that tenant, and how many', () => {
		const s = new Store(':memory:');
		const before = { workItemId: 'w1', projectId: 'p1', key: 'LAB-1' };
		s.putSource('acme', 'uXjVb1=', '101', before);
		s.putSource('acme', 'uXjVb2=', '102', before);
		s.putSource('acme', 'uXjVb1=', '103', { workItemId: 'w2', projectId: 'p1', key: 'LAB-2' });
		s.putSource('beta', 'uXjVb1=', '101', before);

		expect(s.moveSources('acme', 'w1', 'p2', 'WEB-9')).toBe(2);
		const after = { workItemId: 'w1', projectId: 'p2', key: 'WEB-9' };
		expect(s.getSource('acme', 'uXjVb1=', '101')).toEqual(after);
		expect(s.getSource('acme', 'uXjVb2=', '102')).toEqual(after);
		expect(s.getSource('acme', 'uXjVb1=', '103')).toEqual({
			workItemId: 'w2',
			projectId: 'p1',
			key: 'LAB-2',
		});
		expect(s.getSource('beta', 'uXjVb1=', '101')).toEqual(before);
		expect(s.moveSources('acme', 'w3', 'p2', '')).toBe(0);
	});
});

describe('Store: файл', () => {
	test('файл базы переживает переоткрытие', () => {
		const path = tmpPath();
		const a = new Store(path);
		a.deliveries.claim('k', 1000);
		a.putMiroToken('3458764500000000001', '1', 't');
		a.close();
		expect(() => a.deliveries.claim('other', 1000)).toThrow();
		const b = new Store(path);
		expect(b.getMiroToken('3458764500000000001')).toBe('t');
		expect(b.deliveries.claim('k', 2000)).toBe(false);
		b.close();
	});

	test('close сворачивает WAL: файла -wal на диске нет', () => {
		const path = tmpPath();
		const store = new Store(path);
		store.deliveries.touch('acme', 1);
		store.close();
		expect(existsSync(`${path}-wal`)).toBe(false);
	});

	test('файловая база открывается в режиме WAL', () => {
		const path = tmpPath();
		new Store(path).close();
		const probe = new Database(path, { readonly: true });
		expect(
			probe.query<{ journal_mode: string }, []>('PRAGMA journal_mode').get()?.journal_mode,
		).toBe('wal');
		probe.close();
	});
});
