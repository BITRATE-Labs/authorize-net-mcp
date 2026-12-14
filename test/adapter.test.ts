import assert from 'node:assert/strict';
import test from 'node:test';
import { createClient, ClientError } from '../src/client.js';
import { getOperation, operations } from '../src/catalog.js';
import { parseRefundBillingFields, type RefundBillingField } from '../src/refund-billing.js';

// Dummy credentials establish wire behavior only. No provider connection is made.
const auth = { name: 'fixture-login', transactionKey: 'fixture-key' };
const ok = (extra: Record<string, unknown> = {}) => ({ messages: { resultCode: 'Ok', message: [{ code: 'I00001', text: 'secret-free-text' }] }, ...extra });
function mockClient(responses: unknown[] = [ok()], options: { allowWrites?: boolean; webhookOrigin?: string; signal?: AbortSignal; refundBillingFields?: RefundBillingField[] } = {}) {
  const calls: { url: string; init: RequestInit; body: Record<string, unknown> | undefined }[] = [];
  const fetch: typeof globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init, body: init.body ? JSON.parse(String(init.body)) : undefined });
    const response = responses.shift();
    if (response instanceof Error) throw response;
    return response instanceof Response ? response : Response.json(response);
  };
  return { client: createClient({ environment: 'sandbox', apiLoginId: auth.name, transactionKey: auth.transactionKey, fetch, ...options }), calls };
}
function errorCode(expected: string) {
  return (error: unknown) => {
    assert.ok(error instanceof ClientError);
    assert.equal(error.code, expected);
    assert.ok(!error.message.includes('fixture-key'));
    assert.ok(!error.message.includes('secret-free-text'));
    return true;
  };
}

test('authentication uses the exact sandbox JSON endpoint and ordered sealed envelope', async () => {
  const { client, calls } = mockClient();
  await client.authenticate();
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, 'https://apitest.authorize.net/xml/v1/request.api');
  assert.equal(calls[0]!.init.method, 'POST');
  assert.equal(calls[0]!.init.redirect, 'manual');
  assert.equal(calls[0]!.init.body, JSON.stringify({ authenticateTestRequest: { merchantAuthentication: auth } }));
});

test('exact transaction read keeps provider metadata and removes credentials and unmasked instrument data', async () => {
  const transId = '99999999999999999999';
  const { client, calls } = mockClient([ok({ transaction: {
    transId, transactionStatus: 'settledSuccessfully', settleAmount: '10.01', customer: { email: 'private@example.test' },
    payment: {
      creditCard: { cardNumber: '4111111111111111', cardCode: '999', cardType: 'Visa', expirationDate: '2036-04', trackData: 'hidden-track' },
      bankAccount: { routingNumber: '123456780', accountNumber: 7654321 },
    },
    billTo: { firstName: 'Synthetic' }, authCode: 'synthetic-authorization',
    arbitraryProviderField: { observed: true, transactionKey: 'fixture-key', retryEndpoint: 'https://fixture:secret@example.test/path?token=fixture#fragment' },
  } })]);
  const result = await client.execute(getOperation('get_transaction'), { transId });
  assert.deepEqual(calls[0]!.body, { getTransactionDetailsRequest: { merchantAuthentication: auth, transId } });
  assert.deepEqual(result.transaction, {
    transId, transactionStatus: 'settledSuccessfully', settleAmount: '10.01', customer: { email: 'private@example.test' },
    payment: { creditCard: { cardType: 'Visa' }, bankAccount: {} }, billTo: { firstName: 'Synthetic' },
    arbitraryProviderField: { observed: true, retryEndpoint: 'https://example.test/path' },
  });
  assert.deepEqual(result.currency, { code: null, source: 'No top-level currency code supplied by this reporting response' });
  assert.doesNotMatch(JSON.stringify(result), /4111111111111111|fixture-key|cardCode/);
});

