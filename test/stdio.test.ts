import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const entry = fileURLToPath(new URL('../src/stdio.ts', import.meta.url));
const fixture = new URL('./fixtures/stdio-provider.mjs', import.meta.url).href;
const cwd = fileURLToPath(new URL('..', import.meta.url));
const args = ['--import', 'tsx', '--import', fixture, entry];
const env = {
  AUTHORIZE_NET_API_LOGIN_ID: 'fixture-login',
  AUTHORIZE_NET_TRANSACTION_KEY: 'fixture-key',
};
const deletion = { operation: 'delete_customer_profile', args: { customerProfileId: '1' } };

test('standard MCP stdio client discovers and calls production reads and writes', async (context) => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args,
    cwd,
    env: {
      AUTHORIZE_NET_ENVIRONMENT: 'production',
      AUTHORIZE_NET_REFUND_BILLING_FIELDS: 'billTo.firstName',
      ...env,
    },
    stderr: 'pipe',
  });
  let diagnostics = '';
  transport.stderr?.on('data', (chunk) => { diagnostics += String(chunk); });
  const client = new Client({ name: 'stdio-smoke', version: '1.0.0' });
  try {
    await client.connect(transport);
    assert.equal(client.getServerVersion()?.version, manifest.version);
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name).sort(),
      ['describe_operation', 'get_subscription_schedules', 'list_operations', 'read', 'write']);
    assert.equal(tools.find((tool) => tool.name === 'read')?.annotations?.readOnlyHint, true);
    assert.deepEqual(tools.find((tool) => tool.name === 'write')?.annotations, {
      readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true,
    });
    const catalog = await client.callTool({ name: 'list_operations', arguments: {} });
    const rows = (catalog.structuredContent as { operations: { kind: string }[] }).operations;
    assert.ok(rows.some((row) => row.kind === 'read'));
    assert.ok(rows.some((row) => row.kind === 'write'));
    const read = await client.callTool({ name: 'read', arguments: {
      operation: 'get_transaction', args: { transId: '12' },
    } });
    assert.deepEqual(read.structuredContent, {
      environment: 'production', operation: 'get_transaction',
      result: { messages: { resultCode: 'Ok', message: [{ code: 'I00001' }] },
        transaction: { transId: '12', transactionStatus: 'settledSuccessfully', settleAmount: '5.99', billTo: { email: 'hidden@example.invalid' } },
        currency: { code: null, source: 'No top-level currency code supplied by this reporting response' },
        coverage: 'Exact transaction; does not establish every linked refund or remaining refundable balance' },
    });
    const schedule = await client.callTool({ name: 'get_subscription_schedules', arguments: { subscriptionIds: ['1', '2'] } });
    const output = schedule.structuredContent as { complete: boolean; results: { ok: boolean; error?: { providerCode: string } }[] };
    assert.equal(output.complete, false);
    assert.equal(output.results[0].ok, true);
    assert.equal(output.results[1].error?.providerCode, 'E00035');
    assert.doesNotMatch(JSON.stringify(schedule), /hidden provider/);
    const wrongKind = await client.callTool({ name: 'read', arguments: deletion });
    assert.equal(wrongKind.isError, true);
    const write = await client.callTool({ name: 'write', arguments: deletion });
    assert.equal(write.isError ?? false, false, JSON.stringify(write.structuredContent));
    assert.partialDeepStrictEqual(write.structuredContent, { environment: 'production', operation: deletion.operation });
    const heldRefund = await client.callTool({ name: 'write', arguments: {
      operation: 'refund_transaction', args: { transactionId: '10001', amount: '1.25' },
    } });
    assert.equal(heldRefund.isError ?? false, false);
    assert.partialDeepStrictEqual(heldRefund.structuredContent, {
      result: { transactionResponse: { responseCode: '4', transId: '90001' },
        diagnostics: { httpStatus: 200, gatewayCode: 'I00001' } },
    });
    assert.doesNotMatch(JSON.stringify(heldRefund), /hidden refund authorization/);
    const gatewayFailure = await client.callTool({ name: 'write', arguments: {
      operation: 'refund_transaction', args: { transactionId: '10001', amount: '2.25' },
    } });
    assert.equal(gatewayFailure.isError, true);
    assert.partialDeepStrictEqual(gatewayFailure.structuredContent, {
      error: { code: 'completion_unknown',
        diagnostics: { stage: 'http_response', httpStatus: 400, unverifiedGateway: { gatewayCode: 'E00029' } } },
    });
    assert.doesNotMatch(JSON.stringify(gatewayFailure), /hidden failure body/);
    const approvedRefund = await client.callTool({ name: 'write', arguments: {
      operation: 'refund_transaction', args: { transactionId: '10001', amount: '3.25' },
    } });
    assert.equal(approvedRefund.isError ?? false, false);
    assert.deepEqual(approvedRefund.structuredContent, {
      environment: 'production', operation: 'refund_transaction',
      result: {
        transactionResponse: { responseCode: '1', transId: '90001', refTransID: '10001' },
        diagnostics: { httpStatus: 201, gatewayCode: 'I00001' },
      },
    });
    assert.doesNotMatch(JSON.stringify(approvedRefund), /hidden refund/);
    const verified = await client.callTool({ name: 'read', arguments: {
      operation: 'verify_refund', args: { transactionId: '10001', amount: '3.25', creditId: '90001' },
    } });
    assert.partialDeepStrictEqual(verified.structuredContent, {
      environment: 'production', operation: 'verify_refund', result: { verification: { status: 'settled' } },
    });
  } catch (error) {
    if (diagnostics) context.diagnostic(diagnostics);
    throw error;
  } finally {
    await client.close();
  }
});

