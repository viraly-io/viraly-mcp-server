import { timingSafeEqual } from 'node:crypto';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import cors from 'cors';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { pinoHttp } from 'pino-http';
import type { Logger } from 'pino';

import { type AuthenticatedRequest, bearerAuthMiddleware } from '../auth/middleware.js';
import { runWithTokenContext, type TokenContext } from '../auth/token-context.js';
import type { ServerConfig } from '../config.js';
import { authFailureCounter, registry as metricsRegistry } from '../observability/metrics.js';
import { registerAllTools } from '../tools/registry.js';

/**
 * Streamable HTTP transport for hosted MCP clients (Claude.ai connectors,
 * ChatGPT, Cursor remote MCP).
 *
 * Endpoints:
 *   GET  /health   — liveness, no auth
 *   GET  /metrics  — Prometheus exposition. Auth is optional via
 *                    MCP_METRICS_TOKEN; when unset, gate at the network
 *                    layer (WAF / SG).
 *   GET  /.well-known/oauth-protected-resource — RFC 9728 metadata, no auth
 *   POST /mcp      : MCP JSON-RPC, requires Bearer vat_*. The body is read only after
 *                    the bearer check, and at most MCP_BODY_LIMIT_BYTES (1 MiB).
 *   GET  /mcp      : 405. See the note on the route below.
 *   DELETE /mcp    — session termination
 */
