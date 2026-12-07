// ==UserScript==
// @name         Steam 市场批量改价助手
// @namespace    https://github.com/Marica7731/steam-inventory-bulk-lister
// @version      1.0.1
// @description  筛选自己的 Steam 市场卖单，预览目标价格后逐笔原地改价。
// @license      MIT
// @homepageURL  https://github.com/Marica7731/steam-inventory-bulk-lister
// @match        https://steamcommunity.com/market/activelistings*
// @match        https://steamcommunity.com/market/listings/*
// @updateURL    https://raw.githubusercontent.com/Marica7731/steam-inventory-bulk-lister/main/steam-market-bulk-repricer.user.js
// @downloadURL  https://raw.githubusercontent.com/Marica7731/steam-inventory-bulk-lister/main/steam-market-bulk-repricer.user.js
// @grant        unsafeWindow
// @run-at       document-idle
// ==/UserScript==

(() => {
    'use strict';

    const page = unsafeWindow;
    const itemMatch = location.pathname.match(/^\/market\/listings\/(\d+)\/([^/]+)/);
    const item = itemMatch ? { app: Number(itemMatch[1]), hash: decodeURIComponent(itemMatch[2]) } : null;
    const delayKey = 'steam-market-bulk-repricer-delay';
    const defaultDelay = 1500;
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    const format = amount => (amount / 100).toFixed(2);
    const checkedFlag = value => value === true || value === 1 || value === '1';

    function parsePrice(value) {
        const parts = value.trim().match(/^(\d+)(?:[.,](\d{1,2}))?$/);
        const amount = parts && Number(parts[1]) * 100 + Number((parts[2] || '').padEnd(2, '0'));
        if (!Number.isSafeInteger(amount) || amount < 1 || amount > 2147483647) {
            throw new Error('请输入有效的单件价格，最多两位小数。');
        }
        return amount;
    }

    async function request(url, action, args = [], write = false) {
        const target = new URL(url, location.origin);
        const options = {
            credentials: 'same-origin',
            redirect: 'manual',
            signal: AbortSignal.timeout(15000),
            headers: { Accept: 'application/json' }
        };
        if (action) {
            options.headers['x-valve-request-type'] = write ? 'mutationAction' : 'queryAction';
            if (write) {
                options.method = 'POST';
                options.headers['Content-Type'] = 'application/json; charset=utf-8';
                options.body = JSON.stringify({ m: action, mp: args });
            } else {
                target.searchParams.set('q', action);
                target.searchParams.set('qp', JSON.stringify(args));
            }
        }

        const response = await page.fetch(target.href, options).catch(() => {
            throw new Error(write ? '连接中断或超时，本笔结果待核对。' : '读取 Steam 数据失败或超时。');
        });
        if (response.type === 'opaqueredirect' || response.status === 401 || response.status === 403) {
            throw new Error('Steam 登录状态或市场权限已失效。');
        }
        if (response.status === 429) throw new Error('Steam 限流（429），请稍后刷新再继续。');
        if (!response.ok) {
            throw new Error(write ? 'Steam 返回 HTTP ' + response.status + '，本笔结果待核对。' : 'Steam 返回 HTTP ' + response.status + '。');
        }
        const json = await response.json().catch(() => null);
        const result = action ? json?.data : json;
        if (!result || typeof result !== 'object') {
            throw new Error(write ? 'Steam 返回了无法识别的结果，本笔状态待核对。' : 'Steam 返回了无法识别的读取结果。');
        }
        return result;
    }

    function makePacer(interval) {
        let next = 0;
        return async () => {
            const wait = next - Date.now();
            if (wait > 0) await sleep(wait);
            next = Date.now() + interval;
        };
    }

    function fromListing(entry, description, ownedBy, trustedAccountResponse = false) {
        const listing = entry.listing || entry;
        const asset = listing.asset || entry.asset || {};
        const id = String(listing.listingid || entry.listingid || '');
        const currency = Number(listing.currencyid);
        const app = Number(asset.appid || entry.appid || description?.appid);
        const quantity = Number(asset.amount ?? listing.original_amount_listed ?? 1);
        const seller = Number(listing.original_price_per_unit ?? (quantity === 1 ? listing.original_price ?? listing.price : NaN));
        const fee = Number(listing.fee_per_unit ?? (quantity === 1 ? listing.fee : NaN));
        const owner = listing.steamid_lister == null ? '' : String(listing.steamid_lister);
        if (!/^\d+$/.test(id) || !Number.isSafeInteger(app) || app < 1 ||
            !Number.isSafeInteger(currency) || currency < 1 ||
            !Number.isSafeInteger(quantity) || quantity < 1 ||
            !Number.isSafeInteger(seller) || seller < 1 ||
            (owner ? owner !== ownedBy : !trustedAccountResponse) ||
            (listing.status != null && ![1, 2].includes(Number(listing.status))) ||
            (listing.active != null && !checkedFlag(listing.active))) return null;

        const hash = description?.market_hash_name || asset.market_hash_name ||
            entry.market_hash_name || (item?.app === app ? item?.hash : '');
        return {
            id, app, currency, quantity, seller, hash,
            name: description?.market_name || description?.name || asset.market_name || hash || ('挂单 #' + id),
            buyer: Number.isSafeInteger(fee) && fee >= 0 ? seller + fee : null,
            pending: checkedFlag(listing.has_pending_price_change),
            readyAt: Number(listing.time_can_reprice || 0)
        };
    }

    function readSSR(ssr, owner) {
        const rows = new Map();
        if (!ssr) return rows;
        const decode = value => typeof value === 'string' ? JSON.parse(value) : value;
        const queryData = decode(ssr.renderContext?.queryData);
        const descriptions = new Map();
        for (const query of queryData?.queries || []) {
            const description = query.state?.data;
            if (description?.market_hash_name && description.classid) {
                descriptions.set([description.appid, description.classid, description.instanceid || 0].join('/'), description);
            }
        }
        const visit = (node, scopedItemOrders = false) => {
            if (node == null || typeof node !== 'object') return;
            const listing = node.listing || node;
            if (listing.listingid && listing.currencyid && listing.original_price_per_unit != null) {
                const asset = listing.asset || {};
                const key = [asset.appid || node.appid, asset.classid || node.classid, asset.instanceid || 0].join('/');
                const row = fromListing(node, node.description || descriptions.get(key), owner, scopedItemOrders);
                if (row && !rows.has(row.id)) rows.set(row.id, row);
                return;
            }
            for (const [key, child] of Object.entries(node)) visit(child, scopedItemOrders || (Boolean(item) && key === 'rgSellOrders'));
        };
        for (const value of ssr.loaderData || []) {
            const data = decode(value);
            if (item) visit(data?.myOrders?.rgSellOrders, true);
            else visit(data);
        }
        if (!item) for (const query of queryData?.queries || []) visit(query.state?.data);
        return rows;
    }

    async function loadAccountListings(owner, pace) {
        const rows = new Map();
        for (let start = 0; ;) {
            await pace();
            const data = await request('/market/mylistings?norender=1&start=' + start + '&count=100');
            if (!checkedFlag(data.success)) throw new Error('Steam 未能读取在售挂单。');

            const listingData = data.listings ?? data.listinginfo;
            const total = Number(data.total_count ?? data.num_active_listings);
            const entries = Object.values(listingData || {});
            if (!Number.isSafeInteger(total) || total < 0 || (!listingData && total !== 0)) {
                throw new Error('Steam 的在售挂单数据格式无法识别。');
            }
            if (!entries.length) {
                if (start < total) throw new Error('Steam 返回的在售挂单分页不完整，请刷新后再试。');
                return rows;
            }
            for (const entry of entries) {
                const asset = entry.asset || entry.listing?.asset || {};
                const description = data.assets?.[asset.appid]?.[asset.contextid]?.[asset.id];
                const row = fromListing(entry, description, owner, true);
                if (row) rows.set(row.id, row);
            }
            start += entries.length;
            if (start >= total) return rows;
        }
    }

    function pricing(wallet, fees) {
        const floor = Number(wallet.wallet_market_minimum);
        const step = Number(wallet.wallet_currency_increment);
        if (!Number.isSafeInteger(floor) || floor < 1 || !Number.isSafeInteger(step) || step < 1) {
            throw new Error('无法读取 Steam 钱包的价格步长。');
        }
        const rules = [fees.steam_fee, fees.publisher_fee];
        if (rules.some(rule => !rule || !Number.isFinite(Number(rule.fee_rate)) || Number(rule.fee_rate) < 0)) {
            throw new Error('无法读取该游戏的 Steam 手续费。');
        }
        const roundSeller = amount => amount <= floor ? floor : Math.max(step, Math.ceil(amount / step) * step);
        const buyerPrice = net => net + rules.reduce((sum, rule) => {
            if (Number(rule.fee_rate) <= 0.00001) return sum;
            const amount = Math.trunc(net * Number(rule.fee_rate));
            const fee = amount <= floor ? floor : Math.max(step, Math.round(amount / step) * step);
            const cap = Number(rule.fee_cap || 0);
            return sum + (cap > 0 ? Math.min(fee, cap) : fee);
        }, 0);
        function sellerAtMost(target) {
            if (buyerPrice(floor) > target) throw new Error('买方支付金额低于该币种的最低可挂价。');
            let low = Math.floor(floor / step);
            let high = Math.floor(target / step);
            while (low < high) {
                const mid = Math.ceil((low + high) / 2);
                if (buyerPrice(Math.max(floor, mid * step)) <= target) low = mid;
                else high = mid - 1;
            }
            return Math.max(floor, low * step);
        }
        return { floor, step, roundSeller, buyerPrice, sellerAtMost };
    }

    function receipt(result, expected) {
        if (result.eResult == null || (Number(result.eResult) === 1 && result.eUpdateResult == null)) {
            return { label: '返回格式异常，结果待核对', stop: true };
        }
        const resultCode = Number(result.eResult) === 1 ? Number(result.eUpdateResult) : Number(result.eResult);
        if (!Number.isInteger(resultCode) || resultCode < 1) return { label: '返回格式异常，结果待核对', stop: true };
        if (resultCode === 84) {
            const remaining = Number(result.csecCooldown || 0);
            return { label: remaining > 0 ? 'Steam 冷却，约 ' + remaining + ' 秒' : 'Steam 冷却或限流', stop: true };
        }
        if (resultCode !== 1) return { label: 'Steam 拒绝（' + resultCode + '）', stop: [10, 15, 21, 40, 44].includes(resultCode) };
        if (checkedFlag(result.bRequiresConfirmation)) {
            return { label: '待' + ({ 1: '邮件', 2: '手机' }[result.eConfirmationMethod] || ' Steam ') + '确认', confirmation: true };
        }
        if (result.nPrice != null && Number(result.nPrice) !== expected) {
            return { label: 'Steam 返回的改后价格不同，请核对', stop: true };
        }
        return { label: '已改价', changed: true };
    }

    let rows = new Map();
    const selected = new Set();
    const outcomes = new Map();
    let plan = [];
    let busy = false;
    let stop = false;

    function element(tag, text = '', attributes = {}) {
        const node = document.createElement(tag);
        node.textContent = text;
        for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
        return node;
    }

    const host = element('div');
    document.body.append(host);
    const root = host.attachShadow({ mode: 'open' });
    root.append(element('style', [
        ':host{all:initial;color-scheme:dark;font:14px system-ui,sans-serif}',
        'button,input,select{font:inherit;color:#e5f1fa;background:#26384b;border:1px solid #52728c;border-radius:5px;padding:6px 9px;box-sizing:border-box}',
        'button{cursor:pointer} button:disabled{cursor:default;opacity:.5} button.primary{background:#2376a2}',
        '.launcher{position:fixed;z-index:10001;right:18px;bottom:18px;box-shadow:0 3px 18px #0009}',
        '.panel{position:fixed;z-index:10002;right:18px;bottom:58px;width:min(780px,calc(100vw - 36px));max-height:86vh;overflow:auto;',
        'box-sizing:border-box;padding:15px;background:#1b2838;color:#c7d5e0;border:1px solid #52728c;border-radius:8px;box-shadow:0 10px 40px #000a}',
        '[hidden]{display:none!important} h2{font-size:18px;margin:0;color:#f3f8ff} .row{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-bottom:10px}',
        '.heading{justify-content:space-between} .grow{flex:1;min-width:160px} .amount{width:112px}',
        '.list{max-height:40vh;overflow:auto;border:1px solid #38546a} table{width:100%;border-collapse:collapse;text-align:left}',
        'th,td{padding:7px 8px;border-bottom:1px solid #38546a} th{position:sticky;top:0;background:#23374b}',
        'td:nth-child(n+3){font-variant-numeric:tabular-nums} a{color:#a1dafa} .status{min-height:1.4em;margin:0 0 8px;overflow-wrap:anywhere}',
        'input[type=checkbox]{accent-color:#63b6e3} .muted{color:#afc5d7}'
    ].join('')));
    const launcher = element('button', '批量改价', { class: 'launcher primary', 'aria-expanded': 'false' });
    const panel = element('section', '', { class: 'panel', hidden: '', 'aria-label': 'Steam 市场批量改价' });
    root.append(launcher, panel);

    const heading = element('div', '', { class: 'row heading' });
    const close = element('button', '收起');
    heading.append(element('h2', item ? '当前商品 · 批量改价' : '在售挂单 · 批量改价'), close);
    const tools = element('div', '', { class: 'row' });
    const search = element('input', '', { class: 'grow', type: 'search', placeholder: '按物品名称筛选', 'aria-label': '按物品名称筛选' });
    const choose = element('button', '勾选筛选结果');
    const clear = element('button', '清空选择');
    const reload = element('button', '刷新挂单');
    const all = element('button', '读取全部在售');
    tools.append(search, choose, clear, reload);
    if (!item) tools.append(all);
    else tools.append(element('a', '全部在售挂单', { href: '/market/activelistings' }));

    const settings = element('div', '', { class: 'row' });
    const mode = element('select', '', { 'aria-label': '定价方式' });
    for (const [value, label] of [
        ['buyer', '自定义 · 买方支付'], ['seller', '自定义 · 您将收到'],
        ['match', '跟价 · 当前最低售价'], ['undercut', '压价 · 当前最低售价减一档'], ['instant', '秒卖 · 当前最高求购价']
    ]) mode.append(element('option', label, { value }));
    const amount = element('input', '', { class: 'amount', inputmode: 'decimal', placeholder: '单件价格', 'aria-label': '单件价格' });
    const intervalLabel = element('label', '间隔 ms ');
    const interval = element('input', '', { class: 'amount', type: 'number', min: '0', max: '600000', step: '1' });
    interval.value = localStorage.getItem(delayKey) || String(defaultDelay);
    intervalLabel.append(interval);
    const preview = element('button', '预览');
    const apply = element('button', '确认改价', { class: 'primary' });
    const cancel = element('button', '停止批次');
    cancel.disabled = true;
    settings.append(mode, amount, intervalLabel, preview, apply, cancel);

    const modeHelp = element('p', '', { class: 'status muted' });
    const modeDescriptions = {
        buyer: '输入每件物品的「买方支付」金额，预览会显示扣除手续费后您将收到的金额。',
        seller: '输入每件物品的「您将收到」金额，预览会显示加上手续费后买方支付的金额。',
        match: '参考其他在售挂单中当前最低的售价，按「买方支付」金额计算。',
        undercut: '从当前最低售价减去一个 Steam 价格步长。步长为 0.01 时，就是减 0.01。',
        instant: '参考买家当前出的最高求购价。确认更改价格后可能立即成交。'
    };
    const status = element('p', '', { class: 'status', role: 'status' });
    const list = element('div', '', { class: 'list' });
    const table = element('table');
    const header = element('tr');
    for (const label of ['勾选', '物品（数量）', '当前 · 买方支付 / 您将收到', '预览 · 买方支付 / 您将收到，或改价结果']) header.append(element('th', label, { scope: 'col' }));
    const thead = element('thead');
    thead.append(header);
    const body = element('tbody');
    table.append(thead, body);
    list.append(table);
    panel.append(heading, tools, settings, modeHelp, status, list);

    function isSelectable(row) {
        return !row.pending && row.readyAt <= Math.floor(Date.now() / 1000) && !outcomes.has(row.id);
    }

    function visibleRows() {
        const filter = search.value.trim().toLocaleLowerCase();
        return [...rows.values()].filter(row => (row.name + ' ' + row.id).toLocaleLowerCase().includes(filter));
    }

    function controls() {
        for (const control of [choose, clear, reload, all, mode, amount, interval]) control.disabled = busy;
        preview.disabled = busy || selected.size === 0;
        apply.disabled = busy || !plan.some(entry => !entry.skip);
        apply.textContent = plan.length ? '确认改价 (' + plan.filter(entry => !entry.skip).length + ')' : '确认改价';
        amount.hidden = !['buyer', 'seller'].includes(mode.value);
        modeHelp.textContent = modeDescriptions[mode.value] || '';
    }

    function render() {
        const planned = new Map(plan.map(entry => [entry.row.id, entry]));
        const fragment = document.createDocumentFragment();
        for (const row of visibleRows()) {
            const tr = element('tr');
            const pick = element('input', '', { type: 'checkbox', 'aria-label': '勾选 ' + row.name });
            pick.checked = selected.has(row.id);
            pick.disabled = busy || !isSelectable(row);
            pick.onchange = () => {
                if (pick.checked) selected.add(row.id);
                else selected.delete(row.id);
                resetPreview();
            };
            const cell = element('td');
            cell.append(pick);
            const proposed = planned.get(row.id);
            const result = outcomes.get(row.id) || (row.pending ? '已有待确认的改价' :
                row.readyAt > Math.floor(Date.now() / 1000) ? 'Steam 冷却中' : '');
            const next = proposed?.skip || (proposed && (format(proposed.buyer) + ' / ' + format(proposed.net)));
            tr.append(cell, element('td', row.name + ' ×' + row.quantity),
                element('td', (row.buyer == null ? '—' : format(row.buyer)) + ' / ' + format(row.seller)),
                element('td', result || next || ''));
            fragment.append(tr);
        }
        body.replaceChildren(fragment);
        controls();
    }

    function resetPreview() {
        plan = [];
        status.textContent = '已勾选 ' + selected.size + ' 笔，共读取 ' + rows.size + ' 笔。价格均按单件显示。';
        render();
    }

    function getInterval() {
        const ms = interval.value === '' ? defaultDelay : Number(interval.value);
        if (!Number.isSafeInteger(ms) || ms < 0 || ms > 600000) throw new Error('间隔须为 0–600000 毫秒的整数。');
        localStorage.setItem(delayKey, String(ms));
        return ms;
    }

    async function run(operation) {
        if (busy) return;
        busy = true;
        render();
        try {
            await operation();
        } catch (error) {
            status.textContent = error.message || String(error);
        } finally {
            busy = false;
            cancel.disabled = true;
            render();
        }
    }

    async function freshSSR() {
        const response = await page.fetch(location.href, { credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(15000) });
        if (!response.ok || new URL(response.url).pathname === '/login/') {
            throw new Error('无法刷新 Steam 页面（HTTP ' + response.status + '）。');
        }
        const doc = new DOMParser().parseFromString(await response.text(), 'text/html');
        const data = doc.getElementById('valve-ssr-data');
        return data && JSON.parse(data.textContent);
    }

    function load(refresh = false, full = false) {
        return run(async () => {
            plan = [];
            status.textContent = '正在读取在售挂单…';
            const owner = String(page.UserConfig?.steamid || '');
            if (!page.UserConfig?.logged_in || !owner) throw new Error('请先在 Steam 登录。');
            const source = full ? null : (refresh ? await freshSSR() : page.SSR);
            let found = readSSR(source, owner);
            if (!item && (full || !found.size)) found = await loadAccountListings(owner, makePacer(getInterval()));
            if (item && !source) throw new Error('当前商品的挂单数据还未加载，请刷新重试。');

            rows = found;
            selected.clear();
            outcomes.clear();
            resetPreview();
            if (!rows.size) status.textContent = '没有读取到可显示的在售挂单。';
        });
    }

    launcher.onclick = () => {
        const opening = panel.hidden;
        panel.hidden = !opening;
        launcher.setAttribute('aria-expanded', String(opening));
        if (opening && !rows.size && !busy) void load();
    };
    close.onclick = () => { panel.hidden = true; launcher.setAttribute('aria-expanded', 'false'); launcher.focus(); };
    reload.onclick = () => load(true);
    all.onclick = () => load(false, true);
    search.oninput = render;
    choose.onclick = () => { for (const row of visibleRows()) if (isSelectable(row)) selected.add(row.id); resetPreview(); };
    clear.onclick = () => { selected.clear(); resetPreview(); };
    mode.onchange = amount.oninput = interval.oninput = resetPreview;
    interval.onchange = () => { try { getInterval(); } catch (error) { status.textContent = error.message; } };

    preview.onclick = () => run(async () => {
        plan = [];
        const kind = mode.value;
        const custom = ['buyer', 'seller'].includes(kind) ? parsePrice(amount.value) : null;
        const pace = makePacer(getInterval());
        status.textContent = '正在读取钱包、手续费及所需行情…';
        await pace();
        const billing = await request('/market/actions', 'QueryUserBillingInfo');
        const wallet = billing.wallet_info;
        const walletCurrency = Number(wallet?.wallet_currency);
        if (!checkedFlag(billing.success) || !walletCurrency) throw new Error('无法读取 Steam 钱包币种。');
        const feeByApp = new Map();
        const pricesByItem = new Map();
        const proposals = [];
        for (const id of selected) {
            const row = rows.get(id);
            if (!isSelectable(row)) continue;
            if (row.currency % 1000 !== walletCurrency) {
                proposals.push({ row, skip: '挂单币种和当前钱包币种不同' });
                continue;
            }
            if (!feeByApp.has(row.app)) {
                await pace();
                const fees = await request('/market/actions', 'QueryFeeStructure', [row.app, walletCurrency]);
                feeByApp.set(row.app, pricing(wallet, fees));
            }
            const prices = feeByApp.get(row.app);
            let target = custom;
            if (target == null) {
                if (!row.hash) {
                    proposals.push({ row, skip: '缺少物品市场名称，可使用自定义价格' });
                    continue;
                }
                const key = JSON.stringify([row.app, row.hash]);
                if (!pricesByItem.has(key)) {
                    await pace();
                    const result = await request('/market/orderbook', 'Load', [row.app, row.hash]);
                    if (!checkedFlag(result.success) || !result.data) throw new Error('Steam 未能返回有效的市场行情。');
                    pricesByItem.set(key, result.data);
                }
                const market = pricesByItem.get(key);
                if (Number(market.eCurrency) !== walletCurrency) {
                    proposals.push({ row, skip: '行情币种和当前钱包币种不同' });
                    continue;
                }
                const quote = Number(kind === 'instant' ? market.amtMaxBuyOrder : market.amtMinSellOrder);
                if (!Number.isSafeInteger(quote) || quote < 1) {
                    proposals.push({ row, skip: '当前没有相应报价' });
                    continue;
                }
                target = quote - (kind === 'undercut' ? prices.step : 0);
            }
            try {
                const net = kind === 'seller' ? prices.roundSeller(target) : prices.sellerAtMost(target);
                proposals.push({ row, net, buyer: prices.buyerPrice(net), skip: net === row.seller ? '价格相同' : '' });
            } catch (error) {
                proposals.push({ row, skip: error.message });
            }
        }
        plan = proposals;
        const ready = plan.filter(entry => !entry.skip);
        const lower = ready.filter(entry => entry.net < entry.row.seller).length;
        status.textContent = '预览完成，可改 ' + ready.length + ' 笔，跳过 ' + (plan.length - ready.length) + ' 笔。' +
            (lower ? '其中 ' + lower + ' 笔降价，Steam 可能要求确认。' : '') +
            (kind === 'instant' && ready.length ? ' 最高求购价是买家已经挂出的出价。确认更改价格后可能立即成交。' : '');
    });

    cancel.onclick = () => {
        stop = true;
        cancel.disabled = true;
        status.textContent = '正在停止，已提交的请求会等 Steam 返回。';
    };

    apply.onclick = () => run(async () => {
        const batch = plan.filter(entry => !entry.skip);
        const alreadySkipped = plan.length - batch.length;
        const pace = makePacer(getInterval());
        stop = false;
        cancel.disabled = false;
        let processed = 0;
        let changed = 0;
        let confirmations = 0;
        let stoppedAt = '';
        for (const entry of batch) {
            await pace();
            if (stop) break;
            const { row, net } = entry;
            status.textContent = '正在改价 ' + (processed + 1) + ' / ' + batch.length + ' · ' + row.name;
            let result;
            try {
                result = receipt(await request('/market/actions', 'UpdateSellListingPrice', [row.id, net, row.currency], true), net);
            } catch (error) {
                result = { label: error.message, stop: true };
            }
            processed++;
            outcomes.set(row.id, result.label);
            selected.delete(row.id);
            if (result.changed) {
                changed++;
                row.seller = net;
                row.buyer = entry.buyer;
            } else if (result.confirmation) confirmations++;
            render();
            if (result.stop) {
                stoppedAt = result.label;
                break;
            }
        }
        plan = [];
        status.textContent = '已改 ' + changed + ' 笔，待确认 ' + confirmations + ' 笔，其他结果 ' +
            (processed - changed - confirmations) + ' 笔，预览跳过 ' + alreadySkipped + ' 笔，未发送 ' +
            (batch.length - processed) + ' 笔。' + (stoppedAt ? ' ' + stoppedAt : '');
    });
    render();
})();
