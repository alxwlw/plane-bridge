import { createPrivateKey } from 'node:crypto';

import {
	type Env,
	type EnvReader,
	planeConfig,
	type PlaneTenant,
	type TenantReader,
	type Value,
} from '@alxwlw/plane-app/config';
import type { Locale } from '@alxwlw/plane-kit/locale';

import { isMonday, isTimeZone } from './report/index.ts';
import { DEFAULT_DB } from './store.ts';

/** Projects, states, the incident project and App installations are reloaded after this long. */
export const CACHE_TTL_MS = 10 * 60_000;

// Grafana re-parses env-substituted provisioning values through YAML type
// inference: a token that looks like a number would turn into an int (the
// `chatid` trap in contact-points.yaml). The `ph_` prefix keeps it a string.
const GRAFANA_TOKEN = /^ph_[0-9a-f]{48}$/;

// Multi-tenant config: tenants.json plus the secrets in env.

export type InputName = 'grafana' | 'vercel' | 'dokploy';
export type GitHubAppConfig = {
	name: string;
	appId: number;
	owner: string;
	privateKeyPem: string;
	webhookSecret: string;
};
export type EnvironmentRule = { name: string; state: string; release: boolean };
export type RepoRule = { repo: string; environments: readonly EnvironmentRule[] };
export type DeliveryConfig = {
	states: { review: string; done: string };
	hold: readonly string[];
	repos: readonly RepoRule[];
	/** Project identifier → target state name → that project's state name, or null: never set there. */
	projects: Readonly<Record<string, Readonly<Record<string, string | null>>>>;
};
/** Severity (or `*`) → environment (or `*`) → work-item priority of a firing alert. */
export type PriorityTable = Readonly<
	Record<string, Readonly<Record<string, 'urgent' | 'high' | 'medium'>>>
>;
/** The table the README documents; a tenant's `incidents.priority` is merged over it cell by cell. */
export const DEFAULT_PRIORITY: PriorityTable = {
	critical: { '*': 'urgent', staging: 'high' },
	warning: { '*': 'high', staging: 'medium' },
	'*': { '*': 'urgent', staging: 'high' },
};
const PRIORITIES = ['urgent', 'high', 'medium'] as const;
/** `branch` — the branch whose head stands for the deployed commit: Dokploy's notification carries none. */
export type DokployAppRule = { name: string; repo: string; branch: string; environment: string };
/** A check run that stands for a deploy: GitHub App slug and check name, on `branch` of `repo`. */
export type CheckRunRule = {
	app: string;
	name: string;
	repo: string;
	branch: string;
	environment: string;
};
/** `from` — the Monday of the first week the service files by itself. */
export type WeeklyReport = {
	collection: string;
	/** Members of the workspace who may see the pages. */
	readers: readonly string[];
	from: string;
	/** IANA name. */
	timeZone: string;
	/** The part about what is out of order in modules; null: the report has none. */
	modules: { unfiledAfterDays: number } | null;
};
export type Tenant = PlaneTenant & {
	/** The language of the texts sent for this tenant. */
	locale: Locale;
	github: readonly GitHubAppConfig[];
	/** `labels` — names put on every incident work item of the tenant, after the label of the signal. */
	incidents: { project: string; priority: PriorityTable; labels: readonly string[] } | null;
	delivery: DeliveryConfig | null;
	dokploy: readonly DokployAppRule[];
	checks: readonly CheckRunRule[];
	inputs: Readonly<Record<InputName, string | null>>;
	/** Per watched input — the tenant inputs and `github` (any App of the tenant) — the longest silence allowed. */
	silenceHours: Readonly<Partial<Record<SilenceInput, number>>>;
	weeklyReport: WeeklyReport | null;
};
export type ServiceConfig = {
	port: number;
	planeUrl: string;
	publicUrl: string;
	/** The SQLite file. */
	dbPath: string;
	tenants: readonly Tenant[];
};

