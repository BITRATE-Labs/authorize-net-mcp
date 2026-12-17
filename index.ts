import {
  defineApp, defineProvider, json, mutation, object, plain, query, record, router, secrets, string, type QueryContext,
} from 'apps';
import { z } from 'zod';
import { ClientError, createClient } from './src/client.js';
import { parseRefundBillingFields } from './src/refund-billing.js';
import { PreflightError } from './src/operation.js';
import { describeOperation, getOperation, listOperations } from './src/catalog.js';
import { parseDescribeInput, parseDispatchInput, parseListInput, parseWebhookOrigin, readSubscriptionSchedules } from './src/tools.js';
import { createSqlReceiptStore, NotSubmittedError, runReceiptedMutation } from './src/receipts.js';

function refundIsHeld(result: Record<string, unknown>): boolean {
  const transaction = result.transactionResponse as { responseCode?: string | number } | undefined;
  return String(transaction?.responseCode) === '4';
}

function writeFailure(error: unknown, dispatched: boolean): ReturnType<ClientError['details']> {
  return error instanceof ClientError ? error.details() : {
    code: dispatched ? 'completion_unknown' : 'invalid_input',
    message: dispatched ? 'The write outcome could not be confirmed.'
      : error instanceof PreflightError ? error.message : 'The operation failed before dispatch.',
  };
}

function refundCredentialsRejected(error: unknown): boolean {
  return error instanceof ClientError && error.code === 'credentials_rejected' && error.providerCode !== undefined;
}

const fields = object({
  apiLoginId: string({ minLength: 1, title: 'API Login ID' }),
  transactionKey: string({ minLength: 1, title: 'Transaction Key' }),
  refundBillingFields: plain(string({ title: 'Required refund billing fields', description: 'Optional comma-separated original transaction paths, such as billTo.firstName, for this merchant.' }).optional()),
  webhookDestinationOrigin: plain(string({ title: 'Webhook destination origin', description: 'Optional merchant-controlled canonical HTTPS origin, for example https://hooks.example.com' }).optional()),
});

export const merchant = defineProvider({
  name: 'Authorize.net',
  hosts: ['apitest.authorize.net', 'api.authorize.net'],
  auth: {
    sandbox: secrets({ label: 'Sandbox', fields }),
    production: secrets({ label: 'Production', fields }),
  },
  async health({ account, fetch, signal }) {
    if (account.method !== 'sandbox' && account.method !== 'production') {
      throw new Error('Unsupported merchant connection method.');
    }
    parseWebhookOrigin(account.fields.webhookDestinationOrigin);
    parseRefundBillingFields(account.fields.refundBillingFields);
    await createClient({
      environment: account.method,
      apiLoginId: account.fields.apiLoginId,
      transactionKey: account.fields.transactionKey,
      fetch,
      signal,
    }).authenticate();
  },
});

const icon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48">'
  + '<rect width="48" height="48" rx="11" fill="#123554"/>'
  + '<path fill="none" stroke="#74ebd6" stroke-width="4" stroke-linecap="round" stroke-linejoin="round" d="M11 16h25l-6-6M37 32H12l6 6"/>'
  + '</svg>';
const requirements = {
  user: { accounts: { merchant } },
  icons: [{ src: `data:image/svg+xml;base64,${btoa(icon)}`, mimeType: 'image/svg+xml' }],
};

function merchantReader(ctx: QueryContext<typeof requirements>) {
  const account = ctx.user.accounts.merchant;
  if (account.method !== 'sandbox' && account.method !== 'production') {
    throw new Error('Unsupported merchant connection method.');
  }
  const client = createClient({
    environment: account.method,
    apiLoginId: account.fields.apiLoginId,
    transactionKey: account.fields.transactionKey,
    fetch: ctx.fetch,
    signal: ctx.signal,
  });
  return { environment: account.method, client };
}

