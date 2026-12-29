// A request of Intake as the runtime reads it, and the token scopes of the assembled service.
import { PlaneAuthError } from '@alxwlw/plane-app';
import { PlaneApiError } from '@alxwlw/plane-app/http';
import { describe, expect, test } from 'bun:test';

import type { Tenant } from '../src/config.ts';
import { createApp } from '../src/index.ts';
import { createRuntime, type TenantRuntime } from '../src/runtime.ts';
import { Store } from '../src/store.ts';
import { configOf } from './config-fixture.ts';
import { chatInputPayload } from './discord-harness.ts';
import { addProjects, archive, FakePlane } from './fake-plane.ts';
import { GUILD, P_LAB, setup } from './interactions-world.ts';

const PROJECT = 'project-a';
const HIDDEN = 'project-b';
const SECRET_LABEL = 'label-secret';
const LONG_AGO = '2026-01-01T00:00:00Z';

/** A Plane with one project that takes requests, seen by a tenant that files into Intake. */
function world(over: Partial<Tenant> = {}) {
	const plane = new FakePlane();
	const { server } = plane;
	addProjects(plane, [{ id: PROJECT, identifier: 'AAA', name: 'A', archived: false }]);
	server.projects.get(PROJECT)!.intake_view = true;
	server.addState({
		id: 'todo',
		project: PROJECT,
		name: 'Todo',
		group: 'unstarted',
		default: true,
	});
	server.addItem({ id: 'plain', project: PROJECT, sequence_id: 1, name: 'An ordinary item' });
	const request = (id: string, sequence_id: number, labels: string[] = ['label-other']) =>
		server.addRequest({ id, project: PROJECT, sequence_id, name: `name of ${id}`, labels });
	request('asked', 2);
	const tenant: Tenant = {
		...configOf().tenants[0]!,
		createIn: 'intake',
		hiddenProjects: [HIDDEN],
		...over,
	};
	const rt = createRuntime(tenant, { planeUrl: 'https://plane.example.com', plane });
	return { plane, server, rt, calls: plane.calls, request, project: rt.project(PROJECT)! };
}

const failureOf = (promise: Promise<unknown>) =>
	promise.then(
		() => {
			throw new Error('expected a rejection');
		},
		(error: unknown) => error as PlaneApiError,
	);
const hiddenLabels = [{ projectId: PROJECT, labelId: SECRET_LABEL }];

