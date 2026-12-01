import { beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '#lib/server/db/client.ts';
import { DomainError } from '#lib/server/domain/errors.ts';
import type { Actor } from '#lib/server/domain/write.ts';
import { testDb } from '#lib/server/test/db.ts';
import { seedActor, seedLabour, seedRealm } from '#lib/server/test/fixtures.ts';
import {
	defineAttribute,
	dropUnusedMembers,
	mergeMember,
	readAttributes,
	readRealmAgent,
	readValues,
	setValues,
	type TagsSpec
} from './attributes.ts';
import { postPulses, readSentiment } from './sentiment.ts';

const NOW = new Date('2026-06-15T12:00:00.000Z');
const LATER = new Date('2026-06-20T12:00:00.000Z');

let db: Db;
let actor: Actor;
let realmId: number;

const members = async () =>
	((await readAttributes(db, realmId))[0].spec as TagsSpec).members.map((m) => m.key);

beforeEach(async () => {
	db = await testDb();
	actor = await seedActor(db);
	realmId = (await seedRealm(db, 'AM')).id;
	await defineAttribute(
		db,
		actor,
		realmId,
		{
			key: 'topic',
			kind: 'tags',
			label: 'Topic',
			rubric: 'What it is about',
			spec: {
				members: [
					{ key: 'loot', label: 'Loot' },
					{ key: 'drops', label: 'Drops' },
					{ key: 'ui', label: 'UI' }
				]
			}
		},
		NOW
	);
});

describe('mergeMember', () => {
	it('rewrites values, moves Pulses and drops the member without a revision', async () => {
		const both = await seedLabour(db, { realmId });
		const one = await seedLabour(db, { realmId });
		await setValues(db, actor, both.id, { topic: ['drops', 'loot'] }, NOW);
		await setValues(db, actor, one.id, { topic: ['drops', 'ui'] }, NOW);
		await postPulses(db, actor, realmId, [{ key: 'topic:drops', amount: 2, mood: -1 }], NOW);
		const before = (await readAttributes(db, realmId))[0];
		const version = (await readRealmAgent(db, realmId)).version;

		const result = await mergeMember(
			db,
			actor,
			realmId,
			{ key: 'topic', from: 'drops', into: 'loot' },
			LATER
		);

		expect(result).toMatchObject({ values: 2, pulses: 1, version: version + 1 });
		expect(await members()).toEqual(['loot', 'ui']);
		const [bothValue] = await readValues(db, both.id);
		expect(bothValue).toMatchObject({ value: ['loot'], setAt: NOW, stale: false });
		expect((await readValues(db, one.id))[0].value).toEqual(['loot', 'ui']);
		expect((await readSentiment(db, realmId, { now: LATER })).keys.map((k) => k.key)).toEqual([
			'topic:loot'
		]);
		expect((await readAttributes(db, realmId))[0].revisedAt).toEqual(before.revisedAt);
	});

	it('refuses an unknown member and a merge into itself', async () => {
		const refused = async (input: { from: string; into: string }) => {
			try {
				await mergeMember(db, actor, realmId, { key: 'topic', ...input });
			} catch (error) {
				return error instanceof DomainError;
			}
			return false;
		};
		expect(await refused({ from: 'music', into: 'loot' })).toBe(true);
		expect(await refused({ from: 'loot', into: 'loot' })).toBe(true);
		expect(await members()).toEqual(['loot', 'drops', 'ui']);
	});
});

describe('dropUnusedMembers', () => {
	it('drops only members nothing holds or names, without a revision', async () => {
		const labour = await seedLabour(db, { realmId });
		await setValues(db, actor, labour.id, { topic: ['loot'] }, NOW);
		await postPulses(db, actor, realmId, [{ key: 'topic:ui', amount: 1, mood: 0 }], NOW);
		const before = (await readAttributes(db, realmId))[0];

		expect(
			await dropUnusedMembers(
				db,
				actor,
				realmId,
				{ key: 'topic', members: ['loot', 'drops', 'ui'] },
				LATER
			)
		).toEqual(['drops']);
		expect(await members()).toEqual(['loot', 'ui']);
		expect((await readAttributes(db, realmId))[0].revisedAt).toEqual(before.revisedAt);
	});

	it('never empties the list', async () => {
		expect(
			await dropUnusedMembers(db, actor, realmId, {
				key: 'topic',
				members: ['loot', 'drops', 'ui']
			})
		).toEqual([]);
		expect(await members()).toEqual(['loot', 'drops', 'ui']);
	});
});
