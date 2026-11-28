import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join as pathJoin } from 'node:path';
import { Readable } from 'node:stream';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '#lib/server/db/client.ts';
import { attachments, storageDeletions } from '#lib/server/db/schema.ts';
import { eventForViewer } from '#lib/server/events/visibility.ts';
import { eventRealmIds, eventsSince } from '#lib/server/events/log.ts';
import { createLocalDriver } from '#lib/server/storage/local.ts';
import { newKey, parseKey } from '#lib/server/storage/keys.ts';
import type { StorageDriver } from '#lib/server/storage/driver.ts';
import { testDb } from '#lib/server/test/db.ts';
import { seedUser, TODO } from '#lib/server/test/fixtures.ts';
import { setAccessEnforced } from './access.ts';
import {
	addUrl,
	beginUpload,
	confirmUpload,
	downloadUrl,
	getAttachment,
	listAttachments,
	readAttachment,
	removeAttachment,
	type AttachmentStorage,
	type AttachmentView,
	type FileSpec
} from './attachments.ts';
import { DomainError } from './errors.ts';
import { createLabour, moveLabour } from './labours.ts';
import { acceptOffer, offerMembership, removeMember, setMemberRole } from './memberships.ts';
import { createRealm, renameRealmKey } from './realms.ts';
import { createScroll, updateScroll } from './scrolls.ts';
import type { Role } from './access.ts';

const NOW = new Date(Date.UTC(2026, 0, 1));
const MIN = 60_000;
const HOUR = 60 * MIN;
const CAP = 1000;
const PREFIX = 'att/';
const SECRET = Buffer.from('s'.repeat(32));

let db: Db;
let dir: string;
let driver: StorageDriver;
let storage: AttachmentStorage;
let n: number;
const random = () => (n++ * 0.137) % 1;

type Person = { id: number };
const people: Record<string, Person> = {};
let amId: number;
let blId: number;
let labourKey: string;
let labourId: number;

beforeEach(async () => {
	setAccessEnforced(true);
	n = 0;
	db = await testDb();
	dir = mkdtempSync(pathJoin(tmpdir(), 'attachments-blind-'));
	driver = createLocalDriver({ dir, secret: SECRET, maxBytes: CAP, now: () => NOW.getTime() });
	storage = { driver, available: true, error: null, prefix: PREFIX };
	for (const name of ['owner', 'editor', 'editor2', 'viewer', 'stranger', 'bviewer']) {
		people[name] = { id: await seedUser(db, name) };
	}
	amId = (await createRealm(db, people.owner, { name: 'Amber', key: 'AM', initialState: TODO })).id;
	blId = (await createRealm(db, people.owner, { name: 'Blue', key: 'BL', initialState: TODO })).id;
	await join(amId, 'editor', 'editor');
	await join(amId, 'editor2', 'editor');
	await join(amId, 'viewer', 'viewer');
	await join(blId, 'bviewer', 'viewer');
	const labour = await createLabour(db, people.owner, {
		realmId: amId,
		title: 'First',
		ownerId: people.owner.id
	});
	labourKey = labour.key;
	labourId = labour.id;
});

afterEach(() => {
	setAccessEnforced(false);
	rmSync(dir, { recursive: true, force: true });
});

async function join(realmId: number, name: string, role: Role) {
	await offerMembership(db, people.owner, realmId, people[name].id, role);
	await acceptOffer(db, people[name], realmId);
}

async function errorOf(action: () => Promise<unknown>): Promise<DomainError> {
	try {
		await action();
	} catch (error) {
		expect(error).toBeInstanceOf(DomainError);
		return error as DomainError;
	}
	throw new Error('expected a DomainError, but the call succeeded');
}

const code = async (action: () => Promise<unknown>) => (await errorOf(action)).code;

function down(over: Partial<AttachmentStorage> = {}): AttachmentStorage {
	return { driver, available: false, error: 'storage is down', prefix: PREFIX, ...over };
}

function spyingStorage(): { storage: AttachmentStorage; deleted: string[] } {
	const deleted: string[] = [];
	const spy: StorageDriver = {
		...driver,
		delete: async (key) => {
			deleted.push(key);
			await driver.delete(key);
		}
	};
	return { storage: { ...storage, driver: spy }, deleted };
}

const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

function fileSpec(over: Partial<FileSpec> = {}): FileSpec {
	return {
		on: labourKey,
		filename: 'notes.bin',
		size: 4,
		mime: 'application/octet-stream',
		...over
	};
}