export function createHttpApp(config: ServerConfig, logger: Logger): Express {
  const app = express();

  app.use(normalizeRawHeaders);

  // ── Origin lock ────────────────────────────────────────────────────
  //
  // A Lambda Function URL is publicly reachable at its own
  // `*.lambda-url.*.on.aws` hostname, which bypasses the CDN entirely. That
  // matters because every edge-layer control lives there: the path allowlist
  // that keeps scanner traffic away from this function, and anything added
  // later. Authentication is unaffected either way (it is bearer validation
  // in this process and upstream), so this is not an auth boundary. It exists
  // so the edge controls cannot simply be stepped around by anyone who learns
  // the origin hostname.
  //
  // The CDN injects this header on every origin request. Note it is
  // deliberately NOT `Authorization`: that header belongs to the caller's MCP
  // token, which is exactly why Origin Access Control is unusable here.
  //
  // Unset means no check, which is correct for stdio, local dev, and
  // self-hosted deployments with no CDN in front.
  if (config.edgeToken) {
    const expectedEdgeToken = config.edgeToken;
    app.use((req, res, next) => {
      const presented = req.header(EDGE_TOKEN_HEADER) ?? '';
      if (timingSafeStringEquals(presented, expectedEdgeToken)) {
        next();
        return;
      }

      // Deliberately NOT logged, and deliberately before pino-http.
      //
      // There is nothing actionable in knowing someone reached the origin
      // hostname: the request is refused either way, and the protection does
      // not depend on noticing it. Logging it was measurably the most
      // expensive part of a rejection, 274 bytes of line plus ~250 bytes of
      // platform records, which came to roughly 57% of the total cost per
      // rejected request against 4% for the compute. Paying the majority of a
      // request's cost for a signal nobody acts on is the wrong trade, and it
      // scales with exactly the flood it would be reporting on.
      //
      // Rejections remain visible in aggregate: invocation count without
      // matching application log lines is the signature, and CloudFront
      // request counts show the legitimate half separately.
      //
      // The response is indistinguishable from the catch-all, so a prober
      // learns nothing about whether the path exists or why it was refused.
      res.status(404).json({ error: 'not_found' });
    });
  }

  app.use(
    pinoHttp({
      logger,
      // 401s are ~99% of inbound traffic (unauthenticated clients probing /mcp
      // and stuck auth-retry loops). They carry no diagnostic value, since the
      // response itself is the whole story, and at flood volume they dominate
      // CloudWatch ingestion cost. Everything else still logs normally.
      customLogLevel: (_req, res, err) => {
        if (err) return 'error';
        if (res.statusCode === 401) return 'silent';
        if (res.statusCode >= 500) return 'error';
        if (res.statusCode >= 400) return 'warn';
        return 'info';
      },
    }),
  );

  // No app-wide body parser. The only route that takes a body is POST /mcp, and it parses its body itself, AFTER the
  // bearer check (see `parseMcpBody` below). Every other route never reads one.

  if (config.corsAllowedOrigins.length > 0) {
    app.use(
      cors({
        origin: config.corsAllowedOrigins,
        credentials: true,
        methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
        allowedHeaders: ['Authorization', 'Content-Type', 'Mcp-Session-Id'],
        exposedHeaders: ['Mcp-Session-Id'],
      }),
    );
  }

  // ── Health & readiness ─────────────────────────────────────────────
  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', service: 'viraly-mcp-server' });
  });

  // ── Prometheus metrics ─────────────────────────────────────────────
  // Registered ONLY when MCP_METRICS_TOKEN is set, and then always gated by a
  // constant-time Bearer comparison.
  //
  // It used to register unconditionally and fall back to "open, rely on
  // network-layer protection (WAF / SG)". No deployment ever had that
  // protection: App Runner has no private networking, and behind CloudFront
  // the endpoint is reachable at https://<public-domain>/metrics. An
  // unset token therefore meant tool-call rates, auth-failure counts and full
  // process metrics were served to anyone who asked. Requiring the token to
  // exist before the route exists at all fails closed instead.
  //
  // Note the counters are per-process, so on Lambda a scrape reflects one
  // arbitrary execution environment. Leave the token unset there.
  if (config.metricsAuthToken) {
    const expectedMetricsAuth = `Bearer ${config.metricsAuthToken}`;
    app.get('/metrics', async (req, res) => {
      const header = req.header('authorization') ?? '';
      if (!timingSafeStringEquals(header, expectedMetricsAuth)) {
        res.status(401).json({ error: 'unauthorized' });
        return;
      }
      res.set('Content-Type', metricsRegistry.contentType);
      res.send(await metricsRegistry.metrics());
    });
  }

  // ── RFC 9728 — OAuth Protected Resource Metadata ───────────────────
  app.get('/.well-known/oauth-protected-resource', (_req, res) => {
    res.json({
      resource: config.publicOrigin,
      authorization_servers: [config.oauthIssuer],
      scopes_supported: VIRALY_SCOPES,
      bearer_methods_supported: ['header'],
      resource_documentation: 'https://viraly.io/docs',
    });
  });

  // ── MCP endpoint ───────────────────────────────────────────────────
  // We use a per-request transport instance, which is the simplest pattern
  // for stateless deployments behind a load balancer. Streamable HTTP
  // handles its own session tracking via Mcp-Session-Id headers.
  const auth = bearerAuthMiddleware(config);

  const handleMcpRequest = (req: Request, res: Response): void => {
    const accessToken = (req as AuthenticatedRequest).accessToken;
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined, // stateless: let the MCP SDK manage it
      enableJsonResponse: true,
      // Defence in depth: the parser below always hands the transport a parsed body, so this bound is not normally
      // reached. It keeps the transport's own limit at ours should that ever change (package.json allows any 1.x SDK).
      maxRequestBodySize: MCP_BODY_LIMIT_BYTES,
    });

    const mcpServer = createMcpServer();

    // Plumb the request token through async-local-storage so tool handlers
    // can pick it up without explicit parameter passing.
    // A tool call the API refused for this token (revoked or expired) answers 401 with the challenge instead of a
    // tool error under 200, so the host runs its sign-in again (close audit MCP-18). The JSON response is written once,
    // at the end, so its status can still change here.
    const context: TokenContext = { accessToken };
    const writeHead = res.writeHead.bind(res) as (...args: unknown[]) => Response;
    (res as unknown as { writeHead: (...args: unknown[]) => Response }).writeHead = (status: unknown, ...rest: unknown[]) => {
      if (context.authRejected && status === 200) {
        authFailureCounter.inc({ reason: 'upstream_rejected' });
        res.setHeader(
          'WWW-Authenticate',
          `Bearer resource_metadata="${config.publicOrigin}/.well-known/oauth-protected-resource", error="invalid_token", error_description="The access token was revoked or has expired"`,
        );
        return writeHead(401, ...rest);
      }
      return writeHead(status, ...rest);
    };

    runWithTokenContext(context, async () => {
      try {
        await mcpServer.connect(transport);
        await transport.handleRequest(req, res, req.body);
      } catch (err) {
        logger.error({ err }, 'MCP transport error');
        if (!res.headersSent) {
          res.status(500).json({ error: 'internal_error' });
        }
      }
    });
  };

  // The body is parsed only after the bearer check, so a request without a token-shaped bearer gets the 401 challenge
  // without its body being read, copied or parsed. It used to be an app-wide 4 MB parser ahead of every route, which
  // let anyone make each invocation parse up to 4 MB of JSON before being refused.
  //
  // The check is on the token's SHAPE (`vat_` and URL-safe characters, see bearerAuthMiddleware), not its validity:
  // validating it would cost an upstream call per request, and the API checks it on every tool call anyway. So a
  // forged token of the right shape still reaches this parser. Against a deliberate attacker the gain is therefore
  // the cap going from 4 MB to 1 MiB; what is refused unread is every request that does not even look like a token
  // (the probing and stuck retry loops that make up most anonymous traffic).
  //
  // On Lambda the Function URL has already received the body by the time this code runs (it arrives inside the event,
  // up to Lambda's 6 MB payload limit), so what this saves there is the copy into a stream, the decode, the JSON parse
  // and everything after it. On a container it also means the bytes are discarded instead of buffered.
  //
  // DELETE /mcp is not given a parser: in stateless mode the transport answers it without reading a body. POST always
  // runs the parser, so the transport is always handed a parsed body and never reads the stream itself (where only
  // its own bound, `maxRequestBodySize` above, would apply).
  const parseMcpBody = express.json({ limit: MCP_BODY_LIMIT_BYTES });

  app.post('/mcp', auth, parseMcpBody, handleMcpRequest);
  app.delete('/mcp', auth, handleMcpRequest);

  // GET /mcp is the Streamable HTTP "standalone SSE stream", used only for
  // SERVER-INITIATED messages. This server never sends any: no tool emits
  // notifications or progress, so every response is a direct reply to a POST.
  //
  // Routing GET to the transport would open a stream that never closes (it
  // does; verified: 200 text/event-stream, held open indefinitely). That is
  // fine on a long-lived container and fatal on Lambda, where it pins an
  // invocation until the platform kills it.
  //
  // Returning 405 is what the MCP spec prescribes for servers that do not
  // offer the stream, and clients handle it: the SDK only attempts the GET
  // after a 202 on notifications/initialized, then treats 405 as "no stream".
  //
  // This is exactly why `registerAllTools` declares `tools.listChanged: false`.
  // The two have to stay consistent: no stream here means no way to deliver
  // `notifications/tools/list_changed`, so promising it in the capabilities
  // would be a contract we cannot honour. If this ever starts offering the
  // stream, revisit that declaration.
  app.get('/mcp', auth, (_req, res) => {
    res
      .status(405)
      .set('Allow', 'POST, DELETE')
      .json({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Method Not Allowed: this server does not offer an SSE stream' },
        id: null,
      });
  });

  // ── 404 fallback ───────────────────────────────────────────────────
  app.use((_req, res) => {
    res.status(404).json({ error: 'not_found' });
  });

  // ── Body parser errors ─────────────────────────────────────────────
  // Only a POST /mcp with a token-shaped bearer reaches the parser, so only it can land here. Express's default handler would
  // answer an HTML page (with a stack trace outside production); an MCP client expects a JSON-RPC error.
  app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    const parserError = asBodyParserError(err);
    if (!parserError || res.headersSent) {
      next(err);
      return;
    }
    const tooLarge = parserError.type === 'entity.too.large';
    const notJson = parserError.type === 'entity.parse.failed';
    res.status(parserError.status).json({
      jsonrpc: '2.0',
      error: {
        // -32000 for a body too large, as the SDK transport answers its own 413, so a client sees one code whichever
        // layer refuses it; -32700 is JSON-RPC's parse error; -32600 its invalid request.
        code: tooLarge ? -32000 : notJson ? -32700 : -32600,
        message: tooLarge
          ? `Request body is larger than the ${formatBytes(MCP_BODY_LIMIT_BYTES)} limit`
          : notJson
            ? 'Parse error: the request body is not valid JSON'
            : 'Invalid request body',
      },
      id: null,
    });
  });

  return app;
}

