import { createRemoteJWKSet, errors as joseErrors, jwtVerify, type JWTVerifyGetKey } from 'jose';

/**
 * Claims read from a verified Better Auth JWT. The JWT plugin signs the user's
 * Better Auth id in `sub`, with issuer/audience equal to BETTER_AUTH_URL.
 */
export interface BetterAuthSessionClaims {
  sub?: string;
  iss?: string;
  aud?: string | string[];
  [claim: string]: unknown;
}

export type SessionTokenVerifier = (token: string) => Promise<BetterAuthSessionClaims>;

const KNOWN_CODES: ReadonlySet<string> = new Set(
  Object.values(joseErrors)
    .map((errorClass) => (errorClass as { code?: unknown }).code)
    .filter((code): code is string => typeof code === 'string'),
);

/**
 * Current public web origin, used only while the production Render dashboard
 * still lacks BETTER_AUTH_URL. It is not a secret; override the env immediately
 * when the custom domain (or any other auth origin) goes live.
 */
export const DEFAULT_PRODUCTION_BETTER_AUTH_URL = 'https://sl-news.vercel.app';

function normalizedBaseUrl(raw: string | undefined): string | null {
  const value = raw?.trim();
  if (value) return value.replace(/\/+$/, '');
  return process.env.NODE_ENV === 'production' ? DEFAULT_PRODUCTION_BETTER_AUTH_URL : null;
}

/** Better Auth is optional: the static API_KEY alone keeps working without it. */
export function isBetterAuthConfigured(): boolean {
  return Boolean(normalizedBaseUrl(process.env.BETTER_AUTH_URL));
}

/**
 * JWKS URL for the configured Better Auth server. Defaults to the JWT plugin's
 * standard endpoint; deployments can override it with BETTER_AUTH_JWKS_URL.
 */
export function betterAuthJwksUrl(baseUrl: string, override: string | undefined): string {
  const explicit = override?.trim();
  return explicit || `${baseUrl}/api/auth/jwks`;
}

let cachedJwks: { url: string; key: JWTVerifyGetKey } | null = null;

function remoteJwks(baseUrl: string): JWTVerifyGetKey {
  const url = betterAuthJwksUrl(baseUrl, process.env.BETTER_AUTH_JWKS_URL);
  if (cachedJwks?.url !== url) {
    cachedJwks = { url, key: createRemoteJWKSet(new URL(url)) };
  }
  return cachedJwks.key;
}

/**
 * Verifies a Better Auth JWT from the JWT plugin against the server's JWKS.
 * jose checks the signature, expiry, issuer and audience (both default to the
 * Better Auth base URL). Kept as one small function so request middleware can
 * take a stub (see createRequireAuthentication) and tests never hit the network.
 */
export const verifySessionToken: SessionTokenVerifier = async (token) => {
  const baseUrl = normalizedBaseUrl(process.env.BETTER_AUTH_URL);
  if (!baseUrl) throw new Error('BETTER_AUTH_URL is not configured');

  const { payload } = await jwtVerify(token, remoteJwks(baseUrl), {
    issuer: baseUrl,
    audience: baseUrl,
  });
  return payload as BetterAuthSessionClaims;
};

/**
 * Stable, non-secret reason code for the server log. The token and jose's
 * free-text error message are never logged; only codes from jose's own error
 * classes are emitted, so no attacker-influenced text reaches the log.
 */
export function describeVerificationFailure(error: unknown): string {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' && KNOWN_CODES.has(code) ? code : 'verification-failed';
}
