import { expect, onTestFinished, test } from '@rstest/core';
import { createFrontend, frontendText } from '../helpers/frontend.mjs';

const settingsTemplate = await frontendText('scripts/extensions/quick-reply/html/settings.html');

async function withQuickReplies(run) {
    const { window, load, startHost, close } = await createFrontend();
    onTestFinished(close);
    await startHost();
    const main = await load('script.js');
    const extensions = await load('scripts/extensions.js');
    const feature = await load('scripts/extensions/quick-reply/index.js');
    const { QuickReplySet } = await load('scripts/extensions/quick-reply/src/QuickReplySet.js');
    let settingsReads = 0;
    let response = () => window.Response.json({ quickReplyPresets: [] });
    window.fetch = async url => {
        if (url === '/api/settings/get') {
            settingsReads++;
            return response();
        }
        expect(url).toBe('/scripts/extensions/quick-reply/html/settings.html');
        return new window.Response(settingsTemplate);
    };
    await run({
        window, main, extensions, feature, QuickReplySet,
        settingsReads: () => settingsReads,
        setResponse: next => { response = next; },
    });
}

const linkedPresets = () => [{
    name: 'Legacy', version: 1, quickActionEnabled: true, placeBeforeInputEnabled: true, AutoInputInject: true,
    quickReplySlots: [{
        label: 'Greeting', title: 'Legacy title', mes: 'Hello', hidden: false,
        autoExecute_userMessage: true, automationId: 'legacy-greeting',
        contextMenu: [{ preset: 'Later', chain: true }],
    }],
}, {
    name: 'Later', version: 2, qrList: [{ id: 7, label: 'Follow-up', message: 'Continue', contextList: [] }],
}];

function assertLinkedPresets(QuickReplySet) {
    const legacy = QuickReplySet.get('Legacy');
    const later = QuickReplySet.get('Later');
    expect(legacy.disableSend).toBe(true);
    expect(legacy.placeBeforeInput).toBe(true);
    expect(legacy.injectInput).toBe(true);
    const greeting = legacy.qrList[0];
    expect(greeting.id).toBe(1);
    expect(greeting.label).toBe('Greeting');
    expect(greeting.title).toBe('Legacy title');
    expect(greeting.message).toBe('Hello');
    expect(greeting.executeOnUser).toBe(true);
    expect(greeting.automationId).toBe('legacy-greeting');
    expect(greeting.contextList[0].set, 'Forward context links resolve after every set is registered').toBe(later);
    expect(greeting.contextList[0].isChained).toBe(true);
}

test('quick-reply activation consumes the startup presets once without reading settings again', async () => {
    await withQuickReplies(async ({ window, main, extensions, feature, QuickReplySet, settingsReads }) => {
        extensions.extension_settings.quickReply = { quickReplyEnabled: true, selectedPreset: 'Legacy' };
        main.primeQuickReplyPresetsSnapshot(linkedPresets());
        await feature.init();
        expect(settingsReads()).toBe(0);
        assertLinkedPresets(QuickReplySet);
        expect(feature.quickReplyApi.settings.config.setList[0].set).toBe(QuickReplySet.get('Legacy'));
        await window.executeQuickReplyByName('Legacy.Greeting');
        expect(window.document.querySelector('#send_textarea').value, 'The migrated reply executes through its initialized set').toBe('Hello ');
        expect(main.consumeQuickReplyPresetsSnapshot(), 'Consumed startup data is no longer retained').toBeNull();
    });
});

test('empty startup presets are consumed, and a subsequent activation reads fresh settings', async () => {
    await withQuickReplies(async ({ window, main, extensions, feature, QuickReplySet, settingsReads, setResponse }) => {
        main.primeQuickReplyPresetsSnapshot([]);
        await feature.init();
        expect(settingsReads(), 'An empty snapshot is a loaded result, not a cache miss').toBe(0);
        expect(QuickReplySet.list.length).toBe(0);

        extensions.extension_settings.quickReplyV2 = { isEnabled: false, config: { setList: [] } };
        setResponse(() => window.Response.json({ quickReplyPresets: linkedPresets() }));
        await feature.init();
        expect(settingsReads()).toBe(1);
        assertLinkedPresets(QuickReplySet);
    });
});

test('discarded startup presets cannot be reused by later quick-reply activation', async () => {
    await withQuickReplies(async ({ window, main, feature, QuickReplySet, settingsReads, setResponse }) => {
        main.primeQuickReplyPresetsSnapshot([{ name: 'Stale', version: 2, qrList: [] }]);
        main.primeQuickReplyPresetsSnapshot(null);
        setResponse(() => window.Response.json({ quickReplyPresets: linkedPresets() }));
        await feature.init();
        expect(settingsReads()).toBe(1);
        expect(QuickReplySet.get('Stale')).toBeUndefined();
        assertLinkedPresets(QuickReplySet);
    });
});

test('quick-reply settings failures reject activation without retrying or using stale presets', async () => {
    await withQuickReplies(async ({ window, main, feature, QuickReplySet, settingsReads, setResponse }) => {
        setResponse(() => new window.Response('Unavailable', { status: 503 }));
        await expect(feature.init()).rejects.toThrow(/Quick Reply settings request failed with status 503/);
        expect(settingsReads()).toBe(1);
        expect(QuickReplySet.list.length).toBe(0);

        setResponse(() => new window.Response('{broken', { headers: { 'Content-Type': 'application/json' } }));
        // Chromium rejects Response.json() with SyntaxError; WebKit rejects with a SyntaxError DOMException.
        await expect(feature.init()).rejects.toSatisfy(
            error => error instanceof window.SyntaxError
                || (error instanceof window.DOMException && error.name === 'SyntaxError'),
        );
        expect(settingsReads(), 'A parse failure is not silently retried').toBe(2);

        main.primeQuickReplyPresetsSnapshot([{ name: 'Malformed', version: 1 }]);
        await expect(feature.init()).rejects.toThrow(window.TypeError);
        expect(settingsReads(), 'An invalid startup snapshot must not fall back to a second settings load').toBe(2);
        expect(main.consumeQuickReplyPresetsSnapshot()).toBeNull();
    });
});