test('Webhooks reads use exact Basic auth and preserve notification payload fields', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const { client, calls } = mockClient([{ notificationId: id, deliveryStatus: 'Delivered', payload: { email: 'private' } }]);
  const result = await client.execute(getOperation('webhook_get_notification'), { notificationId: id });
  assert.equal(calls[0]!.url, `https://apitest.authorize.net/rest/v1/notifications/${id}`);
  assert.equal(calls[0]!.init.method, 'GET');
  assert.equal(new Headers(calls[0]!.init.headers).get('Authorization'), `Basic ${btoa('fixture-login:fixture-key')}`);
  assert.equal(calls[0]!.body, undefined);
  assert.deepEqual(result, { notificationId: id, deliveryStatus: 'Delivered', payload: { email: 'private' } });
});

test('Webhooks array responses remain readable after projection', async () => {
  const { client } = mockClient([[{ name: 'net.authorize.payment.authcapture.created', description: 'private' }]]);
  const result = await client.execute(getOperation('webhook_list_event_types'), {});
  assert.deepEqual(result, { items: [{ name: 'net.authorize.payment.authcapture.created', description: 'private' }] });
});

test('all mounted operations reject unknown arguments before network dispatch', async () => {
  for (const op of operations.filter(op => op.status === 'available')) {
    const { client, calls } = mockClient([], { allowWrites: true });
    await assert.rejects(client.execute(op, { arbitraryUrl: 'https://attacker.invalid', merchantAuthentication: auth }), errorCode('invalid_input'));
    assert.equal(calls.length, 0, op.id);
  }
});

test('write capability is required independently of sandbox environment', async () => {
  const { client, calls } = mockClient();
  await assert.rejects(client.execute(getOperation('charge_profile'), { amount: '10.00', customerProfileId: '12', customerPaymentProfileId: '34' }), errorCode('write_disabled'));
  assert.equal(calls.length, 0);
});

test('saved profile charge has a precise amount and correct transaction envelope', async () => {
  const { client, calls } = mockClient([ok({ transactionResponse: { responseCode: '1', transId: '77', authCode: 'private' } })], { allowWrites: true });
  const result = await client.execute(getOperation('charge_profile'), { amount: '10.01', customerProfileId: '12', customerPaymentProfileId: '34' });
  assert.deepEqual(calls[0]!.body, { createTransactionRequest: { merchantAuthentication: auth, transactionRequest: {
    transactionType: 'authCaptureTransaction', amount: '10.01', profile: { customerProfileId: '12', paymentProfile: { paymentProfileId: '34' } },
  } } });
  assert.deepEqual(result, { transactionResponse: { responseCode: '1', transId: '77' } });
});

test('held and declined transaction outcomes are preserved even when gateway result is Error', async () => {
  for (const responseCode of ['2', '4']) {
    const { client } = mockClient([{ messages: { resultCode: 'Error', message: [{ code: 'E00027', text: 'secret-free-text' }] }, transactionResponse: { responseCode, transId: '77' } }], { allowWrites: true });
    assert.deepEqual(await client.execute(getOperation('charge_profile'), { amount: '1.00', customerProfileId: '12', customerPaymentProfileId: '34' }), { transactionResponse: { responseCode, transId: '77' } });
  }
});

test('verify_refund reads only the credit and distinguishes pending from settled with exact amounts', async () => {
  const operation = getOperation('verify_refund');
  assert.equal(operation.kind, 'read');
  const args = { transactionId: '70', creditId: '90001', amount: '1.20' };
  const transaction = {
    transId: '90001', refTransId: '70', transactionType: 'refundTransaction',
    responseCode: 1, settleAmount: 1.2, authCode: 'never-return', extraMetadata: 'retained',
  };
  const batch = { settlementTimeUTC: '2026-01-15T02:00:00Z' };
  const { client, calls } = mockClient([
    ok({ transaction: { ...transaction, transactionStatus: 'refundPendingSettlement' } }),
    ok({ transaction: { ...transaction, responseCode: '1', transactionStatus: 'refundSettledSuccessfully', batch } }),
  ]);
  assert.deepEqual((await client.execute(operation, args)).verification, { status: 'pending', amountField: 'settleAmount' });
  const settled = await client.execute(operation, args);
  assert.deepEqual(settled.verification, { status: 'settled', amountField: 'settleAmount' });
  assert.partialDeepStrictEqual(settled, { transaction: { batch, extraMetadata: 'retained' } });
  assert.doesNotMatch(JSON.stringify(settled), /never-return/);
  assert.deepEqual(calls.map(call => call.body), Array(2).fill({
    getTransactionDetailsRequest: { merchantAuthentication: auth, transId: '90001' },
  }));
});