async function rowOf(id: number) {
	return (await db.select().from(attachments).where(eq(attachments.id, id)))[0];
}

async function attachmentEvents(type?: string) {
	return (await eventsSince(db, 0)).filter(
		(e) => e.type.startsWith('attachment.') && (type === undefined || e.type === type)
	);
}

// Begins an upload and puts the bytes where the intent points, without confirming.
async function stage(actor: Person, bytes: Buffer, over: Partial<FileSpec> = {}, st = storage) {
	const begun = await beginUpload(
		db,
		actor,
		st,
		fileSpec({ size: bytes.length, ...over }),
		NOW,
		random
	);
	const key = (await rowOf(begun.id)).storageKey!;
	await driver.put(key, Readable.from([bytes]), { size: bytes.length, sha256: over.sha256 });
	return { ...begun, key };
}

async function uploaded(
	actor: Person,
	bytes: Buffer,
	over: Partial<FileSpec> = {}
): Promise<AttachmentView & { key: string }> {
	const { id, key } = await stage(actor, bytes, over);
	return { ...(await confirmUpload(db, actor, storage, id, NOW)), key };
}

const wire = (view: AttachmentView) => JSON.parse(JSON.stringify(view));

describe('Upload lifecycle', () => {
	it('begin inserts a pending file row with a minted key and an expiry an hour past the intent', async () => {
		const { id, intent } = await beginUpload(
			db,
			people.editor,
			storage,
			fileSpec({ filename: 'a.png', size: 7, mime: 'image/png' }),
			NOW,
			random
		);

		const row = await rowOf(id);
		let m = 0;
		const expectedKey = newKey(PREFIX, NOW.getTime(), () => (m++ * 0.137) % 1);
		// Wrong implementation: a constant or uuid key, or one built with a different clock or prefix.
		expect(row.storageKey).toBe(expectedKey);
		expect(parseKey(row.storageKey!)?.prefix).toBe(PREFIX);
		expect(row).toMatchObject({
			kind: 'file',
			status: 'pending',
			labourId,
			scrollId: null,
			createdById: people.editor.id,
			filename: 'a.png',
			mime: 'image/png',
			size: 7
		});
		// Wrong implementation: expiry from now, or the intent's own expiry unextended.
		expect(row.expiresAt!.getTime()).toBe(intent.expiresAt.getTime() + HOUR);
		expect(intent).toEqual(
			driver.presignUpload(row.storageKey!, { size: 7, contentType: 'image/png' })
		);
		expect(await attachmentEvents()).toEqual([]);
	});

	it('begin hands the sha256 to the intent so the driver can verify it', async () => {
		const bytes = Buffer.from('abcd');
		const { intent } = await beginUpload(
			db,
			people.editor,
			storage,
			fileSpec({ sha256: sha(bytes) }),
			NOW,
			random
		);

		// Wrong implementation: drops the declared sha256 when presigning.
		expect(new URL(intent.url, 'http://x').searchParams.get('sha256')).toBe(sha(bytes));
	});

	it('confirm marks the row confirmed, clears the expiry and records one added Event', async () => {
		const bytes = Buffer.from('abcd');
		const { id, key } = await stage(people.editor, bytes, {
			filename: 'doc.bin',
			sha256: sha(bytes)
		});

		const view = await confirmUpload(db, people.editor, storage, id, NOW);

		const row = await rowOf(id);
		expect(row.status).toBe('confirmed');
		expect(row.expiresAt).toBeNull();
		expect(row.storageKey).toBe(key);
		expect(view).toMatchObject({
			id,
			kind: 'file',
			labourId,
			scrollId: null,
			createdById: people.editor.id,
			filename: 'doc.bin',
			mime: 'application/octet-stream',
			size: 4,
			sha256: sha(bytes),
			url: null,
			title: null
		});
		// The view is public: no storage internals.
		for (const hidden of ['storageKey', 'status', 'expiresAt']) {
			expect(view).not.toHaveProperty(hidden);
		}
		const added = await attachmentEvents();
		expect(added.map((e) => e.type)).toEqual(['attachment.added']);
		expect(added[0].actor.id).toBe(people.editor.id);
		expect(added[0].data).toEqual({ attachment: wire(view) });
	});

	it('sha256Verified is true when a sha256 was declared and the driver verifies it', async () => {
		const bytes = Buffer.from('abcd');
		const view = await uploaded(people.editor, bytes, { sha256: sha(bytes) });

		expect(view.sha256Verified).toBe(true);
	});

	it('sha256Verified is false when no sha256 was declared', async () => {
		const view = await uploaded(people.editor, Buffer.from('abcd'));

		// Wrong implementation: marks verified because the driver is capable.
		expect(view.sha256).toBeNull();
		expect(view.sha256Verified).toBe(false);
	});

	it('sha256Verified is false when the driver cannot verify sha256', async () => {
		const bytes = Buffer.from('abcd');
		const weak: AttachmentStorage = {
			...storage,
			driver: { ...driver, capabilities: { ...driver.capabilities, verifiesSha256: false } }
		};
		const { id } = await stage(people.editor, bytes, { sha256: sha(bytes) }, weak);

		const view = await confirmUpload(db, people.editor, weak, id, NOW);

		// Wrong implementation: trusts the declaration without the capability.
		expect(view.sha256).toBe(sha(bytes));
		expect(view.sha256Verified).toBe(false);
	});

	it('confirm still succeeds after the intent expired while the hour of grace remains', async () => {
		const bytes = Buffer.from('abcd');
		const { id } = await stage(people.editor, bytes);

		const view = await confirmUpload(
			db,
			people.editor,
			storage,
			id,
			new Date(NOW.getTime() + 30 * MIN)
		);

		// Wrong implementation: compares now with the intent's expiry (15 minutes), not the row's.
		expect(view.id).toBe(id);
	});

	describe('a failed confirm leaves nothing', () => {
		const cases: [string, (bytes: Buffer) => Promise<{ id: number; key: string; at: Date }>][] = [
			[
				'object missing',
				async () => {
					const begun = await beginUpload(db, people.editor, storage, fileSpec(), NOW, random);
					return { id: begun.id, key: (await rowOf(begun.id)).storageKey!, at: NOW };
				}
			],
			[
				'size differs from the declared one',
				async () => {
					const begun = await beginUpload(
						db,
						people.editor,
						storage,
						fileSpec({ size: 5 }),
						NOW,
						random
					);
					const key = (await rowOf(begun.id)).storageKey!;
					await driver.put(key, Readable.from([Buffer.from('abc')]), { size: 3 });
					return { id: begun.id, key, at: NOW };
				}
			],
			[
				'upload expired',
				async (bytes) => {
					const { id, key } = await stage(people.editor, bytes);
					return { id, key, at: new Date(NOW.getTime() + 15 * MIN + HOUR + 1000) };
				}
			]
		];

		it.each(cases)('%s', async (_name, arrange) => {
			const { storage: spied, deleted } = spyingStorage();
			const { id, key, at } = await arrange(Buffer.from('abcd'));

			expect(await code(() => confirmUpload(db, people.editor, spied, id, at))).toBe('invalid');

			// Wrong implementation: throws but leaves the object, the row, or no queued deletion.
			expect(deleted).toContain(key);
			expect(await driver.stat(key)).toBeNull();
			expect(await rowOf(id)).toBeUndefined();
			expect((await db.select().from(storageDeletions)).map((r) => r.key)).toContain(key);
			expect(await attachmentEvents()).toEqual([]);
			expect(await code(() => confirmUpload(db, people.editor, storage, id, at))).toBe('not_found');
		});
	});

	it('a pending Attachment cannot be confirmed by anyone but its uploader', async () => {
		const { id } = await stage(people.editor, Buffer.from('abcd'));

		expect(await code(() => confirmUpload(db, people.editor2, storage, id, NOW))).toBe('not_found');

		// The uploader's upload is untouched.
		expect((await rowOf(id)).status).toBe('pending');
		expect((await confirmUpload(db, people.editor, storage, id, NOW)).id).toBe(id);
	});

	it('confirm re-checks the uploader: demoted is forbidden', async () => {
		const { id } = await stage(people.editor, Buffer.from('abcd'));
		await setMemberRole(db, people.owner, amId, people.editor.id, 'viewer');

		expect(await code(() => confirmUpload(db, people.editor, storage, id, NOW))).toBe('forbidden');
	});

	it('confirm re-checks the uploader: removed from the Realm is not_found', async () => {
		const { id } = await stage(people.editor, Buffer.from('abcd'));
		await removeMember(db, people.owner, amId, people.editor.id);

		expect(await code(() => confirmUpload(db, people.editor, storage, id, NOW))).toBe('not_found');
	});
});

