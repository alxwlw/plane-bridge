// Two tenants, one Plane workspace: the composition root with both wired.
import { afterEach, describe, expect, test } from 'bun:test';

import {
	ASSIGNEE,
	CHANNEL,
	ENV,
	post,
	PROJECT,
	running,
	SECRET,
	signed,
	start,
	TENANTS,
	world,
} from './index-world.ts';

afterEach(async () => {
	for (const service of running.splice(0)) await service.stop();
});

describe('startService: два тенанта одного workspace', () => {
	test('один вебхук, два сервера: сообщение уходит в канал только своего', async () => {
		const other = '00000000-0000-4000-8000-0000000000e2';
		const otherChannel = '333333333333333334';
		const [acme] = JSON.parse(TENANTS).tenants;
		const beta = {
			...acme,
			id: 'beta',
			guildId: '111111111111111112',
			projects: [other],
			channels: [{ channelId: otherChannel, projectId: other }],
		};
		const w = world();
		w.options.readFile = () =>
			JSON.stringify({ tenants: [{ ...acme, projects: [PROJECT] }, beta] });
		const { service, url } = start(w, {
			...ENV,
			PLANE_DISCORD_BETA_PLANE_SECRET: 'beta-client-secret',
			PLANE_DISCORD_BETA_WEBHOOK_SECRET: SECRET,
		});
		// With an assignee: a DM depends on no channel route, only on what the server may see.
		const res = await post(
			url(''),
			signed('plane-app-workitem-created', (b) => {
				b.data.assignees = [{ id: ASSIGNEE }];
			}),
		);
		expect(res.status).toBe(200);
		await service.idle();
		const accepted = w.entries().filter((e) => e.event === 'plane.accepted');
		expect(accepted.map((e) => e.tenant)).toEqual(['acme', 'beta']);
		expect(
			w.discord
				.filter((c) => c.method === 'POST' && c.path.endsWith('/messages'))
				.map((c) => c.path)
				.sort(),
		).toEqual([`/channels/${CHANNEL}/messages`, '/channels/dm1/messages']);
		expect(
			w.entries().filter((e) => e.event === 'notify.skip' && e.reason === 'hidden_project'),
		).toMatchObject([{ tenant: 'beta' }]);
	});
});
