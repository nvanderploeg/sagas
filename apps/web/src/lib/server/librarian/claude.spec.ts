import Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { parseLibrarianConfig } from '../config.ts';
import { createClaude } from './claude.ts';
import { InferenceError } from './inference.ts';

const schema = z.object({ brief: z.string() });

function client(reply: (params: Record<string, unknown>) => unknown) {
	const calls: Record<string, unknown>[] = [];
	const fake = {
		beta: {
			messages: {
				parse: async (params: Record<string, unknown>) => {
					calls.push(params);
					return reply(params);
				}
			}
		}
	} as unknown as Anthropic;
	return { fake, calls };
}

const message = (patch: Record<string, unknown> = {}) => ({
	model: 'claude-haiku-5-5',
	stop_reason: 'end_turn',
	parsed_output: { brief: 'Hi' },
	usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 80 },
	...patch
});

const models = { appraise: 'claude-haiku-5-5', tend: 'claude-sonnet-5-5' };

describe('createClaude', () => {
	it('sends each task to its model, caches the system prompt, and returns the parsed answer', async () => {
		const { fake, calls } = client(() => message());
		const claude = createClaude({ apiKey: 'k', models, client: fake });

		const result = await claude.complete({ task: 'appraise', system: 'S', prompt: 'P', schema });

		expect(result).toEqual({
			value: { brief: 'Hi' },
			model: 'claude-haiku-5-5',
			usage: { inputTokens: 100, outputTokens: 20, cachedTokens: 80 }
		});
		expect(calls[0]).toMatchObject({
			model: 'claude-haiku-5-5',
			system: [{ type: 'text', text: 'S', cache_control: { type: 'ephemeral' } }],
			messages: [{ role: 'user', content: 'P' }],
			output_config: { effort: 'medium' }
		});
		expect(calls[0]).not.toHaveProperty('fallbacks');
	});

	it('asks for the refusal fallback on a model that has one', async () => {
		const { fake, calls } = client(() => message({ model: 'claude-sonnet-5-5' }));
		await createClaude({ apiKey: 'k', models, client: fake }).complete({
			task: 'tend',
			system: 'S',
			prompt: 'P',
			schema
		});
		expect(calls[0]).toMatchObject({
			model: 'claude-sonnet-5-5',
			betas: ['server-side-fallback-2026-07-01'],
			fallbacks: 'default',
			output_config: { effort: 'high' }
		});
	});

	it.each([
		['a refusal', message({ stop_reason: 'refusal' })],
		['a cut-off answer', message({ stop_reason: 'max_tokens' })],
		['an answer that does not parse', message({ parsed_output: null })]
	])('fails without retry on %s', async (_what, reply) => {
		const { fake } = client(() => reply);
		const error = await createClaude({ apiKey: 'k', models, client: fake })
			.complete({ task: 'appraise', system: 'S', prompt: 'P', schema })
			.catch((e: unknown) => e);
		expect(error).toBeInstanceOf(InferenceError);
		expect((error as InferenceError).retryable).toBe(false);
	});

	it('marks a rate limit retryable and a bad request not', async () => {
		const run = async (thrown: Error) => {
			const { fake } = client(() => {
				throw thrown;
			});
			return (await createClaude({ apiKey: 'k', models, client: fake })
				.complete({ task: 'appraise', system: 'S', prompt: 'P', schema })
				.catch((e: unknown) => e)) as InferenceError;
		};
		expect(
			(await run(new Anthropic.RateLimitError(429, {}, 'slow', new Headers()))).retryable
		).toBe(true);
		expect(
			(await run(new Anthropic.BadRequestError(400, {}, 'bad', new Headers()))).retryable
		).toBe(false);
	});
});

describe('parseLibrarianConfig', () => {
	it('runs locally by default, with Haiku and Sonnet once a key is set', () => {
		expect(parseLibrarianConfig({})).toMatchObject({
			enabled: true,
			tickMs: 3_600_000,
			intervalMs: 86_400_000,
			apiKey: null,
			models: { appraise: 'claude-haiku-5-5', tend: 'claude-sonnet-5-5' }
		});
		expect(
			parseLibrarianConfig({
				ANTHROPIC_API_KEY: ' sk ',
				LIBRARIAN_ENABLED: 'false',
				LIBRARIAN_APPRAISE_MODEL: 'claude-sonnet-5-5'
			})
		).toMatchObject({ enabled: false, apiKey: 'sk', models: { appraise: 'claude-sonnet-5-5' } });
	});

	it('refuses a provider it has no connector for', () => {
		expect(() => parseLibrarianConfig({ LIBRARIAN_PROVIDER: 'openai' })).toThrow(/claude/);
	});
});
