import type { RequestEvent } from '@sveltejs/kit';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { seedHuman } from '#lib/server/auth/fixtures.ts';
import type { AuthUser } from '#lib/server/auth/users.ts';
import type { Db } from '#lib/server/db/client.ts';
import { setAccessEnforced } from '#lib/server/domain/access.ts';
import { addUrl, listAttachments } from '#lib/server/domain/attachments.ts';
import { createLabour } from '#lib/server/domain/labours.ts';
import { createRealm } from '#lib/server/domain/realms.ts';
import { testDb } from '#lib/server/test/db.ts';
import { TODO } from '#lib/server/test/fixtures.ts';
import { attachmentActions, labourOwner } from './attachment-actions.ts';

const held = vi.hoisted(() => ({ db: undefined as unknown }));
vi.mock('../db/index.ts', () => ({ getDb: () => held.db }));

let db: Db;
let ada: AuthUser;

function event(key: string, id: number): RequestEvent {
	const body = new FormData();
	body.set('id', String(id));
	return {
		params: { key },
		locals: { user: ada },
		request: new Request('http://sagas.test/', { method: 'POST', body })
	} as unknown as RequestEvent;
}

beforeEach(async () => {
	setAccessEnforced(true);
	db = await testDb();
	held.db = db;
	ada = await seedHuman(db, 'ada');
	const realm = await createRealm(db, ada, { name: 'Amber', key: 'AM', initialState: TODO });
	for (const title of ['First', 'Second']) {
		await createLabour(db, ada, { realmId: realm.id, title, ownerId: ada.id });
	}
});

afterEach(() => setAccessEnforced(false));

describe('removeAttachment page action', () => {
	it('refuses an Attachment held by another page and removes one held by this page', async () => {
		const { id } = await addUrl(db, ada, { on: 'AM-1', url: 'https://example.com' });
		const actions = attachmentActions(labourOwner);

		// An id-only action that skipped the owner check would delete AM-1's Attachment from AM-2's page.
		const refused = await actions.removeAttachment(event('AM-2', id));
		expect(refused).toMatchObject({ status: 404 });
		expect(await listAttachments(db, ada, 'AM-1')).toHaveLength(1);

		const removed = await actions.removeAttachment(event('AM-1', id));
		expect(removed).toMatchObject({ scope: 'attachment' });
		expect(await listAttachments(db, ada, 'AM-1')).toEqual([]);
	});
});
