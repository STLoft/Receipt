import { cacheIsApart, callsOf, chatTotal, costOf, findPrice, isFlexGuess, palette, parseChunks, readSource, readUsage, tierName, tierText, time, toPlainReply, totals } from './core.mjs';
import { CHECKED } from './prices.mjs';

const VERSION = '0.1.3';
const KEY = 'receipt';
const ROUTE = '/api/backends/chat-completions/generate';
// Answered by the fetch wrapper itself; harmless if the wrapper is not in place.
const PROBE = 'data:,receipt-probe';
const REPLY_TYPES = new Set([undefined, null, 'normal', 'regenerate', 'swipe', 'continue']);
// SillyTavern's server drops the usage of these sources when streaming is off.
const DROPS_USAGE = new Set(['vertexai', 'makersuite', 'claude']);
const DEFAULTS = { enabled: true, view: 'coin', icon: 'stack', show: 'icon', style: 'bill', measure: true, won: 1400, prices: [] };

const ctx = () => globalThis.SillyTavern.getContext();
const opened = new WeakMap();
let expected = null; // The reply request SillyTavern is about to send.
let latest = null; // The last reply request that was sent.
let saveTimer = 0;
let drawTimer = 0;
let paintTimer = 0;

function settings() {
    const all = ctx().extensionSettings;
    all[KEY] = Object.assign({}, DEFAULTS, all[KEY]);
    if (!Array.isArray(all[KEY].prices)) all[KEY].prices = [];
    if (!PAPERS[all[KEY].style]) all[KEY].style = all[KEY].style === 'savings' ? 'ticket' : DEFAULTS.style;
    return all[KEY];
}

// ---- Reading usage ------------------------------------------------------------------------
/** Whether requests still pass through the wrapper, whatever other extensions put around it. */
async function wrapperInPlace() {
    try { return (await globalThis.fetch(PROBE)).headers.get('x-receipt') === '1'; } catch { return false; }
}

async function onSettingsReady(data) {
    expected = null;
    if (!data || !settings().enabled || !REPLY_TYPES.has(data.type)) return;
    // SillyTavern has already decided how it will read this reply, so changing the flag here only
    // changes what the server sends. The fetch wrapper turns it back into a plain reply. It is done
    // on this object, not on the request text, because other extensions compare the two.
    const rebuild = settings().measure && !data.stream && !data.json_schema
        && DROPS_USAGE.has(data.chat_completion_source) && await wrapperInPlace();
    if (rebuild) data.stream = true;
    expected = { data, rebuild };
}

function takeExpected(input, init) {
    if (!expected || typeof init?.body !== 'string') return null;
    if (!String(input?.url ?? input).split('?')[0].endsWith(ROUTE)) return null;
    let body;
    try { body = JSON.parse(init.body); } catch { return null; }
    const { data, rebuild } = expected;
    if (body.type !== data.type || body.model !== data.model || !!body.stream !== !!data.stream
        || body.messages?.length !== data.messages?.length) return null;
    expected = null;
    return {
        rebuild,
        stream: !!data.stream,
        source: data.chat_completion_source,
        at: Date.now(),
        chatId: ctx().chatId,
        cacheApart: cacheIsApart(data),
        usage: null,
        ready: false,
        info: {
            model: data.model || '',
            ...readSource(data),
        },
    };
}

function finish(request, chunks) {
    const usage = readUsage(chunks, request.cacheApart);
    const said = tierText(chunks);
    request.usage = usage && { ...request.info, ...usage, said, at: request.at };
    request.ready = true;
    request.waiting?.();
}

function installFetch() {
    const next = globalThis.fetch;
    const wrapped = async function (input, init) {
        if (input === PROBE) return new Response('', { headers: { 'x-receipt': '1' } });
        const request = takeExpected(input, init);
        if (!request) return next.call(this, input, init);
        latest = request;
        const response = await next.call(this, input, init);
        if (!response.ok) return response;

        if (request.rebuild) {
            const chunks = parseChunks(await response.text());
            finish(request, chunks);
            const headers = new Headers(response.headers);
            headers.set('content-type', 'application/json');
            headers.delete('content-length');
            headers.delete('content-encoding');
            return new Response(JSON.stringify(toPlainReply(chunks, request.source)), { status: 200, headers });
        }

        const reading = response.clone().text()
            .then(text => finish(request, parseChunks(text)), () => finish(request, []));
        if (!request.stream) await reading;
        return response;
    };
    // Another extension looks for its own mark on the outermost wrapper.
    if (next.__sillyRelay) wrapped.__sillyRelay = true;
    globalThis.fetch = wrapped;
}

function attach(message, type, request) {
    const gen = time(message.gen_started);
    // Continuing adds to the same reply, so its calls are added up.
    const previous = type === 'continue' ? message.extra?.[KEY]?.calls ?? [] : [];
    const record = { v: 1, gen, calls: request.usage ? [...previous, request.usage] : previous };
    if (!request.usage) record.missing = true;
    message.extra ??= {};
    message.extra[KEY] = record;
    const info = message.swipe_info?.[message.swipe_id ?? 0];
    if (info && time(info.gen_started) === gen) {
        info.extra ??= {};
        info.extra[KEY] = structuredClone(record);
    }
}

