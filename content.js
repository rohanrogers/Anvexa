/**
 * Anvexa v1.0 : Multi-Provider AI Quiz Solver
 *
 * Architecture:
 *   Content script injected into every page. Detects quiz questions on hover,
 *   routes them through a resilient multi-provider AI pipeline (Gemini, Grok,
 *   OpenRouter), and renders instant answers inside an encapsulated Shadow DOM overlay.
 *
 * Providers supported:
 *   Google Gemini  (key prefix: AIza)
 *   xAI Grok       (key prefix: xai-)
 *   OpenRouter     (key prefix: sk-or-)  Llama 3.3, Nemotron, Gemini Flash, Grok, Auto-Router
 *
 * Key features:
 *   Up to 10 API keys with automatic rotation on quota exhaustion
 *   Cross-tab key index synchronization via chrome.storage.onChanged
 *   Closed Shadow DOM for complete CSS/JS isolation from host pages
 *   Vision pipeline with smart bounding-box cropping
 *   Configurable hover delay via extension popup
 *   LRU answer cache with bulk eviction
 */

'use strict';

// =============================================================================
// CONSTANTS
// =============================================================================

const PANEL_ID = 'anvexa-panel';
const INDICATOR_ID = 'anvexa-indicator';
const DEFAULT_DELAY = 4000;           // default hover debounce (ms)
const AUTO_HIDE_MS = 25000;          // panel auto-dismiss timeout
const CACHE_MAX = 100;            // max cached answers before eviction
const CACHE_EVICT = 50;             // number of oldest entries to purge
const MAX_TOKENS = 512;            // AI response token cap
const TEMPERATURE = 0.1;            // AI sampling temperature
const CROP_PAD_PX = 20;             // screenshot crop padding (CSS px)
const JPEG_QUALITY = 0.9;            // vision screenshot compression
const BLOCK_MAX_VP = 0.75;           // max block height as viewport fraction (Phase 1)
const INDICATOR_MAX_VP = 0.85;          // max indicator height as viewport fraction

// =============================================================================
// MODEL REGISTRIES (ordered by priority within each provider)
// =============================================================================

/** @type {string[]} Google Gemini free-tier models (highest quota first) */
const GEMINI_MODELS = [
  'gemini-2.5-flash',               // 10 RPM, 250 RPD
  'gemini-2.5-flash-lite-preview',  // 15 RPM, 1000 RPD (preview)
  'gemini-2.5-pro',                 //  5 RPM, 100 RPD
  'gemini-1.5-flash',               // stable fallback
  'gemini-1.5-flash-8b'             // lightest fallback
];

/** @type {string[]} xAI Grok models */
const GROK_MODELS = [
  'grok-4-0709',
  'grok-4.20-reasoning',
  'grok-2',
  'grok-beta'
];

/** @type {string[]} OpenRouter free-tier models (ranked by intelligence) */
const OPENROUTER_MODELS = [
  'meta-llama/llama-3.3-70b-instruct:free',
  'x-ai/grok-4.1-fast',
  'google/gemini-2.5-flash:free',
  'nvidia/llama-3.1-nemotron-70b-instruct:free',
  'openrouter/free'
];

/** Map model substrings to human-readable provider labels for the UI badge */
const OPENROUTER_LABELS = [
  ['llama', 'nemotron', false, 'Llama 3.3'],
  ['nemotron', null, true, 'Nemotron'],
  ['gemini', null, true, 'Gemini Flash'],
  ['grok', null, true, 'Grok AI'],
  ['sherlock', null, true, 'Grok AI'],
];

/**
 * Resolve a human-readable provider label from the model ID.
 * @param {string} model   The full model identifier string
 * @returns {string}        Display name for the UI badge
 */
function resolveOpenRouterLabel(model) {
  if (model === 'openrouter/free') return 'Auto-Router';
  for (const [keyword, exclude, _, label] of OPENROUTER_LABELS) {
    if (model.includes(keyword) && (!exclude || !model.includes(exclude))) return label;
  }
  return 'OpenRouter';
}

// =============================================================================
// STATE
// =============================================================================

let isEnabled = true;
let logEnabled = false;
let apiKeys = [];       // up to 10 keys, tried in rotation on quota exhaustion
let pendingReq = false;
let lastQuestionText = null;     // tracks processed question text to avoid re-triggers
let lastBlock = null;     // tracks the physical DOM block element for vision cropping
let currentKeyIndex = 0;        // index of the currently active API key
let debounceMs = DEFAULT_DELAY;

// =============================================================================
// ISOLATED UI LAYER (closed Shadow DOM for style encapsulation)
// =============================================================================

let uiHost = null;
let uiShadow = null;

/**
 * Lazily create (or re-attach) the invisible full-viewport host element
 * with a closed Shadow DOM. Encapsulating UI inside a shadow root prevents
 * CSS conflicts with the host page and keeps extension markup cleanly
 * separated from the page DOM.
 * @returns {ShadowRoot}
 */
function getUI() {
  if (!uiHost || (!document.body.contains(uiHost) && !document.documentElement.contains(uiHost))) {
    uiHost = document.createElement('div');
    uiHost.id = 'anvx-' + Math.random().toString(36).substring(2, 9);
    uiHost.style.cssText = 'all:initial!important;position:fixed!important;top:0!important;left:0!important;width:100vw!important;height:100vh!important;pointer-events:none!important;z-index:2147483647!important;';
    uiShadow = uiHost.attachShadow({ mode: 'closed' });
    const root = document.fullscreenElement || document.webkitFullscreenElement || document.mozFullScreenElement || document.documentElement;
    root.appendChild(uiHost);
  }
  return uiShadow;
}

