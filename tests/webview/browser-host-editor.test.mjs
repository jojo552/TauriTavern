import { afterAll, afterEach, expect, test } from '@rstest/core';

import { createFrontend } from '../helpers/frontend.mjs';
import { HOSTS } from '../helpers/host-identity.mjs';

const { window, load, close } = await createFrontend({ identity: HOSTS.browser });
const editorRuntime = await load('scripts/tauri/codemirror-editor.js');
editorRuntime.initializeCodeMirrorEditor({ codemirror_editor_enabled: true });

afterAll(() => close());

afterEach(() => {
    Reflect.deleteProperty(window.navigator, 'userAgentData');
    window.document.body.replaceChildren();
});

function setClientHints(value) {
    Object.defineProperty(window.navigator, 'userAgentData', { configurable: true, value });
}

async function mount(text) {
    const source = window.document.createElement('textarea');
    source.value = text;
    window.document.body.append(source);
    const editor = await editorRuntime.mountCodeMirrorEditor(source);
    if (!editor) throw new Error('expected editor');
    return editor;
}

test('a Chromium browser host mounts an editable CodeMirror in a shadow root', async () => {
    setClientHints({ brands: [{ brand: 'Google Chrome', version: '130' }, { brand: 'Chromium', version: '130' }] });
    const editor = await mount('Chromium entry');

    const content = editor.wrapper.shadowRoot?.querySelector('.cm-content');
    expect(content?.textContent).toBe('Chromium entry');
    expect(content?.getAttribute('contenteditable')).toBe('true');
    editor.destroy();
});

test('a browser host without client hints, as in WebKit and Gecko, mounts an editable CodeMirror in the page', async () => {
    setClientHints(undefined);
    const editor = await mount('WebKit entry');

    expect(editor.wrapper.shadowRoot).toBeNull();
    const content = editor.wrapper.querySelector('.cm-content');
    expect(content?.textContent).toBe('WebKit entry');
    expect(content?.getAttribute('contenteditable')).toBe('true');
    editor.destroy();
});
