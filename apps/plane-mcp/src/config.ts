export type Tenant = {
	id: string;
	workspace: string;
	/** UUID, lower case. */
	ownerId: string;
	auth: { clientId: string; clientSecret: string; appInstallationId: string };
};
export type Config = {
	port: number;
	planeUrl: string;
	/** Plane web address for work-item links; `planeUrl` when not set. */
	planeWebUrl: string;
	allowedHosts: readonly string[];
	configPath: string;
	tenants: readonly Tenant[];
};

/** The scopes the Plane App asks for, exactly these seven. */
export const PLANE_SCOPES: readonly string[] = [
	'projects:read',
	'projects.states:read',
	'workspaces.members:read',
	'projects.work_items:read',
	'projects.work_items:write',
	'projects.work_items.comments:read',
	'projects.work_items.comments:write',
];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TENANT_ID = /^[a-z][a-z0-9]{0,15}$/;
const HOST = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Throws one Error listing every problem; messages name env vars and JSON paths, never values. */
export function loadConfig(
	env: Record<string, string | undefined>,
	readFile: (path: string) => string,
): Config {
	const problems: string[] = [];
	const bad = (msg: string) => problems.push(msg);
	const read = (name: string) => env[name]?.trim() ?? '';

	const missing = ['PLANE_MCP_PLANE_URL', 'PLANE_MCP_ALLOWED_HOSTS'].filter((n) => !read(n));
	if (missing.length > 0) bad(`missing env ${missing.join(', ')}`);

	const url = (name: string): string => {
		const value = read(name).replace(/\/+$/, '');
		if (value && !/^https?:\/\//.test(value)) bad(`${name} must start with http(s)://`);
		return value;
	};
	const planeUrl = url('PLANE_MCP_PLANE_URL');
	const planeWebUrl = url('PLANE_MCP_PLANE_WEB_URL') || planeUrl;

	let allowedHosts: string[] = [];
	if (read('PLANE_MCP_ALLOWED_HOSTS')) {
		allowedHosts = read('PLANE_MCP_ALLOWED_HOSTS')
			.split(',')
			.map((h) => h.trim().toLowerCase());
		if (!allowedHosts.every((h) => HOST.test(h)))
			bad('PLANE_MCP_ALLOWED_HOSTS must be a comma-separated list of host names without ports');
	}

	const port = env.PORT?.trim() ? Number(env.PORT) : 8080;
	if (!Number.isInteger(port) || port < 1 || port > 65_535) bad('PORT must be an integer 1..65535');
	const configPath = read('PLANE_MCP_CONFIG') || '/config/tenants.json';

	const tenants = parseTenants(env, readFile, configPath, bad);

	if (problems.length > 0) throw new Error(`plane-mcp: ${problems.join('; ')}`);
	return { port, planeUrl, planeWebUrl, allowedHosts, configPath, tenants };
}

function parseTenants(
	env: Record<string, string | undefined>,
	readFile: (path: string) => string,
	configPath: string,
	bad: (msg: string) => void,
): Tenant[] {
	let root: unknown;
	try {
		root = JSON.parse(readFile(configPath));
	} catch {
		// The cause is dropped on purpose: a JSON.parse message quotes file content.
		bad(`PLANE_MCP_CONFIG: cannot read ${configPath} as JSON`);
		return [];
	}
	if (!isObj(root) || !Array.isArray(root.tenants) || Object.keys(root).length !== 1) {
		bad('tenants file must be an object {"tenants": [...]}');
		return [];
	}
	if (root.tenants.length === 0) {
		bad('tenants file lists no tenant');
		return [];
	}

	const tenants: Tenant[] = [];
	const seen = { id: new Set<string>(), workspace: new Set<string>() };
	root.tenants.forEach((raw, i) => {
		const at = `tenants[${i}]`;
		const { tenant, ids } = parseTenant(raw, at, env, bad);
		// Checked even when the tenant itself is invalid, so one run reports every problem.
		for (const key of ['id', 'workspace'] as const) {
			if (!ids[key]) continue;
			if (seen[key].has(ids[key])) bad(`${at}.${key} is a duplicate`);
			seen[key].add(ids[key]);
		}
		if (tenant) tenants.push(tenant);
	});
	return tenants;
}

function parseTenant(
	raw: unknown,
	at: string,
	env: Record<string, string | undefined>,
	bad: (msg: string) => void,
): { tenant: Tenant | null; ids: { id: string; workspace: string } } {
	if (!isObj(raw)) {
		bad(`${at} must be an object`);
		return { tenant: null, ids: { id: '', workspace: '' } };
	}
	let failed = 0;
	const fail = (msg: string) => {
		failed++;
		bad(msg);
	};
	const unknownKeys = (obj: Obj, allowed: readonly string[], path: string) => {
		for (const key of Object.keys(obj))
			if (!allowed.includes(key)) fail(`${path}.${key} is not a known key`);
	};
	const str = (obj: Obj, key: string, path: string, re?: RegExp, hint = ''): string => {
		const value = obj[key];
		if (typeof value !== 'string' || !value.trim() || (re && !re.test(value))) {
			fail(`${path}.${key} must be ${hint || 'a non-empty string'}`);
			return '';
		}
		return value;
	};

	unknownKeys(raw, ['id', 'workspace', 'plane', 'ownerId'], at);
	const id = str(raw, 'id', at, TENANT_ID, 'a-z then up to 15 of a-z0-9');
	const workspace = str(raw, 'workspace', at);
	const ownerId = str(raw, 'ownerId', at, UUID, 'a UUID').toLowerCase();

	let clientId = '';
	let appInstallationId = '';
	if (!isObj(raw.plane)) fail(`${at}.plane must be an object`);
	else {
		unknownKeys(raw.plane, ['clientId', 'appInstallationId'], `${at}.plane`);
		clientId = str(raw.plane, 'clientId', `${at}.plane`);
		appInstallationId = str(raw.plane, 'appInstallationId', `${at}.plane`);
	}

	let clientSecret = '';
	if (TENANT_ID.test(id)) {
		const name = `PLANE_MCP_${id.toUpperCase()}_PLANE_SECRET`;
		clientSecret = env[name]?.trim() ?? '';
		if (!clientSecret) fail(`missing env ${name}`);
	}

	const ids = { id, workspace };
	if (failed > 0) return { tenant: null, ids };
	return {
		tenant: { id, workspace, ownerId, auth: { clientId, clientSecret, appInstallationId } },
		ids,
	};
}
