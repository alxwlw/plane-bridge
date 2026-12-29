// A request from the message command to its decision on the assembled service, beside a tenant of the same workspace
// that creates work items. Plane is the fake behind `fetch`.
import { rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PlaneServer } from '@alxwlw/plane-fake';
import { afterEach, describe, expect, test } from 'bun:test';

import { PLANE_SCOPES } from '../src/config.ts';
import type { GatewayMessage } from '../src/discord/gateway.ts';
import { messages } from '../src/i18n.ts';
import { commandPayload, submitPayload } from './discord-harness.ts';
import {
	ask,
	CHANNEL,
	ENV,
	GUILD,
	json,
	post,
	PROJECT,
	running,
	SECRET,
	signed,
	start,
	TENANTS,
	world,
} from './index-world.ts';
import { MSG, msg } from './interactions-world.ts';

const OTHER_PROJECT = '00000000-0000-4000-8000-0000000000e2';
/** The second project of the tenant on Intake; no channel is mapped to it. */
const NEXT_PROJECT = '00000000-0000-4000-8000-0000000000e3';
const OTHER_GUILD = '111111111111111112';
const OTHER_CHANNEL = '333333333333333334';
const THREAD = '777777777777777771';
const OTHER_THREAD = '777777777777777772';
const PLANE = ENV.PLANE_DISCORD_PLANE_URL;
const TITLE = 'Починить вход';
const INTAKE_SCOPES = ['projects.intakes:read', 'projects.intakes:write'];

