import { PassThrough } from 'node:stream';

import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setConfig } from '../src/api/client-factory.js';
import { ViralyClient } from '../src/api/viraly-client.js';
import type { ServerConfig } from '../src/config.js';
import { startStdioTransport } from '../src/transport/stdio.js';

/**
 * The stdio transport end to end, with the real MCP SDK on in-memory streams and the Viraly API answered by a stub.
 * The SDK hands each message to the server from a stdin 'data' listener, which does not run inside the token context
 * set around connect(): a tools/list then failed with "Token context unavailable" (local `npx @viraly/mcp` use).
 */

const logger = pino({ level: 'silent' });

function lineReader(stream: PassThrough) {
  const messages: Array<{ id?: number; result?: unknown; error?: { message: string } }> = [];
  let buffered = '';
  stream.on('data', (chunk: Buffer) => {
    buffered += chunk.toString('utf8');
    let newline: number;
    while ((newline = buffered.indexOf('\n')) >= 0) {
      messages.push(JSON.parse(buffered.slice(0, newline)));
      buffered = buffered.slice(newline + 1);
    }
  });
  return async (id: number) => {
    for (let i = 0; i < 200; i++) {
      const found = messages.find((m) => m.id === id);
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`no answer to request ${id}`);
  };
}

describe('stdio transport', () => {
  beforeEach(() => {
    setConfig({ viralyApiOrigin: 'https://api.test' } as ServerConfig);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.VIRALY_ACCESS_TOKEN;
  });

  it('answers tools/list with the registry, calling the API with the stdio token', async () => {
    const tokens: string[] = [];
    vi.spyOn(ViralyClient.prototype, 'call').mockImplementation(async function (
      this: ViralyClient,
    ) {
      tokens.push((this as unknown as { accessToken: string }).accessToken);
      return {
        tools: [
          {
            name: 'list_posts',
            description: 'Posts of a social set.',
            module: 'posts',
            scope: 'posts:read',
            risk: 'Read',
            inputSchema: { type: 'object', properties: {} },
            annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
          },
        ],
      } as never;
    });
    process.env.VIRALY_ACCESS_TOKEN = 'vat_stdiotoken';
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const answer = lineReader(stdout);

    await startStdioTransport(logger, { stdin, stdout });
    // Written after start, as a client's messages arrive: from stdin, outside any async context of the server's.
    stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } } })}\n`,
    );
    expect((await answer(1)).error).toBeUndefined();
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);

    const listed = await answer(2);
    expect(listed.error).toBeUndefined();
    expect((listed.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name)).toEqual([
      'list_posts',
    ]);
    expect(tokens).toEqual(['vat_stdiotoken']);
    stdin.end();
  });
});
