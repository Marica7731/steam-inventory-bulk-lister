// ==UserScript==
// @name         Steam 市场批量改价助手
// @namespace    https://github.com/Marica7731/steam-inventory-bulk-lister
// @version      1.2.0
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
    const undercutKey = 'steam-market-bulk-repricer-undercut';
    const defaultDelay = 1500;
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    const format = amount => (amount / 100).toFixed(2);
    const checkedFlag = value => value === true || value === 1 || value === '1';

    function parsePrice(value, allowZero = false) {
        const parts = value.trim().match(/^(\d+)(?:[.,](\d{1,2}))?$/);
        const amount = parts && Number(parts[1]) * 100 + Number((parts[2] || '').padEnd(2, '0'));
        if (!Number.isSafeInteger(amount) || amount < (allowZero ? 0 : 1) || amount > 2147483647) {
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

    // The panel, pricing area and progress markup come from Uione's Bulk Uplist (MIT).
    const host = element('div');
    document.body.append(host);
    const root = host.attachShadow({ mode: 'open' });
    root.append(element('style', ".sbl-panel {\n    position: fixed; right: 16px; bottom: 16px; width: 475px; max-width: calc(100vw - 32px); max-height: 82vh;\n    display: flex; flex-direction: column; background: #1b2838; color: #c7d5e0;\n    border: 1px solid #2a475e; border-radius: 6px; box-shadow: 0 8px 28px rgba(0,0,0,.6);\n    font: 12.5px/1.4 \"Motiva Sans\", Arial, sans-serif; z-index: 2147483000;\n}\n.sbl-panel.sbl-collapsed .sbl-body, .sbl-panel.sbl-collapsed .sbl-foot { display: none; }\n.sbl-head {\n    display: flex; align-items: center; gap: 6px; padding: 8px 10px;\n    background: #171a21; border-bottom: 1px solid #2a475e; border-radius: 5px 5px 0 0;\n    cursor: move; user-select: none;\n}\n.sbl-head b { flex: 1; font-size: 13px; color: #fff; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }\n.sbl-lang {\n    background: #101822; border: 1px solid #3c5d78; color: #c7d5e0;\n    border-radius: 3px; padding: 2px 4px; font-size: 11px; cursor: pointer;\n}\n.sbl-pill {\n    padding: 3px 8px; border-radius: 3px; border: 1px solid #3c5d78;\n    background: #23384c; color: #c7d5e0; cursor: pointer; font-size: 11px; font-weight: 600;\n}\n.sbl-pill.sbl-on { background: #4c6b22; border-color: #77a832; color: #fff; }\n.sbl-min {\n    background: none; border: none; color: #8f98a0; cursor: pointer;\n    font-size: 16px; padding: 0 4px; line-height: 1;\n}\n.sbl-min:hover { color: #fff; }\n\n.sbl-body { padding: 10px; overflow: hidden; display: flex; flex-direction: column; gap: 8px; flex: 1; }\n.sbl-row { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }\n.sbl-input, .sbl-select {\n    background: #101822; border: 1px solid #2a475e; color: #c7d5e0;\n    border-radius: 3px; padding: 5px 7px; font-size: 12px; box-sizing: border-box;\n}\n.sbl-input:focus, .sbl-select:focus { outline: none; border-color: #66c0f4; }\n.sbl-grow { flex: 1; min-width: 120px; }\n\n.sbl-btn {\n    padding: 6px 10px; border: none; border-radius: 3px; cursor: pointer;\n    background: #2a475e; color: #c7d5e0; font-size: 12px; font-weight: 600;\n}\n.sbl-btn:hover:not(:disabled) { background: #39688c; color: #fff; }\n.sbl-btn:disabled { opacity: .45; cursor: not-allowed; }\n.sbl-btn.sbl-go { background: #5c7e10; color: #fff; flex: 1; }\n.sbl-btn.sbl-go:hover:not(:disabled) { background: #6f9612; }\n.sbl-btn.sbl-stop { background: #933; color: #fff; }\n.sbl-btn.sbl-stop:hover:not(:disabled) { background: #b44; }\n.sbl-btn.sbl-sm { padding: 4px 8px; font-size: 11px; }\n\n.sbl-list {\n    flex: 1; min-height: 120px; max-height: 235px; overflow: auto;\n    border: 1px solid #2a475e; border-radius: 3px; background: #131c27;\n}\n.sbl-group-row, .sbl-asset-row {\n    display: flex; align-items: center; gap: 5px; padding: 4px 7px;\n    border-bottom: 1px solid #1e2d3d; font-size: 12px;\n}\n.sbl-asset-row { padding-left: 26px; background: #0f161f; font-size: 11px; color: #9db0c0; }\n.sbl-group-row:last-child, .sbl-asset-row:last-child { border-bottom: none; }\n.sbl-exp {\n    width: 16px; padding: 0; background: none; border: none; color: #8f98a0;\n    cursor: pointer; font-size: 11px; text-align: center;\n}\n.sbl-exp:hover { color: #fff; }\n.sbl-nm { flex: 1; min-width: 70px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }\n.sbl-tag-listed {\n    padding: 1px 5px; border-radius: 2px; background: #7a5818; color: #f6d58e;\n    font-size: 10px; font-weight: 700; flex-shrink: 0;\n}\n.sbl-qty {\n    width: 42px; padding: 2px 3px; text-align: center; font-size: 11px;\n    background: #101822; border: 1px solid #2a475e; color: #c7d5e0; border-radius: 3px;\n}\n.sbl-cnt { font-size: 11px; color: #8f98a0; font-variant-numeric: tabular-nums; min-width: 30px; text-align: right; }\n.sbl-row-mode {\n    background: #101822; border: 1px solid #2a475e; color: #c7d5e0; border-radius: 3px;\n    padding: 2px 3px; font-size: 11px; max-width: 82px;\n}\n.sbl-row-mode.sbl-overridden { border-color: #66c0f4; color: #fff; }\n.sbl-row-price {\n    width: 58px; padding: 2px 4px; font-size: 11px; background: #101822;\n    border: 1px solid #2a475e; color: #c7d5e0; border-radius: 3px;\n}\n.sbl-row-price.sbl-bad { border-color: #c94a4a; }\n\n.sbl-price-box {\n    background: #141e2a; border: 1px solid #253b4f; border-radius: 4px;\n    padding: 7px 8px; display: flex; flex-direction: column; gap: 6px;\n}\n.sbl-hint { font-size: 11px; color: #8f98a0; }\n.sbl-bar { height: 4px; background: #2a475e; border-radius: 2px; overflow: hidden; }\n.sbl-bar i { display: block; height: 100%; background: #5c7e10; width: 0; transition: width .2s; }\n.sbl-log {\n    max-height: 115px; overflow: auto; background: #101822; border-radius: 3px;\n    padding: 5px 7px; font: 11px/1.45 Consolas, monospace; color: #8f98a0;\n}\n.sbl-log div { white-space: pre-wrap; word-break: break-word; }\n.sbl-log .sbl-e { color: #e08a8a; }\n.sbl-log .sbl-w { color: #e0c98a; }\n.sbl-log .sbl-s { color: #a5d16a; }\n.sbl-foot {\n    padding: 5px 10px; border-top: 1px solid #2a475e; font-size: 11px;\n    color: #6f7c87; display: flex; justify-content: space-between;\n}\n\n:host { all: initial; color-scheme: dark; }\n[hidden] { display: none !important; }\n.sbl-panel { width: 540px; bottom: 54px; box-sizing: border-box; }\n.sbl-body { min-height: 0; overflow: auto; }\n.sbl-list { flex: none; min-height: 0; max-height: 38vh; }\n.sbl-group-row { align-items: flex-start; }\n.sbl-asset-row { align-items: center; flex-wrap: wrap; }\n.sbl-panel a { color: #66c0f4; }\n.sbl-hint,.sbl-foot { color: #a9bac8; }\n.sbl-bar { flex: none; height: 6px; }\n.sbl-amount { width: 86px; }\n.sbl-list .result { color: #a5d16a; }\n.launcher { position: fixed; bottom: 16px; right: 16px; z-index: 2147483000; }"));
    const launcher = element('button', '批量改价', { class: 'launcher sbl-btn sbl-go', 'aria-expanded': 'false' });
    const panel = element('section', '', { class: 'sbl-panel', hidden: '', 'aria-label': 'Steam 市场批量改价' });
    panel.innerHTML = "\n                <div class=\"sbl-head\">\n                    <b id=\"sbl-title\"></b>\n                    <button type=\"button\" class=\"sbl-btn sbl-sm\" id=\"sbl-load-all\">读取全部在售</button><a id=\"sbl-open-all\" href=\"/market/activelistings\">全部在售挂单</a>\n                    <button type=\"button\" class=\"sbl-min\" id=\"sbl-collapse\" aria-label=\"收起\">&#8211;</button>\n                </div>\n                <div class=\"sbl-body\">\n                    <div class=\"sbl-row\">\n                        <input type=\"text\" class=\"sbl-input sbl-grow\" id=\"sbl-search\" placeholder=\"搜索物品名称\" aria-label=\"搜索物品名称\">\n                        <select class=\"sbl-select\" id=\"sbl-filter\" aria-label=\"筛选挂单\">\n                            <option value=\"all\" id=\"sbl-opt-all\">全部挂单</option>\n                            <option value=\"duplicates\" id=\"sbl-opt-dups\">仅同类多笔</option>\n                            <option value=\"selected\" id=\"sbl-opt-sel\">仅已勾选</option>\n                        </select>\n                        <button type=\"button\" class=\"sbl-btn sbl-sm\" id=\"sbl-reload\">刷新</button>\n                    </div>\n                    <div class=\"sbl-row\">\n                        <button type=\"button\" class=\"sbl-btn sbl-sm\" id=\"sbl-select-filtered\">勾选筛选结果</button>\n                        <button type=\"button\" class=\"sbl-btn sbl-sm\" id=\"sbl-select-dups\">勾选重复挂单</button>\n                        <button type=\"button\" class=\"sbl-btn sbl-sm\" id=\"sbl-clear\">清空</button>\n                        <span class=\"sbl-hint\" id=\"sbl-grid-tip\" style=\"margin-left:auto;\"></span>\n                    </div>\n                    <div class=\"sbl-list\" id=\"sbl-list\"></div>\n                    <div class=\"sbl-price-box\">\n                        <div class=\"sbl-row\">\n                            <label class=\"sbl-hint\" id=\"sbl-pricing-lbl\" for=\"sbl-mode\">定价方式</label>\n                            <select class=\"sbl-select sbl-grow\" id=\"sbl-mode\">\n                                <option value=\"undercut\" id=\"sbl-mode-undercut\">低于最低卖单（压价）</option>\n                                <option value=\"match\" id=\"sbl-mode-match\">匹配最低卖单</option>\n                                <option value=\"instant\" id=\"sbl-mode-instant\">匹配最高求购（秒卖）</option>\n                                <option value=\"custom\" id=\"sbl-mode-custom\">自定义价格</option>\n                            </select>\n                            <label class=\"sbl-hint\" id=\"sbl-delay-lbl\" for=\"sbl-delay\">间隔</label>\n                            <input type=\"number\" class=\"sbl-input\" id=\"sbl-delay\" min=\"0\" max=\"600000\" step=\"1\" style=\"width:64px\">\n                            <span class=\"sbl-hint\" id=\"sbl-ms-unit\">ms</span>\n                        </div>\n                        <div class=\"sbl-row\" id=\"sbl-mode-params\">\n                            <label id=\"sbl-undercut-label\" class=\"sbl-hint\">压价金额 <input id=\"sbl-undercut\" class=\"sbl-input sbl-amount\" inputmode=\"decimal\" value=\"0.01\"></label>\n                            <select id=\"sbl-price-side\" class=\"sbl-select\" aria-label=\"自定义价格口径\">\n                                <option value=\"buyer\">买方支付</option><option value=\"seller\">您将收到</option>\n                            </select>\n                            <input id=\"sbl-price-amount\" class=\"sbl-input sbl-amount\" inputmode=\"decimal\" placeholder=\"单件价格\" aria-label=\"自定义单件价格\">\n                            <span id=\"sbl-mode-help\" class=\"sbl-hint\"></span>\n                        </div>\n                    </div>\n                    <div class=\"sbl-row\">\n                        <button type=\"button\" class=\"sbl-btn\" id=\"sbl-preview\">预览</button><button type=\"button\" class=\"sbl-btn sbl-go\" id=\"sbl-uplist\">确认改价</button>\n                        <button type=\"button\" class=\"sbl-btn sbl-stop\" id=\"sbl-stop\" disabled>停止批次</button>\n                    </div>\n                    <div class=\"sbl-bar\" role=\"progressbar\" hidden><i id=\"sbl-bar-fill\"></i></div>\n                    <div class=\"sbl-hint\" id=\"sbl-message\" role=\"status\"></div><div class=\"sbl-log\" id=\"sbl-log\" aria-label=\"逐笔改价结果\" hidden></div>\n                </div>\n                <div class=\"sbl-foot\">\n                    <span id=\"sbl-status\"></span>\n                    <span id=\"sbl-progress\"></span>\n                </div>\n            ";
    root.append(launcher, panel);
    const q = id => panel.querySelector('#sbl-' + id);
    q('title').textContent = item ? '当前商品 · 批量改价' : '在售挂单 · 批量改价';
    q('open-all').hidden = !item;
    const close = q('collapse');
    const search = q('search');
    const filter = q('filter');
    const choose = q('select-filtered');
    const chooseDuplicates = q('select-dups');
    const clear = q('clear');
    const reload = q('reload');
    const all = q('load-all');
    all.hidden = Boolean(item);
    const mode = q('mode');
    const undercutLabel = q('undercut-label');
    const undercut = q('undercut');
    const priceSide = q('price-side');
    const amount = q('price-amount');
    const interval = q('delay');
    interval.value = localStorage.getItem(delayKey) || String(defaultDelay);
    undercut.value = localStorage.getItem(undercutKey) || '0.01';
    const preview = q('preview');
    const apply = q('uplist');
    const cancel = q('stop');
    const status = q('message');
    const modeHelp = q('mode-help');
    const list = q('list');
    const bar = panel.querySelector('.sbl-bar');
    const barFill = q('bar-fill');
    const log = q('log');
    const selectionCount = q('status');
    const progressText = q('progress');
    const expanded = new Set();
    let anchor = '';

    const modeDescriptions = {
        undercut: '从当前最低卖单的「买方支付」价格减去你填的金额。',
        match: '参考当前市场最低卖单的「买方支付」价格。',
        instant: '参考当前最高求购价。确认改价后可能立即成交。',
        custom: '选择 Steam 的「买方支付」或「您将收到」，填写单件价格。'
    };
    function makeDraggable(panel, handle) {
        let sx = 0, sy = 0, ox = 0, oy = 0, dragging = false;
        handle.addEventListener('mousedown', (e) => {
            if (e.target.tagName === 'BUTTON' || e.target.tagName === 'SELECT') {
                return;
            }
            dragging = true;
            const r = panel.getBoundingClientRect();
            sx = e.clientX;
            sy = e.clientY;
            ox = r.left;
            oy = r.top;
            panel.style.right = 'auto';
            panel.style.bottom = 'auto';
            panel.style.left = `${ox}px`;
            panel.style.top = `${oy}px`;
            e.preventDefault();
        });
        document.addEventListener('mousemove', (e) => {
            if (!dragging) {
                return;
            }
            panel.style.left = `${Math.max(0, ox + e.clientX - sx)}px`;
            panel.style.top = `${Math.max(0, oy + e.clientY - sy)}px`;
        });
        document.addEventListener('mouseup', () => {
            dragging = false;
        });
    }
    makeDraggable(panel, panel.querySelector('.sbl-head'));

    function showProgress(phase, done, total) {
        bar.hidden = total === 0;
        barFill.style.width = total > 0 ? Math.min(100, done / total * 100) + '%' : '0';
        bar.setAttribute('aria-label', phase || '批次进度');
        bar.setAttribute('aria-valuemin', '0');
        bar.setAttribute('aria-valuemax', String(total));
        bar.setAttribute('aria-valuenow', String(done));
        progressText.textContent = total > 0 ? phase + ' ' + done + ' / ' + total : '';
    }

    function logResult(row, result) {
        log.hidden = false;
        const tone = result.changed ? 'sbl-s' : result.confirmation ? 'sbl-w' : 'sbl-e';
        log.append(element('div', row.name + ' · ' + result.label, { class: tone }));
        log.scrollTop = log.scrollHeight;
    }

    function isSelectable(row) {
        return !row.pending && row.readyAt <= Math.floor(Date.now() / 1000) && !outcomes.has(row.id);
    }

    function groupKey(row) {
        return row.hash ? JSON.stringify([row.app, row.hash, row.currency]) : row.id;
    }

    function duplicateKeys() {
        const seen = new Set();
        const duplicates = new Set();
        for (const row of rows.values()) {
            const key = groupKey(row);
            if (seen.has(key)) duplicates.add(key);
            seen.add(key);
        }
        return duplicates;
    }

    function visibleRows() {
        const term = search.value.trim().toLocaleLowerCase();
        const duplicates = filter.value === 'duplicates' ? duplicateKeys() : null;
        return [...rows.values()].filter(row => (row.name + ' ' + row.id).toLocaleLowerCase().includes(term)
            && (!duplicates || duplicates.has(groupKey(row)))
            && (filter.value !== 'selected' || selected.has(row.id)));
    }

    function controls() {
        for (const control of [choose, chooseDuplicates, clear, reload, all, mode, undercut, priceSide, amount, interval]) {
            control.disabled = busy;
        }
        preview.disabled = busy || selected.size === 0;
        const ready = plan.filter(entry => !entry.skip).length;
        apply.disabled = busy || ready === 0;
        apply.textContent = ready ? '确认改价 (' + ready + ')' : '确认改价';
        undercutLabel.hidden = mode.value !== 'undercut';
        amount.hidden = priceSide.hidden = mode.value !== 'custom';
        modeHelp.textContent = modeDescriptions[mode.value] || '';
    }

    function pickRow(event, row, visible) {
        const start = anchor ? visible.findIndex(entry => entry.id === anchor) : -1;
        const finish = visible.indexOf(row);
        const range = event.shiftKey && start >= 0 ? visible.slice(Math.min(start, finish), Math.max(start, finish) + 1) : [row];
        for (const entry of range) {
            if (!isSelectable(entry)) continue;
            if (event.currentTarget.checked) selected.add(entry.id);
            else selected.delete(entry.id);
        }
        anchor = row.id;
        resetPreview();
    }

    function render() {
        const visible = visibleRows();
        const groups = new Map();
        for (const row of visible) {
            const key = groupKey(row);
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key).push(row);
        }
        const planned = new Map(plan.map(entry => [entry.row.id, entry]));
        const fragment = document.createDocumentFragment();
        for (const [key, group] of groups) {
            const first = group[0];
            const groupRow = element('div', '', { class: 'sbl-group-row' });
            const toggle = element('button', expanded.has(key) ? '▾' : '▸', {
                type: 'button', class: 'sbl-exp', 'aria-label': '展开 ' + first.name,
                'aria-expanded': String(expanded.has(key))
            });
            toggle.onclick = () => {
                if (expanded.has(key)) expanded.delete(key);
                else expanded.add(key);
                render();
            };
            const available = group.filter(isSelectable);
            const picked = group.filter(row => selected.has(row.id)).length;
            const groupPick = element('input', '', { type: 'checkbox', 'aria-label': '勾选 ' + first.name + ' 的挂单' });
            groupPick.checked = picked > 0 && picked === available.length;
            groupPick.indeterminate = picked > 0 && !groupPick.checked;
            groupPick.disabled = busy || available.length === 0;
            groupPick.onclick = event => {
                if (group.length === 1) {
                    pickRow(event, first, visible);
                    return;
                }
                for (const row of available) {
                    if (groupPick.checked) selected.add(row.id);
                    else selected.delete(row.id);
                }
                anchor = first.id;
                resetPreview();
            };
            const previewCount = group.filter(row => planned.has(row.id) || outcomes.has(row.id)).length;
            groupRow.append(toggle, groupPick, element('span', first.name, { class: 'sbl-nm', title: first.name }),
                element('span', picked + ' / ' + group.length + ' 笔', { class: 'sbl-cnt' }));
            fragment.append(groupRow);
            if (!expanded.has(key) && group.length > 1 && !previewCount) continue;
            for (const row of group) {
                const entry = element('div', '', { class: 'sbl-asset-row' });
                if (group.length > 1) {
                    const pick = element('input', '', { type: 'checkbox', 'aria-label': '勾选挂单 ' + row.id });
                    pick.checked = selected.has(row.id);
                    pick.disabled = busy || !isSelectable(row);
                    pick.onclick = event => pickRow(event, row, visible);
                    entry.append(pick);
                }
                const result = outcomes.get(row.id) || (row.pending ? '已有待确认的改价' :
                    row.readyAt > Date.now() / 1000 ? 'Steam 冷却中' : '');
                const next = planned.get(row.id);
                const current = (row.buyer == null ? '—' : format(row.buyer)) + ' / ' + format(row.seller);
                entry.append(element('span', '单件 ' + current + ' ×' + row.quantity));
                if (result || next) {
                    const text = result || next.skip || ('→ ' + format(next.buyer) + ' / ' + format(next.net));
                    entry.append(element('span', text, { class: result || next.skip ? 'sbl-hint' : 'result' }));
                }
                fragment.append(entry);
            }
        }
        if (!visible.length) fragment.append(element('div', '当前没有符合筛选条件的挂单。', { class: 'sbl-asset-row' }));
        list.replaceChildren(fragment);
        selectionCount.textContent = '已勾选 ' + selected.size + ' 笔 · 价格为买方支付 / 您将收到';
        controls();
    }
    function resetPreview() {
        plan = [];
        showProgress('', 0, 0);
        status.textContent = '价格均按单件显示。';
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

            log.replaceChildren();
            log.hidden = true;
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
    search.oninput = filter.onchange = render;
    chooseDuplicates.onclick = () => {
        const seen = new Set();
        for (const row of visibleRows()) {
            if (!isSelectable(row)) continue;
            const key = groupKey(row);
            if (seen.has(key)) selected.add(row.id);
            else seen.add(key);
        }
        resetPreview();
    };
    choose.onclick = () => { for (const row of visibleRows()) if (isSelectable(row)) selected.add(row.id); resetPreview(); };
    clear.onclick = () => { selected.clear(); resetPreview(); };
    mode.onchange = priceSide.onchange = amount.oninput = undercut.oninput = interval.oninput = resetPreview;
    undercut.onchange = () => {
        try {
            const amount = parsePrice(undercut.value, true);
            undercut.value = format(amount);
            localStorage.setItem(undercutKey, undercut.value);
        } catch (error) {
            status.textContent = error.message;
        }
    };
    interval.onchange = () => { try { getInterval(); } catch (error) { status.textContent = error.message; } };

    preview.onclick = () => run(async () => {
        plan = [];
        const kind = mode.value === 'custom' ? priceSide.value : mode.value;
        const custom = mode.value === 'custom' ? parsePrice(amount.value) : null;
        const discount = kind === 'undercut' ? parsePrice(undercut.value, true) : 0;
        const pace = makePacer(getInterval());
        const toPreview = [...selected].map(id => rows.get(id)).filter(isSelectable);
        const total = toPreview.length;
        showProgress('预览', 0, total);
        status.textContent = '正在读取钱包、手续费及所需行情…';
        await pace();
        const billing = await request('/market/actions', 'QueryUserBillingInfo');
        const wallet = billing.wallet_info;
        const walletCurrency = Number(wallet?.wallet_currency);
        if (!checkedFlag(billing.success) || !walletCurrency) throw new Error('无法读取 Steam 钱包币种。');
        const feeByApp = new Map();
        const pricesByItem = new Map();
        const proposals = [];
        for (const row of toPreview) {
            try {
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
                    target = quote - discount;
                }
                try {
                    const net = kind === 'seller' ? prices.roundSeller(target) : prices.sellerAtMost(target);
                    proposals.push({ row, net, buyer: prices.buyerPrice(net), skip: net === row.seller ? '价格相同' : '' });
                } catch (error) {
                    proposals.push({ row, skip: error.message });
                }
            } finally {
                showProgress('预览', proposals.length, total);
            }
        }
        plan = proposals;
        const ready = plan.filter(entry => !entry.skip);
        const lower = ready.filter(entry => entry.net < entry.row.seller).length;
        status.textContent = '预览完成，可改 ' + ready.length + ' 笔，跳过 ' + (plan.length - ready.length) + ' 笔。' +
            (lower ? '其中 ' + lower + ' 笔降价，Steam 可能要求确认。' : '') +
            (ready.length ? ' 如果新售价等于或低于最高求购价，可能立即成交。' : '');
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
        log.replaceChildren();
        log.hidden = true;
        showProgress('改价', 0, batch.length);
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
            logResult(row, result);
            showProgress('改价', processed, batch.length);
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