/**
 * Largest POST /mcp body accepted, 1 MiB.
 *
 * Why this value: every tool call is forwarded to the Viraly API, whose nginx and Kestrel refuse any body over 1 MiB
 * (viraly-api fix 06, 2026-12-09), so a larger call could never succeed anyway; this refuses it before the work
 * instead of after. Measured over the 90 days of production logs to 2026-12-09 (123,086 authenticated POST /mcp
 * requests; 401s are not logged): p50 300 bytes, p99 1.7 KB, p99.9 21.5 KB, largest organic request about 23.5 KB.
 * Every body above 30 KB in that window was one of our own probe scripts. 1 MiB is over 40 times the largest real
 * request.
 *
 * It applies to every request with a token-shaped bearer, forged or not: the check before the parser is on the
 * token's shape only (see the note on `parseMcpBody`).
 */
export const MCP_BODY_LIMIT_BYTES = 1024 * 1024;

/** `1048576` as "1 MiB", `1536` as "1.5 KiB": the limit as the error message states it. */
function formatBytes(bytes: number): string {
  const units = ['bytes', 'KiB', 'MiB', 'GiB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${Number(value.toFixed(2))} ${units[unit]}`;
}

/** The fields body-parser puts on the errors it raises (http-errors with a `type`), when `err` is one of them. */
function asBodyParserError(err: unknown): { type: string; status: number } | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  const { type, status } = err as { type?: unknown; status?: unknown };
  if (typeof type !== 'string' || typeof status !== 'number' || status < 400 || status > 499) return undefined;
  return { type, status };
}