test('verify_refund uses the authorized amount only for pending credits without a settlement amount', async () => {
  const args = { transactionId: '70', creditId: '90001', amount: '1.20' };
  const pending = { transId: '90001', refTransId: '70', transactionType: 'refundTransaction',
    responseCode: 1, transactionStatus: 'refundPendingSettlement', authAmount: '1.20' };
  for (const [fields, verification] of [
    [{}, { status: 'pending', amountField: 'authAmount' }],
    [{ settleAmount: null }, { status: 'pending', amountField: 'authAmount' }],
    [{ authAmount: '1.19' }, { status: 'review', fields: ['authAmount'] }],
    [{ settleAmount: '0.00' }, { status: 'review', fields: ['settleAmount'] }],
    [{ settleAmount: '1.21' }, { status: 'review', fields: ['settleAmount'] }],
    [{ transactionStatus: 'refundSettledSuccessfully' }, { status: 'review', fields: ['settleAmount'] }],
  ] as const) {
    const { client } = mockClient([ok({ transaction: { ...pending, ...fields } })]);
    const result = await client.execute(getOperation('verify_refund'), args);
    assert.deepEqual(result.verification, verification);
  }
});

test('verify_refund preserves a filtered provider verification field without trusting its verdict', async () => {
  const { client } = mockClient([ok({ verification: { status: 'settled', authCode: 'hidden' } })]);
  const result = await client.execute(getOperation('verify_refund'), { transactionId: '70', creditId: '90001', amount: '1.20' });
  assert.deepEqual(result.verification, { status: 'review', fields: ['transaction'], providerValue: { status: 'settled' } });
});

test('verify_refund accepts either original reference spelling and requires unambiguous positive evidence', async () => {
  const args = { transactionId: '70', creditId: '90001', amount: '1.20' };
  const credit = { transId: '90001', transactionType: 'refundTransaction', responseCode: 1,
    settleAmount: '1.20', transactionStatus: 'refundSettledSuccessfully' };
  for (const [references, expected] of [
    [{ refTransID: '70' }, 'settled'],
    [{ refTransId: '70', refTransID: '70' }, 'settled'],
    [{ refTransId: '0', refTransID: '70' }, 'settled'],
    [{ refTransId: null, refTransID: '70' }, 'settled'],
    [{ refTransId: '70', refTransID: null }, 'settled'],
    [{ refTransID: null }, 'review'],
    [{ refTransId: null, refTransID: '71' }, 'review'],
    [{ refTransId: '70', refTransID: '72' }, 'review'],
    [{ refTransId: '72', refTransID: '70' }, 'review'],
    [{ refTransID: '0' }, 'review'],
    [{ refTransId: '70', refTransID: ['70'] }, 'review'],
  ] as const) {
    const { client } = mockClient([ok({ transaction: { ...credit, ...references } })]);
    const result = await client.execute(getOperation('verify_refund'), args);
    assert.deepEqual(result.verification, expected === 'settled'
      ? { status: 'settled', amountField: 'settleAmount' } : { status: 'review', fields: ['refTransId'] });
    assert.partialDeepStrictEqual(result.transaction, references);
  }
});

