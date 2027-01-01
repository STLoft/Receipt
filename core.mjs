import { PRICES } from './prices.mjs';

const count = value => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null);
const first = (...values) => values.map(count).find(value => value !== null) ?? null;

// ---- Usage --------------------------------------------------------------------------------
export function readTier(value) {
    const text = String(value || '');
    if (/flex|deferred/i.test(text)) return 'flex';
    if (/priority/i.test(text)) return 'priority';
    return 'standard';
}

/** The tier shown on a receipt. Deferred costs the same as Flex but is a service of its own. */
export function tierName(calls) {
    if (calls.every(call => call.tier === 'priority')) return 'PRIORITY';
    if (!calls.every(call => call.tier === 'flex')) return '';
    const deferred = calls.filter(call => /deferred/i.test(call.said || '')).length;
    // Asked for, but Google did not say that it was.
    const sure = calls.some(call => /unconfirmed/i.test(call.said || '')) ? ' 추정' : '';
    return deferred === calls.length ? `DEFERRED${sure}` : deferred ? 'FLEX·DEFERRED' : 'FLEX';
}

// The reply's own text is never searched.
const TEXT_KEYS = new Set(['content', 'parts', 'text', 'delta', 'reasoning_content', 'tool_calls']);

/** Visits every named value of a reply except its text. */
function visit(value, onValue, depth = 0) {
    if (!value || typeof value !== 'object' || depth > 8) return;
    for (const [key, item] of Object.entries(value)) {
        if (!Array.isArray(value)) onValue(key, item);
        if (!TEXT_KEYS.has(key)) visit(item, onValue, depth + 1);
    }
}

/** The tier exactly as the reply names it, or '' when the reply does not say. */
export function tierText(chunks) {
    let tier = '';
    for (const chunk of chunks) {
        if (!chunk || typeof chunk !== 'object') continue;
        tier = chunk.usageMetadata?.trafficType || chunk.usageMetadata?.serviceTier
            || chunk.usage?.extra_properties?.google?.traffic_type || chunk.usage?.service_tier
            || chunk.message?.usage?.service_tier || chunk.service_tier || tier;
    }
    // Some services put it elsewhere.
    if (!tier) visit(chunks, (key, item) => { if (typeof item === 'string' && /^(?:x-gemini-)?(?:service|traffic|usage)?[-_]?(?:tier|type)$/i.test(key) && /^(?:on_demand_?)?(?:flex|deferred|standard|default|priority)?$/i.test(item)) tier = item || tier; });
    return String(tier);
}

/** The Antigravity CLI counts cached tokens apart from input; its local servers use these ports. */
export function cacheIsApart(data) {
    if (data.chat_completion_source !== 'custom') return false;
    try { return ['7860', '7870'].includes(new URL(data.custom_url).port); } catch { return false; }
}

/**
 * Which service a request goes to. The address decides: a Custom connection or a proxy address that
 * is the vendor's own counts as a direct connection; for any other the price is only a comparison.
 */
export function readSource(data) {
    const source = data.chat_completion_source || '';
    const isCustom = source === 'custom';
    const address = isCustom ? data.custom_url : data.reverse_proxy;
    const asked = isCustom && /["']?service_tier["']?\s*:\s*["']?flex\b/i.test(String(data.custom_include_body || '')) ? { asked: 'flex' } : {};
    if (!address && !isCustom) return { api: source, region: data.vertexai_region || '' };
    let url = null;
    try { url = new URL(address); } catch { /* Not a full address. */ }
    const host = url?.hostname ?? '';
    if (host === 'generativelanguage.googleapis.com') return { api: 'makersuite', region: '', ...asked };
    if (/^(?:[a-z0-9-]+-)?aiplatform(?:\.[a-z]+\.rep)?\.googleapis\.com$/.test(host)) {
        const region = /\/locations\/([^/]+)/.exec(url.pathname)?.[1]
            ?? /^([a-z0-9-]+)-aiplatform\./.exec(host)?.[1] ?? data.vertexai_region ?? 'global';
        return { api: 'vertexai', region, ...asked };
    }
    if (host === 'api.openai.com') return { api: 'openai', region: '', ...asked };
    if (host === 'api.anthropic.com') return { api: 'claude', region: '', ...asked };
    return { api: isCustom ? 'custom' : `${source}:proxy`, region: data.vertexai_region || '', ...asked };
}

/**
 * Collects usage from every chunk of one response. Later chunks win field by field.
 * cacheApart: this server is known to leave cached tokens out of its input count.
 */
