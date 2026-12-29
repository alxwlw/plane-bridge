import type { LogEntry } from '@alxwlw/plane-kit/log';

import type { ChannelRoute, Tenant } from '../src/config.ts';
import { createPoster, type Delivery } from '../src/discord/poster.ts';
import { CHANNEL, type OutMessage } from '../src/discord/rest.ts';
import { createNotifier } from '../src/notify.ts';
import type { PlaneEvent, WorkItemSnapshot } from '../src/plane/webhook.ts';
import { createRuntime } from '../src/runtime.ts';
import { Store } from '../src/store.ts';
import type { ThreadLinks } from '../src/thread-links.ts';
import { FakeDiscord } from './fake-discord.ts';
import { addProjects, FakePlane, setMembers } from './fake-plane.ts';

export const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
// Plane side
export const PROJECT = ID(1);
export const OTHER_PROJECT = ID(2);
export const ITEM = ID(100);
export const MOD_A = ID(21);
export const MOD_B = ID(22);
export const ALICE = ID(10);
export const BOB = ID(11);
export const CAROL = ID(12); // in Plane, not in the user table
export const BOT = ID(13);
export const S_STARTED = ID(31);
export const S_DONE = ID(32);
export const S_DONE_2 = ID(33);
export const S_CANCEL = ID(34);
export const S_BACKLOG = ID(35);
// Discord side
export const D_ALICE = '110000000000000001';
export const D_BOB = '110000000000000002';
export const D_BOT = '110000000000000003';
export const GUILD = '120000000000000001';
export const FORUM = '130000000000000001';
export const TEXT = '130000000000000002';
export const ANNOUNCE = '130000000000000003';
export const FORUM_2 = '130000000000000004';
export const VOICE = '130000000000000005';
export const PLANE_URL = 'https://plane.example.com';
export const LINK = `[Открыть в Plane](<${PLANE_URL}/example-ws/browse/LAB-41/>)`;

export const route = (channelId: string, over: Partial<ChannelRoute> = {}): ChannelRoute => ({
	channelId,
	projectId: PROJECT,
	moduleId: null,
	events: ['created', 'closed', 'mention'],
	createIn: 'project',
	...over,
});
export const tenantOf = (channels: ChannelRoute[], id = 'initech'): Tenant => ({
	id,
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
	channels,
	users: [
		{ plane: ALICE, discord: D_ALICE },
		{ plane: BOB, discord: D_BOB },
	],
});
/** The same tenant writing English. */
export const english = (tenant: Tenant): Tenant => ({ ...tenant, locale: 'en' });
export const mentionTag = (id: string, node = 'n') =>
	`<mention-component id="${node}" entity_identifier="${id}" entity_name="user_mention"></mention-component>`;
export const mentionHtml = (...ids: string[]) =>
	`<p>${ids.map((id, i) => mentionTag(id, `n${i}`)).join(' ')} привет</p>`;
export const snapshot = (over: Partial<WorkItemSnapshot> = {}): WorkItemSnapshot => ({
	id: ITEM,
	projectId: PROJECT,
	sequenceId: 41,
	name: 'Название',
	stateId: S_STARTED,
	assignees: [],
	descriptionHtml: null,
	...over,
});

export class SpyPlane extends FakePlane {
	moduleCalls: Array<readonly string[]> = [];
	override async getWorkItemModules(p: string, w: string, ids: readonly string[]) {
		this.moduleCalls.push(ids);
		return super.getWorkItemModules(p, w, ids);
	}
}

export function setup(
	channels: ChannelRoute[] = [route(FORUM)],
	tenant: Tenant = tenantOf(channels),
	urls: { planeUrl?: string; planeWebUrl?: string } = {},
) {
	const plane = new SpyPlane();
	const { server } = plane;
	server.botId = BOT;
	addProjects(plane, [{ id: PROJECT, identifier: 'LAB', name: 'Lab', archived: false }]);
	for (const [id, name, group] of [
		[S_STARTED, 'In Progress', 'started'],
		[S_DONE, 'Done', 'completed'],
		[S_DONE_2, 'Released', 'completed'],
		[S_CANCEL, 'Cancelled', 'cancelled'],
		[S_BACKLOG, 'Backlog', 'backlog'],
	] as const)
		server.addState({ id, project: PROJECT, name, group });
	setMembers(
		plane,
		{ id: ALICE, displayName: 'Alice', avatarUrl: null },
		{ id: BOB, displayName: 'Bob', avatarUrl: null },
		{ id: CAROL, displayName: 'Carol', avatarUrl: null },
	);
	server.addItem({
		id: ITEM,
		project: PROJECT,
		sequence_id: 41,
		name: 'Название',
		state: S_STARTED,
		description_html: null,
	});
	const discord = new FakeDiscord();
	for (const [id, type] of [
		[FORUM, CHANNEL.FORUM],
		[FORUM_2, CHANNEL.MEDIA],
		[TEXT, CHANNEL.TEXT],
		[ANNOUNCE, CHANNEL.ANNOUNCEMENT],
		[VOICE, 2],
	] as const)
		discord.channels.set(id, { id, type, parentId: null, guildId: GUILD, name: 'c' });
	return build(plane, discord, tenant, urls);
}

