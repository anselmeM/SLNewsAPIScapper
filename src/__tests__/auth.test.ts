import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { prisma } from '../db.js';
import logger from '../logger.js';
import {
  betterAuthJwksUrl,
  DEFAULT_PRODUCTION_BETTER_AUTH_URL,
  describeVerificationFailure,
  verifySessionToken,
} from '../auth/betterAuth.js';

vi.mock('../db.js', () => ({
  prisma: {
    article: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      groupBy: vi.fn(),
      count: vi.fn(),
    },
    video: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      groupBy: vi.fn(),
      count: vi.fn(),
    },
    $queryRaw: vi.fn(),
    $disconnect: vi.fn(),
  },
}));

vi.mock('../logger.js', () => ({
  default: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
  },
}));

// The mock boundary sits at jose's verifier, so no test performs network I/O
// (no JWKS fetch) while our wrapper, middleware and app still run for real.
vi.mock('jose', async () => {
  const actual = await vi.importActual<typeof import('jose')>('jose');
  return {
    ...actual,
    createRemoteJWKSet: vi.fn(() => 'test-jwks' as never),
    jwtVerify: vi.fn(),
  };
});

const findMany = prisma.article.findMany as unknown as ReturnType<typeof vi.fn>;
const count = prisma.article.count as unknown as ReturnType<typeof vi.fn>;
const queryRaw = prisma.$queryRaw as unknown as ReturnType<typeof vi.fn>;
const logDebug = logger.debug as unknown as ReturnType<typeof vi.fn>;
const logInfo = logger.info as unknown as ReturnType<typeof vi.fn>;
const logWarn = logger.warn as unknown as ReturnType<typeof vi.fn>;
const logError = logger.error as unknown as ReturnType<typeof vi.fn>;
const verifyJwtMock = vi.mocked(jwtVerify);
const createJwksMock = vi.mocked(createRemoteJWKSet);

const TEST_API_KEY = 'test-key-123';
const BETTER_AUTH_BASE = 'https://auth.example.test';
const VALID_JWT = 'header.payload.valid-signature';
const WRONG_SIGNATURE_JWT = 'header.payload.wrong-signature';
const EXPIRED_JWT = 'header.payload.expired';
const WRONG_AUDIENCE_JWT = 'header.payload.wrong-audience';
const MALFORMED_JWT = 'not.a.jwt';

type FakeClaims = { sub: string };
type FakeToken = FakeClaims | { code: string };

const fakeTokens: Record<string, FakeToken> = {
  [VALID_JWT]: { sub: 'ba_user_2abc' },
  [WRONG_SIGNATURE_JWT]: { code: 'ERR_JWS_SIGNATURE_VERIFICATION_FAILED' },
  [EXPIRED_JWT]: { code: 'ERR_JWT_EXPIRED' },
  [WRONG_AUDIENCE_JWT]: { code: 'ERR_JWT_CLAIM_VALIDATION_FAILED' },
};

/** jose rejects with an Error carrying a stable `code`; mirror that shape. */
function jwtError(code: string): Error {
  return Object.assign(new Error('Token verification failed'), { code });
}

const originalApiKey = process.env.API_KEY;
const originalBetterAuthUrl = process.env.BETTER_AUTH_URL;
const originalJwksUrl = process.env.BETTER_AUTH_JWKS_URL;
const originalNodeEnv = process.env.NODE_ENV;

process.env.API_KEY = TEST_API_KEY;
process.env.BETTER_AUTH_URL = BETTER_AUTH_BASE;
delete process.env.BETTER_AUTH_JWKS_URL;

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

let app: ReturnType<typeof request>;

beforeAll(async () => {
  const { default: expressApp } = await import('../server.js');
  app = request(expressApp as unknown as Express);
});

beforeEach(() => {
  vi.clearAllMocks();

  process.env.API_KEY = TEST_API_KEY;
  process.env.BETTER_AUTH_URL = BETTER_AUTH_BASE;
  delete process.env.BETTER_AUTH_JWKS_URL;

  findMany.mockResolvedValue([]);
  count.mockResolvedValue(1);
  queryRaw.mockResolvedValue([{ '?column?': 1 }]);

  verifyJwtMock.mockImplementation(async (token) => {
    const entry = fakeTokens[String(token)];
    if (!entry) throw jwtError('ERR_JWS_INVALID');
    if ('code' in entry) throw jwtError(entry.code);
    return {
      payload: entry,
      protectedHeader: { alg: 'EdDSA' },
    } as unknown as Awaited<ReturnType<typeof jwtVerify>>;
  });
});

afterAll(() => {
  restoreEnv('API_KEY', originalApiKey);
  restoreEnv('BETTER_AUTH_URL', originalBetterAuthUrl);
  restoreEnv('BETTER_AUTH_JWKS_URL', originalJwksUrl);
  restoreEnv('NODE_ENV', originalNodeEnv);
});

