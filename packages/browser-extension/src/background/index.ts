import type { CurtainStatus, RuntimeMessage } from '../shared/types';

function updateTabBadge(tabId: number, status: CurtainStatus): void {
  if (status === 'active') {
    void chrome.action.setBadgeText({ tabId, text: 'ON' });
    void chrome.action.setBadgeBackgroundColor({ tabId, color: '#18181b' });
    void chrome.action.setBadgeTextColor({ tabId, color: '#fafafa' });
  } else if (status === 'authorizing') {
    void chrome.action.setBadgeText({ tabId, text: '...' });
    void chrome.action.setBadgeBackgroundColor({ tabId, color: '#52525b' });
    void chrome.action.setBadgeTextColor({ tabId, color: '#fafafa' });
  } else if (status === 'error') {
    void chrome.action.setBadgeText({ tabId, text: '!' });
    void chrome.action.setBadgeBackgroundColor({ tabId, color: '#dc2626' });
    void chrome.action.setBadgeTextColor({ tabId, color: '#fafafa' });
  } else {
    void chrome.action.setBadgeText({ tabId, text: '' });
  }
}

chrome.runtime.onMessage.addListener((message: RuntimeMessage, sender) => {
  if (message.type === 'CURTAIN_STATUS_CHANGED' && typeof sender.tab?.id === 'number') {
    updateTabBadge(sender.tab.id, message.status);
  }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'loading') {
    updateTabBadge(tabId, 'off');
  }
});