function onReceived(id, type) {
    const message = ctx().chat[id];
    const request = latest;
    const continued = type === 'continue' || /^append/.test(type || '');
    if (!request || !message || message.is_user || !(REPLY_TYPES.has(type) || continued)) return;
    const gen = time(message.gen_started);
    if (gen === null || request.at < gen - 1000) return;
    latest = null;
    const kind = continued ? 'continue' : type;
    if (request.ready) {
        attach(message, kind, request);
        draw();
        return;
    }
    // Streaming: the last bytes can arrive just after SillyTavern finishes the message.
    request.waiting = () => {
        if (ctx().chatId !== request.chatId || !ctx().chat.includes(message) || time(message.gen_started) !== gen) return;
        attach(message, kind, request);
        draw();
        clearTimeout(saveTimer);
        saveTimer = setTimeout(() => { if (ctx().chatId === request.chatId) ctx().saveChat(); }, 600);
    };
}

// ---- Drawing ------------------------------------------------------------------------------
const num = value => Math.round(value).toLocaleString('ko-KR');
const usd = value => `$${value.toFixed(value >= 0.1 ? 2 : value >= 0.001 ? 3 : 5)}`;
const wonRate = () => (Number(settings().won) > 0 ? Number(settings().won) : DEFAULTS.won);

/** Creates an element. Class names get the rcpt- prefix, Font Awesome ones stay as they are. */
function el(tag, className, ...children) {
    const node = document.createElement(tag);
    if (className) node.className = className.split(' ').map(name => (name.startsWith('fa-') ? name : `rcpt-${name}`)).join(' ');
    node.append(...children.filter(child => child !== null && child !== undefined && child !== false && child !== ''));
    return node;
}
const row = (left, right, className = '') => el('div', `row ${className}`.trim(), el('span', '', left), el('span', '', right));

function money(cost) {
    const digits = cost.paid * wonRate() < 10 ? 1 : 0;
    const fix = value => Number(value.toFixed(digits));
    return {
        fix,
        round: usdAmount => fix(usdAmount * wonRate()),
        show: value => `₩${value.toLocaleString('ko-KR', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`,
    };
}

/** Set when Flex was requested but the reply does not confirm it. */
function flexDoubt(calls) {
    const call = calls.findLast(item => item.asked === 'flex' && item.tier !== 'flex');
    if (!call) return null;
    if (isFlexGuess(call)) return { short: 'FLEX 추정', long: 'FLEX 추정 (응답에 표시 없음)' };
    return call.said ? { short: 'FLEX 미적용', long: '일반 (FLEX 미적용)' } : { short: 'FLEX?', long: 'FLEX 요청 · 응답에 표시 없음' };
}

const two = value => String(value).padStart(2, '0');

/** Everything the receipts print, already worded and rounded. */
function facts(message, calls, cost) {
    const sum = totals(calls);
    const from = time(message.gen_started);
    const to = time(message.gen_finished);
    const at = to ?? from;
    const date = new Date(at ?? 0);
    const clock = `${two(date.getHours())}:${two(date.getMinutes())}`;
    const tier = tierName(calls);
    const doubt = flexDoubt(calls);
    const all = {
        sum, tier, doubt, cost,
        date: at ? `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${clock}` : '',
        day: at ? `${date.getMonth() + 1}월 ${date.getDate()}일 ${clock}` : '',
        model: calls.at(-1).model || '모델 정보 없음',
        took: from !== null && to > from ? `${((to - from) / 1000).toFixed(1)}초` : '',
        length: `${num([...String(message.mes || '')].length)}자`,
        untold: calls.some(call => call.cacheUntold),
        cached: `${num(sum.cached)} · ${sum.rate}%`,
        totalName: cost?.converted ? '환산 합계' : '합계',
        total: `${num(sum.total)} tok`,
        cacheOff: 0, flexOff: 0, saved: 0, extra: 0,
    };
    if (!cost) return all;
    const { round, show, fix } = money(cost);
    // Differences of rounded subtotals, so the printed lines always add up.
    const list = round(cost.list);
    const output = round(cost.output);
    const write = round(cost.write);
    const afterCache = round(cost.afterCache);
    const paid = round(cost.paid);
    return Object.assign(all, {
        total: show(paid), list: show(list), input: show(fix(list - output)), output: show(output),
        write: write !== 0 && `${write > 0 ? '+' : '−'}${show(Math.abs(write))}`,
        cacheOff: Math.max(0, fix(list + write - afterCache)), flexOff: Math.max(0, fix(afterCache - paid)),
        saved: Math.max(0, fix(list - paid)), extra: Math.max(0, fix(paid - list)), show,
    });
}

const joined = (...parts) => parts.filter(Boolean).join(' · ');
const line = () => el('div', 'line');
const icon = name => { const node = document.createElement('i'); node.className = `fa-solid fa-${name}`; return node; };
const UNTOLD = '서버가 안 알려줌';

