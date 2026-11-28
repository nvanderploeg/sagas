import { afterEach, describe, expect, it } from 'vitest';
import { handleLocalStorage } from './endpoint.ts';
import type { StorageDriver } from './driver.ts';
import { resetStorage, startStorage, storageState } from './registry.ts';

afterEach(resetStorage);

function driverWith(check: () => Promise<void>): StorageDriver {
	return { name: 'local', check } as unknown as StorageDriver;
}

describe('storage registry', () => {
	it('stays up on a failing check, answers 503 with the error, and recovers on retry', async () => {
		let failing = true;
		const driver = driverWith(async () => {
			if (failing) throw new Error('EACCES: /data/files');
		});
		let tick: () => void = () => {};
		let unrefd = false;
		let cleared = false;
		await startStorage(driver, {
			retryMs: 1000,
			setInterval: (fn) => {
				tick = fn;
				return {
					unref: () => {
						unrefd = true;
					}
				};
			},
			clearInterval: () => {
				cleared = true;
			}
		});
		expect(storageState()).toMatchObject({ available: false, error: 'EACCES: /data/files' });
		expect(unrefd).toBe(true);
		const res = await handleLocalStorage(new Request('http://x/api/storage/local/k'), 'k', {
			now: Date.now
		});
		expect([res.status, await res.text()]).toEqual([503, 'EACCES: /data/files']);

		failing = false;
		await (tick as () => Promise<void>)();
		expect(storageState()).toMatchObject({ available: true, error: null });
		expect(cleared).toBe(true);
	});

	it('reports not started before startStorage', () => {
		expect(storageState()).toEqual({
			driver: null,
			available: false,
			error: 'storage is not started'
		});
	});
});
