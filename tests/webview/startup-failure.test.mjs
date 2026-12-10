import { expect, onTestFinished, test } from '@rstest/core';
import { importFrontend } from '../helpers/frontend.mjs';
import { HOSTS } from '../helpers/host-identity.mjs';

async function createBrowserHostFrame() {
    const frame = document.createElement('iframe');
    frame.src = '/__test/frontend.html';
    const loaded = new Promise(resolve => frame.addEventListener('load', resolve, { once: true }));
    document.documentElement.append(frame);
    onTestFinished(() => frame.remove());
    await loaded;
    const win = frame.contentWindow;
    win.history.replaceState(null, '', '/');
    Object.defineProperty(win, '__TAURITAVERN_HOST__', { value: Object.freeze({ ...HOSTS.browser }) });
    return { frame, window: win, load: path => importFrontend(path, win) };
}

function waitForHostElement(win, id) {
    const existing = win.document.getElementById(id);
    if (existing) return Promise.resolve(existing);
    return new Promise(resolve => {
        const observer = new win.MutationObserver(() => {
            const host = win.document.getElementById(id);
            if (host) {
                observer.disconnect();
                resolve(host);
            }
        });
        observer.observe(win.document.body, { childList: true });
    });
}

async function waitForCondition(check, timeoutMs = 3000) {
    const deadline = Date.now() + timeoutMs;
    while (!check()) {
        if (Date.now() > deadline) throw new Error('Timed out waiting for condition');
        await new Promise(resolve => setTimeout(resolve, 10));
    }
}

test('browser readiness failure stops init.js, removes the splash and keeps recovery actions isolated', async () => {
    const { window: win, load } = await createBrowserHostFrame();
    const originalFetch = win.fetch.bind(win);
    const reported = [];
    win.console.error = (...args) => reported.push(args);
    win.reportError = () => {};
    win.fetch = async (url, options) => {
        if (String(url) === '/__tt/session') {
            return new win.Response('authentication required', { status: 401 });
        }
        return originalFetch(url, options);
    };

    const copied = [];
    let copyFailure = null;
    Object.defineProperty(win.navigator, 'clipboard', {
        configurable: true,
        value: {
            writeText: text => {
                copied.push(text);
                return copyFailure ? Promise.reject(copyFailure) : Promise.resolve();
            },
        },
    });

    const dialogReady = waitForHostElement(win, 'tt-startup-failure');
    await load('init.js');
    const host = await dialogReady;

    expect(win.__TAURI_RUNNING__).toBeUndefined();
    expect(win.document.getElementById('preloader')).toBeNull();
    const root = host.shadowRoot;
    const dialog = root.querySelector('dialog');
    expect(dialog.open).toBe(true);
    expect(root.getElementById('title').textContent).toBe('TauriTavern could not start');
    expect(root.querySelector('pre').textContent).toContain('HTTP 401');
    expect(host.querySelector('button'), 'failure controls are isolated from page selectors').toBeNull();
    expect(host.style.all, 'inherited page styles cannot suppress the failure host').toBe('initial');
    expect(reported.length, 'the original startup error is still reported').toBeGreaterThan(0);

    // Exercise XSS escaping, stage reporting, clipboard copy/error and safe-mode failure in the dialog.
    const { showStartupError } = await load('startup-error.js');
    const cause = new win.Error('SSE session mismatch <img src=x onerror=alert(1)>');
    win.__TAURITAVERN_STARTUP_STAGE__ = 'host-readiness';
    showStartupError(cause);

    const updatedHost = win.document.getElementById('tt-startup-failure');
    const updatedRoot = updatedHost.shadowRoot;
    const details = updatedRoot.querySelector('pre').textContent;
    expect(details).toContain(cause.message);
    expect(details).toContain('Stage: host-readiness');
    expect(updatedRoot.querySelector('img'), 'error text is not interpreted as HTML').toBeNull();

    const button = name => updatedRoot.querySelector(`button[name=${name}]`);
    expect(updatedRoot.activeElement, 'reloading is the default action').toBe(button('reload'));

    button('copy').click();
    await waitForCondition(() => button('copy').textContent === 'Copied!');
    expect(copied[0], 'copy uses the same stage, message and stack as the dialog').toBe(details);

    copyFailure = new win.Error('Clipboard permission denied');
    button('copy').click();
    const errorEl = updatedRoot.getElementById('error');
    await waitForCondition(() => !errorEl.hidden && errorEl.textContent.includes('Clipboard permission denied'));
    expect(updatedRoot.querySelector('pre').textContent, 'a failed action keeps the startup error').toContain(cause.message);

    button('safe-mode').click();
    await waitForCondition(() => errorEl.textContent.includes("Couldn't enter safe mode"));
    expect(win.document.getElementById('tt-startup-failure'), 'a failed action does not replace recovery UI').toBe(updatedHost);
});
