import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { StorageError, type StorageDriver } from './driver.ts';
import { newKey } from './keys.ts';
import { createLocalDriver } from './local.ts';

const NOW = Date.UTC(2026, 0, 1);
const secret = Buffer.from('s'.repeat(32));
let root: string;
let dir: string;
let driver: StorageDriver;
let n = 0;
const random = () => (n++ * 0.137) % 1;
const freshKey = () => newKey('att/', NOW, random);
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

function files(d: string): string[] {
	return readdirSync(d, { recursive: true, withFileTypes: true })
		.filter((e) => e.isFile())
		.map((e) => join(e.parentPath, e.name));
}
async function code(p: Promise<unknown>): Promise<number | undefined> {
	try {
		await p;
	} catch (e) {
		expect(e).toBeInstanceOf(StorageError);
		return (e as StorageError).status;
	}
}
function presignCode(fn: () => unknown): number | undefined {
	try {
		fn();
	} catch (e) {
		expect(e).toBeInstanceOf(StorageError);
		return (e as StorageError).status;
	}
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), 'sagas-storage-'));
	dir = join(root, 'files');
	driver = createLocalDriver({ dir, secret, maxBytes: 10, now: () => NOW });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('local driver', () => {
	it('stores sharded on the first two ULID chars with the key URI-encoded, and reads back', async () => {
		const key = freshKey();
		const ulid = key.slice('att/'.length);
		await driver.put(key, Readable.from([Buffer.from('hel'), Buffer.from('lo')]), { size: 5 });
		const path = join(dir, ulid.slice(0, 2), encodeURIComponent(key));
		expect(readFileSync(path, 'utf8')).toBe('hello');
		expect(await driver.stat(key)).toEqual({ size: 5 });
		const chunks: Buffer[] = [];
		for await (const c of (await driver.get(key))!) chunks.push(Buffer.from(c));
		expect(Buffer.concat(chunks).toString()).toBe('hello');
		await driver.delete(key);
		expect(await driver.stat(key)).toBeNull();
		expect(await driver.get(key)).toBeNull();
		await driver.delete(key);
	});

	it('accepts a correct sha256', async () => {
		const key = freshKey();
		await driver.put(key, Readable.from([Buffer.from('hello')]), {
			size: 5,
			sha256: sha(Buffer.from('hello'))
		});
		expect(await driver.stat(key)).toEqual({ size: 5 });
	});

	it('failed puts map to 413 / 400 / 400 / 422 and leave neither object nor temp file', async () => {
		const good = sha(Buffer.from('hello'));
		const cases: Array<[string, number, string, { size: number; sha256?: string }]> = [
			['streamed over the cap', 413, 'x'.repeat(20), { size: 5 }],
			['more than size', 400, 'hello!', { size: 5 }],
			['less than size', 400, 'hell', { size: 5 }],
			['sha mismatch', 422, 'hellp', { size: 5, sha256: good }]
		];
		for (const [name, status, body, o] of cases) {
			const key = freshKey();
			expect(await code(driver.put(key, Readable.from([Buffer.from(body)]), o)), name).toBe(status);
			expect(await driver.stat(key), name).toBeNull();
			expect(await driver.get(key), name).toBeNull();
			expect(existsSync(dir) ? files(dir) : [], name).toEqual([]);
		}
	});

	it('a client abort mid-stream leaves nothing visible or on disk', async () => {
		const key = freshKey();
		const body = new Readable({ read() {} });
		body.push(Buffer.from('he'));
		const p = driver.put(key, body, { size: 5 }).catch((e) => e);
		setTimeout(() => body.destroy(new Error('aborted')), 20);
		expect(await p).toBeInstanceOf(Error);
		expect(await driver.stat(key)).toBeNull();
		expect(existsSync(dir) ? files(dir) : []).toEqual([]);
	});

	it('a key outside the format throws 400 on presign/put, reads as absent, and never touches the filesystem', async () => {
		const bad = '../../escape' + freshKey();
		const o = { size: 1, contentType: 'text/plain' };
		expect(presignCode(() => driver.presignUpload(bad, o))).toBe(400);
		expect(
			presignCode(() => driver.presignDownload(bad, { filename: 'a', contentType: 'text/plain' }))
		).toBe(400);
		expect(await code(driver.put(bad, Readable.from([Buffer.from('x')]), { size: 1 }))).toBe(400);
		expect(await driver.stat(bad)).toBeNull();
		expect(await driver.get(bad)).toBeNull();
		await expect(driver.delete(bad)).resolves.toBeUndefined();
		expect(files(root)).toEqual([]);
	});

	it('presignUpload: 413 over cap, 400 for bad size or sha256; headers exact', () => {
		const key = freshKey();
		const base = { size: 1, contentType: 'text/plain' };
		expect(presignCode(() => driver.presignUpload(key, { ...base, size: 11 }))).toBe(413);
		for (const size of [-1, 1.5, Number.NaN]) {
			expect(
				presignCode(() => driver.presignUpload(key, { ...base, size })),
				String(size)
			).toBe(400);
		}
		for (const sha256 of ['A'.repeat(64), 'a'.repeat(63)]) {
			expect(
				presignCode(() => driver.presignUpload(key, { ...base, sha256 })),
				sha256
			).toBe(400);
		}
		const intent = driver.presignUpload(key, { size: 10, contentType: 'text/plain' });
		expect(intent.method).toBe('PUT');
		expect(intent.headers).toEqual({ 'content-type': 'text/plain', 'content-length': '10' });
		expect(intent.url.startsWith(`/api/storage/local/${key}?`)).toBe(true);
	});

	it('expiry defaults to 15 min up / 5 min down and is clamped to the 15 min maximum', () => {
		const key = freshKey();
		const up = { size: 1, contentType: 'text/plain' };
		const down = { filename: 'a.txt', contentType: 'text/plain' };
		expect(driver.capabilities.maxExpiryMs).toBe(15 * 60_000);
		expect(driver.presignUpload(key, up).expiresAt.getTime()).toBe(NOW + 15 * 60_000);
		expect(driver.presignDownload(key, down).expiresAt.getTime()).toBe(NOW + 5 * 60_000);
		expect(driver.presignDownload(key, { ...down, expiresInMs: 60_000 }).expiresAt.getTime()).toBe(
			NOW + 60_000
		);
		expect(
			driver.presignUpload(key, { ...up, expiresInMs: 24 * 3600_000 }).expiresAt.getTime()
		).toBe(NOW + 15 * 60_000);
	});

	it('check() resolves on a writable dir, leaves nothing behind, and rejects when the dir is unwritable', async () => {
		await expect(driver.check()).resolves.toBeUndefined();
		expect(files(dir)).toEqual([]);
		const blocker = join(root, 'blocker');
		writeFileSync(blocker, 'x');
		const broken = createLocalDriver({
			dir: join(blocker, 'sub'),
			secret,
			maxBytes: 10,
			now: () => NOW
		});
		await expect(broken.check()).rejects.toThrow();
	});
});
