import { afterAll, beforeAll, describe, expect, test } from '@rstest/core';
import { frontendText, importFrontend } from '../helpers/frontend.mjs';
import { HOSTS } from '../helpers/host-identity.mjs';

const defaultState = await (await fetch('/tauri/web-host/default-state.json')).json();
// The HTTP fixture returns the canonical Rust settings DTO, not a partial preview.
const HOST_SETTINGS = {
    ...defaultState.settings,
    embedded_runtime_profile: 'off',
};

const FIRST = 'Recovered first half; ';
const LAST = 'the complete tail survives reopening. 完整末尾。';
const TEXT = FIRST + LAST;
const REASONING = 'Earlier thought. Later thought.';
const SIGNATURE = 'opaque-original-signature';
const NATIVE = { gemini: { content: { role: 'model', parts: [{ text: TEXT, thoughtSignature: SIGNATURE }] } } };
const REQUEST_CONTEXT = {
    mainApi: 'openai', chatCompletionSource: 'openrouter', model: 'google/gemini-2.5-pro',
    customApiFormat: 'openai_compat', opencodeApiFormat: 'openai_compat',
};
const TOOL = { id: 'call-original', type: 'function', function: { name: 'recovery_side_effect_probe', arguments: '{}' } };
const MODEL_STARTS = new Set(['start_chat_completion_job', 'start_chat_completion_stream', 'chat_completion', 'generate_chat_completion']);
const plain = value => JSON.parse(JSON.stringify(value));
const records = text => text.split('\n').filter(Boolean).map(line => JSON.parse(line));
const jsonl = values => values.map(value => JSON.stringify(value)).join('\n');
const gate = () => ({ entered: Promise.withResolvers(), release: Promise.withResolvers() });
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

function concatBytes(chunks) {
    const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return out;
}

function baseline(label) {
    return jsonl([
        { user_name: 'User', character_name: 'Review', chat_metadata: { integrity: crypto.randomUUID() } },
        { name: 'User', is_user: true, is_system: false, mes: `Earlier floor: ${label}`, send_date: '2026-01-01T12:00:00Z', extra: {} },
        { name: 'Review', is_user: false, is_system: false, mes: 'Historical reply.', send_date: '2026-01-01T12:00:01Z', extra: {} },
        { name: 'User', is_user: true, is_system: false, mes: 'Finish this reply.', send_date: '2026-01-01T12:00:02Z', extra: {} },
    ]);
}

function result(stream, withTool = false) {
    const message = {
        content: TEXT, reasoning: REASONING, native: NATIVE,
        reasoning_details: [{ id: 'reasoning-original', type: 'reasoning.encrypted', data: SIGNATURE }],
        ...(withTool ? { tool_calls: [TOOL] } : {}),
    };
    if (!stream) return { choices: [{ index: 0, message, finish_reason: withTool ? 'tool_calls' : 'stop' }] };
    return [
        { seq: 1, type: 'chunk', data: JSON.stringify({ choices: [{ index: 0, delta: { content: FIRST, reasoning: 'Earlier thought. ' } }] }) },
        { seq: 2, type: 'chunk', data: JSON.stringify({ choices: [{ index: 0, delta: {
            content: LAST, reasoning: 'Later thought.', native: NATIVE, reasoning_details: message.reasoning_details,
            ...(withTool ? { tool_calls: [{ index: 0, ...TOOL }] } : {}),
        } }] }) },
        { seq: 3, type: 'done' },
    ];
}