function footer(cost) {
    const lines = [el('div', '', !cost ? '단가를 모르는 모델이라 토큰만 표시'
        : cost.converted ? `공식 단가로 환산 ${usd(cost.paid)} · 실제 청구 아님` : `추정 ${usd(cost.paid)}`)];
    const chat = cost && chatTotal(ctx().chat, KEY, settings().prices);
    if (chat?.replies > 1) {
        const skipped = chat.unknown ? ` (단가 없는 ${num(chat.unknown)}회 제외)` : '';
        const mixed = chat.converted ? (chat.converted === chat.replies ? ' (환산)' : ` (환산 ${num(chat.converted)}회 포함)`) : '';
        lines.push(el('div', '', `이 채팅 누적 ₩${num(chat.paid * wonRate())} · ${num(chat.replies)}회${mixed}${skipped}`));
    }
    return el('div', 'foot dim small', ...lines);
}

/** Tokens beside the name and the list price at the right. Without a price the tokens take the right column. */
const item = (f, name, tokens, price) => row(f.cost ? el('span', '', name, ' ', el('span', 'dim', num(tokens))) : name, f.cost ? price : num(tokens));
/** A part of the line above. It has no price of its own, so its count never sits in the price column. */
const part = (f, name, count) => (f.cost ? row(`${name} ${count}`, '', 'sub') : row(name, count, 'sub'));

/** 기본 */
function billPaper(message, f) {
    return el('div', 'paper bill', el('div', 'title', '메시지 영수증'), f.date && el('div', 'center dim small', f.date), line(),
        item(f, '입력', f.sum.input, f.input),
        f.sum.cached > 0 && part(f, '캐시', f.cached),
        f.untold && row('캐시', UNTOLD, 'sub'),
        f.sum.write > 0 && part(f, '캐시 저장', num(f.sum.write)),
        item(f, '출력', f.sum.output, f.output),
        f.sum.thinking > 0 && part(f, '추론', num(f.sum.thinking)),
        (f.cacheOff > 0 || f.flexOff > 0 || f.write) && el('div', '', line(),
            row('정가', f.list),
            f.write && row('캐시 저장 비용', f.write),
            f.cacheOff > 0 && row('캐시 할인', `−${f.show(f.cacheOff)}`, 'acc'),
            f.flexOff > 0 && row(`${f.tier || 'FLEX'} 반값`, `−${f.show(f.flexOff)}`, 'acc')),
        el('div', 'double'),
        el('div', 'total', el('b', '', f.totalName), el('div', 'big', f.total)), line(),
        el('div', 'center dim small', joined(f.model, f.took, f.length, f.doubt?.long || (f.flexOff > 0 ? '' : f.tier))),
        footer(f.cost));
}

/** 쿠폰 */
function couponPaper(message, f) {
    const coupon = (name, value) => row(el('span', '', icon('ticket'), ' ', name), value, 'acc');
    return el('div', 'paper coupon', el('div', 'title', '메시지 영수증'),
        el('div', 'center dim small', joined(message.name, f.day)), line(),
        item(f, '대화 읽기', f.sum.input, f.input),
        item(f, '답변 쓰기', f.sum.output, f.output),
        f.sum.thinking > 0 && part(f, '추론', num(f.sum.thinking)),
        f.write && row('캐시 저장 비용', f.write),
        f.sum.cached > 0 && coupon(`캐시 쿠폰 ${f.sum.rate}%`, f.cacheOff > 0 ? `−${f.show(f.cacheOff)}` : num(f.sum.cached)),
        f.untold && row('캐시', UNTOLD, 'dim'),
        f.flexOff > 0 && coupon(`${f.tier || 'FLEX'} 반값`, `−${f.show(f.flexOff)}`), line(),
        el('div', 'total', el('div', '', el('div', 'dim small', f.totalName), el('div', 'big', f.total)),
            f.saved > 0 && el('div', 'stamp', icon('heart'), el('b', '', f.show(f.saved)), '절약')), line(),
        el('div', 'center dim small', joined(f.model, f.took, f.length, f.doubt?.long || (f.flexOff > 0 ? '' : f.tier))),
        footer(f.cost));
}

/** 티켓 */
function ticketPaper(message, f) {
    const bar = el('div', 'bar');
    const parts = el('div', 'parts');
    for (const [name, value, color] of [[`캐시 ${f.sum.rate}%`, f.sum.cached, 'c1'], ['캐시 저장', f.sum.write, 'c4'],
        ['새 입력', f.sum.fresh, 'c2'], ['출력', f.sum.output, 'c3']]) {
        if (!value) continue;
        const piece = el('i', color);
        piece.style.flex = String(value);
        bar.append(piece);
        // The output has its own line below the bar.
        if (color !== 'c3') parts.append(el('div', '', el('div', 'small', el('i', `key ${color}`), name), num(value)));
    }
    const tag = f.doubt?.short || f.tier;
    return el('div', 'paper ticket',
        el('div', 'stub', el('div', 'total', el('span', 'dim small', joined('메시지 영수증', f.day)), tag && el('span', 'pill', tag)),
            el('div', 'big', f.total),
            f.saved > 0 && el('div', 'acc small', `정가 ${f.list}에서 ${f.show(f.saved)} 절약`)),
        el('div', 'stub', bar, parts, f.untold && row('캐시', UNTOLD, 'dim small'), line(),
            item(f, el('span', '', el('i', 'key both'), '입력'), f.sum.input, f.input),
            item(f, el('span', '', el('i', 'key c3'), '출력'), f.sum.output, f.output),
            f.sum.thinking > 0 && part(f, '추론', num(f.sum.thinking)),
            f.extra > 0 && row('캐시 저장 비용', `+${f.show(f.extra)}`), line(),
            row(f.model, joined(f.took, f.length), 'dim small'), footer(f.cost)));
}

