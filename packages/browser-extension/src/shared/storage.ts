import { DEFAULT_EXTENSION_SETTINGS, type ExtensionSettings } from './types';

const STORAGE_KEY = 'webCurtainSettings';

function hasChromeStorage(): boolean {
  return typeof chrome !== 'undefined' && Boolean(chrome.storage?.local);
}

/**
 * Loads persisted extension settings from chrome.storage.local (falling back to
 * localStorage during standalone Vite dev preview of the Popup UI).
 */
export async function loadSettings(): Promise<ExtensionSettings> {
  if (hasChromeStorage()) {
    const result = await chrome.storage.local.get(STORAGE_KEY);
    const saved = result[STORAGE_KEY] as Partial<ExtensionSettings> | undefined;
    return { ...DEFAULT_EXTENSION_SETTINGS, ...(saved ?? {}) };
  }

  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_EXTENSION_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<ExtensionSettings>;
    return { ...DEFAULT_EXTENSION_SETTINGS, ...parsed };
  } catch {
    return { ...DEFAULT_EXTENSION_SETTINGS };
  }
}

/**
 * Saves extension settings to chrome.storage.local (or localStorage in standalone preview).
 */
export async function saveSettings(settings: ExtensionSettings): Promise<void> {
  if (hasChromeStorage()) {
    await chrome.storage.local.set({ [STORAGE_KEY]: settings });
    return;
  }

  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Ignore quota or storage restriction errors in preview mode.
  }
}
