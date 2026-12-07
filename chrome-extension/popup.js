const DEFAULT_ALLOWLIST = 'github.com, example.com, google.com';

const els = {
  statusPill: document.getElementById('statusPill'),
  statusText: document.getElementById('statusText'),
  masterEnabled: document.getElementById('masterEnabled'),
  relayUrl: document.getElementById('relayUrl'),
  pairingToken: document.getElementById('pairingToken'),
  adminPassword: document.getElementById('adminPassword'),
  generateTokenBtn: document.getElementById('generateTokenBtn'),
  saveBtn: document.getElementById('saveBtn'),
  allowlist: document.getElementById('allowlist'),
  allowNonBanking: document.getElementById('allowNonBanking'),
  actionLog: document.getElementById('actionLog'),
  feedback: document.getElementById('feedback'),
  lastError: document.getElementById('lastError'),
};

function setFeedback(text, isError = false) {
  els.feedback.textContent = text;
  els.feedback.style.color = isError ? '#f87171' : '#38bdf8';
}

function renderLastError(errText) {
  if (errText) {
    els.lastError.textContent = errText;
    els.lastError.style.display = 'block';
  } else {
    els.lastError.textContent = '';
    els.lastError.style.display = 'none';
  }
}

function renderStatus(status) {
  const normalized = String(status || 'disconnected').toLowerCase();
  const labels = {
    connected: 'Connected',
    connecting: 'Connecting',
    reconnecting: 'Reconnecting',
    disconnected: 'Disconnected',
  };
  els.statusText.textContent = labels[normalized] || 'Disconnected';
  els.statusPill.className = `status-pill ${labels[normalized] ? normalized : 'disconnected'}`;
}

function renderActionLog(logs) {
  const items = Array.isArray(logs) ? logs.slice(0, 5) : [];
  if (items.length === 0) {
    els.actionLog.innerHTML =
      '<li class="log-item" style="color: var(--muted);">No actions recorded yet.</li>';
    return;
  }
  els.actionLog.innerHTML = '';
  for (const entry of items) {
    const li = document.createElement('li');
    li.className = `log-item${entry.ok ? '' : ' err'}`;
    const left = document.createElement('span');
    left.textContent = `${entry.action}: ${entry.detail}`;
    left.style.overflow = 'hidden';
    left.style.textOverflow = 'ellipsis';
    left.style.whiteSpace = 'nowrap';

    const right = document.createElement('span');
    right.textContent = new Date(entry.ts).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    right.style.color = 'var(--muted)';
    right.style.flexShrink = '0';

    li.appendChild(left);
    li.appendChild(right);
    els.actionLog.appendChild(li);
  }
}

async function loadState() {
  const data = await chrome.storage.local.get({
    masterEnabled: false,
    relayUrl: '',
    pairingToken: '',
    allowlist: DEFAULT_ALLOWLIST,
    allowNonBanking: false,
    connectionStatus: 'Disconnected',
    lastError: '',
    actionLog: [],
  });
  els.masterEnabled.checked = Boolean(data.masterEnabled);
  els.relayUrl.value = data.relayUrl || '';
  els.pairingToken.value = data.pairingToken || '';
  els.allowlist.value = data.allowlist ?? DEFAULT_ALLOWLIST;
  els.allowNonBanking.checked = Boolean(data.allowNonBanking);
  renderStatus(data.connectionStatus);
  renderLastError(data.lastError);
  renderActionLog(data.actionLog);

  chrome.runtime.sendMessage({ type: 'getStatus' }, (resp) => {
    if (chrome.runtime.lastError || !resp) return;
    renderStatus(resp.connectionStatus);
    renderLastError(resp.lastError);
  });
}

async function saveSettings(connectNow = true) {
  const relayUrl = els.relayUrl.value.trim().replace(/\/+$/, '');
  const pairingToken = els.pairingToken.value.trim();
  const allowlist = els.allowlist.value.trim();
  const allowNonBanking = els.allowNonBanking.checked;
  const masterEnabled = els.masterEnabled.checked;

  await chrome.storage.local.set({
    relayUrl,
    pairingToken,
    allowlist,
    allowNonBanking,
    masterEnabled,
  });

  if (connectNow) {
    chrome.runtime.sendMessage({ type: 'settings_updated' }).catch(() => {});
  }
}

els.masterEnabled.addEventListener('change', async () => {
  await saveSettings(true);
  setFeedback(els.masterEnabled.checked ? 'Master Switch ON.' : 'Disconnected (Kill Switch OFF).');
});

els.saveBtn.addEventListener('click', async () => {
  if (!els.masterEnabled.checked) {
    els.masterEnabled.checked = true;
  }
  await saveSettings(true);
  setFeedback('Settings saved. Connecting...');
});

els.allowlist.addEventListener('change', () => void saveSettings(false));
els.allowNonBanking.addEventListener('change', () => void saveSettings(false));

els.generateTokenBtn.addEventListener('click', async () => {
  const relayUrl = els.relayUrl.value.trim().replace(/\/+$/, '');
  const password = els.adminPassword.value;
  if (!relayUrl) {
    setFeedback('Enter Relay URL first.', true);
    return;
  }
  if (!password) {
    setFeedback('Enter Admin Password to generate token.', true);
    return;
  }

  setFeedback('Requesting pairing token...');
  try {
    const res = await fetch(`${relayUrl}/api/pair-token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }),
    });
    const data = await res.json();
    if (!res.ok || !data.token) {
      setFeedback(data.error || `HTTP ${res.status}`, true);
      return;
    }
    els.pairingToken.value = data.token;
    els.adminPassword.value = '';
    els.masterEnabled.checked = true;
    await saveSettings(true);
    setFeedback('Pairing token generated & saved!');
  } catch (err) {
    setFeedback(`Failed: ${err.message}`, true);
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.connectionStatus) {
    renderStatus(changes.connectionStatus.newValue);
  }
  if (changes.lastError) {
    renderLastError(changes.lastError.newValue);
  }
  if (changes.actionLog) {
    renderActionLog(changes.actionLog.newValue);
  }
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'status_updated') {
    renderStatus(msg.status);
    if (msg.lastError !== undefined) {
      renderLastError(msg.lastError);
    }
  }
});

void loadState();
