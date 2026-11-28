import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { handleLocalStorage } from './endpoint.ts';
import { StorageError, type StorageDriver } from './driver.ts';
import { newKey } from './keys.ts';
import { createLocalDriver } from './local.ts';
import { resetStorage, startStorage } from './registry.ts';

const NOW = Date.UTC(2026, 0, 1);
const ORIGIN = 'http://sagas.test';
const MAX = 1000;

let dir: string;
let driver: StorageDriver;
let now: number;
let key: string;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), 'sagas-storage-'));
	now = NOW;
	driver = createLocalDriver({ dir, secret: Buffer.alloc(32, 7), maxBytes: MAX, now: () => now });
	key = newKey('att/', NOW, () => 0.5);
	await startStorage(driver, { retryMs: 60_000, setInterval: () => ({}) });
});

afterEach(() => {
	resetStorage();
	rmSync(dir, { recursive: true, force: true });
});

const call = (method: string, url: string, body?: Uint8Array) => {
	const parsed = new URL(url, ORIGIN);
	const request = new Request(parsed, { method, body: body as BodyInit | undefined });
	return handleLocalStorage(request, key, { now: () => now });
};

const leftovers = () => readdirSync(join(dir, '.tmp'));

describe('local storage endpoint', () => {
	it('stores the bytes at the signed size and streams them back with the signed headers', async () => {
		const bytes = new TextEncoder().encode('hello');
		const up = driver.presignUpload(key, { size: bytes.length, contentType: 'text/plain' });
		expect((await call('PUT', up.url, bytes)).status).toBe(204);
		expect(await driver.stat(key)).toEqual({ size: 5 });

		const down = driver.presignDownload(key, {
			filename: 'résumé (1).txt',
			contentType: 'text/plain'
		});
		const res = await call('GET', down.url);
		expect(res.status).toBe(200);
		expect(await res.text()).toBe('hello');
		expect(res.headers.get('content-type')).toBe('text/plain');
		expect(res.headers.get('x-content-type-options')).toBe('nosniff');
		expect(res.headers.get('content-disposition')).toBe(
			`attachment; filename="r_sum_ (1).txt"; filename*=UTF-8''r%C3%A9sum%C3%A9%20%281%29.txt`
		);
	});

	it('keeps the file under <dir>/<first two ULID chars>/', async () => {
		const bytes = new Uint8Array(3);
		await call('PUT', driver.presignUpload(key, { size: 3, contentType: 'x/y' }).url, bytes);
		expect(existsSync(join(dir, key.slice(-26, -24), encodeURIComponent(key)))).toBe(true);
	});

	it('refuses an expired URL and a changed size without writing', async () => {
		const up = driver.presignUpload(key, { size: 3, contentType: 'x/y' });
		const tampered = up.url.replace('size=3', 'size=2');
		expect((await call('PUT', tampered, new Uint8Array(2))).status).toBe(403);
		now += 16 * 60_000;
		expect((await call('PUT', up.url, new Uint8Array(3))).status).toBe(403);
		expect(await driver.stat(key)).toBeNull();
	});

	it('answers 400 for a wrong length, 422 for a wrong hash, and leaves nothing behind', async () => {
		const bytes = new TextEncoder().encode('abc');
		const short = driver.presignUpload(key, { size: 5, contentType: 'x/y' });
		expect((await call('PUT', short.url, bytes)).status).toBe(400);
		const sha256 = createHash('sha256').update('other').digest('hex');
		const wrong = driver.presignUpload(key, { size: 3, contentType: 'x/y', sha256 });
		expect((await call('PUT', wrong.url, bytes)).status).toBe(422);
		expect(await driver.stat(key)).toBeNull();
		expect(leftovers()).toEqual([]);
	});

	it('answers 413 for a body that streams past the cap without a content-length', async () => {
		const small = createLocalDriver({ dir, secret: Buffer.alloc(32), maxBytes: 4, now: () => now });
		await expect(
			small.put(key, Readable.from([Buffer.alloc(10)]), { size: 3 })
		).rejects.toMatchObject({ status: 413 });
		expect(leftovers()).toEqual([]);
	});

	it('removes the temp file when the client aborts mid-body', async () => {
		const body = new PassThrough();
		const pending = driver.put(key, body, { size: 10 });
		body.write(Buffer.alloc(4));
		await new Promise((r) => setTimeout(r, 20));
		expect(leftovers().length).toBe(1);
		body.destroy(new Error('aborted'));
		await expect(pending).rejects.toThrow();
		expect(leftovers()).toEqual([]);
		expect(await driver.stat(key)).toBeNull();
	});

	it('never touches the filesystem for a key outside the format', async () => {
		const bad = '../../etc/passwd';
		expect(() => driver.presignDownload(bad, { filename: 'a', contentType: 'x/y' })).toThrow(
			StorageError
		);
		expect(await driver.get(bad)).toBeNull();
		await expect(driver.put(bad, Readable.from([]), { size: 0 })).rejects.toMatchObject({
			status: 400
		});
		expect(readdirSync(dir)).toEqual(['.tmp']);
	});
});
