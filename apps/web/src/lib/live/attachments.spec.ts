import { describe, expect, it } from 'vitest';
import { applyToAttachments, type AttachmentJson } from './attachments.ts';
import type { LiveEvent } from './types.ts';

const actor = { id: 1, kind: 'human' as const, username: 'ada', displayName: 'Ada', via: null };

function attachment(id: number, owner: { labourId: number | null; scrollId: number | null }) {
	return {
		id,
		kind: 'url',
		...owner,
		createdById: 1,
		via: null,
		createdAt: new Date(0).toISOString(),
		filename: null,
		mime: null,
		size: null,
		sha256: null,
		sha256Verified: false,
		url: `https://example.test/${id}`,
		title: null
	} satisfies AttachmentJson;
}

const mine = { labourId: 7, scrollId: null };
const elsewhere = { labourId: 8, scrollId: null };

const event = (type: 'attachment.added' | 'attachment.removed', item: AttachmentJson): LiveEvent =>
	({
		seq: 1,
		type,
		actor,
		createdAt: new Date(0).toISOString(),
		data: { attachment: item }
	}) as LiveEvent;

describe('applyToAttachments', () => {
	const owner = { labourId: 7 };

	it('appends an added Attachment', () => {
		const list = [attachment(1, mine)];
		const next = applyToAttachments(list, event('attachment.added', attachment(2, mine)), owner);
		expect(next.map((a) => a.id)).toEqual([1, 2]);
	});

	it('ignores an Attachment it already holds', () => {
		const list = [attachment(1, mine)];
		expect(applyToAttachments(list, event('attachment.added', attachment(1, mine)), owner)).toBe(
			list
		);
	});

	it('removes a removed Attachment', () => {
		const list = [attachment(1, mine), attachment(2, mine)];
		const next = applyToAttachments(list, event('attachment.removed', attachment(1, mine)), owner);
		expect(next.map((a) => a.id)).toEqual([2]);
	});

	it('ignores the removal of an unknown Attachment', () => {
		const list = [attachment(1, mine)];
		expect(applyToAttachments(list, event('attachment.removed', attachment(9, mine)), owner)).toBe(
			list
		);
	});

	it('ignores another owner', () => {
		const list = [attachment(1, mine)];
		expect(
			applyToAttachments(list, event('attachment.added', attachment(2, elsewhere)), owner)
		).toBe(list);
		expect(
			applyToAttachments(list, event('attachment.removed', attachment(1, elsewhere)), owner)
		).toBe(list);
	});

	it('matches a Scroll owner by scrollId', () => {
		const onScroll = { labourId: null, scrollId: 3 };
		const next = applyToAttachments([], event('attachment.added', attachment(1, onScroll)), {
			scrollId: 3
		});
		expect(next.map((a) => a.id)).toEqual([1]);
		expect(
			applyToAttachments([], event('attachment.added', attachment(1, mine)), { scrollId: 3 })
		).toEqual([]);
	});

	it('leaves the list alone for an unrelated Event', () => {
		const list = [attachment(1, mine)];
		const other = {
			seq: 1,
			type: 'quest.deleted',
			actor,
			createdAt: new Date(0).toISOString(),
			data: { id: 0 }
		} as unknown as LiveEvent;
		expect(applyToAttachments(list, other, owner)).toBe(list);
	});
});