describe('read of a request', () => {
	test('one without a decision is read through its Intake record', async () => {
		const { rt, calls, project } = world();
		expect(await rt.read(project, 'asked')).toMatchObject({
			id: 'asked',
			projectId: PROJECT,
			sequenceId: 2,
			name: 'name of asked',
			labels: ['label-other'],
		});
		expect(calls).toEqual(['getWorkItem', 'getIntakeItem']);
	});

	test('by id alone it is not read: the 404 stays, and Intake is not asked', async () => {
		const { rt, calls, project } = world();
		const error = await failureOf(rt.readById(project, 'asked'));
		expect(error.status).toBe(404);
		expect(calls).toEqual(['getWorkItem']);
	});

	test('a declined one is read too', async () => {
		const { rt, server, project } = world();
		server.decide('asked', -1);
		expect(await rt.read(project, 'asked')).toMatchObject({ id: 'asked', sequenceId: 2 });
	});

	test('a tenant without Intake keeps the 404, and Intake is not asked', async () => {
		const { rt, calls, project } = world({ createIn: 'project' });
		const error = await failureOf(rt.read(project, 'asked'));
		expect(error.status).toBe(404);
		expect(calls).toEqual(['getWorkItem']);
	});

	test('whether the tenant uses Intake is asked at the time of the read', async () => {
		const { rt, project } = world({ createIn: 'project' });
		rt.tenant = { ...rt.tenant, createIn: 'intake' };
		expect(await rt.read(project, 'asked')).toMatchObject({ id: 'asked' });
	});

	test('an ordinary item is read with one request', async () => {
		const { rt, calls, project } = world();
		expect(await rt.read(project, 'plain')).toMatchObject({ id: 'plain', sequenceId: 1 });
		expect(calls).toEqual(['getWorkItem']);
	});

	test('an item that is in neither place throws the 404 of the first read', async () => {
		const { rt, plane, calls, project } = world();
		archive(plane, 'plain');
		const error = await failureOf(rt.read(project, 'plain'));
		expect(error.status).toBe(404);
		expect(error.message).toContain('/work-items/plain/');
		expect(calls).toEqual(['getWorkItem', 'getIntakeItem']);
	});

	test('a refusal other than 404 is thrown as it is, without asking Intake', async () => {
		const { rt, calls, project } = world();
		expect((await failureOf(rt.read(project, 'gone'))).status).toBe(403);
		expect(calls).toEqual(['getWorkItem']);
	});

	test('a 404 of the token endpoint is no answer about the item: thrown as it is', async () => {
		const { rt, plane, calls, project } = world();
		const refused = new PlaneAuthError(404);
		plane.failNext('getWorkItem', refused);
		await expect(rt.read(project, 'asked')).rejects.toBe(refused);
		expect(calls).toEqual(['getWorkItem']);
	});

	test('a request with a hidden label is null to read, item and request', async () => {
		const { rt, request, project } = world({ hiddenLabels });
		request('secret', 3, [SECRET_LABEL]);
		expect(await rt.read(project, 'secret')).toBeNull();
		expect(await rt.item(project, 'secret')).toBeNull();
		expect(await rt.request(project, 'secret')).toBeNull();
		expect(await rt.item(project, 'asked')).toMatchObject({ id: 'asked' });
	});
});

describe('request', () => {
	test('one without a decision: pending, with its item', async () => {
		const { rt, calls, project } = world();
		expect(await rt.request(project, 'asked')).toMatchObject({
			status: 'pending',
			duplicateOf: null,
			item: { id: 'asked', sequenceId: 2, name: 'name of asked' },
		});
		expect(calls).toEqual(['getIntakeItem']);
	});

	test('a duplicate names the original', async () => {
		const { rt, server, project } = world();
		server.decide('asked', 2, 'plain');
		expect(await rt.request(project, 'asked')).toMatchObject({
			status: 'duplicate',
			duplicateOf: 'plain',
			item: { id: 'asked' },
		});
	});

	test('no record and an item that reads: accepted, after its snooze had run out', async () => {
		const { rt, server, project } = world();
		server.decide('asked', 1);
		server.intakes.get('asked')!.snoozed_till = LONG_AGO;
		expect(await rt.request(project, 'asked')).toMatchObject({
			status: 'accepted',
			duplicateOf: null,
			item: { id: 'asked', stateId: 'todo' },
		});
	});

	test('no record and an item that is not shown: null', async () => {
		const { rt, server, calls, project } = world();
		server.decide('asked', 0);
		server.intakes.get('asked')!.snoozed_till = LONG_AGO;
		expect(await rt.request(project, 'asked')).toBeNull();
		expect(calls).toEqual(['getIntakeItem', 'getWorkItem']);
	});

	test('no record, and an item refused with 403, as a deleted one is: null', async () => {
		const { rt, calls, project } = world();
		expect(await rt.request(project, 'gone')).toBeNull();
		expect(calls).toEqual(['getIntakeItem', 'getWorkItem']);
	});

	test('no record, and any other failure of the item read is thrown', async () => {
		const { rt, plane, project } = world();
		for (const refused of [
			new PlaneApiError(429, 'GET', '/work-items/'),
			new PlaneApiError(500, 'GET', '/work-items/'),
			new PlaneAuthError(403),
			new PlaneAuthError(404),
		]) {
			plane.failNext('getWorkItem', refused);
			await expect(rt.request(project, 'gone')).rejects.toBe(refused);
		}
	});

	test('a refusal of the Intake record itself is thrown, and the item is not asked', async () => {
		const { rt, plane, calls, project } = world();
		const refused = new PlaneApiError(403, 'GET', '/intake-issues/');
		plane.failNext('getIntakeItem', refused);
		await expect(rt.request(project, 'asked')).rejects.toBe(refused);
		expect(calls).toEqual(['getIntakeItem']);
	});

	test('no record, and the item that reads carries a hidden label: null', async () => {
		const { rt, server, request, project } = world({ hiddenLabels });
		request('secret', 3, [SECRET_LABEL]);
		server.decide('secret', 1);
		server.intakes.delete('secret');
		expect(await rt.request(project, 'secret')).toBeNull();
	});

	test('a plain object is not a pass', () => {
		const calls = (rt: TenantRuntime) => [
			// @ts-expect-error a project id is not a pass
			() => rt.request({ projectId: HIDDEN }, 'asked'),
		];
		expect(calls).toBeFunction();
	});
});

