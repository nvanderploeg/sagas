import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { ulid } from './keys.ts';
import { createLocalDriver } from './local.ts';

let dir: string;
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('local driver on-disk names', () => {
	it('keeps att/<ULID> and att_<ULID> as two objects', async () => {
		dir = mkdtempSync(join(tmpdir(), 'sagas-local-'));
		const driver = createLocalDriver({
			dir,
			secret: Buffer.alloc(32),
			maxBytes: 100,
			now: Date.now
		});
		const id = ulid(Date.UTC(2026, 0, 1), () => 0.5);
		await driver.put(`att/${id}`, Readable.from([Buffer.from('one')]), { size: 3 });
		await driver.put(`att_${id}`, Readable.from([Buffer.from('seven')]), { size: 5 });
		expect(await driver.stat(`att/${id}`)).toEqual({ size: 3 });
		expect(await driver.stat(`att_${id}`)).toEqual({ size: 5 });
	});
});
