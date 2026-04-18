# Anvexa

A Chrome Extension that surfaces contextual AI answers as you browse. Point at any question on a webpage, and Anvexa routes it through a provider agnostic AI pipeline with built in resilience, caching, and real time configuration. Built entirely with vanilla JavaScript on Manifest V3, zero npm dependencies.

## Why I Built This

I kept running into the same problem while building AI powered tools: you wire up one provider, hardcode one API key, and it works great until you hit a rate limit or the model gets deprecated. Then everything breaks and you're debugging at 2am.

So I built Anvexa to solve two things at once. First, I wanted a system where adding a new AI provider meant zero UI changes and zero config files. You just paste a key and the system figures out where to send it. Second, I wanted to explore what real resilience looks like at the browser extension level. Not retry once and show an error, but actually rotate keys, track dead models, sync state across tabs, and recover gracefully from every failure class I could think of. This turned into a surprisingly deep exercise in distributed systems thinking, just inside a browser tab.

## Architecture Overview

```
User hovers over a question
        |
        v
Debounced Event Handler (configurable 0.5s to 8s delay)
        |
        v
Question Block Detection (two phase DOM walker)
        |
        v
Content Extraction Engine (clones DOM, strips inputs, isolates clean text)
        |
        v
Cache Layer (chrome.storage lookup by question hash)
        |               |
    [cache hit]     [cache miss]
        |               |
        v               v
  Render from      Provider Router
  memory              (detects provider from key prefix,
                       selects correct API schema)
                         |
                         v
                   Model Fallback Chain
                   key rotation, dead model tracking, error classification
                         |
                         v
                   Shadow DOM Renderer (style-isolated overlay)
```

The system is provider agnostic. Every slot in the key manager accepts Gemini keys, Grok keys, or OpenRouter keys in any combination. You can fill all 10 slots with the same provider, mix providers across slots, or use just one. The router figures out the correct API schema automatically based on the key prefix.

## Key Engineering Decisions

### Provider Agnostic Key Detection

The system auto detects the provider based on the API key prefix. A key starting with `AIza` routes to Gemini. A key starting with `xai-` routes to Grok's native API. A key starting with `sk-or-` routes to OpenRouter. The user just pastes keys into any slot. No dropdowns, no config files, no provider selection UI.

This was a deliberate design choice to keep the UX frictionless while the backend handles the complexity of three entirely different API schemas (Gemini's `contents[]` format vs OpenAI's `messages[]` format).

### Resilient Failover Loop

The core `queryAI` function implements a nested retry loop: outer loop iterates over API keys, inner loop iterates over models per provider. Error classification drives the control flow:

| Error Type | Action |
|---|---|
| HTTP 429 (Rate Limited) | Skip to next model, same key |
| HTTP 404 (Model Not Found) | Mark model as dead globally, skip for all keys |
| HTTP 401/403 (Auth Failure) | Skip entire key, move to next |
| Quota Exhausted (JSON body) | Skip to next model |
| Empty Response | Skip to next model |
| Network Error | Skip to next key+model combo |

Dead models are tracked in a `Set` to avoid redundant calls across keys. The `currentKeyIndex` is persisted to `chrome.storage` and synced across all open tabs via `storage.onChanged`, so if Tab A exhausts Key 1 and switches to Key 2, Tab B immediately starts from Key 2 as well.

### Shadow DOM for UI Encapsulation

All UI elements (the answer panel, the question highlight indicator) are rendered inside a `closed` Shadow DOM attached to a full viewport overlay with `pointer-events: none`. This solves a real problem with browser extensions: CSS leakage. Without shadow isolation, the host page's global styles bleed into the extension's UI and break layouts. The closed shadow root guarantees complete style encapsulation.

The overlay is transparent and click through by default, with `pointer-events: auto` only on the actual interactive panel. The container uses a randomized ID on every page load to avoid collisions with any page element.

### Vision Pipeline with Smart Cropping

