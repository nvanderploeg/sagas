import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import type { Db } from '#lib/server/db/client.ts';
import { attachments, storageDeletions } from '#lib/server/db/schema.ts';
import { eventRealmIds, eventsSince } from '#lib/server/events/log.ts';
import { eventForViewer } from '#lib/server/events/visibility.ts';
import { StorageError, type StorageDriver } from '#lib/server/storage/driver.ts';
import { createLocalDriver } from '#lib/server/storage/local.ts';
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
	type AttachmentStorage
} from './attachments.ts';
import { DomainError } from './errors.ts';
import { createLabour, moveLabour } from './labours.ts';
import { acceptOffer, offerMembership } from './memberships.ts';
import { createRealm } from './realms.ts';
import { createScroll, moveScroll, updateScroll } from './scrolls.ts';
import type { Role } from './access.ts';

const NOW = new Date(Date.UTC(2026, 0, 1));
const MAX = 1000;
const HOUR = 60 * 60_000;
const SHA = 'a'.repeat(64);

let db: Db;
let draws = 0;
const random = () => (draws++ * 0.137) % 1;
let dir: string;
let driver: StorageDriver;
let storage: AttachmentStorage;
let realmId: number;
const people: Record<string, { id: number }> = {};

const code = async (action: () => unknown) => {
	try {
		await action();
	} catch (error) {
		if (error instanceof DomainError) return error.code;
		throw error;
	}
	return 'ok';
};

async function enroll(realm: number, name: string, role: Role) {
	await offerMembership(db, people.owner, realm, people[name].id, role);
	await acceptOffer(db, people[name], realm);
}

async function keyOf(id: number): Promise<string> {
	return (await db.select().from(attachments).where(eq(attachments.id, id)))[0].storageKey!;
}

// The client's PUT to the signed URL.
async function upload(id: number, bytes: Buffer): Promise<void> {
	await driver.put(await keyOf(id), Readable.from([bytes]), { size: bytes.length });
}

async function begin(
	who: { id: number },
	over: Partial<{ on: string; filename: string; size: number; mime: string; sha256: string }> = {}
) {
	return beginUpload(
		db,
		who,
		storage,
		{ on: 'AM-1', filename: 'notes.txt', size: 5, mime: 'text/plain', ...over },
		NOW,
		random
	);
}

// begin, put and confirm in one step.
async function attach(
	bytes: string | Buffer,
	over: Partial<{ on: string; filename: string; mime: string; sha256: string }> = {}
) {
	const data = Buffer.from(bytes);
	const { id } = await begin(people.editor, { size: data.length, ...over });
	await upload(id, data);
	return confirmUpload(db, people.editor, storage, id, NOW);
}

beforeEach(async () => {
	setAccessEnforced(true);
	db = await testDb();
	dir = mkdtempSync(join(tmpdir(), 'sagas-attachments-'));
	driver = createLocalDriver({
		dir,
		secret: Buffer.alloc(32, 7),
		maxBytes: MAX,
		now: () => NOW.getTime()
	});
	storage = { driver, available: true, error: null, prefix: 'att/' };
	for (const name of ['owner', 'editor', 'viewer', 'stranger']) {
		people[name] = { id: await seedUser(db, name) };
	}
	realmId = (await createRealm(db, people.owner, { name: 'Amber', key: 'AM', initialState: TODO }))
		.id;
	await enroll(realmId, 'editor', 'editor');
	await enroll(realmId, 'viewer', 'viewer');
	await createLabour(db, people.owner, { realmId, title: 'First', ownerId: people.owner.id });
});

afterEach(() => {
	setAccessEnforced(false);
	rmSync(dir, { recursive: true, force: true });
});

