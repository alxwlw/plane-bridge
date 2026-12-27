import {
	type Env,
	planeConfig,
	type PlaneTenant,
	type Value,
	type WebhookKeys,
} from '@alxwlw/plane-app/config';
import type { Locale } from '@alxwlw/plane-kit/locale';

/**
 * The 13 scopes of the Plane App registration that every tenant asks for, sent space-separated as `scope`. Those of
 * Intake are apart: only a tenant that uses it asks for them (`scopesOf`).
 */
export const PLANE_SCOPES: readonly string[] = [
	'projects:read',
	'projects.work_items:read',
	'projects.work_items:write',
	'projects.work_items.comments:read',
	'projects.work_items.comments:write',
	'projects.states:read',
	'projects.members:read',
	'projects.modules:read',
	'workspaces.members:read',
	'agents.runs:read',
	'agents.runs:write',
	'agents.run_activities:read',
	'agents.run_activities:write',
];

const INTAKE_SCOPES: readonly string[] = ['projects.intakes:read', 'projects.intakes:write'];

/** Where a message command files its work item: the project itself, or the Intake of it. */
export type Destination = 'project' | 'intake';
export type EventKind = 'created' | 'closed' | 'mention';
export type ChannelRoute = {
	channelId: string;
	projectId: string;
	moduleId: string | null;
	events: readonly EventKind[];
	createIn: Destination;
};
export type UserLink = { plane: string; discord: string };
export type HiddenLabel = { projectId: string; labelId: string };
export type Tenant = PlaneTenant &
	WebhookKeys & {
		guildId: string;
		locale: Locale;
		serviceChannelId: string | null;
		/** The default of its channels, and of a channel without a project. */
		createIn: Destination;
		hiddenProjects: readonly string[];
		/** The only projects this server sees; null: every project but the hidden ones. */
		projects: readonly string[] | null;
		hiddenLabels: readonly HiddenLabel[];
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

/** Whether anything of the tenant goes to Intake: only then are the Intake scopes asked for. */
export const usesIntake = (tenant: Pick<Tenant, 'createIn' | 'channels'>): boolean =>
	tenant.createIn === 'intake' || tenant.channels.some((channel) => channel.createIn === 'intake');

/** PLANE_SCOPES, and the two of Intake after them for a tenant that uses it. */
export const scopesOf = (tenant: Pick<Tenant, 'createIn' | 'channels'>): readonly string[] =>
	usesIntake(tenant) ? [...PLANE_SCOPES, ...INTAKE_SCOPES] : PLANE_SCOPES;

const EVENT_KINDS: readonly EventKind[] = ['created', 'closed', 'mention'];
const DESTINATIONS: readonly Destination[] = ['project', 'intake'];
const SNOWFLAKE = { re: /^\d{17,20}$/, hint: 'a snowflake (17-20 digits)' };
const SERVICE_CHANNEL = { re: SNOWFLAKE.re, hint: 'a snowflake or null' };
const PUBLIC_KEY = { re: /^[0-9a-f]{64}$/i, hint: '64 hex characters' };

const eventsOf = (value: Value): EventKind[] => {
	const events = value.list((item) => item.oneOf(EVENT_KINDS));
	if (events.length === 0) value.fail(`must be a non-empty array of ${EVENT_KINDS.join(', ')}`);
	return [...new Set(events)];
};

const destinationOf = (value: Value): Destination => value.oneOf(DESTINATIONS);

const projectsOf = (value: Value): string[] => {
	const projects = value.list((id) => id.uuid());
	if (projects.length === 0) value.fail('must be a non-empty array');
	return projects;
};

const hiddenLabelsOf = (value: Value): HiddenLabel[] =>
	value.list((label) => ({
		projectId: label.key('projectId').uuid(),
		labelId: label.key('labelId').uuid(),
	}));

type SharedTenant = { projects: Value; listed: readonly string[] | null };

/**
 * The rules between the tenants of one workspace: each names its `projects`, and no project is named twice.
 * An empty string is the stub of a value that did not read, so it names no workspace and no project.
 */
const sharedWorkspaces = () => {
	const workspaces = new Map<string, SharedTenant[]>();
	const required = 'is required: another tenant names this workspace';
	return (workspaceId: string, tenant: SharedTenant): void => {
		if (workspaceId === '') return;
		const earlier = workspaces.get(workspaceId) ?? [];
		workspaces.set(workspaceId, [...earlier, tenant]);
		const [first] = earlier;
		if (first === undefined) return;
		// The first tenant learns that it shares the workspace when the second one comes.
		if (earlier.length === 1 && first.listed === null) first.projects.fail(required);
		if (tenant.listed === null) tenant.projects.fail(required);
		else if (
			tenant.listed.some((id) => id !== '' && earlier.some((other) => other.listed?.includes(id)))
		)
			tenant.projects.fail('names a project of another tenant');
	};
};

/**
 * A channel id and a user are unique within their tenant: two tenants may name the same ones.
 * `projects` is null when there is no list to hold a channel to: no key, or one that did not read.
 * `createIn` is that of the tenant, for a channel that names none.
 */
const channelsOf = (
	value: Value,
	projects: readonly string[] | null,
	createIn: Destination,
): ChannelRoute[] => {
	const channelIds = new Set<unknown>();
	const listedProject = (key: Value): string => {
		const id = key.uuid();
		if (projects !== null && !projects.includes(id)) key.fail('is not in projects');
		return id;
	};
	return value.list((channel) => ({
		channelId: channel.key('channelId').unique(channelIds, (id) => id.str(SNOWFLAKE)),
		projectId: listedProject(channel.key('projectId')),
		moduleId: channel.key('moduleId').or(null, (id) => id.nullable((v) => v.uuid())),
		events: channel.key('events').or([...EVENT_KINDS], eventsOf),
		createIn: channel.key('createIn').or(createIn, destinationOf),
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
	const shareWorkspace = sharedWorkspaces();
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
			tenant: (t) => {
				const webhook = t.webhook({ sharedWorkspace: true });
				const projects = t.key('projects').or(null, projectsOf);
				shareWorkspace(webhook.workspaceId, { projects: t.key('projects'), listed: projects });
				// An empty or partly unread list is already reported: the channels are not held to it.
				const whole = projects !== null && projects.length > 0 && !projects.includes('');
				const createIn = t.key('createIn').or<Destination, Destination>('project', destinationOf);
				return {
					...webhook,
					createIn,
					locale: t.locale(),
					hiddenProjects: t.hiddenProjects(),
					projects,
					hiddenLabels: t.key('hiddenLabels').or([], hiddenLabelsOf),
					guildId: t.key('guildId').unique(guilds, (v) => v.str(SNOWFLAKE)),
					serviceChannelId: t
						.key('serviceChannelId')
						.or(null, (id) => id.nullable((v) => v.str(SERVICE_CHANNEL))),
					channels: channelsOf(t.key('channels'), whole ? projects : null, createIn),
					users: usersOf(t.key('users')),
				};
			},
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
