/**
 * Records the scenarios on a live Plane. By hand, after an update of Plane:
 *
 *   PLANE_FAKE_URL=… PLANE_FAKE_WORKSPACE=… PLANE_FAKE_API_KEY=… bun packages/plane-fake/scripts/record.ts
 *
 * It makes two private projects, ZZFAKE and ZZFAKEB, and wiki collections named `ZZFAKE …`, runs every scenario in
 * them, writes the cleaned tapes beside the scenarios and removes all of them, whatever happened in between. Exit code: 0 when every tape is written and the
 * projects, the collections and the pages are gone, 1 when not, 2 when a variable of the environment is not set or the address is none.
 *
 * It prints names of scenarios, statuses, routes and ids of its own projects: never the key, the address or a text of
 * an answer. The tapes are as JSON.stringify prints them: run oxfmt over them before a commit.
 *
 * What Plane answered to a scenario that failed is kept too, cleaned as a tape is, in a new directory under the temporary
 * one of the system. The line of the scenario names the file; nothing removes it.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

import type { Fetch } from '@alxwlw/plane-app';
import { optStr, path, type PlaneHttp, planeHttp, str } from '@alxwlw/plane-app/http';
import { isRecord } from '@alxwlw/plane-kit/record';
import { Glob } from 'bun';

import { type Allowed, allowed, clean } from '../src/clean.ts';
import { rehearsed } from '../src/contract.ts';
import {
	type Clock,
	failure,
	fenced,
	liveStage,
	patient,
	type Stage,
	Told,
	until,
} from '../src/live.ts';
import type { Scenario, ScenarioSet } from '../src/scenario.ts';
import type { PlaneServer } from '../src/server.ts';
import { type Exchange, recording, type Tape, tapeFile } from '../src/tape.ts';

/** What `test/plane-scenarios.ts` of an application, and its `test/report-scenarios.ts`, exports. */
export type App = { client: (http: PlaneHttp) => unknown; sets: ScenarioSet<unknown>[] };
/** A scenario that is recorded into `file`, with the client that plays it. */
export type Take = { file: string; client: App['client']; scenario: Scenario<unknown> };

/** The applications under `root` that have scenarios, by name. */
export function loadApps(root: string): Promise<App[]> {
	const files = [...new Glob('apps/*/test/{plane,report}-scenarios.ts').scanSync(root)].toSorted();
	return Promise.all(files.map((file) => import(join(root, file)) as Promise<App>));
}

/** Every scenario once: a shared one with the first client that has it. */
export function takesOf(apps: readonly App[]): Take[] {
	const takes = new Map<string, Take>();
	for (const { client, sets } of apps)
		for (const { dir, scenarios } of sets)
			for (const scenario of scenarios) {
				const file = tapeFile(dir, scenario.name);
				const taken = takes.get(file);
				if (taken === undefined) takes.set(file, { file, client, scenario });
				else if (taken.scenario !== scenario)
					throw new Told(`two scenarios have one tape: ${taken.scenario.name}, ${scenario.name}`);
			}
	return [...takes.values()];
}

/**
 * Every scenario over the fake before anything is made on Plane: it has to hold, and since all of them share one
 * project there, no name and no external id may be in two. The requests seen here say what may stay in its tape.
 */
async function rehearse(takes: readonly Take[]): Promise<Array<Take & { allow: Allowed }>> {
	if (takes.length === 0) throw new Told('there are no scenarios');
	const owner = new Map<string, string>();
	const ready: Array<Take & { allow: Allowed }> = [];
	for (const take of takes) {
		const { client, scenario } = take;
		const { server, exchanges } = await rehearsed(client, scenario).catch((error: unknown) => {
			throw new Told(`over the fake: ${scenario.name}: ${failure(error)}`);
		});
		for (const what of new Set([`the name ${scenario.name}`, ...namesIn(server)])) {
			const other = owner.get(what);
			if (other !== undefined)
				throw new Told(`${what} is in two scenarios: ${other}, ${scenario.name}`);
			owner.set(what, scenario.name);
		}
		ready.push({ ...take, allow: allowed(scenario.given, exchanges) });
	}
	return ready;
}

/** What was given and what the scenario made. */
function namesIn(server: PlaneServer): string[] {
	const written = [...server.items.values(), ...server.comments.values()];
	return [
		...[...server.labels.values()].map((row) => `the label ${row.name}`),
		...[...server.modules.values()].map((row) => `the module ${row.name}`),
		...[...server.collections.values()].map((row) => `the collection ${row.name}`),
		...[...server.items.values()].map((row) => `the work item ${row.name}`),
		...written.flatMap((row) =>
			row.external_id === null ? [] : [`the external id ${row.external_id}`],
		),
	];
}

