import { createHash } from 'node:crypto';
import { createWriteStream, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '#lib/server/db/client.ts';
import { attachments } from '#lib/server/db/schema.ts';
import { StorageError, type StorageDriver } from '#lib/server/storage/driver.ts';
import { newKey } from '#lib/server/storage/keys.ts';
import { createLocalDriver } from '#lib/server/storage/local.ts';
import { testDb } from '#lib/server/test/db.ts';
import { seedActor, seedLabour, seedRealm } from '#lib/server/test/fixtures.ts';
import { exportBundle, exportEstimate } from './export.ts';
import { importBundle } from './import.ts';
import {
	BundleError,
	FILES_DIR,
	FILES_FORMAT,
	FORMAT,
	MAX_MANIFEST_BYTES,
	buildSchema,
	parseManifest,
	type Manifest
} from './manifest.ts';
import { BUNDLE_TABLES, tableSql } from './tables.ts';
import { pipeEntry, readDirectory, zipChunks, type ZipEntry } from './zip.ts';

const LIMITS = { maxExpandedBytes: 1024 * 1024 * 1024 };
const BIG = 1024 * 1024;
const T = Date.UTC(2026, 0, 1);

const keyOf = (prefix: string, n: number) => newKey(prefix, T, () => (n % 32) / 32);

const BYTES_A = Buffer.from('alpha file bytes, first attachment');
const BYTES_B = Buffer.from('bravo file bytes');
const BYTES_PENDING = Buffer.from('pending upload bytes that must not travel');
const KEY_A = keyOf('att/', 1);
const KEY_B = keyOf('', 2);
const KEY_PENDING = keyOf('att/', 3);
const KEY_GONE = keyOf('att/', 4);

const sha = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

let root: string;
let dirs: string[];

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), 'sagas-files-'));
	dirs = [];
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function localDriver(maxBytes = BIG): StorageDriver {
	const dir = mkdtempSync(join(tmpdir(), 'sagas-files-storage-'));
	dirs.push(dir);
	return createLocalDriver({ dir, secret: Buffer.alloc(32, 7), maxBytes, now: () => T });
}

type Spy = { driver: StorageDriver; gets: string[]; puts: string[]; putCalls: string[] };

function spyOn(inner: StorageDriver, failPut?: (key: string) => Error | null): Spy {
	const spy: Spy = { gets: [], puts: [], putCalls: [], driver: inner };
	spy.driver = {
		...inner,
		get: (key) => {
			spy.gets.push(key);
			return inner.get(key);
		},
		put: async (key, body, options) => {
			spy.putCalls.push(key);
			const failure = failPut?.(key);
			if (failure) {
				body.destroy();
				throw failure;
			}
			await inner.put(key, body, options);
			spy.puts.push(key);
		}
	};
	return spy;
}

async function collect(stream: Readable): Promise<Buffer> {
	const chunks: Buffer[] = [];
	for await (const chunk of stream) chunks.push(Buffer.from(chunk));
	return Buffer.concat(chunks);
}

async function stored(driver: StorageDriver, key: string): Promise<Buffer | null> {
	const stream = await driver.get(key);
	return stream ? collect(stream) : null;
}

async function putBytes(driver: StorageDriver, key: string, data: Buffer) {
	await driver.put(key, Readable.from([data]), { size: data.length });
}

async function exportTo(db: Db, file: string, options: Parameters<typeof exportBundle>[1]) {
	const { stream } = await exportBundle(db, options);
	await pipeline(stream, createWriteStream(file));
}

async function readZip(file: string): Promise<Map<string, Buffer>> {
	const found = new Map<string, Buffer>();
	for (const entry of await readDirectory(file)) {
		if (entry.name.endsWith('/') && entry.size === 0) continue;
		const chunks: Buffer[] = [];
		await pipeEntry(
			file,
			entry,
			new Writable({
				write(chunk, _encoding, callback) {
					chunks.push(Buffer.from(chunk));
					callback();
				}
			})
		);
		found.set(entry.name, Buffer.concat(chunks));
	}
	return found;
}

const manifestOf = (entries: Map<string, Buffer>): Manifest =>
	JSON.parse(entries.get('manifest.json')!.toString());

