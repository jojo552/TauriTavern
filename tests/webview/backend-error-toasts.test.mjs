import { expect, onTestFinished, test } from '@rstest/core';
import { createFrontend } from '../helpers/frontend.mjs';

test('backend errors wait for the application consumer, deduplicate and render untrusted messages as text', async () => {
    const { window, host, load, startHost, close } = await createFrontend();
    onTestFinished(close);
    await startHost();
    const emit = message => host.emit('tauritavern-backend-error', { message });
    const earlyMarkup = '<img src="test-only" onerror="alert(1)">';
    emit('Early maintenance failure');
    emit('Early maintenance failure');
    emit(earlyMarkup);
    expect(window.document.querySelectorAll('.toast-error').length).toBe(0);

    await load('script.js');
    const messages = () => Array.from(window.document.querySelectorAll('.toast-error .toast-message'));
    expect(messages().map(element => element.textContent).sort()).toEqual(['Early maintenance failure', earlyMarkup].sort());
    expect(messages().find(element => element.textContent === earlyMarkup).querySelector('img')).toBeNull();

    // An extension can alter global toastr options; this error channel must still be text-only.
    window.toastr.options.escapeHtml = false;
    const liveMarkup = '<b>Live backend failure</b>';
    emit(liveMarkup);
    emit(liveMarkup);
    expect(messages().length).toBe(3);
    const live = messages().find(element => element.textContent === liveMarkup);
    expect(live).toBeTruthy();
    expect(live.querySelector('b')).toBeNull();
});
