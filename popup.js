const statusEl = document.getElementById('status');
const keysSummary = document.getElementById('keysSummary');

function showStatus(msg, type = 'success') {
  statusEl.textContent = msg;
  statusEl.className = 'status ' + type;
  setTimeout(() => { statusEl.className = 'status'; }, 3500);
}

const ALL_INDICES = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
const ALL_KEYS = ALL_INDICES.map(i => `apiKey${i}`);
const DEFAULT_DELAY = 4000;
const delaySlider = document.getElementById('hoverDelay');
const delayVal = document.getElementById('delayVal');
const delayReset = document.getElementById('delayReset');

function setDelayUI(ms) {
  delaySlider.value = ms;
  delayVal.textContent = (ms / 1000).toFixed(1) + 's';
}

function updateDots(data) {
  let count = 0;
  const activeKeyStr = data.activeApiKey || '';

  ALL_INDICES.forEach(i => {
    const key = data[`apiKey${i}`] || '';
    const dot = document.getElementById(`dot${i}`);
    if (!dot) return;

    dot.classList.remove('set', 'active');

    if (key.length > 6) {
      count++;
      if (key === activeKeyStr) {
        dot.classList.add('active'); // currently queried key
      } else {
        dot.classList.add('set'); // saved but idle key
      }
    }
  });

  keysSummary.textContent = count > 0
    ? `${count} key${count > 1 ? 's' : ''} saved — auto-rotation enabled`
    : 'No keys saved';
}

function highlightKeyIndex(activeIdx) {
  document.querySelectorAll('.key-index').forEach((el, i) => {
    el.classList.toggle('selected', i === activeIdx);
  });
}

function updateVisibility() {
  let lastFilled = 0;
  ALL_INDICES.forEach(i => {
    const input = document.getElementById(`apiKey${i}`);
    if (input && input.value.trim().length > 0) lastFilled = i;
  });
  const showUpTo = Math.min(lastFilled + 1, 10);
  ALL_INDICES.forEach(i => {
    const row = document.getElementById(`row${i}`);
    if (row) {
      row.style.display = (i <= showUpTo) ? 'flex' : 'none';
    }
  });
}

// Load saved settings on open
chrome.storage.local.get([...ALL_KEYS, 'enabled', 'logEnabled', 'activeApiKey', 'hoverDelay', 'currentKeyIndex'], (data) => {
  ALL_INDICES.forEach(i => {
    const el = document.getElementById(`apiKey${i}`);
    if (el) {
      el.value = data[`apiKey${i}`] || '';
      el.addEventListener('input', updateVisibility);
    }
  });
  document.getElementById('enabled').checked = data.enabled !== false;
  document.getElementById('logEnabled').checked = data.logEnabled || false;
  setDelayUI(data.hoverDelay || DEFAULT_DELAY);
  updateDots(data);
  updateVisibility();
  if (data.currentKeyIndex !== undefined) highlightKeyIndex(data.currentKeyIndex);
});

// Update active dots dynamically if popup is kept open
chrome.storage.onChanged.addListener((changes) => {
  const keysChanged = ALL_KEYS.some(k => changes[k]) || changes.activeApiKey;
  if (keysChanged) {
    chrome.storage.local.get([...ALL_KEYS, 'activeApiKey'], (data) => {
      updateDots(data);
    });
  }
});

// Save all keys
document.getElementById('saveKeys').addEventListener('click', () => {
  const keys = {};
  let count = 0;
  ALL_INDICES.forEach(i => {
    const el = document.getElementById(`apiKey${i}`);
    if (el) {
      const val = el.value.trim();
      keys[`apiKey${i}`] = val;
      if (val.length > 6) count++;
    }
  });
  if (count === 0) {
    showStatus('⚠️ Enter at least one API key', 'error');
    return;
  }
  chrome.storage.local.set(keys, () => {
    chrome.storage.local.get('activeApiKey', (d) => {
      keys.activeApiKey = d.activeApiKey;
      updateDots(keys);
      showStatus(`✅ ${count} key${count > 1 ? 's' : ''} saved!`);
    });
  });
});

// Enable / Disable toggle
document.getElementById('enabled').addEventListener('change', (e) => {
  chrome.storage.local.set({ enabled: e.target.checked }, () => {
    showStatus(e.target.checked ? '✅ Anvexa enabled' : '⏸ Anvexa disabled');
  });
});

// Log mode toggle
document.getElementById('logEnabled').addEventListener('change', (e) => {
  chrome.storage.local.set({ logEnabled: e.target.checked }, () => {
    showStatus(e.target.checked ? '🔍 Log mode ON' : '🔕 Log mode OFF');
  });
});

// Clear answer cache
document.getElementById('clearCache').addEventListener('click', () => {
  chrome.storage.local.set({ answersCache: {} }, () => {
    showStatus('✅ Answer cache cleared!');
  });
});

// Clear all keys
document.getElementById('clearKeys').addEventListener('click', () => {
  if (confirm('Delete all saved API keys permanently?')) {
    const empty = {};
    ALL_KEYS.forEach(k => empty[k] = '');
    chrome.storage.local.set(empty, () => {
      ALL_INDICES.forEach(i => {
        const el = document.getElementById(`apiKey${i}`);
        if (el) el.value = '';
      });
      updateDots(empty);
      updateVisibility();
      showStatus('✅ All API keys deleted', 'error');
    });
  }
});

// ─── Hover Delay Slider ───────────────────────────────────────────────────────
delaySlider.addEventListener('input', () => {
  const ms = parseInt(delaySlider.value);
  setDelayUI(ms);
  chrome.storage.local.set({ hoverDelay: ms });
});

delayReset.addEventListener('click', () => {
  setDelayUI(DEFAULT_DELAY);
  chrome.storage.local.set({ hoverDelay: DEFAULT_DELAY }, () => {
    showStatus('⏱ Delay reset to 4.0s');
  });
});

// ─── Clickable Key Numbers ────────────────────────────────────────────────────
document.querySelectorAll('.key-index').forEach((el, idx) => {
  el.addEventListener('click', () => {
    chrome.storage.local.set({ currentKeyIndex: idx }, () => {
      highlightKeyIndex(idx);
      showStatus(`🔑 Switched to key #${idx + 1}`);
    });
  });
});
