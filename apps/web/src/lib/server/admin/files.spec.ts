import { createHash } from 'node:crypto';
import { createWriteStream, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '#lib/server/db/client.ts';
import { attachments, storageDeletions } from '#lib/server/db/schema.ts';
import { StorageError, type StorageDriver } from '#lib/server/storage/driver.ts';
import { newKey } from '#lib/server/storage/keys.ts';
import { createLocalDriver } from '#lib/server/storage/local.ts';
import { testDb } from '#lib/server/test/db.ts';
import { seedActor, seedLabour, seedRealm } from '#lib/server/test/fixtures.ts';
import { exportBundle, exportEstimate } from './export.ts';
import { importBundle } from './import.ts';
import { BundleError, buildSchema, type Manifest } from './manifest.ts';
import { BUNDLE_TABLES, tableSql } from './tables.ts';
import { pipeEntry, readDirectory, zipChunks } from './zip.ts';

const NOW = Date.UTC(2026, 0, 1);
const MAX = 1 << 20;
const LIMITS = { maxExpandedBytes: 1 << 30 };
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const keyOf = (n: number) => newKey('att/', NOW + n, () => 0.5);

let root: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), 'sagas-files-'));
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

function driverAt(name: string, maxBytes = MAX): StorageDriver {
	return createLocalDriver({
		dir: join(root, name),
		secret: Buffer.alloc(32, 7),
		maxBytes,
		now: () => NOW
	});
}

async function put(driver: StorageDriver, key: string, data: Buffer): Promise<void> {
	await driver.put(key, Readable.from([data]), { size: data.length });
}

async function read(driver: StorageDriver, key: string): Promise<Buffer | null> {
	const body = await driver.get(key);
	if (!body) return null;
	const parts: Buffer[] = [];
	for await (const chunk of body) parts.push(chunk as Buffer);
	return Buffer.concat(parts);
}

async function entriesOf(zip: string): Promise<Map<string, Buffer>> {
	const found = new Map<string, Buffer>();
	for (const entry of await readDirectory(zip)) {
		const parts: Buffer[] = [];
		await pipeEntry(
			zip,
			entry,
			new Writable({
				write(chunk: Buffer, _encoding, callback) {
					parts.push(chunk);
					callback();
				}
			})
		);
		found.set(entry.name, Buffer.concat(parts));
	}
	return found;
}

async function exportTo(db: Db, name: string, options: Parameters<typeof exportBundle>[1]) {
	const file = join(root, name);
	await pipeline(exportBundle(db, options).stream, createWriteStream(file));
	return file;
}

// Zips `entries` plus a format 3 manifest that lists `listed` (default: the entries themselves).
async function bundleOf(
	name: string,
	entries: Map<string, Buffer>,
	listed: Map<string, Buffer> = entries
): Promise<string> {
	const manifest: Manifest = {
		format: 3,
		service: 'sagas',
		appVersion: 'test',
		createdAt: new Date(NOW).toISOString(),
		schema: buildSchema(),
		files: [...listed].map(([path, data]) => ({ path, size: data.length, sha256: sha(data) }))
	};
	const file = join(root, name);
	await pipeline(
		Readable.from(
			zipChunks([
				...[...entries].map(([entryName, data]) => ({ name: entryName, data })),
				{ name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest)) }
			])
		),
		createWriteStream(file)
	);
	return file;
}

const ONE = Buffer.from('one');
const TWO = Buffer.from('two two');

async function withAttachments(db: Db) {
	const actor = await seedActor(db);
	const realm = await seedRealm(db, 'AM');
	const labour = await seedLabour(db, { realmId: realm.id, title: 'Holder' });
	const base = {
		createdById: actor.id,
		labourId: labour.id,
		filename: 'a.txt',
		mime: 'text/plain'
	};
	const file = (key: string, size: number, status: 'confirmed' | 'pending' = 'confirmed') => ({
		...base,
		kind: 'file' as const,
		status,
		storageKey: key,
		size,
		expiresAt: status === 'pending' ? new Date(NOW) : null
	});
	await db.insert(attachments).values([
		file(keyOf(1), ONE.length),
		file(keyOf(2), TWO.length),
		file(keyOf(3), 5, 'pending'),
		file(keyOf(4), 9),
		{
			createdById: actor.id,
			labourId: labour.id,
			kind: 'url' as const,
			url: 'https://example.com'
		}
	]);
	return { actor, realm, labour };
}

