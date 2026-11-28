import { currentVia } from '#lib/server/auth/via.ts';
import { and, asc, eq, isNull, or } from 'drizzle-orm';
import type { Db, Handle } from '../db/client.ts';
import { attachments, labours, realmKeys, scrolls } from '../db/schema.ts';
import {
	StorageError,
	type DownloadIntent,
	type StorageDriver,
	type UploadIntent
} from '../storage/driver.ts';
import { newKey } from '../storage/keys.ts';
import type { StorageState } from '../storage/registry.ts';
import { canSeeRealm, requireRealmRole } from './access.ts';
import { DomainError } from './errors.ts';
import { parseLabourKey } from './keys.ts';
import { resolveLabourKey } from './labours.ts';
import { resolveScrollPath } from './scrolls.ts';
import { write, type Actor } from './write.ts';

export type AttachmentStorage = StorageState & { prefix: string };

export type AttachmentView = {
	id: number;
	kind: 'file' | 'url';
	labourId: number | null;
	scrollId: number | null;
	createdById: number;
	via: string | null;
	createdAt: Date;
	filename: string | null;
	mime: string | null;
	size: number | null;
	sha256: string | null;
	sha256Verified: boolean;
	url: string | null;
	title: string | null;
};

export type FileSpec = {
	on: string;
	filename: string;
	size: number;
	mime: string;
	sha256?: string;
};
export type UrlSpec = { on: string; url: string; title?: string };

export type ReadResult =
	| {
			kind: 'image';
			attachment: AttachmentView;
			download: DownloadIntent;
			mime: string;
			data: Buffer;
	  }
	| {
			kind: 'text';
			attachment: AttachmentView;
			download: DownloadIntent;
			text: string;
			offset: number;
			total: number;
	  }
	| { kind: 'file'; attachment: AttachmentView; download: DownloadIntent }
	| { kind: 'url'; attachment: AttachmentView };

type Row = typeof attachments.$inferSelect;
type Owner = { labourId: number | null; scrollId: number | null; realmId: number };
type Viewer = { id: number };

const FILENAME_MAX = 255;
const TITLE_MAX = 500;
const URL_MAX = 2000;
const PENDING_GRACE_MS = 60 * 60_000;
const DOWNLOAD_EXPIRY_MS = 5 * 60_000;
const TOKEN = "[!#$%&'*+.^_`|~0-9A-Za-z-]+";
const QUOTED = '"(?:[^"\\\\]|\\\\.)*"';
// RFC 9110 media-type: type "/" subtype *( OWS ";" OWS parameter ).
const MIME = new RegExp(`^${TOKEN}/${TOKEN}(?:[ \\t]*;[ \\t]*${TOKEN}=(?:${TOKEN}|${QUOTED}))*$`);
const SHA256 = /^[0-9a-f]{64}$/;
const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const TEXT_MIMES = new Set(['text/plain', 'text/markdown']);

// Allowlists compare the essence: type/subtype, lowercased, parameters dropped.
function essence(mime: string): string {
	return mime.split(';')[0].trim().toLowerCase();
}

function toView(row: Row): AttachmentView {
	return {
		id: row.id,
		kind: row.kind,
		labourId: row.labourId,
		scrollId: row.scrollId,
		createdById: row.createdById,
		via: row.via,
		createdAt: row.createdAt,
		filename: row.filename,
		mime: row.mime,
		size: row.size,
		sha256: row.sha256,
		sha256Verified: row.sha256Verified,
		url: row.url,
		title: row.title
	};
}

function notFound(what: string): never {
	throw new DomainError('not_found', `${what} not found`);
}

function usable(storage: AttachmentStorage): StorageDriver {
	if (storage.driver === null || !storage.available) {
		throw new DomainError('unavailable', storage.error ?? 'Attachment storage is unavailable');
	}
	return storage.driver;
}