test('verify_refund flags incomplete, contradictory or unrelated credits for review', async () => {
  const transaction = {
    transId: '90001', refTransId: '70', transactionType: 'refundTransaction',
    responseCode: '1', settleAmount: '1.20', transactionStatus: 'refundSettledSuccessfully',
  };
  const args = { transactionId: '70', creditId: '90001', amount: '1.2' };
  for (const changes of [
    { transId: '90002' }, { refTransId: '71' }, { refTransId: undefined },
    { transactionType: 'authCaptureTransaction' }, { responseCode: 4 }, { responseCode: undefined },
    { settleAmount: '1.21' }, { settleAmount: '1.201' }, { settleAmount: undefined },
    { transactionStatus: 'settledSuccessfully' }, { transactionStatus: 'voided' },
    { transactionStatus: 'FDSPendingReview' }, { refTransId: '72', settleAmount: '2.01' },
  ]) {
    const { client } = mockClient([ok({ transaction: { ...transaction, ...changes } })]);
    const result = await client.execute(getOperation('verify_refund'), args);
    assert.deepEqual(result.verification, { status: 'review', fields: Object.keys(changes) });
  }
  const { client } = mockClient([ok(), { messages: { resultCode: 'Error', message: [{ code: 'E00040' }] } }]);
  assert.deepEqual((await client.execute(getOperation('verify_refund'), args)).verification,
    { status: 'review', fields: ['transaction'] });
  await assert.rejects(client.execute(getOperation('verify_refund'), args), errorCode('provider_rejected'));
});

test('verify_refund rejects invalid inputs without contacting the gateway', async () => {
  const { client, calls } = mockClient();
  const args = { transactionId: '70', creditId: '90001', amount: '1.20' };
  for (const changes of [{ creditId: '70' }, { creditId: '0' }, { transactionId: '070' }, { amount: '0' },
    { amount: 1.2 }, { amount: '1.201' }, { force: true }]) {
    await assert.rejects(client.execute(getOperation('verify_refund'), { ...args, ...changes }), errorCode('invalid_input'));
  }
  assert.equal(calls.length, 0);
});

test('refund preflight explains ineligible original charges without dispatching a write', async () => {
  const original = { transId: '70', transactionType: 'authCaptureTransaction', transactionStatus: 'settledSuccessfully', settleAmount: '3.99' };
  for (const [changes, expected] of [
    [{ transId: '71' }, /identity/], [{ transactionStatus: 'capturedPendingSettlement' }, /status/],
    [{ transactionType: 'refundTransaction' }, /original settled/], [{ settleAmount: '1.19' }, /exceeds/],
    [{ settleAmount: undefined }, /amount evidence/], [{}, /masked card/],
  ] as const) {
    const { client, calls } = mockClient([ok({ transaction: { ...original, ...changes } })], { allowWrites: true });
    await assert.rejects(client.execute(getOperation('refund_transaction'), { transactionId: '70', amount: '1.20' }), expected);
    assert.equal(calls.length, 1);
    assert.ok(calls[0]!.body?.getTransactionDetailsRequest);
  }
});

