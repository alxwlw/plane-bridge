// `/plane-link` on a thread whose row was written before projects were recorded.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PlaneApiError } from '@alxwlw/plane-app/http';
import { describe, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';

import { messages } from '../src/i18n.ts';
import { Store } from '../src/store.ts';
import { chatInputPayload } from './discord-harness.ts';
import { GUILD, LAB, MAPPED, P_LAB, setup, THREAD, type World } from './interactions-world.ts';
import { archive } from './fake-plane.ts';

const link = (w: World, key: string) =>
	w.ask(
		chatInputPayload({
			id: w.ids.next(),
			guildId: GUILD,
			name: 'plane-link',
			channel: { id: THREAD, type: 11, parent_id: MAPPED },
			options: [{ name: 'key', type: 3, value: key }],
		}),
	);

function seed(w: World, id: string, seq: number) {
	w.plane.server.addItem({ id, project: P_LAB, sequence_id: seq, name: 'Починить вход' });
}

/** THREAD is held by `w41` in a row without a project: the interface cannot write one. */
async function withOldRow(
	run: (w: World) => Promise<void>,
	opts: Parameters<typeof setup>[0] = {},
): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), 'plane-discord-ix-'));
	try {
		const path = join(dir, 'state.sqlite');
		const w = await setup({ ...opts, store: new Store(path) });
		const db = new Database(path);
		db.query(
			'INSERT INTO threads (tenant, work_item_id, channel_id, thread_id) VALUES (?, ?, ?, ?)',
		).run('initech', 'w41', MAPPED, THREAD);
		db.close();
		seed(w, 'w40', 40);
		seed(w, 'w41', 41);
		await run(w);
		w.store.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const refusal = (content: string) => [['tok-900000000000000001', { content, ephemeral: true }]];
const elsewhere = 'Тред уже привязан к другой задаче.';

describe('/plane-link on a thread of an old row without a project', () => {
	test('another item holds the thread → its key is named', async () => {
		await withOldRow(async (w) => {
			await link(w, 'LAB-40');
			await w.settle();
			expect(w.discord.callsOf('followup')).toEqual(
				refusal(messages('ru').threadLinkedTo('LAB-41')),
			);
		});
	});

	test('Plane fails to answer about the old row item → a reply without a key', async () => {
		await withOldRow(async (w) => {
			w.plane.getWorkItem = async () => {
				throw new PlaneApiError(500, 'GET', '/x/');
			};
			await link(w, 'LAB-40');
			await w.settle();
			expect(w.discord.callsOf('followup')).toEqual(refusal(elsewhere));
			expect(w.logs.filter((l) => l.event === 'ix.done').map((l) => l.result)).toEqual([
				'already_linked',
			]);
		});
	});

	test('the old row item is archived in the only project → a reply without a key, no empty project goes to Plane', async () => {
		await withOldRow(
			async (w) => {
				archive(w.plane, 'w41');
				const ask = spyOn(w.plane, 'getWorkItem');
				await link(w, 'LAB-40');
				await w.settle();
				expect(w.discord.callsOf('followup')).toEqual(refusal(elsewhere));
				expect(ask.mock.calls).toEqual([[P_LAB, 'w41']]);
			},
			{ cached: [LAB] },
		);
	});

	test.failing(
		'DX-330: the old row item is in no project → a reply without a key, no empty project goes to Plane',
		async () => {
			await withOldRow(async (w) => {
				w.plane.server.items.delete('w41');
				const ask = spyOn(w.plane, 'getWorkItem');
				await link(w, 'LAB-40');
				await w.settle();
				expect(w.discord.callsOf('followup')).toEqual(refusal(elsewhere));
				// one question per project of the tenant, and nothing after the search came up empty
				expect(ask.mock.calls).toEqual(
					[...w.plane.server.projects.keys()].map((id) => [id, 'w41']),
				);
			});
		},
	);
});