// A driver's refusal is either the caller's input (4xx) or the store being down (503).
async function viaDriver<T>(run: () => T | Promise<T>): Promise<T> {
	try {
		return await run();
	} catch (error) {
		if (!(error instanceof StorageError)) throw error;
		throw new DomainError(error.status === 503 ? 'unavailable' : 'invalid', error.message);
	}
}

async function ownerRealm(db: Handle, row: Pick<Row, 'labourId' | 'scrollId'>): Promise<number> {
	const found =
		row.labourId !== null
			? (
					await db
						.select({ realmId: labours.realmId })
						.from(labours)
						.where(eq(labours.id, row.labourId))
						.limit(1)
				)[0]
			: (
					await db
						.select({ realmId: scrolls.realmId })
						.from(scrolls)
						.where(eq(scrolls.id, row.scrollId!))
						.limit(1)
				)[0];
	return found?.realmId ?? notFound('Owner');
}

async function resolveOwner(db: Handle, viewer: Viewer, on: string): Promise<Owner> {
	const at = on.indexOf(':');
	if (at < 0) {
		if (parseLabourKey(on) === null) {
			throw new DomainError('invalid', `"${on}" is not a Labour key, e.g. "AM-12"`);
		}
		const labour = await resolveLabourKey(db, on);
		if (!labour || !(await canSeeRealm(db, viewer, labour.realmId))) {
			throw new DomainError('not_found', `No Labour has the key ${on.trim().toUpperCase()}`);
		}
		return { labourId: labour.id, scrollId: null, realmId: labour.realmId };
	}
	const realmKey = on.slice(0, at).trim().toUpperCase();
	const path = on.slice(at + 1);
	if (realmKey === '' || path.trim() === '') {
		throw new DomainError('invalid', `"${on}" is not a Scroll reference, e.g. "AM:ops/release"`);
	}
	const key = (await db.select().from(realmKeys).where(eq(realmKeys.key, realmKey)).limit(1))[0];
	if (!key || !(await canSeeRealm(db, viewer, key.realmId))) {
		throw new DomainError('not_found', `No Realm has the key ${realmKey}`);
	}
	const found = await resolveScrollPath(db, key.realmId, path);
	if (!found) throw new DomainError('not_found', `No Scroll has the path ${realmKey}:${path}`);
	return { labourId: null, scrollId: found.scroll.id, realmId: key.realmId };
}

const ownerColumns = (owner: Owner) => ({ labourId: owner.labourId, scrollId: owner.scrollId });

// A pending row is an in-flight upload, not yet an Attachment.
const settled = or(isNull(attachments.status), eq(attachments.status, 'confirmed'));

async function visibleRow(db: Handle, viewer: Viewer, id: number): Promise<Row> {
	const row = (
		await db
			.select()
			.from(attachments)
			.where(and(eq(attachments.id, id), settled))
			.limit(1)
	)[0];
	if (!row || !(await canSeeRealm(db, viewer, await ownerRealm(db, row)))) {
		return notFound('Attachment');
	}
	return row;
}

export async function beginUpload(
	db: Db,
	actor: Actor,
	storage: AttachmentStorage,
	spec: FileSpec,
	now: Date,
	random: () => number
): Promise<{ id: number; intent: UploadIntent }> {
	const driver = usable(storage);
	const filename = spec.filename.trim();
	if (filename === '' || filename.length > FILENAME_MAX) {
		throw new DomainError('invalid', `Filename must be 1 to ${FILENAME_MAX} characters`);
	}
	if (!Number.isSafeInteger(spec.size) || spec.size < 0) {
		throw new DomainError('invalid', 'Size must be a non-negative whole number of bytes');
	}
	if (spec.size > driver.maxBytes) {
		throw new DomainError('invalid', `A file can be at most ${driver.maxBytes} bytes`);
	}
	const mime = spec.mime;
	if (!MIME.test(mime)) {
		throw new DomainError('invalid', 'MIME type must be type/subtype, optionally with parameters');
	}
	if (spec.sha256 !== undefined && !SHA256.test(spec.sha256)) {
		throw new DomainError('invalid', 'sha256 must be 64 lowercase hex characters');
	}
	return write(db, actor, async (tx) => {
		const owner = await resolveOwner(tx, actor, spec.on);
		await requireRealmRole(tx, actor, owner.realmId, 'editor');
		const key = newKey(storage.prefix, now.getTime(), random);
		const intent = await viaDriver(() =>
			driver.presignUpload(key, { size: spec.size, contentType: mime, sha256: spec.sha256 })
		);
		const row = (
			await tx
				.insert(attachments)
				.values({
					kind: 'file',
					...ownerColumns(owner),
					createdById: actor.id,
					via: currentVia(),
					status: 'pending',
					storageKey: key,
					filename,
					mime,
					size: spec.size,
					sha256: spec.sha256 ?? null,
					expiresAt: new Date(intent.expiresAt.getTime() + PENDING_GRACE_MS)
				})
				.returning({ id: attachments.id })
		)[0];
		return { value: { id: row.id, intent }, events: [] };
	});
}

