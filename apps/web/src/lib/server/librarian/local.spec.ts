import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '#lib/server/db/client.ts';
import { attributes, librarianMembers, pulses } from '#lib/server/db/schema.ts';
import { addComment } from '#lib/server/domain/comments.ts';
import type { Actor } from '#lib/server/domain/write.ts';
import { testDb } from '#lib/server/test/db.ts';
import { seedActor, seedLabour, seedRealm, seedUser } from '#lib/server/test/fixtures.ts';
import { appraise, readAppraisal } from '../agent/appraisals.ts';
import { defineAttribute, readAttributes, setValues } from '../agent/attributes.ts';
import { postPulses, readSentiment } from '../agent/sentiment.ts';
import {
	mergeRefs,
	refilePulses,
	resolveKey,
	tendMembers,
	textUrls,
	writeTextRefs,
	type Catalog
} from './local.ts';

const DAY = 86_400_000;

describe('textUrls', () => {
	it('finds each http(s) URL once, in order, without trailing punctuation or brackets', () => {
		expect(
			textUrls([
				'See https://a.example/x. Also [docs](https://b.example/doc?q=1), and https://a.example/x!',
				'<https://c.example/path>; ftp://skip.example'
			])
		).toEqual(['https://a.example/x', 'https://b.example/doc?q=1', 'https://c.example/path']);
	});

	it('skips a URL longer than a Reference may be', () => {
		expect(textUrls([`https://a.example/${'x'.repeat(600)}`])).toEqual([]);
	});
});

describe('mergeRefs', () => {
	it('puts text URLs first, keeps other References after them once, and caps at 20', () => {
		const urls = Array.from({ length: 19 }, (_, i) => `https://e.example/${i}`);
		const refs = mergeRefs(urls, [
			{ href: 'https://e.example/0', label: 'dup' },
			{ href: 'src/a.ts', label: null },
			{ href: 'src/b.ts', label: null }
		]);
		expect(refs).toHaveLength(20);
		expect(refs[0]).toEqual({ href: 'https://e.example/0', label: null });
		expect(refs[19]).toEqual({ href: 'src/a.ts', label: null });
	});
});

describe('resolveKey', () => {
	const catalog: Catalog = {
		scale: new Set(['impact']),
		tags: new Map([
			['topic', new Set(['boss-hp', 'loot', 'crash'])],
			['area', new Set(['ui', 'crash'])]
		])
	};

	it.each([
		['impact', 'impact'],
		['topic:loot', 'topic:loot'],
		['boss-hp', 'topic:boss-hp'],
		['topic:loots', 'topic:loot'],
		['area:uis', 'area:ui']
	])('files %s under %s', (raw, key) => {
		expect(resolveKey(raw, catalog)).toBe(key);
	});

	it.each([
		['crash', 'a member of two Attributes'],
		['topic:music', 'an unknown member'],
		['mood', 'an unknown Attribute'],
		['impact:high', 'a member of a scale Attribute']
	])('leaves %s alone: %s', (raw) => {
		expect(resolveKey(raw, catalog)).toBeNull();
	});
});

