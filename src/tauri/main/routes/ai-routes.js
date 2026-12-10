// @ts-check

import { invoke, isWebHost } from '../../../tauri-bridge.js';
import {
    BrowserGenerationDetachedError,
    cancelBrowserChatCompletion,
    generateBrowserChatCompletion,
    readBrowserChatCompletion,
    startBrowserChatCompletion,
    waitBrowserChatCompletionResult,
} from '../../../web/chat-completion-jobs.js';
import { getSillyTavernLocale } from '../adapters/st/sillytavern-i18n.js';
import {
    getUpstreamFailureDetails,
    getUserFacingErrorMessage,
} from '../services/ai/ai-error-presenter.js';
import { registerCaptionRoutes } from './caption-routes.js';
import { createChatCompletionDto, getChatCompletionSource } from '../services/ai/chat-completion-dto.js';
import { copyGenerationPayload, isRequestCancelled } from '../services/ai/generation-sessions.js';
import { serveGenerationStream } from '../services/ai/generation-stream.js';

const DEFAULT_COMPLETION_MODEL = 'tauritavern-error';

/** @param {Record<string, unknown>} payload */
function getCompletionModel(payload) {
    const candidates = [
        payload.model,
        payload.openai_model,
        payload.custom_model,
        payload.claude_model,
        payload.google_model,
        payload.vertexai_model,
        payload.deepseek_model,
        payload.moonshot_model,
        payload.siliconflow_model,
        payload.minimax_model,
        payload.aws_bedrock_model,
        payload.zai_model,
    ];

    for (const candidate of candidates) {
        if (typeof candidate === 'string' && candidate.trim()) {
            return candidate.trim();
        }
    }

    return DEFAULT_COMPLETION_MODEL;
}

/** @param {Record<string, unknown>} payload */
function isVertexAiClaudePayload(payload) {
    return getChatCompletionSource(payload) === 'vertexai'
        && getCompletionModel(payload).toLowerCase().startsWith('claude-');
}

/**
 * @param {Record<string, unknown>} payload
 * @param {string} format
 */
function isOpenCodeFormat(payload, format) {
    return getChatCompletionSource(payload) === 'opencode'
        && String(payload.opencode_api_format || '').trim() === format;
}

/**
 * @param {string} content
 * @param {Record<string, unknown>} payload
 */
function buildErrorCompletionPayload(content, payload) {
    const timestamp = Math.floor(Date.now() / 1000);

    return {
        id: `tauritavern-error-${timestamp}`,
        object: 'chat.completion',
        created: timestamp,
        model: getCompletionModel(payload),
        choices: [
            {
                index: 0,
                message: {
                    role: 'assistant',
                    content,
                },
                finish_reason: 'stop',
            },
        ],
        usage: {
            prompt_tokens: 0,
            completion_tokens: 0,
            total_tokens: 0,
        },
    };
}

/**
 * @param {string} content
 * @param {Record<string, unknown>} payload
 */
function buildOpenAiStyleErrorChunk(content, payload) {
    const timestamp = Math.floor(Date.now() / 1000);
    return {
        id: `tauritavern-error-chunk-${timestamp}`,
        object: 'chat.completion.chunk',
        created: timestamp,
        model: getCompletionModel(payload),
        choices: [
            {
                index: 0,
                delta: {
                    content,
                },
                finish_reason: null,
            },
        ],
    };
}

/**
 * @param {string} content
 * @param {Record<string, unknown>} payload
 */
function buildErrorStreamChunk(content, payload) {
    const source = getChatCompletionSource(payload);

    if (source === 'claude' || isVertexAiClaudePayload(payload) || isOpenCodeFormat(payload, 'claude_messages')) {
        return {
            delta: {
                text: content,
            },
        };
    }

    if (source === 'makersuite' || source === 'vertexai' || isOpenCodeFormat(payload, 'gemini')) {
        return {
            candidates: [
                {
                    index: 0,
                    content: {
                        parts: [{ text: content }],
                    },
                },
            ],
        };
    }

    if (source === 'cohere') {
        return {
            type: 'content-delta',
            delta: {
                message: {
                    content: {
                        text: content,
                    },
                },
            },
        };
    }

    return buildOpenAiStyleErrorChunk(content, payload);
}

/**
 * @param {string} data
 * @returns {string}
 */
function extractOpenAiChunkText(data) {
    const parsed = JSON.parse(data);
    const delta = parsed?.choices?.[0]?.delta;
    return typeof delta?.content === 'string' ? delta.content : '';
}

/**
 * @param {ReturnType<import('../services/ai/generation-sessions.js').createGenerationSessions>} generation
 * @param {Record<string, unknown>} payload
 * @param {AbortSignal | null | undefined} [signal]
 */
async function requestChatCompletion(generation, payload, signal) {
    return generation.request({
        command: 'generate_chat_completion',
        args: { dto: await createChatCompletionDto(payload), locale: getSillyTavernLocale() },
        signal,
    });
}

/**
 * Reattaches a retained browser generation job to the normal SSE / JSON decoder path.
 * @param {any} job
 * @param {AbortSignal | null | undefined} [signal]
 * @returns {Promise<Response>}
 */