export default defineApp(requirements, async (evaluation) => {
  const original = evaluation.user?.accounts.merchant;
  if (!original) return { tools: router({}) };
  const environment = original.method;
  if (environment !== 'sandbox' && environment !== 'production') {
    throw new Error('Unsupported merchant connection method.');
  }
  const generationOptions = {
    key: 'write-approval-generation', schema: string(), freshFor: '1 day', staleFor: '0 seconds',
    load: async () => crypto.randomUUID(),
  } as const;
  const generation = await evaluation.cache.forAccount(original).get(generationOptions);
  return {
  tools: router({
    list_operations: query({
      description: 'List Authorize.net merchant operations, availability and prerequisites. Input: {}.',
      input: record(json()), output: json(),
    }, async (_ctx, input) => {
      parseListInput(input);
      return listOperations();
    }),
    describe_operation: query({
      description: 'Describe the closed input contract, effects and prerequisites. Input: {operation: string}.',
      input: record(json()), output: json(),
    }, async (_ctx, input) => z.json().parse(describeOperation(parseDescribeInput(input).operation))),
    read: query({
      description: 'Run a known read with the caller-owned connection. Input: {operation: string, args: object}. Describe the operation first. Use verify_refund to check a credit against its original and amount.',
      input: record(json()), output: json(),
    }, async (ctx, input) => {
      const { operation, args } = parseDispatchInput(input, 'read');
      const { environment, client } = merchantReader(ctx);
      const result = await client.execute(getOperation(operation), args);
      return z.json().parse({ environment, operation, result });
    }),
    get_subscription_schedules: query({
      description: 'Read exact Authorize.net ARB amounts and billing schedules for 1–20 distinct subscription IDs. Input: {subscriptionIds: string[]}. Returns per-ID failures and a completeness flag. Makes one gateway read per ID.',
      input: record(json()), output: json(),
    }, async (ctx, input) => {
      const { environment, client } = merchantReader(ctx);
      const operation = getOperation('get_subscription');
      const schedules = await readSubscriptionSchedules(input, (subscriptionId) =>
        client.execute(operation, { subscriptionId, includeTransactions: false }),
      );
      return z.json().parse({ environment, ...schedules });
    }),
    write: mutation({
      description: `Run a ${environment} write once per normalized request and caller-owned connection. Input: {operation: string, args: object}. Describe the operation first. ${environment === 'production' ? 'Requires human approval.' : 'Uses harness permissions.'} Save the first response with its credit ID and diagnostics. Use read with verify_refund to check settlement.`,
      input: record(json()), output: json(),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
      approval: ({ toolInput }) => {
        parseDispatchInput(toolInput, 'write');
        return environment === 'production' ? 'user-approval' : 'approved';
      },
    }, async (ctx, input) => {
      const { operation, args } = parseDispatchInput(input, 'write');
      const account = ctx.user.accounts.merchant;
      const currentGeneration = await ctx.cache.forAccount(account).get(generationOptions);
      if (account.method !== environment || account.id !== original.id || currentGeneration !== generation) {
        throw new Error('Merchant connection changed. Start a new write request.');
      }

      const isRefund = operation === 'refund_transaction' || operation === 'paypal_refund';
      let result: Record<string, unknown> | undefined;
      let failure: (ReturnType<ClientError['details']> & { phase: 'preflight' | 'write' }) | undefined;
      const receipt = await runReceiptedMutation({
        store: createSqlReceiptStore(ctx.sql),
        scope: { callerId: account.id, accountId: account.id, environment },
        operation, normalizedInput: z.json().parse(args),
        invoke: async () => {
          let dispatched = false;
          try {
            result = await createClient({
              environment, apiLoginId: account.fields.apiLoginId,
              transactionKey: account.fields.transactionKey, fetch: ctx.fetch,
              signal: ctx.signal, allowWrites: true,
              onWriteDispatch: () => { dispatched = true; },
              webhookOrigin: parseWebhookOrigin(account.fields.webhookDestinationOrigin),
              refundBillingFields: operation === 'refund_transaction' ? parseRefundBillingFields(account.fields.refundBillingFields) : undefined,
            }).execute(getOperation(operation), args);
            return { status: isRefund && refundIsHeld(result) ? 'completion_unknown' : 'succeeded' };
          } catch (error) {
            const detail = writeFailure(error, dispatched);
            failure = { ...detail, phase: dispatched ? 'write' : 'preflight' };
            const refundAuthRejected = isRefund && refundCredentialsRejected(error);
            if (!dispatched || refundAuthRejected) {
              throw new NotSubmittedError(detail.message, detail.code);
            }
            if (error instanceof ClientError && error.code === 'provider_rejected') {
              return { status: 'provider_error', definitive: true, providerCode: error.providerCode };
            }
            if (error instanceof ClientError && error.code === 'completion_unknown' && error.providerTransactionId) {
              result = { transactionResponse: { transId: error.providerTransactionId } };
            }
            throw error;
          }
        },
      }).catch((error: unknown) => {
        if (!(error instanceof NotSubmittedError)) throw error;
        return { status: 'not_submitted', error: { code: error.code, message: error.message } };
      });
      const error = failure && 'receipt' in receipt && receipt.receipt.state === 'completion_unknown' &&
        failure.code !== 'completion_unknown' ? {
          code: 'completion_unknown',
          message: 'The write outcome could not be confirmed. Reconcile it before another submission.',
          phase: failure.phase,
          ...(failure.diagnostics ? { diagnostics: failure.diagnostics } : {}),
          cause: { code: failure.code, ...(failure.providerCode ? { providerCode: failure.providerCode } : {}) },
        } : failure;
      return z.json().parse({ environment, operation, ...receipt, ...(result ? { result } : {}), ...(error ? { error } : {}) });
    }),
  }, {
    title: 'Authorize.net MCP',
    description: 'Key-based Authorize.net merchant operations with fixed hosts and caller-owned connections.',
  }),
  };
});
