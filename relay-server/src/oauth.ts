import type { Request, Response, Router } from 'express';
import express from 'express';
import {
  type AuthCodeJwtPayload,
  type ClientBridgeRole,
  type ClientJwtPayload,
  type GeminiJwtPayload,
  signAuthCode,
  signClientCredentials,
  signClientToken,
  signGeminiTokens,
  verifyAdminPassword,
  verifyClientSecret,
  verifyJwt,
  verifyPkceS256,
} from './auth.js';

export function getRequestOrigin(req: Request): string {
  const forwardedProto = req.headers['x-forwarded-proto'];
  const proto =
    typeof forwardedProto === 'string' && forwardedProto.length > 0
      ? forwardedProto.split(',')[0].trim()
      : req.protocol;
  const host = req.get('host') ?? 'localhost';
  return `${proto}://${host}`;
}

function escapeHtml(str: string): string {
  return str
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function renderConsentPage(params: {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state: string;
  scope: string;
  error?: string;
}): string {
  let targetHost = params.redirectUri;
  try {
    targetHost = new URL(params.redirectUri).origin;
  } catch {
    // keep raw
  }

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Authorize Gemini Browser Relay</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #090b10;
      --panel: #111520;
      --border: #232a3b;
      --text: #e6edf7;
      --muted: #8b95a7;
      --accent: #38bdf8;
      --accent-hover: #0ea5e9;
      --danger: #f87171;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      background: radial-gradient(circle at top, #131a2a 0%, var(--bg) 60%);
      color: var(--text);
      font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
      padding: 24px;
    }
    .card {
      width: 100%;
      max-width: 420px;
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 28px;
      box-shadow: 0 24px 60px rgba(0, 0, 0, 0.55);
    }
    .badge {
      display: inline-block;
      font-size: 11px;
      font-weight: 600;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: var(--accent);
      background: rgba(56, 189, 248, 0.12);
      border: 1px solid rgba(56, 189, 248, 0.25);
      border-radius: 999px;
      padding: 4px 10px;
      margin-bottom: 14px;
    }
    h1 {
      margin: 0 0 8px;
      font-size: 20px;
      font-weight: 650;
    }
    p {
      margin: 0 0 18px;
      font-size: 14px;
      line-height: 1.5;
      color: var(--muted);
    }
    .meta {
      background: rgba(255, 255, 255, 0.025);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px 14px;
      font-size: 12px;
      color: var(--muted);
      margin-bottom: 18px;
      word-break: break-all;
    }
    .meta strong { color: var(--text); }
    label {
      display: block;
      font-size: 12px;
      font-weight: 600;
      margin-bottom: 6px;
      color: var(--text);
    }
    input[type="password"] {
      width: 100%;
      padding: 11px 12px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: #0a0d14;
      color: var(--text);
      font-size: 14px;
      margin-bottom: 16px;
      outline: none;
    }
    input[type="password"]:focus {
      border-color: var(--accent);
    }
    .error {
      background: rgba(248, 113, 113, 0.12);
      border: 1px solid rgba(248, 113, 113, 0.35);
      color: var(--danger);
      border-radius: 8px;
      padding: 10px 12px;
      font-size: 13px;
      margin-bottom: 14px;
    }
    button {
      width: 100%;
      padding: 11px 16px;
      border: 0;
      border-radius: 8px;
      background: var(--accent);
      color: #06101a;
      font-size: 14px;
      font-weight: 700;
      cursor: pointer;
    }
    button:hover { background: var(--accent-hover); }
  </style>
</head>
<body>
  <main class="card">
    <div class="badge">MCP Browser Relay · OAuth 2.1</div>
    <h1>Authorize Browser Access</h1>
    <p>An MCP client is requesting permission to control your connected Chrome browser via this relay.</p>
    <div class="meta">
      <div><strong>Redirect:</strong> ${escapeHtml(targetHost)}</div>
      <div><strong>Scope:</strong> ${escapeHtml(params.scope || 'mcp:tools')}</div>
    </div>
    ${params.error ? `<div class="error">${escapeHtml(params.error)}</div>` : ''}
    <form method="POST" action="/oauth/authorize">
      <input type="hidden" name="client_id" value="${escapeHtml(params.clientId)}" />
      <input type="hidden" name="redirect_uri" value="${escapeHtml(params.redirectUri)}" />
      <input type="hidden" name="code_challenge" value="${escapeHtml(params.codeChallenge)}" />
      <input type="hidden" name="state" value="${escapeHtml(params.state)}" />
      <input type="hidden" name="scope" value="${escapeHtml(params.scope)}" />
      <label for="password">Admin Password</label>
      <input id="password" name="password" type="password" autocomplete="current-password" required autofocus placeholder="Enter ADMIN_PASSWORD" />
      <button type="submit">Approve &amp; Connect</button>
    </form>
  </main>
</body>
</html>`;
}

export function createOAuthRouter(): Router {
  const router = express.Router();

  // RFC 8414 OAuth 2.0 Authorization Server Metadata
  router.get('/.well-known/oauth-authorization-server', (req: Request, res: Response) => {
    const origin = getRequestOrigin(req);
    res.json({
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['client_secret_post', 'none'],
      scopes_supported: ['mcp:tools'],
    });
  });

  // RFC 9728 OAuth 2.0 Protected Resource Metadata
  const protectedResourceHandler = (req: Request, res: Response) => {
    const origin = getRequestOrigin(req);
    res.json({
      resource: `${origin}/mcp`,
      authorization_servers: [origin],
      bearer_methods_supported: ['header'],
      scopes_supported: ['mcp:tools'],
    });
  };
  router.get('/.well-known/oauth-protected-resource', protectedResourceHandler);
  router.get('/.well-known/oauth-protected-resource/mcp', protectedResourceHandler);

  // RFC 7591 Dynamic Client Registration
  router.post('/oauth/register', (req: Request, res: Response) => {
    const body = (req.body ?? {}) as { redirect_uris?: unknown };
    const rawUris = body.redirect_uris;

    if (
      !Array.isArray(rawUris) ||
      rawUris.length === 0 ||
      !rawUris.every((u) => typeof u === 'string' && /^https?:\/\//i.test(u))
    ) {
      res.status(400).json({
        error: 'invalid_client_metadata',
        error_description: 'redirect_uris must be a non-empty array of http(s) URLs.',
      });
      return;
    }

    const { client_id, client_secret } = signClientCredentials(rawUris);
    res.status(201).json({
      client_id,
      client_secret,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_secret_expires_at: 0,
      redirect_uris: rawUris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'client_secret_post',
    });
  });

  // OAuth 2.1 Authorization Endpoint (Consent UI)
  router.get('/oauth/authorize', (req: Request, res: Response) => {
    const responseType = String(req.query.response_type ?? '');
    const clientId = String(req.query.client_id ?? '');
    const redirectUri = String(req.query.redirect_uri ?? '');
    const codeChallenge = String(req.query.code_challenge ?? '');
    const codeChallengeMethod = String(req.query.code_challenge_method ?? '');
    const state = String(req.query.state ?? '');
    const scope = String(req.query.scope ?? 'mcp:tools');

    if (responseType !== 'code') {
      res.status(400).send('Unsupported response_type; expected "code".');
      return;
    }
    if (codeChallengeMethod !== 'S256' || !codeChallenge) {
      res.status(400).send('PKCE code_challenge with code_challenge_method=S256 is required.');
      return;
    }

    const client = verifyJwt<ClientJwtPayload>(clientId, 'client');
    if (!client || !client.redirect_uris.includes(redirectUri)) {
      res.status(400).send('Invalid client_id or unregistered redirect_uri.');
      return;
    }

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(
      renderConsentPage({
        clientId,
        redirectUri,
        codeChallenge,
        state,
        scope,
      })
    );
  });

  router.post('/oauth/authorize', (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, string | undefined>;
    const clientId = body.client_id ?? '';
    const redirectUri = body.redirect_uri ?? '';
    const codeChallenge = body.code_challenge ?? '';
    const state = body.state ?? '';
    const scope = body.scope ?? 'mcp:tools';
    const password = body.password ?? '';

    const client = verifyJwt<ClientJwtPayload>(clientId, 'client');
    if (!client || !client.redirect_uris.includes(redirectUri) || !codeChallenge) {
      res.status(400).send('Invalid authorization request.');
      return;
    }

    if (!verifyAdminPassword(password)) {
      res.status(401).setHeader('Content-Type', 'text/html; charset=utf-8');
      res.send(
        renderConsentPage({
          clientId,
          redirectUri,
          codeChallenge,
          state,
          scope,
          error: 'Invalid Admin Password. Please try again.',
        })
      );
      return;
    }

    const code = signAuthCode({
      clientId,
      redirectUri,
      codeChallenge,
      scope,
    });

    const target = new URL(redirectUri);
    target.searchParams.set('code', code);
    if (state) {
      target.searchParams.set('state', state);
    }

    res.redirect(302, target.toString());
  });

  // OAuth 2.1 Token Endpoint
  router.post('/oauth/token', (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, string | undefined>;
    const grantType = body.grant_type;

    if (grantType === 'authorization_code') {
      const code = body.code ?? '';
      const redirectUri = body.redirect_uri ?? '';
      const codeVerifier = body.code_verifier ?? '';
      const clientId = body.client_id;
      const clientSecret = body.client_secret;

      const codePayload = verifyJwt<AuthCodeJwtPayload>(code, 'auth_code');
      if (!codePayload) {
        res.status(400).json({ error: 'invalid_grant', error_description: 'Invalid or expired code.' });
        return;
      }
      if (codePayload.redirect_uri !== redirectUri) {
        res.status(400).json({ error: 'invalid_grant', error_description: 'redirect_uri mismatch.' });
        return;
      }
      if (clientId && clientId !== codePayload.client_id) {
        res.status(400).json({ error: 'invalid_client', error_description: 'client_id mismatch.' });
        return;
      }
      if (clientSecret && !verifyClientSecret(codePayload.client_id, clientSecret)) {
        res.status(401).json({ error: 'invalid_client', error_description: 'Invalid client_secret.' });
        return;
      }
      if (!verifyPkceS256(codeVerifier, codePayload.code_challenge)) {
        res.status(400).json({ error: 'invalid_grant', error_description: 'PKCE verification failed.' });
        return;
      }

      res.json(signGeminiTokens(codePayload.client_id, codePayload.scope));
      return;
    }

    if (grantType === 'refresh_token') {
      const refreshToken = body.refresh_token ?? '';
      const refreshPayload = verifyJwt<GeminiJwtPayload>(refreshToken, 'gemini');
      if (!refreshPayload || refreshPayload.token_type !== 'refresh') {
        res.status(400).json({
          error: 'invalid_grant',
          error_description: 'Invalid or expired refresh_token.',
        });
        return;
      }

      res.json(signGeminiTokens(refreshPayload.client_id, refreshPayload.scope));
      return;
    }

    res.status(400).json({
      error: 'unsupported_grant_type',
      error_description: 'Supported grant_types: authorization_code, refresh_token.',
    });
  });

  // Client Pairing Token Endpoint (Chrome extension or Freefall bridge)
  router.post('/api/pair-token', (req: Request, res: Response) => {
    const body = (req.body ?? {}) as { password?: string; role?: unknown };
    const headerPassword = req.headers['x-admin-password'];
    const candidate =
      typeof body.password === 'string'
        ? body.password
        : typeof headerPassword === 'string'
          ? headerPassword
          : '';

    if (!verifyAdminPassword(candidate)) {
      res.status(401).json({ error: 'Unauthorized: invalid ADMIN_PASSWORD.' });
      return;
    }

    const rawRole = body.role ?? 'extension';
    if (rawRole !== 'extension' && rawRole !== 'freefall') {
      res.status(400).json({
        error: 'invalid_role',
        error_description: 'Supported roles: extension, freefall.',
      });
      return;
    }

    res.json(signClientToken(rawRole as ClientBridgeRole));
  });

  return router;
}