test('standalone server rejects an invalid refund billing setting before opening a transport', { timeout: 10000 }, async () => {
  const child = spawn(process.execPath, args, {
    cwd, env: { ...process.env, ...env, AUTHORIZE_NET_REFUND_BILLING_FIELDS: 'invalid-field-fixture' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let diagnostics = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { diagnostics += chunk; });
  const [code] = await once(child, 'close', { signal: AbortSignal.timeout(5000) });
  assert.equal(code, 1);
  assert.match(diagnostics, /AUTHORIZE_NET_REFUND_BILLING_FIELDS contains an unknown field/);
  assert.doesNotMatch(diagnostics, /invalid-field-fixture/);
});

test('Streamable HTTP exposes sandbox reads and writes over loopback', { timeout: 10000 }, async () => {
  const child = spawn(process.execPath, [...args, '--http', '0'], {
    cwd, env: { ...process.env, ...env, AUTHORIZE_NET_ENVIRONMENT: 'sandbox' }, stdio: ['ignore', 'ignore', 'pipe'],
  });
  const lines = createInterface({ input: child.stderr });
  const client = new Client({ name: 'http-smoke', version: '1.0.0' });
  try {
    const [line] = await once(lines, 'line', { signal: AbortSignal.timeout(5000) });
    assert.match(line, /^MCP listening on http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    const url = new URL(line.slice('MCP listening on '.length));
    const rejected = await fetch(url, { headers: { Origin: 'https://example.invalid' } });
    assert.equal(rejected.status, 403);
    await rejected.body?.cancel();
    await client.connect(new StreamableHTTPClientTransport(url));
    const read = await client.callTool({ name: 'read', arguments: {
      operation: 'get_transaction', args: { transId: '12' },
    } });
    assert.partialDeepStrictEqual(read.structuredContent, { environment: 'sandbox' });
    const mismatch = await client.callTool({ name: 'read', arguments: {
      operation: 'verify_refund', args: { transactionId: '10001', amount: '2.00', creditId: '90001' },
    } });
    assert.partialDeepStrictEqual(mismatch.structuredContent, {
      result: { verification: { status: 'review', fields: ['settleAmount'] } },
    });
    const write = await client.callTool({ name: 'write', arguments: deletion });
    assert.equal(write.isError ?? false, false, JSON.stringify(write.structuredContent));
    assert.partialDeepStrictEqual(write.structuredContent, { environment: 'sandbox', operation: deletion.operation });
  } finally {
    await client.close();
    lines.close();
    child.kill();
  }
});
