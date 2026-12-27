// The recorder and the wiki, the history and the comments: what it asks of a live Plane to set such a stage, and what of
// the wiki it removes, over the stand-in.
import { path, type PlaneHttp } from '@alxwlw/plane-app/http';
import { describe, expect, test } from 'bun:test';

import { type Given, idOf, type Scenario } from '../src/index.ts';
import { fenced, liveStage, patient } from '../src/live.ts';
import { httpOver } from '../src/server.ts';
import { ADDRESS, KEY, LivePlane, SLUG } from './live-plane.ts';
import { appOf, clock, run } from './record-run.ts';

const given: Given = {
	items: [
		{ ref: 'moved', name: 'moved on', moved: 'started' },
		{ ref: 'closed', name: 'closed and kept', moved: 'completed', archived: true },
		{ ref: 'far', name: 'of the other', project: 'other' },
	],
	comments: [
		{ ref: 'near', on: 'moved', comment_html: '<p>near</p>' },
		{ ref: 'away', on: 'far', comment_html: '<p>away</p>' },
	],
	collections: [
		{ ref: 'shown', access: 'public' },
		{ ref: 'hidden', access: 'private' },
	],
	pages: [
		{ ref: 'filed', collection: 'hidden', name: 'filed' },
		{ ref: 'old', collection: 'shown', name: 'put away', archived: true },
	],
};

/** A stage over the stand-in behind the fence of the recorder, and the transport the scenarios of the run would use. */
async function staged(plane = new LivePlane()) {
	const mine = new Set<string>();
	const pages = new Set<string>();
	const fetch = fenced(patient(plane.fetch, clock()), mine, pages);
	const http = httpOver((input, init) => {
		const headers = { ...(init.headers as Record<string, string>), 'X-API-Key': KEY };
		const url = input.replace('http://plane.fake', ADDRESS).replace('/fake/', `/${SLUG}/`);
		return fetch(url, { ...init, headers });
	});
	const stage = await liveStage(http, { made: (id) => mine.add(id), pages });
	return { plane, stage, http, mine, pages };
}

const names = (plane: LivePlane) => [...plane.server.collections.values()].map((row) => row.name);
const writes = (plane: LivePlane, from = 0) =>
	plane.asked.slice(from).filter(({ method }) => method !== 'GET');