describe('upload lifecycle', () => {
	it('records nothing until confirm, then one added Event and a verified hash', async () => {
		const { id, intent } = await begin(people.editor, { sha256: SHA });
		const pending = (await db.select().from(attachments).where(eq(attachments.id, id)))[0];

		// A begin that confirmed early would carry no pending row; one that forgot the grace window
		// would sweep a slow upload.
		expect(pending.status).toBe('pending');
		expect(pending.storageKey).toMatch(/^att\/[0-9A-Z]{26}$/);
		expect(pending.expiresAt!.getTime()).toBe(intent.expiresAt.getTime() + HOUR);
		expect(intent.method).toBe('PUT');
		expect(await eventsSince(db, 0)).not.toContainEqual(
			expect.objectContaining({ type: 'attachment.added' })
		);

		await upload(id, Buffer.from('hello'));
		const view = await confirmUpload(db, people.editor, storage, id, NOW);

		const row = (await db.select().from(attachments).where(eq(attachments.id, id)))[0];
		expect(row.status).toBe('confirmed');
		expect(row.expiresAt).toBeNull();
		expect(view).toMatchObject({ id, kind: 'file', filename: 'notes.txt', sha256Verified: true });
		expect(view).not.toHaveProperty('storageKey');
		expect(view).not.toHaveProperty('status');
		expect(view).not.toHaveProperty('expiresAt');
		const added = (await eventsSince(db, 0)).filter((e) => e.type === 'attachment.added');
		expect(added).toHaveLength(1);
		expect(added[0].data).toMatchObject({ attachment: { id } });
	});

	it('leaves sha256Verified false when no hash was declared', async () => {
		const view = await attach('hello');
		expect(view.sha256Verified).toBe(false);
	});

	it('does not claim a verified hash from a driver that cannot verify', async () => {
		const weak = {
			...driver,
			capabilities: { ...driver.capabilities, verifiesSha256: false },
			stat: driver.stat,
			presignUpload: driver.presignUpload.bind(driver)
		} as StorageDriver;
		storage = { ...storage, driver: weak };
		const view = await attach('hello', { sha256: SHA });
		expect(view.sha256Verified).toBe(false);
		expect(view.sha256).toBe(SHA);
	});

	it('stores the MIME type exactly as declared, parameters included, and the filename trimmed', async () => {
		const mime = 'Text/Plain; charset="utf-8"';
		const view = await attach('hello', { mime, filename: '  a.txt ' });
		expect([view.mime, view.filename]).toEqual([mime, 'a.txt']);
	});

	it.each([
		['over the cap', { size: MAX + 1 }],
		['negative', { size: -1 }],
		['fractional', { size: 1.5 }],
		['an empty filename', { filename: '  ' }],
		['a MIME parameter without a value', { mime: 'text/plain; charset' }],
		['a MIME with a space in its subtype', { mime: 'text/pl ain' }],
		['a MIME without a subtype', { mime: 'text' }],
		['a short sha256', { sha256: 'abc' }],
		['an uppercase sha256', { sha256: 'A'.repeat(64) }]
	])('refuses a begin with %s', async (_, over) => {
		expect(await code(() => begin(people.editor, over))).toBe('invalid');
		expect(await db.select().from(attachments)).toEqual([]);
	});

	it('translates a driver refusal into invalid and an outage into unavailable', async () => {
		const refusing = (status: 413 | 503) =>
			({
				...driver,
				maxBytes: MAX,
				presignUpload: () => {
					throw new StorageError(status, 'driver says no');
				}
			}) as StorageDriver;
		storage = { ...storage, driver: refusing(413) };
		expect(await code(() => begin(people.editor))).toBe('invalid');
		storage = { ...storage, driver: refusing(503) };
		expect(await code(() => begin(people.editor))).toBe('unavailable');
		expect(await db.select().from(attachments)).toEqual([]);
	});

	it.each([
		['the object is missing', async () => undefined, NOW, 'missing'],
		[
			'its size differs from the declared one',
			async (id: number) => upload(id, Buffer.from('hello world')),
			NOW,
			'size'
		],
		[
			'the upload expired',
			async (id: number) => upload(id, Buffer.from('hello')),
			new Date(NOW.getTime() + 2 * HOUR),
			'expired'
		]
	])('removes everything when confirm finds %s', async (_, put, at) => {
		const { id } = await begin(people.editor);
		const key = await keyOf(id);
		await put(id);

		expect(await code(() => confirmUpload(db, people.editor, storage, id, at))).toBe('invalid');

		// The row delete must survive the thrown error, or the pending row would linger.
		expect(await db.select().from(attachments)).toEqual([]);
		expect(await driver.stat(key)).toBeNull();
		expect((await db.select().from(storageDeletions)).map((r) => r.key)).toContain(key);
		expect(await eventsSince(db, 0)).not.toContainEqual(
			expect.objectContaining({ type: 'attachment.added' })
		);
		expect(await code(() => confirmUpload(db, people.editor, storage, id, NOW))).toBe('not_found');
	});

	it('still reports invalid when the driver cannot delete the failed upload', async () => {
		storage = {
			...storage,
			driver: {
				...driver,
				stat: async () => null,
				delete: async () => {
					throw new StorageError(503, 'down');
				}
			} as StorageDriver
		};
		const { id } = await begin(people.editor);
		expect(await code(() => confirmUpload(db, people.editor, storage, id, NOW))).toBe('invalid');
		expect(await db.select().from(attachments)).toEqual([]);
	});

	it('lets only the uploader confirm, and not twice', async () => {
		const { id } = await begin(people.editor);
		await upload(id, Buffer.from('hello'));
		await enroll(realmId, 'stranger', 'editor');

		expect(await code(() => confirmUpload(db, people.stranger, storage, id, NOW))).toBe(
			'not_found'
		);
		expect(await code(() => confirmUpload(db, people.editor, storage, id, NOW))).toBe('ok');
		expect(await code(() => confirmUpload(db, people.editor, storage, id, NOW))).toBe('not_found');
	});

	it('refuses to confirm once the uploader is no longer an editor', async () => {
		const { id } = await begin(people.editor);
		await upload(id, Buffer.from('hello'));
		await (
			await import('./memberships.ts')
		).setMemberRole(db, people.owner, realmId, people.editor.id, 'viewer');
		expect(await code(() => confirmUpload(db, people.editor, storage, id, NOW))).toBe('forbidden');
	});
});