// Rewrites an exported bundle: the edit sees every entry but the manifest, and the manifest last.
async function rewrite(
	source: string,
	name: string,
	edit: (manifest: Manifest, entries: Map<string, Buffer>) => void
): Promise<string> {
	const entries = await readZip(source);
	const manifest = manifestOf(entries);
	entries.delete('manifest.json');
	edit(manifest, entries);
	const out: ZipEntry[] = [...entries].map(([entryName, data]) => ({ name: entryName, data }));
	out.push({ name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest)) });
	const file = join(root, name);
	await pipeline(Readable.from(zipChunks(out)), createWriteStream(file));
	return file;
}

const addListed = (
	manifest: Manifest,
	entries: Map<string, Buffer>,
	name: string,
	data: Buffer
) => {
	entries.set(name, data);
	manifest.files.push({ path: name, size: data.length, sha256: sha(data) });
};

async function counts(db: Db): Promise<Record<string, number>> {
	const found: Record<string, number> = {};
	for (const { name } of BUNDLE_TABLES) {
		found[name] = (
			await db.$client.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${tableSql(name)}`)
		).rows[0].n;
	}
	return found;
}

const outbox = async (db: Db) =>
	(
		await db.$client.query<{ key: string; attempts: number; last_error: string | null }>(
			'SELECT key, attempts, last_error FROM sagas_storage_deletions ORDER BY key'
		)
	).rows;

const outboxKeys = async (db: Db) => (await outbox(db)).map((row) => row.key).sort();

const attachmentKeys = async (db: Db) =>
	(
		await db.$client.query<{ storage_key: string }>(
			'SELECT storage_key FROM sagas_attachments WHERE storage_key IS NOT NULL ORDER BY storage_key'
		)
	).rows.map((row) => row.storage_key);

async function ownerOf(db: Db) {
	const actor = await seedActor(db);
	const realm = await seedRealm(db, 'AM');
	const labour = await seedLabour(db, { realmId: realm.id, title: 'Holder' });
	return { actorId: actor.id, labourId: labour.id };
}

type Owner = Awaited<ReturnType<typeof ownerOf>>;

const fileRow = (
	owner: Owner,
	key: string,
	size: number,
	status: 'confirmed' | 'pending' = 'confirmed'
) => ({
	kind: 'file' as const,
	createdById: owner.actorId,
	labourId: owner.labourId,
	status,
	storageKey: key,
	filename: 'f.bin',
	mime: 'application/octet-stream',
	size,
	...(status === 'pending' ? { expiresAt: new Date(T + 3_600_000) } : {})
});

const enqueue = (db: Db, key: string) =>
	db.$client.query(
		`INSERT INTO sagas_storage_deletions (key, enqueued_at, attempts, last_error)
		 VALUES ($1, 5, 3, 'boom')`,
		[key]
	);

// Two confirmed files (one object missing in storage for KEY_GONE), a pending file with bytes, a url.
async function seedSource(db: Db, driver: StorageDriver) {
	const owner = await ownerOf(db);
	await db.insert(attachments).values([
		fileRow(owner, KEY_A, BYTES_A.length),
		fileRow(owner, KEY_B, BYTES_B.length),
		fileRow(owner, KEY_PENDING, BYTES_PENDING.length, 'pending'),
		{
			kind: 'url' as const,
			createdById: owner.actorId,
			labourId: owner.labourId,
			url: 'https://example.com/x'
		}
	]);
	await putBytes(driver, KEY_A, BYTES_A);
	await putBytes(driver, KEY_B, BYTES_B);
	await putBytes(driver, KEY_PENDING, BYTES_PENDING);
	return owner;
}

async function embeddedBundle(name = 'embed.zip') {
	const db = await testDb();
	const driver = localDriver();
	await seedSource(db, driver);
	const file = join(root, name);
	await exportTo(db, file, { storage: driver, embedFiles: true });
	return { db, driver, file };
}

// A target holding unrelated data, so a replacement is visible and an abort is detectable.
async function populatedTarget() {
	const db = await testDb();
	const owner = await ownerOf(db);
	const oldKey = keyOf('att/', 50);
	await db.insert(attachments).values(fileRow(owner, oldKey, 3));
	return { db, oldKey };
}

describe('export', () => {
	it('without embedding writes the format 2 bundle and never touches storage', async () => {
		// Catches an export that embeds regardless of the flag, or reads storage anyway.
		const db = await testDb();
		const spy = spyOn(localDriver());
		await seedSource(db, spy.driver);
		const file = join(root, 'plain.zip');

		await exportTo(db, file, { storage: spy.driver });

		const entries = await readZip(file);
		expect([...entries.keys()]).toEqual(['db.ndjson', 'manifest.json']);
		const manifest = manifestOf(entries);
		expect(manifest.format).toBe(FORMAT);
		expect(manifest.files.map((f) => f.path)).toEqual(['db.ndjson']);
		expect(spy.gets).toEqual([]);
	});

	it('with embedding writes every confirmed file under files/<key>, sized and hashed from the bytes', async () => {
		// Catches wrong entry names, manifest size/sha taken from rows, pending bytes shipped,
		// the manifest not last, and a missing object breaking or polluting the bundle.
		const db = await testDb();
		const driver = localDriver();
		const owner = await seedSource(db, driver);
		await db.insert(attachments).values(fileRow(owner, KEY_GONE, 9));
		const file = join(root, 'embed.zip');

		await exportTo(db, file, { storage: driver, embedFiles: true });

		const entries = await readZip(file);
		const names = [...entries.keys()];
		expect(names[names.length - 1]).toBe('manifest.json');
		expect(names.filter((n) => n !== 'manifest.json').sort()).toEqual(
			['db.ndjson', `${FILES_DIR}${KEY_A}`, `${FILES_DIR}${KEY_B}`].sort()
		);
		expect(entries.get(`files/${KEY_A}`)).toEqual(BYTES_A);
		expect(entries.get(`files/${KEY_B}`)).toEqual(BYTES_B);
		const manifest = manifestOf(entries);
		expect(manifest.format).toBe(FILES_FORMAT);
		const listed = Object.fromEntries(manifest.files.map((f) => [f.path, f]));
		expect(Object.keys(listed).sort()).toEqual(names.filter((n) => n !== 'manifest.json').sort());
		expect(listed[`files/${KEY_A}`]).toMatchObject({
			size: BYTES_A.length,
			sha256: sha(BYTES_A)
		});
		expect(listed[`files/${KEY_B}`]).toMatchObject({
			size: BYTES_B.length,
			sha256: sha(BYTES_B)
		});
	});

	it('refuses to embed without a storage driver, before streaming anything', async () => {
		// Catches an export that silently drops the files when storage is down.
		const db = await testDb();
		await seedSource(db, localDriver());

		const failed = await (async () => {
			const out = await exportBundle(db, { storage: null, embedFiles: true });
			await collect(out.stream);
		})().catch((error: unknown) => error);

		expect(failed).toBeInstanceOf(StorageError);
		expect((failed as StorageError).status).toBe(503);
	});

	it('estimates only confirmed file Attachments', async () => {
		// Catches an estimate that counts pending uploads or url Attachments.
		const db = await testDb();
		await seedSource(db, localDriver());

		const estimate = await exportEstimate(db);

		expect(estimate.files).toBe(2);
		expect(estimate.fileBytes).toBe(BYTES_A.length + BYTES_B.length);
		expect(estimate.rowsBytes).toBeGreaterThan(0);
	});
});

describe('manifest', () => {
	it('accepts a format 3 manifest of 100 000 files within MAX_MANIFEST_BYTES', () => {
		// Catches the old 1000-entry cap and a byte cap too small for a large bundle.
		const files = Array.from({ length: 100_000 }, (_, i) => ({
			path: `files/att/${String(i).padStart(26, '0')}`,
			size: 1,
			sha256: sha(String(i))
		}));
		const text = JSON.stringify({
			format: FILES_FORMAT,
			service: 'sagas',
			appVersion: 'test',
			createdAt: new Date().toISOString(),
			schema: buildSchema(),
			files
		});

		expect(text.length).toBeLessThanOrEqual(MAX_MANIFEST_BYTES);
		expect(parseManifest(text).files).toHaveLength(100_000);
	});
});

describe('import of format 3', () => {
	it('round-trips: every file lands under its own key with identical bytes, rows as in format 2', async () => {
		// Catches wrong target keys, bytes altered in transit, lost rows, and a wrong summary.
		const { db: source, file } = await embeddedBundle();
		const target = await testDb();
		const driver = localDriver();

		const result = await importBundle(target, file, { ...LIMITS, storage: driver });

		expect(result.format).toBe(FILES_FORMAT);
		expect(result.files).toBe(2);
		expect(result.ignoredFiles).toBe(0);
		expect(await stored(driver, KEY_A)).toEqual(BYTES_A);
		expect(await stored(driver, KEY_B)).toEqual(BYTES_B);
		expect(await stored(driver, KEY_PENDING)).toBeNull();
		expect(await counts(target)).toEqual(await counts(source));
		expect(await attachmentKeys(target)).toEqual([KEY_A, KEY_B, KEY_PENDING].sort());
	});

	it('refuses a file whose sha256 or size disagrees with the manifest, changing no row and enqueueing what it put', async () => {
		// Catches an import that trusts the manifest, commits rows after a failed file, or leaks
		// the files it already stored. The damaged entry is the last file in the zip.
		const { file } = await embeddedBundle();
		for (const damage of ['sha256', 'size'] as const) {
			const bad = await rewrite(file, `bad-${damage}.zip`, (manifest) => {
				const last = manifest.files.filter((f) => f.path.startsWith(FILES_DIR)).at(-1)!;
				if (damage === 'sha256') last.sha256 = sha('something else');
				else last.size += 1;
			});
			const { db, oldKey } = await populatedTarget();
			const before = await counts(db);
			const spy = spyOn(localDriver());

			const error = await importBundle(db, bad, { ...LIMITS, storage: spy.driver }).catch(
				(e: unknown) => e
			);

			expect(error, damage).toBeInstanceOf(BundleError);
			expect((error as Error).message, damage).toMatch(/files\//);
			const { storage_deletions: _queuedBefore, ...rowsBefore } = before;
			const { storage_deletions: _queuedAfter, ...rowsAfter } = await counts(db);
			expect(rowsAfter, damage).toEqual(rowsBefore);
			expect(await attachmentKeys(db), damage).toEqual([oldKey]);
			const queued = await outboxKeys(db);
			for (const key of spy.puts) expect(queued, damage).toContain(key);
			expect(queued, damage).not.toContain(oldKey);
		}
	});

	it('answers a file over the storage limit as a bundle fault naming the entry', async () => {
		// Catches a StorageError 413 from put escaping unmapped, or leaving rows changed.
		const { file } = await embeddedBundle();
		const { db, oldKey } = await populatedTarget();
		const before = await counts(db);

		const error = await importBundle(db, file, {
			...LIMITS,
			storage: localDriver(5)
		}).catch((e: unknown) => e);

		expect(error).toBeInstanceOf(BundleError);
		expect((error as Error).message).toMatch(/files\//);
		expect(await counts(db)).toEqual(before);
		expect(await attachmentKeys(db)).toEqual([oldKey]);
	});

	it('keeps the status of a storage outage and changes no row', async () => {
		// Catches mapping every StorageError to 422, which would blame the bundle for an outage.
		const { file } = await embeddedBundle();
		const { db } = await populatedTarget();
		const before = await counts(db);
		const spy = spyOn(localDriver(), () => new StorageError(503, 'storage is down'));

		const error = await importBundle(db, file, { ...LIMITS, storage: spy.driver }).catch(
			(e: unknown) => e
		);

		expect(error).toBeInstanceOf(StorageError);
		expect((error as StorageError).status).toBe(503);
		expect(await counts(db)).toEqual(before);
	});

	it('answers 503 for files with no storage, and changes no row', async () => {
		// Catches an import that drops the files and commits rows pointing at nothing.
		const { file } = await embeddedBundle();
		const { db } = await populatedTarget();
		const before = await counts(db);

		const error = await importBundle(db, file, { ...LIMITS, storage: null }).catch(
			(e: unknown) => e
		);

		expect(error).toBeInstanceOf(StorageError);
		expect((error as StorageError).status).toBe(503);
		expect(await counts(db)).toEqual(before);
	});

	it.each([
		['an entry outside files/', 'notes.txt'],
		['a name that is not a storage key', `${FILES_DIR}not-a-key`]
	])('refuses %s before any write', async (_label, name) => {
		// Catches an import that stores or ignores stray entries instead of refusing the bundle.
		const { file } = await embeddedBundle();
		const bad = await rewrite(file, 'stray.zip', (manifest, entries) =>
			addListed(manifest, entries, name, Buffer.from('stray'))
		);
		const { db } = await populatedTarget();
		const before = await counts(db);
		const spy = spyOn(localDriver());

		const error = await importBundle(db, bad, { ...LIMITS, storage: spy.driver }).catch(
			(e: unknown) => e
		);

		expect(error).toBeInstanceOf(BundleError);
		expect(spy.putCalls).toEqual([]);
		expect(await counts(db)).toEqual(before);
	});

	it('reports a malformed entry as a bundle fault even when storage is unavailable', async () => {
		// Catches the 503 check running before the structure checks.
		const { file } = await embeddedBundle();
		const bad = await rewrite(file, 'stray.zip', (manifest, entries) =>
			addListed(manifest, entries, 'notes.txt', Buffer.from('stray'))
		);
		const { db } = await populatedTarget();

		const error = await importBundle(db, bad, { ...LIMITS, storage: null }).catch(
			(e: unknown) => e
		);

		expect(error).toBeInstanceOf(BundleError);
	});

	it('counts embedded files against the expanded-size limit', async () => {
		// Catches a limit that sums only db.ndjson.
		const { file } = await embeddedBundle();
		const entries = await readZip(file);
		const manifest = manifestOf(entries);
		const total = manifest.files.reduce((sum, f) => sum + f.size, 0);
		const databaseOnly = entries.get('db.ndjson')!.length;
		const { db } = await populatedTarget();

		const error = await importBundle(db, file, {
			maxExpandedBytes: total - 1,
			storage: localDriver()
		}).catch((e: unknown) => e);

		expect(total).toBeGreaterThan(databaseOnly);
		expect((error as Error).message).toMatch(/import limit/);
	});

	it('accepts a files/ entry no row names and enqueues it, and a row whose file the bundle lacks', async () => {
		// Catches refusing either mismatch, and an orphaned put that nothing will ever sweep.
		const { file } = await embeddedBundle();
		const orphanKey = keyOf('att/', 77);
		const orphan = Buffer.from('orphan bytes');
		const bundle = await rewrite(file, 'orphan.zip', (manifest, entries) => {
			addListed(manifest, entries, `${FILES_DIR}${orphanKey}`, orphan);
			entries.delete(`files/${KEY_B}`);
			manifest.files = manifest.files.filter((f) => f.path !== `files/${KEY_B}`);
		});
		const target = await testDb();
		const driver = localDriver();

		const result = await importBundle(target, bundle, { ...LIMITS, storage: driver });

		expect(result.files).toBe(2);
		expect(await stored(driver, orphanKey)).toEqual(orphan);
		expect(await stored(driver, KEY_B)).toBeNull();
		expect(await attachmentKeys(target)).toContain(KEY_B);
		expect(await outboxKeys(target)).toEqual([orphanKey]);
	});
});

describe('storage_deletions after an import', () => {
	it('holds the prior outbox, the replaced keys and the bundle outbox, minus every key a new row names', async () => {
		// Catches the outbox being truncated, replaced keys leaking, a named key being queued
		// for deletion, and prior retry state (attempts, last_error) being reset.
		const source = await testDb();
		const sourceOwner = await ownerOf(source);
		const kept = keyOf('att/', 10);
		const bundleOnly = keyOf('att/', 11);
		const priorNamedByNew = keyOf('att/', 12);
		await source
			.insert(attachments)
			.values([fileRow(sourceOwner, kept, 4), fileRow(sourceOwner, priorNamedByNew, 4)]);
		await enqueue(source, bundleOnly);
		await enqueue(source, kept);
		const file = join(root, 'format2.zip');
		await exportTo(source, file, {});

		const target = await testDb();
		const owner = await ownerOf(target);
		const replaced = keyOf('att/', 20);
		const priorOutbox = keyOf('att/', 21);
		await target
			.insert(attachments)
			.values([fileRow(owner, replaced, 4), fileRow(owner, priorNamedByNew, 4)]);
		await enqueue(target, priorOutbox);
		await enqueue(target, priorNamedByNew);

		await importBundle(target, file, LIMITS);

		expect(await outboxKeys(target)).toEqual([bundleOnly, priorOutbox, replaced].sort());
		const prior = (await outbox(target)).find((row) => row.key === priorOutbox)!;
		expect(prior).toMatchObject({ attempts: 3, last_error: 'boom' });
	});
});