// =============================================================================
// SETTINGS & STORAGE SYNC
// =============================================================================

const ALL_KEYS_ARR = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(i => `apiKey${i}`);

function loadKeys(d) {
  apiKeys = ALL_KEYS_ARR.map(k => d[k]).filter(k => k && k.trim());
}

chrome.storage.local.get([...ALL_KEYS_ARR, 'enabled', 'logEnabled', 'currentKeyIndex', 'hoverDelay'], (d) => {
  isEnabled = d.enabled !== false;
  logEnabled = !!d.logEnabled;
  if (d.currentKeyIndex !== undefined) currentKeyIndex = d.currentKeyIndex;
  if (d.hoverDelay) debounceMs = d.hoverDelay;
  loadKeys(d);
  log('Anvexa v1.0 loaded. Enabled:', isEnabled, '| Keys:', apiKeys.length, '| Delay:', debounceMs + 'ms');
});

chrome.storage.onChanged.addListener((changes) => {
  if (changes.enabled) isEnabled = changes.enabled.newValue !== false;
  if (changes.logEnabled) logEnabled = !!changes.logEnabled.newValue;
  if (changes.currentKeyIndex && changes.currentKeyIndex.newValue !== undefined) {
    currentKeyIndex = changes.currentKeyIndex.newValue;
  }
  if (changes.hoverDelay && changes.hoverDelay.newValue) {
    debounceMs = changes.hoverDelay.newValue;
    log('Hover delay updated to:', debounceMs + 'ms');
  }
  if (ALL_KEYS_ARR.some(k => changes[k])) {
    chrome.storage.local.get(ALL_KEYS_ARR, loadKeys);
  }
});

// =============================================================================
// HELPERS
// =============================================================================

function log(...a) {
  if (logEnabled) console.log('%c[Anvexa]', 'color:#818cf8;font-weight:bold', ...a);
}

/**
 * Create a debounced wrapper. If `ms` is a function, it is evaluated on every
 * invocation so the delay can be changed at runtime (e.g. via the popup slider).
 * @param {Function} fn   The function to debounce
 * @param {number|Function} ms  Delay in milliseconds, or a getter returning it
 * @returns {Function}
 */
let hoverTimer;
function debounce(fn, ms) {
  let timer;
  return (...args) => {
    clearTimeout(timer);
    const delay = typeof ms === 'function' ? ms() : ms;
    timer = setTimeout(() => fn(...args), delay);
  };
}

// ─── QUESTION TEXT HEURISTIC ──────────────────────────────────────────────────
// Used ONLY as a secondary filter, never to return early before MCQ check.
function looksLikeQuestion(text) {
  if (!text || text.length < 8) return false;
  const t = text.toLowerCase();
  return (
    text.includes('?') ||
    /^q\s*\d+[\.\)\:\s]/im.test(text) ||
    /question\s*\d*/i.test(text) ||
    /^\d+[\.\)]\s+\w/m.test(text) ||
    /choose the (correct|best|right)/i.test(t) ||
    /which (of|one|option|is|are|was|were|does|do|can|will)/i.test(t) ||
    /what (is|are|was|does|do|can|should)/i.test(t) ||
    /identify the|select (all|the|one)|true or false|fill in/i.test(t) ||
    /how (many|much|does|do|is|are|can|should)/i.test(t) ||
    /when |who (is|are|was|were|did)|why (is|are|was)/i.test(t) ||
    /define|explain|describe|calculate|find the|solve/i.test(t)
  );
}

// ─── FIND QUESTION BLOCK ──────────────────────────────────────────────────────
/**
 * THE CORE FIX:
 *
 * OLD BUG 1: When hovering question <p>, returned <p> itself because it matched
 *            looksLikeQuestion() before ever checking for radio inputs → no options found.
 *
 * OLD BUG 2: When hovering a <input type="radio">, returned the wrapping <label>
 *            (which has exactly 1 input) → only saw one isolated option, no question text.
 *
 * FIX: Two-phase search.
 *   Phase 1 (MCQ): Walk UP looking for a node with 2+ radio/checkbox inputs.
 *                  Requires 2+ so we skip past individual <label> wrappers.
 *                  This finds the SAME container regardless of whether you hover
 *                  the question text or any of the radio buttons.
 *   Phase 2 (text-only): If no MCQ found, look for text-only question block.
 */
