const DEFAULT_ALLOWLIST = 'github.com, example.com, google.com';
const ALARM_NAME = 'relay-keepalive';
const OFFSCREEN_PATH = 'offscreen.html';
const SW_KEEPALIVE_MS = 20_000;

const BANKING_BLOCKLIST = [
  'chase.com',
  'bankofamerica.com',
  'wellsfargo.com',
  'citibank.com',
  'citi.com',
  'capitalone.com',
  'usbank.com',
  'pnc.com',
  'td.com',
  'hsbc.com',
  'barclays.co.uk',
  'americanexpress.com',
  'paypal.com',
  'venmo.com',
  'stripe.com',
  'fidelity.com',
  'schwab.com',
  'vanguard.com',
  'etrade.com',
  'robinhood.com',
  'coinbase.com',
  'binance.com',
  'kraken.com',
];

let creatingOffscreen = null;
let syncPromise = null;
let swKeepaliveTimer = null;

async function setStatus(status, lastError = undefined) {
  const patch = { connectionStatus: status };
  if (lastError !== undefined) {
    patch.lastError = lastError;
  }
  await chrome.storage.local.set(patch);
  chrome.runtime.sendMessage({ type: 'status_updated', status, lastError }).catch(() => {});
}

function startSwKeepalive() {
  if (swKeepaliveTimer) return;
  swKeepaliveTimer = setInterval(() => {
    chrome.runtime.getPlatformInfo(() => {
      void chrome.runtime.lastError;
    });
  }, SW_KEEPALIVE_MS);
}

function stopSwKeepalive() {
  if (swKeepaliveTimer) {
    clearInterval(swKeepaliveTimer);
    swKeepaliveTimer = null;
  }
}

async function hasOffscreenDocument() {
  const offscreenUrl = chrome.runtime.getURL(OFFSCREEN_PATH);
  if (typeof chrome.runtime.getContexts === 'function') {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [offscreenUrl],
    });
    return contexts.length > 0;
  }
  if (typeof chrome.offscreen?.hasDocument === 'function') {
    return chrome.offscreen.hasDocument();
  }
  return false;
}

async function ensureOffscreenDocument() {
  if (await hasOffscreenDocument()) return;
  if (creatingOffscreen) {
    await creatingOffscreen;
    return;
  }
  creatingOffscreen = chrome.offscreen
    .createDocument({
      url: OFFSCREEN_PATH,
      reasons: ['WORKERS'],
      justification: 'Maintain persistent WebSocket connection to MCP Browser Relay',
    })
    .finally(() => {
      creatingOffscreen = null;
    });
  await creatingOffscreen;
}

async function appendActionLog(action, detail, ok) {
  const { actionLog = [] } = await chrome.storage.local.get({ actionLog: [] });
  const next = [{ ts: Date.now(), action, detail: String(detail).slice(0, 80), ok }, ...actionLog].slice(0, 5);
  await chrome.storage.local.set({ actionLog: next });
}

function buildWsUrl(relayUrl, token) {
  const base = relayUrl.trim().replace(/\/+$/, '');
  const wsBase = base.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://');
  return `${wsBase}/ws?token=${encodeURIComponent(token)}`;
}

async function getConfig() {
  return chrome.storage.local.get({
    masterEnabled: false,
    relayUrl: '',
    pairingToken: '',
    allowlist: DEFAULT_ALLOWLIST,
    allowNonBanking: false,
  });
}

function parseAllowlist(raw) {
  return String(raw || '')
    .split(/[\s,]+/)
    .map((s) => s.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, ''))
    .filter(Boolean);
}

function assertUrlAllowed(rawUrl, config) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Blocked by Chrome Extension Domain Allowlist: invalid URL "${rawUrl}"`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Blocked by Chrome Extension Domain Allowlist: unsupported protocol "${parsed.protocol}"`);
  }

  const host = parsed.hostname.toLowerCase();

  if (config.allowNonBanking) {
    const isBanking =
      BANKING_BLOCKLIST.some((b) => host === b || host.endsWith(`.${b}`)) ||
      /(^|\.)(bank|banking|chase|wellsfargo|citibank)\./i.test(host);
    if (isBanking) {
      throw new Error(`Blocked by Chrome Extension Domain Allowlist (banking protection): ${host}`);
    }
    return;
  }

  const allowed = parseAllowlist(config.allowlist);
  const matched = allowed.some((entry) => host === entry || host.endsWith(`.${entry}`));
  if (!matched) {
    throw new Error(`Blocked by Chrome Extension Domain Allowlist: ${host}`);
  }
}