When a question contains an `<img>` tag or a `background-image` CSS property, the extension captures a screenshot via `chrome.tabs.captureVisibleTab`, then crops it to exactly the question block's bounding rect (with configurable padding) using an offscreen `<canvas>`. The cropped image is exported as a compressed JPEG instead of raw PNG, reducing token consumption by 60 to 80% for vision API calls.

Vision is only triggered when images are actually present in the question. Text only questions never invoke the screenshot pipeline.

### Two Phase Question Detection

Finding the "question block" on an arbitrary webpage is surprisingly hard. Different platforms structure their DOM completely differently. The algorithm uses two phases:

**Phase 1 (MCQ Detection):** Walk up the DOM tree from the hovered element looking for the smallest ancestor containing 2+ radio/checkbox inputs. Then continue walking up to absorb any sibling question text that lives outside the options container. This handles split layout platforms where the question title and options live in completely separate DOM branches.

**Phase 2 (Text Only Fallback):** If no MCQ inputs are found, look for the nearest ancestor whose `innerText` passes the question heuristic (regex based detection for patterns like "Which of the following...", "What is...", numbered questions, etc).

The content extraction engine then clones the detected block, strips all input elements and buttons from the clone, and extracts the remaining text as the clean question. This prevents option text from polluting the prompt sent to the AI.

### Configurable Hover Delay

The debounce delay is exposed as a slider in the extension popup (0.5s to 8.0s). The value is stored in `chrome.storage` and picked up by the content script in real time without requiring a page reload. The debounce function accepts either a static number or a lambda that returns the current delay, so changing the slider mid session takes effect on the very next hover.

### Intelligent Caching

Answers are cached in `chrome.storage.local` keyed by a hash of the question text + options. Cache entries store both the answer text and the provider name, so cached answers display which AI originally generated them (e.g., "Llama 3.3 (Cache)").

When the cache exceeds 100 entries, the system bulk deletes the 50 oldest entries in a single pass rather than evicting one at a time. This amortizes the storage write cost and prevents frequent small writes on every new question.

### Cross Tab State Synchronization

The active API key index is broadcast to all tabs via `chrome.storage.onChanged`. This prevents the common failure mode where multiple tabs all independently discover that Key 1 is exhausted by each making their own failed request. Instead, the first tab to detect exhaustion updates the index, and all other tabs immediately start from the next working key.

## Tech Stack

| Layer | Technology |
|---|---|
| Runtime | Chrome Extension (Manifest V3) |
| Language | Vanilla JavaScript (ES2020+) |
| Storage | chrome.storage.local |
| AI Providers | Google Gemini, xAI Grok, OpenRouter (Llama, Nemotron, Gemini Flash) |
| UI Isolation | Closed Shadow DOM |
| Screenshot | chrome.tabs.captureVisibleTab + Canvas API |
| Dependencies | None (zero npm packages) |

## Project Structure

```
anvexa/
  manifest.json      # Chrome Extension manifest (Manifest V3)
  background.js      # Service worker for screenshot capture
  content.js         # Core logic: detection, extraction, API routing, UI rendering
  popup.html         # Extension settings UI
  popup.js           # Settings logic: key management, delay slider, toggles
  icons/             # Extension icons (16, 48, 128px)
```

## Running Locally

1. Open `chrome://extensions` in your browser
2. Enable "Developer mode" (top right toggle)
3. Click "Load unpacked" and select the project folder
4. Click the Anvexa icon in the toolbar, paste at least one API key, and hit Save
5. Navigate to any webpage and hover over a question

## What I Learned Building This

Building a browser extension that works reliably across thousands of different websites taught me more about defensive programming than any textbook. Every platform structures its DOM differently. Every API provider has different error formats. Every browser security policy adds another constraint. The real challenge was not making it work on one site, but making it work on every site while gracefully handling every possible failure mode.

The Shadow DOM work was particularly interesting from a browser internals perspective. Understanding event retargeting, closed vs open shadow roots, and how `pointer-events` inheritance works across shadow boundaries required deep reading of the DOM spec rather than Stack Overflow answers. It also forced me to rethink how UI isolation actually works at the rendering engine level.

## License

MIT