const dirs: string[] = [];
afterEach(async () => {
	for (const service of running.splice(0)) await service.stop();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
/** Turns of the event loop enough for a round over the fake Plane to finish. */
const settle = async () => {
	for (let i = 0; i < 50; i++) await turn();
};

/** `index-world` with its Plane replaced by the fake one, which serves Intake. */
function intakeWorld() {
	const w = world();
	const plane = new PlaneServer();
	for (const [id, identifier] of [
		[PROJECT, 'LAB'],
		[OTHER_PROJECT, 'OPS'],
		[NEXT_PROJECT, 'WEB'],
	] as const) {
		plane.addProject({ id, identifier, intake_view: true });
		plane.addState({
			id: `todo-${identifier}`,
			project: id,
			name: 'Todo',
			group: 'unstarted',
			default: true,
		});
	}
	const tokens: string[][] = [];
	const calls: { method: string; path: string; authorization: string | null }[] = [];

	const discordFetch = w.options.fetch;
	w.options.fetch = async (url, init) => {
		const { origin, pathname } = new URL(url);
		if (origin !== PLANE) {
			const answer = await discordFetch(url, init);
			// The base world has no route that opens a thread on a message.
			const opened = /\/channels\/(\d+)\/messages\/\w+\/threads$/.exec(pathname);
			if (opened === null) return answer;
			return json({ id: opened[1] === CHANNEL ? THREAD : OTHER_THREAD });
		}
		calls.push({
			method: init.method ?? 'GET',
			path: pathname,
			authorization: new Headers(init.headers).get('authorization'),
		});
		if (pathname !== '/auth/o/token/') return plane.fetch(url, init);
		const scopes = new URLSearchParams(String(init.body)).get('scope')!.split(' ');
		tokens.push(scopes);
		// The token names its scopes' count, so a request can be traced to the list it was issued for.
		return json({ access_token: `token-${scopes.length}`, expires_in: 36_000 });
	};

	const [acme] = JSON.parse(TENANTS).tenants;
	const tenants = JSON.stringify({
		tenants: [
			{ ...acme, projects: [PROJECT, NEXT_PROJECT], createIn: 'intake' },
			{
				...acme,
				id: 'beta',
				guildId: OTHER_GUILD,
				projects: [OTHER_PROJECT],
				createIn: 'project',
				channels: [{ channelId: OTHER_CHANNEL, projectId: OTHER_PROJECT }],
			},
		],
	});
	w.options.readFile = () => tenants;
	const dir = mkdtempSync(join(tmpdir(), 'plane-discord-intake-'));
	dirs.push(dir);
	const env = {
		...ENV,
		PLANE_DISCORD_DB: join(dir, 'state.sqlite'),
		PLANE_DISCORD_BETA_PLANE_SECRET: ENV.PLANE_DISCORD_ACME_PLANE_SECRET,
		PLANE_DISCORD_BETA_WEBHOOK_SECRET: SECRET,
	};
	/** How often the service asked Plane about a request. */
	const asks = () =>
		calls.filter((c) => c.method === 'GET' && c.path.includes('/intake-issues/')).length;
	const posted = (channel: string) =>
		w.discord
			.filter((c) => c.method === 'POST' && c.path === `/channels/${channel}/messages`)
			.map((c) => String(c.body?.content));
	return { w, plane, env, tokens, calls, asks, posted };
}

/** What a person writes in the thread of the request. */
const IN_THREAD: GatewayMessage = {
	id: '888888888888888881',
	channelId: THREAD,
	guildId: GUILD,
	type: 0,
	content: 'from Discord',
	author: { id: '555555555555555551', name: 'mira', bot: false },
	webhookId: null,
	applicationId: null,
	attachments: [],
	mentions: [],
};

/** The message command and its form, sent to the running service. */
async function command(base: string, guildId: string, channelId: string, id: string) {
	const form = await ask(
		base,
		commandPayload({
			id: `${id}1`,
			guildId,
			channel: { id: channelId, type: 0 },
			name: messages('ru').createCommand,
			message: msg(),
		}),
	);
	const sent = await ask(
		base,
		submitPayload({
			id: `${id}2`,
			guildId,
			customId: form.body.data.custom_id,
			texts: { title: TITLE },
		}),
	);
	expect(sent.body).toMatchObject({ type: 5 });
}

describe('startService: a request of Intake', () => {
	test('goes from the message command to its decision, across a restart', async () => {
		const { w, plane, env, tokens, calls, asks, posted } = intakeWorld();
		const first = start(w, env);
		const intake = () => w.ticks.filter((t) => t.ms === 5 * 60_000);
		expect(intake()).toHaveLength(1);

		await command(first.url(''), GUILD, CHANNEL, '90000000000000001');
		await first.service.idle();
		expect([...plane.intakes.values()]).toMatchObject([{ project: PROJECT, status: -2 }]);
		expect(plane.createdItems).toEqual([]);
		const [id] = [...plane.intakes.keys()] as [string];
		const link = `[\`LAB-1\` «${TITLE}»](<${PLANE}/example-ws/browse/LAB-1/>)`;
		expect(posted(CHANNEL)).toEqual([`→ ${link} · в Intake: решение придёт сюда`]);
		expect(w.discord.filter((c) => c.path.endsWith('/threads')).map((c) => c.body?.name)).toEqual([
			`LAB-1 ${TITLE}`,
		]);

		// A person writes in the thread: a comment of the request.
		w.gateways[0]!.opts.onMessage(IN_THREAD);
		await first.service.idle();
		expect(plane.commentsOf(id).map((c) => c.comment_html)).toEqual([
			expect.stringContaining('from Discord'),
		]);

		// A comment of Plane comes to the thread.
		const reply = plane.addComment({
			id: '00000000-0000-4000-8000-000000000010',
			issue: id,
			comment_html: '<p>from Plane</p>',
		});
		const said: Array<{ threadId: string | null; content: string }> = [];
		w.behaviour.onExecute = ({ threadId, content }) => void said.push({ threadId, content });
		const delivered = await post(
			first.url(''),
			signed('plane-app-comment-mentions', (b) => {
				b.data.id = reply.id;
				b.data.issue = id;
				b.data.comment_html = reply.comment_html;
			}),
		);
		expect(delivered.status).toBe(200);
		await first.service.idle();
		expect(said).toEqual([{ threadId: THREAD, content: 'from Plane' }]);

		// The tenant beside it creates a work item.
		await command(first.url(''), OTHER_GUILD, OTHER_CHANNEL, '90000000000000002');
		await first.service.idle();
		expect(plane.createdItems.map((i) => [i.project, i.external_id])).toEqual([
			[OTHER_PROJECT, MSG],
		]);
		expect(plane.intakes.size).toBe(1);
		expect(posted(OTHER_CHANNEL)).toEqual([
			`→ [\`OPS-1\` «${TITLE}»](<${PLANE}/example-ws/browse/OPS-1/>)`,
		]);

		// One token for each tenant: the one on Intake asks for two scopes more, and the other for the same 13 as ever.
		expect(tokens.toSorted((a, b) => a.length - b.length)).toEqual([
			[...PLANE_SCOPES],
			[...PLANE_SCOPES, ...INTAKE_SCOPES],
		]);
		expect(PLANE_SCOPES).toHaveLength(13);
		const authorized = (path: string) =>
			calls.filter((c) => c.method === 'POST' && c.path.endsWith(path)).map((c) => c.authorization);
		expect(authorized(`/projects/${PROJECT}/intake-issues/`)).toEqual(['Bearer token-15']);
		expect(authorized(`/projects/${OTHER_PROJECT}/work-items/`)).toEqual(['Bearer token-13']);

		// Restart between the command and the decision.
		await first.service.stop();
		running.splice(running.indexOf(first.service), 1);
		const before = asks();
		const second = start(w, env);
		// The round of the start finds the request without a decision.
		while (asks() === before) await turn();
		await settle();
		await second.service.idle();
		expect(posted(THREAD)).toEqual([]);

		plane.decide(id, 1);
		// The tick of the second start.
		const round = intake()[1]!;
		round.tick();
		await w.until(() => posted(THREAD).length > 0);
		await second.service.idle();
		expect(posted(THREAD)).toEqual([`Запрос принят: ${link}`]);

		// The request is closed: the next round asks Plane nothing and says nothing.
		const asked = asks();
		round.tick();
		await settle();
		await second.service.idle();
		expect(asks()).toBe(asked);
		expect(posted(THREAD)).toEqual([`Запрос принят: ${link}`]);
		expect(posted(CHANNEL)).toHaveLength(1);
	});

	test('accepted and moved, the event lost: a message in its thread finds it, and the decision has the new key', async () => {
		const { w, plane, env, posted } = intakeWorld();
		const { service, url } = start(w, env);
		await command(url(''), GUILD, CHANNEL, '90000000000000001');
		await service.idle();
		const [id] = [...plane.intakes.keys()] as [string];
		plane.decide(id, 1);
		plane.transfer(id, NEXT_PROJECT);

		w.gateways[0]!.opts.onMessage(IN_THREAD);
		await service.idle();
		expect(w.entries().filter((e) => e.event === 'thread.moved')).toMatchObject([
			{ tenant: 'acme', item: id, threads: 1 },
		]);
		expect(plane.commentsOf(id).map((c) => c.comment_html)).toEqual([
			expect.stringContaining('from Discord'),
		]);

		w.ticks.find((t) => t.ms === 5 * 60_000)!.tick();
		await w.until(() => posted(THREAD).length > 0);
		await service.idle();
		expect(posted(THREAD)).toEqual([
			`Запрос принят: [\`WEB-1\` «${TITLE}»](<${PLANE}/example-ws/browse/WEB-1/>)`,
		]);
	});
});