describe('pending Attachments', () => {
	it('are invisible everywhere, to their uploader too', async () => {
		const { id } = await begin(people.editor);
		await upload(id, Buffer.from('hello'));

		expect(await listAttachments(db, people.editor, 'AM-1')).toEqual([]);
		for (const run of [
			() => getAttachment(db, people.editor, id),
			() => readAttachment(db, people.editor, storage, id),
			() => downloadUrl(db, people.editor, storage, id),
			() => removeAttachment(db, people.editor, id)
		]) {
			expect(await code(run)).toBe('not_found');
		}
	});
});

describe('url Attachments', () => {
	it('records an added Event at once and survives unavailable storage', async () => {
		const view = await addUrl(db, people.editor, {
			on: 'AM-1',
			url: ' https://example.com/a ',
			title: '  '
		});
		expect(view).toMatchObject({ kind: 'url', url: 'https://example.com/a', title: null });
		expect((await eventsSince(db, 0)).filter((e) => e.type === 'attachment.added')).toHaveLength(1);

		const down: AttachmentStorage = {
			driver: null,
			available: false,
			error: 'down',
			prefix: 'att/'
		};
		expect(await code(() => addUrl(db, people.editor, { on: 'AM-1', url: 'http://x.test' }))).toBe(
			'ok'
		);
		expect((await listAttachments(db, people.viewer, 'AM-1')).map((a) => a.kind)).toEqual([
			'url',
			'url'
		]);
		expect((await getAttachment(db, people.viewer, view.id)).url).toBe('https://example.com/a');
		expect((await readAttachment(db, people.viewer, down, view.id)).kind).toBe('url');
	});

	it.each(['ftp://example.com/a', 'javascript:alert(1)', 'example.com', '/relative'])(
		'refuses %s',
		async (url) => {
			expect(await code(() => addUrl(db, people.editor, { on: 'AM-1', url }))).toBe('invalid');
		}
	);
});

describe('unavailable storage', () => {
	it.each([
		['no driver', { driver: null, available: false, error: null, prefix: 'att/' }],
		['a driver that is down', { driver, available: false, error: 'down', prefix: 'att/' }]
	])('refuses file operations with %s but still lists and gets', async (_, down) => {
		const view = await attach('hello');
		const unavailable = down as AttachmentStorage;

		expect(await code(() => begin(people.editor))).toBe('ok');
		expect(
			await code(() =>
				beginUpload(
					db,
					people.editor,
					unavailable,
					{ on: 'AM-1', filename: 'a', size: 1, mime: 'a/b' },
					NOW,
					random
				)
			)
		).toBe('unavailable');
		expect(await code(() => confirmUpload(db, people.editor, unavailable, 1, NOW))).toBe(
			'unavailable'
		);
		expect(await code(() => readAttachment(db, people.viewer, unavailable, view.id))).toBe(
			'unavailable'
		);
		expect(await code(() => downloadUrl(db, people.viewer, unavailable, view.id))).toBe(
			'unavailable'
		);
		expect(await listAttachments(db, people.viewer, 'AM-1')).toHaveLength(1);
		expect((await getAttachment(db, people.viewer, view.id)).id).toBe(view.id);
	});
});

