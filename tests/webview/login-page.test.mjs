import { expect, onTestFinished, test } from '@rstest/core';

const rawTemplate = await (await fetch('/__test/login.html')).text();
const scriptMatch = rawTemplate.match(/<script[^>]*>([\s\S]*?)<\/script>/);
if (!scriptMatch) throw new Error('login.html is missing its inline script');
const scriptText = scriptMatch[1];
const pageMarkup = rawTemplate
    .replace(/<script[^>]*>[\s\S]*?<\/script>/, '')
    .replaceAll('__NONCE__', 'test-nonce')
    .replaceAll('__LOGO__', 'data:,');

const json = (status, data) => ({ status, ok: status >= 200 && status < 300, json: async () => data });
const settle = async () => {
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));
};

function openPage({ authenticated = false, status, login } = {}) {
    const frame = document.createElement('iframe');
    document.documentElement.append(frame);
    onTestFinished(() => frame.remove());
    const win = frame.contentWindow;
    const doc = frame.contentDocument;
    doc.open();
    doc.write(pageMarkup);
    doc.close();

    const calls = [];
    const navigations = [];
    const fakeFetch = async (url, options = {}) => {
        calls.push({ url, options });
        switch (url) {
            case '/__tt/auth/status': return status ? status() : json(200, { authenticated });
            case '/__tt/auth/login':
                if (!login) throw new Error('Unexpected login');
                return login();
            default: throw new Error(`Unexpected request: ${url}`);
        }
    };
    new win.Function('document', 'fetch', 'location', scriptText)(doc, fakeFetch, {
        replace: path => navigations.push(path),
    });

    const element = id => doc.getElementById(id);
    const submit = () => element('login-form').dispatchEvent(new win.Event('submit', { cancelable: true, bubbles: true }));
    const fill = () => {
        element('username').value = ' existing-user ';
        element('password').value = 'existing-password';
    };
    return { window: win, element, calls, navigations, submit, fill };
}

test('real login template submits exact credentials once and only enters the root after confirmed success', async () => {
    const pending = Promise.withResolvers();
    const page = openPage({ login: () => pending.promise });
    await settle();
    page.fill();
    page.element('show-password').click();
    expect(page.element('password').type).toBe('text');
    expect(page.element('show-password').getAttribute('aria-pressed')).toBe('true');
    page.submit();
    page.submit();
    expect(page.element('login-fields').disabled).toBe(true);
    expect(page.element('login-form').getAttribute('aria-busy')).toBe('true');
    const posts = page.calls.filter(call => call.url === '/__tt/auth/login');
    expect(posts.length).toBe(1);
    expect(posts[0].options.method).toBe('POST');
    expect(posts[0].options.credentials).toBe('same-origin');
    expect(posts[0].options.headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(posts[0].options.body)).toEqual({ username: ' existing-user ', password: 'existing-password' });
    expect(page.navigations).toEqual([]);
    pending.resolve(json(200, { ok: true }));
    await settle();
    expect(page.navigations).toEqual(['/']);
    expect(page.element('password').value).toBe('');
    page.submit();
    expect(page.calls.filter(call => call.url === '/__tt/auth/login').length, 'success remains disabled until navigation').toBe(1);
});

const serverError = '<img src=x onerror="alert(1)">用户名或密码错误';
for (const scenario of [
    { name: '401 server error is text', result: () => json(401, { error: serverError }), expected: serverError },
    { name: '429 rate limit', result: () => json(429, { error: '尝试过于频繁，请稍后再试。' }), expected: '尝试过于频繁，请稍后再试。' },
    { name: '200 without confirmation', result: () => json(200, { ok: false }) },
    { name: 'invalid JSON', result: () => ({ status: 200, ok: true, json: async () => { throw new SyntaxError('Invalid JSON'); } }) },
    { name: 'network error', result: () => { throw new TypeError('Failed to fetch'); } },
]) {
    test(`failed login (${scenario.name}) never navigates`, async () => {
        const page = openPage({ login: scenario.result });
        await settle();
        page.fill();
        page.submit();
        await settle();
        expect(page.navigations).toEqual([]);
        expect(page.element('login-fields').disabled).toBe(false);
        expect(page.element('message').dataset.error).toBe('true');
        expect(page.element('message').textContent.length).toBeGreaterThan(0);
        if (scenario.expected) expect(page.element('message').textContent).toBe(scenario.expected);
        expect(page.element('message').children.length, 'server errors must not create HTML').toBe(0);
    });
}

test('a browser already signed in continues to the application instead of a login screen', async () => {
    const page = openPage({ authenticated: true });
    await settle();
    expect(page.navigations).toEqual(['/']);
    // Only the status read happens: the login page never creates an application page session.
    expect(page.calls.map(call => call.url)).toEqual(['/__tt/auth/status']);
    expect(page.calls[0].options.credentials).toBe('same-origin');
    expect(page.element('login-form').hidden).toBe(true);
});

test('uncertain initial status blocks credential submission until checked', async () => {
    let online = false;
    const loginPage = openPage({
        status: () => {
            if (!online) throw new TypeError('Offline');
            return json(200, { authenticated: false });
        },
    });
    await settle();
    loginPage.fill();
    loginPage.submit();
    expect(loginPage.element('login-form').hidden).toBe(true);
    expect(loginPage.element('retry-status').hidden).toBe(false);
    expect(loginPage.calls.map(call => call.url)).toEqual(['/__tt/auth/status']);
    online = true;
    loginPage.element('retry-status').click();
    await settle();
    expect(loginPage.element('login-form').hidden).toBe(false);
    expect(loginPage.element('retry-status').hidden).toBe(true);
});
