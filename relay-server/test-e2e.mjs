import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = 19224;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const MASTER_SECRET = 'e2e-test-master-secret-key-32bytes-min';
const ADMIN_PASSWORD = 'e2e-test-admin-password';

async function waitForServer(url, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/health`);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('Relay server did not become healthy in time');
}

async function run() {
  const serverProc = spawn(process.execPath, [path.join(__dirname, 'dist', 'index.js')], {
    env: {
      ...process.env,
      PORT: String(PORT),
      HOST: '127.0.0.1',
      MASTER_SECRET,
      ADMIN_PASSWORD,
      NODE_ENV: 'test',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stderr = '';
  serverProc.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });

  let wsClient = null;

  try {
    await waitForServer(BASE_URL);
    console.log('1. Server healthy');

    // Initial health check
    const h0 = await fetch(`${BASE_URL}/health`).then((r) => r.json());
    assert.equal(h0.status, 'ok');
    assert.equal(h0.extensionConnected, false);

    // Pair token endpoint
    const pairRes = await fetch(`${BASE_URL}/api/pair-token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: ADMIN_PASSWORD }),
    });
    assert.equal(pairRes.status, 200);
    const { token: pairingToken } = await pairRes.json();
    assert.ok(pairingToken && pairingToken.split('.').length === 3);
    console.log('2. Extension pairing token issued');

    // Connect simulated Chrome extension WebSocket
    const mockTabs = [
      { id: 101, title: 'GitHub', url: 'https://github.com', active: true, windowId: 1 },
      { id: 102, title: 'Example Domain', url: 'https://example.com', active: false, windowId: 1 },
    ];

    wsClient = new WebSocket(`ws://127.0.0.1:${PORT}/ws?token=${encodeURIComponent(pairingToken)}`);
    await new Promise((resolve, reject) => {
      wsClient.once('open', resolve);
      wsClient.once('error', reject);
    });

    // Test ping/pong keepalive
    const pongPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for pong')), 3000);
      wsClient.once('message', (data) => {
        clearTimeout(timer);
        resolve(JSON.parse(data.toString('utf8')));
      });
    });
    wsClient.send(JSON.stringify({ type: 'ping', activeTabCount: mockTabs.length }));
    const pongMsg = await pongPromise;
    assert.equal(pongMsg.type, 'pong');

    // Handle incoming MCP commands
    wsClient.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8'));
      if (msg.type === 'command' && msg.action === 'list_tabs') {
        wsClient.send(
          JSON.stringify({
            type: 'response',
            requestId: msg.requestId,
            ok: true,
            result: mockTabs,
            activeTabCount: mockTabs.length,
          })
        );
      }
    });

    const h1 = await fetch(`${BASE_URL}/health`).then((r) => r.json());
    assert.equal(h1.extensionConnected, true);
    assert.equal(h1.activeTabCount, 2);
    console.log('3. Simulated Chrome extension connected & ping/pong verified');

    // Verify 401 WWW-Authenticate on unauthenticated /mcp
    const unauthMcp = await fetch(`${BASE_URL}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    assert.equal(unauthMcp.status, 401);
    assert.ok(unauthMcp.headers.get('www-authenticate')?.includes('oauth-protected-resource'));

    // OAuth metadata discovery
    const asMeta = await fetch(`${BASE_URL}/.well-known/oauth-authorization-server`).then((r) =>
      r.json()
    );
    assert.equal(asMeta.authorization_endpoint, `${BASE_URL}/oauth/authorize`);
    assert.equal(asMeta.token_endpoint, `${BASE_URL}/oauth/token`);
    assert.equal(asMeta.registration_endpoint, `${BASE_URL}/oauth/register`);

    const prMeta = await fetch(`${BASE_URL}/.well-known/oauth-protected-resource`).then((r) =>
      r.json()
    );
    assert.equal(prMeta.resource, `${BASE_URL}/mcp`);

    // Dynamic Client Registration (RFC 7591)
    const redirectUri = 'https://gemini.google.com/oauth/callback';
    const regRes = await fetch(asMeta.registration_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ redirect_uris: [redirectUri] }),
    });
    assert.equal(regRes.status, 201);
    const { client_id, client_secret } = await regRes.json();
    assert.ok(client_id && client_secret);

    // PKCE S256
    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
    const state = 'state-xyz-123';

    // GET /oauth/authorize consent screen
    const authPageUrl = new URL(asMeta.authorization_endpoint);
    authPageUrl.searchParams.set('response_type', 'code');
    authPageUrl.searchParams.set('client_id', client_id);
    authPageUrl.searchParams.set('redirect_uri', redirectUri);
    authPageUrl.searchParams.set('code_challenge', codeChallenge);
    authPageUrl.searchParams.set('code_challenge_method', 'S256');
    authPageUrl.searchParams.set('state', state);

    const consentRes = await fetch(authPageUrl);
    assert.equal(consentRes.status, 200);
    const consentHtml = await consentRes.text();
    assert.ok(consentHtml.includes('Authorize Browser Access'));

    // POST /oauth/authorize with ADMIN_PASSWORD
    const approveRes = await fetch(asMeta.authorization_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id,
        redirect_uri: redirectUri,
        code_challenge: codeChallenge,
        state,
        scope: 'mcp:tools',
        password: ADMIN_PASSWORD,
      }),
      redirect: 'manual',
    });
    assert.equal(approveRes.status, 302);
    const location = approveRes.headers.get('location');
    assert.ok(location);
    const redirected = new URL(location);
    assert.equal(redirected.searchParams.get('state'), state);
    const authCode = redirected.searchParams.get('code');
    assert.ok(authCode);

    // POST /oauth/token (authorization_code)
    const tokenRes = await fetch(asMeta.token_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: authCode,
        redirect_uri: redirectUri,
        code_verifier: codeVerifier,
        client_id,
        client_secret,
      }),
    });
    assert.equal(tokenRes.status, 200);
    const tokens = await tokenRes.json();
    assert.equal(tokens.token_type, 'Bearer');
    assert.ok(tokens.access_token && tokens.refresh_token);

    // POST /oauth/token (refresh_token)
    const refreshRes = await fetch(asMeta.token_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: tokens.refresh_token,
      }),
    });
    assert.equal(refreshRes.status, 200);
    const refreshed = await refreshRes.json();
    assert.ok(refreshed.access_token);
    console.log('4. OAuth 2.1 DCR + PKCE S256 + refresh flow verified');

    // Helper for MCP JSON-RPC calls
    const mcpCall = async (id, method, params = {}) => {
      const res = await fetch(`${BASE_URL}/mcp`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${refreshed.access_token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      });
      assert.equal(res.status, 200, `MCP ${method} failed with ${res.status}`);
      return res.json();
    };

    // MCP initialize
    const initResp = await mcpCall(1, 'initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'e2e-test-client', version: '1.0.0' },
    });
    assert.equal(initResp.result.serverInfo.name, 'mcp-gemini-browser-relay');

    // MCP tools/list
    const listResp = await mcpCall(2, 'tools/list');
    const toolNames = listResp.result.tools.map((t) => t.name).sort();
    assert.deepEqual(toolNames, [
      'click_element',
      'close_tab',
      'get_page_text',
      'list_tabs',
      'navigate_tab',
      'type_text',
    ]);

    // MCP tools/call -> list_tabs
    const callResp = await mcpCall(3, 'tools/call', {
      name: 'list_tabs',
      arguments: {},
    });
    assert.ok(!callResp.result.isError);
    const parsedTabs = JSON.parse(callResp.result.content[0].text);
    assert.deepEqual(parsedTabs, mockTabs);
    console.log('5. MCP initialize, tools/list, and tools/call (list_tabs) verified');

    console.log('\nALL E2E CHECKS PASSED');
  } finally {
    if (wsClient) {
      try {
        wsClient.close();
      } catch {
        // ignore
      }
    }
    serverProc.kill('SIGTERM');
    if (stderr.trim()) {
      console.error('[server stderr]', stderr);
    }
  }
}

run().catch((err) => {
  console.error('E2E FAILED:', err);
  process.exit(1);
});
