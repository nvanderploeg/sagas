import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
	StorageError,
	type DownloadIntent,
	type ObjectStat,
	type StorageDriver,
	type UploadIntent
} from './driver.ts';
import { parseKey } from './keys.ts';
import { signUrl, verifyUrl } from './signing.ts';

const MINUTE_MS = 60_000;
const SHA256 = /^[0-9a-f]{64}$/;
const TMP = '.tmp';

export function createLocalDriver(o: {
	dir: string;
	secret: Buffer;
	maxBytes: number;
	now: () => number;
}): StorageDriver {
	const capabilities = {
		enforcesSize: true,
		verifiesSha256: true,
		maxExpiryMs: 15 * MINUTE_MS,
		needsCors: false,
		proxied: true
	};
	let counter = 0;

	function pathOf(key: string): string | null {
		const parsed = parseKey(key);
		if (!parsed) return null;
		return join(o.dir, parsed.ulid.slice(0, 2), encodeURIComponent(key));
	}

	function requirePath(key: string): string {
		const path = pathOf(key);
		if (!path) throw new StorageError(400, 'Bad storage key');
		return path;
	}

	function expiry(requested: number | undefined, fallback: number): number {
		return o.now() + Math.min(requested ?? fallback, capabilities.maxExpiryMs);
	}

	function presignUpload(
		key: string,
		p: { size: number; contentType: string; sha256?: string; expiresInMs?: number }
	): UploadIntent {
		requirePath(key);
		if (!Number.isInteger(p.size) || p.size < 0) throw new StorageError(400, 'Bad size');
		if (p.sha256 !== undefined && !SHA256.test(p.sha256)) {
			throw new StorageError(400, 'sha256 must be 64 lowercase hex characters');
		}
		if (p.size > o.maxBytes) throw new StorageError(413, 'File is over the size limit');
		const expiresAt = expiry(p.expiresInMs, 15 * MINUTE_MS);
		const params: Record<string, string> = { size: String(p.size) };
		if (p.sha256 !== undefined) params.sha256 = p.sha256;
		return {
			method: 'PUT',
			url: signUrl(o.secret, { method: 'PUT', key, expiresAt, params }),
			headers: { 'content-type': p.contentType, 'content-length': String(p.size) },
			expiresAt: new Date(expiresAt)
		};
	}

	function presignDownload(
		key: string,
		p: { filename: string; contentType: string; expiresInMs?: number }
	): DownloadIntent {
		requirePath(key);
		const expiresAt = expiry(p.expiresInMs, 5 * MINUTE_MS);
		return {
			method: 'GET',
			url: signUrl(o.secret, {
				method: 'GET',
				key,
				expiresAt,
				params: { filename: p.filename, type: p.contentType }
			}),
			expiresAt: new Date(expiresAt)
		};
	}

	async function statPath(path: string): Promise<ObjectStat | null> {
		try {
			const info = await stat(path);
			return info.isFile() ? { size: info.size } : null;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
			throw error;
		}
	}

	async function put(
		key: string,
		body: Readable,
		p: { size: number; sha256?: string }
	): Promise<void> {
		const path = requirePath(key);
		if (p.size > o.maxBytes) throw new StorageError(413, 'File is over the size limit');
		await mkdir(join(o.dir, TMP), { recursive: true });
		await mkdir(join(path, '..'), { recursive: true });
		const temp = join(o.dir, TMP, `${encodeURIComponent(key)}.${process.pid}.${counter++}`);
		const hash = createHash('sha256');
		let count = 0;
		const tap = new Transform({
			transform(chunk: Buffer, _encoding, done) {
				count += chunk.length;
				if (count > o.maxBytes) return done(new StorageError(413, 'File is over the size limit'));
				if (count > p.size) return done(new StorageError(400, 'Body is longer than the size'));
				hash.update(chunk);
				done(null, chunk);
			}
		});
		try {
			await pipeline(body, tap, createWriteStream(temp, { flags: 'wx' }));
			if (count !== p.size) throw new StorageError(400, 'Body is shorter than the size');
			if (p.sha256 !== undefined && hash.digest('hex') !== p.sha256) {
				throw new StorageError(422, 'sha256 does not match');
			}
			await rename(temp, path);
		} catch (error) {
			await rm(temp, { force: true });
			throw error;
		}
	}

	return {
		name: 'local',
		maxBytes: o.maxBytes,
		capabilities,
		presignUpload,
		presignDownload,
		put,
		async stat(key) {
			const path = pathOf(key);
			return path ? statPath(path) : null;
		},
		async delete(key) {
			const path = pathOf(key);
			if (path) await rm(path, { force: true });
		},
		async get(key) {
			const path = pathOf(key);
			if (!path || (await statPath(path)) === null) return null;
			return createReadStream(path);
		},
		async check() {
			await mkdir(join(o.dir, TMP), { recursive: true });
			const probe = join(o.dir, TMP, `check.${process.pid}.${counter++}`);
			try {
				await writeFile(probe, 'ok');
				if ((await statPath(probe))?.size !== 2) throw new Error('storage probe did not read back');
			} finally {
				await rm(probe, { force: true });
			}
		},
		verify(method, key, search, now) {
			return verifyUrl(o.secret, method, key, search, now);
		}
	};
}
