import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import type { z } from 'zod';
import {
	InferenceError,
	type Inference,
	type InferenceRequest,
	type InferenceResult,
	type Task
} from './inference.ts';

export type ClaudeConfig = {
	apiKey: string;
	models: Record<Task, string>;
	client?: Anthropic;
};

const EFFORT: Record<Task, 'low' | 'medium' | 'high'> = { appraise: 'medium', tend: 'high' };
const MAX_TOKENS = 16_000;

// Models that take the server-side refusal fallback; Haiku has none.
const FALLBACK_MODELS = new Set([
	'claude-sonnet-5-5',
	'claude-opus-5-5',
	'claude-opus-5',
	'claude-fable-5-2',
	'claude-fable-5-1'
]);

export function createClaude(config: ClaudeConfig): Inference {
	const client = config.client ?? new Anthropic({ apiKey: config.apiKey });
	return {
		provider: 'claude',
		async complete<S extends z.ZodType>(
			request: InferenceRequest<S>
		): Promise<InferenceResult<z.infer<S>>> {
			const model = config.models[request.task];
			const fallback = FALLBACK_MODELS.has(model);
			let message;
			try {
				message = await client.beta.messages.parse({
					model,
					max_tokens: MAX_TOKENS,
					...(fallback
						? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const }
						: {}),
					system: [{ type: 'text', text: request.system, cache_control: { type: 'ephemeral' } }],
					messages: [{ role: 'user', content: request.prompt }],
					output_config: {
						format: betaZodOutputFormat(request.schema),
						effort: EFFORT[request.task]
					}
				});
			} catch (error) {
				throw classify(error);
			}
			if (message.stop_reason === 'refusal') {
				throw new InferenceError(`${model} declined the request`, false);
			}
			if (message.stop_reason === 'max_tokens') {
				throw new InferenceError(`${model} ran out of output tokens`, false);
			}
			if (message.parsed_output === null || message.parsed_output === undefined) {
				throw new InferenceError(`${model} gave an answer that does not parse`, false);
			}
			return {
				value: message.parsed_output as z.infer<S>,
				model: message.model,
				usage: {
					inputTokens: message.usage.input_tokens,
					outputTokens: message.usage.output_tokens,
					cachedTokens: message.usage.cache_read_input_tokens ?? 0
				}
			};
		}
	};
}

function classify(error: unknown): InferenceError {
	if (error instanceof Anthropic.BadRequestError) {
		return new InferenceError(`Claude refused the request: ${error.message}`, false);
	}
	if (error instanceof Anthropic.AuthenticationError) {
		return new InferenceError('Claude rejected the API key', true);
	}
	if (error instanceof Anthropic.PermissionDeniedError) {
		return new InferenceError(`Claude denied access: ${error.message}`, true);
	}
	if (error instanceof Anthropic.RateLimitError) {
		return new InferenceError('Claude is rate limiting the Librarian', true);
	}
	if (error instanceof Anthropic.APIError) {
		return new InferenceError(`Claude failed: ${error.message}`, true);
	}
	if (error instanceof Error && error.name === 'SyntaxError') {
		return new InferenceError(`Claude gave an answer that does not parse: ${error.message}`, false);
	}
	return new InferenceError(error instanceof Error ? error.message : String(error), true);
}
