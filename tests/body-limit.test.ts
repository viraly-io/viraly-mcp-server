import { pino } from 'pino';
import serverlessHttp from 'serverless-http';
import { beforeEach, describe, expect, it } from 'vitest';

import { setConfig } from '../src/api/client-factory.js';
import type { ServerConfig } from '../src/config.js';
import { createHttpApp, MCP_BODY_LIMIT_BYTES } from '../src/transport/http.js';

/**
 * Security program 2026-12-09: the bearer check (on the token's shape) runs before any request body is read or
 * parsed, anonymous routes take no body at all, and a body behind a token-shaped bearer is capped at the API's own
 * 1 MiB.
 *
 * Several tests send a body that is NOT valid JSON. Had the JSON parser run on it, the answer would be its 400; a 401
 * (or the 404 of a route that takes no body) is only possible when the body was never parsed.
 */

const config: ServerConfig = {
  transport: 'http',
  port: 8080,
  publicOrigin: 'https://mcp.test.viraly.io',
  viralyApiOrigin: 'https://api.test.viraly.io',
  oauthIssuer: 'https://api.test.viraly.io',
  corsAllowedOrigins: [],
  logLevel: 'silent',
  metricsAuthToken: undefined,
};

const CHALLENGE =
  'Bearer resource_metadata="https://mcp.test.viraly.io/.well-known/oauth-protected-resource", ' +
  'error="invalid_request", error_description="Missing Authorization header"';

const MCP_HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
const AUTH = { Authorization: 'Bearer vat_test' };

interface Answer {
  status: number;
  challenge: string | null;
  contentType: string | null;
  text: string;
}

async function send(path: string, init: { method?: string; headers?: Record<string, string>; body?: string }): Promise<Answer> {
  const app = createHttpApp(config, pino({ level: 'silent' }));
  return await new Promise((resolve, reject) => {
    // Bound to 127.0.0.1, the address fetched below. Listening on the default `::` can be handed a port another
    // process already holds on 127.0.0.1, and the request then reaches that process instead.
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close();
        reject(new Error('No port'));
        return;
      }
      fetch(`http://127.0.0.1:${addr.port}${path}`, { method: init.method ?? 'POST', headers: init.headers, body: init.body })
        .then(async (res) => {
          const text = await res.text();
          server.close();
          resolve({
            status: res.status,
            challenge: res.headers.get('www-authenticate'),
            contentType: res.headers.get('content-type'),
            text,
          });
        })
        .catch((err) => {
          server.close();
          reject(err);
        });
    });
  });
}

/** A JSON-RPC initialize request padded with a string so the whole body is exactly `bytes` long. */
function initializeOfSize(bytes: number): string {
  const shell = (pad: string) =>
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'body-limit-test', version: '0.0.0' },
        _pad: pad,
      },
    });
  const body = shell('x'.repeat(bytes - shell('').length));
  expect(Buffer.byteLength(body)).toBe(bytes);
  return body;
}

const NOT_JSON = '{"jsonrpc": "2.0", this is not json';

