import { beforeEach, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import type { Db } from '#lib/server/db/client.ts';
import { addComment } from '#lib/server/domain/comments.ts';
import { updateLabour } from '#lib/server/domain/labours.ts';
import type { Actor } from '#lib/server/domain/write.ts';
import { testDb } from '#lib/server/test/db.ts';
import { seedActor, seedLabour, seedRealm, seedUser } from '#lib/server/test/fixtures.ts';
import { appraise, readAppraisal } from '../agent/appraisals.ts';
import {
	defineAttribute,
	readAttributes,
	setValues,
	type AttributeView
} from '../agent/attributes.ts';
import { readSentiment } from '../agent/sentiment.ts';
import { defineSkill } from '../agent/skills.ts';
import {
	appraiseLabour,
	planAppraisal,
	readRealmContext,
	type AppraisalAnswer,
	type PlanContext
} from './appraise.ts';
import type { Inference, InferenceRequest, InferenceResult } from './inference.ts';

const answer = (patch: Partial<AppraisalAnswer> = {}): AppraisalAnswer => ({
	brief: 'Boss health bar lags behind damage.',
	values: [],
	needs: [],
	links: [],
	refs: [],
	report: { isReport: false, pulses: [] },
	...patch
});

function fake(
	reply: (request: InferenceRequest<z.ZodType>) => AppraisalAnswer | Promise<AppraisalAnswer>
): Inference & { requests: InferenceRequest<z.ZodType>[] } {
	const requests: InferenceRequest<z.ZodType>[] = [];
	return {
		provider: 'fake',
		requests,
		async complete<S extends z.ZodType>(
			request: InferenceRequest<S>
		): Promise<InferenceResult<z.infer<S>>> {
			requests.push(request);
			return {
				value: (await reply(request)) as z.infer<S>,
				model: 'fake-1',
				usage: { inputTokens: 10, outputTokens: 5, cachedTokens: 0 }
			};
		}
	};
}

let db: Db;
let actor: Actor;
let librarian: Actor;
let realm: { id: number; key: string; name: string };

beforeEach(async () => {
	db = await testDb();
	actor = await seedActor(db);
	librarian = { id: await seedUser(db, 'librarian') };
	const seeded = await seedRealm(db, 'AM');
	realm = { id: seeded.id, key: 'AM', name: 'Realm AM' };
	await defineAttribute(db, actor, realm.id, {
		key: 'impact',
		kind: 'scale',
		label: 'Impact',
		rubric: '1 cosmetic, 5 blocks play',
		spec: { min: 1, max: 5 }
	});
	await defineAttribute(db, actor, realm.id, {
		key: 'topic',
		kind: 'tags',
		label: 'Topic',
		rubric: 'What it is about',
		spec: {
			members: [
				{ key: 'boss-hp', label: 'Boss HP' },
				{ key: 'loot', label: 'Loot' }
			],
			max: 1
		}
	});
	await defineSkill(db, actor, { key: 'ui', label: 'UI' });
});

describe('planAppraisal', () => {
	let attributes: AttributeView[];
	const base = (): PlanContext => ({
		labourId: 7,
		stamp: 'hash',
		attributes,
		skills: new Set(['ui']),
		candidates: new Map([['AM-2', 2]]),
		heldByPeople: new Set(),
		staleByAgents: new Set(),
		textUrls: ['https://spec.example/a']
	});

	beforeEach(async () => {
		attributes = await readAttributes(db, realm.id);
	});

	it('keeps what is valid for the Realm and names what it drops', () => {
		const plan = planAppraisal(
			answer({
				values: [
					{ key: 'impact', number: 4.4, members: null, text: null },
					{ key: 'topic', number: null, members: ['loot', 'boss-hp', 'music'], text: null },
					{ key: 'mood', number: 1, members: null, text: null }
				],
				needs: [
					{ skill: 'ui', level: 3 },
					{ skill: 'vfx', level: 2 }
				],
				links: [
					{ type: 'duplicates', direction: 'to', labour: 'am-2', note: 'Same bug' },
					{ type: 'blocks', direction: 'from', labour: 'AM-99', note: '' }
				],
				refs: [
					{ href: 'src/boss.ts', label: 'Boss' },
					{ href: 'https://elsewhere.example', label: '' }
				]
			}),
			base()
		);

		expect(plan.item).toEqual({
			labourId: 7,
			brief: 'Boss health bar lags behind damage.',
			refs: [
				{ href: 'https://spec.example/a', label: null },
				{ href: 'src/boss.ts', label: 'Boss' }
			],
			values: { impact: 4, topic: ['boss-hp'] },
			needs: { ui: 3 },
			stamp: 'hash'
		});
		expect(plan.links).toEqual([{ type: 'duplicates', to: 2, note: 'Same bug' }]);
		expect(plan.dropped).toHaveLength(3);
	});

	it('drops an out-of-range scale value', () => {
		const plan = planAppraisal(
			answer({ values: [{ key: 'impact', number: 9, members: null, text: null }] }),
			base()
		);
		expect(plan.item.values).toEqual({});
	});

	it('never touches a value a person set, and clears stale agent values it did not confirm', () => {
		const plan = planAppraisal(
			answer({ values: [{ key: 'impact', number: 2, members: null, text: null }] }),
			{ ...base(), heldByPeople: new Set(['impact']), staleByAgents: new Set(['topic']) }
		);
		expect(plan.item.values).toEqual({ topic: null });
	});

	it('posts Pulses only for a report, one per key, each tied to the Labour', () => {
		const pulses = [
			{ key: 'Topic:Boss-HP', amount: 14, mood: -3, note: 'Players hate it' },
			{ key: 'topic:boss-hp', amount: 1, mood: 0, note: 'again' },
			{ key: 'bad key!', amount: 1, mood: 0, note: '' },
			{ key: 'impact', amount: 0, mood: 0, note: '' }
		];
		expect(planAppraisal(answer({ report: { isReport: false, pulses } }), base()).pulses).toEqual(
			[]
		);
		expect(planAppraisal(answer({ report: { isReport: true, pulses } }), base()).pulses).toEqual([
			{
				key: 'topic:boss-hp',
				amount: 10,
				mood: -1,
				note: 'Players hate it',
				evidence: [{ labour: 7 }],
				ref: 'labour:7'
			}
		]);
	});
});

describe('appraiseLabour', () => {
	it('writes the agent layer, stamps it, and counts a report once however often it is read', async () => {
		const other = await seedLabour(db, { realmId: realm.id, title: 'Boss bar desync' });
		const labour = await seedLabour(db, {
			realmId: realm.id,
			title: 'Boss bar desync after phase two',
			description: 'Players report the boss bar lagging. https://forum.example/t/1'
		});
		const otherKey = `AM-${other.number}`;
		const inference = fake(() =>
			answer({
				values: [{ key: 'impact', number: 3, members: null, text: null }],
				links: [{ type: 'duplicates', direction: 'to', labour: otherKey, note: 'Same' }],
				report: {
					isReport: true,
					pulses: [{ key: 'topic:boss-hp', amount: 2, mood: -0.5, note: 'Bar lags' }]
				}
			})
		);
		const context = await readRealmContext(db, realm);

		const outcome = await appraiseLabour(db, librarian, inference, context, labour.id);
		expect(outcome).toMatchObject({ stamped: true, links: 1, pulses: 1 });

		const layer = await readAppraisal(db, labour.id);
		expect(layer).toMatchObject({
			brief: 'Boss health bar lags behind damage.',
			unappraised: false,
			stale: false,
			refs: [{ href: 'https://forum.example/t/1', label: null }]
		});
		expect(layer.values.map((v) => [v.key, v.value])).toEqual([['impact', 3]]);
		expect(layer.links).toMatchObject([{ type: 'duplicates', from: labour.id, to: other.id }]);

		const prompt = inference.requests[0].prompt;
		expect(prompt).toContain('<candidates>');
		expect(prompt).toContain(otherKey);
		expect(inference.requests[0].system).toContain('1 cosmetic, 5 blocks play');

		await appraiseLabour(db, librarian, inference, context, labour.id);
		const sentiment = await readSentiment(db, realm.id);
		expect(sentiment.keys.map((k) => k.key)).toEqual(['topic:boss-hp']);
		expect(sentiment.keys[0].volume).toBeCloseTo(2, 5);
	});

	it('leaves a Labour edited while the model reads it unstamped', async () => {
		const labour = await seedLabour(db, { realmId: realm.id, title: 'First' });
		const inference = fake(async () => {
			await addComment(db, actor, labour.id, 'More detail');
			return answer();
		});

		const outcome = await appraiseLabour(
			db,
			librarian,
			inference,
			await readRealmContext(db, realm),
			labour.id
		);

		expect(outcome.stamped).toBe(false);
		const layer = await readAppraisal(db, labour.id);
		expect(layer.brief).toBe('Boss health bar lags behind damage.');
		expect(layer.unappraised).toBe(true);
	});

	it('keeps a value a person set and tells the model so', async () => {
		const labour = await seedLabour(db, { realmId: realm.id, title: 'Loot table' });
		await setValues(db, actor, labour.id, { impact: 5 });
		await updateLabour(db, actor, labour.id, { description: 'Rare drops too rare' });
		const inference = fake(() =>
			answer({ values: [{ key: 'impact', number: 1, members: null, text: null }] })
		);

		await appraiseLabour(db, librarian, inference, await readRealmContext(db, realm), labour.id);

		expect((await readAppraisal(db, labour.id)).values.map((v) => v.value)).toEqual([5]);
		expect(inference.requests[0].prompt).toContain('a person (keep it)');
	});

	it('rewrites the Brief and References whoever wrote them', async () => {
		const labour = await seedLabour(db, { realmId: realm.id, description: 'https://a.example' });
		await appraise(db, actor, [{ labourId: labour.id, brief: 'Human brief' }]);

		await appraiseLabour(
			db,
			librarian,
			fake(() => answer()),
			await readRealmContext(db, realm),
			labour.id
		);

		expect(await readAppraisal(db, labour.id)).toMatchObject({
			brief: 'Boss health bar lags behind damage.',
			refs: [{ href: 'https://a.example', label: null }]
		});
	});
});