async function sourceWithFiles(): Promise<{ db: Db; storage: StorageDriver }> {
	const db = await testDb();
	await withAttachments(db);
	const storage = driverAt('source');
	await put(storage, keyOf(1), ONE);
	await put(storage, keyOf(2), TWO);
	await put(storage, keyOf(3), Buffer.from('pend!'));
	return { db, storage };
}

async function embeddedEntries(db: Db, storage: StorageDriver): Promise<Map<string, Buffer>> {
	const entries = await entriesOf(await exportTo(db, 'src.zip', { storage, embedFiles: true }));
	entries.delete('manifest.json');
	return entries;
}

const queued = async (db: Db) =>
	(await db.select({ key: storageDeletions.key }).from(storageDeletions))
		.map((row) => row.key)
		.sort();

async function rowCounts(db: Db): Promise<Record<string, number>> {
	const found: Record<string, number> = {};
	for (const { name } of BUNDLE_TABLES) {
		found[name] = (
			await db.$client.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${tableSql(name)}`)
		).rows[0].n;
	}
	return found;
}

describe('export with files', () => {
	it('embeds exactly the confirmed file Attachments whose bytes exist, with true size and sha256', async () => {
		const { db, storage } = await sourceWithFiles();

		const entries = await entriesOf(await exportTo(db, 'out.zip', { storage, embedFiles: true }));

		expect([...entries.keys()].sort()).toEqual(
			['db.ndjson', 'manifest.json', `files/${keyOf(1)}`, `files/${keyOf(2)}`].sort()
		);
		const manifest: Manifest = JSON.parse(entries.get('manifest.json')!.toString());
		expect(manifest.format).toBe(3);
		expect(manifest.files).toHaveLength(3);
		expect(manifest.files).toContainEqual({
			path: `files/${keyOf(2)}`,
			size: TWO.length,
			sha256: sha(TWO)
		});
		expect(entries.get(`files/${keyOf(2)}`)).toEqual(TWO);
	});

	it('stays format 2 unless files are asked for, and refuses to embed without storage', async () => {
		const { db, storage } = await sourceWithFiles();

		const plain = await entriesOf(await exportTo(db, 'plain.zip', { storage }));

		expect([...plain.keys()].sort()).toEqual(['db.ndjson', 'manifest.json']);
		expect(JSON.parse(plain.get('manifest.json')!.toString()).format).toBe(2);
		expect(() => exportBundle(db, { storage: null, embedFiles: true })).toThrow(StorageError);
	});

	it('estimates only confirmed file Attachments', async () => {
		const { db } = await sourceWithFiles();

		const estimate = await exportEstimate(db);

		expect(estimate.files).toBe(3);
		expect(estimate.fileBytes).toBe(ONE.length + TWO.length + 9);
		expect(estimate.rowsBytes).toBeGreaterThan(0);
	});
});

describe('import with files', () => {
	it('round-trips every file into an empty storage under its own key', async () => {
		const { db: source, storage } = await sourceWithFiles();
		const bundle = await exportTo(source, 'out.zip', { storage, embedFiles: true });
		const target = await testDb();
		const targetStorage = driverAt('target');

		const result = await importBundle(target, bundle, { ...LIMITS, storage: targetStorage });

		expect(result).toMatchObject({ format: 3, files: 2, ignoredFiles: 0 });
		expect(await read(targetStorage, keyOf(1))).toEqual(ONE);
		expect(await read(targetStorage, keyOf(2))).toEqual(TWO);
		expect(await read(targetStorage, keyOf(3))).toBeNull();
		expect(await rowCounts(target)).toEqual(await rowCounts(source));
	});

	it('changes no row when a file fails its checksum, and enqueues the files already stored', async () => {
		const { db: source, storage } = await sourceWithFiles();
		const entries = await embeddedEntries(source, storage);
		const tampered = new Map(entries);
		tampered.set(`files/${keyOf(2)}`, Buffer.from('TWO TWO'));
		const bundle = await bundleOf('bad.zip', tampered, entries);
		const target = await testDb();
		await seedLabour(target, { realmId: (await seedRealm(target)).id, title: 'keep me' });
		const before = await rowCounts(target);
		const targetStorage = driverAt('target');

		const error = await importBundle(target, bundle, { ...LIMITS, storage: targetStorage }).catch(
			(e: unknown) => e
		);

		expect(error).toBeInstanceOf(BundleError);
		expect((error as Error).message).toContain(keyOf(2));
		expect(await rowCounts(target)).toEqual({ ...before, storage_deletions: 1 });
		expect(await read(targetStorage, keyOf(2))).toBeNull();
		expect(await queued(target)).toEqual([keyOf(1)]);
	});

	it('answers a file the driver refuses as a bundle fault, not a server fault', async () => {
		const { db: source, storage } = await sourceWithFiles();
		const bundle = await exportTo(source, 'out.zip', { storage, embedFiles: true });
		const target = await testDb();

		await expect(
			importBundle(target, bundle, { ...LIMITS, storage: driverAt('tiny', 2) })
		).rejects.toThrow(BundleError);
	});

	it('answers 503 and writes nothing when file storage is unavailable', async () => {
		const { db: source, storage } = await sourceWithFiles();
		const bundle = await exportTo(source, 'out.zip', { storage, embedFiles: true });
		const target = await testDb();
		await seedRealm(target);
		const before = await rowCounts(target);

		const error = await importBundle(target, bundle, { ...LIMITS, storage: null }).catch(
			(e: unknown) => e
		);

		expect(error).toBeInstanceOf(StorageError);
		expect((error as StorageError).status).toBe(503);
		expect(await rowCounts(target)).toEqual(before);
	});

	it('refuses an entry outside files/ or with a name that is no storage key, before any write', async () => {
		const { db: source, storage } = await sourceWithFiles();
		const entries = await embeddedEntries(source, storage);
		const targetStorage = driverAt('target');
		const target = await testDb();

		for (const name of ['notes.txt', 'files/not-a-key']) {
			const bundle = await bundleOf('odd.zip', new Map([...entries, [name, Buffer.from('x')]]));
			await expect(
				importBundle(target, bundle, { ...LIMITS, storage: targetStorage })
			).rejects.toThrow(BundleError);
			expect(await read(targetStorage, keyOf(1))).toBeNull();
		}
	});

	it('stores a file no row names and enqueues it for deletion', async () => {
		const { db: source, storage } = await sourceWithFiles();
		const entries = await embeddedEntries(source, storage);
		entries.set(`files/${keyOf(9)}`, Buffer.from('stray'));
		const target = await testDb();
		const targetStorage = driverAt('target');

		await importBundle(target, await bundleOf('stray.zip', entries), {
			...LIMITS,
			storage: targetStorage
		});

		expect(await read(targetStorage, keyOf(9))).toEqual(Buffer.from('stray'));
		expect(await queued(target)).toEqual([keyOf(9)]);
	});
});

describe('storage_deletions after an import', () => {
	it('takes a carried key out of the outbox before its first put, and keeps it out', async () => {
		const { db: source, storage } = await sourceWithFiles();
		const bundle = await exportTo(source, 'out.zip', { storage, embedFiles: true });
		const target = await testDb();
		await target.insert(storageDeletions).values({ key: keyOf(1) });
		const real = driverAt('target');
		const seen: string[][] = [];
		const spy: StorageDriver = Object.create(real, {
			put: {
				value: async (...args: Parameters<StorageDriver['put']>) => {
					seen.push(await queued(target));
					return real.put(...args);
				}
			}
		});

		await importBundle(target, bundle, { ...LIMITS, storage: spy });

		expect(seen[0]).toEqual([]);
		expect(await queued(target)).toEqual([]);
		expect(await read(real, keyOf(1))).toEqual(ONE);
	});

	it('holds the old outbox and the replaced keys, and never a key a new row names', async () => {
		const source = await testDb();
		await withAttachments(source);
		await source.insert(storageDeletions).values([{ key: keyOf(1) }, { key: keyOf(8) }]);
		const bundle = await exportTo(source, 'out.zip', {});
		const target = await testDb();
		const actor = await seedActor(target);
		const labour = await seedLabour(target, {
			realmId: (await seedRealm(target)).id,
			title: 'old'
		});
		await target.insert(attachments).values({
			kind: 'file',
			status: 'confirmed',
			createdById: actor.id,
			labourId: labour.id,
			storageKey: keyOf(5),
			filename: 'old.txt',
			mime: 'text/plain',
			size: 1
		});
		await target.insert(storageDeletions).values({ key: keyOf(6), attempts: 3, lastError: 'boom' });

		await importBundle(target, bundle, LIMITS);

		expect(await queued(target)).toEqual([keyOf(5), keyOf(6), keyOf(8)].sort());
		const kept = (await target.select().from(storageDeletions)).find((row) => row.key === keyOf(6));
		expect(kept).toMatchObject({ attempts: 3, lastError: 'boom' });
	});
});