describe('Pending is invisible', () => {
	it('hides a pending Attachment from its uploader on every read and on remove', async () => {
		const { id } = await stage(people.editor, Buffer.from('abcd'));

		// Wrong implementation: filters the list only, or lets the uploader see their own.
		expect(await listAttachments(db, people.editor, labourKey)).toEqual([]);
		expect(await code(() => getAttachment(db, people.editor, id))).toBe('not_found');
		expect(await code(() => readAttachment(db, people.editor, storage, id))).toBe('not_found');
		expect(await code(() => downloadUrl(db, people.editor, storage, id))).toBe('not_found');
		expect(await code(() => removeAttachment(db, people.editor, id))).toBe('not_found');
		expect((await rowOf(id)).status).toBe('pending');
	});

	it('checks visibility before storage availability', async () => {
		const { id } = await stage(people.editor, Buffer.from('abcd'));

		expect(await code(() => readAttachment(db, people.editor, down(), id))).toBe('not_found');
		expect(await code(() => downloadUrl(db, people.editor, down(), id))).toBe('not_found');
	});
});

describe('url Attachments', () => {
	it('addUrl records a url row and an added Event at once', async () => {
		const view = await addUrl(db, people.editor, {
			on: labourKey,
			url: 'https://example.com/spec',
			title: 'Spec'
		});

		expect(view).toMatchObject({
			kind: 'url',
			labourId,
			scrollId: null,
			createdById: people.editor.id,
			url: 'https://example.com/spec',
			title: 'Spec',
			filename: null,
			mime: null,
			size: null,
			sha256: null,
			sha256Verified: false
		});
		expect((await rowOf(view.id)).status).toBeNull();
		expect((await listAttachments(db, people.viewer, labourKey)).map((a) => a.id)).toEqual([
			view.id
		]);
		const added = await attachmentEvents();
		expect(added.map((e) => e.type)).toEqual(['attachment.added']);
		expect(added[0].data).toEqual({ attachment: wire(view) });
	});

	it('works while storage is unavailable, and file operations then say unavailable', async () => {
		const url = await addUrl(db, people.editor, { on: labourKey, url: 'http://example.com/' });
		const file = await uploaded(people.editor, Buffer.from('abcd'));
		const off = down();

		expect(await code(() => beginUpload(db, people.editor, off, fileSpec(), NOW, random))).toBe(
			'unavailable'
		);
		expect(await code(() => confirmUpload(db, people.editor, off, file.id, NOW))).toBe(
			'unavailable'
		);
		expect(await code(() => readAttachment(db, people.viewer, off, file.id))).toBe('unavailable');
		expect(await code(() => downloadUrl(db, people.viewer, off, file.id))).toBe('unavailable');
		// Wrong implementation: lists and gets need storage, or reading a url needs it.
		expect((await listAttachments(db, people.viewer, labourKey)).map((a) => a.id)).toEqual([
			url.id,
			file.id
		]);
		expect((await getAttachment(db, people.viewer, file.id)).id).toBe(file.id);
		expect((await readAttachment(db, people.viewer, off, url.id)).kind).toBe('url');
		const added = await addUrl(db, people.editor, { on: labourKey, url: 'https://example.com/b' });
		expect(added.kind).toBe('url');
	});

	it('treats a missing driver like an unavailable one, before validating input', async () => {
		const none: AttachmentStorage = { driver: null, available: false, error: null, prefix: PREFIX };

		expect(await code(() => beginUpload(db, people.editor, none, fileSpec(), NOW, random))).toBe(
			'unavailable'
		);
		// Wrong implementation: validates first and answers invalid.
		expect(
			await code(() =>
				beginUpload(db, people.editor, down(), fileSpec({ size: -1, filename: '' }), NOW, random)
			)
		).toBe('unavailable');
		expect(await code(() => confirmUpload(db, people.editor, none, 999_999, NOW))).toBe(
			'unavailable'
		);
	});

	it('downloadUrl on a url Attachment is invalid', async () => {
		const url = await addUrl(db, people.editor, { on: labourKey, url: 'https://example.com/' });

		expect(await code(() => downloadUrl(db, people.viewer, storage, url.id))).toBe('invalid');
	});
});