async function resolveTargetTab(tabId) {
  if (typeof tabId === 'number') {
    return chrome.tabs.get(tabId);
  }
  const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!activeTab) {
    throw new Error('No active browser tab found.');
  }
  return activeTab;
}

async function getTabCount() {
  try {
    const tabs = await chrome.tabs.query({});
    return tabs.length;
  } catch {
    return 0;
  }
}

async function handleCommand(action, params = {}) {
  const config = await getConfig();

  if (action === 'list_tabs') {
    const tabs = await chrome.tabs.query({});
    return tabs.map((t) => ({
      id: t.id,
      title: t.title || '',
      url: t.url || '',
      active: Boolean(t.active),
      windowId: t.windowId,
    }));
  }

  if (action === 'navigate_tab') {
    const url = String(params.url || '');
    assertUrlAllowed(url, config);
    if (typeof params.tabId === 'number') {
      const updated = await chrome.tabs.update(params.tabId, { url, active: true });
      return { id: updated.id, url: updated.url || url, title: updated.title || '' };
    }
    const created = await chrome.tabs.create({ url, active: true });
    return { id: created.id, url: created.url || url, title: created.title || '' };
  }

  if (action === 'close_tab') {
    if (typeof params.tabId !== 'number') {
      throw new Error('tabId is required for close_tab.');
    }
    await chrome.tabs.remove(params.tabId);
    return { closed: true, tabId: params.tabId };
  }

  const tab = await resolveTargetTab(params.tabId);
  if (!tab.id || !tab.url) {
    throw new Error('Target tab has no accessible URL.');
  }
  assertUrlAllowed(tab.url, config);

  if (action === 'get_page_text') {
    const maxChars = typeof params.maxChars === 'number' ? params.maxChars : 12000;
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      args: [maxChars],
      func: (limit) => {
        const makeSelector = (el) => {
          if (el.id) return `#${CSS.escape(el.id)}`;
          const name = el.getAttribute('name');
          if (name) return `${el.tagName.toLowerCase()}[name="${CSS.escape(name)}"]`;
          const aria = el.getAttribute('aria-label');
          if (aria) return `${el.tagName.toLowerCase()}[aria-label="${CSS.escape(aria)}"]`;
          const parts = [];
          let curr = el;
          while (curr && curr.nodeType === 1 && parts.length < 4) {
            let sel = curr.tagName.toLowerCase();
            if (curr.parentElement) {
              const siblings = Array.from(curr.parentElement.children).filter(
                (c) => c.tagName === curr.tagName
              );
              if (siblings.length > 1) {
                sel += `:nth-of-type(${siblings.indexOf(curr) + 1})`;
              }
            }
            parts.unshift(sel);
            curr = curr.parentElement;
          }
          return parts.join(' > ');
        };

        const interactive = Array.from(
          document.querySelectorAll('a[href], button, input, textarea, select, [role="button"]')
        )
          .filter((el) => {
            const rect = el.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0;
          })
          .slice(0, 60)
          .map((el) => ({
            tag: el.tagName.toLowerCase(),
            type: el.getAttribute('type') || undefined,
            text: (el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('placeholder') || '')
              .trim()
              .slice(0, 80),
            selector: makeSelector(el),
          }));

        const rawText = (document.body?.innerText || '').replace(/\n{3,}/g, '\n\n').trim();
        return {
          title: document.title,
          url: location.href,
          text: rawText.slice(0, limit),
          truncated: rawText.length > limit,
          interactiveElements: interactive,
        };
      },
    });
    return result;
  }

  if (action === 'click_element') {
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      args: [params.selector || null, params.text || null],
      func: (selector, text) => {
        let target = selector ? document.querySelector(selector) : null;
        if (!target && text) {
          const needle = text.trim().toLowerCase();
          const candidates = Array.from(
            document.querySelectorAll('button, a, [role="button"], input[type="submit"], input[type="button"], label')
          );
          target =
            candidates.find((el) => (el.innerText || el.value || '').trim().toLowerCase() === needle) ||
            candidates.find((el) => (el.innerText || el.value || '').trim().toLowerCase().includes(needle)) ||
            null;
        }
        if (!target) {
          throw new Error(`Element not found (${selector || text}).`);
        }
        target.scrollIntoView({ behavior: 'instant', block: 'center' });
        target.click();
        return {
          clicked: true,
          tag: target.tagName.toLowerCase(),
          text: (target.innerText || target.value || '').trim().slice(0, 80),
        };
      },
    });
    return result;
  }

  if (action === 'type_text') {
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      args: [params.selector, params.text ?? '', Boolean(params.pressEnter)],
      func: (selector, text, pressEnter) => {
        const el = document.querySelector(selector);
        if (!el) {
          throw new Error(`Input element not found: ${selector}`);
        }
        el.scrollIntoView({ behavior: 'instant', block: 'center' });
        el.focus();

        const proto =
          el instanceof HTMLTextAreaElement
            ? HTMLTextAreaElement.prototype
            : HTMLInputElement.prototype;
        const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
        if (descriptor && descriptor.set) {
          descriptor.set.call(el, text);
        } else {
          el.value = text;
        }
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));

        if (pressEnter) {
          const evOpts = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true };
          el.dispatchEvent(new KeyboardEvent('keydown', evOpts));
          el.dispatchEvent(new KeyboardEvent('keypress', evOpts));
          el.dispatchEvent(new KeyboardEvent('keyup', evOpts));
          if (el.form && typeof el.form.requestSubmit === 'function') {
            el.form.requestSubmit();
          }
        }
        return { typed: true, selector, length: text.length, pressEnter };
      },
    });
    return result;
  }

  throw new Error(`Unknown browser command: ${action}`);
}

