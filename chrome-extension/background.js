const DEFAULT_ALLOWLIST = 'github.com, example.com, google.com';
const ALARM_NAME = 'relay-keepalive';
const HEARTBEAT_INTERVAL_MS = 15_000; // 15s keeps MV3 service worker & Render proxy awake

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

let ws = null;
let isConnecting = false;
let intentionalDisconnect = false;
let reconnectAttempt = 0;
let reconnectTimer = null;
let heartbeatTimer = null;

async function setStatus(status, lastError = undefined) {
  const patch = { connectionStatus: status };
  if (lastError !== undefined) {
    patch.lastError = lastError;
  }
  await chrome.storage.local.set(patch);
  chrome.runtime.sendMessage({ type: 'status_updated', status, lastError }).catch(() => {});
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

function stopHeartbeat() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

function startHeartbeat(socket) {
  stopHeartbeat();
  heartbeatTimer = setInterval(async () => {
    if (ws !== socket || socket.readyState !== WebSocket.OPEN) {
      stopHeartbeat();
      return;
    }
    try {
      const activeTabCount = await getTabCount();
      socket.send(JSON.stringify({ type: 'ping', activeTabCount }));
    } catch {
      // onclose will handle reconnect
    }
  }, HEARTBEAT_INTERVAL_MS);
}

function disconnectSocket() {
  intentionalDisconnect = true;
  stopHeartbeat();
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  reconnectAttempt = 0;
  if (ws) {
    const old = ws;
    ws = null;
    try {
      old.onclose = null;
      old.close(1000, 'Master switch OFF');
    } catch {
      // ignore
    }
  }
  void setStatus('disconnected');
}

function scheduleReconnect() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  const delay = Math.min(15_000, 2000 * 2 ** Math.min(reconnectAttempt, 3));
  reconnectAttempt += 1;
  void setStatus('connecting');
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void connect();
  }, delay);
}

async function connect() {
  if (isConnecting) return;
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }

  isConnecting = true;
  intentionalDisconnect = false;

  try {
    const config = await getConfig();
    if (!config.masterEnabled || !config.relayUrl || !config.pairingToken) {
      disconnectSocket();
      return;
    }

    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }

    const wsUrl = buildWsUrl(config.relayUrl, config.pairingToken);
    await setStatus('connecting');

    const socket = new WebSocket(wsUrl);
    ws = socket;

    socket.onopen = async () => {
      if (ws !== socket) return;
      reconnectAttempt = 0;
      startHeartbeat(socket);
      await setStatus('connected', '');
      const activeTabCount = await getTabCount();
      socket.send(JSON.stringify({ type: 'status', activeTabCount }));
    };

    socket.onmessage = async (event) => {
      if (ws !== socket) return;
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }

      if (msg.type === 'pong') return;

      if (msg.type === 'command' && msg.requestId) {
        try {
          const result = await handleCommand(msg.action, msg.params);
          const activeTabCount = await getTabCount();
          await appendActionLog(msg.action, msg.params?.url || msg.params?.selector || 'ok', true);
          socket.send(
            JSON.stringify({
              type: 'response',
              requestId: msg.requestId,
              ok: true,
              result,
              activeTabCount,
            })
          );
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          await appendActionLog(msg.action, message, false);
          socket.send(
            JSON.stringify({
              type: 'response',
              requestId: msg.requestId,
              ok: false,
              error: message,
            })
          );
        }
      }
    };

    socket.onclose = async (event) => {
      if (ws !== socket) return;
      stopHeartbeat();
      ws = null;
      const closeInfo = `WS closed (${event.code}${event.reason ? `: ${event.reason}` : ''})`;
      if (intentionalDisconnect) {
        await setStatus('disconnected', '');
        return;
      }
      const latest = await getConfig();
      if (latest.masterEnabled) {
        await setStatus('reconnecting', closeInfo);
        scheduleReconnect();
      } else {
        await setStatus('disconnected', closeInfo);
      }
    };

    socket.onerror = () => {
      // onclose handles reconnect
    };
  } catch {
    scheduleReconnect();
  } finally {
    isConnecting = false;
  }
}

async function ensureAlarm() {
  const existing = await chrome.alarms.get(ALARM_NAME);
  if (!existing || existing.periodInMinutes !== 0.4) {
    chrome.alarms.create(ALARM_NAME, { periodInMinutes: 0.4 });
  }
}

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== ALARM_NAME) return;
  const config = await getConfig();
  if (!config.masterEnabled) {
    disconnectSocket();
    return;
  }

  if (!ws || ws.readyState === WebSocket.CLOSED) {
    await connect();
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'getStatus') {
    const status =
      ws && ws.readyState === WebSocket.OPEN
        ? 'connected'
        : ws && ws.readyState === WebSocket.CONNECTING
          ? 'connecting'
          : 'disconnected';
    chrome.storage.local.get({ connectionStatus: status, lastError: '' }).then((data) => {
      sendResponse({ connectionStatus: data.connectionStatus || status, lastError: data.lastError || '' });
    });
    return true;
  }
  if (msg?.type === 'settings_updated') {
    disconnectSocket();
    void connect();
  }
  return false;
});

chrome.runtime.onInstalled.addListener(() => {
  void ensureAlarm();
  void connect();
});

chrome.runtime.onStartup.addListener(() => {
  void ensureAlarm();
  void connect();
});

void ensureAlarm();
void connect();
