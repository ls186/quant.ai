// Run after the login dialog is parsed and before the session bootstrap updates it.
(() => {
    'use strict';
    const storageKey = 'quant.ui.locale';
    const english = window.QuantModuleLocale && window.QuantEnglish;
    let locale = 'zh-CN';
    try {
        if (english && localStorage.getItem(storageKey) === 'en-US') locale = 'en-US';
    } catch { /* Storage is optional, including in private browsing. */ }

    function t(source, values) {
        const text = locale !== 'en-US' ? source
            : Object.hasOwn(english, source) ? english[source] : modules.message(source);
        if (!values) return text;
        return text.replace(/\{(\w+)\}/g, (match, key) => Object.hasOwn(values, key) ? String(values[key]) : match);
    }

    // Keep bindings on the original elements. Removed rows can be garbage collected.
    const bindings = new WeakMap();
    const boundSources = new WeakMap();
    function updateText(element, format) {
        const text = format(t);
        if (element.textContent !== text) element.textContent = text;
        if (element.hasAttribute('data-i18n-title')) element.title = text;
    }

    function bind(element, source, values) {
        if (!element) return;
        const format = typeof source === 'function' ? source : () => t(source, values);
        bindings.set(element, format);
        if (typeof source === 'string' && !values) boundSources.set(element, source);
        else boundSources.delete(element);
        element.setAttribute('data-i18n', '');
        updateText(element, format);
    }

    const attributes = new WeakMap();
    function apply(root) {
        for (const el of root.querySelectorAll('[data-i18n]')) {
            const format = bindings.get(el);
            if (format) updateText(el, format);
            else bind(el, el.textContent);
        }
        for (const el of root.querySelectorAll('[data-i18n-attrs]')) {
            if (!attributes.has(el)) {
                const names = ['aria-label', 'title', 'data-label'].filter(name => el.hasAttribute(name));
                attributes.set(el, names.map(name => [name, el.getAttribute(name)]));
            }
            for (const [name, source] of attributes.get(el)) el.setAttribute(name, t(source));
        }
    }

    const modules = window.QuantModuleLocale;
    function render() {
        document.documentElement.lang = locale;
        apply(document);
        for (const picker of document.querySelectorAll('[data-language-picker]')) {
            picker.value = locale;
            picker.hidden = !english;
        }
        window.QuantUI?.SyncHealth?.render();
        modules?.render();
        document.dispatchEvent(new CustomEvent('quant:locale', { detail: locale }));
    }

    for (const picker of document.querySelectorAll('[data-language-picker]')) {
        picker.addEventListener('change', () => {
            locale = english && picker.value === 'en-US' ? 'en-US' : 'zh-CN';
            try { localStorage.setItem(storageKey, locale); } catch { /* Keep the in-page preference. */ }
            render();
        });
    }
    window.QuantI18n = {
        t, bind, apply,
        boundSource: element => boundSources.get(element),
        message: modules?.message || (text => text),
        sourceText: modules?.sourceText || (node => node?.textContent || ''),
        sourceAttr: modules?.source || ((el, name) => el.getAttribute(name)),
    };
    document.addEventListener('DOMContentLoaded', () => apply(document));
    render();
})();