export async function createRecoveredChatCompletionResponse(job, signal) {
    if (!isWebHost() || !job?.presentation) {
        throw new Error('Browser generation presentation is required');
    }
    if (!job.stream) {
        return new Response(JSON.stringify(await waitBrowserChatCompletionResult(job.jobId, signal)), {
            headers: { 'content-type': 'application/json', 'x-tauritavern-job-id': job.jobId },
        });
    }
    const parser = job.presentation.parser;
    const payload = {
        chat_completion_source: parser.requestContext.chatCompletionSource,
        model: parser.requestContext.model,
        custom_api_format: parser.requestContext.customApiFormat,
        opencode_api_format: parser.requestContext.opencodeApiFormat,
    };
    return serveGenerationStream({
        safeInvoke: invoke,
        streamId: job.jobId,
        start: async () => {},
        read: (afterSeq, readSignal) => readBrowserChatCompletion(job.jobId, afterSeq, readSignal),
        closeSession: async () => {},
        shouldCancelUpstream: () => false,
        headers: { 'x-tauritavern-job-id': job.jobId },
        errorChunk: (content) => buildErrorStreamChunk(content, payload),
        quiet: false,
        signal,
        lifecycle: { finish() {}, reportStreamChunk() {} },
    });
}

/**
 * @param {any} router
 * @param {{ safeInvoke: (command: import('../context/types.js').TauriInvokeCommand, args?: any) => Promise<any> }} context
 * @param {{ jsonResponse: (data: unknown, status?: number) => Response }} responses
 * @param {ReturnType<import('../services/ai/generation-sessions.js').createGenerationSessions>} generation
 */
export function registerAiRoutes(router, context, { jsonResponse }, generation) {
    registerCaptionRoutes(router, {
        jsonResponse,
        invokeChatCompletion: (/** @type {unknown} */ payload, /** @type {AbortSignal | null | undefined} */ signal) => requestChatCompletion(
            generation,
            copyGenerationPayload(payload),
            signal,
        ),
        listModels: (/** @type {Record<string, unknown>} */ dto) => context.safeInvoke('get_chat_completions_status', {
            dto,
            locale: getSillyTavernLocale(),
        }),
    });

    router.post('/api/backends/chat-completions/status', async (/** @type {{ body: unknown }} */ { body }) => {
        try {
            const result = await context.safeInvoke('get_chat_completions_status', {
                dto: body,
                locale: getSillyTavernLocale(),
            });
            return jsonResponse(result);
        } catch (error) {
            if (isRequestCancelled(error)) {
                return jsonResponse({ cancelled: true, data: [] });
            }
            console.error('Chat completion status failed:', error);
            const details = getUpstreamFailureDetails(error);
            return jsonResponse(
                {
                    error: true,
                    message: getUserFacingErrorMessage(error),
                    ...(details ? {
                        code: details.code,
                        category: details.category,
                        message_key: details.messageKey,
                        ...(details.endpoint ? { endpoint: details.endpoint } : {}),
                    } : {}),
                    data: { data: [] },
                },
                200,
            );
        }
    });

    router.post('/api/backends/chat-completions/generate', (
        /** @type {{ body: unknown; init?: RequestInit }} */ { body, init },
    ) => {
        const payload = copyGenerationPayload(body);
        /** @type {any} */
        const presentation = isWebHost() ? payload._tauritavern_recovery ?? null : null;
        delete payload._tauritavern_recovery;
        const jobId = typeof presentation?.jobId === 'string' ? presentation.jobId : undefined;

        return generation.generate({
            payload,
            signal: init?.signal,
            chunkText: extractOpenAiChunkText,
            streamId: jobId,
            responseHeaders: jobId ? { 'x-tauritavern-job-id': jobId } : undefined,
            readStream: jobId
                ? (afterSeq, readSignal) => readBrowserChatCompletion(jobId, afterSeq, readSignal)
                : undefined,
            // A recoverable job is released only after the chat checkpoint confirms its reply.
            closeStreamSession: jobId
                ? (cancelUpstream) => (cancelUpstream ? cancelBrowserChatCompletion(jobId) : Promise.resolve())
                : undefined,
            shouldCancelUpstream: jobId
                ? (cancelSignal) => !(cancelSignal?.reason instanceof BrowserGenerationDetachedError)
                : undefined,
            startStream: async (streamId) => {
                const dto = await createChatCompletionDto(payload);
                if (presentation) {
                    return startBrowserChatCompletion(dto, presentation, init?.signal);
                }
                return context.safeInvoke('start_chat_completion_stream', {
                    streamId,
                    dto,
                    locale: getSillyTavernLocale(),
                });
            },
            errorChunk: (content) => buildErrorStreamChunk(content, payload),
            nonStream: {
                run: async () => (presentation
                    ? generateBrowserChatCompletion(await createChatCompletionDto(payload), presentation, init?.signal)
                    : requestChatCompletion(generation, payload, init?.signal)),
                errorCompletion: (content) => buildErrorCompletionPayload(content, payload),
            },
            label: 'Chat completion',
        });
    });
}
