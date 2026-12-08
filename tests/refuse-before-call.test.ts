import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setConfig } from '../src/api/client-factory.js';
import { ViralyClient } from '../src/api/viraly-client.js';
import { runWithTokenContext } from '../src/auth/token-context.js';
import type { ServerConfig } from '../src/config.js';
import { refuseBeforeCall, registerAllTools } from '../src/tools/registry.js';

/**
 * A tools/call name becomes a path segment of the API request, and
 * its arguments go to the API as they are. A name outside the registry's shape (`..`, `/`, upper case) and an argument
 * holding a NUL or an unpaired surrogate are refused here, before any request. A real client talks to the real handler
 * over an in-memory transport; the API is a stub that records every request.
 */

type Call = { method: string; path: string; body?: unknown };

async function callTool(name: string, args: unknown) {
  const calls: Call[] = [];
  vi.spyOn(ViralyClient.prototype, 'call').mockImplementation(async (options) => {
    calls.push(options as Call);
    return { data: { ok: true }, summary: 'done', externalContent: false } as never;
  });
  const server = new McpServer({ name: 'viraly-test', version: '0.0.0' });
  registerAllTools(server);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  await client.connect(clientSide);
  const result = await runWithTokenContext({ accessToken: 'vat_test' }, () =>
    client.callTool({ name, arguments: args as Record<string, unknown> }),
  );
  return { result, calls };
}

const text = (result: Awaited<ReturnType<typeof callTool>>['result']) =>
  (result.content as Array<{ type: string; text: string }>)[0]!.text;

describe('calls refused before the API', () => {
  beforeEach(() => setConfig({ viralyApiOrigin: 'https://api.test' } as ServerConfig));
  afterEach(() => vi.restoreAllMocks());

  it.each(['..', '../tenants', 'list_posts/../x', 'List_Posts', 'list-posts', 'list posts', '', 'a'.repeat(129)])(
    'refuses the tool name %j without a request',
    async (name) => {
      const { result, calls } = await callTool(name, {});
      expect(result.isError).toBe(true);
      expect(text(result)).toContain('no Viraly tool with that name');
      expect(calls).toEqual([]);
    },
  );

  it.each([
    ['a NUL in a value', { caption: 'a\u0000b' }, 'arguments.caption'],
    ['an unpaired high surrogate', { caption: 'a\ud83db' }, 'arguments.caption'],
    ['an unpaired low surrogate', { caption: '\ude00' }, 'arguments.caption'],
    ['a NUL in a nested array', { posts: [{ title: 'ok' }, { title: 'x\u0000' }] }, 'arguments.posts[1].title'],
    ['a NUL in a key', { ['k\u0000']: 'v' }, 'arguments (a key)'],
  ])('refuses %s without a request', async (_label, args, path) => {
    const { result, calls } = await callTool('generate_caption', args);
    expect(result.isError).toBe(true);
    expect(text(result)).toContain(path);
    expect(calls).toEqual([]);
  });

  it('forwards emoji, accents and ordinary text unchanged (positive control)', async () => {
    const args = { caption: 'Launch day \u{1F680} café \u{1F44D}\u{1F3FD}', tags: ['\u{1F600}'], nested: { n: 1, ok: true } };
    const { result, calls } = await callTool('generate_caption', args);
    expect(result.isError).toBeFalsy();
    expect(calls).toEqual([
      expect.objectContaining({ method: 'POST', path: '/api/platforms/agent-tools/generate_caption', body: { arguments: args } }),
    ]);
  });

  it('refuses arguments that are not an object', () => {
    expect(refuseBeforeCall('list_posts', [1, 2])).toContain('JSON object');
    expect(refuseBeforeCall('list_posts', undefined)).toBeNull();
  });
});