function findQuestionBlock(el) {
  if (!el || el === uiHost) return null;

  // ── Phase 1: MCQ block (requires 2+ inputs) ──────────────────────────────
  // Strategy: find the SMALLEST ancestor with 2+ inputs, then keep walking UP
  // as long as the parent still contains those same inputs AND adds meaningful
  // question text. This handles split-layout LMS sites (e.g. Infosys Springboard)
  // where the question title is in a sibling div above the options container.
  let node = el;
  let bestMCQNode = null;

  for (let i = 0; i < 20; i++) {
    if (!node || node === document.body || node === document.documentElement) break;

    // Prevent swallowing the entire page. Stop climbing if container is > 75% of viewport height.
    if (node.getBoundingClientRect().height > window.innerHeight * BLOCK_MAX_VP) {
      log('Container too large, halting upward search early');
      break;
    }

    const inputs = node.querySelectorAll('input[type="radio"], input[type="checkbox"]');
    if (inputs.length >= 2) {
      const text = (node.innerText || '').trim();
      if (text.length > 15) {
        bestMCQNode = node; // keep walking up to absorb question text siblings
        // Stop if the node already contains clear question-like text
        // (after rough option removal check)
        const clone = node.cloneNode(true);
        clone.querySelectorAll('input[type="radio"], input[type="checkbox"]').forEach(inp => {
          const w = inp.closest('label') || inp.parentElement;
          if (w && w !== clone) w.remove(); else inp.remove();
        });
        clone.querySelectorAll('button, input[type="submit"], input[type="reset"]').forEach(b => b.remove());
        const cleanText = (clone.innerText || '').replace(/\s+/g, ' ').trim();
        if (cleanText.length > 25 && looksLikeQuestion(cleanText)) {
          log('Phase 1 match (self-contained):', node.tagName, node.className?.toString().slice(0, 40));
          return node; // has both question text + options — perfect
        }
      }
    }

    node = node.parentElement;
  }

  // If we found an MCQ node but it lacked question text, return the best one found
  // (extractContent will then search siblings for the question text)
  if (bestMCQNode) {
    log('Phase 1 match (split-layout, will search siblings for question text):', bestMCQNode.tagName);
    return bestMCQNode;
  }

  // ── Phase 2: Text-only question (no MCQ options) ─────────────────────────
  node = el;
  for (let i = 0; i < 8; i++) {
    if (!node || node === document.body) break;
    const text = (node.innerText || '').trim();
    if (text.length > 30 && looksLikeQuestion(text)) {
      log('Phase 2 match: text-only question at', node.tagName);
      return node;
    }
    node = node.parentElement;
  }

  return null;
}

// ─── EXTRACT CONTENT ──────────────────────────────────────────────────────────
/**
 * Extracts question text and MCQ options cleanly.
 *
 * KEY TECHNIQUE: Clone the block → strip all radio/checkbox label containers
 * from the clone → remaining text = clean question text with no option pollution.
 */
