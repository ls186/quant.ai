// The dashboard also renders dynamic tables and tooltips outside the explicit bindings.
// Only known messages are localized. Never rewrite markup, form values or API payloads.
(() => {
    'use strict';
    if (!window.QuantEnglish || !window.QuantModuleEnglish) return;
    const catalog = { ...window.QuantModuleEnglish, ...window.QuantEnglish };

    const han = /\p{Script=Han}/u;
    const normalize = value => value.trim().replace(/\s+/g, ' ');
    const exact = new Map();
    const templates = new Map();
    const originals = new WeakMap();
    const displayAttrs = ['title', 'placeholder', 'aria-label', 'alt', 'data-label', 'aria-description', 'data-tooltip'];
    const skip = 'script,style,noscript,pre,code,[contenteditable],[translate="no"],[data-language-picker],.decision-markdown,.tokenized-contract-result-md';
    const english = () => document.documentElement.lang === 'en-US';

    for (const [key, value] of Object.entries(catalog)) {
        if (!key.includes('@')) {
            exact.set(normalize(key), value);
            continue;
        }
        // Index variable messages by their first literal character. Match fixed parts
        // with indexOf so repeated placeholders never cause regexp backtracking.
        const parts = key.split('@');
        const first = key[0];
        if (!templates.has(first)) templates.set(first, []);
        templates.get(first).push({ parts, value, size: parts.join('').length });
    }
    function capture(text, parts) {
        if (!text.startsWith(parts[0]) || !text.endsWith(parts.at(-1))) return;
        const values = [];
        let cursor = parts[0].length;
        for (let i = 1; i < parts.length; i++) {
            const part = parts[i];
            const end = i === parts.length - 1 ? text.length - part.length : text.indexOf(part, cursor);
            if (end < cursor) return;
            values.push(text.slice(cursor, end));
            cursor = end + part.length;
        }
        return values;
    }

    function translate(text, depth = 0) {
        if (typeof text !== 'string' || !han.test(text) || depth > 4) return text;
        const key = normalize(text);
        const direct = exact.get(key);
        if (direct !== undefined) return text.replace(text.trim(), () => direct);
        // Config search results retain the original setting key in both languages.
        const setting = /^(.+) (\([A-Z][A-Z0-9]*_[A-Z0-9_]+\))$/.exec(key);
        if (setting && exact.has(setting[1])) {
            return text.replace(text.trim(), () => exact.get(setting[1]) + ' ' + setting[2]);
        }
        if (key.endsWith(' ↗')) return translate(key.slice(0, -2), depth + 1) + ' ↗';
        if (key.length > 1500) return text;

        // Try the most specific literal first, including messages with a leading value.
        let best;
        const trimmed = text.trim();
        for (const prefix of [key[0], '@']) {
            for (const entry of templates.get(prefix) || []) {
                if (best && best.size >= entry.size) continue;
                const fields = capture(trimmed, entry.parts) || (key !== trimmed && capture(key, entry.parts));
                if (fields) best = { ...entry, fields };
            }
        }
        if (best) {
            let index = 0;
            const output = best.value.replace(/@/g, () => translate(best.fields[index++], depth + 1));
            return text.replace(trimmed, () => output);
        }
        // Several renderers join independent status strings and hints at runtime.
        // Keep slashes inside a complete warning (for example CPI / payrolls).
        const parts = text.includes('；') ? text.split(/(；)/) : text.split(/( · | \| | \/ |\n|。\s*)/);
        if (parts.length === 1) return text;
        const translated = parts.map((part, i) => i % 2 ? part : translate(part, depth + 1));
        if (!translated.some((part, i) => part !== parts[i])) return text;
        return translated.map((part, i) => i % 2 && part === '；' ? '; ' : part).join('');
    }

    function source(node, name) {
        if (!node) return '';
        const value = name ? node.getAttribute(name) : node.nodeValue;
        const entry = originals.get(node)?.get(name);
        return entry && entry.rendered === value ? entry.source : value;
    }

    function sourceText(node) {
        if (!node) return '';
        if (node.nodeType === Node.TEXT_NODE) return source(node);
        if (node.nodeType !== Node.ELEMENT_NODE) return '';
        if (node.hasAttribute('data-i18n')) return window.QuantI18n.boundSource(node) ?? node.textContent;
        return Array.from(node.childNodes, sourceText).join('');
    }

    function localize(node, name) {
        const raw = source(node, name);
        if (!raw || !han.test(raw)) return;
        const next = english() ? translate(raw) : raw;
        const current = name ? node.getAttribute(name) : node.nodeValue;
        if (current === next) return;
        if (!originals.has(node)) originals.set(node, new Map());
        originals.get(node).set(name, { source: raw, rendered: next });
        if (name) node.setAttribute(name, next);
        else node.nodeValue = next;
    }

    function visit(node) {
        if (node.nodeType === Node.TEXT_NODE) {
            const parent = node.parentElement;
            if (parent && !parent.matches('[data-i18n],textarea,option:not([value])')) localize(node);
            return;
        }
        if (node.nodeType !== Node.ELEMENT_NODE || node.matches(skip)) return;
        if (!node.hasAttribute('data-i18n-attrs')) {
            for (const name of displayAttrs) if (node.hasAttribute(name)) localize(node, name);
        }
        for (const child of node.childNodes) visit(child);
    }

    const observer = new MutationObserver(records => {
        const added = new Set();
        for (const record of records) {
            if (!record.target.isConnected) continue;
            if (record.type === 'childList') {
                for (const node of record.addedNodes) if (node.isConnected) added.add(node);
            } else if (record.type === 'characterData') {
                added.add(record.target);
            } else if (!record.target.closest(skip) && !record.target.hasAttribute('data-i18n-attrs')) {
                localize(record.target, record.attributeName);
            }
        }
        for (const node of added) {
            if (!added.has(node.parentNode) && !node.parentElement?.closest(skip)) visit(node);
        }
    });

    let observing = false;
    function render() {
        if (!observing && !english()) return;
        observer.disconnect();
        visit(document.body);
        observing = english();
        if (observing) observer.observe(document.body, {
            subtree: true, childList: true, characterData: true, attributeFilter: displayAttrs,
        });
    }

    window.QuantModuleLocale = {
        render, sourceText, source,
        message: value => english() ? translate(value) : value,
    };
})();
