import { expect, onTestFinished, test } from '@rstest/core';
import { createFrontend, frontendText, importFrontend } from '../helpers/frontend.mjs';
import { HOSTS } from '../helpers/host-identity.mjs';

const ALL_IDS = ['sync', 'frontend-logs', 'backend-logs', 'llm-api-logs', 'reload-frontend'];

async function openHostFrame(host) {
    if (host !== HOSTS.browser) {
        const frontend = await createFrontend({ identity: host });
        onTestFinished(frontend.close);
        await frontend.startHost();
        return frontend;
    }
    const frame = document.createElement('iframe');
    frame.src = '/__test/frontend.html';
    const loaded = new Promise(resolve => frame.addEventListener('load', resolve, { once: true }));
    document.documentElement.append(frame);
    onTestFinished(() => frame.remove());
    await loaded;
    const win = frame.contentWindow;
    win.history.replaceState(null, '', '/');
    Object.defineProperty(win, '__TAURITAVERN_HOST__', { value: Object.freeze({ ...HOSTS.browser }) });
    const originalFetch = win.fetch.bind(win);
    const sourceCreated = Promise.withResolvers();
    win.EventSource = class {
        constructor(url) {
            this.sessionId = new URL(url, win.location.href).searchParams.get('sessionId');
            sourceCreated.resolve(this);
        }
        frame(eventFrame) { this.onmessage({ data: JSON.stringify(eventFrame), lastEventId: '' }); }
        close() {}
    };
    win.fetch = async (url, options) => {
        if (url === '/__tt/auth/status') return win.Response.json({ authenticated: true });
        if (url === '/__tt/session') return win.Response.json({ sessionId: 'shortcut-page', csrfToken: 'shortcut-csrf' });
        if (url === '/__tt/session/close') return win.Response.json(null);
        if (url === '/__tt/invoke') {
            const { command, args } = JSON.parse(options.body);
            if (command === 'read_frontend_template') {
                return win.Response.json(await frontendText(`scripts/templates/${args.name}`));
            }
            if (command === 'backend_error_bridge_ready') return win.Response.json([]);
            return win.Response.json(null);
        }
        return originalFetch(url, options);
    };
    const load = path => importFrontend(path, win);
    const starting = (async () => {
        await load('lib.js');
        await load('tauri-main.js');
        await win.__TAURITAVERN_MAIN_READY__;
    })();
    const source = await sourceCreated.promise;
    source.frame({ type: 'ready', sessionId: source.sessionId });
    await starting;
    return { window: win, load };
}

for (const host of [HOSTS.windows, HOSTS.browser, HOSTS.ios]) {
    test(`${host.platform} quick-access menu and manager honor host capabilities while preserving unavailable saved choices`, async () => {
        const { window: win, load } = await openHostFrame(host);
        if (host.platform === 'ios') {
            win.__TAURITAVERN__.iosPolicy = { scope: 'ios', capabilities: { sync: { lan: false } } };
        }
        const shortcuts = await load('scripts/tauri/setting/extension-menu-shortcuts.js');
        shortcuts.setExtensionMenuShortcutIds(ALL_IDS);
        await shortcuts.renderExtensionMenuShortcuts();

        // Only sync depends on the host: log panels are available everywhere.
        const expected = host.platform === 'windows' ? ALL_IDS : ALL_IDS.slice(1);
        const rendered = () => Array.from(
            win.document.querySelectorAll('#tauritavern_extensions_menu_shortcuts [role="button"]'),
            item => item.id,
        );
        expect(rendered()).toEqual(expected.map(id => `tauritavern_shortcut_${id}`));

        const dialogShown = new Promise(resolve => {
            const observer = new win.MutationObserver(() => {
                const dlg = win.document.querySelector('dialog.tt-tauritavern-panel-popup');
                if (dlg) {
                    observer.disconnect();
                    resolve(dlg);
                }
            });
            observer.observe(win.document.body, { childList: true, subtree: true });
        });

        const managing = shortcuts.openExtensionMenuShortcutsManager();
        const dlg = await dialogShown;
        const toggles = Array.from(dlg.querySelectorAll('input[type="checkbox"]'), input => input.id);
        expect(toggles).toEqual(expected.map(id => `tauritavern_shortcut_toggle_${id}`));
        dlg.querySelector('.popup-button-ok').click();
        await managing;

        expect(shortcuts.getExtensionMenuShortcutIds()).toEqual(ALL_IDS);
        expect(rendered()).toEqual(expected.map(id => `tauritavern_shortcut_${id}`));
    });
}