describe('Validation', () => {
	const invalidFiles: [string, Partial<FileSpec>][] = [
		['size over the driver cap', { size: CAP + 1 }],
		['negative size', { size: -1 }],
		['non-integer size', { size: 1.5 }],
		['empty filename', { filename: '' }],
		['filename over 255 characters', { filename: 'a'.repeat(256) }],
		['mime without a subtype', { mime: 'text/' }],
		['mime without a slash', { mime: 'plain' }],
		['empty mime', { mime: '' }],
		['uppercase sha256', { sha256: 'A'.repeat(64) }],
		['short sha256', { sha256: 'a'.repeat(63) }]
	];

	it.each(invalidFiles)('beginUpload rejects %s', async (_name, over) => {
		// Wrong implementation: lets the driver's StorageError or the DB check constraint surface.
		expect(
			await code(() => beginUpload(db, people.editor, storage, fileSpec(over), NOW, random))
		).toBe('invalid');
		expect(await db.select().from(attachments)).toEqual([]);
		expect(await attachmentEvents()).toEqual([]);
	});

	const invalidUrls: [string, { url: string; title?: string }][] = [
		['ftp scheme', { url: 'ftp://example.com/x' }],
		['javascript scheme', { url: 'javascript:alert(1)' }],
		['file scheme', { url: 'file:///etc/passwd' }],
		['not a url', { url: 'example dot com' }],
		['url over 2000 characters', { url: 'https://example.com/' + 'a'.repeat(1981) }],
		['title over 500 characters', { url: 'https://example.com/', title: 't'.repeat(501) }]
	];

	it.each(invalidUrls)('addUrl rejects %s', async (_name, over) => {
		expect(await code(() => addUrl(db, people.editor, { on: labourKey, ...over }))).toBe('invalid');
		expect(await db.select().from(attachments)).toEqual([]);
		expect(await attachmentEvents()).toEqual([]);
	});

	it('accepts the limits themselves: size 0, 255-character filename, 2000-character url, 500-character title', async () => {
		const empty = await uploaded(people.editor, Buffer.alloc(0), { filename: 'f'.repeat(255) });
		const url = await addUrl(db, people.editor, {
			on: labourKey,
			url: 'https://example.com/' + 'a'.repeat(1980),
			title: 't'.repeat(500)
		});

		expect(empty.size).toBe(0);
		expect(empty.filename).toHaveLength(255);
		expect(url.url).toHaveLength(2000);
		expect(url.title).toHaveLength(500);
	});
});