function extractContent(block) {
  if (!block) return { questionText: '', options: [], hasImage: false };

  const inputs = block.querySelectorAll('input[type="radio"], input[type="checkbox"]');

  // ── Step 1: Extract MCQ option labels ──────────────────────────────────────
  const options = [];
  const usedEls = new Set(); // track which DOM elements are option containers
  let inputType = null;

  inputs.forEach((inp, idx) => {
    if (inp.type === 'radio') inputType = 'radio';
    if (inp.type === 'checkbox' && inputType !== 'radio') inputType = 'checkbox';
    let labelText = '';
    let labelEl = null;

    // Method A: <label for="id">
    if (inp.id) {
      labelEl = block.querySelector(`label[for="${inp.id}"]`) ||
        document.querySelector(`label[for="${inp.id}"]`);
    }

    // Method B: ancestor <label> wrapping the input
    if (!labelEl) labelEl = inp.closest('label');

    if (labelEl && !usedEls.has(labelEl)) {
      usedEls.add(labelEl);
      // Clone the label and strip inputs so we get only the text
      const lblClone = labelEl.cloneNode(true);
      lblClone.querySelectorAll('input, button').forEach(c => c.remove());
      labelText = lblClone.innerText.trim();
    }

    // Method C: next sibling span/div
    if (!labelText) {
      let sib = inp.nextElementSibling;
      while (sib && !labelText) {
        const t = sib.innerText?.trim();
        if (t) { labelText = t; usedEls.add(sib); }
        sib = sib.nextElementSibling;
      }
    }

    // Method D: parent element text (minus input value)
    if (!labelText && inp.parentElement) {
      const parClone = inp.parentElement.cloneNode(true);
      parClone.querySelectorAll('input, button').forEach(c => c.remove());
      labelText = parClone.innerText.trim();
      usedEls.add(inp.parentElement);
    }

    if (labelText && labelText.length > 0 && !options.includes(labelText)) {
      options.push(labelText);
    } else if (!labelText) {
      options.push(`Option ${idx + 1}`);
    }
  });

  // ── Step 2: Clone block → strip option containers → get clean question text ─
  const clone = block.cloneNode(true);

  // Remove all radio/checkbox inputs and their label containers from the clone
  clone.querySelectorAll('input[type="radio"], input[type="checkbox"]').forEach(inp => {
    // Try to remove the closest wrapping label or parent (which is the option row)
    const wrapper = inp.closest('label') || inp.parentElement;
    if (wrapper && wrapper !== clone) {
      wrapper.remove();
    } else {
      inp.remove();
    }
  });

  // Also strip Reset/Save/Submit buttons — they're not question text
  clone.querySelectorAll('button, input[type="submit"], input[type="button"], input[type="reset"]').forEach(b => b.remove());

  // Also strip select dropdowns (we handle them separately)
  const selectOptions = [];
  block.querySelectorAll('select option').forEach(opt => {
    if (opt.value && opt.innerText.trim()) selectOptions.push(opt.innerText.trim());
  });
  if (selectOptions.length > 0 && options.length === 0) options.push(...selectOptions);
  clone.querySelectorAll('select').forEach(s => s.remove());

  // Clean up question text
  let questionText = (clone.innerText || clone.textContent || '').trim();
  questionText = questionText
    .split('\n')
    .map(l => l.trim())
    .filter(l => l.length > 0)
    .join(' ')
    .replace(/\s{2,}/g, ' ')
    .trim();

  // ── SPLIT-LAYOUT FIX (Infosys Springboard, Canvas, etc.) ─────────────────────
  // Some LMS sites put the question text in one box and the radio options in a
  // completely separate sibling box. When that happens, the block returned by
  // findQuestionBlock is the OPTIONS container — it has 2+ inputs (good) but after
  // stripping them the remaining text is nearly empty. Fix: if questionText is too
  // short, walk backwards through nearby siblings (and the parent's siblings) to
  // find the real question text sitting above the options box.
  if (questionText.length < 25) {
    const textCandidates = [];

    // Helper: collect non-empty text from an element (excluding inputs/buttons)
    function grabText(el) {
      if (!el) return '';
      const cl = el.cloneNode(true);
      cl.querySelectorAll('input, button, select, script, style').forEach(n => n.remove());
      return (cl.innerText || cl.textContent || '').replace(/\s+/g, ' ').trim();
    }

    // ── Springboard fast-path ────────────────────────────────────────────────
    // Springboard DOM: div#problemStatement (question) is a sibling of div#options
    // (options). The mat-radio-group is 3 levels deep inside div#options, so the
    // generic sibling walk never reaches #problemStatement. Check for it directly.
    const springboardQ = document.querySelector('#problemStatement');
    if (springboardQ) {
      const t = grabText(springboardQ);
      if (t.length > 10) {
        questionText = t;
        log('Springboard #problemStatement fast-path:', t.slice(0, 100));
      }
    }

    // ── Generic sibling walk (up to 4 ancestor levels) ───────────────────────
    // Handles any other LMS with split question/options layout.
    // Structure example: block → form → div#options → [sibling] div#question
    // We need to go 4 levels up to cover nested wrappers like Springboard's
    // mat-radio-group → form → div#options → parent → sibling#problemStatement
    if (questionText.length < 25) {
      let ancestor = block;
      for (let level = 0; level < 4 && ancestor && ancestor !== document.body; level++) {
        let sib = ancestor.previousElementSibling;
        const limit = level === 0 ? 5 : 3;
        for (let i = 0; i < limit && sib; i++) {
          const t = grabText(sib);
          if (t.length > 10) textCandidates.unshift(t);
          sib = sib.previousElementSibling;
        }
        ancestor = ancestor.parentElement;
      }

      if (textCandidates.length > 0) {
        const sibText = textCandidates.join(' ').replace(/\s+/g, ' ').trim();
        questionText = sibText + (questionText ? ' ' + questionText : '');
        log('Split-layout: pulled question text from sibling:', sibText.slice(0, 100));
      }
    }
  }

  // Check for images in the original block
  const hasImage = block.querySelector('img') !== null ||
    block.querySelector('[style*="background-image"]') !== null;

  log('Question:', questionText.slice(0, 120));
  log('Options:', options);
  log('Has image:', hasImage);
  log('Input type:', inputType);

  return { questionText, options, hasImage, inputType };
}

// =============================================================================
// AI PROVIDER ROUTER
// =============================================================================

/**
 * Query the AI pipeline with automatic provider detection, model fallback,
 * and key rotation. Returns { text, provider } on success or an error string.
 *
 * @param {string}   questionText      Clean question text
 * @param {string[]} options           MCQ option labels
 * @param {string|null} screenshotDataUrl  Base64 data URL for vision, or null
 * @param {string|null} inputType      'radio' | 'checkbox' | null
 * @returns {Promise<{text: string, provider: string}|string>}
 */