/** The per-tenant inputs, in the order the startup line lists them. */
export const INPUT_NAMES: readonly InputName[] = ['grafana', 'vercel', 'dokploy'];
/** What `silenceHours` may watch: the tenant inputs and the deliveries of the tenant's GitHub Apps. */
export type SilenceInput = InputName | 'github';
export const SILENCE_INPUTS: readonly SilenceInput[] = [...INPUT_NAMES, 'github'];
const APP_NAME = { re: /^[a-z][a-z0-9]{0,15}$/, hint: 'a-z then up to 15 of a-z0-9' };
const PROJECT_IDENTIFIER = { re: /^[A-Z][A-Z0-9]{0,11}$/, hint: 'a project identifier' };
const REPO_RULE = {
	re: /^[A-Za-z0-9._-]+\/([A-Za-z0-9._-]+|\*)$/,
	hint: 'owner/name or owner/*',
};
const REPO_NAME = { re: /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/, hint: 'owner/name' };
const STATE_NAME = { re: /\S/, hint: 'a non-empty string or null' };

/** First rule whose `repo` is `owner/name` or `owner/*` of `fullName` (case-insensitive); null — no rule. */
export function matchRepo(rules: readonly RepoRule[], fullName: string): RepoRule | null {
	const full = fullName.toLowerCase();
	const owner = full.split('/')[0];
	for (const rule of rules) {
		const repo = rule.repo.toLowerCase();
		if (repo === full || (repo.endsWith('/*') && repo.slice(0, -2) === owner)) return rule;
	}
	return null;
}

/** An absent key and `null` both mean none. */
const listOrNone = <T>(value: Value, read: (item: Value) => T): T[] =>
	value.or([], (v) => v.nullable((list) => list.list(read)) ?? []);

/** The PEM of a base64 value; null when that is not an RSA private key. */
function rsaPem(encoded: string): string | null {
	const pem = Buffer.from(encoded, 'base64').toString('utf8');
	try {
		return createPrivateKey(pem).asymmetricKeyType === 'rsa' ? pem : null;
	} catch {
		return null;
	}
}

/** An App name and id are unique in the whole file: `seen` outlives the tenant. */
function appOf(
	app: Value,
	env: EnvReader,
	seen: { names: Set<unknown>; ids: Set<unknown> },
): GitHubAppConfig {
	const name = app.key('name').unique(seen.names, (v) => v.str(APP_NAME));
	// The name as written: one in the wrong case still names its variables, so one run reports them all.
	const vars = env.scope('GH', app.key('name').str());
	const appId = app.key('appId').unique(seen.ids, (v) => v.int(1));
	const owner = app.key('owner').str();
	const privateKeyPem = rsaPem(vars.text('PRIVATE_KEY'));
	// Silent for a variable that is already reported as missing.
	if (privateKeyPem === null)
		vars.fail('PRIVATE_KEY', 'must be an RSA private key in PEM, base64 on one line');
	return {
		name,
		appId,
		owner,
		privateKeyPem: privateKeyPem ?? '',
		webhookSecret: vars.text('WEBHOOK_SECRET'),
	};
}

/** `DEFAULT_PRIORITY` with the configured cells laid over it. */
function priorityOf(value: Value): PriorityTable {
	const merged: Record<string, PriorityTable[string]> = { ...DEFAULT_PRIORITY };
	for (const [severity, row] of value.entries((envs) => envs.entries((p) => p.oneOf(PRIORITIES))))
		for (const [env, priority] of row) merged[severity] = { ...merged[severity], [env]: priority };
	return merged;
}

const incidentsOf = (value: Value): NonNullable<Tenant['incidents']> => ({
	project: value.key('project').str(PROJECT_IDENTIFIER),
	priority: value.key('priority').or(DEFAULT_PRIORITY, priorityOf),
	labels: [...new Set(listOrNone(value.key('labels'), (name) => name.str()))],
});

function repoRuleOf(rule: Value): RepoRule {
	const names = new Set<unknown>();
	return {
		repo: rule.key('repo').str(REPO_RULE),
		environments: listOrNone(rule.key('environments'), (env) => ({
			name: env.key('name').unique(names, (v) => v.str()),
			state: env.key('state').str(),
			release: env.key('release').or(false, (v) => v.bool()),
		})),
	};
}

/** Project identifier → state name → the name in that project, or null. */
function projectsOf(value: Value): DeliveryConfig['projects'] {
	return Object.fromEntries(
		value.entries((renames, identifier) => {
			if (!PROJECT_IDENTIFIER.re.test(identifier))
				renames.fail('must be a project identifier (A-Z0-9)');
			return Object.fromEntries(renames.entries((name) => name.nullable((v) => v.str(STATE_NAME))));
		}),
	);
}