export async function record(o: {
	apps: readonly App[];
	plane: { url: string; workspace: string; key: string };
	fetch: Fetch;
	write: (file: string, tape: Tape) => void;
	/** Keeps the answers to a scenario that failed; `file` is where its tape would be. The path they are kept at. */
	keep: (file: string, tape: Tape) => string;
	print: (line: string) => void;
	/** Aborted: no further scenario and no further step of one; the projects are removed. */
	stop: AbortSignal;
	clock?: Clock;
}): Promise<0 | 1> {
	const { print, stop } = o;
	const mine = new Set<string>();
	const pages = new Set<string>();
	// Ctrl-C ends a wait of a scenario only: the set-up and the removal keep theirs.
	let ends: AbortSignal | undefined;
	const live = fenced(
		patient(o.fetch, o.clock, () => ends),
		mine,
		pages,
	);
	const over = (fetch: Fetch, headers: Record<string, string>) =>
		planeHttp({
			planeUrl: o.plane.url,
			workspace: o.plane.workspace,
			auth: { headers: () => Promise.resolve(headers), invalidate: () => undefined },
			// `patient` keeps the rate, also of what it sends again.
			limiter: { acquire: () => Promise.resolve() },
			fetch,
		});
	const key = { 'X-API-Key': o.plane.key };

	let takes: Array<Take & { allow: Allowed }>;
	let recorded: Tape['recorded'];
	let stage: Stage;
	try {
		takes = await rehearse(takesOf(o.apps));
		recorded = await editionOf(over(live, {}));
		stage = await liveStage(over(live, key), {
			stop,
			pages,
			made: (id) => {
				mine.add(id);
				// Printed at once: a run that is killed cannot name it any more.
				print(`made the project ${id}`);
			},
		});
	} catch (error) {
		print(`not recorded: ${failure(error)}`);
		if (error instanceof Told) sayLeft(error.left, print);
		return 1;
	}

	const play = async ({ file, client, scenario, allow }: Take & { allow: Allowed }) => {
		const world = await stage.arrange(scenario.given);
		const exchanges: Exchange[] = [];
		const tape = () => {
			const own = new Set([...stage.own, ...Object.values(world.id), ...madeBy(exchanges)]);
			return clean({ recorded, world, exchanges }, own, allow);
		};
		try {
			await scenario.run(client(until(over(recording(live, exchanges), key), stop)), world);
			o.write(file, tape());
		} catch (error) {
			if (exchanges.length === 0) throw error;
			throw new Told(`${failure(error)}; what Plane answered${kept(() => o.keep(file, tape()))}`);
		}
	};

	let written = 0;
	let left: string[];
	try {
		ends = stop;
		for (const take of takes) {
			if (stop.aborted) break;
			try {
				await play(take);
				written++;
				print(`recorded: ${take.scenario.name}`);
			} catch (error) {
				// The others are still recorded: one run tells all that does not hold.
				print(`failed: ${take.scenario.name}: ${failure(error)}`);
			}
		}
	} finally {
		ends = undefined;
		left = await stage.drop();
		sayLeft(left, print);
	}
	print(`${written} of ${takes.length} scenarios are recorded`);
	return written === takes.length && left.length === 0 ? 0 : 1;
}

/** Where they are, or that they are not: an error here is no reason to leave the other scenarios out. */
function kept(keep: () => string): string {
	try {
		return `: ${keep()}`;
	} catch {
		return ' could not be kept';
	}
}

function sayLeft(left: readonly string[], print: (line: string) => void): void {
	// A bare id is that of a project.
	for (const id of left)
		print(
			`MAY BE LEFT, look on Plane and remove it by hand: the ${id.includes(' ') ? id : `project ${id}`}`,
		);
}

/** The ids of what the scenario itself made. A request of Intake names its work item under `issue`. */
const madeBy = (exchanges: readonly Exchange[]): string[] =>
	exchanges.flatMap(({ status, answer }) =>
		status === 201
			? [optStr(answer, 'id'), optStr(answer, 'issue')].filter((id) => id !== null)
			: [],
	);

const textOf = (tape: Tape): string => `${JSON.stringify(tape, null, '\t')}\n`;

/** Keeps files in a directory of its own, made with the first of them. */
function keeper(): (file: string, tape: Tape) => string {
	let dir: string | undefined;
	return (file, tape) => {
		dir ??= mkdtempSync(join(tmpdir(), 'plane-fake-failed-'));
		const to = join(dir, basename(file));
		writeFileSync(to, textOf(tape));
		return to;
	};
}

/** What Plane says of itself without a key. */
async function editionOf(http: PlaneHttp): Promise<Tape['recorded']> {
	const { body } = await http.request('GET', path`/api/instances/`, { base: 'origin' });
	const instance = isRecord(body) ? body.instance : undefined;
	return {
		edition: str(instance, 'edition'),
		version: str(instance, 'current_version'),
		at: new Date().toISOString().slice(0, 10),
	};
}

/** The exit code of the script; `root` is the repository. */
export async function main(root: string): Promise<number> {
	const print = (line: string) => console.log(line);
	const names = ['PLANE_FAKE_URL', 'PLANE_FAKE_WORKSPACE', 'PLANE_FAKE_API_KEY'] as const;
	const [url = '', workspace = '', key = ''] = names.map((name) => process.env[name]?.trim());
	const unset = names.filter((name) => !process.env[name]?.trim());
	if (unset.length > 0) {
		print(`not set: ${unset.join(', ')}`);
		return 2;
	}
	const address = URL.parse(url);
	if (address?.pathname !== '/') {
		print('PLANE_FAKE_URL is not the address of a Plane, like https://plane.example.com');
		return 2;
	}

	const stop = new AbortController();
	for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const)
		process.on(signal, () => {
			stop.abort();
			print('stopping: the projects are removed first, it may take a few minutes');
		});
	// Bun would print the text of such an error and end here, with the projects still on Plane.
	const strays: string[] = [];
	for (const event of ['uncaughtException', 'unhandledRejection'] as const)
		process.on(event, () => {
			strays.push(event);
			print('an error outside the scenarios');
		});

	try {
		const code = await record({
			apps: await loadApps(root),
			plane: { url: address.origin, workspace, key },
			fetch: (input, init) => fetch(input, init),
			write: (file, tape) => {
				mkdirSync(dirname(file), { recursive: true });
				writeFileSync(file, textOf(tape));
			},
			keep: keeper(),
			print,
			stop: stop.signal,
		});
		return strays.length > 0 ? 1 : code;
	} catch (error) {
		print(failure(error));
		return 1;
	}
}

if (import.meta.main) process.exit(await main(resolve(import.meta.dir, '../../..')));