export const clock = { t: Date.now() };

/** One notifier for every tenant given; `tenant` of the result is the first one. */
export function build(
	plane: SpyPlane,
	discord: FakeDiscord,
	tenants: Tenant | readonly [Tenant, ...Tenant[]],
	urls: { planeUrl?: string; planeWebUrl?: string } = {},
) {
	const all = Array.isArray(tenants) ? tenants : [tenants as Tenant];
	const tenant = all[0]!;
	discord.now = () => clock.t;
	const store = new Store(':memory:');
	const logs: LogEntry[] = [];
	const links = store.threadLinks({
		applicationId: discord.applicationId,
		log: (e) => logs.push(e),
	});
	const runtimeOf = (t: Tenant) =>
		createRuntime(t, { planeUrl: urls.planeUrl ?? PLANE_URL, plane, now: () => clock.t });
	const poster = createPoster({
		discord,
		applicationId: discord.applicationId,
		links,
		log: (e) => logs.push(e),
		now: () => clock.t,
	});
	const notify = createNotifier({
		runtimes: new Map(all.map((t) => [t.id, runtimeOf(t)])),
		poster,
		links,
		store,
		planeUrl: urls.planeUrl ?? PLANE_URL,
		planeWebUrl: urls.planeWebUrl ?? PLANE_URL,
		log: (e) => logs.push(e),
	});
	return { plane, discord, links, store, logs, notify, poster, tenant };
}

/** Binds a thread the way `/plane-link` does. */
export const bindThread = (
	links: ThreadLinks,
	channelId: string,
	threadId: string,
	workItemId = ITEM,
) => links.bind({ tenant: 'initech', workItemId, channelId, threadId, projectId: PROJECT });
/** The threads bound to `ITEM`, as [channel, thread]. */
export const boundThreads = (links: ThreadLinks) =>
	links.ofItem('initech', ITEM).map((l) => [l.channelId, l.threadId]);

export const runAll = async (deliveries: Delivery[]) => {
	for (const d of deliveries) await d.run();
};
export const created = (over: Partial<WorkItemSnapshot> = {}, actorId = CAROL): PlaneEvent => ({
	kind: 'workitem.created',
	tenant: 'initech',
	eventKey: 'issue.created:x',
	actorId,
	item: snapshot(over),
});
export const updated = (
	previous: Extract<PlaneEvent, { kind: 'workitem.updated' }>['previous'],
	over: Partial<WorkItemSnapshot> = {},
	actorId = CAROL,
): PlaneEvent => ({
	kind: 'workitem.updated',
	tenant: 'initech',
	eventKey: 'issue.updated:x',
	actorId,
	item: snapshot(over),
	previous,
});
export const comment = (commentHtml: string | null, actorId = CAROL): PlaneEvent => ({
	kind: 'comment.created',
	tenant: 'initech',
	eventKey: 'comment.created:c1',
	actorId,
	projectId: PROJECT,
	workItemId: ITEM,
	commentId: ID(200),
	commentHtml,
});
export const transferred = (projectId: string, workItemId = ITEM): PlaneEvent => ({
	kind: 'workitem.transferred',
	tenant: 'initech',
	eventKey: `issue.transferred:${workItemId}:d1`,
	workItemId,
	projectId,
});
export const agentMention = (commentId: string | null = ID(200)): PlaneEvent => ({
	kind: 'agent.mention',
	tenant: 'initech',
	eventKey: 'agent_run:r1',
	projectId: PROJECT,
	workItemId: ITEM,
	commentId,
	runId: ID(300),
});
/** Every recorded sendMessage as [channel, message], the message exactly as sent: the poster adds the nonce. */
export const sentRaw = (discord: FakeDiscord) =>
	discord.callsOf('sendMessage') as Array<[string, OutMessage]>;
/** The same without the delivery nonce: the nonce has its own tests, the rest of the suite pins content. */
export const sent = (discord: FakeDiscord) =>
	sentRaw(discord).map(([channel, { nonce: _nonce, ...message }]) => [channel, message] as const);