export function readUsage(chunks, cacheApart = false) {
    const raw = {};
    const tier = tierText(chunks);
    for (const chunk of chunks) {
        if (!chunk || typeof chunk !== 'object') continue;
        for (const usage of [chunk.message?.usage, chunk.response?.usage, chunk.usage, chunk.usageMetadata]) {
            if (!usage || typeof usage !== 'object') continue;
            for (const [key, value] of Object.entries(usage)) if (value !== null && value !== undefined) raw[key] = value;
        }
    }

    if (count(raw.promptTokenCount) !== null) {
        const thinking = count(raw.thoughtsTokenCount) ?? 0;
        const input = raw.promptTokenCount + (count(raw.toolUsePromptTokenCount) ?? 0);
        return {
            input, cached: Math.min(input, count(raw.cachedContentTokenCount) ?? 0), write: 0,
            output: (count(raw.candidatesTokenCount) ?? 0) + thinking, thinking, tier: readTier(tier),
        };
    }

    let output = first(raw.output_tokens, raw.completion_tokens);
    const plain = first(raw.input_tokens, raw.prompt_tokens);
    if (plain === null || output === null) return null;
    const details = raw.prompt_tokens_details || raw.input_tokens_details || {};
    const claudeRead = count(raw.cache_read_input_tokens);
    const claudeWrite = count(raw.cache_creation_input_tokens);
    const told = first(claudeRead, details.cached_tokens, raw.prompt_cache_hit_tokens);
    const cached = told ?? 0;
    const write = first(claudeWrite, details.cache_write_tokens) ?? 0;
    // Claude's 1-hour cache costs more to write than the 5-minute one.
    const write1h = Math.min(write, first(count(raw.cache_creation?.ephemeral_1h_input_tokens), details.cache_write_1h_tokens) ?? 0);
    // Claude reports cached tokens apart from input_tokens; OpenAI-style counts include them.
    const separate = cacheApart || count(raw.prompt_tokens) === null && (claudeRead !== null || claudeWrite !== null);
    const input = separate || cached + write > plain ? plain + cached + write : plain;
    let thinking = first(raw.completion_tokens_details?.reasoning_tokens, raw.output_tokens_details?.reasoning_tokens) ?? 0;
    // Google's OpenAI-style replies count thinking only in the total, but bill it as output.
    const hidden = separate ? 0 : (count(raw.total_tokens) ?? 0) - plain - output;
    if (hidden > 0) {
        output += hidden;
        thinking = Math.max(thinking, hidden);
    }
    // Some servers never mention the cache, which is not the same as a miss.
    return { input, cached, write, ...(write1h > 0 && { write1h }), output, thinking, tier: readTier(tier), ...(told === null || told === undefined ? { cacheUntold: true } : {}) };
}

/** Splits an SSE or JSON body into parsed chunks. */
export function parseChunks(text) {
    const body = String(text || '').trim();
    if (!body) return [];
    if (body[0] === '{' || body[0] === '[') {
        try { return [JSON.parse(body)].flat(); } catch { /* Not one JSON value. */ }
    }
    const chunks = [];
    for (const event of body.split(/\r?\n\r?\n/)) {
        const data = event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trim()).join('\n');
        if (!data || data === '[DONE]') continue;
        try { chunks.push(JSON.parse(data)); } catch { /* Keep-alive or a cut-off event. */ }
    }
    return chunks;
}

// ---- Stream back to a plain reply ---------------------------------------------------------
function geminiReply(chunks) {
    const parts = [];
    let blocked = '';
    for (const chunk of chunks) {
        blocked ||= chunk?.promptFeedback?.blockReason || '';
        for (const part of chunk?.candidates?.[0]?.content?.parts ?? []) {
            const last = parts.at(-1);
            const joinable = last && typeof last.text === 'string' && typeof part.text === 'string'
                && !!last.thought === !!part.thought && !last.thoughtSignature;
            if (joinable) Object.assign(last, part, { text: last.text + part.text });
            else parts.push({ ...part });
        }
    }
    const answer = parts.filter(part => !part.thought);
    const content = answer.filter(part => typeof part.text === 'string').map(part => part.text).join('');
    if (!content && !answer.some(part => part.functionCall || part.inlineData)) {
        const message = blocked
            ? `Google API returned no candidate\nPrompt was blocked due to : ${blocked}`
            : 'Google API Candidate text empty';
        return { error: { message } };
    }
    return { choices: [{ message: { content } }], responseContent: { role: 'model', parts } };
}

