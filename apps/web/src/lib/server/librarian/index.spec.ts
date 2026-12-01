import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import type { Db } from '#lib/server/db/client.ts';
import { labours, librarianPasses, users } from '#lib/server/db/schema.ts';
import { canSeeRealm, setAccessEnforced } from '#lib/server/domain/access.ts';
import { createLabour } from '#lib/server/domain/labours.ts';
import type { Actor } from '#lib/server/domain/write.ts';
import { testDb } from '#lib/server/test/db.ts';
import { seedActor, seedLabour, seedRealm, seedUser } from '#lib/server/test/fixtures.ts';
import { readAppraisal } from '../agent/appraisals.ts';
import { defineAttribute, readAttributes, type TagsSpec } from '../agent/attributes.ts';
import { postPulses, readSentiment } from '../agent/sentiment.ts';
import type { AppraisalAnswer } from './appraise.ts';
import {
	InferenceError,
	type Inference,
	type InferenceRequest,
	type InferenceResult
} from './inference.ts';
import { dueRealms, ensureLibrarian, runPass, tick, type LibrarianDeps } from './index.ts';
import type { TendAnswer } from './tend.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const appraisal = (brief = 'A Brief.'): AppraisalAnswer => ({
	brief,
	values: [],
	needs: [],
	links: [],
	refs: [],
	report: { isReport: false, pulses: [] }
});
const noTending: TendAnswer = { filings: [], additions: [], merges: [] };

type Reply = (request: InferenceRequest<z.ZodType>) => unknown;

function fake(reply: Reply = (r) => (r.task === 'appraise' ? appraisal() : noTending)) {
	const requests: InferenceRequest<z.ZodType>[] = [];
	const inference: Inference = {
		provider: 'fake',
		async complete<S extends z.ZodType>(
			request: InferenceRequest<S>
		): Promise<InferenceResult<z.infer<S>>> {
			requests.push(request);
			return {
				value: (await reply(request)) as z.infer<S>,
				model: 'fake-1',
				usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 }
			};
		}
	};
	return { inference, requests };
}

let db: Db;
let actor: Actor;
let clock: Date;
let realm: { id: number; key: string; name: string };

const deps = (inference: Inference | null, patch: Partial<LibrarianDeps['config']> = {}) => ({
	config: { intervalMs: DAY, maxLabours: 100, maxMs: HOUR, idleMemberMs: 90 * DAY, ...patch },
	inference,
	now: () => clock
});

const advance = (ms: number) => {
	clock = new Date(clock.getTime() + ms);
};

beforeEach(async () => {
	db = await testDb();
	actor = await seedActor(db);
	const seeded = await seedRealm(db, 'AM');
	realm = { id: seeded.id, key: 'AM', name: 'Realm AM' };
	clock = new Date(Date.now() + HOUR);
});

describe('ensureLibrarian', () => {
	it('makes the Agent user once and reuses it', async () => {
		const id = await ensureLibrarian(db);
		expect(await ensureLibrarian(db)).toBe(id);
		const row = (await db.select().from(users).where(eq(users.id, id!)))[0];
		expect(row).toMatchObject({ kind: 'agent', username: 'librarian', displayName: 'Librarian' });
	});

	it('stays idle when a person holds the name or the Admin banned it', async () => {
		await seedUser(db, 'librarian');
		expect(await ensureLibrarian(db)).toBeNull();

		await db.update(users).set({ kind: 'agent', bannedAt: new Date() });
		expect(await ensureLibrarian(db)).toBeNull();
	});
});

