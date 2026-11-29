#!/usr/bin/env node
/**
 * End-to-end verification for a deployed Viraly MCP endpoint.
 *
 *   node scripts/e2e-verify.mjs https://mcp.beta.viraly.io [https://api.beta.viraly.io]
 *
 * Everything here runs without a real OAuth token. The one step that genuinely
 * needs a human is the consent approval at app.<env>.viraly.io/oauth/authorize,
 * so a real `vat_` token cannot be minted headlessly. What CAN be proven without
 * one is every layer up to and including "the bearer token reached the Lambda",
 * which is where the interesting failure modes live.
 *
 * THE TEST THAT MATTERS MOST is #6. CloudFront forwards to the origin only the
 * union of the cache policy's and origin request policy's headers, and
 * CACHING_DISABLED forwards none. Get the origin request policy wrong and
 * `Authorization` is silently dropped: /health and the discovery document stay
 * green, the 401 challenge still looks right, and every authenticated tool call
 * fails. `tools/list` is the decisive probe: the list is the API's registry for
 * the token, so the fake token reaches the API, which refuses it, and the 401's
 * challenge says error="invalid_token" (MCP-18). A stripped header gets
 * error="invalid_request" instead. No valid token required.
 */

const base = (process.argv[2] || 'https://mcp.beta.viraly.io').replace(/\/+$/, '');
const expectedIssuer = process.argv[3] || null;

let pass = 0;
let fail = 0;
const failures = [];

function check(name, ok, detail) {
  if (ok) {
    pass++;
    console.log(`  PASS  ${name}${detail ? '  ' + detail : ''}`);
  } else {
    fail++;
    failures.push(name);
    console.log(`  FAIL  ${name}${detail ? '  ' + detail : ''}`);
  }
}

function section(title) {
  console.log(`\n${title}`);
}

/**
 * Every request is bounded. Test 5 exists precisely because a regression there
 * leaves an SSE stream open forever, and a test that hangs is a test that
 * cannot report the failure it was written to catch.
 */
const REQUEST_TIMEOUT_MS = 15_000;

async function req(path, init = {}) {
  try {
    const res = await fetch(base + path, {
      redirect: 'manual',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      ...init,
    });
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      /* not json */
    }
    return { res, text, json };
  } catch (err) {
    // Surface as a synthetic response so each check reports rather than throws.
    return {
      res: { status: 0, headers: new Headers(), timedOut: err.name === 'TimeoutError' },
      text: '',
      json: undefined,
      error: err,
    };
  }
}

const MCP_HEADERS = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
};

console.log(`\nVerifying ${base}\n${'='.repeat(60)}`);

// 1. TLS and reachability
section('1. TLS / reachability');
{
  try {
    const { res } = await req('/health');
    check('TLS handshake + HTTP response', true, `status ${res.status}`);
    check('served over the custom domain', new URL(base).protocol === 'https:');
  } catch (err) {
    check('TLS handshake + HTTP response', false, String(err.message));
  }
}

// 2. Health
section('2. GET /health');
{
  const { res, json } = await req('/health');
  check('status 200', res.status === 200, `got ${res.status}`);
  check('status ok', json?.status === 'ok', JSON.stringify(json));
  check('identifies the service', json?.service === 'viraly-mcp-server', json?.service);
}

// 3. RFC 9728 discovery
section('3. GET /.well-known/oauth-protected-resource');
{
  const { res, json } = await req('/.well-known/oauth-protected-resource');
  check('status 200', res.status === 200, `got ${res.status}`);
  check('resource matches this origin', json?.resource === base, json?.resource);
  const issuer = json?.authorization_servers?.[0];
  check('authorization server present', !!issuer, issuer);
  // The scopes this server advertises are the API's own (close audit MCP-13): compared with the authorization
  // server's discovery instead of a hand-kept count.
  if (issuer) {
    const as = await fetch(`${issuer.replace(/\/$/, '')}/.well-known/oauth-authorization-server`).then((r) => r.json()).catch(() => null);
    const ours = [...(json?.scopes_supported ?? [])].sort().join(' ');
    const theirs = [...(as?.scopes_supported ?? [])].sort().join(' ');
    check('scopes match the API discovery', ours.length > 0 && ours === theirs, `ours: ${ours} | API: ${theirs}`);
  }
  if (expectedIssuer) {
    check('authorization server is the expected API', issuer === expectedIssuer, `${issuer} vs ${expectedIssuer}`);
  }
}

// 4. Unauthenticated challenge
section('4. POST /mcp with no Authorization (OAuth discovery trigger)');
{
  const { res, json } = await req('/mcp', { method: 'POST', headers: MCP_HEADERS, body: '{}' });
  const wwwAuth = res.headers.get('www-authenticate');
  const remapped = res.headers.get('x-amzn-remapped-www-authenticate');
  check('status 401', res.status === 401, `got ${res.status}`);
  // Lambda Function URLs rename WWW-Authenticate to x-amzn-remapped-*. Behind
  // CloudFront a response headers policy re-attaches the canonical header, so
  // BOTH appear on a Lambda deployment. Only the canonical one matters: without
  // it no MCP client can discover the authorization server and onboarding is
  // dead, even though every other check here passes.
  check(
    'WWW-Authenticate present',
    !!wwwAuth,
    remapped && !wwwAuth
      ? 'ONLY the remapped header came back: the response headers policy is missing'
      : '',
  );
  check('advertises resource_metadata', /resource_metadata="[^"]+"/.test(wwwAuth || ''), wwwAuth);
  check('resource_metadata points at this host', (wwwAuth || '').includes(base), '');
  check('error is machine readable', !!json?.error, JSON.stringify(json)?.slice(0, 80));
}