function claudeReply(chunks) {
    const content = [];
    const json = [];
    for (const chunk of chunks) {
        const i = chunk.index;
        if (chunk.type === 'content_block_start') content[i] = { ...chunk.content_block };
        if (chunk.type !== 'content_block_delta' || !content[i]) continue;
        const delta = chunk.delta || {};
        if (delta.type === 'text_delta') content[i].text = (content[i].text || '') + delta.text;
        if (delta.type === 'thinking_delta') content[i].thinking = (content[i].thinking || '') + delta.thinking;
        if (delta.type === 'signature_delta') content[i].signature = delta.signature;
        if (delta.type === 'input_json_delta') json[i] = (json[i] || '') + delta.partial_json;
    }
    json.forEach((text, i) => { try { content[i].input = JSON.parse(text); } catch { /* Cut off. */ } });
    const blocks = content.filter(Boolean);
    const text = blocks.filter(block => block.type === 'text').map(block => block.text).join('');
    return { choices: [{ message: { content: text } }], content: blocks };
}

/** Rebuilds the JSON that SillyTavern's server returns when streaming is off. */
export function toPlainReply(chunks, source) {
    if (chunks.length === 1 && chunks[0]?.choices) return chunks[0];
    const failed = chunks.find(chunk => chunk?.error);
    if (failed) return { error: typeof failed.error === 'object' ? failed.error : { message: failed.message || String(failed.error) } };
    if (!chunks.length) return { error: { message: '빈 응답을 받았습니다.' } };
    return source === 'claude' ? claudeReply(chunks) : geminiReply(chunks);
}