type Confirmed = { view: AttachmentView } | { failure: string };

export async function confirmUpload(
	db: Db,
	actor: Actor,
	storage: AttachmentStorage,
	id: number,
	now: Date
): Promise<AttachmentView> {
	const driver = usable(storage);
	const pendingRow = (tx: Handle) =>
		tx
			.select()
			.from(attachments)
			.where(and(eq(attachments.id, id), eq(attachments.status, 'pending')));
	const found = (await pendingRow(db).limit(1))[0];
	if (!found || found.createdById !== actor.id) return notFound('Attachment');
	await requireRealmRole(db, actor, await ownerRealm(db, found), 'editor');
	const key = found.storageKey!;
	// Storage I/O stays outside the write: its transaction holds the writer lock.
	const stat = await viaDriver(() => driver.stat(key));
	const failure =
		found.expiresAt !== null && found.expiresAt.getTime() <= now.getTime()
			? 'The upload expired'
			: stat === null
				? 'The file was not uploaded'
				: stat.size !== found.size
					? `The uploaded file is ${stat.size} bytes, not the declared ${found.size}`
					: stat.size > driver.maxBytes
						? `A file can be at most ${driver.maxBytes} bytes`
						: null;
	// A failed upload reports as a value: throwing from the body would roll back the row delete.
	const result = await write<Confirmed>(db, actor, async (tx) => {
		const row = (await pendingRow(tx).for('update').limit(1))[0];
		if (!row || row.createdById !== actor.id) return notFound('Attachment');
		if (failure !== null) {
			await tx.delete(attachments).where(eq(attachments.id, id));
			return { value: { failure }, events: [] };
		}
		const confirmed = (
			await tx
				.update(attachments)
				.set({
					status: 'confirmed',
					expiresAt: null,
					sha256Verified: row.sha256 !== null && driver.capabilities.verifiesSha256
				})
				.where(eq(attachments.id, id))
				.returning()
		)[0];
		const attachment = toView(confirmed);
		return {
			value: { view: attachment },
			events: [{ type: 'attachment.added', data: { attachment } }]
		};
	});
	if ('failure' in result) {
		// The deletion outbox already covers the object.
		await driver.delete(key).catch(() => undefined);
		throw new DomainError('invalid', result.failure);
	}
	return result.view;
}

export async function addUrl(db: Db, actor: Actor, spec: UrlSpec): Promise<AttachmentView> {
	const raw = spec.url.trim();
	let protocol: string;
	try {
		protocol = new URL(raw).protocol;
	} catch {
		throw new DomainError('invalid', 'URL must be an absolute http or https address');
	}
	if (protocol !== 'http:' && protocol !== 'https:') {
		throw new DomainError('invalid', 'URL must be an absolute http or https address');
	}
	if (raw.length > URL_MAX) {
		throw new DomainError('invalid', `URL must be at most ${URL_MAX} characters`);
	}
	const title = spec.title?.trim() || null;
	if (title !== null && title.length > TITLE_MAX) {
		throw new DomainError('invalid', `Title must be at most ${TITLE_MAX} characters`);
	}
	return write(db, actor, async (tx) => {
		const owner = await resolveOwner(tx, actor, spec.on);
		await requireRealmRole(tx, actor, owner.realmId, 'editor');
		const row = (
			await tx
				.insert(attachments)
				.values({
					kind: 'url',
					...ownerColumns(owner),
					createdById: actor.id,
					via: currentVia(),
					url: raw,
					title
				})
				.returning()
		)[0];
		const attachment = toView(row);
		return { value: attachment, events: [{ type: 'attachment.added', data: { attachment } }] };
	});
}

