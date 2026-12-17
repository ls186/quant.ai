/**
 * 全局看盘屏幕控制 (QuantUI.ScreenControls)
 * 1. 全屏切换（Fullscreen API，兼容 webkit 前缀，实时同步按钮状态）
 * 2. 防息屏常亮（Screen Wake Lock API，打开页面默认开启，首次交互兜底 + 切回前台自动续签 + 本地记忆）
 */
(function () {
    'use strict';

    const WAKE_PREF_KEY = 'quant.ui.wakelock';
    const t = (key, params) => (window.QuantI18n ? window.QuantI18n.t(key, params) : key);

    let wakeSentinel = null;
    let wakeEnabled = true;
    let wakePendingGesture = false;
    let gestureListenersBound = false;
    let requestingWake = false;

    try {
        wakeEnabled = localStorage.getItem(WAKE_PREF_KEY) !== 'off';
    } catch {
        wakeEnabled = true;
    }

    function showToast(title, message, type = 'info') {
        if (window.monitor && typeof window.monitor.showToast === 'function') {
            window.monitor.showToast(title, message, type);
        }
    }

    function isWakeLockSupported() {
        return typeof navigator !== 'undefined' && Boolean(navigator.wakeLock && typeof navigator.wakeLock.request === 'function');
    }

    function getFullscreenElement() {
        return document.fullscreenElement || document.webkitFullscreenElement || document.msFullscreenElement || null;
    }

    function isFullscreenSupported() {
        const el = document.documentElement;
        return Boolean(
            document.fullscreenEnabled
            || document.webkitFullscreenEnabled
            || el?.requestFullscreen
            || el?.webkitRequestFullscreen
        );
    }

    function syncFullscreenButton() {
        const btn = document.getElementById('page-fullscreen-btn');
        if (!btn) return;
        const active = Boolean(getFullscreenElement());
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-pressed', String(active));
        const label = active ? t('退出全屏') : t('全屏');
        btn.title = active ? t('退出页面全屏 (ESC)') : t('进入页面全屏看盘');
        btn.setAttribute('aria-label', btn.title);
        const textEl = btn.querySelector('.top-tool-label');
        if (textEl) textEl.textContent = label;
        const iconEnter = btn.querySelector('[data-fs-icon="enter"]');
        const iconExit = btn.querySelector('[data-fs-icon="exit"]');
        if (iconEnter) iconEnter.hidden = active;
        if (iconExit) iconExit.hidden = !active;
    }

    async function toggleFullscreen() {
        const active = Boolean(getFullscreenElement());
        try {
            if (active) {
                if (document.exitFullscreen) await document.exitFullscreen();
                else if (document.webkitExitFullscreen) await document.webkitExitFullscreen();
            } else {
                const target = document.documentElement;
                if (target.requestFullscreen) await target.requestFullscreen();
                else if (target.webkitRequestFullscreen) await target.webkitRequestFullscreen();
                else {
                    showToast(t('页面全屏'), t('当前浏览器不支持原生全屏，可使用图表最大化模式'), 'info');
                    return false;
                }
            }
            syncFullscreenButton();
            return true;
        } catch {
            showToast(t('页面全屏'), t('当前浏览器限制了全屏切换，请稍后重试或使用图表最大化'), 'warning');
            syncFullscreenButton();
            return false;
        }
    }

    function syncWakeLockButton() {
        const btn = document.getElementById('page-wakelock-btn');
        if (!btn) return;
        const supported = isWakeLockSupported();
        let state = 'off';
        if (!supported) state = 'unsupported';
        else if (!wakeEnabled) state = 'off';
        else if (wakeSentinel && !wakeSentinel.released) state = 'active';
        else state = 'pending';

        btn.dataset.wakelockState = state;
        btn.classList.toggle('is-active', state === 'active');
        btn.classList.toggle('is-pending', state === 'pending');
        btn.setAttribute('aria-pressed', String(wakeEnabled && supported));

        const labelEl = btn.querySelector('.top-tool-label');
        if (state === 'active') {
            btn.title = t('防息屏常亮已开启（点击关闭）');
            if (labelEl) labelEl.textContent = t('常亮');
        } else if (state === 'pending') {
            btn.title = t('防息屏待激活：点击页面任意处自动保持常亮');
            if (labelEl) labelEl.textContent = t('常亮');
        } else if (state === 'unsupported') {
            btn.title = t('当前浏览器环境不支持屏幕常亮锁');
            if (labelEl) labelEl.textContent = t('常亮');
        } else {
            btn.title = t('防息屏常亮已关闭（点击开启）');
            if (labelEl) labelEl.textContent = t('常亮');
        }
        btn.setAttribute('aria-label', btn.title);
    }

    function bindGestureRetry() {
        if (gestureListenersBound) return;
        gestureListenersBound = true;
        const retry = () => {
            gestureListenersBound = false;
            window.removeEventListener('pointerdown', retry, true);
            window.removeEventListener('keydown', retry, true);
            if (wakeEnabled && document.visibilityState === 'visible') {
                void acquireWakeLock({ silent: true });
            }
        };
        window.addEventListener('pointerdown', retry, { capture: true, passive: true });
        window.addEventListener('keydown', retry, { capture: true, passive: true });
    }

    async function acquireWakeLock(options = {}) {
        if (!wakeEnabled || !isWakeLockSupported()) {
            syncWakeLockButton();
            return false;
        }
        if (document.visibilityState !== 'visible') {
            syncWakeLockButton();
            return false;
        }
        if (wakeSentinel && !wakeSentinel.released) {
            syncWakeLockButton();
            return true;
        }
        if (requestingWake) return false;
        requestingWake = true;
        try {
            const sentinel = await navigator.wakeLock.request('screen');
            wakeSentinel = sentinel;
            wakePendingGesture = false;
            sentinel.addEventListener('release', () => {
                if (wakeSentinel === sentinel) wakeSentinel = null;
                syncWakeLockButton();
            });
            syncWakeLockButton();
            return true;
        } catch {
            wakeSentinel = null;
            wakePendingGesture = true;
            bindGestureRetry();
            syncWakeLockButton();
            if (!options.silent) {
                showToast(t('防息屏常亮'), t('浏览器要求先交互一次页面，轻触屏幕后将自动保持常亮'), 'info');
            }
            return false;
        } finally {
            requestingWake = false;
        }
    }

    async function releaseWakeLock() {
        wakePendingGesture = false;
        const prev = wakeSentinel;
        wakeSentinel = null;
        if (prev && !prev.released) {
            try { await prev.release(); } catch {}
        }
        syncWakeLockButton();
    }

    async function setWakeLockEnabled(enabled, options = {}) {
        wakeEnabled = Boolean(enabled);
        try {
            localStorage.setItem(WAKE_PREF_KEY, wakeEnabled ? 'on' : 'off');
        } catch {}
        if (!isWakeLockSupported()) {
            syncWakeLockButton();
            if (!options.silent) {
                showToast(t('防息屏常亮'), t('当前浏览器或非 HTTPS 环境不支持屏幕常亮锁'), 'warning');
            }
            return false;
        }
        if (wakeEnabled) {
            const ok = await acquireWakeLock({ silent: options.silent });
            if (ok && !options.silent) {
                showToast(t('防息屏常亮'), t('已开启屏幕常亮，看盘期间不会自动息屏'), 'success');
            }
            return ok;
        }
        await releaseWakeLock();
        if (!options.silent) {
            showToast(t('防息屏常亮'), t('已关闭防息屏常亮，恢复系统默认息屏策略'), 'info');
        }
        return true;
    }

    function init() {
        const fsBtn = document.getElementById('page-fullscreen-btn');
        const wlBtn = document.getElementById('page-wakelock-btn');

        fsBtn?.addEventListener('click', () => void toggleFullscreen());
        wlBtn?.addEventListener('click', () => {
            if (wakeEnabled && wakePendingGesture && isWakeLockSupported()) {
                void acquireWakeLock({ silent: false });
            } else {
                void setWakeLockEnabled(!wakeEnabled, { silent: false });
            }
        });

        document.addEventListener('fullscreenchange', syncFullscreenButton);
        document.addEventListener('webkitfullscreenchange', syncFullscreenButton);
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible' && wakeEnabled) {
                void acquireWakeLock({ silent: true });
            } else {
                syncWakeLockButton();
            }
        });
        document.addEventListener('quant:locale', () => {
            syncFullscreenButton();
            syncWakeLockButton();
        });

        syncFullscreenButton();
        syncWakeLockButton();

        // 打开页面自动申请禁止息屏（默认开启）
        if (wakeEnabled) {
            void acquireWakeLock({ silent: true });
        }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }

    window.QuantUI = window.QuantUI || {};
    window.QuantUI.ScreenControls = {
        toggleFullscreen,
        setWakeLockEnabled,
        acquireWakeLock,
        releaseWakeLock,
        getState: () => ({
            fullscreen: Boolean(getFullscreenElement()),
            fullscreenSupported: isFullscreenSupported(),
            wakeLockSupported: isWakeLockSupported(),
            wakeLockEnabled: wakeEnabled,
            wakeLockActive: Boolean(wakeSentinel && !wakeSentinel.released),
            wakeLockPending: wakePendingGesture,
        }),
    };
})();