test('linked refund copies populated fields from the exact original without putting values in the response', async () => {
  const { client, calls } = mockClient([
    ok({ transaction: {
      transId: '70', transactionStatus: 'settledSuccessfully', transactionType: 'authCaptureTransaction', settleAmount: '3.99',
      payment: { creditCard: { cardNumber: 'XXXX1111' } },
      billTo: {
        zip: '00000', phoneNumber: '5550100', lastName: 'Fixture', country: 'US', firstName: 'Synthetic',
        address: 'A'.repeat(61), company: 'Example Co', faxNumber: '5550199',
      },
      customer: { email: 'fixture@example.test', id: 'FIXTURE70', taxId: 'never-forward' },
      shipTo: { firstName: 'Other place' },
    } }),
    ok({ transactionResponse: { responseCode: '1', transId: '77', billTo: { firstName: 'Synthetic' } } }),
  ], { allowWrites: true });
  const result = await client.execute(getOperation('refund_transaction'), { transactionId: '70', amount: '3.99' });
  assert.deepEqual(calls[0]!.body, { getTransactionDetailsRequest: { merchantAuthentication: auth, transId: '70' } });
  const request = JSON.parse(String(calls[1]!.init.body));
  const transaction = request.createTransactionRequest.transactionRequest;
  assert.deepEqual(Object.keys(transaction), ['transactionType', 'amount', 'payment', 'refTransId', 'customer', 'billTo', 'transactionSettings']);
  assert.deepEqual(Object.keys(transaction.billTo), ['firstName', 'lastName', 'company', 'zip', 'country', 'phoneNumber', 'faxNumber']);
  assert.deepEqual(request, { createTransactionRequest: { merchantAuthentication: auth, transactionRequest: {
    transactionType: 'refundTransaction', amount: '3.99', payment: { creditCard: { cardNumber: '1111', expirationDate: 'XXXX' } },
    refTransId: '70', customer: { id: 'FIXTURE70', email: 'fixture@example.test' },
    billTo: {
      firstName: 'Synthetic', lastName: 'Fixture', company: 'Example Co', zip: '00000', country: 'US',
      phoneNumber: '5550100', faxNumber: '5550199',
    },
    transactionSettings: { setting: [{ settingName: 'emailCustomer', settingValue: 'false' }] },
  } } });
  assert.deepEqual(result, {
    transactionResponse: { responseCode: '1', transId: '77' },
    diagnostics: { httpStatus: 200, gatewayCode: 'I00001' },
  });
});

test('absent original references in a write response still require a distinct credit ID', async () => {
  const original = ok({ transaction: {
    transId: '70', transactionStatus: 'settledSuccessfully', transactionType: 'authCaptureTransaction',
    settleAmount: '3.99', payment: { creditCard: { cardNumber: 'XXXX1111' } },
  } });
  const args = { transactionId: '70', amount: '3.99' };
  for (const refTransID of [null, '', '0', 0]) {
    const response = (transId: string) => ok({ transactionResponse: { responseCode: '1', transId, refTransID } });
    const { client } = mockClient([original, response('77'), original, response('0')], { allowWrites: true });
    const result = await client.execute(getOperation('refund_transaction'), args);
    assert.partialDeepStrictEqual(result.transactionResponse, { responseCode: '1', transId: '77' });
    await assert.rejects(client.execute(getOperation('refund_transaction'), args), errorCode('completion_unknown'));
  }
});

test('an apparent approval needs a distinct credit ID and must not contradict the requested original', async () => {
  const original = ok({ transaction: {
    transId: '70', transactionStatus: 'settledSuccessfully', transactionType: 'authCaptureTransaction',
    settleAmount: '3.99', payment: { creditCard: { cardNumber: 'XXXX1111' } },
  } });
  for (const response of [{ transId: '70' }, { transId: '77', refTransID: '71' }, { transId: '77', refTransId: '71' },
    { transId: '77', refTransId: '70', refTransID: '71' }]) {
    const { client, calls } = mockClient([
      original, ok({ transactionResponse: { responseCode: '1', ...response } }),
    ], { allowWrites: true });
    await assert.rejects(client.execute(getOperation('refund_transaction'), { transactionId: '70', amount: '3.99' }), error => {
      assert.ok(error instanceof ClientError);
      assert.equal(error.code, 'completion_unknown');
      assert.equal(error.diagnostics?.httpStatus, 200);
      assert.equal(error.diagnostics?.gatewayCode, 'I00001');
      assert.equal(error.providerTransactionId, response.transId === '70' ? undefined : '77');
      return true;
    });
    assert.equal(calls.length, 2);
  }
});

test('linked refund omits malformed optional values and never falls back to shipping details', async () => {
  const { client, calls } = mockClient([
    ok({ transaction: {
      transId: '70', transactionStatus: 'settledSuccessfully', transactionType: 'authCaptureTransaction', settleAmount: '3.99',
      payment: { creditCard: { cardNumber: 'XXXX1111' } },
      billTo: { firstName: '****', zip: 1234, lastName: 'Fixture' }, customer: { email: 'not-an-email', id: 'bad-id' },
      shipTo: { firstName: 'Wrong source' },
    } }),
    ok({ transactionResponse: { responseCode: '1', transId: '77' } }),
  ], { allowWrites: true });
  await client.execute(getOperation('refund_transaction'), { transactionId: '70', amount: '3.99' });
  assert.deepEqual(calls[1]!.body, { createTransactionRequest: { merchantAuthentication: auth, transactionRequest: {
    transactionType: 'refundTransaction', amount: '3.99', payment: { creditCard: { cardNumber: '1111', expirationDate: 'XXXX' } },
    refTransId: '70', billTo: { lastName: 'Fixture' },
  } } });
});