/** 다이어리 */
function diaryPaper(message, f) {
    const tag = f.doubt?.short || f.tier;
    return el('div', 'paper diary', el('div', 'tape'),
        el('div', 'total top', el('b', 'model', f.model), tag && el('span', 'pill', tag)),
        el('div', 'dim small keep', joined(f.day, f.took, f.length)), line(),
        item(f, '입력', f.sum.input, f.input),
        f.sum.cached > 0 && part(f, '캐시', f.cached),
        f.untold && row('캐시', UNTOLD, 'sub'),
        f.sum.write > 0 && part(f, '캐시 저장', num(f.sum.write)),
        item(f, '출력', f.sum.output, f.output),
        f.sum.thinking > 0 && part(f, '추론', num(f.sum.thinking)),
        f.saved > 0 && row('아낀 금액', `−${f.show(f.saved)}`, 'acc'),
        f.extra > 0 && row('캐시 저장 비용', `+${f.show(f.extra)}`),
        el('div', 'total sum', f.totalName, el('div', 'big', f.total)), footer(f.cost));
}

const PAPERS = { bill: billPaper, coupon: couponPaper, ticket: ticketPaper, diary: diaryPaper };
const paperOf = (message, calls, cost) => PAPERS[settings().style](message, facts(message, calls, cost));

function headline(calls, cost) {
    const price = cost && money(cost);
    return price ? price.show(price.round(cost.paid)) : `${num(totals(calls).total)} tok`;
}

/** Runs the action on a click, Enter or Space, and keeps the message below from reacting. */
function pressable(node, action) {
    node.tabIndex = 0;
    node.setAttribute('role', 'button');
    const press = event => { event.preventDefault(); event.stopPropagation(); action(); };
    node.addEventListener('click', press);
    node.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') press(event); });
}

function build(message, record, calls) {
    const box = document.createElement('div');
    box.className = 'rcpt';
    if (!calls.length) {
        const strip = el('div', 'strip', el('span', 'dim', '사용량 정보 없음'));
        strip.style.cursor = 'default';
        strip.title = '이 연결이 토큰 사용량을 보내주지 않았어요.';
        box.append(strip);
        return box;
    }

    const cost = costOf(calls, settings().prices);
    const paper = () => paperOf(message, calls, cost);
    if (settings().view === 'open') {
        box.append(paper());
        return box;
    }

    const sum = totals(calls);
    const arrow = el('i', 'fa-solid fa-chevron-down');
    const strip = el('div', 'strip',
        cost?.converted && el('span', 'dim', '환산'),
        el('b', '', headline(calls, cost)),
        sum.cached > 0 && el('span', 'acc', `캐시 ${sum.rate}%`),
        tierName(calls) && el('span', 'acc', tierName(calls)),
        flexDoubt(calls) && el('span', 'dim', flexDoubt(calls).short), arrow);
    let sheet = null;
    const show = open => {
        sheet?.remove();
        sheet = open ? paper() : null;
        if (sheet) box.append(sheet);
        arrow.className = `fa-solid fa-chevron-${open ? 'up' : 'down'}`;
        strip.setAttribute('aria-expanded', String(open));
        strip.title = open ? '영수증 접기' : '영수증 펼치기';
        if (open) opened.set(message, record.gen); else opened.delete(message);
    };
    pressable(strip, () => show(!sheet));
    box.append(strip);
    show(opened.get(message) === record.gen);
    return box;
}

// ---- Coin icon and popup ------------------------------------------------------------------
const ICONS = { stack: 'fa-solid fa-coins', won: 'rcpt-won', solid: 'rcpt-won rcpt-filled', receipt: 'fa-solid fa-receipt' };
let popup = null;

function openPopup(coin, content) {
    popup?.remove();
    const box = popup = document.createElement('div');
    box.className = 'rcpt rcpt-pop';
    box.popover = 'auto'; // Closes on Esc or a press outside, and sits above every theme.
    box.owner = coin;
    box.append(content);
    document.body.append(box);
    box.addEventListener('toggle', event => { if (event.newState === 'closed') box.remove(); });
    box.showPopover();
    if (innerWidth <= 600) return; // Centered by the stylesheet.
    const at = coin.getBoundingClientRect();
    const { width, height } = box.getBoundingClientRect();
    const below = at.bottom + height + 8 <= innerHeight || at.top < height + 8;
    const top = below ? at.bottom + 4 : at.top - height - 4;
    Object.assign(box.style, {
        margin: '0',
        left: `${Math.max(8, Math.min(at.left - 12, innerWidth - width - 8))}px`,
        top: `${Math.max(8, Math.min(top, innerHeight - height - 8))}px`,
    });
}

