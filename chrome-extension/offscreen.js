const HEARTBEAT_INTERVAL_MS = 20_000;

let ws = null;
let activeUrl = '';
let activeToken = '';
let shouldBeConnected = false;
let isConnecting = false;
let reconnectAttempt = 0;
let reconnectTimer = null;
let heartbeatTimer = null;

function normalizeRelayUrl(rawUrl) {
  return String(rawUrl || '').trim().replace(/\/+$/, '');
}

function buildWsUrl(relayUrl, token) {
  const normalized = normalizeRelayUrl(relayUrl);
  const wsBase = normalized.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://');
  return `${wsBase}/ws?token=${encodeURIComponent(token)}`;
}

function notifyStatus(status, lastError) {
  chrome.runtime
    .sendMessage({ target: 'background', type: 'offscreenStatus', status, lastError })
    .catch(() => {});
}

function getCurrentStatus() {
  if (ws && ws.readyState === WebSocket.OPEN) return 'connected';
  if (ws && ws.readyState === WebSocket.CONNECTING) return 'connecting';
  return shouldBeConnected ? 'reconnecting' : 'disconnected';
}

function stopHeartbeat() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

function startHeartbeat(socket) {
  stopHeartbeat();
  heartbeatTimer = setInterval(() => {
    if (ws !== socket || socket.readyState !== WebSocket.OPEN) {
      stopHeartbeat();
      return;
    }
    try {
      socket.send(JSON.stringify({ type: 'ping' }));
    } catch {
      // onclose handles reconnect
    }
  }, HEARTBEAT_INTERVAL_MS);
}

function clearReconnect() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function disconnectSocket(reason = 'Master switch OFF') {
  shouldBeConnected = false;
  clearReconnect();
  stopHeartbeat();
  reconnectAttempt = 0;
  if (ws) {
    const old = ws;
    ws = null;
    try {
      old.onclose = null;
      old.close(1000, reason);
    } catch {
      // ignore
    }
  }
  activeUrl = '';
  activeToken = '';
  notifyStatus('disconnected', '');
}

function scheduleReconnect() {
  clearReconnect();
  if (!shouldBeConnected || !activeUrl || !activeToken) return;
  const delay = Math.min(15_000, 2000 * 2 ** Math.min(reconnectAttempt, 3));
  reconnectAttempt += 1;
  notifyStatus('reconnecting');
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectSocket({ relayUrl: activeUrl, pairingToken: activeToken });
  }, delay);
}

function connectSocket({ relayUrl, pairingToken }) {
  const normalizedUrl = normalizeRelayUrl(relayUrl);
  const token = String(pairingToken || '').trim();

  if (!normalizedUrl || !token) {
    disconnectSocket('Missing relayUrl or pairingToken');
    return;
  }

  // Strictly idempotent: if already OPEN or CONNECTING with exact same URL & token, do nothing
  if (
    ws &&
    (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) &&
    activeUrl === normalizedUrl &&
    activeToken === token
  ) {
    notifyStatus(getCurrentStatus());
    return;
  }

  if (isConnecting) return;

  // Credentials changed while an older socket was open/connecting: close old cleanly first
  if (ws) {
    const old = ws;
    ws = null;
    stopHeartbeat();
    try {
      old.onclose = null;
      old.close(1000, 'Settings updated');
    } catch {
      // ignore
    }
  }

  shouldBeConnected = true;
  activeUrl = normalizedUrl;
  activeToken = token;
  isConnecting = true;
  clearReconnect();
  notifyStatus('connecting');

  try {
    const wsUrl = buildWsUrl(normalizedUrl, token);
    const socket = new WebSocket(wsUrl);
    ws = socket;

    socket.onopen = () => {
      if (ws !== socket) return;
      isConnecting = false;
      reconnectAttempt = 0;
      clearReconnect();
      startHeartbeat(socket);
      notifyStatus('connected', '');
      socket.send(JSON.stringify({ type: 'ping' }));
    };

    socket.onmessage = (event) => {
      if (ws !== socket) return;
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }

      if (msg.type === 'pong') return;

      if (msg.type === 'command' && msg.requestId) {
        chrome.runtime.sendMessage(
          {
            target: 'background',
            type: 'executeCommand',
            payload: {
              requestId: msg.requestId,
              action: msg.action,
              params: msg.params,
            },
          },
          (resp) => {
            if (ws !== socket || socket.readyState !== WebSocket.OPEN) return;
            if (chrome.runtime.lastError) {
              socket.send(
                JSON.stringify({
                  type: 'response',
                  requestId: msg.requestId,
                  ok: false,
                  error: chrome.runtime.lastError.message || 'Service worker error',
                })
              );
              return;
            }
            socket.send(
              JSON.stringify({
                type: 'response',
                requestId: msg.requestId,
                ok: Boolean(resp?.ok),
                result: resp?.result,
                error: resp?.error,
                activeTabCount: resp?.activeTabCount,
              })
            );
          }
        );
      }
    };

    socket.onclose = (event) => {
      if (ws !== socket) return;
      isConnecting = false;
      stopHeartbeat();
      ws = null;
      const closeInfo = `WS closed (${event.code}${event.reason ? ': ' + event.reason : ''})`;

      if (!shouldBeConnected) {
        notifyStatus('disconnected', '');
        return;
      }

      // Code 4009 = Replaced by newer connection: stop reconnecting to prevent tug-of-war loops
      if (event.code === 4009) {
        shouldBeConnected = false;
        clearReconnect();
        notifyStatus('disconnected', closeInfo);
        return;
      }

      notifyStatus('reconnecting', closeInfo);
      scheduleReconnect();
    };

    socket.onerror = () => {
      // onclose handles reconnect
    };
  } catch (err) {
    isConnecting = false;
    notifyStatus('reconnecting', err instanceof Error ? err.message : String(err));
    scheduleReconnect();
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string') return false;

  if (msg.type === 'ws_connect') {
    connectSocket({
      relayUrl: msg.relayUrl,
      pairingToken: msg.pairingToken,
    });
    sendResponse({ ok: true, status: getCurrentStatus() });
    return false;
  }

  if (msg.type === 'ws_disconnect') {
    disconnectSocket();
    sendResponse({ ok: true, status: 'disconnected' });
    return false;
  }

  if (msg.type === 'ws_ping_status') {
    sendResponse({ status: getCurrentStatus() });
    return false;
  }

  return false;
});

chrome.runtime
  .sendMessage({ target: 'background', type: 'offscreenReady' })
  .catch(() => {});