function syncConnection() {
  if (syncPromise) return syncPromise;
  syncPromise = (async () => {
    const config = await getConfig();
    if (!config.masterEnabled || !config.relayUrl || !config.pairingToken) {
      stopSwKeepalive();
      if (await hasOffscreenDocument()) {
        chrome.runtime.sendMessage({ type: 'ws_disconnect' }).catch(() => {});
      }
      await setStatus('disconnected', '');
      return;
    }

    startSwKeepalive();
    await ensureOffscreenDocument();
    chrome.runtime
      .sendMessage({
        type: 'ws_connect',
        relayUrl: config.relayUrl,
        pairingToken: config.pairingToken,
      })
      .catch(() => {});
  })().finally(() => {
    syncPromise = null;
  });
  return syncPromise;
}

async function ensureAlarm() {
  const existing = await chrome.alarms.get(ALARM_NAME);
  if (!existing || existing.periodInMinutes !== 0.5) {
    chrome.alarms.create(ALARM_NAME, { periodInMinutes: 0.5 });
  }
}

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== ALARM_NAME) return;
  const config = await getConfig();
  if (!config.masterEnabled) {
    stopSwKeepalive();
    return;
  }
  startSwKeepalive();
  await syncConnection();
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string') return false;

  if (msg.target === 'background' && msg.type === 'offscreenReady') {
    void syncConnection();
    return false;
  }

  if (msg.target === 'background' && msg.type === 'offscreenStatus') {
    void setStatus(msg.status, msg.lastError);
    return false;
  }

  if (msg.target === 'background' && msg.type === 'executeCommand') {
    const { method, action, params } = msg.payload || {};
    const cmdAction = method || action;
    void (async () => {
      try {
        const result = await handleCommand(cmdAction, params);
        const activeTabCount = await getTabCount();
        await appendActionLog(cmdAction, params?.url || params?.selector || 'ok', true);
        sendResponse({ ok: true, result, activeTabCount });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await appendActionLog(cmdAction, message, false);
        sendResponse({ ok: false, error: message });
      }
    })();
    return true;
  }

  if (msg.type === 'getStatus') {
    chrome.storage.local.get({ connectionStatus: 'disconnected', lastError: '' }).then((data) => {
      sendResponse({
        connectionStatus: data.connectionStatus || 'disconnected',
        lastError: data.lastError || '',
      });
    });
    return true;
  }

  if (msg.type === 'settings_updated') {
    void syncConnection();
  }
  return false;
});

chrome.runtime.onInstalled.addListener(() => {
  void ensureAlarm();
  void syncConnection();
});

chrome.runtime.onStartup.addListener(() => {
  void ensureAlarm();
  void syncConnection();
});

void ensureAlarm();
void syncConnection();
