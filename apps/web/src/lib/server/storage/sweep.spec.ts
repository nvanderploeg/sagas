import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Db } from '../db/client.ts';
import { attachments, storageDeletions } from '../db/schema.ts';
import { testDb } from '#lib/server/test/db.ts';
import { seedActor, seedLabour, seedRealm } from '#lib/server/test/fixtures.ts';
import { StorageError, type StorageDriver } from './driver.ts';
import { scheduleStorageSweep, sweepStorage } from './sweep.ts';

let db: Db;
let actorId: number;
let labourId: number;

beforeEach(async () => {
	db = await testDb();
	actorId = (await seedActor(db)).id;
	labourId = (await seedLabour(db, { realmId: (await seedRealm(db)).id })).id;
});

const NOW = new Date('2026-01-01T12:00:00Z');

function fakeDriver(failures: Record<string, Error> = {}) {
	const deleted: string[] = [];
	const unexpected = () => {
		throw new Error('sweeper called a driver method other than delete');
	};
	const driver = new Proxy(
		{
			delete: async (key: string) => {
				deleted.push(key);
				if (failures[key]) throw failures[key];
			}
		},
		{ get: (target, prop) => (prop in target ? target[prop as 'delete'] : unexpected) }
	) as unknown as StorageDriver;
	return { driver, deleted };
}

const file = (key: string, extra: { status: 'pending' | 'confirmed'; expiresAt?: Date }) => ({
	kind: 'file' as const,
	createdById: actorId,
	storageKey: key,
	filename: 'a.png',
	mime: 'image/png',
	size: 10,
	labourId,
	...extra
});

const rows = async () => (await db.select().from(attachments)).map((r) => r.storageKey).sort();
const queue = async () =>
	(await db.select().from(storageDeletions)).sort((a, b) => (a.key < b.key ? -1 : 1));

describe('sweepStorage', () => {
	it('removes an expired pending upload and its object, leaving unexpired and confirmed files', async () => {
		await db
			.insert(attachments)
			.values([
				file('expired', { status: 'pending', expiresAt: new Date(NOW.getTime() - 1) }),
				file('fresh', { status: 'pending', expiresAt: new Date(NOW.getTime() + 1) }),
				file('confirmed', { status: 'confirmed' })
			]);
		const { driver, deleted } = fakeDriver();

		const result = await sweepStorage(db, driver, NOW);

		expect(result).toEqual({ expired: 1, deleted: 1, failed: 0 });
		expect(deleted).toEqual(['expired']);
		expect(await rows()).toEqual(['confirmed', 'fresh']);
		expect(await queue()).toEqual([]);
	});

	it('keeps a pending row whose expiry is exactly now', async () => {
		await db.insert(attachments).values(file('edge', { status: 'pending', expiresAt: NOW }));
		const { driver, deleted } = fakeDriver();

		expect(await sweepStorage(db, driver, NOW)).toEqual({ expired: 0, deleted: 0, failed: 0 });
		expect(deleted).toEqual([]);
		expect(await rows()).toEqual(['edge']);
	});

	it('treats a 404 as done, keeps a failing key with its error, and drains past it across batches', async () => {
		await db
			.insert(storageDeletions)
			.values(['a', 'b', 'c', 'd', 'e'].map((key) => ({ key, enqueuedAt: NOW })));
		const { driver, deleted } = fakeDriver({
			a: new StorageError(404, 'gone'),
			b: new Error('disk on fire')
		});

		const result = await sweepStorage(db, driver, NOW, { batchSize: 2 });

		expect(result).toEqual({ expired: 0, deleted: 4, failed: 1 });
		expect(deleted).toEqual(['a', 'b', 'c', 'd', 'e']);
		const left = await queue();
		expect(left.map((r) => r.key)).toEqual(['b']);
		expect(left[0]).toMatchObject({ attempts: 1, lastError: 'disk on fire' });
	});

	it('is idempotent once everything succeeded', async () => {
		await db
			.insert(attachments)
			.values(file('expired', { status: 'pending', expiresAt: new Date(NOW.getTime() - 1) }));
		const { driver } = fakeDriver();
		await sweepStorage(db, driver, NOW);

		expect(await sweepStorage(db, driver, NOW)).toEqual({ expired: 0, deleted: 0, failed: 0 });
	});
});

describe('scheduleStorageSweep', () => {
	it('skips while storage is unavailable, sweeps once available, and stop awaits the running pass', async () => {
		await db.insert(storageDeletions).values({ key: 'k', enqueuedAt: NOW });
		await db
			.insert(attachments)
			.values(file('expired', { status: 'pending', expiresAt: new Date(NOW.getTime() - 1) }));
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		const calls: string[] = [];
		const driver = {
			delete: async (key: string) => {
				calls.push(key);
				await gate;
			}
		} as unknown as StorageDriver;
		let state: { driver: StorageDriver | null; available: boolean } = {
			driver: null,
			available: false
		};
		const stop = scheduleStorageSweep(db, () => state, { everyMs: 20, now: () => NOW.getTime() });

		const idle = () => new Promise((resolve) => setTimeout(resolve, 100));
		const untouched = async () => {
			expect(calls).toEqual([]);
			expect(await rows()).toEqual(['expired']);
			expect(await queue()).toMatchObject([{ key: 'k', attempts: 0 }]);
		};
		await idle();
		await untouched();
		state = { driver, available: false };
		await idle();
		await untouched();
		state = { driver: null, available: true };
		await idle();
		await untouched();

		state = { driver, available: true };
		await vi.waitFor(() => expect(calls).toEqual(['expired']));
		await idle();
		expect(calls).toEqual(['expired']);

		let stopped = false;
		const stopping = stop().then(() => (stopped = true));
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(stopped).toBe(false);
		release();
		await stopping;
		expect(await queue()).toEqual([]);
		expect(await rows()).toEqual([]);
	});

	it('runs no pass after stop', async () => {
		const { driver, deleted } = fakeDriver();
		const stop = scheduleStorageSweep(db, () => ({ driver, available: true }), {
			everyMs: 20,
			now: () => NOW.getTime()
		});
		await stop();
		await db.insert(storageDeletions).values({ key: 'late', enqueuedAt: NOW });

		await new Promise((resolve) => setTimeout(resolve, 100));

		expect(deleted).toEqual([]);
		expect(await queue()).toHaveLength(1);
	});
});