test('linked refund leaves email receipts to the gateway when the merchant requires email', async () => {
  const { client, calls } = mockClient([
    ok({ transaction: {
      transId: '70', transactionStatus: 'settledSuccessfully', transactionType: 'authCaptureTransaction', settleAmount: '3.99',
      payment: { creditCard: { cardNumber: 'XXXX1111' } },
      billTo: { firstName: 'Synthetic' }, customer: { email: 'fixture@example.test' },
    } }),
    ok({ transactionResponse: { responseCode: '1', transId: '77' } }),
  ], { allowWrites: true, refundBillingFields: parseRefundBillingFields('customer.email, billTo.firstName,customer.email,') });
  await client.execute(getOperation('refund_transaction'), { transactionId: '70', amount: '3.99' });
  assert.deepEqual(calls[1]!.body, { createTransactionRequest: { merchantAuthentication: auth, transactionRequest: {
    transactionType: 'refundTransaction', amount: '3.99', payment: { creditCard: { cardNumber: '1111', expirationDate: 'XXXX' } },
    refTransId: '70', customer: { email: 'fixture@example.test' }, billTo: { firstName: 'Synthetic' },
  } } });
});

test('capture re-reads eligibility and refuses a drifted state before transmission', async () => {
  const { client, calls } = mockClient([ok({ transaction: { transId: '77', transactionStatus: 'voided', authAmount: '10.00' } })], { allowWrites: true });
  await assert.rejects(client.execute(getOperation('capture_previous'), { transactionId: '77', amount: '10.00' }), errorCode('invalid_input'));
  assert.equal(calls.length, 1);
  assert.ok(calls[0]!.body?.getTransactionDetailsRequest);
});

test('settlement filtering excludes midnight end boundary and reports missing timestamp evidence', async () => {
  const { client } = mockClient([ok({ batchList: [
    { batchId: '1', settlementTimeUTC: '2026-11-18T00:00:00Z' },
    { batchId: '2', settlementTimeUTC: '2026-11-19T00:00:00Z' }, { batchId: '3' },
  ] })]);
  const result = await client.execute(getOperation('list_settled_batches'), { firstSettlementDate: '2026-11-18T00:00:00Z', lastSettlementDate: '2026-11-19T00:00:00Z' });
  assert.deepEqual(result.batchList, [{ batchId: '1', settlementTimeUTC: '2026-11-18T00:00:00Z' }]);
  assert.equal((result.coverage as { timestampMissingCount: number }).timestampMissingCount, 1);
});

test('paging rejects an unbounded page before a provider call', async () => {
  const { client, calls } = mockClient();
  await assert.rejects(client.execute(getOperation('list_batch_transactions'), { batchId: '12', paging: { limit: 1001, offset: 1 } }), errorCode('invalid_input'));
  assert.equal(calls.length, 0);
});

test('transport failure and malformed write result require reconciliation and never retry', async () => {
  for (const response of [new Error('fixture-key secret-free-text'), new Response('<unexpected>', { status: 200 }), new Response('bad', { status: 503 })]) {
    const { client, calls } = mockClient([response], { allowWrites: true });
    await assert.rejects(client.execute(getOperation('charge_profile'), { amount: '1.00', customerProfileId: '12', customerPaymentProfileId: '34' }), errorCode('completion_unknown'));
    assert.equal(calls.length, 1);
  }
});

