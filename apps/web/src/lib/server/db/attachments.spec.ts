import { eq } from 'drizzle-orm';
import { beforeEach, describe, it, expect } from 'vitest';
import type { Db } from './client.ts';
import { attachments, labours, realms, scrolls, storageDeletions } from './schema.ts';
import { createScroll } from '#lib/server/domain/scrolls.ts';
import { expectFailure, testDb } from '#lib/server/test/db.ts';
import { seedActor, seedLabour, seedRealm } from '#lib/server/test/fixtures.ts';

let db: Db;
let actorId: number;

beforeEach(async () => {
	db = await testDb();
	actorId = (await seedActor(db)).id;
});

type Owner = { labourId: number; scrollId?: never } | { scrollId: number; labourId?: never };

const file = (key: string, owner: Owner) => ({
	kind: 'file' as const,
	createdById: actorId,
	status: 'confirmed' as const,
	storageKey: key,
	filename: 'a.png',
	mime: 'image/png',
	size: 10,
	...owner
});

const link = (owner: Owner) => ({
	kind: 'url' as const,
	createdById: actorId,
	url: 'https://example.com',
	...owner
});

const queued = async () =>
	(await db.select({ key: storageDeletions.key }).from(storageDeletions)).map((r) => r.key).sort();

const scroll = async (realmId: number, title: string, parentId?: number) =>
	(await createScroll(db, { id: actorId }, { realmId, title, parentId })).id;

describe('storage deletion outbox', () => {
	it('deleting a Labour enqueues its file keys and not a url or another Labour', async () => {
		const realm = await seedRealm(db);
		const gone = (await seedLabour(db, { realmId: realm.id })).id;
		const kept = (await seedLabour(db, { realmId: realm.id })).id;
		await db
			.insert(attachments)
			.values([
				file('k-gone', { labourId: gone }),
				link({ labourId: gone }),
				file('k-kept', { labourId: kept })
			]);

		await db.delete(labours).where(eq(labours.id, gone));

		expect(await queued()).toEqual(['k-gone']);
	});

	it('deleting a Scroll enqueues the keys of its whole subtree', async () => {
		const realm = await seedRealm(db);
		const top = await scroll(realm.id, 'Top');
		const child = await scroll(realm.id, 'Child', top);
		const sibling = await scroll(realm.id, 'Sibling');
		await db
			.insert(attachments)
			.values([
				file('k-top', { scrollId: top }),
				file('k-child', { scrollId: child }),
				file('k-sibling', { scrollId: sibling })
			]);

		await db.delete(scrolls).where(eq(scrolls.id, top));

		expect(await queued()).toEqual(['k-child', 'k-top']);
	});

	it('deleting a Realm enqueues the keys on its Labours and Scrolls only', async () => {
		const realm = await seedRealm(db, 'AM');
		const other = await seedRealm(db, 'BM');
		const labour = (await seedLabour(db, { realmId: realm.id })).id;
		const otherLabour = (await seedLabour(db, { realmId: other.id })).id;
		const page = await scroll(realm.id, 'Page');
		await db
			.insert(attachments)
			.values([
				file('k-labour', { labourId: labour }),
				file('k-page', { scrollId: page }),
				file('k-other', { labourId: otherLabour })
			]);

		await db.delete(realms).where(eq(realms.id, realm.id));

		expect(await queued()).toEqual(['k-labour', 'k-page']);
	});

	it('a key already queued does not fail the delete', async () => {
		const realm = await seedRealm(db);
		const labour = (await seedLabour(db, { realmId: realm.id })).id;
		await db.insert(storageDeletions).values({ key: 'k-twice' });
		await db.insert(attachments).values(file('k-twice', { labourId: labour }));

		await db.delete(labours).where(eq(labours.id, labour));

		expect(await queued()).toEqual(['k-twice']);
	});
});

describe('attachment constraints', () => {
	it('rejects a row with both owners and a row with neither', async () => {
		const realm = await seedRealm(db);
		const labourId = (await seedLabour(db, { realmId: realm.id })).id;
		const scrollId = await scroll(realm.id, 'Page');

		await expectFailure(
			db.insert(attachments).values({ ...link({ labourId }), scrollId }),
			/sagas_attachments_one_owner/
		);
		await expectFailure(
			db.insert(attachments).values({ ...link({ labourId }), labourId: null }),
			/sagas_attachments_one_owner/
		);
	});

	it('rejects a file missing its file columns, a url carrying them, and a pending file without expiry', async () => {
		const realm = await seedRealm(db);
		const labourId = (await seedLabour(db, { realmId: realm.id })).id;
		const owner = { labourId };

		await expectFailure(
			db.insert(attachments).values({ ...file('k1', owner), filename: null }),
			/sagas_attachments_kind_columns/
		);
		await expectFailure(
			db.insert(attachments).values({ ...link(owner), storageKey: 'k2' }),
			/sagas_attachments_kind_columns/
		);
		await expectFailure(
			db.insert(attachments).values({ ...file('k3', owner), status: 'pending' }),
			/sagas_attachments_expires/
		);
	});
});