describe('browser generation recovery uses the normal decoder, message finalization and durable chat commit', () => {
    let frame;
    let win;
    let httpFetch;
    let main;
    let openai;
    let power_user;
    let ToolManager;
    let recoveryJobs;
    const payloads = new Map(), readers = new Map(), commits = new Map(), jobs = new Map();
    const calls = [], timeline = [], events = [], warnings = [], errors = [];
    let nextId = 1, finishGate, attachGate, ackError, finishError, sideEffects = 0;
    let webSession;
    const sourceCreated = Promise.withResolvers();
    const sessionClosed = Promise.withResolvers();

    const count = command => calls.filter(call => call.command === command).length;
    const emitted = name => events.filter(event => event.name === name).length;
    function clearAudit() { calls.length = timeline.length = events.length = warnings.length = errors.length = 0; }
    function assertNoRestartOrSideEffects() {
        expect(calls.filter(call => MODEL_STARTS.has(call.command)).length).toBe(0);
        expect(emitted('STREAM_TOKEN_RECEIVED'), 'Historical tokens are projection, not new extension events').toBe(0);
        expect(emitted('GENERATION_STARTED'), 'Recovery must not re-enter generation/auto-continue').toBe(0);
        expect(sideEffects).toBe(0);
        expect(count('cancel_chat_completion_job')).toBe(0);
    }

    async function prepare(stream, withTool = false) {
        finishGate = attachGate = ackError = finishError = undefined;
        await main.waitForGenerationIdle();
        expect(main.is_send_press, 'Previous recovery must release the UI generation gate').toBe(false);
        jobs.clear();
        win.localStorage.removeItem('tt:web:pending-completions');
        await main.clearChat({ clearData: true });
        main.setCharacterId(undefined);
        main.setActiveCharacter();
        payloads.set('target-chat', baseline('target'));
        payloads.set('later-chat', baseline('later'));
        main.characters.splice(0, main.characters.length, {
            name: 'Review', avatar: 'Review.png', chat: 'target-chat', shallow: false,
            description: '', personality: '', first_mes: '', scenario: '', mes_example: '', creatorcomment: '',
            create_date: '2026-01-01T12:00:00Z', json_data: '',
            data: { extensions: {}, tags: [], creator_notes: '', creator: '' },
        });
        await main.selectCharacterById(0, { chatFile: 'target-chat' });
        main.setCharacterName('Review');
        Object.assign(openai.oai_settings, {
            chat_completion_source: 'openrouter', openrouter_model: REQUEST_CONTEXT.model,
            show_thoughts: true, function_calling: true, n: 1,
            custom_prompt_post_processing: openai.custom_prompt_post_processing_types.NONE,
        });
        Object.assign(power_user, {
            message_token_count_enabled: false, message_token_rate_enabled: false,
            trim_sentences: false, auto_swipe: true, auto_swipe_minimum_length: 10000,
        });
        Object.assign(power_user.auto_continue, { enabled: true, allow_chat_completions: true, target_length: 10000 });
        const presentation = await recoveryJobs.prepareBrowserChatCompletion('normal', {
            type: 'normal', stream, canMultiSwipe: false, requestContext: REQUEST_CONTEXT,
            isClaudeMessagesRequest: false, jsonSchema: null, showThoughts: true,
        });
        expect(presentation).toBeTruthy();
        expect(calls.some(call => call.command === 'finish_chat_commit' && call.args.commitReason === 'providerBarrier'),
            'Preparation must publish the provider barrier').toBe(true);
        const job = { jobId: presentation.jobId, stream, presentation: plain(presentation), result: result(stream, withTool) };
        jobs.set(job.jobId, job); // It already ran on the backend; recovery must only attach/read it.
        await main.reloadCurrentChat();
        // Current settings/speaker are deliberately not the original request facts.
        Object.assign(openai.oai_settings, { chat_completion_source: 'claude', claude_model: 'different-current-model', show_thoughts: false });
        main.setCharacterName('Different current speaker');
        expect(main.is_send_press).toBe(false);
        expect(main.isChatSaving).toBe(false);
        expect(main.getCurrentChatId()).toBe('target-chat');
        expect(plain(win.__TAURITAVERN__.api.chat.current.ref())).toEqual(plain(presentation.chatRef));
        clearAudit();
        return job;
    }

    beforeAll(async () => {
        frame = document.createElement('iframe');
        frame.src = '/__test/frontend.html';
        const loaded = new Promise(resolve => frame.addEventListener('load', resolve, { once: true }));
        document.documentElement.append(frame);
        await loaded;
        win = frame.contentWindow;
        win.history.replaceState(null, '', '/');
        const originalFetch = win.fetch.bind(win);
        const load = path => importFrontend(path, win);

        function openReader(text) {
            const rid = nextId++;
            readers.set(rid, new win.TextEncoder().encode(text));
            return rid;
        }

        // Only the IO boundaries are fake. The real writer still owns UTF-8 framing,
        // immutable snapshots, integrity, commit reason and the save queue.
        async function backend(command, args = {}, options = {}) {
            calls.push({ command, args: command === 'append_chat_commit_chunk' ? undefined : plain(args) });
            if (MODEL_STARTS.has(command)) throw new Error('Recovery must never request another model start');
            switch (command) {
                case 'wait_for_backend_ready':
                case 'devlog_append_frontend_logs': return null;
                case 'backend_error_bridge_ready': return [];
                case 'get_tauritavern_settings': return HOST_SETTINGS;
                case 'read_frontend_template': return frontendText(`scripts/templates/${args.name}`);
                case 'chat_history_generation_started':
                case 'chat_history_generation_finished':
                case 'prune_agent_chat_persistent_states': return null;
                case 'count_openai_tokens_batch': return { token_counts: args.dto.requests.map(() => 8) };
                case 'get_character_chat_integrity': return records(payloads.get(args.fileName))[0].chat_metadata.integrity;
                case 'get_character_chat_summary': return { message_count: records(payloads.get(args.fileName)).length - 1 };
                case 'get_chat_payload_tail': return {
                    lines: records(payloads.get(args.fileName)).slice(1).slice(-args.maxLines).map(message => JSON.stringify(message)),
                    cursor: null, hasMoreBefore: false,
                };
                case 'open_chat_payload_jsonl': return openReader(payloads.get(args.target.fileName));
                case 'read_bytes': {
                    const remaining = readers.get(args.rid), chunk = remaining.subarray(0, 64);
                    readers.set(args.rid, remaining.subarray(chunk.length));
                    return new win.Uint8Array(chunk);
                }
                case 'close_resource': readers.delete(args.rid); return null;
                case 'begin_chat_commit': {
                    const sessionId = String(nextId++);
                    commits.set(sessionId, { ...plain(args), frames: [] });
                    return { sessionId, maxFrameBytes: 1024 * 1024 };
                }
                case 'append_chat_commit_chunk': {
                    const headers = new win.Headers(options.headers);
                    const commit = commits.get(headers.get('session-id'));
                    const offset = commit.frames.reduce((sum, frameChunk) => sum + frameChunk.byteLength, 0);
                    expect(Number(headers.get('offset'))).toBe(offset);
                    const bytes = new Uint8Array(args.buffer, args.byteOffset, args.byteLength).slice();
                    commit.frames.push(bytes);
                    return offset + bytes.byteLength;
                }
                case 'finish_chat_commit': {
                    const commit = commits.get(args.sessionId);
                    expect(commit.operation.kind).toBe('payload');
                    const raw = concatBytes(commit.frames);
                    const text = utf8Decoder.decode(raw);
                    expect(utf8Encoder.encode(text).byteLength).toBe(args.expectedSize);
                    const fileName = commit.target.fileName;
                    if (finishGate && args.commitReason === 'generationCheckpoint') {
                        finishGate.entered.resolve();
                        await finishGate.release.promise;
                    }
                    if (finishError && args.commitReason === 'generationCheckpoint') throw finishError;
                    if (!commit.operation.force && records(text)[0].chat_metadata.integrity !== records(payloads.get(fileName))[0].chat_metadata.integrity) {
                        throw { BadRequest: 'integrity' };
                    }
                    payloads.set(fileName, text);
                    commits.delete(args.sessionId);
                    timeline.push('commit');
                    return null;
                }
                case 'abort_chat_commit': commits.delete(args.sessionId); return null;
                case 'list_chat_completion_jobs': return [...jobs.values()].map(job => ({ jobId: job.jobId, stream: job.stream, presentation: job.presentation }));
                case 'attach_chat_completion_job': {
                    const job = jobs.get(args.jobId);
                    if (!job) throw { NotFound: 'Generation expired' };
                    if (attachGate) {
                        attachGate.entered.resolve();
                        await attachGate.release.promise;
                    }
                    return { jobId: job.jobId, stream: job.stream, presentation: job.presentation };
                }
                case 'read_chat_completion_job': {
                    const job = jobs.get(args.jobId);
                    expect(job, 'The original backend job must still exist').toBeTruthy();
                    if (!job.stream) {
                        expect(args.afterSeq).toBe(0);
                        return { stream: false, status: 'done', events: [], result: job.result };
                    }
                    // Deliver the already-buffered prefix separately from the tail to check
                    // that the production cursor/decoder reconstructs one complete reply.
                    return args.afterSeq === 0
                        ? { stream: true, status: 'running', events: job.result.slice(0, 1) }
                        : { stream: true, status: 'done', events: job.result.filter(event => event.seq > args.afterSeq) };
                }
                case 'acknowledge_chat_completion_job': {
                    const job = jobs.get(args.jobId);
                    const saved = records(payloads.get(job.presentation.chatRef.fileName));
                    expect(saved.slice(1).some(message => message.extra?.tauritavern?.browserGeneration?.jobId === args.jobId
                        && message.extra.tauritavern.browserGeneration.completed), 'ACK requires a published completed marker').toBe(true);
                    timeline.push('ack');
                    if (ackError) throw ackError;
                    jobs.delete(args.jobId);
                    return null;
                }
                case 'cancel_chat_completion_job': throw new Error('Detaching recovery must not cancel the original job');
                default: throw new Error(`Unexpected HTTP command: ${command}`);
            }
        }

        class Events {
            constructor(url) {
                expect(new URL(url, win.location.href).pathname).toBe('/__tt/events');
                this.sessionId = new URL(url, win.location.href).searchParams.get('sessionId');
                sourceCreated.resolve(this);
            }
            frame(eventFrame) { this.onmessage({ data: JSON.stringify(eventFrame), lastEventId: '' }); }
            close() { this.closed = true; }
        }

        Object.defineProperty(win, '__TAURITAVERN_HOST__', { value: Object.freeze({ ...HOSTS.browser }) });
        win.EventSource = Events;
        httpFetch = async (url, options = {}) => {
            if (url === '/__tt/auth/status') return win.Response.json({ authenticated: true });
            if (url === '/__tt/session') {
                webSession = { sessionId: 'recovery-page', csrfToken: 'recovery-csrf' };
                return win.Response.json(webSession);
            }
            if (url === '/__tt/session/close') {
                sessionClosed.resolve();
                return win.Response.json(null);
            }
            if (url === '/__tt/invoke') {
                const headers = new win.Headers(options.headers);
                expect(headers.get('x-tt-csrf')).toBe(webSession.csrfToken);
                const binary = headers.get('content-type') === 'application/octet-stream';
                const request = binary
                    ? { command: headers.get('x-tt-command'), args: options.body, sessionId: headers.get('x-tt-session') }
                    : JSON.parse(options.body);
                expect(request.sessionId).toBe(webSession.sessionId);
                try {
                    const value = await backend(request.command, request.args, options);
                    return value instanceof win.Uint8Array
                        ? new win.Response(value, { headers: { 'content-type': 'application/octet-stream' } })
                        : win.Response.json(value ?? null);
                } catch (error) {
                    return win.Response.json(error instanceof Error ? { InternalServerError: error.message } : error, { status: 500 });
                }
            }
            switch (url) {
                case '/api/settings/get': return win.Response.json({ result: 'file not find' });
                case '/api/settings/save': return win.Response.json({ tauritavern_settings_revision: { token: 'saved' } });
                case '/api/characters/merge-attributes':
                case '/api/stats/update': return win.Response.json({ ok: true });
                case '/api/stats/get': return win.Response.json({});
                default:
                    if (String(url).startsWith('/api/') || String(url).startsWith('/__tt/')) {
                        throw new Error(`Unexpected HTTP request: ${url}`);
                    }
                    return originalFetch(url, options);
            }
        };
        win.fetch = httpFetch;

        expect(win.__TAURI__).toBeUndefined();
        expect(win.__TAURI_INTERNALS__).toBeUndefined();
        expect(win.__TAURI_RUNNING__).toBeUndefined();
        // The very first bootstrap listener must establish the real HTTP page and await SSE ready.
        const starting = (async () => {
            await load('lib.js');
            await load('tauri-main.js');
            await win.__TAURITAVERN_MAIN_READY__;
        })();
        const source = await Promise.race([
            sourceCreated.promise,
            starting.then(() => { throw new Error('HTTP bootstrap must establish SSE before becoming ready'); }),
        ]);
        expect(calls, 'No command crosses HTTP before this page receives its SSE ready').toEqual([]);
        source.frame({ type: 'ready', sessionId: source.sessionId });
        await starting;

        win.toastr.warning = (...args) => warnings.push(args);
        win.toastr.error = (...args) => errors.push(args);
        main = await load('script.js');
        openai = await load('scripts/openai.js');
        ({ power_user } = await load('scripts/power-user.js'));
        ({ ToolManager } = await load('scripts/tool-calling.js'));
        recoveryJobs = await load('web/chat-completion-jobs.js');
        main.reloadMarkdownProcessor();
        (await load('tauri/main/services/chat-surface/chat-virtualization-state.js'))
            .initializeChatVirtualization({ chat_virtualization_enabled: false });
        await (await load('scripts/system-messages.js')).initSystemMessages();
        (await load('scripts/tauri/chat/cold-swipes.js')).initializeColdSwipes({ cold_swipes_enabled: false });
        (await load('scripts/extensions.js')).extension_settings.variables = { global: {} };
        (await load('scripts/macros.js')).initMacros();
        main.setAnimationDuration(0);

        // Keep settings/stats as this focused test's HTTP fixture rather than entering unrelated routes.
        win.fetch = httpFetch;
        await main.getSettings();
        (await load('scripts/tauri/setting/settings-persistence.js')).captureSettingsSaveState({}, { token: 'loaded' });
        main.changeMainAPI('openai');

        for (const name of ['MESSAGE_RECEIVED', 'CHARACTER_MESSAGE_RENDERED', 'STREAM_TOKEN_RECEIVED', 'GENERATION_STARTED']) {
            main.eventSource.on(main.event_types[name], (...args) => {
                // Chat/settings refresh legitimately assembles token-count previews.
                // Only real generation starts can execute continuation or a model call.
                if (name === 'GENERATION_STARTED' && args[2] === true) return;
                events.push({ name, args: plain(args) });
            });
        }
        ToolManager.registerFunctionTool({
            name: TOOL.function.name, description: 'Observable recovery side-effect probe',
            parameters: { type: 'object', properties: {} }, action: async () => { sideEffects++; return 'must not run'; },
        });
    });

    afterAll(async () => {
        finishGate?.release.resolve();
        attachGate?.release.resolve();
        ToolManager?.unregisterFunctionTool(TOOL.function.name);
        if (webSession && win) {
            win.dispatchEvent(new win.Event('pagehide'));
            await sessionClosed.promise;
        }
        frame?.remove();
    });

    for (const stream of [true, false]) {
        test(`${stream ? 'stream' : 'non-stream'}: complete reply and original provider context publish before ACK, without another generation`, async () => {
            const job = await prepare(stream);
            const before = payloads.get('target-chat');
            const checkpoint = finishGate = gate();
            const recovering = main.recoverBrowserGeneration();
            try {
                await Promise.race([checkpoint.entered.promise, recovering.then(() => { throw new Error('Recovery ended before its checkpoint'); })]);
                expect(payloads.get('target-chat')).toBe(before);
                expect(count('acknowledge_chat_completion_job')).toBe(0);
                expect(jobs.has(job.jobId)).toBe(true);
            } finally {
                checkpoint.release.resolve();
                await recovering;
                finishGate = undefined;
            }
            const saved = records(payloads.get('target-chat'));
            expect(saved.slice(1, -1), 'Historical chat body stays intact').toEqual(records(before).slice(1));
            const message = saved.at(-1);
            expect(message.mes).toBe(TEXT);
            expect(message.name).toBe(job.presentation.speaker);
            expect(new Date(message.gen_started).getTime()).toBe(job.presentation.startedAt);
            expect(message.extra.reasoning).toBe(REASONING);
            expect(message.extra.reasoning_signature).toBe(SIGNATURE);
            expect(message.extra.native).toEqual(NATIVE);
            expect(message.extra.api).toBe(REQUEST_CONTEXT.chatCompletionSource);
            expect(message.extra.model).toBe(REQUEST_CONTEXT.model);
            expect(message.extra.provider_replay).toEqual({ ...REQUEST_CONTEXT, text: TEXT });
            expect(message.extra.tauritavern.browserGeneration).toEqual({ jobId: job.jobId, completed: true });
            expect(timeline).toEqual(['commit', 'ack']);
            expect(emitted('MESSAGE_RECEIVED')).toBe(1);
            expect(emitted('CHARACTER_MESSAGE_RENDERED')).toBe(1);
            expect(jobs.has(job.jobId)).toBe(false);
            expect(win.localStorage.getItem('tt:web:pending-completions')).toBeNull();
            if (stream) expect(calls.filter(call => call.command === 'read_chat_completion_job').map(call => call.args.afterSeq)).toEqual([0, 1]);
            assertNoRestartOrSideEffects();
            expect(errors).toEqual([]);
        });
    }

    test('a saved completed marker survives lost ACK and reopening only acknowledges, without replay, saving or completion events', async () => {
        const job = await prepare(false);
        ackError = { InternalServerError: 'ACK confirmation unavailable' };
        await main.recoverBrowserGeneration();
        const saved = payloads.get('target-chat');
        expect(records(saved).at(-1).mes, JSON.stringify(calls)).toBe(TEXT);
        expect(count('acknowledge_chat_completion_job')).toBe(1);
        expect(jobs.has(job.jobId)).toBe(true);
        expect(warnings.length).toBeGreaterThan(0);
        ackError = undefined;
        await main.reloadCurrentChat();
        clearAudit();
        await main.recoverBrowserGeneration();
        expect(payloads.get('target-chat')).toBe(saved);
        expect(count('read_chat_completion_job')).toBe(0);
        expect(count('begin_chat_commit')).toBe(0);
        expect(count('acknowledge_chat_completion_job')).toBe(1);
        expect(events).toEqual([]);
        expect(jobs.has(job.jobId)).toBe(false);
        assertNoRestartOrSideEffects();
    });

    test('a live completed marker after failed saving cannot release the only retained result', async () => {
        const job = await prepare(false);
        const before = payloads.get('target-chat');
        finishError = { InternalServerError: 'Completion publish failed' };
        await expect(main.recoverBrowserGeneration()).rejects.toThrow(/publish failed/);
        expect(main.chat.at(-1).extra.tauritavern.browserGeneration.completed).toBe(true);
        expect(payloads.get('target-chat')).toBe(before);
        clearAudit();
        // A live content refresh (e.g. regex) must not turn a failed save into an ACK.
        await expect(main.recoverBrowserGeneration()).rejects.toThrow(/尚未确认保存/);
        expect(count('acknowledge_chat_completion_job')).toBe(0);
        expect(jobs.has(job.jobId)).toBe(true);
        expect(payloads.get('target-chat')).toBe(before);
        finishError = undefined;
        await main.reloadCurrentChat();
        clearAudit();
        await main.recoverBrowserGeneration();
        expect(records(payloads.get('target-chat')).at(-1).mes).toBe(TEXT);
        expect(count('acknowledge_chat_completion_job')).toBe(1);
        assertNoRestartOrSideEffects();
    });

    test('editing an early historical floor refuses recovery and preserves both the edited chat and backend job', async () => {
        const job = await prepare(true);
        main.chat[0].mes = 'Edited first floor, not merely the last message.';
        await main.saveChatConditional();
        await main.reloadCurrentChat();
        const edited = payloads.get('target-chat');
        clearAudit();
        await expect(main.recoverBrowserGeneration()).rejects.toThrow(/聊天已被编辑|部分回复/);
        expect(payloads.get('target-chat')).toBe(edited);
        expect(jobs.has(job.jobId)).toBe(true);
        expect(count('read_chat_completion_job')).toBe(0);
        expect(count('begin_chat_commit')).toBe(0);
        expect(count('acknowledge_chat_completion_job')).toBe(0);
        expect(events).toEqual([]);
        assertNoRestartOrSideEffects();
    });

    test('recovered tool calls are reported and retained, never executed or acknowledged as a completed reply', async () => {
        const job = await prepare(false, true);
        const before = payloads.get('target-chat');
        await expect(main.recoverBrowserGeneration()).rejects.toThrow(/工具调用/);
        expect(payloads.get('target-chat')).toBe(before);
        expect(jobs.has(job.jobId)).toBe(true);
        expect(count('begin_chat_commit')).toBe(0);
        expect(count('acknowledge_chat_completion_job')).toBe(0);
        expect(events).toEqual([]);
        assertNoRestartOrSideEffects();
    });

    test('navigation while attachment is pending cannot apply the old job to the newly selected chat', async () => {
        const job = await prepare(true);
        const target = payloads.get('target-chat'), later = payloads.get('later-chat');
        const attachment = attachGate = gate();
        const recovering = main.recoverBrowserGeneration();
        try {
            await Promise.race([attachment.entered.promise, recovering.then(() => { throw new Error('Recovery ended before attachment'); })]);
            await main.selectCharacterById(0, { chatFile: 'later-chat' });
            expect(main.getCurrentChatId()).toBe('later-chat');
        } finally {
            attachment.release.resolve();
            await recovering;
            attachGate = undefined;
        }
        expect(payloads.get('target-chat')).toBe(target);
        expect(payloads.get('later-chat')).toBe(later);
        expect(Array.from(main.chat, message => message.mes)).toEqual(records(later).slice(1).map(message => message.mes));
        expect(jobs.has(job.jobId)).toBe(true);
        expect(count('read_chat_completion_job')).toBe(0);
        expect(count('begin_chat_commit')).toBe(0);
        expect(count('acknowledge_chat_completion_job')).toBe(0);
        expect(emitted('MESSAGE_RECEIVED')).toBe(0);
        assertNoRestartOrSideEffects();
    });
});
