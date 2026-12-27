import type { RuntimeMessage, TabCurtainState } from '../../shared/types';

export interface ActiveTabContext {
  tabId: number | null;
  isExtensionRuntime: boolean;
  isScriptableUrl: boolean;
  url?: string;
}

function isScriptablePageUrl(url?: string): boolean {
  if (!url) return false;
  return url.startsWith('http://') || url.startsWith('https://');
}

export async function getActiveTabContext(): Promise<ActiveTabContext> {
  if (typeof chrome === 'undefined' || !chrome.tabs?.query) {
    // Standalone Vite dev preview outside the Chrome extension host.
    return {
      tabId: null,
      isExtensionRuntime: false,
      isScriptableUrl: true,
    };
  }

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const tabId = typeof tab?.id === 'number' ? tab.id : null;
  return {
    tabId,
    isExtensionRuntime: true,
    isScriptableUrl: isScriptablePageUrl(tab?.url),
    url: tab?.url,
  };
}

/**
 * Sends a typed runtime message to the active tab's content script.
 * Automatically injects content.js via chrome.scripting if the tab was already open
 * before the extension was installed or reloaded.
 */
export async function sendMessageToTab(
  tabId: number,
  message: RuntimeMessage,
): Promise<TabCurtainState> {
  try {
    return (await chrome.tabs.sendMessage(tabId, message)) as TabCurtainState;
  } catch {
    if (chrome.scripting?.executeScript) {
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ['content.js'],
      });
      return (await chrome.tabs.sendMessage(tabId, message)) as TabCurtainState;
    }
    throw new Error('Could not connect to the active tab. Try refreshing the page.');
  }
}