describe('static API key (PWA compatibility)', () => {
  it('still authorizes /api/news with the static API key', async () => {
    const res = await app.get('/api/news').set('Authorization', `Bearer ${TEST_API_KEY}`);

    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    // The static path must never fall through to Better Auth.
    expect(verifyJwtMock).not.toHaveBeenCalled();
    expect(logDebug).toHaveBeenCalledWith(
      expect.objectContaining({ scheme: 'static', path: '/api/news' }),
      expect.any(String),
    );
  });

  it('still authorizes /v1/news with a lowercase bearer scheme', async () => {
    const res = await app.get('/v1/news').set('Authorization', `bearer ${TEST_API_KEY}`);

    expect(res.status).toBe(200);
    expect(verifyJwtMock).not.toHaveBeenCalled();
  });

  it('requires authentication on /api/news without a token', async () => {
    const res = await app.get('/api/news');

    expect(res.status).toBe(401);
    expect(res.body.error).toContain('Unauthorized');
  });
});

describe('Better Auth JWT', () => {
  it('authorizes a verified JWT on /v1/news and logs scheme=better-auth', async () => {
    const res = await app.get('/v1/news').set('Authorization', `Bearer ${VALID_JWT}`);

    expect(res.status).toBe(200);
    expect(verifyJwtMock).toHaveBeenCalledWith(VALID_JWT, 'test-jwks', {
      issuer: BETTER_AUTH_BASE,
      audience: BETTER_AUTH_BASE,
    });
    expect(createJwksMock).toHaveBeenCalledWith(new URL(`${BETTER_AUTH_BASE}/api/auth/jwks`));
    expect(logInfo).toHaveBeenCalledWith(
      expect.objectContaining({ scheme: 'better-auth', sub: 'ba_user_2abc', path: '/v1/news' }),
      expect.any(String),
    );
  });

  it('never logs the bearer token', async () => {
    await app.get('/v1/news').set('Authorization', `Bearer ${VALID_JWT}`);
    await app.get('/v1/news').set('Authorization', `Bearer ${WRONG_SIGNATURE_JWT}`);

    const logged = JSON.stringify([
      ...logDebug.mock.calls,
      ...logInfo.mock.calls,
      ...logWarn.mock.calls,
      ...logError.mock.calls,
    ]);

    expect(logged).not.toContain(VALID_JWT);
    expect(logged).not.toContain(WRONG_SIGNATURE_JWT);
  });

  it('rejects a JWT with a wrong signature', async () => {
    const res = await app.get('/v1/news').set('Authorization', `Bearer ${WRONG_SIGNATURE_JWT}`);

    expect(res.status).toBe(401);
    expect(res.body.error).toContain('Unauthorized');
    expect(logWarn).toHaveBeenCalledWith(
      expect.objectContaining({ path: '/v1/news', reason: 'ERR_JWS_SIGNATURE_VERIFICATION_FAILED' }),
      expect.any(String),
    );
  });

  it('rejects an expired JWT', async () => {
    const res = await app.get('/v1/news').set('Authorization', `Bearer ${EXPIRED_JWT}`);

    expect(res.status).toBe(401);
    expect(logWarn).toHaveBeenCalledWith(expect.objectContaining({ reason: 'ERR_JWT_EXPIRED' }), expect.any(String));
  });

  it('rejects a JWT with the wrong audience/issuer claims', async () => {
    const res = await app.get('/v1/news').set('Authorization', `Bearer ${WRONG_AUDIENCE_JWT}`);

    expect(res.status).toBe(401);
    expect(logWarn).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'ERR_JWT_CLAIM_VALIDATION_FAILED' }),
      expect.any(String),
    );
  });

  it('rejects a malformed JWT', async () => {
    const res = await app.get('/v1/news').set('Authorization', `Bearer ${MALFORMED_JWT}`);

    expect(res.status).toBe(401);
    expect(res.body.error).toContain('Unauthorized');
  });

  it('only logs reason codes from jose', () => {
    expect(describeVerificationFailure(jwtError('ERR_JWT_EXPIRED'))).toBe('ERR_JWT_EXPIRED');
    expect(describeVerificationFailure(jwtError('ERR_JWS_SIGNATURE_VERIFICATION_FAILED'))).toBe(
      'ERR_JWS_SIGNATURE_VERIFICATION_FAILED',
    );
    expect(describeVerificationFailure(new Error('nope'))).toBe('verification-failed');
    expect(describeVerificationFailure({ code: 'not-a-jose-code' })).toBe('verification-failed');
    expect(describeVerificationFailure({ code: 42 })).toBe('verification-failed');
    expect(describeVerificationFailure(undefined)).toBe('verification-failed');
  });
});

