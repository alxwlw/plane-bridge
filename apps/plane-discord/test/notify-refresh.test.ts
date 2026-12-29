// A project or state created after the cache was loaded: the lookup reads Plane once more, then gives up.
import type { LogEntry } from '@alxwlw/plane-kit/log';
import { describe, expect, spyOn, test } from 'bun:test';

import type { Tenant } from '../src/config.ts';
import { createPoster, type Delivery } from '../src/discord/poster.ts';
import { CHANNEL, type OutMessage } from '../src/discord/rest.ts';
import { createNotifier } from '../src/notify.ts';
import type { ProjectSummary, StateSummary } from '../src/plane/client.ts';
import type { PlaneEvent } from '../src/plane/webhook.ts';
import { createRuntime, type TenantRuntime } from '../src/runtime.ts';
import { Store } from '../src/store.ts';
import { userMap } from '../src/text.ts';
import { FakeDiscord } from './fake-discord.ts';
import { addProjects, FakePlane, setMembers } from './fake-plane.ts';

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const PROJECT = ID(1);
const ITEM = ID(100);
const S_STARTED = ID(31);
const S_DONE = ID(32);
const TEXT = '130000000000000002';
const GUILD = '120000000000000001';
const project: ProjectSummary = { id: PROJECT, identifier: 'LAB', name: 'Lab', archived: false };
const other: ProjectSummary = { id: ID(2), identifier: 'OTH', name: 'Other', archived: false };
const started: StateSummary = { id: S_STARTED, name: 'In Progress', group: 'started' };
const done: StateSummary = { id: S_DONE, name: 'Done', group: 'completed' };
const tenant: Tenant = {
	id: 'initech',
	guildId: GUILD,
	workspace: 'example-ws',
	locale: 'ru',
	workspaceId: ID(900),
	auth: { clientId: 'client', clientSecret: 'secret', appInstallationId: ID(901) },
	webhookSecret: 'hook',
	serviceChannelId: null,
	createIn: 'project',
	silenceHours: 72,
	hiddenProjects: [],
	projects: null,
	hiddenLabels: [],
	channels: [
		{
			channelId: TEXT,
			projectId: PROJECT,
			moduleId: null,
			events: ['created', 'closed', 'mention'],
			createIn: 'project',
		},
	],
	users: [],
};

/** `plane.server` is what Plane answers; change it after a first read to age the cache. */
function world(opts: { projects: ProjectSummary[]; states?: StateSummary[] }) {
	const plane = new FakePlane();
	plane.server.addItem({
		id: ITEM,
		project: PROJECT,
		sequence_id: 41,
		name: 'Название',
		state: S_STARTED,
		description_html: null,
	});
	setMembers(plane, { id: ID(12), displayName: 'Carol', avatarUrl: null });
	addProjects(plane, opts.projects);
	for (const state of opts.states ?? [started, done])
		plane.server.addState({ ...state, project: PROJECT });
	const asked = { projects: 0, states: 0 };
	const listProjects = plane.listProjects.bind(plane);
	plane.listProjects = () => {
		asked.projects++;
		return listProjects();
	};
	const listStates = plane.listStates.bind(plane);
	plane.listStates = (projectId) => {
		asked.states++;
		return listStates(projectId);
	};
	const discord = new FakeDiscord();
	discord.channels.set(TEXT, {
		id: TEXT,
		type: CHANNEL.TEXT,
		parentId: null,
		guildId: GUILD,
		name: 'c',
	});
	// No gap between reloads: a lookup that reloads when it need not is then seen in `asked`.
	const runtime = createRuntime(tenant, {
		planeUrl: 'https://plane.example.com',
		plane,
		minGapMs: 0,
	});
	const logs: LogEntry[] = [];
	const store = new Store(':memory:');
	const links = store.threadLinks({
		applicationId: discord.applicationId,
		log: (e) => logs.push(e),
	});
	const notify = createNotifier({
		runtimes: new Map([['initech', runtime]]),
		poster: createPoster({
			discord,
			applicationId: discord.applicationId,
			links,
			log: (e) => logs.push(e),
		}),
		links,
		store,
		planeUrl: 'https://plane.example.com',
		planeWebUrl: 'https://plane.example.com',
		log: (e) => logs.push(e),
	});
	return { notify, discord, plane, runtime, asked, logs };
}
/** A pass of the item; with no hidden labels it asks Plane nothing. */
const pass = async (rt: TenantRuntime) => (await rt.item(rt.project(PROJECT)!, ITEM))!;
const snapshot = (stateId = S_STARTED) => ({
	id: ITEM,
	projectId: PROJECT,
	sequenceId: 41,
	name: 'Название',
	stateId,
	assignees: [],
	descriptionHtml: null,
});
const created: PlaneEvent = {
	kind: 'workitem.created',
	tenant: 'initech',
	eventKey: 'issue.created:x',
	actorId: ID(12),
	item: snapshot(),
};
const closed: PlaneEvent = {
	kind: 'workitem.updated',
	tenant: 'initech',
	eventKey: 'issue.updated:x',
	actorId: ID(12),
	item: snapshot(S_DONE),
	previous: { stateId: S_STARTED },
};
const mention: PlaneEvent = {
	kind: 'agent.mention',
	tenant: 'initech',
	eventKey: 'agent_run:r1',
	projectId: PROJECT,
	workItemId: ITEM,
	commentId: null,
	runId: ID(300),
};
const runAll = async (deliveries: Delivery[]) => {
	for (const d of deliveries) await d.run();
};
const texts = (discord: FakeDiscord) =>
	(discord.callsOf('sendMessage') as Array<[string, OutMessage]>).map(([, m]) => m.content);

