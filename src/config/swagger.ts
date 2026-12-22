import { existsSync } from 'node:fs';
import path from 'node:path';
import swaggerJsdoc from 'swagger-jsdoc';

/**
 * Shared description of the credentials every protected route accepts: the
 * static `API_KEY` bearer token the Salone Daily app sends today, or — when
 * `BETTER_AUTH_URL` is configured — a Better Auth JWT on the same header.
 */
export const AUTH_DESCRIPTION =
  'Static API key (API_KEY), or a Better Auth JWT when BETTER_AUTH_URL is configured — either as `Authorization: Bearer <token>`.';

/**
 * Where swagger-jsdoc should read operation JSDoc from.
 *
 * In development and tests the TypeScript sources are present; the production
 * image ships only the compiled `dist/` output, so the spec would silently be
 * empty there unless it falls back to the emitted JavaScript (tsc preserves the
 * JSDoc comments). `existsSync` makes the choice deterministic at startup.
 *
 * Glob strings are forward-slashed so the same pattern works on Windows and on
 * the Linux production image.
 */
export function resolveApiGlobs(baseDir: string = process.cwd()): string[] {
  const toGlob = (dir: string, extension: 'ts' | 'js') => `${dir.split(path.sep).join('/')}/*.${extension}`;
  const srcRoutes = path.join(baseDir, 'src', 'routes');
  if (existsSync(srcRoutes)) return [toGlob(srcRoutes, 'ts')];
  return [toGlob(path.join(baseDir, 'dist', 'routes'), 'js')];
}

const options: swaggerJsdoc.Options = {
  definition: {
    openapi: '3.0.0',
    info: {
      title: 'Sierra Leone News API',
      version: '1.0.0',
      description: 'Aggregated news articles from Sierra Leone news outlets',
    },
    servers: [
      { url: 'http://localhost:3000', description: 'Local' },
      { url: 'https://sl-news-api.onrender.com', description: 'Production' },
    ],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          description: AUTH_DESCRIPTION,
        },
      },
    },
  },
  apis: resolveApiGlobs(),
};

export const swaggerSpec = swaggerJsdoc(options);

// The two business endpoints carry their own prose in route JSDoc, and the
// route files are outside this change's write scope, so the auth note is
// appended to their operation descriptions here instead. Payload contracts are
// untouched — this only adds documentation.
const AUTH_NOTE = `Authentication: ${AUTH_DESCRIPTION}`;
type OperationDocs = {
  description?: string;
  summary?: string;
  security?: Array<Record<string, string[]>>;
  responses?: Record<string, unknown>;
};
const specPaths = (swaggerSpec as { paths?: Record<string, { get?: OperationDocs }> }).paths ?? {};

for (const path of ['/api/news', '/v1/news']) {
  const operation = specPaths[path]?.get;
  if (!operation) continue;
  operation.description = operation.description ? `${operation.description}\n\n${AUTH_NOTE}` : AUTH_NOTE;
}

// Public read-only aliases of the v1 feeds (no credential required). They are
// cloned from the authenticated operations so payload schemas stay in sync,
// with `security: []` overriding the source operation's bearerAuth requirement
// and the auth-only error responses removed. The routers are mounted without
// auth middleware at these paths, so any Authorization header is ignored.
const PUBLIC_FEEDS = [
  {
    publicPath: '/v1/public/news',
    sourcePath: '/v1/news',
    summary: 'List news articles (public read-only feed)',
    description:
      'Public read-only feed — no credential required. Same summary-only article contract and query parameters ' +
      'as /v1/news; the global rate limiter applies and any Authorization header is ignored.',
  },
  {
    publicPath: '/v1/public/videos',
    sourcePath: '/v1/videos',
    summary: 'List news videos (public read-only feed)',
    description:
      'Public read-only feed — no credential required. Same video metadata and playback URL contract and query ' +
      'parameters as /v1/videos; the global rate limiter applies and any Authorization header is ignored.',
  },
] as const;

for (const { publicPath, sourcePath, summary, description } of PUBLIC_FEEDS) {
  const source = specPaths[sourcePath]?.get;
  if (!source) continue;
  const publicGet = structuredClone(source);
  publicGet.summary = summary;
  publicGet.description = description;
  publicGet.security = [];
  if (publicGet.responses) {
    delete publicGet.responses['401'];
    delete publicGet.responses['403'];
  }
  specPaths[publicPath] = { get: publicGet };
}

// `/v1/stats` mounts the same router as `/api/stats`, but a `v1:read`
// credential gets a sanitized projection and is refused on the operator
// sub-routes. Document the public view rather than the internal payload.
const internalStats = specPaths['/api/stats']?.get;
if (internalStats) {
  const publicStats = structuredClone(internalStats);
  publicStats.summary = 'Public content metrics and freshness';
  publicStats.description =
    'Sanitized projection for v1:read: content totals, latest timestamps and freshness. ' +
    'Runtime metrics, ingestion history, image-backfill state and per-source counters are internal-only ' +
    '(/api/stats with internal:read). The /sources and /image-backfill/ack sub-routes answer 403 without internal:read.';
  specPaths['/v1/stats'] = { get: publicStats };
}
