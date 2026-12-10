import { expect, onTestFinished, test } from '@rstest/core';
import { createFrontend } from '../helpers/frontend.mjs';

// The splash markup ships in index.html; drive the real markup with the real module.
test('boot splash progress only advances and the cover is removed after startup completes', async () => {
    const { window, load, close } = await createFrontend();
    onTestFinished(close);
    const timers = [];
    window.setTimeout = callback => {
        timers.push(callback);
        return timers.length;
    };
    const { setBootProgress, finishBootSplash } = await load('boot-splash.js');
    const splash = window.document.getElementById('preloader');
    const track = splash.querySelector('[role="progressbar"]');
    setBootProgress(0.48, 'Loading core data');
    setBootProgress(0.3, 'Earlier stage');
    expect(track.getAttribute('aria-valuenow'), 'progress never moves backwards').toBe('48');
    expect(splash.querySelector('.tt-boot-splash__percent').textContent).toBe('48%');
    expect(splash.querySelector('.tt-boot-splash__text').textContent).toBe('Earlier stage');
    finishBootSplash();
    expect(track.getAttribute('aria-valuenow')).toBe('100');
    expect(splash.getAttribute('aria-busy')).toBe('false');
    expect(window.document.getElementById('preloader'), 'the cover fades before it is removed').toBeTruthy();
    timers.forEach(callback => callback());
    expect(window.document.getElementById('preloader')).toBeNull();
    setBootProgress(0.9, 'late');
    finishBootSplash();
});