describe('/plane KEY of a request', () => {
	test('the card of one without a decision has no state', async () => {
		const w = await setup();
		const { server } = w.plane;
		server.addRequest({ id: 'asked', project: P_LAB, sequence_id: 5, name: 'Sign in fails' });
		await w.ask(
			chatInputPayload({
				id: w.ids.next(),
				guildId: GUILD,
				name: 'plane',
				options: [{ name: 'key', type: 3, value: 'LAB-5' }],
			}),
		);
		await w.settle();
		const [, reply] = w.discord.callsOf('editOriginal')[0] as [
			string,
			{ embeds: Array<{ title: string; fields: Array<{ value: string }> }> },
		];
		expect(reply.embeds[0]?.title).toBe('LAB-5 Sign in fails');
		expect(reply.embeds[0]?.fields[0]?.value).toBe('—');
	});
});

describe('the scopes of the token requests', () => {
	const BASE =
		'projects:read projects.work_items:read projects.work_items:write ' +
		'projects.work_items.comments:read projects.work_items.comments:write projects.states:read ' +
		'projects.members:read projects.modules:read workspaces.members:read agents.runs:read ' +
		'agents.runs:write agents.run_activities:read agents.run_activities:write';

	test('of two tenants of one installation, only the one on Intake asks for its scopes', async () => {
		const [acme] = configOf().tenants;
		const of = (id: string, guildId: string, createIn: Tenant['createIn']): Tenant => ({
			...acme!,
			id,
			guildId,
			createIn,
			auth: { ...acme!.auth, clientId: `${id}-client` },
		});
		const asked: Array<[string, string | null]> = [];
		const json = (body: unknown) => new Response(JSON.stringify(body));
		const app = createApp(
			{
				...configOf(),
				tenants: [
					of('plain', '111111111111111111', 'project'),
					of('triaged', '111111111111111112', 'intake'),
				],
			},
			{
				store: new Store(':memory:'),
				log: () => {},
				now: () => 0,
				gateway: () => ({ start: () => {}, stop: async () => {} }),
				fetch: async (url, init) => {
					const { pathname } = new URL(url);
					if (pathname === '/auth/o/token/') {
						const basic = new Headers(init.headers).get('authorization')!.slice('Basic '.length);
						const [client] = Buffer.from(basic, 'base64').toString().split(':');
						asked.push([client!, new URLSearchParams(String(init.body)).get('scope')]);
						return json({ access_token: 't', expires_in: 36_000 });
					}
					return json({ app_bot: 'bot', results: [], next_page_results: false });
				},
			},
		);
		await app.ticks!.find((tick) => tick.name === 'warm')!.run();
		expect(asked.toSorted(([a], [b]) => a.localeCompare(b))).toEqual([
			['plain-client', BASE],
			['triaged-client', `${BASE} projects.intakes:read projects.intakes:write`],
		]);
	});
});