describe('Access follows the owner Realm', () => {
	it('lets viewers list, get, read and download, and forbids them every write', async () => {
		const file = await uploaded(people.editor, Buffer.from('abcd'));

		expect((await listAttachments(db, people.viewer, labourKey)).map((a) => a.id)).toEqual([
			file.id
		]);
		expect((await getAttachment(db, people.viewer, file.id)).id).toBe(file.id);
		expect((await readAttachment(db, people.viewer, storage, file.id)).kind).toBe('file');
		expect((await downloadUrl(db, people.viewer, storage, file.id)).method).toBe('GET');

		expect(await code(() => beginUpload(db, people.viewer, storage, fileSpec(), NOW, random))).toBe(
			'forbidden'
		);
		expect(
			await code(() => addUrl(db, people.viewer, { on: labourKey, url: 'https://example.com/' }))
		).toBe('forbidden');
		expect(await code(() => removeAttachment(db, people.viewer, file.id))).toBe('forbidden');
		expect(await rowOf(file.id)).toBeDefined();
	});

	it('hides everything from a non-member as not_found', async () => {
		const file = await uploaded(people.editor, Buffer.from('abcd'));

		expect(await code(() => listAttachments(db, people.stranger, labourKey))).toBe('not_found');
		expect(await code(() => getAttachment(db, people.stranger, file.id))).toBe('not_found');
		expect(await code(() => readAttachment(db, people.stranger, storage, file.id))).toBe(
			'not_found'
		);
		expect(await code(() => downloadUrl(db, people.stranger, storage, file.id))).toBe('not_found');
		expect(await code(() => removeAttachment(db, people.stranger, file.id))).toBe('not_found');
		expect(
			await code(() => addUrl(db, people.stranger, { on: labourKey, url: 'https://example.com/' }))
		).toBe('not_found');
	});

	it('lets any editor remove, not only the creator', async () => {
		const file = await uploaded(people.editor, Buffer.from('abcd'));

		await removeAttachment(db, people.editor2, file.id);

		expect(await rowOf(file.id)).toBeUndefined();
	});

	it('keeps Attachments through a Labour move and gives access to the new Realm only', async () => {
		const file = await uploaded(people.editor, Buffer.from('abcd'));
		const moved = await moveLabour(db, people.owner, labourId, { realmId: blId });

		expect((await listAttachments(db, people.bviewer, moved.key)).map((a) => a.id)).toEqual([
			file.id
		]);
		expect((await getAttachment(db, people.bviewer, file.id)).id).toBe(file.id);
		// Wrong implementation: caches the Realm on the Attachment, or drops rows with the old key.
		expect(await code(() => getAttachment(db, people.viewer, file.id))).toBe('not_found');
		expect(await code(() => listAttachments(db, people.viewer, moved.key))).toBe('not_found');
		expect(await code(() => listAttachments(db, people.viewer, labourKey))).toBe('not_found');
		expect((await listAttachments(db, people.owner, labourKey)).map((a) => a.id)).toEqual([
			file.id
		]);
	});

	it('lists oldest first', async () => {
		const a = await addUrl(db, people.editor, { on: labourKey, url: 'https://example.com/1' });
		const b = await uploaded(people.editor, Buffer.from('abcd'));
		const c = await addUrl(db, people.editor, { on: labourKey, url: 'https://example.com/3' });

		expect((await listAttachments(db, people.viewer, labourKey)).map((x) => x.id)).toEqual([
			a.id,
			b.id,
			c.id
		]);
	});
});