async function queryAI(questionText, options, screenshotDataUrl = null, inputType = null) {
  if (!apiKeys.length) return '⚠️ No API key set.\nClick the Anvexa icon in your toolbar and save at least one API key.';

  const optStr = options.length > 0
    ? '\n\nAnswer Options:\n' + options.map((o, i) => `${String.fromCharCode(65 + i)}. ${o}`).join('\n')
    : '';

  const typeHint = inputType === 'radio' ? "\n- This is a single-select question (radio buttons). There is exactly ONE correct answer." :
    inputType === 'checkbox' ? "\n- This is a multiple-select question (checkboxes). There may be MULTIPLE correct answers." : "";

  const prompt = `You are an expert quiz and exam solver. Answer accurately and concisely.

QUESTION:
${questionText}${optStr}

RULES:
- If options are given: state the correct letter(s) AND the full option text.${typeHint}
- If open-ended: answer directly and accurately.
- If the question involves an image, analyze the screenshot provided.
- DO NOT provide any reasoning, explanation, or extra text. ONLY provide the answer.

FORMAT YOUR RESPONSE EXACTLY LIKE THIS:
✅ Answer: [letter if MCQ, or direct answer]`;

  const parts = [{ text: prompt }];
  if (screenshotDataUrl) {
    const base64 = screenshotDataUrl.split(',')[1];
    parts.unshift({ inlineData: { mimeType: 'image/png', data: base64 } });
  }

  const contents = [{ role: 'user', parts }];
  log('Sending to AI. Vision:', !!screenshotDataUrl, '| Options:', options.length, '| Keys:', apiKeys.length);

  // Track which models are dead (wrong name / globally unavailable) so we don't
  // waste calls retrying them with every key.
  const deadModels = new Set();

  // Error classification:
  //   QUOTA  (429) → skip this key+model, try next
  //   MODEL  (404) → mark model dead, skip for ALL keys
  //   KEY    (400/403) → skip entire key, try next key
  const startIdx = currentKeyIndex || 0;
  for (let i = 0; i < apiKeys.length; i++) {
    const keyIdx = (startIdx + i) % apiKeys.length;
    const key = apiKeys[keyIdx];
    let keyBad = false;

    const isGrok = key.startsWith('xai-');
    const isOpenRouter = key.startsWith('sk-or-');

    let targetModels = GEMINI_MODELS;
    if (isGrok) targetModels = GROK_MODELS;
    if (isOpenRouter) targetModels = OPENROUTER_MODELS;

    for (const model of targetModels) {
      if (deadModels.has(model)) continue;

      try {
        let res;
        if (isGrok || isOpenRouter) {
          const messages = [{
            role: 'user',
            content: screenshotDataUrl ? [
              { type: 'text', text: prompt },
              { type: 'image_url', image_url: { url: screenshotDataUrl } }
            ] : prompt
          }];

          const baseUrl = isOpenRouter ? 'https://openrouter.ai/api/v1/chat/completions' : 'https://api.x.ai/v1/chat/completions';
          const headers = {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${key}`
          };

          if (isOpenRouter) {
            headers['HTTP-Referer'] = 'https://github.com/anvexa';
            headers['X-Title'] = 'Anvexa';
          }

          res = await fetch(baseUrl, {
            method: 'POST',
            headers,
            body: JSON.stringify({ messages, model, temperature: TEMPERATURE, max_tokens: MAX_TOKENS })
          });
        } else {
          const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`;
          res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ contents, generationConfig: { temperature: TEMPERATURE, maxOutputTokens: MAX_TOKENS } })
          });
        }

        // ── Check HTTP status first ──
        if (res.status === 429) {
          log(`Key …${key.slice(-4)} / ${model}: 429 quota — try next`);
          continue; // try next model for this key
        }
        if (res.status === 403 || res.status === 401) {
          log(`Key …${key.slice(-4)}: auth error (${res.status}) — skip key`);
          keyBad = true; break;
        }
        if (res.status === 404) {
          log(`Model ${model}: 404 not found — marking dead`);
          deadModels.add(model); continue;
        }

        const json = await res.json();

        if (json.error) {
          const msg = json.error.message || '';
          const code = json.error.code || json.error.status || json.error.type || '';
          log(`Key …${key.slice(-4)} / ${model} API error [${code}]:`, msg);

          // Quota exhausted → try next model/key
          if (/quota|RESOURCE_EXHAUSTED|rate.?limit|limit.*0/i.test(msg) || code === 'RESOURCE_EXHAUSTED' || code === 429) {
            continue;
          }
          // Model not found → mark dead, try next model
          if (/not.?found|unavailable|deprecated/i.test(msg) || code === 'NOT_FOUND' || code === 'invalid_request_error') {
            deadModels.add(model); continue;
          }
          // Invalid key / permission → skip entire key
          if (/invalid.*key|api.?key|permission|forbidden|unauthorized/i.test(msg) || code === 401 ||
            code === 'INVALID_ARGUMENT' || code === 'PERMISSION_DENIED' || code === 'UNAUTHENTICATED' || code === 'authentication_error') {
            log(`Key …${key.slice(-4)}: invalid key — skip key`);
            keyBad = true; break;
          }
          // Unknown error — log and try next, don't abort everything
          log(`Key …${key.slice(-4)} / ${model}: unknown error, skipping:`, msg);
          continue;
        }

        let text = '';
        if (isGrok || isOpenRouter) {
          text = json?.choices?.[0]?.message?.content?.trim() || '';
        } else {
          text = json?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('').trim() || '';
        }
        if (text) {
          log(`✅ Answer via key …${key.slice(-4)} / model ${model}`);
          // Save the current working key index and the string to storage to sync with popup
          if (currentKeyIndex !== keyIdx) {
            currentKeyIndex = keyIdx;
            chrome.storage.local.set({ currentKeyIndex });
          }
          chrome.storage.local.set({ activeApiKey: key });

          let provider = isGrok ? 'Grok AI' : 'Gemini AI';
          if (isOpenRouter) provider = resolveOpenRouterLabel(model);

          return { text, provider };
        }

        // Empty response — try next
        log(`Key …${key.slice(-4)} / ${model}: empty response, trying next`);
        continue;

      } catch (err) {
        log(`Network error on key …${key.slice(-4)} / ${model}:`, err.message);
        continue; // network blip — try next combo
      }
    }

    if (!keyBad) {
      log(`Key …${key.slice(-4)}: all models tried, shifting to next key…`);
    } else {
      log(`Key …${key.slice(-4)}: invalid key, shifting to next key…`);
    }

    // Update the tracker so the next request starts from the next available key
    currentKeyIndex = (keyIdx + 1) % apiKeys.length;
    chrome.storage.local.set({ currentKeyIndex });
  }

  return `❌ All API keys are quota-exhausted.\nAdd more keys in the Anvexa extension settings.`;
}