const presses = new WeakMap(); // What a press on each icon does.
let pressedOpen = null; // The icon whose popup was open when the press began.

function buildCoin(message, calls) {
    const { icon, show } = settings();
    const cost = calls.length ? costOf(calls, settings().prices) : null;
    const coin = document.createElement('span');
    coin.className = `rcpt-coin${calls.length ? '' : ' rcpt-none'}`;
    if (show !== 'amount') {
        const face = coin.appendChild(document.createElement('i'));
        face.className = ICONS[icon] || ICONS.stack;
    }
    // Drawn by the stylesheet, because other extensions read the text of the token count around it.
    if (show !== 'icon') coin.dataset.amount = calls.length ? headline(calls, cost) : '₩–';
    coin.title = calls.length ? `영수증 보기 · ${cost?.converted ? '환산 ' : ''}${headline(calls, cost)}` : '사용량 정보 없음';
    coin.setAttribute('aria-label', coin.title);
    coin.setAttribute('role', 'button');
    coin.tabIndex = 0;
    presses.set(coin, () => openPopup(coin, calls.length ? paperOf(message, calls, cost)
        : el('div', 'paper', '이 연결이 토큰 사용량을 보내주지 않았어요.')));
    return coin;
}

/** Handled before anything on the page, since the icon can sit inside a token count that has its own click. */
function onCoinEvent(event) {
    const coin = event.target.closest?.('.rcpt-coin');
    if (!coin || !presses.has(coin)) return;
    const open = popup?.owner === coin && popup.isConnected;
    if (event.type === 'pointerdown') { pressedOpen = open ? coin : null; return; }
    if (event.type === 'keydown' && event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    event.stopImmediatePropagation();
    // The press that closes the popup must not open it again.
    if (open || pressedOpen === coin) popup?.remove(); else presses.get(coin)();
    pressedOpen = null;
}

// Where the icon can go, best first. It goes inside the part, so it takes that text's color and moves with it.
const SPOTS = ['.tokenCounterDisplay', '.ch_name .timestamp', '.mesIDDisplay', '.mes_timer', '.ch_name .name_text'];
const HOSTS = '.tokenCounterDisplay, .timestamp, .mesIDDisplay, .mes_timer, .name_text';
const spots = new Map(); // Measured once for each look of a message header.
const doubts = new Map(); // How often a place away from the token count was measured again.
const overlap = (a, b) => Math.max(b.left - a.right, a.left - b.right, b.top - a.bottom, a.top - b.bottom) < -3;
const hasText = node => !!node?.textContent.trim();

function rectOf(node) {
    const rect = hasText(node) && getComputedStyle(node).visibility !== 'hidden' ? node.getBoundingClientRect() : null;
    return rect?.width && rect.height ? rect : null;
}

/** Whether the icon follows the text on the same line, rather than wrapping below it in a narrow column. */
function besideText(part, coin) {
    const range = document.createRange();
    range.setStart(part, 0);
    range.setEndBefore(coin);
    const line = [...range.getClientRects()].filter(rect => rect.width).at(-1);
    const here = coin.getBoundingClientRect();
    return !!line && here.left >= line.right - 1 && here.top < line.bottom - 2;
}

/** The visible part of the icon. The padding around it only makes it easier to press. */
function inkOf(coin) {
    const box = coin.getBoundingClientRect();
    const css = getComputedStyle(coin);
    const [top, right, bottom, left] = ['Top', 'Right', 'Bottom', 'Left'].map(side => parseFloat(css[`padding${side}`]) || 0);
    return new DOMRect(box.x + left, box.y + top, Math.max(0, box.width - left - right), Math.max(0, box.height - top - bottom));
}

function putCoin(part, coin, beside, left) {
    coin.classList.toggle('rcpt-beside', beside);
    coin.classList.toggle('rcpt-middle', !beside && !left && getComputedStyle(part).textAlign.includes('center'));
    part.append(coin);
}

/** Makes the name label tall enough for a second line, for as long as the icon is there. */
function growLabel(node, coin, label) {
    coin.classList.toggle('rcpt-grown', !!label);
    if (label) node.style.setProperty('--rcpt-label', `${label}px`); else node.style.removeProperty('--rcpt-label');
}

/** The first part that has room for the icon, on its line or on a line below it. */
function findSpot(node, coin) {
    const parts = [...node.querySelectorAll(`${HOSTS}, .mes_buttons, .mes_text`)];
    const collisions = () => {
        const rects = parts.map(rectOf).filter(Boolean);
        return rects.reduce((count, a, i) => count + rects.slice(i + 1).filter(b => overlap(a, b)).length, 0);
    };
    coin.remove();
    growLabel(node, coin, 0);
    const before = collisions();
    const fits = (part, beside, left, grow) => {
        // The empty space of some parts already reaches over this one, which hides nothing.
        const at = rectOf(part);
        const others = parts.filter(other => { const rect = other !== part && rectOf(other); return rect && !overlap(rect, at); });
        const frame = parts.map(rectOf).filter(rect => rect && rect.left < at.left && rect.top < at.top && rect.right > at.right && rect.bottom > at.bottom);
        putCoin(part, coin, beside, left);
        let label = 0;
        if (grow) {
            const name = node.querySelector('.name_text');
            if (!frame.length || !name) { coin.remove(); return false; }
            label = parseFloat(getComputedStyle(name).height) + part.getBoundingClientRect().bottom - at.bottom;
            growLabel(node, coin, label);
            frame.splice(0, frame.length, name.getBoundingClientRect());
        }
        const here = inkOf(coin);
        const inside = part.getBoundingClientRect();
        const cut = getComputedStyle(part).overflow !== 'visible' && (here.right > inside.right + 2 || here.bottom > inside.bottom + 2);
        // Neither pushed onto a new line nor out of a box that held the text.
        const kept = (!beside || grow || Math.abs(inside.top - at.top) < 5)
            && frame.every(rect => here.left >= rect.left - 2 && here.right <= rect.right + 2 && here.bottom <= rect.bottom + 2);
        const good = here.width && kept && !cut && here.right <= innerWidth && collisions() <= before && (!beside || besideText(part, coin))
            && !others.some(other => { const rect = rectOf(other); return rect && overlap(rect, here); });
        coin.remove();
        return good && { label };
    };
    for (const [spot, name] of SPOTS.entries()) {
        const part = node.querySelector(name);
        const at = rectOf(part);
        if (!at) continue;
        // Where the theme stacks the number and the token count, the icon joins the stack.
        const stack = [...node.querySelectorAll('.mesIDDisplay, .mes_timer, .tokenCounterDisplay')].filter(other => {
            const rect = other !== part && rectOf(other);
            return rect && part.matches('.mesIDDisplay, .mes_timer, .tokenCounterDisplay')
                && rect.left < at.right && rect.right > at.left && (rect.bottom <= at.top + 3 || rect.top >= at.bottom - 3);
        });
        const left = stack.some(other => {
            const rect = rectOf(other);
            return Math.abs(rect.left - at.left) < 1.5 && Math.abs(rect.width - at.width) > 3;
        });
        for (const beside of stack.length ? [false, true] : [true, false]) {
            if (fits(part, beside, left)) return { spot, beside, left };
            // A full label under the picture gets one more line, so the icon stays with the token count.
            const grown = beside && name === '.tokenCounterDisplay' && fits(part, true, left, true);
            if (grown) return { spot, beside, left, label: grown.label };
        }
    }
    return { spot: -1, beside: true };
}

function placeCoin(node, coin, look) {
    // Longer numbers may need another place.
    const shown = HOSTS.split(', ').map(name => node.querySelector(name)?.textContent.trim().length || 0).join() + (coin.dataset.amount || '').length;
    // SillyTavern's own switches for these parts are classes such as no-tokenCount.
    const hidden = [...document.body.classList].filter(name => name.startsWith('no-')).join();
    const key = [look, innerWidth, shown, hidden, node.getAttribute('ch_name')].join('|');
    if (coin.isConnected && coin.dataset.spot === key) return;
    if (!spots.has(key)) {
        if (!node.getClientRects().length) return; // Nothing can be measured while the chat is hidden.
        const found = findSpot(node, coin);
        spots.set(key, found);
        // The page may still be settling, or this message may have its buttons open: look again before believing it.
        const tries = (doubts.get(key) || 0) + 1;
        if (found.spot && tries <= 4 && rectOf(node.querySelector(SPOTS[0]))) {
            doubts.set(key, tries);
            setTimeout(() => {
                spots.delete(key);
                for (const other of document.querySelectorAll('.rcpt-coin')) if (other.dataset.spot === key) delete other.dataset.spot;
                draw();
            }, 700 * tries);
        }
    }
    const { spot, beside, left, label } = spots.get(key);
    const part = spot >= 0 && node.querySelector(SPOTS[spot]);
    growLabel(node, coin, label);
    if (part) putCoin(part, coin, beside, left); else node.querySelector('.ch_name .timestamp')?.after(coin);
    coin.dataset.spot = key;
}

function drawNow() {
    drawTimer = 0;
    paint();
    const { enabled, view, icon, show, style, won, prices } = settings();
    const { chat } = ctx();
    const look = JSON.stringify([view, icon, show, style, won, prices]);
    for (const node of document.querySelectorAll('#chat .mes[mesid]')) {
        const message = chat[Number(node.getAttribute('mesid'))];
        const block = node.querySelector(':scope > .mes_block');
        const coin = node.querySelector('.rcpt-coin');
        const old = view === 'coin' ? coin : block?.querySelector(':scope > .rcpt');
        // Left from the other look.
        if (view === 'coin') block?.querySelector(':scope > .rcpt')?.remove(); else coin?.remove();
        const record = message?.extra?.[KEY];
        const calls = enabled && message && !message.is_user ? callsOf(record, message.gen_started) : null;
        if (!block || !calls || (!calls.length && !record.missing)) { old?.remove(); continue; }
        const stamp = [look, record.gen, calls.length, message.swipe_id, String(message.mes).length].join('|');
        if (view === 'coin') {
            const next = old?.dataset.stamp === stamp ? old : buildCoin(message, calls);
            next.dataset.stamp = stamp;
            if (old && old !== next) old.replaceWith(next);
            // The receipt's own look has no say in where the icon goes.
            placeCoin(node, next, `${icon} ${show}`);
            continue;
        }
        if (old?.dataset.stamp === stamp) continue;
        const box = build(message, record, calls);
        // Some themes reorder the parts of a message; stay right below its text.
        const text = block.querySelector(':scope > .mes_text');
        if (text) box.style.order = getComputedStyle(text).order;
        box.dataset.stamp = stamp;
        if (old) old.replaceWith(box); else block.append(box);
    }
}
function draw() { drawTimer ||= setTimeout(drawNow, 50); }

function paint() {
    paintTimer = 0;
    const root = document.documentElement;
    const css = getComputedStyle(root);
    const get = name => css.getPropertyValue(`--SmartTheme${name}`);
    const message = document.querySelector('#chat .mes[is_user="false"] .mes_text');
    const colors = palette({
        // A theme's own CSS may color messages differently from the theme's text color.
        text: message ? getComputedStyle(message).color : get('BodyColor'),
        accent: get('QuoteColor'),
        papers: [get('BotMesBlurTintColor'), get('ChatTintColor'), get('BlurTintColor')],
    });
    for (const [name, value] of Object.entries(colors)) {
        if (root.style.getPropertyValue(`--rcpt-${name}`) !== value) root.style.setProperty(`--rcpt-${name}`, value);
    }
}

function restyle() {
    paint();
    for (const box of document.querySelectorAll('#chat .mes_block > .rcpt')) {
        const text = box.parentElement.querySelector(':scope > .mes_text');
        if (text) box.style.order = getComputedStyle(text).order;
    }
    if (settings().view === 'coin') {
        // The new theme may have room elsewhere.
        spots.clear();
        doubts.clear();
        for (const coin of document.querySelectorAll('.rcpt-coin')) delete coin.dataset.spot;
        draw();
    }
}

// ---- Settings -----------------------------------------------------------------------------
const PANEL = `<div class="inline-drawer">
    <div class="inline-drawer-toggle inline-drawer-header"><b>Receipt</b><div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div></div>
    <div class="inline-drawer-content">
        <label class="checkbox_label"><input type="checkbox" data-key="enabled"><span>답변에 영수증 붙이기</span></label>
        <div class="rcpt-field"><span>평소 모습</span><select class="text_pole" data-key="view" aria-label="평소 모습">
            <option value="coin">동전 아이콘 (누르면 팝업)</option><option value="strip">한 줄 띠지 (누르면 펼침)</option><option value="open">영수증 바로 펼침</option></select></div>
        <div data-coin><div class="rcpt-field"><span>아이콘</span><select class="text_pole" data-key="icon" aria-label="아이콘">
            <option value="stack">동전 더미</option><option value="won">원화 동전</option><option value="solid">꽉 찬 원화 동전</option><option value="receipt">영수증</option></select></div>
        <div class="rcpt-field"><span>표시</span><select class="text_pole" data-key="show" aria-label="표시">
            <option value="icon">아이콘만</option><option value="amount">금액만</option><option value="both">아이콘 + 금액</option></select></div></div>
        <div class="rcpt-field"><span>영수증 모양</span><select class="text_pole" data-key="style" aria-label="영수증 모양">
            <option value="bill">기본</option><option value="coupon">쿠폰</option><option value="ticket">티켓</option><option value="diary">다이어리</option></select></div>
        <div class="rcpt-field"><span>환율 (1달러 = 원)</span><input class="text_pole" type="number" min="1" step="1" data-key="won" aria-label="환율"></div>
        <label class="checkbox_label"><input type="checkbox" data-key="measure"><span>스트리밍을 꺼도 사용량 읽기</span></label>
        <small>Gemini·Vertex·Claude에 필요해요. 안에서만 스트리밍으로 받고 화면에는 한 번에 보여줘요. 답장 오류가 반복되면 꺼 보세요.</small>
        <b>단가 직접 입력</b>
        <small>100만 토큰당 달러예요. Gemini·GPT·Claude는 모델 이름을 보고 공식 단가(${CHECKED} 확인)를 써요. CLI 서버나 다른 업체를 거치면 실제 청구가 아닌 '환산' 금액으로 표시해요. 여기에 적으면 이 값을 먼저 써요. 캐시 칸을 비우면 입력 단가로 계산해요.</small>
        <div data-prices></div>
        <div class="menu_button menu_button_icon" data-add role="button" tabindex="0"><i class="fa-solid fa-plus"></i><span>모델 추가</span></div>
        <small>금액은 추정치예요. 실제 청구액과 다를 수 있어요.</small>
    </div></div>`;
const PRICE_FIELDS = [['input', '입력'], ['cached', '캐시 읽기'], ['write', '캐시 저장'], ['output', '출력']];

function buildSettings() {
    const panel = document.createElement('div');
    panel.id = 'rcpt_settings';
    panel.innerHTML = PANEL;
    (document.querySelector('#extensions_settings2') || document.querySelector('#extensions_settings'))?.append(panel);

    const showCoin = () => { panel.querySelector('[data-coin]').hidden = settings().view !== 'coin'; };
    showCoin();
    const save = () => { ctx().saveSettingsDebounced(); showCoin(); draw(); };
    for (const input of panel.querySelectorAll('[data-key]')) {
        const key = input.dataset.key;
        const checkbox = input.type === 'checkbox';
        if (checkbox) input.checked = settings()[key]; else input.value = settings()[key];
        input.addEventListener('change', () => {
            let value = checkbox ? input.checked : input.value;
            if (key === 'won') input.value = value = Number(value) > 0 ? Number(value) : DEFAULTS.won;
            settings()[key] = value;
            save();
        });
    }

    const list = panel.querySelector('[data-prices]');
    const priceCard = price => {
        const card = document.createElement('div');
        card.className = 'rcpt-price';
        card.innerHTML = `<div class="rcpt-model"><input class="text_pole" type="text" placeholder="모델 이름" aria-label="모델 이름">
            <div class="menu_button fa-solid fa-trash-can" role="button" tabindex="0" title="이 단가 지우기"></div></div>
            ${PRICE_FIELDS.map(([key, name]) => `<label>${name}<input class="text_pole" type="number" min="0" step="any" data-field="${key}"></label>`).join('')}`;
        const model = card.querySelector('[type=text]');
        model.value = price.model || '';
        model.addEventListener('change', () => { price.model = model.value.trim(); save(); });
        for (const input of card.querySelectorAll('[data-field]')) {
            const key = input.dataset.field;
            input.value = price[key] ?? '';
            input.addEventListener('change', () => { price[key] = input.value === '' ? null : Number(input.value); save(); });
        }
        card.querySelector('.fa-trash-can').addEventListener('click', () => {
            settings().prices.splice(settings().prices.indexOf(price), 1);
            render();
            save();
        });
        return card;
    };
    const render = () => list.replaceChildren(...settings().prices.map(priceCard));
    panel.querySelector('[data-add]').addEventListener('click', () => {
        // Start with the newest model in this chat that has no price yet.
        const call = ctx().chat.flatMap(message => message.extra?.[KEY]?.calls ?? []).reverse()
            .find(item => !findPrice(item, settings().prices));
        settings().prices.push({ model: call?.model || '', input: null, cached: null, write: null, output: null });
        render();
        save();
    });
    render();
}

function start() {
    const { eventSource, eventTypes } = ctx();
    // Runs after every other extension has loaded, so that this wrapper goes around theirs.
    installFetch();
    eventSource.on(eventTypes.CHAT_COMPLETION_SETTINGS_READY, onSettingsReady);
    eventSource.makeLast?.(eventTypes.CHAT_COMPLETION_SETTINGS_READY, onSettingsReady);
    eventSource.on(eventTypes.MESSAGE_RECEIVED, onReceived);
    for (const name of ['CHAT_CHANGED', 'CHARACTER_MESSAGE_RENDERED', 'MESSAGE_SWIPED', 'MESSAGE_UPDATED',
        'MESSAGE_DELETED', 'MORE_MESSAGES_LOADED', 'GENERATION_ENDED']) {
        if (eventTypes[name]) eventSource.on(eventTypes[name], draw);
    }
    new MutationObserver(draw).observe(document.querySelector('#chat'), { childList: true });
    // SillyTavern rewrites these texts, and the icon inside them goes with the old text.
    new MutationObserver(changes => {
        if (settings().view === 'coin' && changes.some(change => change.target.matches?.(HOSTS))) draw();
    }).observe(document.querySelector('#chat'), { childList: true, subtree: true });
    let bodyClass = document.body.className;
    new MutationObserver(() => {
        if (bodyClass === (bodyClass = document.body.className)) return;
        if (settings().view === 'coin') draw();
    }).observe(document.body, { attributes: true, attributeFilter: ['class'] });
    for (const name of ['pointerdown', 'click', 'keydown']) addEventListener(name, onCoinEvent, true);
    // Waits a moment so that the new theme's CSS is in place, and orders may have changed with it.
    // Only the variables count as the theme. When a phone keyboard opens or closes, SillyTavern and other extensions also write
    // the page height and a passing position here, and paint() writes its colors: looking for every icon's place again for those takes seconds on a phone.
    const themeOf = () => (document.documentElement.getAttribute('style') || '').split(';').map(part => part.trim())
        .filter(part => part.startsWith('--') && !/^--(?:rcpt-|[\w-]*(?:height|viewport|keyboard))/i.test(part)).join(';');
    let theme = themeOf();
    new MutationObserver(() => {
        if (theme === (theme = themeOf())) return;
        paintTimer ||= setTimeout(restyle, 400);
    }).observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });
    addEventListener('resize', () => { if (settings().view === 'coin') draw(); });
    buildSettings();
    paint();
    draw();
    console.info(`[Receipt] v${VERSION} loaded`);
}

ctx().eventSource.on(ctx().eventTypes.APP_READY, start);
