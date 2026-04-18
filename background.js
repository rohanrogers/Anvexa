// background.js — Anvexa service worker
// Handles screenshot capture (screenshot never saved to disk or storage — only passed in memory)

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === 'captureScreenshot') {
    try {
      chrome.tabs.captureVisibleTab(
        sender.tab.windowId,
        { format: 'png' },
        (dataUrl) => {
          if (chrome.runtime.lastError) {
            console.error('[Anvexa] Screenshot failed:', chrome.runtime.lastError.message);
            sendResponse({ error: chrome.runtime.lastError.message });
          } else {
            // Screenshot is in memory (dataUrl) only — never written to storage
            sendResponse({ dataUrl });
          }
        }
      );
    } catch (err) {
      console.error('[Anvexa] captureVisibleTab error:', err);
      sendResponse({ error: err.message });
    }
    return true; // keep message channel open for async response
  }
});

console.log('[Anvexa] Background service worker started ✦');