describe('Owner resolution', () => {
	it('resolves a Labour key in any case and a former Labour key', async () => {
		const url = await addUrl(db, people.editor, {
			on: labourKey.toLowerCase(),
			url: 'https://e.com/'
		});
		const moved = await moveLabour(db, people.owner, labourId, { realmId: blId });

		expect(url.labourId).toBe(labourId);
		// Alias: the old key still resolves to the same Labour.
		expect((await listAttachments(db, people.owner, labourKey)).map((a) => a.id)).toEqual([url.id]);
		expect((await listAttachments(db, people.owner, moved.key)).map((a) => a.id)).toEqual([url.id]);
	});

	it('resolves REALM:path in any case, through former Paths and former Realm keys', async () => {
		const scroll = await createScroll(db, people.owner, { realmId: amId, title: 'Guide' });
		const first = await addUrl(db, people.editor, { on: 'am:guide', url: 'https://example.com/' });
		await updateScroll(db, people.owner, scroll.id, { slug: 'manual' });
		await renameRealmKey(db, people.owner, amId, 'AX');

		expect(first.scrollId).toBe(scroll.id);
		expect(first.labourId).toBeNull();
		for (const on of ['AX:manual', 'ax:MANUAL', 'AM:guide', 'am:manual', 'AX:guide']) {
			expect((await listAttachments(db, people.viewer, on)).map((a) => a.id)).toEqual([first.id]);
		}
	});

	it('answers not_found alike for an invisible owner and for one that does not exist', async () => {
		await createScroll(db, people.owner, { realmId: amId, title: 'Guide' });
		const normalise = (error: DomainError, tokens: string[]) =>
			tokens.reduce((m, t) => m.replaceAll(new RegExp(t, 'gi'), '<x>'), error.message);
		const ask = (on: string) => errorOf(() => listAttachments(db, people.stranger, on));

		const hiddenLabour = await ask(labourKey);
		const missingLabour = await ask('ZZ-1');
		const hiddenScroll = await ask('AM:guide');
		const missingScroll = await ask('ZZ:nothing');

		expect(hiddenLabour.code).toBe('not_found');
		expect(missingLabour.code).toBe('not_found');
		expect(hiddenScroll.code).toBe('not_found');
		expect(missingScroll.code).toBe('not_found');
		// Wrong implementation: "no access" wording leaks that the owner exists.
		expect(normalise(hiddenLabour, [labourKey])).toBe(normalise(missingLabour, ['ZZ-1']));
		expect(normalise(hiddenScroll, ['AM', 'guide'])).toBe(
			normalise(missingScroll, ['ZZ', 'nothing'])
		);
	});

	it('answers not_found for a visible Realm with no such Scroll or Labour', async () => {
		expect(await code(() => listAttachments(db, people.owner, 'AM:nothing'))).toBe('not_found');
		expect(await code(() => listAttachments(db, people.owner, 'AM-9999'))).toBe('not_found');
	});

	it.each([
		['no colon and not a Labour key', 'justwords'],
		['empty Realm', ':guide'],
		['empty path', 'AM:']
	])('rejects a malformed owner: %s', async (_name, on) => {
		expect(await code(() => listAttachments(db, people.owner, on))).toBe('invalid');
		expect(await code(() => addUrl(db, people.editor, { on, url: 'https://example.com/' }))).toBe(
			'invalid'
		);
	});
});

