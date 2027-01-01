import test from 'node:test';
import assert from 'node:assert/strict';
import { cacheIsApart, isFlexGuess, readSource, tierName, tierText, callsOf, chatTotal, contrast, costOf, findPrice, palette, parseChunks, parseColor, readUsage, toPlainReply, totals } from '../core.mjs';

const sse = events => events.map(event => `data: ${JSON.stringify(event)}\r\n\r\n`).join('');
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);
const call = extra => ({ model: 'gemini-4-carbon', api: 'vertexai', region: 'global', tier: 'standard',
    input: 19468, cached: 17421, write: 0, output: 1428, thinking: 0, at: Date.UTC(2026, 11, 30), ...extra });

test('Gemini stream: usage, Flex tier and rebuilt reply', () => {
    const chunks = parseChunks(sse([
        { candidates: [{ content: { parts: [{ text: '생각', thought: true }] } }], usageMetadata: { trafficType: 'ON_DEMAND_FLEX' } },
        { candidates: [{ content: { parts: [{ text: '안녕' }] } }] },
        { candidates: [{ content: { parts: [{ text: '하세요\n\n다음', thoughtSignature: 'sig' }] }, finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 80, candidatesTokenCount: 10, thoughtsTokenCount: 5, trafficType: 'ON_DEMAND_FLEX' } },
    ]));
    assert.deepEqual(readUsage(chunks), { input: 100, cached: 80, write: 0, output: 15, thinking: 5, tier: 'flex' });
    const reply = toPlainReply(chunks, 'vertexai');
    assert.equal(reply.choices[0].message.content, '안녕하세요\n\n다음');
    assert.deepEqual(reply.responseContent.parts, [{ text: '생각', thought: true }, { text: '안녕하세요\n\n다음', thoughtSignature: 'sig' }]);
});

test('Gemini: blocked, empty, and error replies become errors', () => {
    assert.match(toPlainReply([{ promptFeedback: { blockReason: 'SAFETY' } }], 'vertexai').error.message, /SAFETY/);
    assert.ok(toPlainReply([], 'vertexai').error);
    assert.equal(toPlainReply([{ error: { message: 'busy', code: 429 } }], 'vertexai').error.message, 'busy');
});

test('Claude stream: cache tokens are added to the input', () => {
    const chunks = parseChunks([
        { type: 'message_start', message: { usage: { input_tokens: 10, cache_read_input_tokens: 80, cache_creation_input_tokens: 10, output_tokens: 1 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '음' } },
        { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '안' } },
        { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '녕' } },
        { type: 'message_delta', usage: { output_tokens: 7 } },
    ].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
    const usage = readUsage(chunks);
    assert.deepEqual([usage.input, usage.cached, usage.write, usage.output], [100, 80, 10, 7]);
    const reply = toPlainReply(chunks, 'claude');
    assert.equal(reply.choices[0].message.content, '안녕');
    assert.equal(reply.content[0].thinking, '음');
});

test('OpenAI-style usage includes the cached tokens; no usage is not zero', () => {
    const usage = readUsage([{ usage: { prompt_tokens: 100, completion_tokens: 9, prompt_tokens_details: { cached_tokens: 60 } } }]);
    assert.deepEqual([usage.input, usage.cached, usage.output], [100, 60, 9]);
    assert.equal(readUsage(parseChunks(sse([{ choices: [{ delta: { content: 'a' } }] }]) + 'data: [DONE]\n\n')), null);
});

test('The address decides whether a connection counts as Google', () => {
    const custom = (custom_url, body) => readSource({ chat_completion_source: 'custom', custom_url, custom_include_body: body });
    const studio0 = 'https://generativelanguage.googleapis.com/v1beta/openai';
    const vertex = 'https://aiplatform.googleapis.com/v1/projects/p/locations/global/endpoints/openapi';
    assert.deepEqual(custom(studio0, 'service_tier: flex'), { api: 'makersuite', region: '', asked: 'flex' });
    assert.deepEqual(custom(vertex), { api: 'vertexai', region: 'global' });
    assert.deepEqual(custom('https://us-central1-aiplatform.googleapis.com/v1/x'), { api: 'vertexai', region: 'us-central1' });
    assert.equal(custom('https://generativelanguage.googleapis.com.example.com/v1').api, 'custom');
    assert.equal(custom('').api, 'custom');
    const gemini = reverse_proxy => readSource({ chat_completion_source: 'makersuite', reverse_proxy }).api;
    assert.deepEqual([gemini(''), gemini('https://generativelanguage.googleapis.com'), gemini('https://proxy.example.com')],
        ['makersuite', 'makersuite', 'makersuite:proxy']);
    const studio = findPrice(call({ api: 'makersuite', region: '', model: 'gemini-4-hydrogen' }));
    assert.deepEqual([studio.input, studio.cached, studio.output], [1.5, 0.075, 7.5]);
});

test('A tier the reply names is kept apart from one it leaves out', () => {
    const usage = { prompt_tokens: 10, completion_tokens: 5 };
    assert.equal(tierText([{ usage }]), '');
    assert.equal(tierText([{ usage, service_tier: 'standard' }]), 'standard');
    assert.equal(readUsage([{ usage, service_tier: 'flex' }]).tier, 'flex');
    assert.equal(readUsage([{ usage: { ...usage, extra_properties: { google: { traffic_type: 'ON_DEMAND_FLEX' } } } }]).tier, 'flex');
});

test('Models behind CLI servers and resellers use the published price of the model', () => {
    const input = (model, extra) => findPrice(call({ api: 'custom', model, ...extra }))?.input;
    assert.equal(input('gemini-4-hydrogen-low'), 1.5);
    assert.equal(input('gpt-6-luna'), 0.1);
    assert.equal(input('openai/gpt-5.6-terra:thinking'), 2);
    assert.equal(input('gpt-5.5-2026-04-23'), 5);
    assert.equal(input('anthropic/claude-opus-4.6'), 5);
    assert.equal(input('claude-opus-4-5-20251101'), 5);
    assert.equal(input('claude-haiku-5-5', { input: 100001 }), 0.5);
    for (const model of ['gpt-5.5-pro', 'claude-opus-4-9', 'google/gemma-4-31b', 'qwen/qwen3.8-27b', 'zai-org/glm-5.2:thinking']) assert.equal(input(model), undefined);
    const straight = (api, model) => !findPrice(call({ api, model })).converted;
    assert.deepEqual([straight('openai', 'gpt-6-luna'), straight('claude', 'claude-opus-5-6'), straight('vertexai', 'claude-opus-5-6')], [true, true, false]);
});

test('A CLI server that counts the cache apart from input is added up', () => {
    const chunks = [{ usage: { prompt_tokens: 26066, completion_tokens: 466, prompt_tokens_details: { cached_tokens: 14614 } } }];
    assert.equal(readUsage(chunks).input, 26066);
    assert.deepEqual([readUsage(chunks, true).input, readUsage(chunks, true).cached], [40680, 14614]);
    const at = custom_url => cacheIsApart({ chat_completion_source: 'custom', custom_url });
    assert.deepEqual([at('http://127.0.0.1:7860/v1'), at('https://pc.example.ts.net:7870/v1'), at('http://127.0.0.1:7861/v1'), at('')], [true, true, false, false]);
});

test('The tier is found wherever the reply puts it, but never in its text', () => {
    const reply = extra => [{ object: 'chat.completion', choices: [{ message: { role: 'assistant', content: 'flex' }, type: 'text' }], usage: { prompt_tokens: 1, completion_tokens: 1 }, ...extra }];
    assert.equal(tierText(reply()), '');
    assert.equal(tierText(reply({ extra_content: { google: { serviceTier: 'flex' } } })), 'flex');
    assert.equal(tierText(reply({ metadata: { traffic_type: 'ON_DEMAND_FLEX' } })), 'ON_DEMAND_FLEX');
    assert.equal(tierText(reply({ metadata: { service_tier: 'standard' } })), 'standard');
});

test('AI Studio: Flex without a word in the reply is a half-price guess', () => {
    const studio = extra => call({ api: 'makersuite', region: '', asked: 'flex', said: '', ...extra });
    const full = costOf([studio({ asked: undefined })]).paid;
    near(costOf([studio()]).paid, full / 2);
    near(costOf([studio({ said: 'standard' })]).paid, full);
    near(costOf([studio({ api: 'custom' })]).paid, full);
    assert.deepEqual([isFlexGuess(studio()), isFlexGuess(studio({ said: 'standard' })), isFlexGuess(studio({ tier: 'flex' }))], [true, false, false]);
});

test('Thinking counted only in the total is added to the output', () => {
    const usage = total => readUsage([{ usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: total } }]);
    assert.deepEqual([usage(150).output, usage(150).thinking], [50, 30]);
    assert.deepEqual([usage(120).output, usage(undefined).output], [20, 20]);
});