describe('Better Auth not configured', () => {
  it('rejects a JWT exactly as an invalid static key is rejected', async () => {
    delete process.env.BETTER_AUTH_URL;

    const jwtRes = await app.get('/v1/news').set('Authorization', `Bearer ${VALID_JWT}`);
    const badKeyRes = await app.get('/v1/news').set('Authorization', 'Bearer not-the-key');

    expect(jwtRes.status).toBe(401);
    expect(jwtRes.body).toEqual(badKeyRes.body);
    expect(jwtRes.body.error).toBe('Unauthorized — provide a valid API key via Authorization: Bearer <key>');
    expect(verifyJwtMock).not.toHaveBeenCalled();
  });

  it('still authorizes the static key while Better Auth is unconfigured', async () => {
    delete process.env.BETTER_AUTH_URL;

    const res = await app.get('/v1/news').set('Authorization', `Bearer ${TEST_API_KEY}`);

    expect(res.status).toBe(200);
    expect(verifyJwtMock).not.toHaveBeenCalled();
  });

  it('logs a rejected static key at debug level only', async () => {
    delete process.env.BETTER_AUTH_URL;

    const res = await app.get('/api/news').set('Authorization', 'Bearer not-the-key');

    expect(res.status).toBe(401);
    expect(logWarn).not.toHaveBeenCalled();
    expect(logDebug).toHaveBeenCalledWith(
      expect.objectContaining({ path: '/api/news', credentials: 'invalid-static-key' }),
      expect.any(String),
    );
  });

  it('logs missing credentials at debug level', async () => {
    delete process.env.BETTER_AUTH_URL;

    const res = await app.get('/api/news');

    expect(res.status).toBe(401);
    expect(logDebug).toHaveBeenCalledWith(expect.objectContaining({ credentials: 'missing' }), expect.any(String));
  });
});

describe('server misconfiguration', () => {
  it('keeps the 500 path when neither API_KEY nor Better Auth is configured', async () => {
    delete process.env.API_KEY;
    delete process.env.BETTER_AUTH_URL;

    const res = await app.get('/v1/news').set('Authorization', `Bearer ${VALID_JWT}`);

    expect(res.status).toBe(500);
    expect(res.body.error).toBe('Server misconfiguration: API_KEY is not set');
    expect(logError).toHaveBeenCalled();
    expect(verifyJwtMock).not.toHaveBeenCalled();
  });

  it('treats a blank API_KEY as unset when Better Auth is unconfigured', async () => {
    process.env.API_KEY = '';
    delete process.env.BETTER_AUTH_URL;

    const res = await app.get('/api/news');

    expect(res.status).toBe(500);
    expect(res.body.error).toBe('Server misconfiguration: API_KEY is not set');
  });
});

describe('public endpoints', () => {
  it('stays open without credentials even when nothing is configured', async () => {
    delete process.env.API_KEY;
    delete process.env.BETTER_AUTH_URL;

    const res = await app.get('/api/health');

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
  });

  it('reports the accepted credential types on GET /', async () => {
    const res = await app.get('/');

    expect(res.status).toBe(200);
    expect(res.body.auth).toContain('static API key');
    expect(res.body.auth).toContain('Better Auth JWT');
  });
});

describe('documentation', () => {
  it('documents both credential types on the security scheme and the news operations', async () => {
    const { swaggerSpec } = await import('../config/swagger.js');
    const spec = swaggerSpec as {
      components?: { securitySchemes?: Record<string, { description?: string }> };
      paths?: Record<string, { get?: { description?: string } }>;
    };

    expect(spec.components?.securitySchemes?.bearerAuth?.description).toContain('Better Auth JWT');
    for (const path of ['/api/news', '/v1/news']) {
      expect(spec.paths?.[path]?.get?.description).toContain('Better Auth JWT');
    }
  });
});

describe('verifySessionToken (jose boundary)', () => {
  it('passes the token, JWKS and issuer/audience to jose', async () => {
    process.env.BETTER_AUTH_URL = 'https://auth.example.test/';

    const claims = await verifySessionToken(VALID_JWT);

    expect(claims.sub).toBe('ba_user_2abc');
    expect(verifyJwtMock).toHaveBeenCalledWith(VALID_JWT, 'test-jwks', {
      issuer: 'https://auth.example.test',
      audience: 'https://auth.example.test',
    });
  });

  it('refuses to verify when BETTER_AUTH_URL is missing', async () => {
    delete process.env.BETTER_AUTH_URL;

    await expect(verifySessionToken(VALID_JWT)).rejects.toThrow('BETTER_AUTH_URL is not configured');
    expect(verifyJwtMock).not.toHaveBeenCalled();
  });

  it('defaults to the current production origin when BETTER_AUTH_URL is missing', async () => {
    const originalNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    delete process.env.BETTER_AUTH_URL;
    try {
      await verifySessionToken(VALID_JWT);
      expect(verifyJwtMock).toHaveBeenCalledWith(VALID_JWT, 'test-jwks', {
        issuer: DEFAULT_PRODUCTION_BETTER_AUTH_URL,
        audience: DEFAULT_PRODUCTION_BETTER_AUTH_URL,
      });
    } finally {
      process.env.NODE_ENV = originalNodeEnv;
    }
  });

  it('builds the JWKS URL from the base URL and honours an explicit override', () => {
    expect(betterAuthJwksUrl('https://auth.example.test', undefined)).toBe('https://auth.example.test/api/auth/jwks');
    expect(betterAuthJwksUrl('https://auth.example.test', '  https://keys.example.test/jwks  ')).toBe(
      'https://keys.example.test/jwks',
    );
  });
});