describe('access', () => {
	it('gives viewers reads, editors writes (removal not creator-only), strangers nothing', async () => {
		const view = await attach('hello');

		expect(await listAttachments(db, people.viewer, 'AM-1')).toHaveLength(1);
		expect((await readAttachment(db, people.viewer, storage, view.id)).kind).toBe('text');
		expect((await downloadUrl(db, people.viewer, storage, view.id)).method).toBe('GET');

		expect(await code(() => begin(people.viewer))).toBe('forbidden');
		expect(await code(() => addUrl(db, people.viewer, { on: 'AM-1', url: 'https://x.test' }))).toBe(
			'forbidden'
		);
		expect(await code(() => removeAttachment(db, people.viewer, view.id))).toBe('forbidden');

		expect(await code(() => listAttachments(db, people.stranger, 'AM-1'))).toBe('not_found');
		expect(await code(() => getAttachment(db, people.stranger, view.id))).toBe('not_found');
		expect(await code(() => begin(people.stranger))).toBe('not_found');
		expect(await code(() => removeAttachment(db, people.stranger, view.id))).toBe('not_found');

		// The owner did not create it.
		expect(await code(() => removeAttachment(db, people.owner, view.id))).toBe('ok');
	});

	it('words an invisible Labour as one that does not exist', async () => {
		const missing = await listAttachments(db, people.editor, 'AM-99').catch((e) => e);
		const hidden = await listAttachments(db, people.stranger, 'AM-1').catch((e) => e);
		expect(missing.code).toBe('not_found');
		expect(hidden.code).toBe('not_found');
		expect(hidden.message).toMatch(/No Labour has the key AM-1/);
		expect(await code(() => listAttachments(db, people.editor, 'nonsense'))).toBe('invalid');
	});

	it('keeps a moved Labour its Attachments and lets the new Realm in', async () => {
		const other = (
			await createRealm(db, people.owner, { name: 'Bronze', key: 'BM', initialState: TODO })
		).id;
		await enroll(other, 'stranger', 'viewer');
		const view = await attach('hello');

		await moveLabour(db, people.owner, 1, { realmId: other });

		// Both the old key (an Alias) and the new one resolve to the same Attachment.
		expect((await listAttachments(db, people.stranger, 'BM-1')).map((a) => a.id)).toEqual([
			view.id
		]);
		expect((await getAttachment(db, people.stranger, view.id)).id).toBe(view.id);
		expect(await code(() => getAttachment(db, people.viewer, view.id))).toBe('not_found');
		expect(await code(() => listAttachments(db, people.viewer, 'AM-1'))).toBe('not_found');
		expect(await code(() => removeAttachment(db, people.editor, view.id))).toBe('not_found');
	});
});

describe('Scroll Attachments', () => {
	it('resolves REALM:path by any former Path and delivers Events to the Scroll Realm', async () => {
		const scroll = await createScroll(db, people.owner, { realmId, title: 'Ops', slug: 'ops' });
		const parent = await createScroll(db, people.owner, { realmId, title: 'Wiki', slug: 'wiki' });
		await updateScroll(db, people.owner, scroll.id, { slug: 'runbook' });
		await moveScroll(db, people.owner, scroll.id, { parentId: parent.id });

		const view = await addUrl(db, people.editor, { on: 'am:ops', url: 'https://x.test' });

		expect(view.scrollId).toBe(scroll.id);
		expect(view.labourId).toBeNull();
		expect((await listAttachments(db, people.viewer, 'AM:wiki/runbook')).map((a) => a.id)).toEqual([
			view.id
		]);
		expect(await code(() => listAttachments(db, people.stranger, 'AM:ops'))).toBe('not_found');
		expect(await code(() => listAttachments(db, people.editor, 'AM:nope'))).toBe('not_found');
		expect(await code(() => listAttachments(db, people.editor, 'ZZ:ops'))).toBe('not_found');
		expect(await code(() => listAttachments(db, people.editor, ':ops'))).toBe('invalid');

		await removeAttachment(db, people.editor, view.id);
		const events = (await eventsSince(db, 0)).filter((e) => e.type.startsWith('attachment.'));
		expect(events.map((e) => e.type)).toEqual(['attachment.added', 'attachment.removed']);
		for (const event of events) expect(await eventRealmIds(db, event.seq)).toEqual([realmId]);
	});

	it('shows an Attachment Event only to members of its owner Realm', async () => {
		await addUrl(db, people.editor, { on: 'AM-1', url: 'https://x.test' });
		const event = (await eventsSince(db, 0)).find((e) => e.type === 'attachment.added')!;

		expect(await eventForViewer(db, event, people.viewer)).not.toBeNull();
		expect(await eventForViewer(db, event, people.stranger)).toBeNull();
	});

	it('shows a Scroll Attachment Event only to members of the Scroll Realm', async () => {
		await createScroll(db, people.owner, { realmId, title: 'Ops', slug: 'ops' });
		const view = await addUrl(db, people.editor, { on: 'AM:ops', url: 'https://x.test' });
		await removeAttachment(db, people.editor, view.id);

		const events = (await eventsSince(db, 0)).filter((e) => e.type.startsWith('attachment.'));
		expect(events).toHaveLength(2);
		for (const event of events) {
			expect(await eventForViewer(db, event, people.viewer)).not.toBeNull();
			expect(await eventForViewer(db, event, people.stranger)).toBeNull();
		}
	});
});

