import { PlaneApiError } from '@alxwlw/plane-app/http';
import { spy } from '@alxwlw/plane-fake';
import { describe, expect, test } from 'bun:test';

import { publishReport, ReportRefused } from '../src/report/index.ts';
import {
	addItem,
	COLLECTION,
	READER,
	reportClient,
	reportDeps,
	reportServer,
	STRANGER,
	WEEK,
} from './report-world.ts';

function world() {
	const server = reportServer();
	addItem(server, { name: 'Ship the thing' });
	addItem(server);
	const { plane, calls } = reportClient(server);
	const spied = spy(plane);
	const { deps, sleeps } = reportDeps(plane);
	const pages = () => [...server.pages.values()];
	return { server, plane, calls, spied, deps, sleeps, pages };
}

const times = (calls: readonly string[], name: string) => calls.filter((c) => c === name).length;

describe('publishReport', () => {
	test('creates one locked page of the week; the next call finds it and reads no items', async () => {
		const { spied, deps, pages } = world();

		const made = await publishReport(deps, WEEK);

		expect(pages()).toEqual([
			expect.objectContaining({
				name: 'Week 2026-12-28 – 2027-01-03',
				collection_id: COLLECTION,
				is_locked: true,
				external_source: 'plane-hooks',
				external_id: 'weekly-report:2026-12-28',
				description_html: expect.stringContaining('Ship the thing'),
			}),
		]);
		expect(made).toEqual({ kind: 'created', pageId: pages()[0]?.id ?? '', items: 2 });

		spied.calls.length = 0;
		expect(await publishReport(deps, WEEK)).toEqual({
			kind: 'exists',
			pageId: pages()[0]?.id ?? '',
			items: null,
		});
		expect(spied.calls).toEqual(['findPages']);
	});

	test('an archived page counts, unless the call builds over it', async () => {
		const { server, deps, pages } = world();
		const old = server.addPage({
			collection_id: COLLECTION,
			name: 'Week 2026-12-28 – 2027-01-03',
			archived_at: '2027-01-05T00:00:00Z',
		});

		expect(await publishReport(deps, WEEK)).toMatchObject({ kind: 'exists', pageId: old.id });
		expect(await publishReport(deps, WEEK, { over: false })).toMatchObject({ kind: 'exists' });
		expect(pages()).toHaveLength(1);

		const made = await publishReport(deps, WEEK, { over: true });
		expect(made).toMatchObject({ kind: 'created', items: 2 });
		expect(made.pageId).not.toBe(old.id);
		// A page that is not archived counts for `over` too.
		expect(await publishReport(deps, WEEK, { over: true })).toMatchObject({
			kind: 'exists',
			pageId: made.pageId,
		});
		expect(pages()).toHaveLength(2);
	});

	test.each([
		['collection_missing', (w) => w.server.collections.delete(COLLECTION)],
		['collection_open', (w) => (w.server.collections.get(COLLECTION)!.access = 0)],
		['collection_readers', (w) => w.server.collections.get(COLLECTION)!.members.push(STRANGER)],
		['collection_members', (w) => (w.server.collections.get(COLLECTION)!.members = [])],
		['collection_members', (w) => (w.server.collections.get(COLLECTION)!.members = [READER])],
		['collection_members', (w) => (w.server.collections.get(COLLECTION)!.owned_by_id = STRANGER)],
		[
			'collection_readers',
			(w) => {
				const collection = w.server.collections.get(COLLECTION)!;
				collection.owned_by_id = STRANGER;
				collection.members = [STRANGER];
			},
		],
	] as Array<[ReportRefused['reason'], (w: ReturnType<typeof world>) => unknown]>)(
		'%s: refused before any item is read',
		async (reason, spoil) => {
			const w = world();
			spoil(w);

			const refused = await publishReport(w.deps, WEEK).catch((error: unknown) => error);

			expect(refused).toBeInstanceOf(ReportRefused);
			expect((refused as ReportRefused).reason).toBe(reason);
			expect((refused as ReportRefused).message).toBe(`report refused: ${reason}`);
			expect(w.spied.calls).not.toContain('items');
			expect(w.pages()).toEqual([]);
		},
	);

	test('fewer members than readers are fine', async () => {
		const { server, deps } = world();
		server.collections.get(COLLECTION)!.members = [server.botId];
		deps.tenant.weeklyReport.readers = [READER, STRANGER];

		expect(await publishReport(deps, WEEK)).toMatchObject({ kind: 'created' });
	});

	test('a member added while the page is built stops the creation', async () => {
		const { server, plane, spied, deps, pages } = world();
		const items = plane.items.bind(plane);
		plane.items = async (project) => {
			server.collections.get(COLLECTION)!.members.push(STRANGER);
			return items(project);
		};

		await expect(publishReport(deps, WEEK)).rejects.toMatchObject({
			reason: 'collection_readers',
		});
		expect(spied.calls).not.toContain('createPage');
		expect(pages()).toEqual([]);
	});

	/** Files a page of the week while the items are read, as another process would. */
	function filedMeanwhile(w: ReturnType<typeof world>, archived_at: string | null = null) {
		const items = w.plane.items.bind(w.plane);
		const made: string[] = [];
		w.plane.items = async (project) => {
			const title = 'Week 2026-12-28 – 2027-01-03';
			made.push(w.server.addPage({ collection_id: COLLECTION, name: title, archived_at }).id);
			return items(project);
		};
		return made;
	}

	test.each([false, true])(
		'a page filed while the report is built is found (over: %p)',
		async (over) => {
			const w = world();
			const made = filedMeanwhile(w);

			expect(await publishReport(w.deps, WEEK, { over })).toEqual({
				kind: 'exists',
				pageId: made[0] ?? '',
				items: null,
			});
			expect(w.spied.calls).not.toContain('createPage');
			expect(w.pages()).toHaveLength(1);
		},
	);

	test('a page archived while the report is built does not count for `over`', async () => {
		const w = world();
		filedMeanwhile(w, '2027-01-05T00:00:00Z');

		expect(await publishReport(w.deps, WEEK, { over: true })).toMatchObject({ kind: 'created' });
		expect(w.pages()).toHaveLength(2);
	});

	test('the guard is the last read before the creation', async () => {
		const { spied, deps } = world();

		await publishReport(deps, WEEK);

		expect(spied.calls.slice(-4)).toEqual(['findPages', 'collection', 'botId', 'createPage']);
	});

	test('an answer of the creation that is lost: the next call finds the page, not a second one', async () => {
		const { plane, spied, deps, sleeps, pages } = world();
		const create = plane.createPage.bind(plane);
		const lost = new PlaneApiError(500, 'POST', 'FAKE');
		plane.createPage = async (page) => {
			await create(page);
			throw lost;
		};

		await expect(publishReport(deps, WEEK)).rejects.toBe(lost);
		expect(times(spied.calls, 'createPage')).toBe(1);
		expect(sleeps).toEqual([]);

		expect(await publishReport(deps, WEEK)).toMatchObject({ kind: 'exists' });
		expect(pages()).toHaveLength(1);
	});

	test('a failed search for the page and a failed read of the collection are repeated', async () => {
		const { spied, deps, sleeps } = world();
		spied.failNext('findPages', new PlaneApiError(503, 'GET', 'FAKE'));
		spied.failNext('collection', new PlaneApiError(429, 'GET', 'FAKE'));
		spied.failNext('botId', new PlaneApiError(0, 'GET', 'FAKE'));

		expect(await publishReport(deps, WEEK)).toMatchObject({ kind: 'created' });
		expect(sleeps).toEqual([1000, 1000, 1000]);
	});
});
