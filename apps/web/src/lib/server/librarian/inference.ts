import type { z } from 'zod';

export type Task = 'appraise' | 'tend';

export type InferenceRequest<S extends z.ZodType> = {
	task: Task;
	// Identical across a pass's requests for one Realm, so a provider may cache it.
	system: string;
	prompt: string;
	// The answer's shape. Keep it to what every provider's structured output accepts: objects,
	// arrays, strings, numbers, booleans, enums and nullable fields; check ranges after parsing.
	schema: S;
};

export type Usage = { inputTokens: number; outputTokens: number; cachedTokens: number };

export type InferenceResult<T> = { value: T; usage: Usage; model: string };

// Add a vendor (a local model, OpenAI, Google) by implementing this; nothing else names one.
export interface Inference {
	readonly provider: string;
	complete<S extends z.ZodType>(request: InferenceRequest<S>): Promise<InferenceResult<z.infer<S>>>;
}

// `retryable` false means this request will fail the same way again (a refusal, an answer
// that does not parse); the pass skips the item. True means the provider is unwell; the pass
// stops and leaves the rest for the next one.
export class InferenceError extends Error {
	constructor(
		message: string,
		readonly retryable: boolean
	) {
		super(message);
		this.name = 'InferenceError';
	}
}

export const noUsage = (): Usage => ({ inputTokens: 0, outputTokens: 0, cachedTokens: 0 });

export function addUsage(total: Usage, more: Usage): void {
	total.inputTokens += more.inputTokens;
	total.outputTokens += more.outputTokens;
	total.cachedTokens += more.cachedTokens;
}
