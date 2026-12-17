import crypto from 'node:crypto';

export type ClientBridgeRole = 'extension' | 'freefall';
export type JwtRole = 'client' | 'auth_code' | 'gemini' | ClientBridgeRole;

export interface BaseJwtPayload {
  role: JwtRole;
  iat: number;
  exp: number;
  [key: string]: unknown;
}

export interface ClientJwtPayload extends BaseJwtPayload {
  role: 'client';
  client_id: string;
  redirect_uris: string[];
}

export interface AuthCodeJwtPayload extends BaseJwtPayload {
  role: 'auth_code';
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  scope: string;
}

export interface GeminiJwtPayload extends BaseJwtPayload {
  role: 'gemini';
  token_type: 'access' | 'refresh';
  client_id: string;
  scope: string;
}

export interface ClientBridgeJwtPayload extends BaseJwtPayload {
  role: ClientBridgeRole;
  jti: string;
}

export interface ExtensionJwtPayload extends ClientBridgeJwtPayload {
  role: 'extension';
}

const JWT_HEADER_B64 = Buffer.from(
  JSON.stringify({ alg: 'HS256', typ: 'JWT' }),
  'utf8'
).toString('base64url');

/**
 * Constant-time string comparison using SHA-256 digests to avoid length-mismatch throws.
 */
export function safeEqual(a: string, b: string): boolean {
  const hashA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

export function getAuthConfig(): { masterSecret: string; adminPassword: string } {
  const masterSecret = process.env.MASTER_SECRET;
  const adminPassword = process.env.ADMIN_PASSWORD;
  if (!masterSecret || !adminPassword) {
    throw new Error(
      'Missing required environment variables: MASTER_SECRET and ADMIN_PASSWORD must be set.'
    );
  }
  return { masterSecret, adminPassword };
}

export function verifyAdminPassword(candidate: string): boolean {
  if (typeof candidate !== 'string' || candidate.length === 0) {
    return false;
  }
  const { adminPassword } = getAuthConfig();
  return safeEqual(candidate, adminPassword);
}

export function signJwt<T extends Record<string, unknown>>(
  claims: T,
  expiresInSeconds: number
): string {
  const { masterSecret } = getAuthConfig();
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    ...claims,
    iat: now,
    exp: now + expiresInSeconds,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signingInput = `${JWT_HEADER_B64}.${payloadB64}`;
  const signature = crypto
    .createHmac('sha256', masterSecret)
    .update(signingInput)
    .digest('base64url');
  return `${signingInput}.${signature}`;
}

export function verifyJwt<T extends BaseJwtPayload = BaseJwtPayload>(
  token: string,
  expectedRole?: JwtRole
): T | null {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;

  const [headerB64, payloadB64, sigB64] = parts;
  if (!headerB64 || !payloadB64 || !sigB64) return null;

  try {
    const headerJson = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8')) as {
      alg?: string;
    };
    if (headerJson.alg !== 'HS256') return null;

    const { masterSecret } = getAuthConfig();
    const signingInput = `${headerB64}.${payloadB64}`;
    const expectedSig = crypto
      .createHmac('sha256', masterSecret)
      .update(signingInput)
      .digest('base64url');

    if (!safeEqual(sigB64, expectedSig)) return null;

    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as T;
    const now = Math.floor(Date.now() / 1000);
    if (typeof payload.exp !== 'number' || payload.exp <= now) return null;
    if (expectedRole && payload.role !== expectedRole) return null;

    return payload;
  } catch {
    return null;
  }
}

export function signClientCredentials(redirectUris: string[]): {
  client_id: string;
  client_secret: string;
} {
  const clientId = `mcp_client_${crypto.randomBytes(12).toString('hex')}`;
  // Sign client_id as a stateless JWT carrying allowed redirect_uris (1 year)
  const signedClientId = signJwt(
    {
      role: 'client' as const,
      client_id: clientId,
      redirect_uris: redirectUris,
    },
    365 * 24 * 3600
  );
  const { masterSecret } = getAuthConfig();
  const clientSecret = crypto
    .createHmac('sha256', masterSecret)
    .update(`client_secret:${signedClientId}`)
    .digest('base64url');

  return {
    client_id: signedClientId,
    client_secret: clientSecret,
  };
}

export function verifyClientSecret(clientId: string, clientSecret: string): boolean {
  const { masterSecret } = getAuthConfig();
  const expected = crypto
    .createHmac('sha256', masterSecret)
    .update(`client_secret:${clientId}`)
    .digest('base64url');
  return safeEqual(clientSecret, expected);
}

export function signAuthCode(params: {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scope: string;
}): string {
  return signJwt(
    {
      role: 'auth_code' as const,
      client_id: params.clientId,
      redirect_uri: params.redirectUri,
      code_challenge: params.codeChallenge,
      scope: params.scope,
    },
    300 // 5 minutes
  );
}

export function verifyPkceS256(codeVerifier: string, codeChallenge: string): boolean {
  if (!codeVerifier || !codeChallenge) return false;
  const computed = crypto
    .createHash('sha256')
    .update(codeVerifier, 'utf8')
    .digest('base64url');
  return safeEqual(computed, codeChallenge);
}

export function signGeminiTokens(clientId: string, scope = 'mcp:tools'): {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
} {
  const accessTtl = 86400; // 24 hours
  const refreshTtl = 30 * 86400; // 30 days
  const access_token = signJwt(
    {
      role: 'gemini' as const,
      token_type: 'access' as const,
      client_id: clientId,
      scope,
    },
    accessTtl
  );
  const refresh_token = signJwt(
    {
      role: 'gemini' as const,
      token_type: 'refresh' as const,
      client_id: clientId,
      scope,
    },
    refreshTtl
  );
  return {
    access_token,
    token_type: 'Bearer',
    expires_in: accessTtl,
    refresh_token,
  };
}

export function signClientToken(role: ClientBridgeRole = 'extension'): {
  token: string;
  expiresIn: number;
  role: ClientBridgeRole;
} {
  const expiresIn = 365 * 86400; // 1 year
  const token = signJwt(
    {
      role,
      jti: crypto.randomUUID(),
    },
    expiresIn
  );
  return { token, expiresIn, role };
}

export function signExtensionToken(): { token: string; expiresIn: number; role: ClientBridgeRole } {
  return signClientToken('extension');
}