test('credential and business rejection expose only sanitized codes', async () => {
  for (const [code, expected] of [['E00007', 'credentials_rejected'], ['E00027', 'provider_rejected']]) {
    const { client } = mockClient([{ messages: { resultCode: 'Error', message: [{ code, text: 'fixture-key secret-free-text' }] } }]);
    await assert.rejects(client.authenticate(), errorCode(expected!));
  }
});

test('aborted invocation is never dispatched', async () => {
  const { client, calls } = mockClient([], { signal: AbortSignal.abort() });
  await assert.rejects(client.authenticate(), errorCode('provider_unavailable'));
  assert.equal(calls.length, 0);
});

test('webhook creation requires a previously approved exact destination origin', async () => {
  const { client, calls } = mockClient([], { allowWrites: true, webhookOrigin: 'https://merchant.example' });
  await assert.rejects(client.execute(getOperation('webhook_create'), { url: 'https://attacker.invalid/hook', status: 'inactive', eventTypes: ['net.authorize.payment.authcapture.created'] }), errorCode('invalid_input'));
  assert.equal(calls.length, 0);
});

test('stale webhook URL is actionable and sends no update', async () => {
  const webhookId = '11111111-1111-4111-8111-111111111111';
  const { client, calls } = mockClient([{ webhookId, url: 'https://merchant.example/changed', status: 'inactive' }], { allowWrites: true, webhookOrigin: 'https://merchant.example' });
  await assert.rejects(client.execute(getOperation('webhook_update'), {
    webhookId, expectedUrl: 'https://merchant.example/original', status: 'inactive',
  }), (error: unknown) => errorCode('invalid_input')(error) && /destination changed/.test((error as Error).message));
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.init.method, 'GET');
});



test('read failures and oversized provider responses remain bounded and sanitized', async () => {
  for (const [response, expected] of [
    [new Error('fixture-key secret-free-text'), 'provider_unavailable'],
    [new Response('<unexpected>', { status: 200 }), 'invalid_response'],
    [new Response('x'.repeat(2 * 1024 * 1024 + 1)), 'invalid_response'],
  ] as const) {
    const { client, calls } = mockClient([response]);
    await assert.rejects(client.authenticate(), errorCode(expected));
    assert.equal(calls.length, 1);
  }
});

test('malformed read pages fail and large results have their own output cap', async () => {
  const { client } = mockClient([
    ok({ subscriptionDetails: { id: '77', status: 'active' }, totalNumInResultSet: 0 }),
    ok({ transactions: { transId: '77' }, totalNumInResultSet: 0 }),
    ok({ merchantLabel: 'x'.repeat(140_000) }),
    ok({ merchantLabel: 'x'.repeat(1024 * 1024) }),
  ]);
  await assert.rejects(client.execute(getOperation('list_subscriptions'), {
    searchType: 'subscriptionActive', paging: { limit: 1, offset: 2 },
  }), errorCode('invalid_response'));
  await assert.rejects(client.execute(getOperation('list_batch_transactions'), { batchId: '1' }), errorCode('invalid_response'));
  const details = getOperation('get_merchant_details');
  assert.equal(String((await client.execute(details, {})).merchantLabel).length, 140_000);
  await assert.rejects(client.execute(details, {}), (error: unknown) => {
    assert.ok(error instanceof ClientError);
    assert.equal(error.code, 'invalid_response');
    assert.equal(error.diagnostics?.stage, 'output_size');
    assert.match(error.message, /Use a smaller page/);
    return true;
  });
});

test('parallel reads retain their own provider references', async () => {
  const calls: Record<string, unknown>[] = [];
  const fetch: typeof globalThis.fetch = async (_url, init) => {
    const envelope = JSON.parse(String(init?.body)) as { getTransactionDetailsRequest: { transId: string } };
    calls.push(envelope);
    return Response.json(ok({ transaction: { transId: envelope.getTransactionDetailsRequest.transId } }));
  };
  const client = createClient({ environment: 'sandbox', apiLoginId: auth.name, transactionKey: auth.transactionKey, fetch });
  const results = await Promise.all(['11', '22'].map(transId => client.execute(getOperation('get_transaction'), { transId })));
  assert.deepEqual(results.map(result => result.transaction), [{ transId: '11' }, { transId: '22' }]);
  assert.equal(calls.length, 2);
});