describe('the stage of the report', () => {
	test('items are moved before they are archived, and commented in their own project', async () => {
		const { plane, stage } = await staged();
		const before = plane.asked.length;
		const world = await stage.arrange(given);
		const [main, other] = plane.made;
		const id = (ref: string) => idOf(world, ref);
		const at = (project: string | undefined, ref: string) =>
			`/projects/${project}/work-items/${id(ref)}/`;
		const asked = writes(plane, before).map(({ method, path: to, body }) => [method, to, body]);
		expect(asked.filter(([method]) => method === 'PATCH')).toEqual([
			['PATCH', at(main, 'moved'), { state: world.state.started }],
			['PATCH', at(main, 'closed'), { state: world.state.completed }],
		]);
		const patched = asked.findIndex(([, to]) => to === at(main, 'closed'));
		const archived = asked.findIndex(([, to]) => to === `${at(main, 'closed')}archive/`);
		expect(patched).toBeLessThan(archived);
		expect(asked.filter(([, to]) => String(to).endsWith('/comments/'))).toEqual([
			['POST', `${at(main, 'moved')}comments/`, { comment_html: '<p>near</p>' }],
			['POST', `${at(other, 'far')}comments/`, { comment_html: '<p>away</p>' }],
		]);
		expect(plane.server.comments.get(id('near'))?.issue).toBe(id('moved'));
		expect(plane.server.comments.get(id('away'))?.issue).toBe(id('far'));
		expect(asked.filter(([, to]) => to === '/collections/')).toEqual([
			['POST', '/collections/', { name: 'ZZFAKE shown', access: 0 }],
			['POST', '/collections/', { name: 'ZZFAKE hidden', access: 1 }],
		]);
		expect(plane.server.collections.get(id('shown'))?.access).toBe(0);
		expect(plane.server.collections.get(id('hidden'))?.access).toBe(1);
		const owned = plane.server.collections.get(id('hidden'));
		expect([owned?.owned_by_id, owned?.members]).toEqual([plane.me, [plane.me]]);
	});

	test('pages are made in their collections and archived, and drop removes each of them', async () => {
		const { plane, stage, pages } = await staged();
		const before = plane.asked.length;
		const world = await stage.arrange(given);
		const id = (ref: string) => idOf(world, ref);
		const asked = writes(plane, before).filter(({ path: to }) => to.startsWith('/pages/'));
		expect(asked.map(({ method, path: to, body }) => [method, to, body])).toEqual([
			[
				'POST',
				'/pages/',
				{ name: 'filed', description_html: '<p></p>', collection_id: id('hidden') },
			],
			[
				'POST',
				'/pages/',
				{ name: 'put away', description_html: '<p></p>', collection_id: id('shown') },
			],
			['POST', `/pages/${id('old')}/archive/`, {}],
		]);
		expect(plane.server.pages.get(id('filed'))?.archived_at).toBeNull();
		expect(plane.server.pages.get(id('old'))?.archived_at).not.toBeNull();
		expect([...pages]).toEqual([id('filed'), id('old')]);
		// Plane refuses to archive an archived page here: it is deleted all the same.
		expect(await stage.drop()).toEqual([]);
		expect(plane.server.pages.size).toBe(0);
	});

	test('nothing is made beside a collection of an earlier run', async () => {
		const plane = new LivePlane();
		const old = plane.server.addCollection({ name: 'ZZFAKE earlier' });
		const failed = await staged(plane).then(() => null, String);
		expect(failed).toContain(`nothing is made, there is a collection already: ${old.id}`);
		expect(writes(plane)).toEqual([]);
	});

	test('the fence lets a write into the wiki of the run only', async () => {
		const { plane, stage, http } = await staged();
		const world = await stage.arrange({ collections: [{ ref: 'own', access: 'private' }] });
		const [notes] = plane.server.collections.keys();
		const theirs = plane.server.addPage({ collection_id: notes!, name: 'theirs' });
		const before = plane.asked.length;
		const page = (collection: string) => ({ name: 'p', collection_id: collection });
		const refused = [
			http.request('POST', path`/collections/`, { body: { name: 'notes', access: 1 } }),
			http.request('POST', path`/pages/`, { body: page(notes!) }),
			http.request('POST', path`/pages/${theirs.id}/archive/`),
			http.request('DELETE', path`/pages/${theirs.id}/`),
			http.request('DELETE', path`/collections/${notes!}/`),
			http.request('PATCH', path`/members/`),
			// Only a POST makes a thing: the name and the collection of the body open no other method.
			http.request('PATCH', path`/collections/`, { body: { name: 'ZZFAKE x' } }),
			http.request('DELETE', path`/pages/`, { body: page(idOf(world, 'own')) }),
		];
		const failures = await Promise.all(refused.map((call) => call.then(() => 'sent', String)));
		expect(failures.filter((failure) => failure === 'sent')).toEqual([]);
		expect(plane.asked.length).toBe(before);
		await http.request('POST', path`/pages/`, { body: page(idOf(world, 'own')) });
		expect(plane.asked.length).toBe(before + 1);
	});

	test('a creation Plane refuses reaches its sender, and is not the run’s', async () => {
		const { plane, stage, http, mine, pages } = await staged();
		const world = await stage.arrange({ collections: [{ ref: 'own', access: 'private' }] });
		const before = [mine.size, pages.size];
		const body = { name: 'p', collection_id: idOf(world, 'own') };
		plane.instead = () => Response.json({ id: 'taken' }, { status: 409 });
		const answer = await http.request('POST', path`/pages/`, { body, allowed: [409] });
		expect(answer).toEqual({ status: 409, body: { id: 'taken' } });
		expect([mine.size, pages.size]).toEqual(before);
	});

	test('drop removes the pages and the collections of the run, and nothing else of the wiki', async () => {
		const { plane, stage, http } = await staged();
		const world = await stage.arrange({ collections: [{ ref: 'own', access: 'private' }] });
		const [notes] = plane.server.collections.keys();
		const theirs = plane.server.addPage({ collection_id: notes!, name: 'theirs' });
		const body = { name: 'p', collection_id: idOf(world, 'own') };
		const made = await http.request('POST', path`/pages/`, { body });
		const { id } = made.body as { id: string };
		expect(await stage.drop()).toEqual([]);
		expect([...plane.server.pages.keys()]).toEqual([theirs.id]);
		expect(plane.server.pages.get(theirs.id)?.archived_at).toBeNull();
		expect([...plane.server.collections.keys()]).toEqual([notes!]);
		const removal = writes(plane).filter(({ path: to }) => to.startsWith(`/pages/${id}/`));
		expect(removal.map(({ method, path: to }) => [method, to])).toEqual([
			['POST', `/pages/${id}/archive/`],
			['DELETE', `/pages/${id}/`],
		]);
	});

	test('what drop cannot remove is named', async () => {
		const { plane, stage, http } = await staged();
		const world = await stage.arrange({ collections: [{ ref: 'own', access: 'private' }] });
		const own = idOf(world, 'own');
		const made = await http.request('POST', path`/pages/`, {
			body: { name: 'p', collection_id: own },
		});
		const { id } = made.body as { id: string };
		plane.instead = ({ method }) =>
			method === 'DELETE' ? Response.json({}, { status: 403 }) : undefined;
		const left = await stage.drop();
		expect(left).toEqual([`page ${id}`, `collection ${own}`, ...plane.made]);
		expect(names(plane)).toContain('ZZFAKE own');
	});

	for (const [kind, answer] of [
		['no answer', () => 'lost' as const],
		['504', () => Response.json({}, { status: 504 })],
	] as const)
		test(`a page made and answered by ${kind} is removed with the run, and no other page`, async () => {
			const { plane, stage, http } = await staged();
			const world = await stage.arrange({ collections: [{ ref: 'own', access: 'private' }] });
			const [notes] = plane.server.collections.keys();
			const theirs = plane.server.addPage({ collection_id: notes!, name: 'theirs' });
			const own = idOf(world, 'own');
			// The page is there, whatever the sender hears.
			plane.instead = ({ method, path: to }) => {
				if (method !== 'POST' || to !== '/pages/') return undefined;
				plane.server.addPage({ collection_id: own, name: 'lost' });
				return answer();
			};
			const body = { name: 'lost', collection_id: own };
			const heard = await http.request('POST', path`/pages/`, { body }).then(() => 'made', String);
			expect(heard).not.toBe('made');
			plane.instead = () => undefined;
			// The list holds the page of others too: it does not become the run's.
			await http.listAll(path`/pages/`);
			const deleted = http.request('DELETE', path`/pages/${theirs.id}/`);
			expect(await deleted.then(() => 'sent', String)).not.toBe('sent');
			expect(await stage.drop()).toEqual([]);
			expect([...plane.server.pages.keys()]).toEqual([theirs.id]);
			expect(plane.server.pages.get(theirs.id)?.archived_at).toBeNull();
			expect(writes(plane).filter(({ path: to }) => to.includes(theirs.id))).toEqual([]);
		});

	test('without the list of pages every collection of the run is named for its pages', async () => {
		const { plane, stage, http } = await staged();
		const world = await stage.arrange({ collections: [{ ref: 'own', access: 'private' }] });
		plane.instead = ({ method, path: to }) =>
			method === 'GET' && to === '/pages/' ? Response.json({}, { status: 500 }) : undefined;
		// What Plane answered is what the caller gets.
		const refused = await http.listAll(path`/pages/`).catch((error: unknown) => error);
		expect(refused).toMatchObject({ status: 500 });
		expect(await stage.drop()).toEqual([`pages of collection ${idOf(world, 'own')}`]);
		expect(names(plane)).not.toContain('ZZFAKE own');
	});

	test('a run without a collection asks for no pages', async () => {
		const { plane, stage } = await staged();
		await stage.arrange({});
		expect(await stage.drop()).toEqual([]);
		expect(plane.asked.filter(({ path: to }) => to === '/pages/')).toEqual([]);
	});

	test('without the list of collections every one of the run is named', async () => {
		const { plane, stage } = await staged();
		const world = await stage.arrange({ collections: [{ ref: 'own', access: 'private' }] });
		plane.instead = ({ method, path: to }) =>
			method === 'GET' && to === '/collections/' ? Response.json({}, { status: 500 }) : undefined;
		expect(await stage.drop()).toEqual([`collection ${idOf(world, 'own')}`]);
	});

	test('what is left is said by its kind', async () => {
		const reads: Scenario<PlaneHttp> = {
			name: 'a page is made',
			given: { collections: [{ ref: 'own', access: 'private' }] },
			run: async (http, w) => {
				const body = { name: 'p', collection_id: idOf(w, 'own') };
				await http.request('POST', path`/pages/`, { body });
			},
		};
		const plane = new LivePlane();
		plane.instead = ({ method }) =>
			method === 'DELETE' ? Response.json({}, { status: 403 }) : undefined;
		const { code, lines } = await run(plane, { apps: [appOf(reads)] });
		expect(code).toBe(1);
		const said = lines
			.filter((line) => line.startsWith('MAY BE LEFT'))
			.map((line) => line.replace(/^.*by hand: the (\w+) .*$/, '$1'));
		expect(said).toEqual(['page', 'collection', 'project', 'project']);
	});

	test('two scenarios may not give a collection one name', async () => {
		const one: Scenario<PlaneHttp> = {
			name: 'one',
			given: { collections: [{ ref: 'same', access: 'private' }] },
			run: () => Promise.resolve(),
		};
		const plane = new LivePlane();
		const { lines } = await run(plane, { apps: [appOf(one, { ...one, name: 'two' })] });
		expect(lines).toEqual([
			'not recorded: the collection ZZFAKE same is in two scenarios: one, two',
		]);
	});

	test('a recording keeps the history, the members, the own pages and the access of a collection', async () => {
		const reads: Scenario<PlaneHttp> = {
			name: 'the report is read',
			given: {
				items: [{ ref: 'moved', name: 'moved on', moved: 'started' }],
				collections: [{ ref: 'own', access: 'private' }],
				pages: [{ ref: 'old', collection: 'own', name: 'put away', archived: true }],
			},
			run: async (http, w) => {
				const item = idOf(w, 'moved');
				const own = idOf(w, 'own');
				await http.listAll(path`/projects/${w.main}/work-items/${item}/activities/`);
				await http.request('GET', path`/collections/${own}/`);
				await http.listAll(path`/collections/${own}/members/`);
				const body = { name: 'p', collection_id: own };
				await http.request('POST', path`/pages/`, { body });
				await http.listAll(path`/pages/`);
			},
		};
		const plane = new LivePlane();
		// The list of pages is that of the workspace: what is not the run’s stays out of a tape.
		const [notes] = plane.server.collections.keys();
		plane.server.addPage({ collection_id: notes!, name: 'Jane: minutes' });
		const { code, tapes } = await run(plane, { apps: [appOf(reads)] });
		expect(code).toBe(0);
		const [tape] = [...tapes.values()];
		const [history, collection, members, , pages] = tape!.exchanges.map((e) => e.answer) as [
			{ results: Array<Record<string, unknown>> },
			{ access: number; owned_by_id: string },
			Array<{ member: string }>,
			unknown,
			{ results: Array<{ name: string }>; total_count: number },
		];
		expect(history.results.map((row) => [row.verb, row.field])).toEqual([
			['created', null],
			['updated', 'state'],
		]);
		expect([collection.access, collection.owned_by_id]).toEqual([1, tape!.world.me]);
		expect(members.map((row) => row.member)).toEqual([tape!.world.me]);
		expect([pages.results.map((row) => row.name), pages.total_count]).toEqual([
			['p', 'put away'],
			2,
		]);
		expect(JSON.stringify(tape)).not.toContain('Jane');
	});
});
