import { createWriteStream, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Db } from '#lib/server/db/client.ts';
import { attachments, storageDeletions } from '#lib/server/db/schema.ts';
import type { StorageDriver } from '#lib/server/storage/driver.ts';
import { newKey } from '#lib/server/storage/keys.ts';
import { createLocalDriver } from '#lib/server/storage/local.ts';
import { sweepStorage } from '#lib/server/storage/sweep.ts';
import { testDb } from '#lib/server/test/db.ts';
import { seedActor, seedLabour, seedRealm } from '#lib/server/test/fixtures.ts';
import { exportBundle } from './export.ts';
import { importBundle } from './import.ts';

const NOW = Date.UTC(2026, 0, 1);
const DATA = Buffer.from('restored');
const KEY = newKey('att/', NOW, () => 0.5);
const OTHER = newKey('att/', NOW + 1, () => 0.5);

let root: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), 'sagas-race-'));
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

function localAt(name: string): StorageDriver {
	return createLocalDriver({
		dir: join(root, name),
		secret: Buffer.alloc(32, 7),
		maxBytes: 1 << 20,
		now: () => NOW
	});
}

async function present(driver: StorageDriver, key: string): Promise<boolean> {
	const body = await driver.get(key);
	body?.destroy();
	return body !== null;
}

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => (resolve = done));
	return { promise, resolve };
}

async function bundleWithFile(): Promise<string> {
	const source = await testDb();
	const actor = await seedActor(source);
	const labour = await seedLabour(source, { realmId: (await seedRealm(source, 'AM')).id });
	await source.insert(attachments).values({
		kind: 'file',
		status: 'confirmed',
		createdById: actor.id,
		labourId: labour.id,
		storageKey: KEY,
		filename: 'a.txt',
		mime: 'text/plain',
		size: DATA.length
	});
	const storage = localAt('source');
	await storage.put(KEY, Readable.from([DATA]), { size: DATA.length });
	const file = join(root, 'bundle.zip');
	await pipeline(
		exportBundle(source, { storage, embedFiles: true }).stream,
		createWriteStream(file)
	);
	return file;
}

const queued = async (db: Db) =>
	(await db.select({ key: storageDeletions.key }).from(storageDeletions))
		.map((row) => row.key)
		.sort();

async function waitingOnLock(db: Db): Promise<void> {
	await vi.waitFor(async () => {
		const { rows } = await db.$client.query(
			`SELECT 1 FROM pg_stat_activity
			 WHERE datname = current_database() AND wait_event_type = 'Lock'
			   AND query LIKE 'DELETE FROM sagas_storage_deletions%'`
		);
		expect(rows).toHaveLength(1);
	});
}

describe('sweeper and import on a reused storage key', () => {
	it('holds the import behind the sweeper mid-delete, so the restored object survives', async () => {
		const bundle = await bundleWithFile();
		const target = await testDb();
		await target.insert(storageDeletions).values({ key: KEY, enqueuedAt: new Date(NOW) });
		const real = localAt('target');
		const entered = deferred();
		const gate = deferred();
		const shared: StorageDriver = Object.create(real, {
			delete: {
				value: async (key: string) => {
					entered.resolve();
					await gate.promise;
					await real.delete(key);
				}
			}
		});

		const sweeping = sweepStorage(target, shared, new Date(NOW));
		const importing = (async () => {
			await entered.promise;
			await importBundle(target, bundle, { maxExpandedBytes: 1 << 30, storage: shared });
			return true;
		})();
		importing.catch(() => {});
		sweeping.catch(() => {});
		try {
			await entered.promise;
			await waitingOnLock(target);
			expect(await present(real, KEY)).toBe(false);
		} finally {
			gate.resolve();
			await Promise.allSettled([sweeping, importing]);
		}
		expect(await sweeping).toEqual({ expired: 0, deleted: 1, failed: 0 });
		await importing;

		expect(await present(real, KEY)).toBe(true);
		expect(await queued(target)).toEqual([]);
	});

	it('skips a key another transaction holds, and drains the rest', async () => {
		const db = await testDb();
		await db.insert(storageDeletions).values([
			{ key: KEY, enqueuedAt: new Date(NOW) },
			{ key: OTHER, enqueuedAt: new Date(NOW) }
		]);
		const deleted: string[] = [];
		const driver = {
			delete: async (key: string) => void deleted.push(key)
		} as unknown as StorageDriver;
		const holder = await db.$client.connect();
		try {
			await holder.query('BEGIN');
			await holder.query('SELECT key FROM sagas_storage_deletions WHERE key = $1 FOR UPDATE', [
				KEY
			]);

			let timer!: NodeJS.Timeout;
			const timedOut = new Promise<'blocked'>((resolve) => {
				timer = setTimeout(() => resolve('blocked'), 3000);
			});
			const swept = sweepStorage(db, driver, new Date(NOW));
			swept.catch(() => {});
			const result = await Promise.race([swept, timedOut]);
			clearTimeout(timer);

			expect(result, 'sweeper blocked on a locked key').toEqual({
				expired: 0,
				deleted: 1,
				failed: 0
			});
			expect(deleted).toEqual([OTHER]);
			expect(await db.select().from(storageDeletions)).toMatchObject([{ key: KEY, attempts: 0 }]);
		} finally {
			await holder.query('ROLLBACK').catch(() => {});
			holder.release();
		}
	});
});