// ---- Money --------------------------------------------------------------------------------
// Resellers write 4.6 for 4-6, so both sides use dashes.
const normalize = model => String(model || '').trim().toLowerCase().replace(/^.*\//, '').replaceAll('.', '-');
const VERSION_SUFFIX = /^(\d{3}|\d{2}-\d{2}|\d{2}-\d{4}|\d{8}|\d{4}-\d{2}-\d{2}|latest)$/;
// Added by CLI servers and resellers to choose the reasoning effort; the price stays the same.
const VARIANT = /(?::[a-z0-9-]+|-(?:minimal|low|medium|high|xhigh|max|none|thinking))$/;
const VENDOR = { vertexai: 'google', makersuite: 'google', openai: 'openai', claude: 'anthropic' };

function publishedPrice(id, at) {
    const row = PRICES.find(price => {
        const model = normalize(price.model);
        return (model === id || (id.startsWith(model + '-') && VERSION_SUFFIX.test(id.slice(model.length + 1))))
            && at >= (price.from ?? 0) && at < (price.until ?? Infinity);
    });
    const plain = id.replace(VARIANT, '');
    return row ?? (plain && plain !== id ? publishedPrice(plain, at) : null);
}

/**
 * Google AI Studio never names the tier in OpenAI-style replies. It says it reports a fallback to
 * standard, so a request for Flex with no word about it is counted as Flex and shown as a guess.
 */
export const isFlexGuess = call => call.asked === 'flex' && call.tier !== 'flex' && !call.said && call.api === 'makersuite';
const isFlexCall = call => call.tier === 'flex' || isFlexGuess(call);

/**
 * Prices of one call: the user's own first, then the published price of the model. `converted` means
 * the call did not go straight to the model's vendor, so the amount is a comparison and not a bill.
 */
export function findPrice(call, custom = []) {
    const id = normalize(call.model);
    const own = custom.find(row => normalize(row.model) === id && count(row.input) !== null && count(row.output) !== null);
    if (own) return { input: own.input, cached: count(own.cached) ?? own.input, write: count(own.write) ?? own.input, output: own.output };
    if (call.tier === 'priority') return null;
    const row = publishedPrice(id, call.at || Date.now());
    if (!row) return null;
    const base = row.long && call.input > row.limit ? row.long : row;
    const region = call.api === 'vertexai' && call.region && call.region !== 'global' && !row.flat ? 1.1 : 1;
    const cached = isFlexCall(call) && row.noFlexCache ? base.input : base.cached;
    return {
        input: base.input * region, cached: cached * region, write: (base.write ?? base.input) * region, output: base.output * region,
        ...(row.vendor === 'anthropic' && { write1h: base.input * 2 * region }),
        ...(VENDOR[call.api] !== row.vendor && { converted: true }),
    };
}

/** USD amounts of one or more calls, or null when any price is unknown. */
export function costOf(calls, custom) {
    const sum = { input: 0, output: 0, write: 0, list: 0, afterCache: 0, paid: 0, cacheSaved: 0, converted: false };
    for (const call of calls) {
        const price = findPrice(call, custom);
        if (!price) return null;
        sum.converted ||= !!price.converted;
        const tier = isFlexCall(call) ? 0.5 : 1;
        const input = call.input * price.input / 1e6;
        const output = call.output * price.output / 1e6;
        const hour = price.write1h ? call.write1h || 0 : 0;
        const write = ((call.write - hour) * (price.write - price.input) + hour * ((price.write1h ?? 0) - price.input)) / 1e6;
        const saved = call.cached * (price.input - price.cached) / 1e6;
        sum.input += input;
        sum.output += output;
        sum.write += write;
        sum.list += input + output;
        sum.afterCache += input + output + write - saved;
        sum.paid += (input + output + write - saved) * tier;
        // What the cache alone saved, at the price actually paid.
        sum.cacheSaved += saved * tier;
    }
    return sum;
}

export function totals(calls) {
    const sum = { input: 0, cached: 0, write: 0, output: 0, thinking: 0 };
    for (const call of calls) for (const key of Object.keys(sum)) sum[key] += call[key] || 0;
    return {
        ...sum, fresh: sum.input - sum.cached - sum.write, total: sum.input + sum.output,
        rate: sum.input ? Math.round(sum.cached / sum.input * 100) : 0,
    };
}

// ---- Stored records -----------------------------------------------------------------------
export const time = value => {
    const at = value ? new Date(value).getTime() : NaN;
    return Number.isFinite(at) ? at : null;
};

/** The calls stored for this exact reply. A new swipe starts with a copy of the old swipe's data. */
export function callsOf(record, genStarted) {
    return record?.v === 1 && Array.isArray(record.calls) && record.gen === time(genStarted) ? record.calls : null;
}

/** What this chat has cost so far, unused swipes included. */
export function chatTotal(chat, key, custom) {
    const sum = { paid: 0, replies: 0, unknown: 0, converted: 0 };
    for (const message of chat) {
        if (!message || message.is_user) continue;
        const versions = message.swipe_info?.length
            ? message.swipe_info.map((info, i) => (i === (message.swipe_id ?? 0) ? message : info))
            : [message];
        for (const version of versions) {
            const calls = callsOf(version?.extra?.[key], version?.gen_started);
            if (!calls?.length) continue;
            const cost = costOf(calls, custom);
            if (cost) { sum.paid += cost.paid; sum.replies++; sum.converted += cost.converted ? 1 : 0; } else sum.unknown++;
        }
    }
    return sum;
}

// ---- Colors -------------------------------------------------------------------------------
export function parseColor(text) {
    const value = String(text || '').trim();
    const hex = /^#([0-9a-f]{3,8})$/i.exec(value)?.[1];
    if (hex) {
        const full = hex.length <= 4 ? [...hex].map(c => c + c).join('') : hex;
        const n = [0, 2, 4, 6].map(i => parseInt(full.slice(i, i + 2), 16));
        return { rgb: n.slice(0, 3), a: Number.isNaN(n[3]) ? 1 : n[3] / 255 };
    }
    const n = /^rgba?\(/i.test(value)
        ? value.match(/[\d.]+%?/g)?.map(x => (x.endsWith('%') ? parseFloat(x) / 100 : Number(x)))
        : null;
    return n?.length >= 3 ? { rgb: n.slice(0, 3), a: n[3] ?? 1 } : null;
}

const luminance = rgb => rgb.map(v => v / 255)
    .map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
    .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);

export function contrast(a, b) {
    const [x, y] = [luminance(a), luminance(b)].sort((m, n) => n - m);
    return (x + 0.05) / (y + 0.05);
}

const mix = (a, b, t) => a.map((v, i) => Math.round(v + (b[i] - v) * t));

/** Opaque, readable receipt colors made from the theme's own colors. */
export function palette({ text, accent, papers }) {
    const ink = parseColor(text)?.rgb ?? [220, 220, 210];
    const solid = papers.map(parseColor).filter(color => color && color.a >= 0.2).map(color => color.rgb);
    const base = solid.find(rgb => contrast(rgb, ink) >= 5.5)
        ?? (luminance(ink) > 0.4 ? [28, 28, 32] : [255, 255, 255]);
    let strong = parseColor(accent)?.rgb ?? ink;
    const paper = mix(mix(base, ink, 0.03), strong, 0.05);
    for (let i = 0; i < 20 && contrast(strong, paper) < 4.5; i++) strong = mix(strong, ink, 0.15);
    const css = rgb => `rgb(${rgb.join(', ')})`;
    return {
        paper: css(paper), ink: css(ink), accent: css(strong),
        line: css(mix(paper, strong, 0.45)), soft: css(mix(paper, strong, 0.4)), dim: css(mix(ink, paper, 0.25)),
    };
}
