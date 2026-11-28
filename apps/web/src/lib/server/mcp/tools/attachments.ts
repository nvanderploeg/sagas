import { z } from 'zod';
import {
	addUrl,
	beginUpload,
	confirmUpload,
	listAttachments,
	readAttachment,
	removeAttachment,
	type AttachmentView
} from '../../domain/attachments.ts';
import type { DownloadIntent } from '../../storage/driver.ts';
import { storageInfo } from '../../storage/info.ts';
import { count } from '../present.ts';
import { reply } from '../result.ts';
import type { Tools } from '../tool.ts';

const idField = z.number().int().positive().describe('Attachment id');
const onField = z
	.string()
	.trim()
	.min(1)
	.describe('A Labour key (any case, a former key included) or `REALM:path` for a Scroll');

export const attachmentJson = (view: AttachmentView) => ({
	...view,
	createdAt: view.createdAt.toISOString()
});

const describeAttachment = (view: {
	kind: string;
	filename: string | null;
	size: number | null;
	title: string | null;
	url: string | null;
}) => (view.kind === 'file' ? `${view.filename} (${view.size} bytes)` : (view.title ?? view.url));

export function registerAttachmentTools({
	db,
	actor,
	origin,
	storage,
	now,
	random,
	define
}: Tools): void {
	const absolute = (url: string) => new URL(url, origin).href;
	const download = (intent: DownloadIntent) => ({
		url: absolute(intent.url),
		expiresAt: intent.expiresAt.toISOString()
	});

	define(
		'storage_info',
		{
			kind: 'read',
			description:
				'Say whether file Attachments can be stored: the storage driver, whether it is available now, and the largest file in bytes. URL Attachments need no storage.',
			input: {}
		},
		() => {
			const info = storageInfo(storage());
			return reply(
				info,
				info.available
					? `Storage is available, files up to ${info.maxBytes} bytes`
					: 'Storage is unavailable'
			);
		}
	);

	define(
		'begin_upload',
		{
			kind: 'write',
			description:
				'Start a file upload to a Labour or Scroll. PUT the bytes to `upload.url` with exactly `upload.headers` before `upload.expiresAt`, then call confirm_upload with the `id`. Nothing is listed until it is confirmed. Fails `unavailable` while storage is down.',
			input: {
				on: onField,
				filename: z.string().describe('File name, at most 255 characters'),
				size: z.number().int().min(0).describe('Size in bytes, at most storage_info maxBytes'),
				mime: z.string().describe('MIME type, e.g. "image/png"'),
				sha256: z
					.string()
					.optional()
					.describe('Lowercase hex SHA-256 of the bytes; the upload is rejected if it differs')
			}
		},
		async (args) => {
			const { id, intent } = await beginUpload(db, actor, storage(), args, now(), random);
			const upload = {
				method: intent.method,
				url: absolute(intent.url),
				headers: intent.headers,
				expiresAt: intent.expiresAt.toISOString()
			};
			return reply(
				{ id, upload },
				`Upload ${id} begun: PUT the file to its URL, then confirm_upload`
			);
		}
	);

	define(
		'confirm_upload',
		{
			kind: 'write',
			description:
				'Finish an upload after the PUT: checks the stored bytes against the declared size and hash, then adds the Attachment.',
			input: { id: idField.describe('The `id` begin_upload returned') }
		},
		async (args) => {
			const attachment = attachmentJson(await confirmUpload(db, actor, storage(), args.id, now()));
			return reply(
				{ attachment },
				`Attached ${describeAttachment(attachment)} as ${attachment.id}`
			);
		}
	);

	define(
		'add_attachment',
		{
			kind: 'write',
			description:
				'Attach a URL, with an optional title, to a Labour or Scroll. Only the address is kept; it is never fetched.',
			input: {
				on: onField,
				url: z.string().describe('An http or https URL'),
				title: z.string().optional().describe('Shown in place of the URL')
			}
		},
		async (args) => {
			const attachment = attachmentJson(await addUrl(db, actor, args));
			return reply(
				{ attachment },
				`Attached ${describeAttachment(attachment)} as ${attachment.id}`
			);
		}
	);

	define(
		'list_attachments',
		{
			kind: 'read',
			description:
				'List the confirmed Attachments of a Labour or Scroll, oldest first. Read one with read_attachment.',
			input: { on: onField }
		},
		async (args) => {
			const attachments = (await listAttachments(db, actor, args.on)).map(attachmentJson);
			return reply(
				{ attachments },
				attachments.length === 0
					? `No Attachments on ${args.on}`
					: `${count(attachments.length, 'Attachment')} on ${args.on}`
			);
		}
	);

	define(
		'read_attachment',
		{
			kind: 'read',
			description:
				'Read an Attachment. A png, jpeg, gif or webp comes back as an image block; text/plain and text/markdown as `text`, sliced by `offset` and `limit` in characters, with `total`. Any other file returns only `download`, a short-lived URL to GET. A URL Attachment returns its address.',
			input: {
				id: idField,
				offset: z.number().int().min(0).optional().describe('First character of text to return'),
				limit: z.number().int().min(0).optional().describe('Most characters of text to return')
			}
		},
		async (args) => {
			const read = await readAttachment(db, actor, storage(), args.id, args);
			const attachment = attachmentJson(read.attachment);
			const line = describeAttachment(attachment);
			switch (read.kind) {
				case 'image':
					return {
						...reply({ attachment, download: download(read.download) }, `Image ${line}`),
						blocks: [{ type: 'image', data: read.data.toString('base64'), mimeType: read.mime }]
					};
				case 'text':
					return reply(
						{
							attachment,
							download: download(read.download),
							text: read.text,
							offset: read.offset,
							total: read.total
						},
						`Text ${line}, characters ${read.offset} to ${read.offset + read.text.length} of ${read.total}`
					);
				case 'file':
					return reply({ attachment, download: download(read.download) }, `File ${line}`);
				case 'url':
					return reply({ attachment }, `URL ${line}`);
			}
		}
	);

	define(
		'remove_attachment',
		{
			kind: 'destroy',
			description: 'Remove an Attachment from its Labour or Scroll, and its file if it has one.',
			input: { id: idField }
		},
		async (args) => {
			const attachment = attachmentJson(await removeAttachment(db, actor, args.id));
			return reply({ attachment }, `Removed ${describeAttachment(attachment)}`);
		}
	);
}
