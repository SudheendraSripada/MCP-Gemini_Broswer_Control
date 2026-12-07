const HEARTBEAT_INTERVAL_MS = 15_000;

let ws = null;
let currentWsUrl = '';
let shouldBeConnected = false;
let isConnecting = false;
let reconnectAttempt = 0;
let reconnectTimer = null;
let heartbeatTimer = null;

function notifyStatus(status, lastError) {
  chrome.runtime
    .sendMessage({ target: 'background', type: 'offscreenStatus', status, lastError })
    .catch(() => {});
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

function disconnectSocket() {
  shouldBeConnected = false;
  clearReconnect();
  stopHeartbeat();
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
  notifyStatus('disconnected', '');
}

function scheduleReconnect() {
  clearReconnect();
  if (!shouldBeConnected || !currentWsUrl) return;
  const delay = Math.min(15_000, 2000 * 2 ** Math.min(reconnectAttempt, 3));
  reconnectAttempt += 1;
  notifyStatus('reconnecting');
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectSocket();
  }, delay);
}

function connectSocket() {
  if (!shouldBeConnected || !currentWsUrl) {
    disconnectSocket();
    return;
  }
  if (isConnecting) return;
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }

  isConnecting = true;
  clearReconnect();
  notifyStatus('connecting');

  try {
    const socket = new WebSocket(currentWsUrl);
    ws = socket;

    socket.onopen = () => {
      if (ws !== socket) return;
      reconnectAttempt = 0;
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
      stopHeartbeat();
      ws = null;
      const closeInfo = `WS closed (${event.code}${event.reason ? `: ${event.reason}` : ''})`;
      if (!shouldBeConnected) {
        notifyStatus('disconnected', '');
        return;
      }
      notifyStatus('reconnecting', closeInfo);
      scheduleReconnect();
    };

    socket.onerror = () => {
      // onclose handles reconnect
    };
  } catch (err) {
    notifyStatus('reconnecting', err instanceof Error ? err.message : String(err));
    scheduleReconnect();
  } finally {
    isConnecting = false;
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string') return false;

  if (msg.type === 'ws_connect') {
    const nextUrl = String(msg.wsUrl || '');
    if (!nextUrl) {
      disconnectSocket();
      sendResponse({ ok: true });
      return false;
    }
    const urlChanged = nextUrl !== currentWsUrl;
    currentWsUrl = nextUrl;
    shouldBeConnected = true;

    if (urlChanged && ws) {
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

    connectSocket();
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'ws_disconnect') {
    disconnectSocket();
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'ws_ping_status') {
    const status =
      ws && ws.readyState === WebSocket.OPEN
        ? 'connected'
        : ws && ws.readyState === WebSocket.CONNECTING
          ? 'connecting'
          : shouldBeConnected
            ? 'reconnecting'
            : 'disconnected';
    sendResponse({ status });
    return false;
  }

  return false;
});
