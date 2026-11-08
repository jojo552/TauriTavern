import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { Window } from 'happy-dom';
import { installHostIdentity } from '../helpers/host-identity.mjs';

// Drive init.js itself, with only the three heavyweight application imports replaced.
test('browser readiness failure stops startup and replaces the splash with a reloadable failure dialog', async () => {
    const window = new Window({ url: 'http://localhost/' });
    installHostIdentity({ platform: 'browser', kind: 'web' }, window);
    window.document.body.innerHTML = '<div id="preloader"></div>';
    const cause = new Error('SSE session mismatch <img src=x onerror=alert(1)>');
    window.__TAURITAVERN_STARTUP_STAGE__ = 'host-readiness';
    const calls = [];
    const reported = [];
    let completeCopy;
    let copyFailure = null;
    const modules = new Map();
    const failed = new Promise(resolve => {
        const observer = new window.MutationObserver(() => {
            const host = window.document.getElementById('tt-startup-error');
            if (host) {
                observer.disconnect();
                resolve(host);
            }
        });
        observer.observe(window.document.body, { childList: true });
    });
    window.console.error = (...args) => reported.push(args);
    function getModule(url) {
        const key = url.href;
        if (!modules.has(key)) {
            modules.set(key, new vm.SourceTextModule(readFileSync(url, 'utf8'), {
                context: window,
                identifier: key,
                importModuleDynamically: async specifier => {
                    calls.push(specifier);
                    if (specifier === './scripts/tauri/startup/safe-mode.js') {
                        throw new TypeError('Failed to fetch dynamically imported module');
                    }
                    const exports = specifier === './tauri-bridge.js' ? ['writeClipboardText'] : [];
                    const module = new vm.SyntheticModule(exports, function () {
                        if (specifier === './tauri-bridge.js') {
                            this.setExport('writeClipboardText', text => {
                                completeCopy(text);
                                return copyFailure ? Promise.reject(copyFailure) : Promise.resolve();
                            });
                        }
                        if (specifier === './tauri-main.js') {
                            window.__TAURITAVERN_MAIN_READY__ = Promise.reject(cause);
                        }
                    }, { context: window });
                    await module.link(() => {});
                    await module.evaluate();
                    return module;
                },
            }));
        }
        return modules.get(key);
    }
    try {
        const entry = getModule(new URL('../../src/init.js', import.meta.url));
        await entry.link((specifier, owner) => getModule(new URL(specifier, owner.identifier)));
        await entry.evaluate();
        const host = await failed;
        assert.deepEqual(calls, ['./lib.js', './tauri-main.js']);
        assert.equal(window.document.getElementById('preloader'), null);
        const root = host.shadowRoot;
        const dialog = root.querySelector('dialog');
        assert.equal(dialog.open, true);
        const details = root.querySelector('pre').textContent;
        assert.ok(details.includes(cause.message));
        assert.ok(details.includes('Stage: host-readiness'));
        assert.ok(details.includes(cause.stack));
        assert.equal(root.querySelector('img'), null, 'error text is not interpreted as HTML');
        assert.equal(root.getElementById('title').textContent, 'TauriTavern could not start');
        assert.equal(host.querySelector('button'), null, 'failure controls are isolated from page selectors');
        assert.equal(host.style.all, 'initial', 'inherited page styles cannot suppress the failure host');
        assert.ok(reported.some(args => args.includes(cause)), 'the original startup error is still reported');
        const button = name => root.querySelector(`button[name=${name}]`);
        assert.equal(root.activeElement, button('reload'), 'reloading is the default action');
        const copied = new Promise(resolve => { completeCopy = resolve; });
        button('copy').click();
        assert.equal(await copied, details, 'copy uses the same stage, message and stack as the dialog');
        await window.happyDOM.waitUntilComplete();
        assert.equal(button('copy').textContent, 'Copied!');
        assert.deepEqual(calls, ['./lib.js', './tauri-main.js', './tauri-bridge.js'], 'the clipboard bridge loads only after clicking Copy');
        copyFailure = new Error('Clipboard permission denied');
        const denied = new Promise(resolve => { completeCopy = resolve; });
        button('copy').click();
        await denied;
        await window.happyDOM.waitUntilComplete();
        const error = root.getElementById('error');
        assert.equal(error.hidden, false);
        assert.ok(error.textContent.includes(copyFailure.message));
        assert.ok(root.querySelector('pre').textContent.includes(cause.message), 'a failed action keeps the startup error');
        button('safe-mode').click();
        await window.happyDOM.waitUntilComplete();
        assert.ok(error.textContent.includes('Failed to fetch dynamically imported module'),
            'safe mode loads its module only when chosen, and a failed load stays in the dialog');
        assert.equal(window.document.getElementById('tt-startup-error'), host, 'a failed action does not replace recovery UI');
        let reloads = 0;
        window.location.reload = () => { reloads += 1; };
        button('reload').click();
        assert.equal(reloads, 1, 'recovery is an explicit page reload, not a replayed command');
    } finally {
        await window.happyDOM.close();
    }
});
