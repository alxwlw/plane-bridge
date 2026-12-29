import { path, PlaneApiError, type Row } from '@alxwlw/plane-app/http';
import { describe, expect, test } from 'bun:test';

import { PlaneServer } from '../src/index.ts';

function seeded() {
	const server = new PlaneServer();
	server.addProject({ id: 'p', identifier: 'ENG' });
	server.addProject({ id: 'q', identifier: 'OPS' });
	const a = server.addItem({ project: 'p' });
	const b = server.addItem({ project: 'p' });
	const c = server.addItem({ project: 'q' });
	const http = server.http();
	const comments = (project: string, item: string) =>
		path`/projects/${project}/work-items/${item}/comments/`;
	return { server, http, a, b, c, comments };
}

const status = (call: Promise<unknown>) =>
	call.then(
		() => 0,
		(e: unknown) => (e instanceof PlaneApiError ? e.status : -1),
	);

const body = (source: string | null, id: string | null) => ({
	comment_html: '<p>x</p>',
	external_source: source,
	external_id: id,
});

describe('comments and links', () => {
	test('a repeated comment external_id clashes across the project, per source', async () => {
		const { server, http, a, b, c, comments } = seeded();
		const onA = comments('p', a.id);
		const first = await http.upsert(onA, body('s', 'x'));
		expect(first).toEqual({ id: 'fake-c-1', created: true });
		expect(await http.upsert(onA, body('s', 'x'))).toEqual({ id: 'fake-c-1', created: false });
		expect(await http.upsert(comments('p', b.id), body('s', 'x'))).toEqual({
			id: 'fake-c-1',
			created: false,
		});
		expect(server.commentsOf(b.id)).toEqual([]);
		expect((await http.upsert(onA, body('other', 'x'))).created).toBe(true);
		expect((await http.upsert(onA, { comment_html: 'x', external_id: 'x' })).created).toBe(true);
		expect((await http.upsert(onA, { comment_html: 'x', external_id: 'x' })).created).toBe(true);
		expect((await http.upsert(comments('q', c.id), body('s', 'x'))).created).toBe(true);
		// A source without an id is no pair either.
		expect((await http.upsert(onA, body('s', null))).created).toBe(true);
		expect((await http.upsert(onA, body('s', null))).created).toBe(true);
		server.comments.delete(first.id);
		expect((await http.upsert(comments('p', b.id), body('s', 'x'))).created).toBe(true);
		expect(server.createdComments.map((row) => row.issue)).toEqual([
			a.id,
			a.id,
			a.id,
			a.id,
			c.id,
			a.id,
			a.id,
			b.id,
		]);
		expect(server.createdComments[0]).toMatchObject({ comment_html: '<p>x</p>' });
	});

	test('two comments at once with one external_id are both written', async () => {
		const { server, http, a, comments } = seeded();
		const route = comments('p', a.id);
		const both = await Promise.all([
			http.upsert(route, body('s', 'x')),
			http.upsert(route, body('s', 'x')),
		]);
		expect(both.map((r) => r.created)).toEqual([true, true]);
		expect(server.commentsOf(a.id).map((row) => row.id)).toEqual(['fake-c-1', 'fake-c-2']);
	});

	test('comments are listed newest first', async () => {
		const { server, http, a, b, comments } = seeded();
		server.botId = 'bot-9';
		await http.upsert(comments('p', a.id), body('s', '1'));
		await http.upsert(comments('p', a.id), body('s', '2'));
		await http.upsert(comments('p', b.id), body('s', '3'));
		server.addComment({
			id: 'old',
			issue: a.id,
			comment_html: '<p>old</p>',
			created_at: '2026-10-01T00:00:00.000Z',
		});
		const rows = await http.listAll(comments('p', a.id));
		expect(rows.map((row) => [row.external_id, row.created_at, row.actor])).toEqual([
			['2', '2026-10-06T00:00:02.000Z', 'bot-9'],
			['1', '2026-10-06T00:00:01.000Z', 'bot-9'],
			[null, '2026-10-01T00:00:00.000Z', 'user-1'],
		]);
		expect(server.commentsOf(a.id).map((row) => row.external_id)).toEqual([null, '1', '2']);
	});

	test('one comment is read and edited through its own work item only', async () => {
		const { server, http, a, b, comments } = seeded();
		const seededRow = server.addComment({ issue: a.id, external_source: 's', external_id: 'k' });
		const route = path`/projects/p/work-items/${a.id}/comments/${seededRow.id}/`;
		const read = await http.request('GET', route);
		expect(read.body).toEqual({
			created_via: { id: 'fake-token', kind: 'api_token' },
			id: 'fake-c-1',
			project: 'p',
			issue: a.id,
			actor: 'user-1',
			comment_html: '<p>seeded</p>',
			external_source: 's',
			external_id: 'k',
			created_at: '2026-10-06T00:00:01.000Z',
		} satisfies Row);
		await http.request('PATCH', route, { body: { comment_html: '<p>edited</p>' } });
		expect(seededRow.comment_html).toBe('<p>edited</p>');
		const elsewhere = path`/projects/p/work-items/${b.id}/comments/${seededRow.id}/`;
		const unknown = path`/projects/p/work-items/${a.id}/comments/none/`;
		for (const gone of [elsewhere, unknown]) {
			expect(await status(http.request('GET', gone))).toBe(404);
			const edit = http.request('PATCH', gone, { body: { comment_html: 'n' } });
			expect(await status(edit)).toBe(403);
		}
		expect(seededRow.comment_html).toBe('<p>edited</p>');
		expect(await status(http.listAll(comments('p', 'missing')))).toBe(403);
	});

	test('the journal of created comments keeps what came through POST', async () => {
		const { server, http, a, comments } = seeded();
		const { id } = await http.upsert(comments('p', a.id), body('s', 'x'));
		await http.request('PATCH', path`/projects/p/work-items/${a.id}/comments/${id}/`, {
			body: { comment_html: '<p>edited</p>' },
		});
		expect(server.createdComments).toMatchObject([{ id, comment_html: '<p>x</p>' }]);
		expect(server.comments.get(id)?.comment_html).toBe('<p>edited</p>');
	});

	test('the same link twice on one work item is 400, on another one is created', async () => {
		const { server, http, a, b } = seeded();
		const links = (item: string) => path`/projects/p/work-items/${item}/links/`;
		const link = { url: 'https://example.com/1', title: 'one' };
		const post = (item: string) => http.request('POST', links(item), { body: link });
		expect((await post(a.id)).status).toBe(201);
		expect(await status(post(a.id))).toBe(400);
		expect((await post(b.id)).status).toBe(201);
		const other = { url: 'https://example.com/2', title: 'two' };
		await http.request('POST', links(a.id), { body: other });
		// The newest first.
		expect(await http.listAll(links(a.id))).toEqual([
			{ id: 'fake-k-3', project: 'p', issue: a.id, ...other },
			{ id: 'fake-k-1', project: 'p', issue: a.id, ...link },
		]);
		expect(server.linksOf(b.id).map((row) => row.id)).toEqual(['fake-k-2']);
	});

	test('a comment posted through the former project of a work item is not among its comments', async () => {
		const { server, http, a, comments } = seeded();
		server.addComment({ id: 'before', issue: a.id });
		server.addLink({ id: 'link', issue: a.id, url: 'https://example.com/1' });
		// Read before it leaves, so that the lists of the former project answer.
		await http.request('GET', path`/projects/p/work-items/${a.id}/`);
		server.transfer(a.id, 'q');
		const [old, now] = [comments('p', a.id), comments('q', a.id)];
		const posted = await http.request('POST', old, { body: { comment_html: '<p>late</p>' } });
		expect(posted.status).toBe(201);
		expect(posted.body).toMatchObject({ id: 'fake-c-1', project: 'p', issue: a.id });

		const ids = async (route: ReturnType<typeof comments>) =>
			(await http.listAll(route)).map((row) => row.id);
		expect(await ids(now)).toEqual(['before']);
		expect(await ids(old)).toEqual(['fake-c-1']);
		expect(server.commentsOf(a.id).map((row) => row.id)).toEqual(['before']);
		expect(await http.listAll(path`/projects/p/work-items/${a.id}/links/`)).toEqual([]);
		expect(await ids(path`/projects/q/work-items/${a.id}/links/`)).toEqual(['link']);
		expect(server.linksOf(a.id).map((row) => row.id)).toEqual(['link']);
		// Nor is it read or edited by its id through the new project.
		const stray = path`/projects/q/work-items/${a.id}/comments/fake-c-1/`;
		expect(await status(http.request('GET', stray))).toBe(404);
		const edit = http.request('PATCH', stray, { body: { comment_html: 'n' } });
		expect(await status(edit)).toBe(403);
		// A work item that is gone keeps its rows.
		server.items.delete(a.id);
		expect(server.commentsOf(a.id).map((row) => row.project)).toEqual(['q', 'p']);
		expect(server.linksOf(a.id).map((row) => row.id)).toEqual(['link']);
	});

	test('a comment posted through a former project is on the item after a transfer back to it', async () => {
		const { server, http, a, comments } = seeded();
		server.transfer(a.id, 'q');
		const posted = await http.request('POST', comments('p', a.id), {
			body: { comment_html: '<p>late</p>' },
		});
		expect(posted.status).toBe(201);
		expect(server.commentsOf(a.id)).toEqual([]);
		server.transfer(a.id, 'p');
		expect(server.commentsOf(a.id).map((row) => row.comment_html)).toEqual(['<p>late</p>']);
	});

	test('a comment external_id is unique in the project the comment is posted through', async () => {
		const { server, http, a, b, comments } = seeded();
		await http.upsert(comments('p', a.id), body('s', 'gone'));
		await http.upsert(comments('p', b.id), body('s', 'stayed'));
		server.transfer(a.id, 'q');
		const old = comments('p', a.id);

		expect(await http.upsert(comments('q', a.id), body('s', 'gone'))).toEqual({
			id: 'fake-c-1',
			created: false,
		});
		expect(await http.upsert(old, body('s', 'stayed'))).toEqual({
			id: 'fake-c-2',
			created: false,
		});
		expect(await http.upsert(old, body('s', 'gone'))).toEqual({ id: 'fake-c-3', created: true });
		expect(await http.upsert(old, body('s', 'gone'))).toEqual({ id: 'fake-c-3', created: false });
	});
});