describe('request bodies (security program 2026-12-09)', () => {
  beforeEach(() => setConfig(config));

  it('caps an authenticated body at the API limit of 1 MiB', () => {
    expect(MCP_BODY_LIMIT_BYTES).toBe(1024 * 1024);
  });

  describe('anonymous POST /mcp is refused before its body is read', () => {
    it('answers 401 with the challenge, not a parse error, to a body that is not JSON', async () => {
      const answer = await send('/mcp', { headers: MCP_HEADERS, body: NOT_JSON });
      expect(answer.status).toBe(401);
      expect(answer.challenge).toBe(CHALLENGE);
      expect(JSON.parse(answer.text)).toEqual({ error: 'invalid_request', error_description: 'Missing Authorization header' });
    });

    it('answers 401, not 413, to a 5 MiB body', async () => {
      const answer = await send('/mcp', { headers: MCP_HEADERS, body: initializeOfSize(5 * 1024 * 1024) });
      expect(answer.status).toBe(401);
      expect(answer.challenge).toBe(CHALLENGE);
    });

    it('answers 401 to a malformed token with a body that is not JSON', async () => {
      const answer = await send('/mcp', { headers: { ...MCP_HEADERS, Authorization: 'Bearer nope' }, body: NOT_JSON });
      expect(answer.status).toBe(401);
      expect(answer.challenge).toContain('resource_metadata="https://mcp.test.viraly.io/.well-known/oauth-protected-resource"');
    });

    it('answers 401 through the Lambda handler too (the production path)', async () => {
      const app = createHttpApp(config, pino({ level: 'silent' }));
      const handler = serverlessHttp(app) as unknown as (event: unknown, context: unknown) => Promise<{
        statusCode: number;
        headers: Record<string, string>;
      }>;
      const body = '['.repeat(2 * 1024 * 1024);
      const result = await handler(
        {
          version: '2.0',
          routeKey: '$default',
          rawPath: '/mcp',
          rawQueryString: '',
          headers: { host: 'mcp.test.viraly.io', 'content-type': 'application/json', accept: MCP_HEADERS.Accept },
          requestContext: { http: { method: 'POST', path: '/mcp', protocol: 'HTTP/1.1', sourceIp: '203.0.113.9' } },
          body,
          isBase64Encoded: false,
        },
        { awsRequestId: 'body-limit-test', getRemainingTimeInMillis: () => 30000 },
      );
      expect(result.statusCode).toBe(401);
      expect(result.headers['www-authenticate']).toBe(CHALLENGE);
    });
  });

  describe('a forged token of the right shape', () => {
    // The check before the parser is on the token's shape, not its validity (validating would cost an upstream call
    // per request). A forged `vat_` token therefore reaches the parser: what bounds it is the 1 MiB cap, refused on
    // the declared size before the body is parsed (a parse would answer 400 to this body, which is not JSON).
    it('gets the JSON 413 for a body over 1 MiB, not a parse', async () => {
      const answer = await send('/mcp', {
        headers: { ...MCP_HEADERS, Authorization: 'Bearer vat_forgedButWellShaped_0123456789' },
        body: '['.repeat(MCP_BODY_LIMIT_BYTES + 1),
      });
      expect(answer.status).toBe(413);
      expect(answer.contentType).toContain('application/json');
      expect(JSON.parse(answer.text)).toEqual({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Request body is larger than the 1 MiB limit' },
        id: null,
      });
    });
  });

  describe('anonymous routes take no body', () => {
    it.each(['/health', '/.well-known/oauth-protected-resource', '/anything-else'])(
      'never parses a body sent to %s',
      async (path) => {
        const answer = await send(path, { headers: MCP_HEADERS, body: NOT_JSON });
        expect(answer.status).toBe(404);
        expect(JSON.parse(answer.text)).toEqual({ error: 'not_found' });
      },
    );

    it('still serves the discovery document', async () => {
      const answer = await send('/.well-known/oauth-protected-resource', { method: 'GET' });
      expect(answer.status).toBe(200);
      expect(JSON.parse(answer.text)).toMatchObject({
        resource: 'https://mcp.test.viraly.io',
        authorization_servers: ['https://api.test.viraly.io'],
        bearer_methods_supported: ['header'],
      });
    });
  });

  describe('authenticated POST /mcp', () => {
    it('answers a normal initialize', async () => {
      const answer = await send('/mcp', { headers: { ...MCP_HEADERS, ...AUTH }, body: initializeOfSize(400) });
      expect(answer.status).toBe(200);
      expect(JSON.parse(answer.text)).toMatchObject({ jsonrpc: '2.0', id: 1, result: { serverInfo: { name: 'viraly' } } });
    });

    it('accepts a body of exactly 1 MiB', async () => {
      const answer = await send('/mcp', { headers: { ...MCP_HEADERS, ...AUTH }, body: initializeOfSize(MCP_BODY_LIMIT_BYTES) });
      expect(answer.status).toBe(200);
      expect(JSON.parse(answer.text)).toMatchObject({ id: 1, result: { serverInfo: { name: 'viraly' } } });
    });

    it('refuses a body one byte over 1 MiB with 413 and a JSON-RPC error', async () => {
      const answer = await send('/mcp', {
        headers: { ...MCP_HEADERS, ...AUTH },
        body: initializeOfSize(MCP_BODY_LIMIT_BYTES + 1),
      });
      expect(answer.status).toBe(413);
      expect(answer.contentType).toContain('application/json');
      expect(JSON.parse(answer.text)).toEqual({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Request body is larger than the 1 MiB limit' },
        id: null,
      });
    });

    it('answers a body that is not JSON with a JSON-RPC parse error', async () => {
      const answer = await send('/mcp', { headers: { ...MCP_HEADERS, ...AUTH }, body: NOT_JSON });
      expect(answer.status).toBe(400);
      expect(answer.contentType).toContain('application/json');
      expect(JSON.parse(answer.text)).toEqual({
        jsonrpc: '2.0',
        error: { code: -32700, message: 'Parse error: the request body is not valid JSON' },
        id: null,
      });
    });
  });
});
