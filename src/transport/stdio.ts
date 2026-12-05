import type { Readable, Writable } from 'node:stream';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { Logger } from 'pino';

import { isViralyAccessToken } from '../auth/middleware.js';
import { runWithTokenContext } from '../auth/token-context.js';
import { registerAllTools } from '../tools/registry.js';

/**
 * Stdio transport for local CLI usage.
 *
 * Used by `npx @viraly/mcp`: the user runs the binary, an MCP client
 * (Claude Desktop config, Cursor config) attaches via stdin/stdout, and
 * the OAuth `vat_*` token is supplied via the `VIRALY_ACCESS_TOKEN`
 * environment variable. The token must have the `vat_` shape, as on the
 * HTTP transport: an API key (`vly_`) or a platform key (`vrl_`) is
 * refused here rather than forwarded (MCP-14).
 *
 * The stdio transport is intentionally simpler than HTTP: no session
 * management, no SSE, just JSON-RPC messages over stdio. Use HTTP for
 * any hosted deployment.
 */
export async function startStdioTransport(
  logger: Logger,
  streams: { stdin?: Readable; stdout?: Writable } = {},
): Promise<void> {
  const accessToken = process.env.VIRALY_ACCESS_TOKEN;
  if (!accessToken) {
    logger.error(
      'VIRALY_ACCESS_TOKEN env var is required for stdio transport. Get one by completing the OAuth flow at https://viraly.io/mcp.',
    );
    process.exit(1);
  }
  if (!isViralyAccessToken(accessToken.trim())) {
    logger.error(
      'VIRALY_ACCESS_TOKEN is not a Viraly OAuth access token (it must start with vat_). API keys and platform keys do not work with the MCP server.',
    );
    process.exit(1);
  }

  const server = new McpServer({
    name: 'viraly',
    version: '0.2.0',
  });

  const transport = new StdioServerTransport(streams.stdin, streams.stdout);

  const context = { accessToken: accessToken.trim() };
  await runWithTokenContext(context, async () => {
    registerAllTools(server);
    await server.connect(transport);
  });

  // The SDK hands each message to the server from a stdin 'data' listener, and a listener does not keep the async
  // context it was added in, so the context around connect() does not reach a tools/list or tools/call. Every
  // message is dispatched inside the token context instead.
  const dispatch = transport.onmessage;
  if (dispatch) {
    transport.onmessage = (message) => {
      runWithTokenContext(context, () => dispatch(message));
    };
  }
  logger.info('Viraly MCP server (stdio) ready');
}