test('Deferred is priced as Flex and shown by its own name', () => {
    const deferred = { tier: 'flex', said: 'ON_DEMAND_DEFERRED' };
    const flex = { tier: 'flex', said: 'ON_DEMAND_FLEX' };
    assert.deepEqual([[deferred], [flex], [{ tier: 'flex' }], [flex, deferred], [deferred, { tier: 'standard' }], [{ tier: 'priority' }]].map(tierName),
        ['DEFERRED', 'FLEX', 'FLEX', 'FLEX·DEFERRED', '', 'PRIORITY']);
    const usage = trafficType => readUsage([{ usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, trafficType } }]).tier;
    assert.equal(usage('ON_DEMAND_DEFERRED'), 'flex');
    assert.equal(usage('ON_DEMAND_DEFERRED_UNCONFIRMED'), 'flex');
    const unsure = { tier: 'flex', said: 'ON_DEMAND_DEFERRED_UNCONFIRMED' };
    assert.deepEqual([tierName([unsure]), tierName([deferred, unsure])], ['DEFERRED 추정', 'DEFERRED 추정']);
    assert.equal(usage('ON_DEMAND'), 'standard');
});

test('Cost matches the published Gemini 4 Carbon price, with Flex and without', () => {
    const plain = costOf([call()]);
    near(plain.paid, (2047 * 4 + 17421 * 0.2 + 1428 * 20) / 1e6);
    near(costOf([call({ tier: 'flex' })]).paid, plain.paid / 2);
    near(plain.list - plain.paid, plain.cacheSaved);
    near(costOf([call({ at: Date.UTC(2026, 10, 30) })]).paid, plain.paid / 2);
    near(costOf([call({ region: 'us-central1' })]).paid, plain.paid * 1.1);
});