describe('dueRealms', () => {
	let librarianId: number;

	beforeEach(async () => {
		librarianId = (await ensureLibrarian(db))!;
	});

	const due = async (full = false) =>
		(await dueRealms(db, librarianId, clock, DAY, full)).map((r) => r.key);

	it('lists a Realm never passed, then waits a full interval and for a change', async () => {
		await seedRealm(db, 'BB');
		expect(await due()).toEqual(['AM', 'BB']);

		await runPass(db, deps(null), librarianId, realm);
		expect(await due()).toEqual(['BB']);

		advance(DAY);
		expect(await due()).toEqual(['BB']);
	});

	it('lists a Realm an Event touched since its last pass, once the interval is up', async () => {
		await runPass(db, deps(null), librarianId, realm);
		await seedLabour(db, { realmId: realm.id });
		expect(await due()).toEqual([]);

		advance(DAY);
		expect(await due()).toEqual(['AM']);
	});

	it('ignores Events in other Realms', async () => {
		await runPass(db, deps(null), librarianId, realm);
		const other = await seedRealm(db, 'BB');
		await runPass(db, deps(null), librarianId, { id: other.id, key: 'BB', name: 'B' });
		await seedLabour(db, { realmId: other.id });

		advance(DAY);
		expect(await due()).toEqual(['BB']);
	});

	it("lists a Realm with someone else's new Pulse, but not one with only its own", async () => {
		await runPass(db, deps(null), librarianId, realm);
		await postPulses(db, { id: librarianId }, realm.id, [{ key: 'x', amount: 1, mood: 0 }], clock);
		advance(DAY);
		expect(await due()).toEqual([]);

		await postPulses(db, actor, realm.id, [{ key: 'x', amount: 1, mood: 0 }], clock);
		expect(await due()).toEqual(['AM']);
	});

	it('lists a Realm whose pass left work, or ran without the model now available', async () => {
		await runPass(db, deps(null), librarianId, realm);
		advance(DAY);
		expect(await due(false)).toEqual([]);
		expect(await due(true)).toEqual(['AM']);

		await db.update(librarianPasses).set({ mode: 'full', complete: false });
		expect(await due(true)).toEqual(['AM']);
	});

	it('treats pruned Events past its last pass as a change', async () => {
		await runPass(db, deps(null), librarianId, realm);
		await seedLabour(db, { realmId: (await seedRealm(db, 'BB')).id });
		await db.execute('DELETE FROM sagas_events');
		advance(DAY);
		expect(await due()).toContain('AM');
	});
});