describe('Read', () => {
	it.each([
		['image/png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 255])],
		['image/jpeg', Buffer.from([0xff, 0xd8, 0xff, 0, 7])],
		['image/gif', Buffer.from('GIF89a')],
		['image/webp', Buffer.from('RIFFxxxxWEBP')]
	])('returns %s as an image with its bytes', async (mime, bytes) => {
		const file = await uploaded(people.editor, bytes, {
			mime,
			filename: 'pic'
		});

		const result = await readAttachment(db, people.viewer, storage, file.id);

		expect(result.kind).toBe('image');
		if (result.kind !== 'image') return;
		expect(result.mime).toBe(mime);
		expect(Buffer.compare(result.data, bytes)).toBe(0);
		expect(result.attachment.id).toBe(file.id);
		expect(result.download).toEqual(
			driver.presignDownload(file.key, { filename: 'pic', contentType: mime, expiresInMs: 5 * MIN })
		);
	});

	const text = 'héllo wörld';
	it.each(['text/plain', 'text/markdown'])('returns %s as decoded text', async (mime) => {
		const file = await uploaded(people.editor, Buffer.from(text, 'utf8'), { mime });

		const result = await readAttachment(db, people.viewer, storage, file.id);

		expect(result.kind).toBe('text');
		if (result.kind !== 'text') return;
		expect(result).toMatchObject({ text, offset: 0, total: text.length });
		expect(result.download).toEqual(
			driver.presignDownload(file.key, {
				filename: 'notes.bin',
				contentType: mime,
				expiresInMs: 5 * MIN
			})
		);
	});

	it('slices text in characters, not bytes, and reports the full length as total', async () => {
		const file = await uploaded(people.editor, Buffer.from(text, 'utf8'), { mime: 'text/plain' });

		const result = await readAttachment(db, people.viewer, storage, file.id, {
			offset: 1,
			limit: 5
		});

		// Wrong implementation: slices the byte buffer (é and ö are two bytes each).
		expect(result).toMatchObject({ kind: 'text', text: 'éllo ', offset: 1, total: 11 });
		const tail = await readAttachment(db, people.viewer, storage, file.id, { offset: 6 });
		expect(tail).toMatchObject({ kind: 'text', text: 'wörld', offset: 6, total: 11 });
	});

	it('floors and clamps a fractional or negative offset', async () => {
		const file = await uploaded(people.editor, Buffer.from(text, 'utf8'), { mime: 'text/plain' });

		const fractional = await readAttachment(db, people.viewer, storage, file.id, { offset: 1.9 });
		const negative = await readAttachment(db, people.viewer, storage, file.id, { offset: -4 });

		expect(fractional).toMatchObject({ kind: 'text', offset: 1, text: text.slice(1) });
		expect(negative).toMatchObject({ kind: 'text', offset: 0, text });
	});

	it.each(['image/svg+xml', 'text/html', 'application/pdf', 'text/csv'])(
		'returns %s as a plain file with a download intent, never inline',
		async (mime) => {
			const file = await uploaded(people.editor, Buffer.from('<svg/>'), { mime });

			const result = await readAttachment(db, people.viewer, storage, file.id);

			// Wrong implementation: treats any image/* or text/* as inline content.
			expect(result.kind).toBe('file');
			expect(result).not.toHaveProperty('data');
			expect(result).not.toHaveProperty('text');
			if (result.kind !== 'file') return;
			expect(result.download.method).toBe('GET');
		}
	);

	it('answers not_found when the bytes are gone', async () => {
		const png = await uploaded(people.editor, Buffer.from('xx'), { mime: 'image/png' });
		const txt = await uploaded(people.editor, Buffer.from('xx'), { mime: 'text/plain' });
		await driver.delete(png.key);
		await driver.delete(txt.key);

		expect(await code(() => readAttachment(db, people.viewer, storage, png.id))).toBe('not_found');
		expect(await code(() => readAttachment(db, people.viewer, storage, txt.id))).toBe('not_found');
	});

	it('returns a url Attachment as kind url', async () => {
		const url = await addUrl(db, people.editor, { on: labourKey, url: 'https://example.com/' });

		const result = await readAttachment(db, people.viewer, storage, url.id);

		expect(result).toEqual({ kind: 'url', attachment: url });
	});
});

describe('Download and remove', () => {
	it('downloadUrl presigns the stored key with filename, mime and a five minute expiry', async () => {
		const file = await uploaded(people.editor, Buffer.from('abcd'), {
			filename: 'my file.txt',
			mime: 'text/plain'
		});

		const intent = await downloadUrl(db, people.viewer, storage, file.id);

		expect(intent).toEqual(
			driver.presignDownload(file.key, {
				filename: 'my file.txt',
				contentType: 'text/plain',
				expiresInMs: 5 * MIN
			})
		);
		expect(intent.expiresAt.getTime()).toBe(NOW.getTime() + 5 * MIN);
	});

	it('remove deletes the row, queues the key and records one removed Event', async () => {
		const file = await uploaded(people.editor, Buffer.from('abcd'));

		const removed = await removeAttachment(db, people.editor2, file.id);

		expect(removed.id).toBe(file.id);
		expect(await rowOf(file.id)).toBeUndefined();
		expect((await db.select().from(storageDeletions)).map((r) => r.key)).toContain(file.key);
		const events = await attachmentEvents('attachment.removed');
		expect(events).toHaveLength(1);
		expect(events[0].actor.id).toBe(people.editor2.id);
		expect(events[0].data).toEqual({ attachment: wire(removed) });
		expect(await code(() => removeAttachment(db, people.editor2, file.id))).toBe('not_found');
		expect(await code(() => getAttachment(db, people.owner, file.id))).toBe('not_found');
	});

	it('remove of a url Attachment records the Event and queues no deletion', async () => {
		const url = await addUrl(db, people.editor, { on: labourKey, url: 'https://example.com/' });

		const removed = await removeAttachment(db, people.editor, url.id);

		expect(removed).toEqual(url);
		expect(await db.select().from(storageDeletions)).toEqual([]);
		expect((await attachmentEvents('attachment.removed')).length).toBe(1);
	});
});

describe('Events', () => {
	it('delivers added and removed to the owner Realm of a Labour and of a Scroll', async () => {
		const scroll = await createScroll(db, people.owner, { realmId: amId, title: 'Guide' });
		const before = (await eventsSince(db, 0)).length;
		const onLabour = await addUrl(db, people.editor, { on: labourKey, url: 'https://e.com/1' });
		const onScroll = await uploaded(people.editor, Buffer.from('abcd'), { on: 'AM:guide' });
		await removeAttachment(db, people.editor, onLabour.id);
		await removeAttachment(db, people.editor, onScroll.id);

		const events = (await eventsSince(db, 0))
			.slice(before)
			.filter((e) => e.type.startsWith('attachment.'));

		expect(onScroll.scrollId).toBe(scroll.id);
		expect(events.map((e) => e.type)).toEqual([
			'attachment.added',
			'attachment.added',
			'attachment.removed',
			'attachment.removed'
		]);
		for (const event of events) {
			expect(await eventRealmIds(db, event.seq)).toEqual([amId]);
		}
	});

	it('delivers on replay only to members of the owner Realm', async () => {
		await createScroll(db, people.owner, { realmId: amId, title: 'Guide' });
		await addUrl(db, people.editor, { on: labourKey, url: 'https://e.com/1' });
		await addUrl(db, people.editor, { on: 'AM:guide', url: 'https://e.com/2' });
		const removed = await uploaded(people.editor, Buffer.from('abcd'));
		await removeAttachment(db, people.editor, removed.id);
		const events = await attachmentEvents();

		expect(events).toHaveLength(4);
		for (const event of events) {
			// Wrong implementation: falls through the visibility switch to everyone, or to no one.
			expect(await eventForViewer(db, event, people.viewer)).toEqual(event);
			expect(await eventForViewer(db, event, people.bviewer)).toBeNull();
			expect(await eventForViewer(db, event, people.stranger)).toBeNull();
		}
	});

	it('records no Event for a failed or rejected write', async () => {
		await code(() => addUrl(db, people.viewer, { on: labourKey, url: 'https://e.com/' }));
		await code(() => addUrl(db, people.editor, { on: labourKey, url: 'ftp://e.com/' }));

		expect(await attachmentEvents()).toEqual([]);
	});
});
