import { DEFAULT_LOCALE, type Locale, LOCALES } from '@alxwlw/plane-kit/locale';
import { isRecord } from '@alxwlw/plane-kit/record';

import {
	type Env,
	type EnvReader,
	EnvVariables,
	JsonValue,
	Problems,
	type Value,
} from './config-read.ts';

export type { Env, EnvReader, Shape, Value } from './config-read.ts';

export type PlaneTenant = {
	id: string;
	/** Workspace slug. */
	workspace: string;
	/** Plane App only: the key mode (API key + workspace webhook v2) was dropped after the probe. */
	auth: { clientId: string; clientSecret: string; appInstallationId: string };
};

/** What `webhook()` reads. The tenant type of an app includes it: a key for all webhook apps is added here only. */
export type WebhookKeys = { workspaceId: string; webhookSecret: string; silenceHours: number };

export interface TenantReader extends Value {
	/** Variables of this tenant: PLANE_<APP>_<ID>_. */
	readonly env: EnvReader;
	/** plane-hooks, plane-discord, plane-miro, plane-graph. */
	locale(): Locale;
	/**
	 * Apps that receive the Plane webhook: `workspaceId` (unique, unless `sharedWorkspace`), `silenceHours`,
	 * WEBHOOK_SECRET. Called once per tenant: without `sharedWorkspace` a second call finds its own
	 * `workspaceId` and reports it as a duplicate.
	 */
	webhook(options?: { sharedWorkspace?: boolean }): WebhookKeys;
	/** plane-discord, plane-miro. */
	hiddenProjects(): string[];
}

const TENANT_ID = { re: /^[a-z][a-z0-9]{0,15}$/, hint: 'a-z then up to 15 of a-z0-9' };
const DEFAULT_KEYS = {
	workspace: 'workspace',
	clientId: 'plane.clientId',
	appInstallationId: 'plane.appInstallationId',
};
const DEFAULT_SILENCE_HOURS = 72;

class Tenant extends JsonValue implements TenantReader {
	readonly env: EnvReader;
	readonly #workspaceIds: Set<unknown>;

	constructor(
		problems: Problems,
		path: string,
		value: unknown,
		env: EnvReader,
		workspaceIds: Set<unknown>,
	) {
		super(problems, path, value);
		// The id as written: one in the wrong case still names its variables, so one run reports them all.
		const id = isRecord(value) ? value.id : undefined;
		this.env = env.scope(typeof id === 'string' ? id : '');
		this.#workspaceIds = workspaceIds;
	}

	locale(): Locale {
		return this.key('locale').or(DEFAULT_LOCALE, (value) => value.oneOf(LOCALES));
	}

	webhook({ sharedWorkspace = false }: { sharedWorkspace?: boolean } = {}): WebhookKeys {
		const id = this.key('workspaceId');
		return {
			workspaceId: sharedWorkspace
				? id.uuid()
				: id.unique(this.#workspaceIds, (value) => value.uuid()),
			webhookSecret: this.env.text('WEBHOOK_SECRET'),
			silenceHours: this.key('silenceHours').or(DEFAULT_SILENCE_HOURS, (v) => v.int(1, 720)),
		};
	}

	hiddenProjects(): string[] {
		return this.key('hiddenProjects').or([], (value) => value.list((id) => id.uuid()));
	}
}

/**
 * Throws one Error listing every problem; messages name env vars and JSON paths, never values.
 *
 * A key that nobody read is reported as unknown, so `tenant` reads each of its keys always, never under a condition, and
 * an optional one through `or`. A failed read does not stop the rest: `own` and `tenant` get a stub of its type and go
 * on, and the call ends with the throw. An error thrown inside `own` or `tenant`, by `new URL` over a stub for one,
 * replaces the whole list.
 */
export function planeConfig<O extends object, T extends object>(
	source: {
		/** `plane-discord`: starts the message, gives the env prefix PLANE_DISCORD_. */
		app: string;
		env: Env;
		readFile: (path: string) => string;
		/** Where the tenants file keeps the common keys; plane-graph has them flat. */
		keys?: { workspace: string; clientId: string; appInstallationId: string };
	},
	read: {
		/** Settings of the whole service that only this app has. */
		own: (env: EnvReader) => O;
		/** The app's own keys of one tenant. */
		tenant: (tenant: TenantReader, env: EnvReader) => T;
	},
): { port: number; planeUrl: string; tenants: ReadonlyArray<PlaneTenant & T> } & O {
	const { app, keys = DEFAULT_KEYS } = source;
	const problems = new Problems();
	const prefix = `${app.toUpperCase().replaceAll('-', '_')}_`;
	const env = new EnvVariables(problems, source.env, prefix);

	const planeUrl = env.url('PLANE_URL');
	const port = source.env.PORT?.trim() ? Number(source.env.PORT) : 8080;
	if (!Number.isInteger(port) || port < 1 || port > 65_535)
		problems.wrong('PORT', 'must be an integer 1..65535');
	const configPath = env.optional('CONFIG') ?? '/config/tenants.json';
	const own = read.own(env);

	const ids = new Set<unknown>();
	const workspaceIds = new Set<unknown>();
	const tenants = tenantsOf(source.readFile, configPath, `${prefix}CONFIG`, problems).map(
		(value, i) => {
			const tenant = new Tenant(problems, `tenants[${i}]`, value, env, workspaceIds);
			const common = {
				id: tenant.key('id').unique(ids, (id) => id.str(TENANT_ID)),
				workspace: at(tenant, keys.workspace).str(),
				auth: {
					clientId: at(tenant, keys.clientId).str(),
					clientSecret: tenant.env.text('PLANE_SECRET'),
					appInstallationId: at(tenant, keys.appInstallationId).planeId(),
				},
			};
			const fields = read.tenant(tenant, env);
			tenant.unknownKeys();
			return { ...fields, ...common };
		},
	);

	const message = problems.text();
	if (message !== '') throw new Error(`${app}: ${message}`);
	return { ...own, port, planeUrl, tenants };
}

/** The value at a dotted path: `plane.clientId`. */
const at = (tenant: Value, path: string): Value =>
	path.split('.').reduce((value, name) => value.key(name), tenant);

function tenantsOf(
	readFile: (path: string) => string,
	path: string,
	variable: string,
	problems: Problems,
): readonly unknown[] {
	let root: unknown;
	try {
		root = JSON.parse(readFile(path));
	} catch {
		// The cause is dropped on purpose: a JSON.parse message quotes file content.
		problems.wrong(variable, `cannot be read as JSON: ${path}`);
		return [];
	}
	if (!isRecord(root) || !Array.isArray(root.tenants) || Object.keys(root).length !== 1) {
		problems.wrong('tenants file', 'must be an object {"tenants": [...]}');
		return [];
	}
	if (root.tenants.length === 0) problems.wrong('tenants file', 'lists no tenant');
	return root.tenants;
}
