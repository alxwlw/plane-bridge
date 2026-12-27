// The script as the owner starts it: a process of its own, with the stand-in behind a port.
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterAll, describe, expect, test } from 'bun:test';

import { loadApps, takesOf } from '../scripts/record.ts';
import type { Tape } from '../src/index.ts';
import { ADDRESS, KEY, LivePlane, PRIVATE, served, SLUG } from './live-plane.ts';

const dir = mkdtempSync(join(tmpdir(), 'plane-fake-record-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('the script', () => {
	const repo = join(dir, 'repo');
	const home = join(repo, 'apps/plane-small/test');
	mkdirSync(home, { recursive: true });
	/** The temporary directory of the script. */
	const temporary = join(dir, 'tmp');
	mkdirSync(temporary);
	/** What a line says of the answers kept in `name`, once the directory of the run is written as `RUN`. */
	const answers = (name: string) => `; what Plane answered: ${temporary}/RUN/${name}.json`;
	const named = (lines: string[]) =>
		lines.map((line) => line.replace(/\/plane-fake-failed-\w{6}\//, '/RUN/'));
	const starter = join(dir, 'start.ts');
	writeFileSync(
		starter,
		`import { main } from ${JSON.stringify(join(import.meta.dir, '../scripts/record.ts'))};
process.exit(await main(${JSON.stringify(repo)}));
`,
	);
	/** The one application of `repo`, with the bodies of its scenarios by name. */
	const scenarios = (bodies: Record<string, string>) =>
		writeFileSync(
			join(home, 'plane-scenarios.ts'),
			`export const client = (http) => http;
const labels = (http, w) => http.listAll('/projects/' + w.main + '/labels/');
export const sets = [{ dir: import.meta.dir + '/recordings', scenarios: [${Object.entries(bodies)
				.map(
					([name, body]) =>
						`{ name: ${JSON.stringify(name)}, run: async (http, w) => { ${body} } }`,
				)
				.join(', ')}] }];
`,
		);

	function start(script: string, env: Record<string, string>) {
		const child = Bun.spawn([process.execPath, script], {
			env: {
				PATH: process.env.PATH ?? '',
				HOME: process.env.HOME ?? '',
				TMPDIR: temporary,
				...env,
			},
			stdout: 'pipe',
			stderr: 'pipe',
		});
		let said = '';
		const reading = Promise.all(
			[child.stdout, child.stderr].map(async (stream) => {
				for await (const chunk of stream) said += new TextDecoder().decode(chunk);
			}),
		);
		return {
			child,
			said: () => said,
			done: async () => {
				const [code] = await Promise.all([child.exited, reading]);
				return { code, lines: said.trimEnd().split('\n') };
			},
		};
	}
	const script = join(import.meta.dir, '../scripts/record.ts');
	const envOf = (url: string, key = KEY) => ({
		PLANE_FAKE_URL: url,
		PLANE_FAKE_WORKSPACE: SLUG,
		PLANE_FAKE_API_KEY: key,
	});

	test('without its environment it says what is not set, and exits with 2', async () => {
		const { PLANE_FAKE_URL } = envOf(ADDRESS);
		const some = await start(script, { PLANE_FAKE_URL, PLANE_FAKE_WORKSPACE: ' ' }).done();
		expect(some).toEqual({ code: 2, lines: ['not set: PLANE_FAKE_WORKSPACE, PLANE_FAKE_API_KEY'] });
		const { PLANE_FAKE_API_KEY: _key, ...rest } = envOf(ADDRESS);
		const one = await start(script, rest).done();
		expect(one).toEqual({ code: 2, lines: ['not set: PLANE_FAKE_API_KEY'] });
		for (const url of ['plane', `${ADDRESS}/plane`]) {
			const { code, lines } = await start(script, envOf(url)).done();
			expect(code).toBe(2);
			expect(lines).toEqual([
				'PLANE_FAKE_URL is not the address of a Plane, like https://plane.example.com',
			]);
		}
	}, 30_000);

	test('it runs the scenarios of the four applications outside a test', async () => {
		const plane = new LivePlane();
		plane.addProject('5a1e0000-0000-4000-8000-000000000001', 'ZZFAKE', 'of somebody');
		const { url, stop } = served(plane);
		const { code, lines } = await start(script, envOf(`${url}/`)).done();
		await stop();
		// Every one of them held over the fake before this was asked.
		expect(lines).toEqual([
			'not recorded: nothing is made, there is a project already: ZZFAKE 5a1e0000-0000-4000-8000-000000000001',
		]);
		expect(code).toBe(1);
	}, 30_000);

	test('a tape is written beside its scenarios, and the exit code is 0', async () => {
		const plane = new LivePlane();
		const { url, stop } = served(plane);
		scenarios({
			'nothing is labelled': 'if ((await labels(http, w)).length > 0) throw new Error("some");',
		});
		// The first request is asked again, after a wait of no length.
		plane.instead = (_asked, nth) =>
			nth === 1 ? new Response(null, { status: 429, headers: { 'Retry-After': '0' } }) : undefined;
		const { code, lines } = await start(starter, envOf(url)).done();
		await stop();
		expect(lines).toEqual([
			...plane.made.map((id) => `made the project ${id}`),
			'recorded: nothing is labelled',
			'1 of 1 scenarios are recorded',
		]);
		expect(code).toBe(0);
		expect(readdirSync(join(home, 'recordings'))).toEqual(['nothing-is-labelled.json']);
		const [take] = takesOf(await loadApps(repo));
		const text = await Bun.file(take!.file).text();
		const tape = JSON.parse(text) as Tape;
		expect(text).toBe(`${JSON.stringify(tape, null, '\t')}\n`);
		expect(tape.exchanges.map(({ status }) => status)).toEqual([200]);
	}, 30_000);

	test('the answers to the scenarios that failed are in one new directory, and none is a tape', async () => {
		const plane = new LivePlane();
		const { url, stop } = served(plane);
		const fails = (request: string) =>
			`await ${request}; if (w.identifier !== "MAIN") throw new Error("not as expected");`;
		scenarios({
			'it reads the members': fails('http.listAll("/members/")'),
			'it reads the labels': fails('labels(http, w)'),
		});
		const recordings = join(home, 'recordings');
		rmSync(recordings, { recursive: true, force: true });
		const { code, lines } = await start(starter, envOf(url)).done();
		await stop();
		expect(code).toBe(1);
		const files = lines.flatMap((line) => / what Plane answered: (.+)$/.exec(line)?.[1] ?? []);
		expect(files).toHaveLength(2);
		const [run] = files.map((file) => dirname(file));
		expect(files).toEqual([`${run}/it-reads-the-members.json`, `${run}/it-reads-the-labels.json`]);
		expect(dirname(run!)).toBe(temporary);
		expect(readdirSync(run!).toSorted()).toEqual([
			'it-reads-the-labels.json',
			'it-reads-the-members.json',
		]);
		expect(existsSync(recordings)).toBe(false);
		const texts = files.map((file) => readFileSync(file, 'utf8'));
		const [members, labels] = texts.map((text) => JSON.parse(text) as Tape);
		expect(members?.exchanges).toMatchObject([
			{ path: '/members/', status: 200, answer: [{ id: members?.world.me, display_name: 'text' }] },
		]);
		expect(labels?.exchanges.map(({ path }) => path)).toEqual([
			`/projects/${labels?.world.main}/labels/`,
		]);
		expect(PRIVATE.filter((word) => texts.join('').includes(word))).toEqual([]);
	}, 30_000);

	test('the key and the address are not printed', async () => {
		const outputs: string[] = [];
		const attempt = async (plane: LivePlane, env?: Record<string, string>) => {
			const { url, stop } = served(plane);
			const { code, lines } = await start(starter, env ?? envOf(url)).done();
			await stop();
			outputs.push(...lines);
			const { port } = new URL(url);
			expect(lines.filter((line) => line.includes(port) || line.includes('127.0.0.1'))).toEqual([]);
			return { code, lines };
		};
		scenarios({
			'an answer in an error': 'throw new Error(JSON.stringify(await http.listAll("/members/")));',
			'nobody waits for it':
				'void Promise.reject(new Error(JSON.stringify(await labels(http, w))));',
			'thrown in a timer': `if (w.identifier === 'MAIN') return;
				const rows = JSON.stringify(await http.listAll("/members/"));
				await new Promise((go) => { setTimeout(() => { go(); throw new Error(rows); }, 1); });`,
			'a refused one':
				'if (w.identifier !== "MAIN") await http.request("GET", "/projects/x/states/");',
		});
		// The first one fails over the fake too, and then nothing is asked.
		expect((await attempt(new LivePlane())).lines).toEqual([
			'not recorded: over the fake: an answer in an error: not as expected at plane-scenarios.ts:3',
		]);
		scenarios({
			'an answer in an error':
				'if (w.identifier !== "MAIN") throw new Error(JSON.stringify(await http.listAll("/members/")));',
			'nobody waits for it':
				'const rows = await labels(http, w); if (w.identifier !== "MAIN") void Promise.reject(new Error(JSON.stringify(rows)));',
			'thrown in a timer': `if (w.identifier === 'MAIN') return;
				const rows = JSON.stringify(await http.listAll("/members/"));
				await new Promise((go) => { setTimeout(() => { go(); throw new Error(rows); }, 1); });`,
			'a refused one':
				'if (w.identifier !== "MAIN") await http.request("GET", "/projects/x/states/");',
		});
		const plane = new LivePlane();
		const { code, lines } = await attempt(plane);
		expect(code).toBe(1);
		expect(named(lines.slice(2))).toEqual([
			`failed: an answer in an error: not as expected at plane-scenarios.ts:3${answers('an-answer-in-an-error')}`,
			'recorded: nobody waits for it',
			'an error outside the scenarios',
			'an error outside the scenarios',
			'recorded: thrown in a timer',
			`failed: a refused one: Plane answered 403 to GET /projects/:project/states/${answers('a-refused-one')}`,
			'2 of 4 scenarios are recorded',
		]);
		expect(plane.identifiers()).toEqual(['ROAD']);
	}, 30_000);

	test('a failed scenario of the report is named by its own line', async () => {
		const plane = new LivePlane();
		scenarios({ holds: '' });
		const report = join(repo, 'apps/plane-report/test');
		mkdirSync(report, { recursive: true });
		writeFileSync(
			join(report, 'report-scenarios.ts'),
			`export const client = (http) => http;
const run = async (http, w) => {
	await http.listAll('/members/');
	if (w.identifier !== 'MAIN') throw new Error('not so');
};
export const sets = [{ dir: import.meta.dir + '/recordings', scenarios: [{ name: 'a report row', run }] }];
`,
		);
		const { url, stop } = served(plane);
		const { code, lines } = await start(starter, envOf(url)).done();
		await stop();
		rmSync(join(repo, 'apps/plane-report'), { recursive: true });
		expect(named(lines.slice(2))).toContain(
			`failed: a report row: not as expected at report-scenarios.ts:4${answers('a-report-row')}`,
		);
		expect(code).toBe(1);
	}, 30_000);

	test('an error outside the scenarios is not a success, though all are recorded', async () => {
		const plane = new LivePlane();
		const { url, stop } = served(plane);
		scenarios({ stray: 'if (w.identifier !== "MAIN") void Promise.reject(new Error("stray"));' });
		const { code, lines } = await start(starter, envOf(url)).done();
		await stop();
		expect(lines.slice(2)).toContain('1 of 1 scenarios are recorded');
		expect(lines.slice(2)).toContain('an error outside the scenarios');
		expect(code).toBe(1);
		expect(plane.identifiers()).toEqual(['ROAD']);
	}, 30_000);

	test('scenarios that do not load are a failure without its text', async () => {
		const plane = new LivePlane();
		const { url, stop } = served(plane);
		writeFileSync(join(home, 'plane-scenarios.ts'), `throw new Error('${KEY}');\n`);
		const { code, lines } = await start(starter, envOf(url)).done();
		await stop();
		expect(lines).toEqual(['not as expected at plane-scenarios.ts:1']);
		expect(code).toBe(1);
		expect(plane.asked).toEqual([]);
	}, 30_000);

	for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const)
		test(`${signal} in the middle of a scenario ends in the removal of both projects`, async () => {
			const plane = new LivePlane();
			scenarios({
				'asks many times': 'for (let i = 0; i < 25; i++) await labels(http, w);',
				'is never started': 'await http.listAll("/members/");',
			});
			const { url, stop } = served(plane, async (nth) => {
				if (nth !== 12) return;
				started.child.kill(signal);
				// The answer comes when the signal has been heard.
				while (!started.said().includes('stopping')) await Bun.sleep(5);
			});
			const started = start(starter, envOf(url));
			const { code, lines } = await started.done();
			await stop();
			expect(named(lines)).toEqual([
				...plane.made.map((id) => `made the project ${id}`),
				'stopping: the projects are removed first, it may take a few minutes',
				`failed: asks many times: stopped${answers('asks-many-times')}`,
				'0 of 2 scenarios are recorded',
			]);
			expect(code).toBe(1);
			expect(plane.made).toHaveLength(2);
			expect(plane.identifiers()).toEqual(['ROAD']);
			expect(plane.asked.filter(({ path }) => path.endsWith('/labels/'))).toHaveLength(3);
		}, 30_000);
});