describe('runPass', () => {
	let librarianId: number;

	beforeEach(async () => {
		librarianId = (await ensureLibrarian(db))!;
	});

	it('does only local work without a model', async () => {
		const labour = await seedLabour(db, { realmId: realm.id, description: 'https://a.example/1' });
		await postPulses(db, actor, realm.id, [{ key: 'topic:loots', amount: 1, mood: 0 }]);
		await defineAttribute(db, actor, realm.id, {
			key: 'topic',
			kind: 'tags',
			label: 'Topic',
			rubric: 'About',
			spec: { members: [{ key: 'loot', label: 'Loot' }] }
		});

		const report = await runPass(db, deps(null), librarianId, realm);

		expect(report).toMatchObject({
			mode: 'local',
			complete: true,
			refs: 1,
			refiled: 1,
			appraised: 0
		});
		expect((await readAppraisal(db, labour.id)).refs).toEqual([
			{ href: 'https://a.example/1', label: null }
		]);
		const row = (await db.select().from(librarianPasses))[0];
		expect(row).toMatchObject({ realmId: realm.id, mode: 'local', complete: true, error: null });
	});

	it('appraises every listed Labour with a model and stamps them', async () => {
		const a = await seedLabour(db, { realmId: realm.id, title: 'One' });
		const b = await seedLabour(db, { realmId: realm.id, title: 'Two' });
		const { inference } = fake();

		const report = await runPass(db, deps(inference), librarianId, realm);

		expect(report).toMatchObject({ mode: 'full', complete: true, appraised: 2, stamped: 2 });
		expect((await readAppraisal(db, a.id)).unappraised).toBe(false);
		expect((await readAppraisal(db, b.id)).brief).toBe('A Brief.');
	});

	it('stops at its Labour budget and leaves the rest for the next pass', async () => {
		for (let i = 0; i < 3; i++) await seedLabour(db, { realmId: realm.id, title: `L${i}` });

		const report = await runPass(db, deps(fake().inference, { maxLabours: 2 }), librarianId, realm);

		expect(report).toMatchObject({ complete: false, appraised: 2, waiting: 1 });
	});

	it('stops when the provider fails, and skips a Labour the model cannot answer', async () => {
		const refused = await seedLabour(db, { realmId: realm.id, title: 'Refused' });
		await seedLabour(db, { realmId: realm.id, title: 'Fine' });
		const { inference } = fake((r) => {
			if (r.task === 'tend') return noTending;
			if (r.prompt.startsWith(`Appraise ${refused.key}.`)) {
				throw new InferenceError('declined', false);
			}
			return appraisal();
		});
		const skipped = await runPass(db, deps(inference), librarianId, realm);
		expect(skipped).toMatchObject({ complete: true, appraised: 1, error: null });
		expect(skipped.failed).toEqual([expect.stringContaining('declined')]);

		const down = fake(() => {
			throw new InferenceError('rate limited', true);
		});
		const stopped = await runPass(db, deps(down.inference), librarianId, realm);
		expect(stopped).toMatchObject({ complete: false, appraised: 0, error: 'rate limited' });
	});

	it('leaves a Labour a person just touched for the next pass', async () => {
		const old = await seedLabour(db, { realmId: realm.id, title: 'Old' });
		await db
			.update(labours)
			.set({ updatedAt: new Date(Date.now() - HOUR) })
			.where(eq(labours.id, old.id));
		await seedLabour(db, { realmId: realm.id, title: 'Fresh' });
		clock = new Date();

		const report = await runPass(db, deps(fake().inference), librarianId, realm);

		expect(report).toMatchObject({ complete: false, appraised: 1 });
	});

	it('tends the lists: adds a recurring theme, files into it, and merges', async () => {
		await defineAttribute(db, actor, realm.id, {
			key: 'topic',
			kind: 'tags',
			label: 'Topic',
			rubric: 'About',
			spec: {
				members: [
					{ key: 'loot', label: 'Loot' },
					{ key: 'drops', label: 'Drops' }
				]
			}
		});
		await postPulses(db, actor, realm.id, [
			{ key: 'topic:music', amount: 1, mood: 0, ref: 'a' },
			{ key: 'topic:soundtrack', amount: 1, mood: 0, ref: 'b' },
			{ key: 'topic:music', amount: 1, mood: 0, ref: 'c' },
			{ key: 'topic:one-off', amount: 1, mood: 0, ref: 'd' }
		]);
		const { inference, requests } = fake((r) =>
			r.task === 'appraise'
				? appraisal()
				: {
						filings: [{ rawKey: 'topic:one-off', into: 'topic:nope' }],
						additions: [
							{
								attribute: 'topic',
								key: 'music',
								label: 'Music',
								rubric: 'About the soundtrack',
								rawKeys: ['topic:music', 'topic:soundtrack']
							},
							{
								attribute: 'topic',
								key: 'one-off',
								label: 'One',
								rubric: '',
								rawKeys: ['topic:one-off']
							}
						],
						merges: [{ attribute: 'topic', from: 'drops', into: 'loot' }]
					}
		);

		const report = await runPass(db, deps(inference), librarianId, realm);

		expect(requests.filter((r) => r.task === 'tend')).toHaveLength(1);
		expect(report.tend).toMatchObject({
			filed: 3,
			added: ['topic:music'],
			merged: ['topic:drops>loot']
		});
		expect(report.tend!.dropped).toHaveLength(2);
		const spec = (await readAttributes(db, realm.id))[0].spec as TagsSpec;
		expect(spec.members.map((m) => m.key)).toEqual(['loot', 'music']);
		expect((await readSentiment(db, realm.id)).unfiled.map((u) => u.rawKey)).toEqual([
			'topic:one-off'
		]);
	});

	it('skips tending when nothing is unfiled and no member list moved', async () => {
		const { inference, requests } = fake();
		await runPass(db, deps(inference), librarianId, realm);
		await runPass(db, deps(inference), librarianId, realm);
		expect(requests.filter((r) => r.task === 'tend')).toEqual([]);
	});
});

describe('tick with access enforced', () => {
	beforeEach(() => setAccessEnforced(true));
	afterEach(() => setAccessEnforced(false));

	it('works every Realm without a Membership, and the grant ends with the pass', async () => {
		const labour = await createLabour(db, actor, {
			title: 'Private',
			ownerId: actor.id,
			realmId: realm.id
		});

		const reports = await tick(db, deps(fake().inference));

		expect(reports).toMatchObject([{ realm: 'AM', appraised: 1, stamped: 1 }]);
		expect((await readAppraisal(db, labour.id)).brief).toBe('A Brief.');
		const librarianId = (await ensureLibrarian(db))!;
		expect(await canSeeRealm(db, { id: librarianId }, realm.id)).toBe(false);
	});
});
