import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { chooseDeleteScope } from '../public/common/admin-delete-dialog.js';

function createFakeDialogDom() {
    const elements = new Map();
    const makeEl = tag => {
        const listeners = new Map();
        const children = [];
        const el = {
            tagName: tag.toUpperCase(),
            id: '',
            className: '',
            dataset: {},
            textContent: '',
            open: false,
            children,
            append(...nodes) {
                for (const node of nodes) {
                    children.push(node);
                    if (node?.id) elements.set(`#${node.id}`, node);
                }
            },
            replaceChildren(...nodes) {
                children.length = 0;
                this.append(...nodes);
            },
            addEventListener(type, fn, opts = {}) {
                if (!listeners.has(type)) listeners.set(type, []);
                listeners.get(type).push({ fn, once: Boolean(opts.once) });
            },
            dispatch(type, eventObj = {}) {
                const list = listeners.get(type) || [];
                const remaining = [];
                for (const entry of list) {
                    entry.fn(eventObj);
                    if (!entry.once) remaining.push(entry);
                }
                listeners.set(type, remaining);
            },
            showModal() { this.open = true; },
            close() { this.open = false; },
            findButton(scope) {
                const walk = nodes => {
                    for (const node of nodes) {
                        if (node?.dataset?.deleteScope === scope) return node;
                        const nested = walk(node?.children || []);
                        if (nested) return nested;
                    }
                    return null;
                };
                return walk(children);
            },
        };
        return el;
    };

    const head = makeEl('head');
    const body = makeEl('body');
    const doc = {
        head,
        body,
        createElement: makeEl,
        querySelector: selector => elements.get(selector) || null,
    };
    return { doc, elements };
}

test('chooseDeleteScope lets users cancel recurring deletion without deleting anything (C-5)', async () => {
    const { doc, elements } = createFakeDialogDom();
    const recurringEvent = { id: 'ev-1_20261220', recurringEventId: 'ev-1', summary: '週次連絡' };

    // Clicking explicit cancel returns null
    const cancelPromise = chooseDeleteScope(recurringEvent, { doc, win: {} });
    const dialog = elements.get('#reactusDeleteDialog');
    assert.equal(dialog.open, true);
    dialog.findButton('cancel').dispatch('click');
    assert.equal(await cancelPromise, null);
    assert.equal(dialog.open, false);

    // Pressing Escape (cancel event) returns null
    const escPromise = chooseDeleteScope(recurringEvent, { doc, win: {} });
    assert.equal(dialog.open, true);
    dialog.dispatch('cancel', { preventDefault() {} });
    assert.equal(await escPromise, null);

    // Explicit scope choices map cleanly to instance / future / series
    for (const expected of ['instance', 'future', 'series']) {
        const scopePromise = chooseDeleteScope(recurringEvent, { doc, win: {} });
        dialog.findButton(expected).dispatch('click');
        assert.equal(await scopePromise, expected);
    }
});

test('chooseDeleteScope handles one-off events and prompt fallback cancellation safely', async () => {
    const oneOff = { id: 'ev-2', summary: '単発告知' };
    assert.equal(await chooseDeleteScope(oneOff, { doc: {}, win: { confirm: () => false } }), null);
    assert.equal(await chooseDeleteScope(oneOff, { doc: {}, win: { confirm: () => true } }), 'instance');

    const recurring = { id: 'ev-3_1', recurringEventId: 'ev-3', summary: '週次' };
    assert.equal(await chooseDeleteScope(recurring, { doc: {}, win: { prompt: () => null } }), null);
    assert.equal(await chooseDeleteScope(recurring, { doc: {}, win: { prompt: () => '2' } }), 'future');
});

test('loadEnhancementBootstrap reuses shared window bootstrap without duplicate fetch and broadcasts updates on force refresh (H-8)', async () => {
    const originalWindow = globalThis.window;
    const originalDocument = globalThis.document;
    const originalFetch = globalThis.fetch;

    const dispatched = [];
    let fetchCount = 0;
    const initialBootstrap = { guild: { id: 'g1' }, monitors: [{ id: 1 }] };
    const refreshedBootstrap = { guild: { id: 'g1' }, monitors: [{ id: 1 }, { id: 2 }] };

    globalThis.window = { __reactusAdminBootstrap: initialBootstrap };
    globalThis.document = {
        dispatchEvent(ev) { dispatched.push(ev); },
    };
    globalThis.fetch = async () => {
        fetchCount += 1;
        return { ok: true, json: async () => refreshedBootstrap };
    };

    try {
        const mod = await import(`../public/common/admin-enhancement-bootstrap.js?test=${Date.now()}`);
        const first = await mod.loadEnhancementBootstrap();
        assert.deepEqual(first, initialBootstrap);
        assert.equal(fetchCount, 0);

        const refreshed = await mod.loadEnhancementBootstrap({ force: true });
        assert.deepEqual(refreshed, refreshedBootstrap);
        assert.equal(fetchCount, 1);
        assert.deepEqual(globalThis.window.__reactusAdminBootstrap, refreshedBootstrap);
        assert.equal(dispatched.length, 1);
        assert.equal(dispatched[0].type, 'reactus:bootstrap-updated');
    } finally {
        globalThis.window = originalWindow;
        globalThis.document = originalDocument;
        globalThis.fetch = originalFetch;
    }
});

test('frontend removes 900ms month-reload timeout and unnecessary location.reload() calls (H-8)', async () => {
    const [monthView, drag, settings, admin] = await Promise.all([
        readFile(new URL('../public/common/admin-calendar-month-view.js', import.meta.url), 'utf8'),
        readFile(new URL('../public/common/admin-calendar-drag.js', import.meta.url), 'utf8'),
        readFile(new URL('../public/common/admin-calendar-settings.js', import.meta.url), 'utf8'),
        readFile(new URL('../public/admin.js', import.meta.url), 'utf8'),
    ]);

    assert.doesNotMatch(monthView, /setTimeout\([^)]*900/);
    assert.match(monthView, /reactus:schedules-mutated/);
    assert.doesNotMatch(drag, /location\.reload\(/);
    assert.doesNotMatch(settings, /location\.reload\(/);
    assert.match(admin, /chooseDeleteScope/);
    assert.doesNotMatch(admin, /キャンセル: この回だけ削除/);
});