const deliveryOf = (value: Value): DeliveryConfig => ({
	states: {
		review: value.key('states').key('review').str(),
		done: value.key('states').key('done').str(),
	},
	hold: listOrNone(value.key('hold'), (state) => state.str()),
	repos: listOrNone(value.key('repos'), repoRuleOf),
	projects: value.key('projects').or({}, projectsOf),
});

function dokployOf(value: Value): DokployAppRule[] {
	const names = new Set<unknown>();
	return value.key('apps').list((app) => ({
		name: app.key('name').unique(names, (v) => v.str()),
		repo: app.key('repo').str(REPO_NAME),
		branch: app.key('branch').str(),
		environment: app.key('environment').str(),
	}));
}

/** One rule per repo (any case), app and check name. */
function checksOf(value: Value): CheckRunRule[] {
	const seen = new Set<unknown>();
	return value.key('runs').list((run) =>
		run.unique(
			seen,
			(v) => ({
				app: v.key('app').str(),
				name: v.key('name').str(),
				repo: v.key('repo').str(REPO_NAME),
				branch: v.key('branch').str(),
				environment: v.key('environment').str(),
			}),
			(rule) => JSON.stringify([rule.repo.toLowerCase(), rule.app, rule.name]),
		),
	);
}

/** An input the file does not name is an absent key of the result. */
function silenceHoursOf(value: Value): Tenant['silenceHours'] {
	const hours: Partial<Record<SilenceInput, number>> = {};
	for (const input of SILENCE_INPUTS) {
		const set = value.key(input).or(null, (v) => v.int(1, 720));
		if (set !== null) hours[input] = set;
	}
	return hours;
}

function weeklyReportOf(value: Value): WeeklyReport {
	const collection = value.key('collection').uuid();
	const seen = new Set<unknown>();
	const list = value.key('readers');
	const readers = list.list((reader) => reader.unique(seen, (v) => v.uuid()));
	// Silent over `readers` that is already reported.
	if (readers.length === 0) list.fail('must list at least one reader');
	const first = value.key('from');
	const from = first.str();
	if (!isMonday(from)) first.fail('must be a Monday, YYYY-MM-DD');
	const zone = value.key('timeZone');
	const timeZone = zone.or('UTC', (v) => v.str());
	if (!isTimeZone(timeZone)) zone.fail('must be an IANA time zone');
	const modules = value.key('modules').or(null, (part) => ({
		unfiledAfterDays: part.key('unfiledAfterDays').or(7, (days) => days.int(1)),
	}));
	return { collection, readers, from, timeZone, modules };
}

/** The app's own keys of one tenant. */
function tenantOf(
	t: TenantReader,
	env: EnvReader,
	seen: { names: Set<unknown>; ids: Set<unknown> },
): Omit<Tenant, keyof PlaneTenant> {
	const blank = { blank: 'refused' } as const;
	const inputs = {
		grafana: t.env.optional(
			'GRAFANA_TOKEN',
			{ re: GRAFANA_TOKEN, hint: 'ph_<48 lowercase hex>' },
			blank,
		),
		vercel: t.env.optional('VERCEL_SECRET', undefined, blank),
		dokploy: t.env.optional('DOKPLOY_SECRET', undefined, blank),
	};
	const incidents = t.key('incidents').or(null, incidentsOf);
	// Silent over an `incidents` that is already reported.
	if (inputs.grafana !== null && incidents === null)
		t.key('incidents').fail('is required for grafana');
	return {
		locale: t.locale(),
		github: listOrNone(t.key('github'), (app) => appOf(app, env, seen)),
		incidents,
		delivery: t.key('delivery').or(null, deliveryOf),
		dokploy: t.key('dokploy').or([], dokployOf),
		checks: t.key('checks').or([], checksOf),
		inputs,
		silenceHours: t.key('silenceHours').or({}, silenceHoursOf),
		weeklyReport: t.key('weeklyReport').or(null, weeklyReportOf),
	};
}

/** Throws one Error listing every problem; messages name env vars and JSON paths, never values. */
export function loadServiceConfig(env: Env, readFile: (path: string) => string): ServiceConfig {
	const seen = { names: new Set<unknown>(), ids: new Set<unknown>() };
	return planeConfig(
		{ app: 'plane-hooks', env, readFile },
		{
			own: (vars) => ({
				publicUrl: vars.url('PUBLIC_URL'),
				dbPath: vars.optional('DB') ?? DEFAULT_DB,
			}),
			tenant: (t, vars) => tenantOf(t, vars, seen),
		},
	);
}
