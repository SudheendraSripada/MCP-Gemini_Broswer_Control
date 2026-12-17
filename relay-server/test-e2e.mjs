import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = 19224;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const MASTER_SECRET = 'e2e-test-master-secret-key-32bytes-min';
const ADMIN_PASSWORD = 'e2e-test-admin-password';

async function waitForServer(url, timeoutMs = 15_000) {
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

  const pollAbort = new AbortController();

  try {
    await waitForServer(BASE_URL);
    console.log('1. Server healthy');

    // Initial health check
    const h0 = await fetch(`${BASE_URL}/health`).then((r) => r.json());
    assert.equal(h0.status, 'ok');
    assert.equal(h0.extensionConnected, false);
    assert.equal(h0.freefallConnected, false);

    // Pair token endpoint (extension default + freefall role + invalid role)
    const pairRes = await fetch(`${BASE_URL}/api/pair-token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: ADMIN_PASSWORD }),
    });
    assert.equal(pairRes.status, 200);
    const { token: pairingToken, role: extRole } = await pairRes.json();
    assert.equal(extRole, 'extension');
    assert.ok(pairingToken && pairingToken.split('.').length === 3);

    const ffPairRes = await fetch(`${BASE_URL}/api/pair-token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: ADMIN_PASSWORD, role: 'freefall' }),
    });
    assert.equal(ffPairRes.status, 200);
    const { token: freefallToken, role: ffRole } = await ffPairRes.json();
    assert.equal(ffRole, 'freefall');
    assert.ok(freefallToken && freefallToken.split('.').length === 3);

    const badRoleRes = await fetch(`${BASE_URL}/api/pair-token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: ADMIN_PASSWORD, role: 'admin' }),
    });
    assert.equal(badRoleRes.status, 400);

    // Freefall token in query string must be rejected (header-only)
    const queryFfPoll = await fetch(`${BASE_URL}/api/poll?token=${encodeURIComponent(freefallToken)}`);
    assert.equal(queryFfPoll.status, 401);

    // Cross-role isolation: tokens cannot access another role's slot
    const crossExtToFf = await fetch(`${BASE_URL}/api/poll?role=freefall`, {
      headers: { Authorization: `Bearer ${pairingToken}` },
    });
    assert.equal(crossExtToFf.status, 403);
    const crossFfToExt = await fetch(`${BASE_URL}/api/poll?role=extension`, {
      headers: { Authorization: `Bearer ${freefallToken}` },
    });
    assert.equal(crossFfToExt.status, 403);
    console.log('2. Extension & Freefall pairing tokens issued and scoped');

    // Unauthenticated /api/poll must return 401
    const unauthPoll = await fetch(`${BASE_URL}/api/poll`);
    assert.equal(unauthPoll.status, 401);

    const mockTabs = [
      { id: 101, title: 'GitHub', url: 'https://github.com', active: true, windowId: 1 },
      { id: 102, title: 'Example Domain', url: 'https://example.com', active: false, windowId: 1 },
    ];

    // Test superseding an older poll
    const firstPollPromise = fetch(`${BASE_URL}/api/poll?activeTabCount=2`, {
      headers: { Authorization: `Bearer ${pairingToken}` },
    }).then((r) => r.json());

    // Wait briefly so the server registers the first poll
    await new Promise((r) => setTimeout(r, 100));

    // Start the active long-poll (superseding the first one)
    const activePollPromise = fetch(`${BASE_URL}/api/poll?activeTabCount=${mockTabs.length}`, {
      headers: { Authorization: `Bearer ${pairingToken}` },
      signal: pollAbort.signal,
    }).then((r) => r.json());

    const supersededResp = await firstPollPromise;
    assert.equal(supersededResp.type, 'superseded');

    const h1 = await fetch(`${BASE_URL}/health`).then((r) => r.json());
    assert.equal(h1.extensionConnected, true);
    assert.equal(h1.activeTabCount, 2);
    console.log('3. Long-poll connected & superseded check verified');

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
      'freefall_act',
      'freefall_decide',
      'freefall_observe',
      'freefall_point',
      'freefall_run_task',
      'freefall_set_mode',
      'freefall_stop',
      'freefall_task_status',
      'freefall_tasks',
      'get_page_text',
      'list_tabs',
      'navigate_tab',
      'type_text',
    ]);

    // While Freefall bridge is disconnected, Freefall calls fail cleanly without breaking Chrome
    const offlineFfResp = await mcpCall(3, 'tools/call', { name: 'freefall_observe', arguments: {} });
    assert.equal(offlineFfResp.result.isError, true);
    assert.ok(offlineFfResp.result.content[0].text.includes('Freefall local bridge is not connected'));

    // Handle the incoming command on the active long-poll
    const pollResponder = (async () => {
      const cmd = await activePollPromise;
      assert.equal(cmd.type, 'command');
      assert.equal(cmd.method, 'list_tabs');
      assert.ok(cmd.requestId);

      const postRes = await fetch(`${BASE_URL}/api/result`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${pairingToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          requestId: cmd.requestId,
          result: mockTabs,
          activeTabCount: mockTabs.length,
        }),
      });
      assert.equal(postRes.status, 200);
    })();

    // MCP tools/call -> list_tabs
    const [callResp] = await Promise.all([
      mcpCall(4, 'tools/call', { name: 'list_tabs', arguments: {} }),
      pollResponder,
    ]);
    assert.ok(!callResp.result.isError);
    const parsedTabs = JSON.parse(callResp.result.content[0].text);
    assert.deepEqual(parsedTabs, mockTabs);
    console.log('5. MCP initialize, tools/list, and tools/call (list_tabs) via long-poll verified');

    // Freefall long-poll flow: native image+text passthrough for freefall_observe
    const ffPoll1 = fetch(`${BASE_URL}/api/poll`, {
      headers: { Authorization: `Bearer ${freefallToken}` },
      signal: pollAbort.signal,
    }).then((r) => r.json());

    await new Promise((r) => setTimeout(r, 100));
    const h2 = await fetch(`${BASE_URL}/health`).then((r) => r.json());
    assert.equal(h2.extensionConnected, true);
    assert.equal(h2.freefallConnected, true);

    const mockJpegB64 = Buffer.from('fake-jpeg-bytes').toString('base64');
    const ffObserveResponder = (async () => {
      const cmd = await ffPoll1;
      assert.equal(cmd.type, 'command');
      assert.equal(cmd.method, 'freefall_observe');

      const postRes = await fetch(`${BASE_URL}/api/result`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${freefallToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          requestId: cmd.requestId,
          result: {
            content: [
              { type: 'text', text: JSON.stringify({ seq: 42, mode: 'dry-run', label: 'idle', tasks: [] }) },
              { type: 'image', data: mockJpegB64, mimeType: 'image/jpeg' },
            ],
            isError: false,
          },
        }),
      });
      assert.equal(postRes.status, 200);
    })();

    const [ffObsResp] = await Promise.all([
      mcpCall(5, 'tools/call', { name: 'freefall_observe', arguments: {} }),
      ffObserveResponder,
    ]);
    assert.ok(!ffObsResp.result.isError);
    assert.equal(ffObsResp.result.content.length, 2);
    assert.equal(ffObsResp.result.content[0].type, 'text');
    assert.equal(JSON.parse(ffObsResp.result.content[0].text).seq, 42);
    assert.equal(ffObsResp.result.content[1].type, 'image');
    assert.equal(ffObsResp.result.content[1].mimeType, 'image/jpeg');
    assert.equal(ffObsResp.result.content[1].data, mockJpegB64);

    // Freefall structuredContent fallback (freefall_tasks returning content: [] + structuredContent.result)
    const ffPoll2 = fetch(`${BASE_URL}/api/poll`, {
      headers: { Authorization: `Bearer ${freefallToken}` },
      signal: pollAbort.signal,
    }).then((r) => r.json());

    const ffTasksResponder = (async () => {
      const cmd = await ffPoll2;
      assert.equal(cmd.type, 'command');
      assert.equal(cmd.method, 'freefall_tasks');
      const postRes = await fetch(`${BASE_URL}/api/result`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${freefallToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          requestId: cmd.requestId,
          result: {
            content: [],
            structuredContent: { result: [{ id: 1, status: 'done' }] },
            isError: false,
          },
        }),
      });
      assert.equal(postRes.status, 200);
    })();

    const [ffTasksResp] = await Promise.all([
      mcpCall(6, 'tools/call', { name: 'freefall_tasks', arguments: {} }),
      ffTasksResponder,
    ]);
    assert.ok(!ffTasksResp.result.isError);
    assert.deepEqual(JSON.parse(ffTasksResp.result.content[0].text), [{ id: 1, status: 'done' }]);
    console.log('6. Freefall isolated poll, freefall_observe image passthrough, and structuredContent fallback verified');

    console.log('\nALL E2E CHECKS PASSED');
  } finally {
    pollAbort.abort();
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