describe('with a database', () => {
	let db: Db;
	let actor: Actor;
	let librarian: Actor;
	let realmId: number;

	beforeEach(async () => {
		db = await testDb();
		actor = await seedActor(db);
		librarian = { id: await seedUser(db, 'librarian') };
		realmId = (await seedRealm(db, 'AM')).id;
	});

	describe('writeTextRefs', () => {
		it('writes the URLs of the title, description and Comments, and is idempotent', async () => {
			const labour = await seedLabour(db, {
				realmId,
				description: 'Spec at https://spec.example/a'
			});
			await addComment(db, actor, labour.id, 'Repro: https://video.example/1');

			expect(await writeTextRefs(db, librarian, labour.id)).toBe(true);
			expect(await writeTextRefs(db, librarian, labour.id)).toBe(false);

			const appraisal = await readAppraisal(db, labour.id);
			expect(appraisal.refs).toEqual([
				{ href: 'https://spec.example/a', label: null },
				{ href: 'https://video.example/1', label: null }
			]);
			expect(appraisal.unappraised).toBe(true);
		});

		it('leaves References another User set', async () => {
			const labour = await seedLabour(db, { realmId, description: 'https://spec.example/a' });
			await appraise(db, actor, [{ labourId: labour.id, brief: 'Mine' }]);

			expect(await writeTextRefs(db, librarian, labour.id)).toBe(false);
			expect((await readAppraisal(db, labour.id)).refs).toEqual([]);
		});
	});

	describe('refilePulses', () => {
		it('files raw keys that now resolve and leaves the rest unfiled', async () => {
			await postPulses(db, actor, realmId, [
				{ key: 'topic:loots', amount: 1, mood: 0 },
				{ key: 'boss-hp', amount: 1, mood: 0 },
				{ key: 'music', amount: 1, mood: 0 }
			]);
			await defineAttribute(db, actor, realmId, {
				key: 'topic',
				kind: 'tags',
				label: 'Topic',
				rubric: 'What it is about',
				spec: {
					members: [
						{ key: 'loot', label: 'Loot' },
						{ key: 'boss-hp', label: 'Boss HP' }
					]
				}
			});

			expect(await refilePulses(db, librarian, realmId)).toBe(2);
			const sentiment = await readSentiment(db, realmId);
			expect(sentiment.unfiled.map((u) => u.rawKey)).toEqual(['music']);
			expect(sentiment.keys.map((k) => k.key).sort()).toEqual(['topic:boss-hp', 'topic:loot']);
		});
	});

	describe('tendMembers', () => {
		const IDLE = 90 * DAY;
		let topicId: number;

		beforeEach(async () => {
			topicId = (
				await defineAttribute(db, actor, realmId, {
					key: 'topic',
					kind: 'tags',
					label: 'Topic',
					rubric: 'What it is about',
					spec: {
						members: [
							{ key: 'held', label: 'Held' },
							{ key: 'named', label: 'Named' },
							{ key: 'idle', label: 'Idle' }
						]
					}
				})
			).attribute.id;
			const labour = await seedLabour(db, { realmId });
			await setValues(db, actor, labour.id, { topic: ['held'] });
			await postPulses(db, actor, realmId, [{ key: 'topic:named', amount: 1, mood: 0 }]);
		});

		it('gives a member it meets for the first time the full grace', async () => {
			const start = new Date();
			expect(await tendMembers(db, librarian, realmId, start, IDLE)).toEqual([]);
			expect(
				await tendMembers(db, librarian, realmId, new Date(start.getTime() + IDLE - 1), IDLE)
			).toEqual([]);
		});

		it('drops a member unused past the grace, keeps used ones, and does not revise', async () => {
			const start = new Date();
			await tendMembers(db, librarian, realmId, start, IDLE);
			const before = (await readAttributes(db, realmId))[0];

			const later = new Date(start.getTime() + IDLE + 1);
			expect(await tendMembers(db, librarian, realmId, later, IDLE)).toEqual(['topic:idle']);

			const after = (await readAttributes(db, realmId))[0];
			expect((after.spec as { members: { key: string }[] }).members.map((m) => m.key)).toEqual([
				'held',
				'named'
			]);
			expect(after.revisedAt).toEqual(before.revisedAt);
			expect(
				(
					await db
						.select({ member: librarianMembers.member })
						.from(librarianMembers)
						.where(eq(librarianMembers.attributeId, topicId))
				)
					.map((row) => row.member)
					.sort()
			).toEqual(['held', 'named']);
		});

		it('keeps a member a Pulse names, however old the Pulse', async () => {
			const start = new Date();
			await tendMembers(db, librarian, realmId, start, IDLE);
			await db.delete(pulses);
			await postPulses(db, actor, realmId, [{ key: 'topic:idle', amount: 1, mood: 0 }]);

			const later = new Date(start.getTime() + IDLE + 1);
			expect(await tendMembers(db, librarian, realmId, later, IDLE)).toEqual(['topic:named']);
			const spec = (await db.select().from(attributes).where(eq(attributes.id, topicId)))[0].spec;
			expect((spec as { members: { key: string }[] }).members.map((m) => m.key)).toEqual([
				'held',
				'idle'
			]);
		});
	});
});
