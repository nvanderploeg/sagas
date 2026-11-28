import { error, redirect, type RequestEvent } from '@sveltejs/kit';
import { storageConfig } from '../config.ts';
import { getDb } from '../db/index.ts';
import { DomainError } from '../domain/errors.ts';
import {
	addUrl,
	beginUpload,
	confirmUpload,
	downloadUrl,
	getAttachment,
	listAttachments,
	removeAttachment,
	type AttachmentStorage,
	type AttachmentView
} from '../domain/attachments.ts';
import { eq } from 'drizzle-orm';
import { attachments } from '../db/schema.ts';
import { resolveLabourKey } from '../domain/labours.ts';
import { resolveScrollPath } from '../domain/scrolls.ts';
import { storageState } from '../storage/registry.ts';
import { int, perform, signedIn, statusOf, text } from './form.ts';
import { findRealmByKey } from './reads.ts';

export const liveStorage = (): AttachmentStorage => ({
	...storageState(),
	prefix: storageConfig.prefix
});

export type OwnerOf = (event: RequestEvent) => string;

export const labourOwner: OwnerOf = (event) => event.params.key ?? '';
export const scrollOwner: OwnerOf = (event) =>
	`${event.params.key ?? ''}:${event.params.path ?? ''}`;

// Refuses an Attachment, pending ones included, that the page's owner does not hold.
async function ownedByPage(actor: { id: number }, on: string, id: number): Promise<void> {
	const db = getDb();
	const at = on.indexOf(':');
	let owner: { labourId: number | null; scrollId: number | null } | null;
	if (at < 0) {
		const labour = await resolveLabourKey(db, on);
		owner = labour && { labourId: labour.id, scrollId: null };
	} else {
		const realm = await findRealmByKey(db, on.slice(0, at), actor);
		const found = realm && (await resolveScrollPath(db, realm.id, on.slice(at + 1)));
		owner = found && { labourId: null, scrollId: found.scroll.id };
	}
	const row = (
		await db
			.select({ labourId: attachments.labourId, scrollId: attachments.scrollId })
			.from(attachments)
			.where(eq(attachments.id, id))
			.limit(1)
	)[0];
	if (!owner || !row || row.labourId !== owner.labourId || row.scrollId !== owner.scrollId) {
		throw new DomainError('not_found', 'Attachment not found');
	}
}

export function attachmentActions(ownerOf: OwnerOf) {
	return {
		beginUpload: async (event: RequestEvent) => {
			const actor = signedIn(event.locals);
			const form = await event.request.formData();
			return perform('attachment', async () => {
				const { id, intent } = await beginUpload(
					getDb(),
					actor,
					liveStorage(),
					{
						on: ownerOf(event),
						filename: text(form, 'filename'),
						size: int(form, 'size'),
						mime: text(form, 'mime'),
						sha256: text(form, 'sha256') || undefined
					},
					new Date(),
					Math.random
				);
				const upload = {
					method: intent.method,
					url: new URL(intent.url, event.url).href,
					headers: intent.headers,
					expiresAt: intent.expiresAt.toISOString()
				};
				return { id, upload };
			});
		},

		confirmUpload: async (event: RequestEvent) => {
			const actor = signedIn(event.locals);
			const form = await event.request.formData();
			return perform('attachment', async () => {
				const id = int(form, 'id');
				await ownedByPage(actor, ownerOf(event), id);
				await confirmUpload(getDb(), actor, liveStorage(), id, new Date());
			});
		},

		addAttachment: async (event: RequestEvent) => {
			const actor = signedIn(event.locals);
			const form = await event.request.formData();
			return perform('attachment', async () => {
				await addUrl(getDb(), actor, {
					on: ownerOf(event),
					url: text(form, 'url'),
					title: text(form, 'title').trim() || undefined
				});
			});
		},

		removeAttachment: async (event: RequestEvent) => {
			const actor = signedIn(event.locals);
			const form = await event.request.formData();
			return perform('attachment', async () => {
				const id = int(form, 'id');
				await ownedByPage(actor, ownerOf(event), id);
				await removeAttachment(getDb(), actor, id);
			});
		}
	};
}

export async function readAttachments(
	viewer: { id: number },
	on: string
): Promise<(Omit<AttachmentView, 'createdAt'> & { createdAt: string })[]> {
	return (await listAttachments(getDb(), viewer, on)).map((view) => ({
		...view,
		createdAt: view.createdAt.toISOString()
	}));
}

export async function openAttachment(event: RequestEvent): Promise<never> {
	const viewer = signedIn(event.locals);
	const id = Number(event.params.id);
	if (!Number.isSafeInteger(id) || id <= 0) error(404, 'No Attachment has that id');
	try {
		const db = getDb();
		const view = await getAttachment(db, viewer, id);
		if (view.kind === 'url') redirect(303, view.url!);
		const intent = await downloadUrl(db, viewer, liveStorage(), id);
		redirect(303, new URL(intent.url, event.url).href);
	} catch (e) {
		if (e instanceof DomainError) error(statusOf(e.code), e.message);
		throw e;
	}
}
