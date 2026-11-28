import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { seedHuman } from '#lib/server/auth/fixtures.ts';
import type { AuthUser } from '#lib/server/auth/users.ts';
import type { Db } from '#lib/server/db/client.ts';
import { setAccessEnforced } from '#lib/server/domain/access.ts';
import { createLabour, readLabour } from '#lib/server/domain/labours.ts';
import { acceptOffer, offerMembership } from '#lib/server/domain/memberships.ts';
import { createRealm, readRealm } from '#lib/server/domain/realms.ts';
import { testDb } from '#lib/server/test/db.ts';
import { TODO } from '#lib/server/test/fixtures.ts';
import { actions } from './+page.server.ts';
import type { Actions } from './$types';

type Event = Parameters<NonNullable<Actions['createChild']>>[0];

const held = vi.hoisted(() => ({ db: undefined as unknown }));
vi.mock('#lib/server/db/index.ts', () => ({ getDb: () => held.db }));

let db: Db;
let ada: AuthUser;
let bob: AuthUser;
let realmId: number;
let parentId: number;
let siblingId: number;

function event(user: AuthUser, fields: Record<string, string>): Event {
	const body = new FormData();
	for (const [name, value] of Object.entries(fields)) body.set(name, value);
	return {
		params: { key: 'AM-1' },
		locals: { user },
		request: new Request('http://sagas.test/', { method: 'POST', body })
	} as unknown as Event;
}

const createChild = (user: AuthUser, title: string) =>
	actions.createChild!(event(user, { labourId: String(parentId), title }));

beforeEach(async () => {
	setAccessEnforced(true);
	db = await testDb();
	held.db = db;
	ada = await seedHuman(db, 'ada');
	bob = await seedHuman(db, 'bob');
	const realm = await createRealm(db, ada, { name: 'Amber', key: 'AM', initialState: TODO });
	realmId = realm.id;
	parentId = (await createLabour(db, ada, { realmId, title: 'Parent', ownerId: ada.id })).id;
	siblingId = (await createLabour(db, ada, { realmId, title: 'Sibling', ownerId: ada.id })).id;
	await offerMembership(db, ada, realmId, bob.id, 'viewer');
	await acceptOffer(db, bob, realmId);
});

afterEach(() => setAccessEnforced(false));

describe('createChild page action', () => {
	it('lets an editor create a Child at the bottom of the Initial State', async () => {
		const result = (await createChild(ada, 'Child one')) as {
			child: { id: number };
			scope: string;
		};
		expect(result.scope).toBe('createChild');

		const child = await readLabour(db, result.child.id);
		const initial = (await readRealm(db, realmId)).initialStateId;
		expect(child).toMatchObject({
			title: 'Child one',
			parentId,
			realmId,
			stateId: initial,
			ownerId: ada.id
		});
		const sibling = await readLabour(db, siblingId);
		expect(child.stateId).toBe(sibling.stateId);
		expect(child.rank > sibling.rank).toBe(true);
	});

	it('refuses a viewer and creates nothing', async () => {
		const result = await createChild(bob, 'Sneaky');
		expect(result).toMatchObject({ status: 403 });
		const child = await db.query.labours.findFirst({
			where: (l, { eq }) => eq(l.title, 'Sneaky')
		});
		expect(child).toBeUndefined();
	});

	it('refuses an empty title', async () => {
		expect(await createChild(ada, '   ')).toMatchObject({ status: 400 });
		const children = await db.query.labours.findMany({
			where: (l, { eq }) => eq(l.parentId, parentId)
		});
		expect(children).toEqual([]);
	});
});