// Oldest first.
export async function listAttachments(
	db: Handle,
	viewer: Viewer,
	on: string
): Promise<AttachmentView[]> {
	const owner = await resolveOwner(db, viewer, on);
	const rows = await db
		.select()
		.from(attachments)
		.where(
			and(
				owner.labourId !== null
					? eq(attachments.labourId, owner.labourId)
					: eq(attachments.scrollId, owner.scrollId!),
				settled
			)
		)
		.orderBy(asc(attachments.id));
	return rows.map(toView);
}

export async function getAttachment(
	db: Handle,
	viewer: Viewer,
	id: number
): Promise<AttachmentView> {
	return toView(await visibleRow(db, viewer, id));
}

function downloadIntent(row: Row, driver: StorageDriver): Promise<DownloadIntent> {
	return viaDriver(() =>
		driver.presignDownload(row.storageKey!, {
			filename: row.filename!,
			contentType: row.mime!,
			expiresInMs: DOWNLOAD_EXPIRY_MS
		})
	);
}

export async function downloadUrl(
	db: Handle,
	viewer: Viewer,
	storage: AttachmentStorage,
	id: number
): Promise<DownloadIntent> {
	const row = await visibleRow(db, viewer, id);
	if (row.kind === 'url') throw new DomainError('invalid', 'A URL Attachment has no file');
	return downloadIntent(row, usable(storage));
}

async function bytesOf(driver: StorageDriver, key: string): Promise<Buffer> {
	const stream = await viaDriver(() => driver.get(key));
	if (stream === null) return notFound('The file');
	const chunks: Buffer[] = [];
	for await (const chunk of stream) chunks.push(Buffer.from(chunk));
	return Buffer.concat(chunks);
}

export async function readAttachment(
	db: Handle,
	viewer: Viewer,
	storage: AttachmentStorage,
	id: number,
	o: { offset?: number; limit?: number } = {}
): Promise<ReadResult> {
	const row = await visibleRow(db, viewer, id);
	const attachment = toView(row);
	if (row.kind === 'url') return { kind: 'url', attachment };
	const driver = usable(storage);
	const download = await downloadIntent(row, driver);
	const mime = essence(row.mime!);
	if (IMAGE_MIMES.has(mime)) {
		const data = await bytesOf(driver, row.storageKey!);
		return { kind: 'image', attachment, download, mime, data };
	}
	if (TEXT_MIMES.has(mime)) {
		const full = (await bytesOf(driver, row.storageKey!)).toString('utf8');
		const offset = Math.max(0, Math.floor(o.offset ?? 0));
		const end = o.limit === undefined ? undefined : offset + Math.max(0, Math.floor(o.limit));
		return {
			kind: 'text',
			attachment,
			download,
			text: full.slice(offset, end),
			offset,
			total: full.length
		};
	}
	return { kind: 'file', attachment, download };
}

export async function removeAttachment(db: Db, actor: Actor, id: number): Promise<AttachmentView> {
	return write(db, actor, async (tx) => {
		const row = await visibleRow(tx, actor, id);
		await requireRealmRole(tx, actor, await ownerRealm(tx, row), 'editor');
		await tx.delete(attachments).where(eq(attachments.id, id));
		const attachment = toView(row);
		return { value: attachment, events: [{ type: 'attachment.removed', data: { attachment } }] };
	});
}