// 5. Standalone SSE stream refused
section('5. GET /mcp must NOT open an SSE stream');
{
  const started = Date.now();
  const { res } = await req('/mcp', {
    method: 'GET',
    headers: { authorization: 'Bearer vat_e2eprobe', accept: 'text/event-stream' },
  });
  const elapsed = Date.now() - started;
  check('status 405', res.status === 405, res.timedOut ? 'TIMED OUT: the stream stayed open' : `got ${res.status}`);
  check('Allow header advertises POST, DELETE', res.headers.get('allow') === 'POST, DELETE', res.headers.get('allow'));
  check(
    'returned promptly, no hanging stream',
    !res.timedOut && elapsed < 5000,
    `${elapsed}ms${res.timedOut ? ' (aborted)' : ''}`,
  );
  check(
    'content-type is not an event stream',
    !(res.headers.get('content-type') || '').includes('text/event-stream'),
    res.headers.get('content-type'),
  );
}

// 6. THE CRITICAL ONE: Authorization survives the edge
// The probe token is not real. Since MCP-18 the server answers a token the API refuses with 401 and the challenge
// error="invalid_token" (behind the Function URL it arrives as x-amzn-remapped-www-authenticate). A stripped header
// gets the other 401, error="invalid_request" "Missing Authorization header". So the 401's error tells the two apart:
// invalid_token means the header reached the Lambda and the API was asked.
function challengeError(res) {
  const challenge = `${res.headers.get('x-amzn-remapped-www-authenticate') || ''} ${res.headers.get('www-authenticate') || ''}`;
  return /error="([^"]+)"/.exec(challenge)?.[1] ?? null;
}
section('6. Authorization header reaches the origin (CloudFront forwarding)');
{
  const { res, json } = await req('/mcp', {
    method: 'POST',
    headers: { ...MCP_HEADERS, authorization: 'Bearer vat_e2eprobe' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });

  const error = challengeError(res);
  check(
    'Authorization forwarded to origin',
    res.status === 401 && error === 'invalid_token',
    res.status === 401 && error !== 'invalid_token'
      ? `got 401 ${error}: the edge STRIPPED the header (check the origin request policy)`
      : `status ${res.status}, challenge error ${error}`,
  );
  check('the refused probe token lists no tools', (json?.result?.tools ?? []).length === 0, `got ${(json?.result?.tools ?? []).length}`);
  check('response is JSON, not SSE', (res.headers.get('content-type') || '').includes('application/json'));
}

// 7. MCP protocol handshake
section('7. MCP initialize handshake');
{
  const { res, json } = await req('/mcp', {
    method: 'POST',
    headers: { ...MCP_HEADERS, authorization: 'Bearer vat_e2eprobe' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } },
    }),
  });
  check('status 200', res.status === 200, `got ${res.status}`);
  check('serverInfo.name is viraly', json?.result?.serverInfo?.name === 'viraly', JSON.stringify(json?.result?.serverInfo));
  check('protocolVersion negotiated', !!json?.result?.protocolVersion, json?.result?.protocolVersion);
  check('advertises tools capability', !!json?.result?.capabilities?.tools);
}

// 8. Authenticated call reaches upstream
section('8. Authenticated tool call reaches the upstream API');
{
  const { res, json } = await req('/mcp', {
    method: 'POST',
    headers: { ...MCP_HEADERS, authorization: 'Bearer vat_e2eprobe' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'list_channels', arguments: {} },
    }),
  });
  const text = JSON.stringify(json ?? '');
  // MCP-18: a token the API refuses answers 401 with the challenge, so the host signs in again.
  check('status 401 with error="invalid_token" (the host is told to sign in again)', res.status === 401 && challengeError(res) === 'invalid_token', `got ${res.status} ${challengeError(res)}`);
  // The probe token is not real, so the upstream must reject it. Seeing that
  // rejection surface as a tool error proves the whole chain worked: edge ->
  // Lambda -> upstream API -> mapped error text.
  check(
    'upstream rejected the fake token (proves full round trip)',
    /expired|revoked|reconnect|unauthor/i.test(text),
    text.slice(0, 120),
  );
}

// 9. CORS preflight
section('9. OPTIONS preflight');
{
  const { res } = await req('/mcp', {
    method: 'OPTIONS',
    headers: { origin: 'https://claude.ai', 'access-control-request-method': 'POST' },
  });
  check('preflight does not 5xx', res.status < 500, `got ${res.status}`);
}

// 10. Unsupported paths are refused at the edge
section('10. Unsupported paths 404 at the edge, never reaching Lambda');
{
  // CloudFront routes only /mcp, /health and the RFC 9728 document to the
  // Lambda. Everything else lands on the catch-all origin (an empty private
  // bucket) and 404s without an invocation. This exists because the endpoint
  // is public and continuously scanned: a burst of .env probes once consumed
  // beta's entire regional Lambda concurrency pool.
  for (const path of ['/definitely-not-a-route', '/.env', '/.env.production', '/wp-admin/', '/.git/config']) {
    const { res } = await req(path);
    check(`404 for ${path}`, res.status === 404, `got ${res.status}`);
  }
  // A POST to a junk path is refused by CloudFront itself: the catch-all
  // behavior permits GET/HEAD only.
  const { res: postRes } = await req('/.env', { method: 'POST', body: '{}' });
  check('POST to a junk path is refused', postRes.status === 403 || postRes.status === 405, `got ${postRes.status}`);
}

console.log(`\n${'='.repeat(60)}`);
console.log(`${pass} passed, ${fail} failed`);
if (fail) console.log('Failed: ' + failures.join(', '));
console.log('');
process.exit(fail === 0 ? 0 : 1);