test('gateway and ARB response envelopes are unwrapped before projection', async () => {
  const transaction = mockClient([{ getTransactionDetailsResponse: ok({ transaction: { transId: '77', settleAmount: '1.20' } }) }]);
  assert.deepEqual((await transaction.client.execute(getOperation('get_transaction'), { transId: '77' })).transaction, { transId: '77', settleAmount: '1.20' });
  const subscription = mockClient([{ ARBGetSubscriptionResponse: ok({ subscription: { status: 'active', amount: '12.50' } }) }]);
  assert.deepEqual(await subscription.client.execute(getOperation('get_subscription'), { subscriptionId: '12' }), ok({ subscription: { status: 'active', amount: '12.50' } }));
});

test('raw response numeric IDs and decimal amounts preserve original JSON lexemes', async () => {
  const raw = '{"messages":{"resultCode":"Ok"},"transaction":{"transId":99999999999999999999,"settleAmount":123456789012345.67,"authAmount":1.00}}';
  const { client } = mockClient([new Response(raw, { headers: { 'Content-Type': 'application/json' } })]);
  assert.deepEqual((await client.execute(getOperation('get_transaction'), { transId: '99999999999999999999' })).transaction, {
    transId: '99999999999999999999', settleAmount: '123456789012345.67', authAmount: '1.00',
  });
});

test('test-mode rejection is distinguished from invalid merchant credentials', async () => {
  const { client } = mockClient([{ messages: { resultCode: 'Error', message: [{ code: 'E00009', text: 'secret-free-text' }] } }]);
  await assert.rejects(client.authenticate(), errorCode('provider_rejected'));
});

test('processing errors and acknowledgments without a transaction outcome remain uncertain', async () => {
  for (const response of [
    { messages: { resultCode: 'Error', message: [{ code: 'E00001', text: 'secret-free-text' }] } },
    ok(), ok({ transactionResponse: { responseCode: '1', transId: '0' } }),
  ]) {
    const { client, calls } = mockClient([response], { allowWrites: true });
    await assert.rejects(client.execute(getOperation('charge_profile'), { amount: '1.00', customerProfileId: '12', customerPaymentProfileId: '34' }), errorCode('completion_unknown'));
    assert.equal(calls.length, 1);
  }
});

test('gateway error bodies are canceled after invalid UTF-8 or a stalled read', async () => {
  for (const invalidUtf8 of [true, false]) {
    const controller = new AbortController();
    const guard = setTimeout(() => controller.abort(), 2_500);
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(stream) { if (invalidUtf8) stream.enqueue(Uint8Array.of(0xff)); },
      cancel() { cancelled = true; },
    });
    const { client } = mockClient([new Response(body, { status: 502 })], {
      allowWrites: true, signal: controller.signal,
    });
    try {
      await assert.rejects(client.execute(getOperation('charge_profile'), {
        customerProfileId: '1', customerPaymentProfileId: '2', amount: '2.25',
      }), (failure: unknown) => {
        assert.ok(failure instanceof ClientError);
        assert.equal(failure.code, 'completion_unknown');
        assert.deepEqual(failure.diagnostics, { stage: 'http_response', httpStatus: 502 });
        return true;
      });
      assert.equal(cancelled, true);
      assert.equal(controller.signal.aborted, false);
    } finally {
      clearTimeout(guard);
    }
  }
});

test('redirects are returned without following or resubmitting a write', async () => {
  const { client, calls } = mockClient([new Response(null, { status: 307, headers: { Location: 'https://attacker.invalid' } })], { allowWrites: true });
  await assert.rejects(client.execute(getOperation('charge_profile'), { amount: '1.00', customerProfileId: '12', customerPaymentProfileId: '34' }), errorCode('completion_unknown'));
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.init.redirect, 'manual');
});