// =============================================================================
// GLASS PANEL (answer overlay)
// =============================================================================
function showPanel(content, isLoading = false) {
  removePanel();

  const shadow = getUI();

  const panel = document.createElement('div');
  panel.id = PANEL_ID;

  panel.style.cssText = [
    'all:initial!important',
    'position:fixed!important',
    'pointer-events:auto!important',
    'top:20px!important',
    'right:20px!important',
    'width:360px!important',
    'max-height:75vh!important',
    'overflow-y:auto!important',
    'background:rgba(8,12,28,0.93)!important',
    'backdrop-filter:blur(22px) saturate(180%)!important',
    '-webkit-backdrop-filter:blur(22px) saturate(180%)!important',
    'border:1px solid rgba(99,102,241,0.45)!important',
    'border-radius:18px!important',
    'box-shadow:0 0 0 1px rgba(255,255,255,0.06),0 28px 64px rgba(0,0,0,0.65),0 0 48px rgba(99,102,241,0.18)!important',
    'color:#e2e8f0!important',
    'z-index:2147483647!important',
    'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif!important',
    'font-size:14px!important',
    'line-height:1.6!important',
    'padding:0!important',
  ].join(';');

  panel.innerHTML = `
    <style>
      @keyframes anvxIn { from{opacity:0;transform:translateX(18px)} to{opacity:1;transform:none} }
      @keyframes anvxPulse { 0%,100%{opacity:.6} 50%{opacity:1} }
      #${PANEL_ID} { animation: anvxIn .28s cubic-bezier(.16,1,.3,1) !important; }
      #${PANEL_ID} *  { box-sizing:border-box; font-family:inherit; }
      #${PANEL_ID}::-webkit-scrollbar { width:4px; }
      #${PANEL_ID}::-webkit-scrollbar-thumb { background:rgba(99,102,241,.4); border-radius:4px; }
    </style>

    <!-- Header -->
    <div style="padding:13px 16px 11px;border-bottom:1px solid rgba(255,255,255,.08);display:flex;align-items:center;justify-content:space-between;">
      <div style="display:flex;align-items:center;gap:8px;">
        <span style="background:linear-gradient(135deg,#6366f1,#8b5cf6);width:24px;height:24px;border-radius:7px;display:flex;align-items:center;justify-content:center;font-size:13px;flex-shrink:0;">✦</span>
        <span style="font-weight:700;font-size:14px;color:#c7d2fe;">Anvexa</span>
        <span id="anvx-badge" style="font-size:11px;color:#64748b;background:rgba(255,255,255,.06);padding:2px 8px;border-radius:20px;">Gemini AI</span>
      </div>
      <div style="display:flex;gap:10px;align-items:center;">
        <span id="anvx-copy" title="Copy answer" style="cursor:pointer;color:#94a3b8;font-size:15px;user-select:none;" >⎘</span>
        <span id="anvx-pin"  title="Pin (keep open)" style="cursor:pointer;color:#94a3b8;font-size:13px;user-select:none;">📌</span>
        <span id="anvx-close" title="Close" style="cursor:pointer;color:#94a3b8;font-size:22px;line-height:1;user-select:none;">×</span>
      </div>
    </div>

    <!-- Body -->
    <div id="anvx-body" style="padding:14px 16px;white-space:pre-wrap;word-break:break-word;color:#e2e8f0;${isLoading ? 'color:#94a3b8;' : ''}">
      ${isLoading ? '<span id=\"anvx-thinking\">✦ Anvexa is thinking…</span><span id=\"anvx-dots\" style=\"display:inline-flex;gap:6px;margin-left:10px;vertical-align:middle;\"></span>' : escHtml(content)}
    </div>

    <!-- Footer -->
    <div style="padding:8px 16px 12px;display:flex;gap:8px;">
      <button id="anvx-vision" style="flex:1;padding:6px 10px;background:rgba(99,102,241,.15);border:1px solid rgba(99,102,241,.3);border-radius:8px;color:#a5b4fc;font-size:12px;font-weight:600;cursor:pointer;font-family:inherit;">📷 Re-scan with Vision</button>
    </div>
  `;

  shadow.appendChild(panel);

  // ── Green dot animation: after 2s show dots one by one (●  ●●  ●●●) ──────────
  // Each dot = "still working, hang on". Dots clear automatically when answer arrives.
  const dotColor = isLoading === 'vision' ? '#3b82f6' : '#22c55e'; // Blue for Vision, Green for Text
  // Apply !important to everything so hostile websites don't inherit global span CSS over dots
  const DOT_STYLE = `width:9px!important;height:9px!important;border-radius:50%!important;background:${dotColor}!important;display:inline-block!important;opacity:0!important;transition:opacity .35s ease!important`;
  let dotTimers = [];
  if (isLoading) {
    const dotsEl = panel.querySelector('#anvx-dots');
    if (dotsEl) {
      [0, 1, 2].forEach(i => {
        const dot = document.createElement('span');
        dot.style.cssText = DOT_STYLE;
        dotsEl.appendChild(dot);
        const t = setTimeout(() => { dot.style.setProperty('opacity', '1', 'important'); }, 2000 + i * 600);
        dotTimers.push(t);
      });
    }
  }
  panel._clearDots = () => dotTimers.forEach(clearTimeout);

  // Close
  let pinned = false;
  panel.querySelector('#anvx-close').onclick = () => removePanel();

  // Pin
  const pinBtn = panel.querySelector('#anvx-pin');
  pinBtn.onclick = () => {
    pinned = !pinned;
    pinBtn.style.filter = pinned ? 'brightness(2)' : '';
  };

  // Copy
  panel.querySelector('#anvx-copy').onclick = () => {
    const txt = panel.querySelector('#anvx-body')?.innerText || content;
    navigator.clipboard.writeText(txt).catch(() => { });
    const el = panel.querySelector('#anvx-copy');
    el.textContent = '✓'; setTimeout(() => { el.textContent = '⎘'; }, 1500);
  };

  // Vision re-scan
  panel.querySelector('#anvx-vision').onclick = async () => {
    const body = panel.querySelector('#anvx-body');
    body.textContent = '📷 Taking screenshot and cropping…';

    // Attempt to crop to the last identified block
    const clipRect = lastBlock ? lastBlock.getBoundingClientRect() : null;
    const dataUrl = await screenshot(clipRect);

    if (dataUrl) {
      body.textContent = '🤖 Analyzing image…';
      const { questionText, options, inputType } = lastBlock ? extractContent(lastBlock) : { questionText: 'Analyze this quiz screenshot.', options: [], inputType: null };
      const result = await queryAI(questionText, options, dataUrl, inputType);
      const text = typeof result === 'string' ? result : result.text;
      const provider = typeof result === 'string' ? 'Vision' : (result.provider + ' Vision');
      body.textContent = text;
      panel.querySelector('#anvx-badge').textContent = provider;
    } else {
      body.textContent = '❌ Screenshot failed. Are you in fullscreen? Try Alt+A shortcut.';
    }
  };

  // Auto-hide after configured timeout unless pinned
  const t = setTimeout(() => { if (!pinned) removePanel(); }, AUTO_HIDE_MS);
  panel._autoHide = t;
}

