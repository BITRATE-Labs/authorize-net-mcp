import assert from 'node:assert/strict';

const ok = { resultCode: 'Ok', message: [{ code: 'I00001' }] };

function transactionDetails(args) {
  if (args.transId === '90001') return Response.json({ messages: ok, transaction: {
    transId: '90001', refTransId: '10001', transactionType: 'refundTransaction',
    responseCode: 1, transactionStatus: 'refundSettledSuccessfully', settleAmount: '3.25',
  } });
  return Response.json({ messages: ok, transaction: {
    transId: args.transId, transactionStatus: 'settledSuccessfully', settleAmount: '5.99',
    billTo: { email: 'hidden@example.invalid', ...(args.transId === '10001' ? { firstName: 'Synthetic' } : {}) },
    ...(args.transId === '10001' ? {
      transactionType: 'authCaptureTransaction', payment: { creditCard: { cardNumber: 'XXXX0001' } },
    } : {}),
  } });
}

function refundResponse(args) {
  assert.equal(args.transactionRequest.transactionType, 'refundTransaction');
  assert.equal(args.transactionRequest.refTransId, '10001');
  assert.deepEqual(args.transactionRequest.billTo, { firstName: 'Synthetic' });
  if (args.transactionRequest.amount === '2.25') return Response.json({
    messages: { resultCode: 'Error', message: [{ code: 'E00029', text: 'hidden failure body' }] },
  }, { status: 400 });
  const approved = args.transactionRequest.amount === '3.25';
  return Response.json({ messages: {
    ...ok, message: [{ code: 'I00001', text: 'hidden refund message' }],
  }, transactionResponse: {
    responseCode: approved ? '1' : '4', transId: '90001', refTransID: '10001', authCode: 'hidden refund authorization',
  } }, { status: approved ? 201 : 200 });
}

globalThis.fetch = async (url, options) => {
  const host = process.env.AUTHORIZE_NET_ENVIRONMENT === 'production' ? 'api.authorize.net' : 'apitest.authorize.net';
  assert.equal(url, `https://${host}/xml/v1/request.api`);
  assert.equal(options.method, 'POST');
  assert.equal(options.redirect, 'manual');
  const request = JSON.parse(options.body);
  const [name] = Object.keys(request);
  const args = request[name];
  assert.deepEqual(args.merchantAuthentication, { name: 'fixture-login', transactionKey: 'fixture-key' });

  if (name === 'getCustomerProfileRequest' || name === 'deleteCustomerProfileRequest') {
    assert.equal(args.customerProfileId, '1');
    return Response.json({ messages: ok, profile: { customerProfileId: args.customerProfileId } });
  }
  if (name === 'getTransactionDetailsRequest') return transactionDetails(args);
  if (name === 'createTransactionRequest') return refundResponse(args);
  assert.equal(name, 'ARBGetSubscriptionRequest');
  if (args.subscriptionId === '2') return Response.json({
    messages: { resultCode: 'Error', message: [{ code: 'E00035', text: 'hidden provider message' }] },
  });
  return Response.json({ messages: ok, subscription: {
    status: 'active', amount: '56.99',
    paymentSchedule: { interval: { unit: 'months', length: 12 }, startDate: '2026-11-19T00:00:00' },
  } });
};
