import { commandErrorResponse } from '../../../scripts/util/command-error-utils.js';
import { isWebHost } from '../../../tauri-bridge.js';
import { createBrowserFileTransfer } from '../../../web/file-transfer.js';

export function registerUserRoutes(router, context, { jsonResponse }) {
    router.post('/api/users/backup', async ({ body }) => {
        const handle = String(body?.handle || '').trim();
        if (!handle) {
            return jsonResponse({ error: 'Bad request: User handle is required for backup' }, 400);
        }
        try {
            const result = await context.safeInvoke('export_user_backup_archive', { handle });
            if (isWebHost()) {
                // The browser host returns a one-shot same-origin URL; saving is the browser's job.
                const handoff = createBrowserFileTransfer().downloadUrl(result.url, result.file_name);
                return jsonResponse({ ok: true, ...handoff, includes_secrets: result.includes_secrets });
            }
            return jsonResponse({ ok: true, delivered: result.delivered, includes_secrets: result.includes_secrets });
        } catch (error) {
            const resolved = commandErrorResponse(error);
            return jsonResponse({ error: resolved.body }, resolved.status);
        }
    });
}
