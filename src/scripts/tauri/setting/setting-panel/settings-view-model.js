// @ts-check

import { hostPlatform, isDesktopHost, isWebHost } from '../../../util/host-identity.js';
import {
    getChatBackupStorageStats,
    getGenerationNotificationState,
    getRuntimePaths,
    getTauriTavernSettings,
} from '../../../../tauri-bridge.js';
import { getActiveIosPolicyCapabilities } from '../../../tauritavern/ios-policy.js';
import { isOledBackgroundEnabled } from '../oled-background.js';
import { createDataRootState, createTauriTavernSettingsState } from './settings-state.js';

/**
 * @param {{ backgroundShowsProgressUi: boolean }} [notificationState]
 */
export function resolveTauriTavernSettingsCapabilities(notificationState = { backgroundShowsProgressUi: false }) {
    const iosCaps = getActiveIosPolicyCapabilities();
    const webHost = isWebHost();
    const supportsDataRootSelection = isDesktopHost();

    return {
        requestProxyAllowed: iosCaps?.network?.request_proxy !== false,
        lanSyncAllowed: !webHost && iosCaps?.sync?.lan !== false,
        supportsCloseToTrayOnClose: hostPlatform() === 'windows',
        supportsDataRootSelection,
        // Only the browser host has a login; native hosts have nothing to sign out of.
        supportsSignOut: webHost,
        backgroundShowsProgressUi: notificationState.backgroundShowsProgressUi,
    };
}

function normalizeChatBackupStorageStats(stats) {
    if (stats === null) {
        return null;
    }

    const originalBytes = Number(stats?.original_bytes);
    const storedBytes = Number(stats?.stored_bytes);
    if (
        !Number.isSafeInteger(originalBytes)
        || originalBytes < 0
        || !Number.isSafeInteger(storedBytes)
        || storedBytes < 0
    ) {
        throw new Error('TauriTavern settings: invalid chat backup storage stats');
    }

    return { originalBytes, storedBytes };
}

export async function loadChatBackupStorageStats() {
    return normalizeChatBackupStorageStats(await getChatBackupStorageStats());
}

export async function loadTauriTavernSettingsViewModel() {
    const [settings, notificationState] = await Promise.all([
        getTauriTavernSettings(),
        getGenerationNotificationState(),
    ]);
    if (typeof notificationState?.backgroundShowsProgressUi !== 'boolean') {
        throw new Error('TauriTavern settings: invalid generation notification capability state');
    }
    const capabilities = resolveTauriTavernSettingsCapabilities(notificationState);
    const { supportsDataRootSelection } = capabilities;
    const runtimePaths = supportsDataRootSelection ? await getRuntimePaths() : null;

    return {
        capabilities,
        dataRoot: createDataRootState(runtimePaths),
        values: {
            ...createTauriTavernSettingsState(settings),
            oledBackgroundEnabled: isOledBackgroundEnabled(),
        },
    };
}