describe('read', () => {
	it('returns image bytes for the allowlisted types only', async () => {
		const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
		const image = await attach(png, { filename: 'a.png', mime: 'image/png' });
		const svg = await attach('<svg/>', { filename: 'a.svg', mime: 'image/svg+xml' });
		const html = await attach('<b>', { filename: 'a.html', mime: 'text/html' });

		const read = await readAttachment(db, people.viewer, storage, image.id);
		expect(read).toMatchObject({ kind: 'image', mime: 'image/png' });
		expect((read as { data: Buffer }).data.equals(png)).toBe(true);
		for (const other of [svg, html]) {
			const result = await readAttachment(db, people.viewer, storage, other.id);
			expect(result.kind).toBe('file');
			expect(result).toHaveProperty('download');
		}
	});

	it('picks the read kind by the essence of the MIME, ignoring case and parameters', async () => {
		const text = await attach('hello', { mime: 'Text/Plain; charset=utf-8' });
		const image = await attach('xx', { filename: 'a.png', mime: 'IMAGE/PNG; q=1' });

		expect(await readAttachment(db, people.viewer, storage, text.id)).toMatchObject({
			kind: 'text',
			text: 'hello'
		});
		expect(await readAttachment(db, people.viewer, storage, image.id)).toMatchObject({
			kind: 'image',
			mime: 'image/png'
		});
	});

	it('slices text in characters, not bytes, and reports the full length', async () => {
		const view = await attach('héllo wörld', { mime: 'text/markdown' });

		const whole = await readAttachment(db, people.viewer, storage, view.id);
		expect(whole).toMatchObject({ kind: 'text', text: 'héllo wörld', offset: 0, total: 11 });
		const part = await readAttachment(db, people.viewer, storage, view.id, { offset: 6, limit: 3 });
		expect(part).toMatchObject({ kind: 'text', text: 'wör', offset: 6, total: 11 });
		const tail = await readAttachment(db, people.viewer, storage, view.id, { offset: 8 });
		expect(tail).toMatchObject({ text: 'rld' });
	});

	it('is not_found when the bytes are gone', async () => {
		const view = await attach('hello');
		await driver.delete(await keyOf(view.id));
		expect(await code(() => readAttachment(db, people.viewer, storage, view.id))).toBe('not_found');
	});
});

describe('download and remove', () => {
	it('presigns a short download for the stored filename', async () => {
		const view = await attach('hello', { filename: 'notes.txt' });
		const intent = await downloadUrl(db, people.viewer, storage, view.id);
		const expected = driver.presignDownload(await keyOf(view.id), {
			filename: 'notes.txt',
			contentType: 'text/plain',
			expiresInMs: 5 * 60_000
		});
		expect(intent).toEqual(expected);
	});

	it('deletes the row, queues its key and records a removed Event', async () => {
		const view = await attach('hello');
		const key = await keyOf(view.id);

		const removed = await removeAttachment(db, people.editor, view.id);

		expect(removed.id).toBe(view.id);
		expect(await listAttachments(db, people.editor, 'AM-1')).toEqual([]);
		expect((await db.select().from(storageDeletions)).map((r) => r.key)).toContain(key);
		const event = (await eventsSince(db, 0)).find((e) => e.type === 'attachment.removed')!;
		expect(event.data).toMatchObject({ attachment: { id: view.id } });
		expect(await code(() => removeAttachment(db, people.editor, view.id))).toBe('not_found');
	});
});