/**
 * Header the CDN injects to prove a request came through it. Kept out of
 * `Authorization` on purpose: that header carries the caller's MCP token.
 */
const EDGE_TOKEN_HEADER = 'x-viraly-edge-token';

/**
 * Rebuild `req.rawHeaders` from `req.headers` when a driver did not supply it.
 *
 * The MCP SDK's Node transport is a thin wrapper that converts the Node request
 * into a web-standard `Request` using `@hono/node-server`, and that conversion
 * reads `incoming.rawHeaders`, the flat `[key, value, key, value]` array, NOT
 * `incoming.headers`.
 *
 * A real `http.Server` always populates both, so this is a no-op in the
 * container and stdio paths. Serverless adapters synthesize a request object
 * from an event payload and generally populate only `headers`, leaving
 * `rawHeaders` empty. The SDK then sees NO headers at all and rejects every
 * POST /mcp with 406 "Client must accept both application/json and
 * text/event-stream", no matter what the client actually sent.
 *
 * The failure is quiet and easy to misread: /health, the discovery document,
 * and the 401 challenge all keep working, because those read `req.headers`
 * through Express. Only the MCP endpoint itself breaks.
 */
function normalizeRawHeaders(req: Request, _res: Response, next: NextFunction): void {
  if (Array.isArray(req.rawHeaders) && req.rawHeaders.length > 0) {
    next();
    return;
  }

  const flat: string[] = [];
  for (const [key, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) {
      for (const item of value) flat.push(key, item);
    } else if (value !== undefined) {
      flat.push(key, String(value));
    }
  }
  req.rawHeaders = flat;
  next();
}

/**
 * Create a fresh MCP server instance per request. Tools are registered
 * from the global registry; the registry is populated at module load.
 */
function createMcpServer(): McpServer {
  const server = new McpServer({
    name: 'viraly',
    version: '0.2.0',
  });
  registerAllTools(server);
  return server;
}

/**
 * Constant-time string equality. Returns false for length mismatches without
 * leaking the difference via timing.
 */
function timingSafeStringEquals(a: string, b: string): boolean {
  // Pad the shorter string so the lengths match — the timingSafeEqual call
  // itself doesn't tolerate length mismatches but we still want a constant-
  // time comparison even when an attacker probes with shorter strings.
  const maxLen = Math.max(a.length, b.length);
  const aBuf = Buffer.alloc(maxLen);
  const bBuf = Buffer.alloc(maxLen);
  aBuf.write(a);
  bBuf.write(b);
  return timingSafeEqual(aBuf, bBuf) && a.length === b.length;
}

/**
 * Scopes the resource is willing to accept: the API's `ApiPermissions.All`
 * (Viraly.Infrastructure.Constants), which its discovery publishes as
 * `scopes_supported`, in catalog names (viraly-api CB01-04: bio:* and links:*;
 * the API still accepts the old names biolinks:* and url_shortener:*).
 * scripts/e2e-verify.mjs compares the two (close audit MCP-13).
 */
const VIRALY_SCOPES = [
  'posts:read',
  'posts:write',
  'channels:read',
  'channels:write',
  'analytics:read',
  'bio:read',
  'bio:write',
  'media:read',
  'media:write',
  'social_sets:read',
  'social_sets:write',
  'categories:read',
  'categories:write',
  'hashtags:read',
  'hashtags:write',
  'ideas:read',
  'ideas:write',
  'feeds:read',
  'feeds:write',
  'links:read',
  'links:write',
  'subscribers:read',
  'subscribers:export',
  'workspace:read',
  'posts:publish',
  // comment_rules:read and comment_rules:write are not advertised while comment rules are off (viraly-api owner
  // decision D57, 2026-11-29): the API's discovery leaves them out too, and its tool list has no comment rule tool.
  // A token that holds them keeps them. Add them back with the launch.
];