describe('кэш проектов и состояний: обновление при промахе', () => {
	test('проект есть в кэше → в обход кэша не спрашиваем', async () => {
		const { notify, discord, runtime, asked } = world({ projects: [project] });
		await runtime.lists(runtime.project(PROJECT)!);
		await runAll(await notify(created));
		expect(asked.projects).toBe(1);
		expect(texts(discord)).toHaveLength(1);
	});

	test('проекта нет в кэше, но он появился в Plane → второй запрос в обход кэша, доставка есть', async () => {
		const { notify, discord, plane, runtime, asked } = world({ projects: [other] });
		await runtime.lists(runtime.project(other.id)!);
		addProjects(plane, [project]);
		await runAll(await notify(created));
		expect(asked.projects).toBe(2);
		expect(texts(discord)[0]).toContain('**LAB-41** Название');
	});

	test('проекта нет и после обновления → ровно один повтор и notify.skip unknown_project', async () => {
		const { notify, discord, asked, logs } = world({ projects: [] });
		expect(await notify(created)).toEqual([]);
		expect(asked.projects).toBe(2);
		expect(discord.calls).toEqual([]);
		expect(logs).toContainEqual({
			event: 'notify.skip',
			level: 'error',
			tenant: 'initech',
			reason: 'unknown_project',
			eventKey: 'issue.created:x',
		});
	});

	test('упоминание бота: проект появился после загрузки кэша → ответ про Discord, а не «проект не найден»', async () => {
		const { notify, plane, runtime, asked } = world({ projects: [other] });
		await runtime.lists(runtime.project(other.id)!);
		addProjects(plane, [project]);
		await runAll(await notify(mention));
		expect(asked.projects).toBe(2);
		expect(plane.server.activities).toEqual([{ run: ID(300), body: `→ Discord: ${TEXT}` }]);
	});

	test('состояние создано после загрузки → закрытие замечено после обновления', async () => {
		const { notify, discord, plane, runtime, asked } = world({
			projects: [project],
			states: [started],
		});
		await runtime.state(await pass(runtime), S_STARTED);
		plane.server.addState({ ...done, project: PROJECT });
		await runAll(await notify(closed));
		expect(asked.states).toBe(2);
		expect(texts(discord)[0]).toContain('Задача закрыта');
	});

	test('состояние есть в кэше → в обход кэша не спрашиваем', async () => {
		const { notify, runtime, asked } = world({ projects: [project] });
		await runtime.state(await pass(runtime), S_DONE);
		await notify(closed);
		expect(asked.states).toBe(1);
	});

	test('состояния нет и после обновления → notify.skip unknown_state, один повтор', async () => {
		const { notify, asked, logs } = world({ projects: [project] });
		expect(await notify({ ...closed, item: snapshot(ID(77)) } as PlaneEvent)).toEqual([]);
		expect(asked.states).toBe(2);
		expect(logs).toContainEqual({
			event: 'notify.skip',
			level: 'error',
			tenant: 'initech',
			reason: 'unknown_state',
			eventKey: 'issue.updated:x',
		});
	});
});

describe('участники: спрашиваются только те, кого нет в таблице пользователей', () => {
	test('автор из таблицы → сообщение с упоминанием, участники не спрошены', async () => {
		const { notify, discord, plane, runtime } = world({ projects: [project] });
		runtime.users = userMap([{ plane: ID(12), discord: '150000000000000012' }]);
		const asked = spyOn(plane, 'listMembers');
		await runAll(await notify(created));
		expect(texts(discord)[0]).toContain('Задача создана · <@150000000000000012>');
		expect(asked).not.toHaveBeenCalled();
	});
});