function updatePanelBody(text) {
  const panel = uiShadow?.getElementById(PANEL_ID);
  const body = panel?.querySelector('#anvx-body');
  if (body) {
    // Clear dot animation timers and hide dots
    panel._clearDots?.();
    const dotsEl = panel.querySelector('#anvx-dots');
    if (dotsEl) dotsEl.remove();
    const thinkEl = panel.querySelector('#anvx-thinking');
    if (thinkEl) thinkEl.remove();
    body.style.animation = '';
    body.style.color = '#e2e8f0';
    body.textContent = text;
  } else {
    showPanel(text);
  }
}

function removePanel() {
  const p = uiShadow?.getElementById(PANEL_ID);
  if (p) { clearTimeout(p._autoHide); p._clearDots?.(); p.remove(); }
  removeIndicator();
}

function escHtml(str) {
  return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// ─── HOVER INDICATOR (subtle blue outline on detected block) ──────────────────
function showIndicator(el) {
  removeIndicator();
  const r = el.getBoundingClientRect();
  if (!r.width) return;

  // Don't draw indicator if block is insanely huge (e.g. > 85% of viewport height)
  // this prevents the blue box from getting stuck over the whole page.
  if (r.height > window.innerHeight * INDICATOR_MAX_VP) return;

  const shadow = getUI();

  const d = document.createElement('div');
  d.id = INDICATOR_ID;
  Object.assign(d.style, {
    all: 'initial',
    position: 'fixed',
    top: `${r.top - 3}px`,
    left: `${r.left - 3}px`,
    width: `${r.width + 6}px`,
    height: `${r.height + 6}px`,
    border: '2px solid rgba(99,102,241,0.55)',
    borderRadius: '8px',
    background: 'rgba(99,102,241,0.05)',
    zIndex: '2147483646',
    pointerEvents: 'none',
    transition: 'all .15s ease'
  });
  shadow.appendChild(d);
}

function removeIndicator() {
  uiShadow?.getElementById(INDICATOR_ID)?.remove();
}

// ─── CACHE ────────────────────────────────────────────────────────────────────
function cacheKey(q, opts) {
  return btoa(encodeURIComponent((q + opts.join('|')).slice(0, 150))).replace(/[^a-zA-Z0-9]/g, '');
}
async function getCache(key) {
  return new Promise(r => chrome.storage.local.get('answersCache', d => r((d.answersCache || {})[key] || null)));
}
async function setCache(key, val) {
  chrome.storage.local.get('answersCache', d => {
    const c = d.answersCache || {};
    c[key] = val;
    const keys = Object.keys(c);
    if (keys.length > CACHE_MAX) {
      for (let i = 0; i < CACHE_EVICT; i++) {
        delete c[keys[i]];
      }
    }
    chrome.storage.local.set({ answersCache: c });
  });
}

// ─── SCREENSHOT ───────────────────────────────────────────────────────────────
async function screenshot(clipRect = null) {
  return new Promise(r => {
    chrome.runtime.sendMessage({ action: 'captureScreenshot' }, resp => {
      if (chrome.runtime.lastError || !resp?.dataUrl) {
        log('Screenshot error:', chrome.runtime.lastError);
        r(null);
        return;
      }

      // If no bounds provided, return full screen uncropped
      if (!clipRect) {
        r(resp.dataUrl);
        return;
      }

      // Dynamically crop the screen to exactly the question box to drastically reduce token usage
      const img = new Image();
      img.onload = () => {
        const canvas = document.createElement('canvas');
        const scale = window.devicePixelRatio || 1;

        // Add a 20px padding border around the crop 
        const pad = CROP_PAD_PX * scale;

        // Calculate crop bounds applying DRP scaling
        let sX = clipRect.left * scale - pad;
        let sY = clipRect.top * scale - pad;
        let sW = clipRect.width * scale + (pad * 2);
        let sH = clipRect.height * scale + (pad * 2);

        // Ensure bounds don't crash the canvas constraints
        sX = Math.max(0, sX);
        sY = Math.max(0, sY);
        sW = Math.min(sW, img.width - sX);
        sH = Math.min(sH, img.height - sY);

        canvas.width = sW;
        canvas.height = sH;

        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, sX, sY, sW, sH, 0, 0, sW, sH);

        // Export as compressed 0.9 quality JPEG (massively cheaper tokens than PNG)
        r(canvas.toDataURL('image/jpeg', JPEG_QUALITY));
      };

      // Fallback
      img.onerror = () => {
        log('Crop failed, falling back to full screen screenshot');
        r(resp.dataUrl);
      };

      img.src = resp.dataUrl;
    });
  });
}

