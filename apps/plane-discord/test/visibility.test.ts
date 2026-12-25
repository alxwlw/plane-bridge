import { PlaneApiError } from '@alxwlw/plane-app/http';
import { describe, expect, test } from 'bun:test';

import type { Tenant } from '../src/config.ts';
import type { TenantRuntime } from '../src/runtime.ts';
import { isHidden, isItemHidden, isItemHiddenById, mentionOwner } from '../src/visibility.ts';
import { FakePlane } from './fake-plane.ts';
import { ID, tenantOf } from './notify-world.ts';

const [A, B, C] = [ID(1), ID(2), ID(3)];

describe('isHidden', () => {
	test('hiddenProjects сильнее projects', () => {
		const tenant = { ...tenantOf([]), projects: [A, B], hiddenProjects: [A] };
		expect([A, B, C].map((id) => isHidden(tenant, id))).toEqual([true, false, true]);
	});

	test('projects null — видно всё, кроме hiddenProjects', () => {
		const tenant = { ...tenantOf([]), projects: null, hiddenProjects: [A] };
		expect([A, B, C].map((id) => isHidden(tenant, id))).toEqual([true, false, false]);
	});
});

const LABEL = ID(40);
const labelled: Tenant = { ...tenantOf([]), hiddenLabels: [{ projectId: A, labelId: LABEL }] };

describe('isItemHidden', () => {
	test('метки неизвестны (null) — скрыта в проекте из hiddenLabels, видна в остальных', () => {
		expect([A, B].map((projectId) => isItemHidden(labelled, { projectId, labels: null }))).toEqual([
			true,
			false,
		]);
	});

	test('скрывает только пара «проект, метка»', () => {
		expect(
			[
				{ projectId: A, labels: [ID(41), LABEL] },
				{ projectId: A, labels: [ID(41)] },
				{ projectId: A, labels: [] },
				{ projectId: B, labels: [LABEL] },
			].map((item) => isItemHidden(labelled, item)),
		).toEqual([true, false, false, false]);
	});
});

describe('isItemHiddenById', () => {
	const runtime = (plane: FakePlane) => ({ tenant: labelled, plane }) as unknown as TenantRuntime;

	test('проект без скрытых меток — запроса в Plane нет', async () => {
		const plane = new FakePlane();
		let reads = 0;
		plane.getWorkItem = async () => {
			reads += 1;
			throw new Error('unexpected read');
		};
		expect(await isItemHiddenById(runtime(plane), B, ID(100))).toBe(false);
		expect(reads).toBe(0);
	});

	test('404 пробрасывается', async () => {
		const error = await isItemHiddenById(runtime(new FakePlane()), A, ID(100)).then(
			() => null,
			(err: unknown) => err,
		);
		expect(error).toBeInstanceOf(PlaneApiError);
		expect((error as PlaneApiError).status).toBe(404);
	});
});

describe('mentionOwner', () => {
	const WS = ID(900);
	const of = (id: string, projects: string[], workspaceId = WS): Tenant => ({
		...tenantOf([], id),
		workspaceId,
		projects,
	});
	const tenants = [of('elsewhere', [C], ID(902)), of('initech', [A]), of('umbrella', [B])];

	test('проект в списке второго тенанта → он', () => {
		expect(mentionOwner(tenants, WS, B)).toBe('umbrella');
	});

	test('проекта нет ни у кого → первый тенант воркспейса', () => {
		expect(mentionOwner(tenants, WS, ID(9))).toBe('initech');
	});

	test('тенант другого воркспейса не выбирается', () => {
		expect(mentionOwner(tenants, WS, C)).toBe('initech');
		expect(mentionOwner(tenants, ID(903), C)).toBeNull();
	});
});
