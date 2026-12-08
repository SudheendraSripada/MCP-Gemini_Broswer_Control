const FETCH_TIMEOUT_MS = 30_000;

let activeUrl = '';
let activeToken = '';
let shouldBeConnected = false;
let isPolling = false;
let loopGeneration = 0;
let currentStatus = 'disconnected';
let currentAbort = null;
let backoffTimer = null;
let backoffReject = null;
let reconnectAttempt = 0;

function normalizeRelayUrl(rawUrl) {
  return String(rawUrl || '').trim().replace(/\/+$/, '');
}

function notifyStatus(status, lastError) {
  currentStatus = status;
  chrome.runtime
    .sendMessage({ target: 'background', type: 'offscreenStatus', status, lastError })
    .catch(() => {});
}

function cancelBackoff() {
  if (backoffTimer) {
    clearTimeout(backoffTimer);
    backoffTimer = null;
  }
  if (backoffReject) {
    backoffReject();
    backoffReject = null;
  }
}

function sleepBackoff(ms) {
  return new Promise((resolve) => {
    cancelBackoff();
    backoffReject = resolve;
    backoffTimer = setTimeout(() => {
      backoffTimer = null;
      backoffReject = null;
      resolve();
    }, ms);
  });
}

function stopPolling() {
  shouldBeConnected = false;
  loopGeneration += 1;
  isPolling = false;
  reconnectAttempt = 0;
  cancelBackoff();
  if (currentAbort) {
    try {
      currentAbort.abort();
    } catch {
      // ignore
    }
    currentAbort = null;
  }
  activeUrl = '';
  activeToken = '';
  notifyStatus('disconnected', '');
}

function executeInBackground(payload) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(
      {
        target: 'background',
        type: 'executeCommand',
        payload,
      },
      (resp) => {
        if (chrome.runtime.lastError) {
          resolve({
            ok: false,
            error: chrome.runtime.lastError.message || 'Service worker error',
          });
          return;
        }
        resolve(resp || { ok: false, error: 'Empty response from service worker' });
      }
    );
  });
}

async function postResult(baseUrl, token, payload) {
  const res = await fetch(`${baseUrl}/api/result`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    throw new Error(`POST /api/result failed (HTTP ${res.status})`);
  }
}

async function pollLoop(gen, baseUrl, token) {
  isPolling = true;
  notifyStatus('connecting');

  try {
    while (shouldBeConnected && gen === loopGeneration) {
      const controller = new AbortController();
      currentAbort = controller;
      const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

      try {
        const res = await fetch(`${baseUrl}/api/poll`, {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${token}`,
          },
          signal: controller.signal,
        });
        clearTimeout(timeoutId);

        if (currentAbort === controller) {
          currentAbort = null;
        }

        if (!shouldBeConnected || gen !== loopGeneration) {
          return;
        }

        if (res.status === 401) {
          shouldBeConnected = false;
          notifyStatus('disconnected', 'Invalid pairing token (401)');
          return;
        }

        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }

        const data = await res.json();
        reconnectAttempt = 0;

        if (data.type === 'superseded') {
          // Newer poll took over; exit this duplicate loop without error
          return;
        }

        if (data.type === 'noop') {
          notifyStatus('connected', '');
          continue;
        }

        if (data.type === 'command' && data.requestId) {
          notifyStatus('connected', '');
          const resp = await executeInBackground({
            requestId: data.requestId,
            method: data.method,
            params: data.params,
          });
          await postResult(baseUrl, token, {
            requestId: data.requestId,
            result: resp.ok ? resp.result : undefined,
            error: resp.ok ? undefined : resp.error || 'Extension command failed',
            activeTabCount: resp.activeTabCount,
          });
          continue;
        }
      } catch (err) {
        clearTimeout(timeoutId);
        if (currentAbort === controller) {
          currentAbort = null;
        }

        if (!shouldBeConnected || gen !== loopGeneration) {
          return;
        }

        const isAbort = err instanceof Error && err.name === 'AbortError';
        const errMsg = isAbort
          ? 'Poll timed out'
          : err instanceof Error
            ? err.message
            : String(err);

        notifyStatus('reconnecting', errMsg);
        const delay = Math.min(15_000, 2000 * 2 ** Math.min(reconnectAttempt, 3));
        reconnectAttempt += 1;
        await sleepBackoff(delay);
      }
    }
  } finally {
    if (gen === loopGeneration) {
      isPolling = false;
    }
  }
}

function startPolling({ relayUrl, pairingToken }) {
  const normalizedUrl = normalizeRelayUrl(relayUrl);
  const token = String(pairingToken || '').trim();

  if (!normalizedUrl || !token) {
    stopPolling();
    return;
  }

  // Idempotent: if already running with exact same URL and token, just report current status
  if (shouldBeConnected && isPolling && activeUrl === normalizedUrl && activeToken === token) {
    notifyStatus(currentStatus);
    return;
  }

  // Stop any previous loop cleanly before starting a new one
  if (currentAbort) {
    try {
      currentAbort.abort();
    } catch {
      // ignore
    }
    currentAbort = null;
  }
  cancelBackoff();

  shouldBeConnected = true;
  activeUrl = normalizedUrl;
  activeToken = token;
  reconnectAttempt = 0;
  loopGeneration += 1;
  const gen = loopGeneration;

  void pollLoop(gen, normalizedUrl, token);
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string') return false;

  if (msg.type === 'ws_connect') {
    startPolling({
      relayUrl: msg.relayUrl,
      pairingToken: msg.pairingToken,
    });
    sendResponse({ ok: true, status: currentStatus });
    return false;
  }

  if (msg.type === 'ws_disconnect') {
    stopPolling();
    sendResponse({ ok: true, status: 'disconnected' });
    return false;
  }

  if (msg.type === 'ws_ping_status') {
    sendResponse({ status: currentStatus });
    return false;
  }

  return false;
});

chrome.runtime
  .sendMessage({ target: 'background', type: 'offscreenReady' })
  .catch(() => {});
