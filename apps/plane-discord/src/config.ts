import { type Env, planeConfig, type PlaneTenant, type Value } from '@alxwlw/plane-app/config';
import type { Locale } from '@alxwlw/plane-kit/locale';

export type EventKind = 'created' | 'closed' | 'mention';
export type ChannelRoute = {
	channelId: string;
	projectId: string;
	moduleId: string | null;
	events: readonly EventKind[];
};
export type UserLink = { plane: string; discord: string };
export type Tenant = PlaneTenant & {
	guildId: string;
	workspaceId: string;
	locale: Locale;
	webhookSecret: string;
	serviceChannelId: string | null;
	silenceHours: number;
	hiddenProjects: readonly string[];
	channels: readonly ChannelRoute[];
	users: readonly UserLink[];
};
export type Config = {
	port: number;
	planeUrl: string;
	/** Plane web address for work-item links; `planeUrl` when not set. */
	planeWebUrl: string;
	publicUrl: string;
	dbPath: string;
	discord: { applicationId: string; publicKey: string; botToken: string };
	tenants: readonly Tenant[];
};

const EVENT_KINDS: readonly EventKind[] = ['created', 'closed', 'mention'];
const SNOWFLAKE = { re: /^\d{17,20}$/, hint: 'a snowflake (17-20 digits)' };
const SERVICE_CHANNEL = { re: SNOWFLAKE.re, hint: 'a snowflake or null' };
const PUBLIC_KEY = { re: /^[0-9a-f]{64}$/i, hint: '64 hex characters' };

const eventsOf = (value: Value): EventKind[] => {
	const events = value.list((item) => item.oneOf(EVENT_KINDS));
	if (events.length === 0) value.fail(`must be a non-empty array of ${EVENT_KINDS.join(', ')}`);
	return [...new Set(events)];
};

/** A channel id and a user are unique within their tenant: two tenants may name the same ones. */
const channelsOf = (value: Value): ChannelRoute[] => {
	const channelIds = new Set<unknown>();
	return value.list((channel) => ({
		channelId: channel.key('channelId').unique(channelIds, (id) => id.str(SNOWFLAKE)),
		projectId: channel.key('projectId').uuid(),
		moduleId: channel.key('moduleId').or(null, (id) => id.nullable((v) => v.uuid())),
		events: channel.key('events').or([...EVENT_KINDS], eventsOf),
	}));
};

const usersOf = (value: Value): UserLink[] => {
	const planeIds = new Set<unknown>();
	const discordIds = new Set<unknown>();
	return value.list((user) => ({
		plane: user.key('plane').unique(planeIds, (id) => id.planeId()),
		discord: user.key('discord').unique(discordIds, (id) => id.str(SNOWFLAKE)),
	}));
};

/** Throws one Error listing every problem; messages name env vars and JSON paths, never values. */
export const loadConfig = (env: Env, readFile: (path: string) => string): Config => {
	const guilds = new Set<unknown>();
	return planeConfig(
		{ app: 'plane-discord', env, readFile },
		{
			own: (vars) => ({
				planeWebUrl: vars.url('PLANE_WEB_URL', 'PLANE_URL'),
				publicUrl: vars.url('PUBLIC_URL'),
				dbPath: vars.optional('DB') ?? '/data/plane-discord.sqlite',
				discord: {
					applicationId: vars.text('DISCORD_APPLICATION_ID', SNOWFLAKE),
					publicKey: vars.text('DISCORD_PUBLIC_KEY', PUBLIC_KEY),
					botToken: vars.text('DISCORD_BOT_TOKEN'),
				},
			}),
			tenant: (t) => ({
				...t.webhook(),
				locale: t.locale(),
				hiddenProjects: t.hiddenProjects(),
				guildId: t.key('guildId').unique(guilds, (v) => v.str(SNOWFLAKE)),
				serviceChannelId: t
					.key('serviceChannelId')
					.or(null, (id) => id.nullable((v) => v.str(SERVICE_CHANNEL))),
				channels: channelsOf(t.key('channels')),
				users: usersOf(t.key('users')),
			}),
		},
	);
};

export function describeTenants(
	config: Config,
): Array<{ id: string; locale: Locale; channels: number; users: number }> {
	return config.tenants.map((t) => ({
		id: t.id,
		locale: t.locale,
		channels: t.channels.length,
		users: t.users.length,
	}));
}
