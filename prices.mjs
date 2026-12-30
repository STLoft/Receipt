// USD per 1M tokens, standard tier, before promotional credits. Sources:
// Google     https://cloud.google.com/model-garden/pricing (global endpoint)
// OpenAI     https://developers.openai.com/api/docs/pricing
// Anthropic  https://platform.claude.com/docs/en/about-claude/pricing
export const CHECKED = '2026-12-30';
const DEC_1 = Date.UTC(2026, 11, 1);

// Flex is half of every price below. Options:
// long: prices for requests above `limit` input tokens. write: cache write price.
// noFlexCache: the page lists no Flex cache price, so cached tokens count at the Flex input price.
// flat: same price in every region.
const google = (model, input, cached, output, extra = {}) =>
    ({ vendor: 'google', model, input, cached, output, limit: 200000, ...extra });

/** GPT: long requests cost twice the input and 1.5 times the output. */
const gpt = (model, input, cached, output, { write = 1.25, long = true } = {}) => ({
    vendor: 'openai', model, input, cached, output, write: input * write, limit: 272000,
    ...(long && { long: { input: input * 2, cached: cached * 2, output: output * 1.5, write: input * 2 * write } }),
});

/** Claude: writing to the 5-minute cache costs 1.25 times the input. */
const claude = (model, input, cached, output, extra = {}) =>
    ({ vendor: 'anthropic', model, input, cached, output, write: input * 1.25, ...extra });

export const PRICES = [
    google('gemini-4-neon', 3, 0.15, 15),
    google('gemini-4-hydrogen', 1.5, 0.075, 7.5),
    google('gemini-helium', 1.5, 0.075, 7.5),
    google('gemini-titanium', 6, 0.3, 30),
    google('gemini-4-carbon', 2, 0.1, 10, { until: DEC_1 }),
    google('gemini-4-carbon', 4, 0.2, 20, { from: DEC_1 }),
    google('gemini-4-argon', 2, 0.1, 10, { until: DEC_1 }),
    google('gemini-4-argon', 4, 0.2, 20, { from: DEC_1 }),
    google('gemini-3.8-flash', 1.5, 0.15, 7.5),
    google('gemini-3.7-flash', 1.5, 0.15, 7.5),
    google('gemini-3.6-flash', 1.5, 0.15, 7.5),
    google('gemini-3.5-flash', 1.5, 0.15, 9),
    google('gemini-3.5-flash-lite', 0.3, 0.03, 2.5),
    google('gemini-3.1-flash-lite', 0.25, 0.025, 1.5),
    google('gemini-3.1-pro-preview', 2, 0.2, 12, { long: { input: 4, cached: 0.4, output: 18 }, noFlexCache: true }),
    google('gemini-2.5-pro', 1.25, 0.125, 10, { long: { input: 2.5, cached: 0.25, output: 15 }, noFlexCache: true, flat: true }),
    google('gemini-2.5-flash', 0.3, 0.03, 2.5, { noFlexCache: true, flat: true }),
    google('gemini-2.5-flash-lite', 0.1, 0.01, 0.4, { noFlexCache: true, flat: true }),

    gpt('gpt-6.3-astra', 8, 0.4, 40),
    gpt('gpt-6.2-astra', 8, 0.4, 40),
    gpt('gpt-6.2-sol', 2, 0.1, 10),
    gpt('gpt-6.1-sol', 2, 0.1, 10),
    gpt('gpt-6.1-terra', 1, 0.05, 5),
    gpt('gpt-6-astra', 10, 1, 50),
    gpt('gpt-6-sol', 2, 0.2, 10),
    gpt('gpt-6-luna', 0.1, 0.01, 0.5),
    gpt('gpt-5.6-sol', 5, 0.5, 30),
    gpt('gpt-5.6-terra', 2, 0.2, 12),
    gpt('gpt-5.6-luna', 0.2, 0.02, 1.2),
    gpt('gpt-5.5', 5, 0.5, 30, { write: 1 }),
    gpt('gpt-5.4', 2.5, 0.25, 15, { write: 1 }),
    gpt('gpt-5.4-mini', 0.75, 0.075, 4.5, { write: 1, long: false }),
    gpt('gpt-5.4-nano', 0.2, 0.02, 1.25, { write: 1, long: false }),
    gpt('gpt-5.3-codex', 1.75, 0.175, 14, { write: 1, long: false }),
    gpt('gpt-5.2', 1.75, 0.175, 14, { write: 1, long: false }),
    gpt('gpt-5.1', 1.25, 0.125, 10, { write: 1, long: false }),
    gpt('gpt-4.1', 2, 0.5, 8, { write: 1, long: false }),
    gpt('gpt-4.1-mini', 0.4, 0.1, 1.6, { write: 1, long: false }),
    gpt('gpt-4o', 2.5, 1.25, 10, { write: 1, long: false }),
    gpt('gpt-4o-mini', 0.15, 0.075, 0.6, { write: 1, long: false }),

    claude('claude-fable-5-2', 8, 0.2, 40),
    claude('claude-fable-5-1', 10, 0.25, 50),
    claude('claude-fable-5', 10, 1, 50),
    claude('claude-opus-5-6', 4, 0.2, 20),
    claude('claude-opus-5-5', 4, 0.2, 20),
    claude('claude-opus-5', 5, 0.5, 25),
    claude('claude-opus-4-8', 5, 0.5, 25),
    claude('claude-opus-4-7', 5, 0.5, 25),
    claude('claude-opus-4-6', 5, 0.5, 25),
    claude('claude-opus-4-5', 5, 0.5, 25),
    claude('claude-opus-4-1', 15, 1.5, 75),
    claude('claude-opus-4', 15, 1.5, 75),
    claude('claude-sonnet-5-6', 2, 0.1, 10),
    claude('claude-sonnet-5-5', 2, 0.1, 10),
    claude('claude-sonnet-5', 2, 0.2, 10),
    claude('claude-sonnet-4-6', 3, 0.3, 15),
    claude('claude-sonnet-4-5', 3, 0.3, 15),
    claude('claude-sonnet-4', 3, 0.3, 15),
    claude('claude-haiku-5-5', 0.1, 0.01, 0.5, { limit: 100000, long: { input: 0.5, cached: 0.05, output: 2.5, write: 0.625 } }),
    claude('claude-haiku-4-5', 1, 0.1, 5),
];