test('Long context, unknown and similar model names', () => {
    assert.equal(findPrice(call({ model: 'gemini-3.1-pro-preview', input: 200001 })).input, 4);
    assert.equal(findPrice(call({ model: 'gemini-3.5-flash-lite' })).output, 2.5);
    assert.equal(findPrice(call({ model: 'gemini-3.8-flash-cyber' })), null);
    assert.equal(findPrice(call({ model: 'mystery' })), null);
    assert.equal(findPrice(call({ api: 'vertexai:proxy' })).converted, true);
    assert.equal(findPrice(call()).converted, undefined);
    assert.equal(findPrice(call({ tier: 'priority' })), null);
});

test('Own prices come first and blank cache prices use the input price', () => {
    const own = [{ model: 'Gemini-4-Carbon', input: 1, cached: null, write: null, output: 2 }];
    assert.deepEqual(findPrice(call({ api: 'custom' }), own), { input: 1, cached: 1, write: 1, output: 2 });
    assert.equal(findPrice(call(), [{ model: 'gemini-4-carbon', input: null, output: null }]).input, 4);
});

test('A copied record on a new swipe is ignored, and unused swipes still count', () => {
    const gen = '2026-12-30T01:00:00.000Z';
    const record = { v: 1, gen: Date.parse(gen), calls: [call()] };
    assert.equal(callsOf(record, '2026-12-30T02:00:00.000Z'), null);
    const used = { gen_started: gen, extra: { receipt: record } };
    const chat = [{ is_user: true }, { ...used, swipe_id: 1, swipe_info: [used, used] }];
    const sum = chatTotal(chat, 'receipt');
    assert.equal(sum.replies, 2);
    near(sum.paid, costOf([call()]).paid * 2);
    assert.equal(totals([call()]).rate, 89);
});

test('Theme colors stay readable', () => {
    for (const [text, accent, paper] of [
        ['rgba(220, 220, 210, 1)', 'rgba(225, 138, 36, 1)', 'rgba(60, 60, 60, 0.3)'],
        ['#2a1016', '#ffd6de', 'rgba(0, 0, 0, 0)'],
        ['rgb(30, 30, 30)', 'rgb(240, 240, 240)', 'rgba(0, 0, 0, 0.9)'],
    ]) {
        const colors = palette({ text, accent, papers: [paper] });
        const rgb = name => parseColor(colors[name]).rgb;
        assert.ok(contrast(rgb('ink'), rgb('paper')) >= 4.5);
        assert.ok(contrast(rgb('accent'), rgb('paper')) >= 4.4, JSON.stringify(colors));
    }
});

test('A server that never mentions the cache is told apart from a miss', () => {
    const usage = extra => readUsage([{ usage: { prompt_tokens: 100, completion_tokens: 9, ...extra } }]).cacheUntold;
    assert.equal(usage({}), true);
    assert.equal(usage({ prompt_tokens_details: { cached_tokens: 0 } }), undefined);
    assert.equal(usage({ prompt_tokens_details: { cached_tokens: 60 } }), undefined);
    assert.equal(readUsage([{ usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 1 } }]).cacheUntold, undefined);
});

test('A 1-hour Claude cache write costs twice the input', () => {
    const write = details => {
        const usage = readUsage([{ usage: { prompt_tokens: 1e6, completion_tokens: 0, prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 1e6, ...details } } }]);
        return costOf([{ api: 'custom', model: 'claude-opus-5-5-low', ...usage }]).paid;
    };
    near(write({}), 5);
    near(write({ cache_write_1h_tokens: 1e6 }), 8);
});
