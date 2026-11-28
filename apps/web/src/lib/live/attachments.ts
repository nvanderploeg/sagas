import type { AttachmentView } from '#lib/server/domain/attachments.ts';
import type { Json, LiveEvent } from './types.ts';

export type AttachmentJson = Json<AttachmentView>;

export type AttachmentOwner = { labourId: number } | { scrollId: number };

const owns = (owner: AttachmentOwner, attachment: AttachmentJson) =>
	'labourId' in owner
		? attachment.labourId === owner.labourId
		: attachment.scrollId === owner.scrollId;

// Keep this idempotent: a load may read newer than its seq.
export function applyToAttachments(
	list: AttachmentJson[],
	event: LiveEvent,
	owner: AttachmentOwner
): AttachmentJson[] {
	if (event.type === 'attachment.added') {
		const { attachment } = event.data;
		if (!owns(owner, attachment) || list.some((a) => a.id === attachment.id)) return list;
		return [...list, attachment];
	}
	if (event.type === 'attachment.removed') {
		const { attachment } = event.data;
		if (!owns(owner, attachment) || !list.some((a) => a.id === attachment.id)) return list;
		return list.filter((a) => a.id !== attachment.id);
	}
	return list;
}
