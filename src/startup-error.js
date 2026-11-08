import { t } from './scripts/i18n.js';
import { openStartupDialog } from './scripts/tauri/startup/startup-dialog.js';
import { extractErrorText } from './tauri/main/kernel/host-error-response.js';

const FAILURE_ID = 'tt-startup-error';

/**
 * Presents a startup failure; callers still report the error.
 *
 * Loaded with init.js, before lib.js and script.js: presenting a failure must not depend on the
 * modules that failed to load, which the browser host fetches over the network. Actions that need
 * the host load it only when chosen, and their failure stays in the dialog.
 * @param {unknown} error
 */
export function showStartupError(error) {
    // Startup has stopped, so the splash no longer describes anything.
    document.getElementById('preloader')?.remove();
    document.getElementById(FAILURE_ID)?.remove();
    const stage = globalThis.__TAURITAVERN_STARTUP_STAGE__;
    const details = [extractErrorText(error), stage && `Stage: ${stage}`, /** @type {any} */ (error)?.stack]
        .filter(Boolean).join('\n');

    const dialog = openStartupDialog(FAILURE_ID);
    /** @type {import('./scripts/tauri/startup/startup-dialog.js').StartupDialogContent} */
    const content = {
        title: t`TauriTavern could not start`,
        description: [
            t`Try reloading first. If it still won't start, enter safe mode, or copy the details below to report the problem.`,
            t`If next time even this message doesn't appear, fully quit and reopen TauriTavern 5 times within 3 minutes to enter safe mode.`,
        ].join('\n\n'),
        details,
        actions: [
            {
                name: 'copy',
                label: t`Copy details`,
                run: async button => {
                    try {
                        const { writeClipboardText } = await import('./tauri-bridge.js');
                        await writeClipboardText(details);
                    } catch (copyError) {
                        dialog.show({ ...content, error: t`Couldn't copy the details: ${extractErrorText(copyError)}` });
                        return;
                    }
                    button.textContent = t`Copied!`;
                },
            },
            {
                name: 'safe-mode',
                label: t`Enter safe mode`,
                run: () => import('./scripts/tauri/startup/safe-mode.js').then(
                    ({ requestSafeMode }) => requestSafeMode(dialog, content),
                    loadError => dialog.show({ ...content, error: t`Couldn't enter safe mode: ${extractErrorText(loadError)}` }),
                ),
            },
            { name: 'reload', label: t`Reload`, run: () => location.reload() },
        ],
    };
    dialog.show(content);
}
