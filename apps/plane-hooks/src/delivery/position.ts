import type { DeliveryConfig, RepoRule } from '../config.ts';
import type { Pull } from '../github/client.ts';
import type { StateSummary } from '../plane.ts';
import type { Environments } from './environment.ts';

export type Candidate = { pull: Pull; rule: RepoRule };
export type Standing =
	| { kind: 'at'; state: StateSummary; missing: string[] }
	| { kind: 'nowhere'; reason: 'draft' | 'no pulls' | 'unresolved'; missing: string[] };

type Renames = Readonly<Record<string, string | null>>;

const GROUP_RANK: Readonly<Record<string, number>> = {
	backlog: 0,
	unstarted: 1,
	started: 2,
	completed: 3,
};
const MOVABLE_GROUPS = new Set(['backlog', 'unstarted', 'started']);

/**
 * Order of states by `[group rank, sequence]`; negative — `a` comes first. Only targets and movable states are
 * compared, and each of their groups has a rank: `cancelled` and unknown groups never get here.
 */
function compareStates(a: StateSummary, b: StateSummary): number {
	const rank = (s: StateSummary) => GROUP_RANK[s.group] as number;
	return rank(a) - rank(b) || a.sequence - b.sequence;
}

/** A state a task may be moved onto: cancelled and unknown groups never are. */
function isTarget(state: StateSummary): boolean {
	return state.group in GROUP_RANK;
}

function stateByName(states: readonly StateSummary[], name: string): StateSummary | null {
	const wanted = name.toLowerCase();
	return states.find((s) => s.name.toLowerCase() === wanted) ?? null;
}

/** review — index 0; every later step is the next element of the chain. */
function chainFor(rule: RepoRule, delivery: DeliveryConfig): string[] {
	if (rule.environments.length === 0) return [delivery.states.review, delivery.states.done];
	return [delivery.states.review, ...rule.environments.map((env) => env.state)];
}

type PullPosition =
	| { kind: 'draft' }
	| { kind: 'ignored' }
	| { kind: 'at'; chain: string[]; index: number };

async function pullPosition(
	{ pull, rule }: Candidate,
	delivery: DeliveryConfig,
	contains: Environments['contains'],
): Promise<PullPosition> {
	const chain = chainFor(rule, delivery);
	if (pull.state === 'open')
		return pull.draft ? { kind: 'draft' } : { kind: 'at', chain, index: 0 };
	if (!pull.merged) return { kind: 'ignored' };
	if (rule.environments.length === 0) return { kind: 'at', chain, index: 1 };
	// Merged but the commit is unknown: nothing can be proven deployed.
	if (pull.mergeSha === null) return { kind: 'at', chain, index: 0 };
	for (let i = rule.environments.length - 1; i >= 0; i--) {
		const { name } = rule.environments[i] as RepoRule['environments'][number];
		if (await contains(pull.repo, name, pull.mergeSha)) return { kind: 'at', chain, index: i + 1 };
	}
	return { kind: 'at', chain, index: 0 };
}

/** The project's name of a chain step after its renames; null — never set there. */
function projectName(chain: readonly string[], i: number, renames: Renames): string | null {
	const name = chain[i] as string;
	const key = Object.keys(renames).find((k) => k.toLowerCase() === name.toLowerCase());
	return key === undefined ? name : (renames[key] ?? null);
}

/** Walks the chain back from `index` until a state the project has (after its renames); null — none. */
function resolveStep(
	chain: readonly string[],
	index: number,
	renames: Renames,
	states: readonly StateSummary[],
): StateSummary | null {
	for (let i = index; i >= 0; i--) {
		const name = projectName(chain, i, renames);
		const found = name === null ? null : stateByName(states, name);
		if (found && isTarget(found)) return found;
	}
	return null;
}

/** Names of chain steps up to `index` that the project is expected to have (not renamed to null) but does not. */
function missingSteps(
	chain: readonly string[],
	index: number,
	renames: Renames,
	states: readonly StateSummary[],
): string[] {
	const missing: string[] = [];
	for (let i = 0; i <= index; i++) {
		const name = projectName(chain, i, renames);
		if (name === null) continue;
		const found = stateByName(states, name);
		if (!found || !isTarget(found)) missing.push(name);
	}
	return missing;
}

/** The state the work item belongs in by all its PRs: that of the least advanced one. `missing` — state names the project lacks. */
export async function standingOf(input: {
	candidates: readonly Candidate[];
	delivery: DeliveryConfig;
	/** The project's identifier: its renames are in `delivery.projects`. */
	project: string;
	/** Not asked when a draft or no PR settles it. */
	states: () => Promise<readonly StateSummary[]>;
	contains: Environments['contains'];
}): Promise<Standing> {
	const { candidates, delivery, project, contains } = input;
	const positions = [];
	for (const candidate of candidates) {
		const position = await pullPosition(candidate, delivery, contains);
		if (position.kind === 'draft') return { kind: 'nowhere', reason: 'draft', missing: [] };
		if (position.kind === 'at') positions.push(position);
	}
	if (positions.length === 0) return { kind: 'nowhere', reason: 'no pulls', missing: [] };

	const states = await input.states();
	const renames = delivery.projects[project] ?? {};
	const missing: string[] = [];
	const steps: StateSummary[] = [];
	for (const { chain, index } of positions) {
		missing.push(...missingSteps(chain, index, renames, states));
		const step = resolveStep(chain, index, renames, states);
		if (step !== null) steps.push(step);
	}
	const [state] = steps.sort(compareStates);
	// A PR with no step in the project holds the work item, whatever the others reached.
	if (state === undefined || steps.length < positions.length)
		return { kind: 'nowhere', reason: 'unresolved', missing };
	return { kind: 'at', state, missing };
}

/**
 * Why the work item must not go from `current` to `target`; null — it may. It may be moved while it is in
 * backlog/unstarted/started and not in a hold state, and only forward.
 */
export function refusal(
	current: StateSummary,
	target: StateSummary,
	hold: readonly string[],
): 'hold' | 'not forward' | null {
	const name = current.name.toLowerCase();
	if (!MOVABLE_GROUPS.has(current.group) || hold.some((h) => h.toLowerCase() === name))
		return 'hold';
	return compareStates(target, current) <= 0 ? 'not forward' : null;
}
