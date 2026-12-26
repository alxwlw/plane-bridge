import { PlaneApiError } from '@alxwlw/plane-app/http';
import { describe, expect, test } from 'bun:test';

import type { VercelPreview } from '../src/vercel.ts';
import { tenantOf } from './config-fixture.ts';
import { deliveryWorld } from './delivery-world.ts';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const OTHER_SHA = 'fedcba9876543210fedcba9876543210fedcba98';

const PREVIEW: VercelPreview = {
	project: 'web',
	repo: 'acme/api',
	branch: 'feat/ENG-1-retries',
	url: 'https://web-abc-example.vercel.app',
	sha: SHA,
};

function text(w: ReturnType<typeof deliveryWorld>, id: string): string[] {
	return w.plane.server.commentsOf(id).map((c) => c.comment_html ?? '');
}

describe('handlePreview', () => {
	test('первое превью — комментарий; новое — тот же комментарий с новой ссылкой; то же — noop', async () => {
		const w = deliveryWorld();
		const id = w.item('ENG-1', 'In Progress');
		w.gh.pull({
			repo: 'acme/api',
			number: 7,
			title: 'ENG-1 retries',
			head: PREVIEW.branch as string,
		});

		expect(await w.delivery.preview(PREVIEW)).toEqual([{ key: 'ENG-1', action: 'created' }]);
		expect(text(w, id)).toEqual([
			'<p>Превью <code>web</code>: <a href="https://web-abc-example.vercel.app">https://web-abc-example.vercel.app</a> · ветка <code>feat/ENG-1-retries</code> · <code>0123456</code></p>',
		]);
		expect(w.commentIds(id)).toEqual([`preview:${id}:web`]);
		expect(w.plane.server.commentsOf(id)[0]?.external_source).toBe('plane-hooks');

		const next = { ...PREVIEW, url: 'https://web-def-example.vercel.app', sha: OTHER_SHA };
		expect(await w.delivery.preview(next)).toEqual([{ key: 'ENG-1', action: 'updated' }]);
		expect(text(w, id)).toEqual([
			'<p>Превью <code>web</code>: <a href="https://web-def-example.vercel.app">https://web-def-example.vercel.app</a> · ветка <code>feat/ENG-1-retries</code> · <code>fedcba9</code></p>',
		]);

		expect(await w.delivery.preview(next)).toEqual([{ key: 'ENG-1', action: 'noop' }]);
		expect(w.plane.server.commentsOf(id)).toHaveLength(1);
	});

	test('два проекта Vercel одной ветки — два комментария', async () => {
		const w = deliveryWorld();
		const id = w.item('ENG-1', 'In Progress');
		await w.delivery.preview(PREVIEW);
		await w.delivery.preview({
			...PREVIEW,
			project: 'docs',
			url: 'https://docs-abc-example.vercel.app',
		});
		expect(w.commentIds(id)).toEqual([`preview:${id}:web`, `preview:${id}:docs`]);
		// A second project's preview does not touch the first one's comment.
		expect(text(w, id)[0]).toContain('https://web-abc-example.vercel.app');
	});

	test('ветка без PR — ключ из имени ветки; репозиторий без App тоже', async () => {
		const w = deliveryWorld();
		const id = w.item('ENG-1', 'In Progress');
		expect(await w.delivery.preview(PREVIEW)).toEqual([{ key: 'ENG-1', action: 'created' }]);
		expect(w.gh.calls).toContain('openPullsForBranch acme/api feat/ENG-1-retries');
		const other = w.item('ENG-2', 'In Progress');
		const noApp = { ...PREVIEW, repo: 'other/api', branch: 'feat/ENG-2-x' };
		expect(await w.delivery.preview(noApp)).toEqual([{ key: 'ENG-2', action: 'created' }]);
		expect(w.gh.calls.some((call) => call.includes('other/api'))).toBe(false);
		expect(w.commentIds(other)).toEqual([`preview:${other}:web`]);
		expect(w.commentIds(id)).toHaveLength(1);
	});

	test('превью без repo — ключ из имени ветки; без ветки — пусто', async () => {
		const w = deliveryWorld();
		const id = w.item('ENG-1', 'In Progress');
		expect(await w.delivery.preview({ ...PREVIEW, repo: null })).toEqual([
			{ key: 'ENG-1', action: 'created' },
		]);
		expect(w.gh.calls).toEqual([]);
		expect(await w.delivery.preview({ ...PREVIEW, branch: null })).toEqual([]);
		expect(w.plane.server.commentsOf(id)).toHaveLength(1);
	});

	test('ключи открытого PR — из заголовка и ветки; ключ из описания PR — без комментария', async () => {
		const w = deliveryWorld();
		const inTitle = w.item('ENG-2', 'In Progress');
		const inBranch = w.item('ENG-1', 'In Progress');
		const inBody = w.item('ENG-3', 'In Progress');
		w.gh.pull({
			repo: 'acme/api',
			number: 7,
			title: 'ENG-2 retries',
			body: 'Also ENG-3',
			head: PREVIEW.branch as string,
		});
		const result = await w.delivery.preview(PREVIEW);
		expect(result.map((r) => r.key).sort()).toEqual(['ENG-1', 'ENG-2']);
		expect(w.commentIds(inTitle)).toHaveLength(1);
		expect(w.commentIds(inBranch)).toHaveLength(1);
		expect(w.plane.server.commentsOf(inBody)).toEqual([]);
	});

	test('неизвестный ключ и tenant без delivery — ничего не пишут', async () => {
		const w = deliveryWorld();
		expect(await w.delivery.preview(PREVIEW)).toEqual([]);
		const off = deliveryWorld({ tenant: tenantOf({ delivery: null }) });
		const id = off.item('ENG-1', 'In Progress');
		expect(await off.delivery.preview(PREVIEW)).toEqual([]);
		expect(off.plane.server.commentsOf(id)).toEqual([]);
	});

	test('комментарий создан параллельно (409) — обновляется, а не дублируется', async () => {
		let unseen = false;
		const w = deliveryWorld({
			wrapPlane: (plane) =>
				new Proxy(plane, {
					get: (target, name) => {
						if (name === 'listComments' && unseen) return async () => [];
						const member = Reflect.get(target, name);
						return typeof member === 'function' ? member.bind(target) : member;
					},
				}),
		});
		const id = w.item('ENG-1', 'In Progress');
		await w.delivery.preview(PREVIEW);
		const next = { ...PREVIEW, url: 'https://web-def-example.vercel.app' };
		// The list was read before the other delivery's comment appeared.
		unseen = true;
		expect(await w.delivery.preview(next)).toEqual([{ key: 'ENG-1', action: 'updated' }]);
		// The second create is the one Plane answered 409 to.
		expect(w.plane.calls.filter((call) => call === 'createComment')).toHaveLength(2);
		expect(w.plane.server.commentsOf(id)).toHaveLength(1);
		expect(text(w, id)[0]).toContain('web-def-example');
	});

	test('ссылка не http(s) — показывается кодом, а не ссылкой', async () => {
		const w = deliveryWorld();
		const id = w.item('ENG-1', 'In Progress');
		await w.delivery.preview({ ...PREVIEW, url: 'javascript:alert(1)' });
		expect(text(w, id)[0]).toContain('<code>javascript:alert(1)</code>');
		expect(text(w, id)[0]).not.toContain('<a ');
	});

	// The 404 is canned: live Plane keeps it for an archived work item, yet lists the comments of one all the same
	// (scripts/probe-plane.ts, row 14). A deleted one is 403 (DX-330).
	test('задача недоступна (404) — пропускается с предупреждением, остальные получают комментарий', async () => {
		let gone = '';
		const w = deliveryWorld({
			wrapPlane: (plane) =>
				new Proxy(plane, {
					get: (target, name) => {
						if (name === 'listComments')
							return async (_project: string, itemId: string) => {
								if (itemId === gone) throw new PlaneApiError(404, 'GET', '/comments/');
								return target.listComments(_project, itemId);
							};
						const member = Reflect.get(target, name);
						return typeof member === 'function' ? member.bind(target) : member;
					},
				}),
		});
		gone = w.item('ENG-2', 'In Progress');
		const ok = w.item('ENG-1', 'In Progress');
		w.gh.pull({
			repo: 'acme/api',
			number: 7,
			title: 'ENG-2 ENG-1',
			head: PREVIEW.branch as string,
		});
		const result = await w.delivery.preview(PREVIEW);
		expect(result).toEqual([{ key: 'ENG-1', action: 'created' }]);
		expect(w.commentIds(ok)).toHaveLength(1);
		expect(w.warns).toEqual([{ reason: 'plane_not_found:ENG', entry: { project: 'ENG' } }]);
	});

	// DX-330: the live Plane answers 403 for a deleted work item, which reads as «the bot is not in the project».
	test.failing(
		'DX-330: задача удалена после чтения по ключу — предупреждение, что её нет',
		async () => {
			const w = deliveryWorld();
			const id = w.item('ENG-1', 'In Progress');
			const read = w.plane.getWorkItemByKey.bind(w.plane);
			w.plane.getWorkItemByKey = async (key) => {
				const item = await read(key);
				w.plane.server.items.delete(id);
				return item;
			};
			expect(await w.delivery.preview(PREVIEW)).toEqual([]);
			expect(w.warns).toEqual([{ reason: 'plane_not_found:ENG', entry: { project: 'ENG' } }]);
		},
	);

	test('текст экранируется: имя проекта и ветка с разметкой', async () => {
		const w = deliveryWorld();
		const id = w.item('ENG-1', 'In Progress');
		await w.delivery.preview({ ...PREVIEW, project: 'w<b>', branch: 'feat/ENG-1-<i>' });
		expect(text(w, id)[0]).toContain('<code>w&lt;b&gt;</code>');
		expect(text(w, id)[0]).toContain('<code>feat/ENG-1-&lt;i&gt;</code>');
	});
});
