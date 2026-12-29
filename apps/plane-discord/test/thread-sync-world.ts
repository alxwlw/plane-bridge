// A thread bound to a work item, its Plane and the sync over them.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Locale } from '@alxwlw/plane-kit/locale';
import type { LogEntry } from '@alxwlw/plane-kit/log';
import { Database } from 'bun:sqlite';

import type { Tenant } from '../src/config.ts';
import type { GatewayMessage } from '../src/discord/gateway.ts';
import { createRuntime, type TenantRuntime } from '../src/runtime.ts';
import { Store } from '../src/store.ts';
import { createThreadSync } from '../src/thread-sync.ts';
import { addProjects, FakePlane } from './fake-plane.ts';

export const APP = '999999999999999999';
export const GUILD = '111111111111111111';
export const THREAD = '222222222222222224';
export const PARENT = '222222222222222221';
export const MSG = '444444444444444441';
export const AUTHOR = '555555555555555551';
export const LINKED = '555555555555555552';
export const P_LAB = '00000000-0000-4000-8000-0000000000a1';
export const P_ENG = '00000000-0000-4000-8000-0000000000a2';
export const P_HIDDEN = '00000000-0000-4000-8000-0000000000a3';
export const ITEM = '00000000-0000-4000-8000-000000000101';
export const PLANE_USER = 'plane-user-1';
export const SECRET_TEXT = 'сверхсекретный текст сообщения';

export const tenant = (): Tenant => ({
	id: 'initech',
	guildId: GUILD,
	workspace: 'example-ws',
	locale: 'ru',
	workspaceId: '00000000-0000-4000-8000-000000000002',
	auth: { clientId: 'cid', clientSecret: 'csecret', appInstallationId: 'inst' },
	webhookSecret: 'whsec',
	serviceChannelId: null,
	createIn: 'project',
	silenceHours: 72,
	hiddenProjects: [P_HIDDEN],
	projects: null,
	hiddenLabels: [],
	channels: [],
	users: [{ plane: PLANE_USER, discord: LINKED }],
});

export const message = (over: Partial<GatewayMessage> = {}): GatewayMessage => ({
	id: MSG,
	channelId: THREAD,
	guildId: GUILD,
	type: 0,
	content: 'Нашёл причину, правка в пути',
	author: { id: AUTHOR, name: 'Мира', bot: false },
	webhookId: null,
	applicationId: null,
	attachments: [],
	mentions: [],
	...over,
});

/** Where `setup` puts a store on disk (`projectId: null`): the test file that asks for one removes them. */
export const dirs: string[] = [];

/** A store with a row written before projects were recorded: the interface cannot write one. */
function storeWithOldRow(): Store {
	const dir = mkdtempSync(join(tmpdir(), 'plane-discord-sync-'));
	dirs.push(dir);
	const path = join(dir, 'state.sqlite');
	const store = new Store(path);
	const raw = new Database(path);
	raw
		.query('INSERT INTO threads (tenant, work_item_id, channel_id, thread_id) VALUES (?, ?, ?, ?)')
		.run('initech', ITEM, PARENT, THREAD);
	raw.close();
	return store;
}

export function setup(
	opts: { bind?: boolean; projectId?: string | null; itemProject?: string; locale?: Locale } = {},
) {
	const plane = new FakePlane();
	addProjects(plane, [
		{ id: P_LAB, identifier: 'LAB', name: 'Lab', archived: false },
		{ id: P_ENG, identifier: 'ENG', name: 'Eng', archived: false },
		{ id: P_HIDDEN, identifier: 'ZEN', name: 'Hidden', archived: false },
	]);
	plane.server.addItem({
		id: ITEM,
		project: opts.itemProject ?? P_ENG,
		sequence_id: 7,
		name: 'Задача',
		state: 's',
	});
	const t = { ...tenant(), locale: opts.locale ?? 'ru' };
	let clock = 1_000_000;
	const now = () => clock;
	const runtimeOf = (of: Tenant, client: FakePlane) =>
		createRuntime(of, { planeUrl: 'https://plane.example.com', plane: client, now });
	const runtimes = new Map<string, TenantRuntime>([['initech', runtimeOf(t, plane)]]);
	const projectId = opts.projectId === undefined ? P_ENG : opts.projectId;
	const store = projectId === null ? storeWithOldRow() : new Store(':memory:');
	const links = store.threadLinks({ applicationId: APP, log: () => {} });
	if (opts.bind !== false && projectId !== null)
		links.bind({
			tenant: 'initech',
			workItemId: ITEM,
			channelId: PARENT,
			threadId: THREAD,
			projectId,
		});
	const logs: LogEntry[] = [];
	const sync = createThreadSync({
		runtimes,
		links,
		store,
		log: (e) => logs.push(e),
		now,
	});
	return {
		plane,
		store,
		links,
		sync,
		logs,
		tenant: t,
		runtimes,
		runtimeOf,
		advance: (ms: number) => void (clock += ms),
	};
}