// ─── MAIN HOVER HANDLER ────────────────────────────────────────────────────────
const onHover = debounce(async (e) => {
  if (!isEnabled || !apiKeys.length || pendingReq) return;
  if (e.target === uiHost) return;

  const block = findQuestionBlock(e.target);
  if (!block) return;

  const { questionText, options, hasImage, inputType } = extractContent(block);

  if (!questionText || questionText.length < 10) {
    return;
  }
  if (!looksLikeQuestion(questionText) && options.length === 0) {
    return;
  }

  // SPA Fix: Check actual text instead of DOM node reference so when
  // quiz goes to next page without refreshing, it triggers.
  const currentQHash = questionText + options.join('|');
  if (currentQHash === lastQuestionText) return;

  lastQuestionText = currentQHash;
  lastBlock = block; // Save for vision scan

  showIndicator(block);

  // Cache hit?
  const ck = cacheKey(questionText, options);
  const cached = await getCache(ck);
  if (cached) {
    log('Cache hit');
    const txt = typeof cached === 'string' ? cached : cached.text;
    const prov = typeof cached === 'string' ? 'Cache' : `${cached.provider} (Cache)`;
    showPanel(txt);
    const badge = uiShadow?.querySelector('#anvx-badge');
    if (badge) badge.textContent = prov;
    return;
  }

  // Start loading
  pendingReq = true;
  showPanel('✦ Anvexa is thinking…', hasImage ? 'vision' : 'text');

  // Set badge to searching mode
  const badge = uiShadow?.querySelector('#anvx-badge');
  if (badge) badge.textContent = 'Searching...';

  try {
    // Use vision ONLY if question explicitly contains an image/diagram
    let ss = null;
    if (hasImage) {
      log('Image detected → capturing cropped screenshot for vision');
      const r = block.getBoundingClientRect();
      ss = await screenshot({ left: r.left, top: r.top, width: r.width, height: r.height });
    }

    const result = await queryAI(questionText, options, ss, inputType);
    const text = typeof result === 'string' ? result : result.text;
    const provider = typeof result === 'string' ? 'Error' : result.provider;

    updatePanelBody(text);
    if (badge) badge.textContent = provider;

    setCache(ck, { text, provider });
  } catch (err) {
    log('Error:', err);
    updatePanelBody('❌ Error: ' + err.message);
  } finally {
    pendingReq = false;
  }
}, () => debounceMs);

// ─── EVENT LISTENERS ──────────────────────────────────────────────────────────
document.addEventListener('mouseover', onHover, { passive: true });

// Reset lastQuestionText when mouse leaves a block so re-hover works
document.addEventListener('mouseout', debounce((e) => {
  if (!e.relatedTarget) {
    // Mouse left the window entirely (minimized or moved out)
    lastQuestionText = null;
    removeIndicator();
  }
}, 200));

// Esc to close panel
document.addEventListener('keydown', async (e) => {
  if (e.key === 'Escape') { removePanel(); return; }

  // Alt+A: manually trigger on whatever element is focused / under cursor
  if (e.altKey && e.key.toLowerCase() === 'a' && isEnabled && apiKeys.length) {
    e.preventDefault();
    const target = document.activeElement || document.body;
    lastQuestionText = null; // force re-process
    lastBlock = null;
    onHover({ target });
  }
});

// Close panel on outside click
document.addEventListener('mousedown', (e) => {
  // e.target will be uiHost if clicking anywhere inside the panel or indicator
  if (uiShadow && uiShadow.getElementById(PANEL_ID) && e.target !== uiHost) {
    removePanel();
  }
});

// Fullscreen change: re-attach panel to new fullscreen root
document.addEventListener('fullscreenchange', () => {
  if (uiHost) {
    const root = document.fullscreenElement || document.documentElement;
    if (!root.contains(uiHost)) root.appendChild(uiHost);
  }
});

window.addEventListener('beforeunload', () => { removePanel(); removeIndicator(); });

console.log('%c✦ Anvexa v1.0 loaded', 'color:#818cf8;font-weight:bold;font-size:12px');
