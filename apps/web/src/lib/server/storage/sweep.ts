import { asc, eq, gt, lt, sql } from 'drizzle-orm';
import type { Handle } from '../db/client.ts';
import { attachments, storageDeletions } from '../db/schema.ts';
import { StorageError, type StorageDriver } from './driver.ts';

export type StorageSource = () => { driver: StorageDriver | null; available: boolean };

export async function sweepStorage(
	db: Handle,
	driver: StorageDriver,
	now: Date,
	opts: { batchSize?: number } = {}
): Promise<{ expired: number; deleted: number; failed: number }> {
	const batchSize = opts.batchSize ?? 100;
	const expiredRows = await db
		.delete(attachments)
		.where(lt(attachments.expiresAt, now))
		.returning({ id: attachments.id });

	let deleted = 0;
	let failed = 0;
	let after: string | null = null;
	for (;;) {
		const batch: { key: string }[] = await db
			.select({ key: storageDeletions.key })
			.from(storageDeletions)
			.where(after === null ? undefined : gt(storageDeletions.key, after))
			.orderBy(asc(storageDeletions.key))
			.limit(batchSize);
		if (batch.length === 0) break;
		for (const { key } of batch) {
			const outcome = await db.transaction(async (tx) => {
				const locked = await tx
					.select({ key: storageDeletions.key })
					.from(storageDeletions)
					.where(eq(storageDeletions.key, key))
					.for('update', { skipLocked: true });
				if (locked.length === 0) return 'skipped';
				try {
					await driver.delete(key);
				} catch (error) {
					if (!(error instanceof StorageError && error.status === 404)) {
						await tx
							.update(storageDeletions)
							.set({
								attempts: sql`${storageDeletions.attempts} + 1`,
								lastError: error instanceof Error ? error.message : String(error)
							})
							.where(eq(storageDeletions.key, key));
						return 'failed';
					}
				}
				await tx.delete(storageDeletions).where(eq(storageDeletions.key, key));
				return 'deleted';
			});
			if (outcome === 'deleted') deleted++;
			else if (outcome === 'failed') failed++;
		}
		after = batch[batch.length - 1].key;
		if (batch.length < batchSize) break;
	}
	return { expired: expiredRows.length, deleted, failed };
}

export function scheduleStorageSweep(
	db: Handle,
	storage: StorageSource,
	opts: { everyMs?: number; now?: () => number } = {}
): () => Promise<void> {
	const everyMs = opts.everyMs ?? 10 * 60_000;
	const now = opts.now ?? Date.now;
	let running: Promise<void> | null = null;
	const timer = setInterval(() => {
		if (running) return;
		const { driver, available } = storage();
		if (!available || !driver) return;
		running = sweepStorage(db, driver, new Date(now()))
			.then(() => undefined)
			.catch((error: unknown) => {
				console.error('sagas storage sweep failed', error);
			})
			.finally(() => {
				running = null;
			});
	}, everyMs);
	timer.unref();
	return async () => {
		clearInterval(timer);
		await running;
	};
}
