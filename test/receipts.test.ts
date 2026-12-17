import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { createAppHandler, hostContext, isolatedCacheSession, type HostContext } from "apps/host";
import app from "../index.js";
import { createSqlReceiptStore, runReceiptedMutation, type ReceiptSql, type MutationOutcome } from "../src/receipts.js";

const path = "migrations/0001_operation_receipts.sql";
const migration = readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

function database() {
  const db = new DatabaseSync(":memory:");
  db.exec(migration);
  const sql = {
    exec<Row>(query: string, ...bindings: (string | number | null)[]) {
      return { toArray: () => db.prepare(query).all(...bindings) as Row[] };
    },
    transaction<T>(work: (tx: ReceiptSql) => T): T { return transaction(() => work(sql)); },
  } as unknown as ReceiptSql;
  function transaction<T>(work: () => T): T {
    db.exec("BEGIN");
    try {
      const value = work();
      db.exec("COMMIT");
      return value;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  const storage = {
    sql: { exec(query: string, ...bindings: (string | number | null)[]) {
      return { columnNames: [], rowsRead: 0, rowsWritten: 0, toArray: () => db.prepare(query).all(...bindings) as Record<string, string | number | null>[] };
    } },
    transactionSync: transaction,
  } satisfies NonNullable<HostContext["storage"]>;
  return { db, store: createSqlReceiptStore(sql), sql, storage };
}

const scope = { callerId: "host-caller", accountId: "stable-connection", environment: "sandbox" as const };

async function executorFixture() {
  const { cache } = isolatedCacheSession(async () => ({
    ok: true, value: { entry: { value: "generation", version: "v1", freshUntil: Date.now() + 60_000, staleUntil: Date.now() + 60_000 }, lease: null },
  }));
  const handler = createAppHandler(app);
  const requirements = await handler(new Request("https://executor.invalid/", {
    method: "POST", body: JSON.stringify({ operation: "requirements" }),
  }), hostContext({ app: {} }));
  assert.equal(requirements.status, 200);
  const { value } = await requirements.json();
  return { cache, handler, value };
}

test("Executor pauses production writes for exact approval and lets sandbox writes run", async (context) => {
  const { db, storage } = database();
  context.after(() => db.close());
  const hosts: string[] = [];
  context.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    hosts.push(new URL(input instanceof Request ? input.url : input).hostname);
    return Response.json({ messages: { resultCode: "Ok" }, customerProfileId: "42" });
  });
  const { cache, handler, value } = await executorFixture();
  const input = { operation: "create_customer_profile", args: { profile: { merchantCustomerId: "fixture" } } };
  assert.equal(value.icons.length, 1);
  assert.equal(value.icons[0].mimeType, "image/svg+xml");
  assert.match(value.icons[0].src, /^data:image\/svg\+xml;base64,/);
  const provider = value.accounts.user.merchant.definition;
  for (const [settings, reason] of [
    [{ webhookDestinationOrigin: "https://example.test/path" }, /canonical HTTPS origin/],
    [{ refundBillingFields: "billTo.ZIPP" }, /refund billing field setting contains an unknown field/],
  ] as const) {
    const invalidConnection = await handler(new Request("https://executor.invalid/", {
      method: "POST", body: JSON.stringify({ operation: "account-check", requirement: "merchant" }),
    }), hostContext({ app: {}, user: { merchant: {
      id: "acc_fixture", method: "production", generation: 1,
      fields: { apiLoginId: "fixture", transactionKey: "fixture-key", ...settings }, provider,
    } } }));
    assert.ok(invalidConnection.status >= 400);
    assert.match(await invalidConnection.text(), reason);
    assert.deepEqual(hosts, []);
  }
  const call = (method: "sandbox" | "production", approval?: { tool: string; input: typeof input }) =>
    handler(new Request("https://executor.invalid/", {
      method: "POST", body: JSON.stringify({ operation: "call", kind: "mutation", tool: "write", input }),
    }), { ...hostContext({
      app: {}, user: { merchant: {
        id: "acc_fixture", method, generation: 1, fields: { apiLoginId: "fixture", transactionKey: "fixture-key" },
        provider,
      } },
    }, approval), storage, cache, files: [{ path, content: migration }] });

  const pending = await call("production");
  assert.equal(pending.status, 409, await pending.text());
  const mismatched = await call("production", {
    tool: "write", input: { ...input, args: { profile: { merchantCustomerId: "different" } } },
  });
  assert.equal(mismatched.status, 422, await mismatched.text());
  assert.deepEqual(hosts, []);
  const sandbox = await call("sandbox");
  assert.equal(sandbox.status, 200, await sandbox.text());
  const approved = await call("production", { tool: "write", input });
  assert.equal(approved.status, 200, await approved.text());
  assert.deepEqual(hosts, ["apitest.authorize.net", "api.authorize.net"]);
  assert.deepEqual(db.prepare("SELECT state FROM operation_receipts").all().map((row) => row.state), ["succeeded", "succeeded"]);
});

test("atomic reservation blocks concurrent duplicates and survives store recreation", async () => {
  const { db, store, sql } = database();
  try {
    let calls = 0;
    let release!: () => void;
    const wait = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const options = { store, scope, operation: "void", normalizedInput: { transactionId: "123" },
      invoke: async () => { calls++; entered(); await wait; return { status: "succeeded" as const }; } };
    const first = runReceiptedMutation(options);
    await started;
    const second = await runReceiptedMutation({ ...options, store: createSqlReceiptStore(sql) });
    assert.equal(second.replayed, true);
    assert.equal(second.receipt.state, "in_flight");
    assert.equal(calls, 1);
    release();
    assert.equal((await first).receipt.state, "succeeded");
    assert.equal((await runReceiptedMutation(options)).replayed, true);
    assert.equal(calls, 1);
  } finally { db.close(); }
});

test("webhook preflight releases only its claim and permits recovery with identical input", async (context) => {
  const { db, storage } = database();
  context.after(() => db.close());
  let transmissions = 0;
  let failTransport = false;
  context.mock.method(globalThis, "fetch", async () => {
    transmissions++;
    if (failTransport) throw new Error("private transport detail");
    return Response.json({ webhookId: "11111111-1111-4111-8111-111111111111", status: "inactive" });
  });
  const { cache, handler, value } = await executorFixture();
  const input = { operation: "webhook_create", args: {
    url: "https://hooks.example.test/fixture", status: "inactive", eventTypes: ["net.authorize.payment.authcapture.created"],
  } };
  const call = (webhookDestinationOrigin?: string) => handler(new Request("https://executor.invalid/", {
    method: "POST", body: JSON.stringify({ operation: "call", kind: "mutation", tool: "write", input }),
  }), { ...hostContext({ app: {}, user: { merchant: {
    id: "acc_fixture", method: "sandbox", generation: 1,
    fields: { apiLoginId: "fixture", transactionKey: "fixture-key", ...(webhookDestinationOrigin ? { webhookDestinationOrigin } : {}) },
    provider: value.accounts.user.merchant.definition,
  } } }), storage, cache, files: [{ path, content: migration }] });
  for (const origin of [undefined, "https://different.example.test"]) {
    const response = await call(origin);
    assert.equal(response.status, 200);
    const { value } = await response.json();
    assert.equal(value.status, 'not_submitted');
    assert.equal(value.error.code, 'invalid_input');
    assert.match(value.error.message, /webhook destination|Webhook destination/);
    assert.equal(transmissions, 0);
    assert.equal(db.prepare("SELECT count(*) AS n FROM operation_receipts").get()!.n, 0);
  }
  const recovered = await call("https://hooks.example.test");
  assert.equal(recovered.status, 200, await recovered.text());
  assert.equal(transmissions, 1);
  const replay = await call("https://hooks.example.test");
  assert.equal(replay.status, 200, await replay.text());
  assert.equal(transmissions, 1);
  assert.equal(db.prepare("SELECT state FROM operation_receipts").get()!.state, "succeeded");
  input.args.url = "https://hooks.example.test/uncertain-fixture";
  failTransport = true;
  const uncertain = await call("https://hooks.example.test");
  assert.equal(uncertain.status, 200);
  assert.match(await uncertain.text(), /completion_unknown/);
  const uncertainReplay = await call();
  assert.equal(uncertainReplay.status, 200);
  assert.match(await uncertainReplay.text(), /completion_unknown/);
  assert.equal(transmissions, 2);
});

test("unknown completion never retries and stores no payload or error text", async () => {
  const { db, store } = database();
  try {
    let calls = 0;
    const options = { store, scope, operation: "refund", normalizedInput: { transactionId: "123", amount: "1.00" },
      invoke: async () => { calls++; throw new Error("private provider payload alice@example.test"); } };
    assert.equal((await runReceiptedMutation(options)).receipt.state, "completion_unknown");
    assert.equal((await runReceiptedMutation(options)).receipt.state, "completion_unknown");
    assert.equal(calls, 1);
    const persisted = JSON.stringify(db.prepare("SELECT * FROM operation_receipts").all());
    assert.ok(!persisted.includes("alice"));
    assert.ok(!persisted.includes("transactionId"));
    assert.ok(!persisted.includes("1.00"));
  } finally { db.close(); }
});

test("input order normalizes while trusted scope and operation remain separate", async () => {
  const { db, store } = database();
  try {
    let calls = 0;
    const invoke = async () => { calls++; return { status: "succeeded" as const }; };
    const options = { store, scope, operation: "void", normalizedInput: { a: 1, b: 2 }, invoke };
    await runReceiptedMutation(options);
    assert.equal((await runReceiptedMutation({ ...options, normalizedInput: { b: 2, a: 1 } })).replayed, true);
    await runReceiptedMutation({ ...options, scope: { ...scope, callerId: "other-caller" } });
    await runReceiptedMutation({ ...options, scope: { ...scope, accountId: "other-account" } });
    const production = { ...options, scope: { ...scope, environment: "production" as const } };
    assert.equal((await runReceiptedMutation(production)).replayed, false);
    assert.equal((await runReceiptedMutation(production)).replayed, true);
    await runReceiptedMutation({ ...options, operation: "refund" });
    await runReceiptedMutation({ ...options, normalizedInput: { a: 2, b: 2 } });
    assert.equal(calls, 6);
  } finally { db.close(); }
});

test("only definitive provider errors persist sanitized codes", async () => {
  const { db, store } = database();
  try {
    const result = await runReceiptedMutation({ store, scope, operation: "void", normalizedInput: {},
      invoke: async () => ({ status: "provider_error", definitive: true, providerCode: "E00027" }) });
    assert.equal(result.receipt.state, "provider_error");
    assert.equal(result.receipt.providerCode, "E00027");
    const unsafe = await runReceiptedMutation({ store, scope, operation: "refund", normalizedInput: {},
      invoke: async () => ({ status: "provider_error", definitive: true, providerCode: "private customer name" }) });
    assert.equal(unsafe.receipt.providerCode, undefined);
    const ambiguous = await runReceiptedMutation({ store, scope, operation: "cancel", normalizedInput: {},
      invoke: async () => ({ status: "provider_error" } as MutationOutcome) });
    assert.equal(ambiguous.receipt.state, "completion_unknown");
    await assert.rejects(store.finish(ambiguous.receipt.key, "succeeded"), /invariant/);
    assert.equal((await runReceiptedMutation({ store, scope, operation: "cancel", normalizedInput: {},
      invoke: async () => ({ status: "succeeded" }) })).receipt.state, "completion_unknown");
  } finally { db.close(); }
});

test("invalid input fails before reservation or transmission", async () => {
  const { db, store } = database();
  try {
    let calls = 0;
    const invoke = async () => { calls++; return { status: "succeeded" as const }; };
    const options = { store, scope, operation: "void", normalizedInput: {}, invoke };
    await assert.rejects(runReceiptedMutation({ ...options, normalizedInput: { invalid: Number.NaN } }), /normalized JSON/);
    await assert.rejects(runReceiptedMutation({ ...options, scope: { ...scope, callerId: "" } }), /trusted identity/);
    assert.equal(calls, 0);
    assert.equal(db.prepare("SELECT count(*) AS n FROM operation_receipts").get()!.n, 0);
  } finally { db.close(); }
});

type Fixture = {
  name: string;
  lookup?: (id: string) => Response;
  operation?: "charge_profile" | "paypal_refund";
  write?: () => Response;
  expected: "not_submitted" | "provider_error" | "completion_unknown" | "succeeded";
  code?: string;
  transactionId?: string;
  responseCode?: string;
  diagnostics?: Record<string, unknown>;
  resultDiagnostics?: { httpStatus: number; gatewayCode?: string };
  cause?: { code: string; providerCode?: string };
};

function refundFixtures() {
  const ok = { resultCode: "Ok" };
  const gatewayError = (code: string) => ({ resultCode: "Error", message: [{ code }] });
  const original = {
    transactionStatus: "settledSuccessfully",
    transactionType: "authCaptureTransaction",
    settleAmount: "9.95",
    payment: { creditCard: { cardNumber: "XXXX0001" } },
  };
  const approved = () => Response.json({
    createTransactionResponse: {
      messages: { ...ok, message: [{ code: "I00001", text: "PRIVATE" }] },
      transactionResponse: { responseCode: "1", transId: "90001", authCode: "PRIVATE" },
    },
  }, { status: 201 });
  const transactionError = (responseCode: string, transId: string, errorCode: string | number) => () => Response.json({
    messages: gatewayError("E00027"),
    transactionResponse: { responseCode, transId, errors: [{ errorCode, errorText: "PRIVATE" }] },
  });
  const lostResponse = () => { throw new Error("PRIVATE"); };
  const unreadable = () => new Response("not JSON");
  const missingFieldResponse = (
    errors: Array<{ errorCode: string | number; errorText?: string }>,
    transaction: Record<string, unknown> = {},
  ) => ({
    messages: gatewayError("E00027"),
    transactionResponse: { responseCode: "3", transId: "0", errors, ...transaction },
  });
  const missingFieldDiagnostics = {
    stage: "gateway", httpStatus: 200, gatewayCode: "E00027",
    transactionResponseCode: "3", transactionErrorCodes: ["33"],
  };
  const zipError = { errorCode: "33", errorText: "Bill To Zip/Postal Code is required." };
  const requiredFields = [
    ["Card number", "payment.creditCard.cardNumber"],
    ["The credit card number", "payment.creditCard.cardNumber"],
    ["Expiration date", "payment.creditCard.expirationDate"],
    ["Amount", "amount"],
    ["Billing first name", "billTo.firstName"],
    ["Billing last name", "billTo.lastName"],
    ["Bill To Address", "billTo.address"],
    ["Bill To City", "billTo.city"],
    ["State", "billTo.state"],
    ["Bill To State/Province", "billTo.state"],
    ["ZIP", "billTo.zip"],
    ["ZIP code", "billTo.zip"],
    ["Bill To Zip/Postal Code", "billTo.zip"],
    ["Billing postal code", "billTo.zip"],
    ["Country", "billTo.country"],
    ["Company Name", "billTo.company"],
    ["Billing Phone Number", "billTo.phoneNumber"],
    ["Bill To Fax", "billTo.faxNumber"],
    ["Customer ID", "customer.id"],
    ["Customer Email", "customer.email"],
  ];
  const fixtures: Fixture[] = [
    ...requiredFields.map(([label, missingField]): Fixture => ({
      name: label + " maps to " + missingField,
      write: () => Response.json(missingFieldResponse([{ errorCode: "33", errorText: label + " cannot be left blank." }])),
      expected: "provider_error", code: "33", diagnostics: { ...missingFieldDiagnostics, missingField },
    })),
    { name: "validation rejection exposes a known field", write: () => Response.json(missingFieldResponse([zipError])),
      expected: "provider_error", code: "33", diagnostics: { ...missingFieldDiagnostics, missingField: "billTo.zip" } },
    { name: "numeric validation code and missing credit ID", write: () => Response.json(missingFieldResponse([
      { errorCode: 33, errorText: "Customer Email cannot be left blank." },
    ], { transId: undefined })), expected: "provider_error", code: "33",
      diagnostics: { ...missingFieldDiagnostics, missingField: "customer.email" } },
    { name: "unrecognized entries do not hide a later recognizable field", write: () => Response.json(missingFieldResponse([
      ...Array.from({ length: 8 }, () => ({ errorCode: "33" })), zipError,
    ])), expected: "provider_error", code: "33", diagnostics: { ...missingFieldDiagnostics, missingField: "billTo.zip" } },
    { name: "oversized field text is ignored", write: () => Response.json(missingFieldResponse([
      { errorCode: "33", errorText: " ".repeat(256) + zipError.errorText },
    ])), expected: "provider_error", code: "33", diagnostics: missingFieldDiagnostics },
    { name: "unknown field label stays private", write: () => Response.json(missingFieldResponse([
      { errorCode: "33", errorText: "PRIVATE cannot be left blank." },
    ])), expected: "provider_error", code: "33", diagnostics: missingFieldDiagnostics },
    { name: "validation rejection without field text", write: () => Response.json(missingFieldResponse([{ errorCode: "33" }])),
      expected: "provider_error", code: "33", diagnostics: missingFieldDiagnostics },
    { name: "validation error with a credit ID remains uncertain", write: () => Response.json(missingFieldResponse([zipError], { transId: "90001" })),
      expected: "completion_unknown", transactionId: "90001", diagnostics: { ...missingFieldDiagnostics, transactionId: "90001" } },
    { name: "validation error with another processing reason remains uncertain", write: () => Response.json(missingFieldResponse([
      zipError, { errorCode: "57" },
    ])), expected: "completion_unknown", diagnostics: { ...missingFieldDiagnostics, transactionErrorCodes: ["33", "57"] } },
    { name: "validation error in a non-2xx body remains uncertain", write: () => Response.json(missingFieldResponse([zipError]), { status: 400 }),
      expected: "completion_unknown", diagnostics: { stage: "http_response", httpStatus: 400, unverifiedGateway: {
        gatewayCode: "E00027", transactionResponseCode: "3", transactionErrorCodes: ["33"],
      } } },
    { name: "validation reason conflicts with an approval envelope", write: () => Response.json({
      ...missingFieldResponse([zipError]), messages: { ...ok, message: [{ code: "I00001" }] },
    }), expected: "completion_unknown", diagnostics: {
      stage: "gateway", httpStatus: 200, gatewayCode: "I00001", transactionResponseCode: "3", transactionErrorCodes: ["33"],
    } },
    { name: "lookup fetch fails", lookup: lostResponse, expected: "not_submitted", code: "provider_unavailable", diagnostics: { stage: "fetch" } },
    { name: "lookup body is unreadable", lookup: unreadable, expected: "not_submitted", code: "invalid_response", diagnostics: { stage: "decode", httpStatus: 200 } },
    { name: "gateway rejects lookup", lookup: () => Response.json({ messages: gatewayError("E00040") }), expected: "not_submitted", code: "provider_rejected" },
    { name: "local validation fails", lookup: (transId) => Response.json({ messages: ok, transaction: { ...original, transId, payment: {} } }), expected: "not_submitted", code: "invalid_input" },
    { name: "gateway rejects refund", write: () => Response.json({ messages: gatewayError("E00029") }), expected: "provider_error", code: "E00029" },
    { name: "gateway rejects credentials after dispatch", write: () => Response.json({ messages: gatewayError("E00007") }), expected: "not_submitted", code: "credentials_rejected",
      diagnostics: { stage: "gateway", httpStatus: 200, gatewayCode: "E00007" } },
    { name: "credential error does not release a charge claim", operation: "charge_profile", write: () => Response.json({
      messages: gatewayError("E00007"), transactionResponse: { responseCode: "1", transId: "90001" },
    }), expected: "completion_unknown", cause: { code: "credentials_rejected", providerCode: "E00007" },
      diagnostics: { stage: "gateway", httpStatus: 200, gatewayCode: "E00007", transactionResponseCode: "1", transactionId: "90001" } },
    { name: "bare HTTP 401 is inconclusive", write: () => new Response(null, { status: 401 }), expected: "completion_unknown",
      cause: { code: "credentials_rejected" }, diagnostics: { stage: "http_response", httpStatus: 401 } },
    { name: "PRA decline with no ID", write: transactionError("2", "0", "2"), expected: "provider_error", code: "2" },
    { name: "PRA decline with an ID", write: transactionError("2", "90001", "2"), expected: "provider_error", code: "2" },
    { name: "credit is ineligible", write: transactionError("3", "0", "54"), expected: "provider_error", code: "54",
      diagnostics: { stage: "gateway", httpStatus: 200, gatewayCode: "E00027", transactionResponseCode: "3", transactionErrorCodes: ["54"] } },
    { name: "numeric ineligibility reason", write: transactionError("3", "0", 54), expected: "provider_error", code: "54",
      diagnostics: { stage: "gateway", httpStatus: 200, gatewayCode: "E00027", transactionResponseCode: "3", transactionErrorCodes: ["54"] } },
    { name: "all recognized reasons accompany the selected receipt code", write: () => Response.json({
      messages: gatewayError("E00027"),
      transactionResponse: { responseCode: "3", errors: [57, 57, 58, 59, 60, 61, 62, 63, 64, 54].map((errorCode) => ({ errorCode })) },
    }), expected: "provider_error", code: "54",
      diagnostics: { stage: "gateway", httpStatus: 200, gatewayCode: "E00027", transactionResponseCode: "3", transactionErrorCodes: ["54", "57", "58", "59", "60", "61", "62", "63"] } },
    { name: "generic failure has no transaction reason", write: () => Response.json({ messages: gatewayError("E00027") }), expected: "completion_unknown",
      diagnostics: { stage: "gateway", httpStatus: 200, gatewayCode: "E00027" } },
    { name: "HTTP error preserves bounded gateway evidence without classifying the credit", write: () => Response.json({
      createTransactionResponse: {
        messages: { resultCode: "Error", message: [{ code: "PRIVATE" }, { code: "E00027", text: "PRIVATE" }] },
        transactionResponse: { responseCode: 3, errors: [{ errorCode: 54, errorText: "PRIVATE" }] },
      },
    }, { status: 400 }), expected: "completion_unknown",
      diagnostics: { stage: "http_response", httpStatus: 400, unverifiedGateway: {
        gatewayCode: "E00027", transactionResponseCode: "3", transactionErrorCodes: ["54"],
      } } },
    { name: "credit-looking fields from HTTP 502 are unverified", write: () => Response.json({
      messages: ok, transactionResponse: { responseCode: "1", transId: "90001" },
    }, { status: 502 }), expected: "completion_unknown",
      diagnostics: { stage: "http_response", httpStatus: 502, unverifiedGateway: {
        transactionResponseCode: "1", transactionId: "90001",
      } } },
    { name: "HTTP 401 with an auth code still keeps the claim", write: () => Response.json({
      messages: gatewayError("E00007"),
    }, { status: 401 }), expected: "completion_unknown",
      diagnostics: { stage: "http_response", httpStatus: 401, unverifiedGateway: { gatewayCode: "E00007" } } },
    { name: "proxy HTML has only HTTP metadata", write: () => new Response("<html>PRIVATE</html>", { status: 502 }), expected: "completion_unknown",
      diagnostics: { stage: "http_response", httpStatus: 502 } },
    { name: "oversized HTTP error stays bounded", write: () => Response.json({
      messages: gatewayError("E00027"), text: "PRIVATE".repeat(350_000),
    }, { status: 500 }), expected: "completion_unknown", diagnostics: { stage: "http_response", httpStatus: 500 } },
    { name: "output validation retains the approved credit reference", write: () => Response.json({
      messages: ok, transactionResponse: { responseCode: "1", transId: "90001", errors: null, authCode: "PRIVATE" },
    }), expected: "completion_unknown", transactionId: "90001",
      diagnostics: { stage: "projection", transactionResponseCode: "1", transactionId: "90001" } },
    { name: "processing error is inconclusive", write: transactionError("3", "0", "57"), expected: "completion_unknown" },
    { name: "inconclusive processing error still returns its ID", write: transactionError("3", "90001", "57"), expected: "completion_unknown", transactionId: "90001" },
    { name: "refund fetch fails", write: lostResponse, expected: "completion_unknown", diagnostics: { stage: "fetch" } },
    { name: "refund body is unreadable", write: unreadable, expected: "completion_unknown", diagnostics: { stage: "decode", httpStatus: 200 } },
    { name: "held refund retains its status and claim", write: () => Response.json({ messages: ok, transactionResponse: { responseCode: "4", transId: "90001" } }),
      expected: "completion_unknown", transactionId: "90001", responseCode: "4", resultDiagnostics: { httpStatus: 200 } },
    { name: "approval lacks a credit ID", write: () => Response.json({ messages: ok, transactionResponse: { responseCode: "1", transId: "0" } }), expected: "completion_unknown" },
    { name: "approval references another original", write: () => Response.json({
      messages: ok, transactionResponse: { responseCode: "1", transId: "90001", refTransID: "67890" },
    }), expected: "completion_unknown", transactionId: "90001",
      diagnostics: { stage: "gateway", httpStatus: 200, transactionResponseCode: "1", transactionId: "90001" } },
    { name: "gateway error conflicts with refund approval", write: () => Response.json({ messages: gatewayError("E00029"), transactionResponse: { responseCode: "1", transId: "90001" } }), expected: "completion_unknown", transactionId: "90001" },
    { name: "credential error conflicts with a held refund", write: () => Response.json({ messages: gatewayError("E00007"), transactionResponse: { responseCode: "4", transId: "90001" } }), expected: "completion_unknown", transactionId: "90001" },
    { name: "malformed decline code", write: () => Response.json({ messages: ok, transactionResponse: { responseCode: ["2"], transId: "0" } }), expected: "completion_unknown" },
    { name: "PayPal refund omits original card billing fields", operation: "paypal_refund",
      lookup: (transId) => Response.json({ messages: ok, transaction: { ...original, transId, billTo: { firstName: "Synthetic" } } }),
      write: approved, expected: "succeeded" },
    { name: "PRA approval", write: approved, expected: "succeeded" },
    { name: "approved refund without a usable gateway message code", write: () => Response.json({
      messages: { ...ok, message: [{ code: "PRIVATE" }] }, transactionResponse: { responseCode: "1", transId: "90001" },
    }), expected: "succeeded", resultDiagnostics: { httpStatus: 200 } },
  ];
  return { ok, original, approved, fixtures };
}

test("refund receipts distinguish preflight errors, gateway rejections and unknown outcomes", async (context) => {
  const { ok, original, approved, fixtures } = refundFixtures();
  const { db, storage } = database();
  context.after(() => db.close());
  let fixture: Fixture;
  const requests: string[] = [];
  context.mock.method(globalThis, "fetch", async (_url: URL, init: RequestInit) => {
    const body = await new Response(init.body).json();
    if (body.getTransactionDetailsRequest) {
      requests.push("lookup");
      const { transId } = body.getTransactionDetailsRequest;
      return fixture.lookup?.(transId) ?? Response.json({ messages: ok, transaction: { ...original, transId } });
    }
    const transaction = body.createTransactionRequest.transactionRequest;
    const { transactionType } = transaction;
    requests.push(transactionType);
    if (fixture.operation === "paypal_refund") {
      if (transactionType === "getDetailsTransaction") {
        return Response.json({ messages: ok, transactionResponse: { transId: transaction.refTransId, accountType: "PayPal", responseCode: "1" } });
      }
      assert.deepEqual(Object.keys(transaction), ["transactionType", "amount", "refTransId"]);
    }
    assert.equal(transactionType, fixture.operation === "charge_profile" ? "authCaptureTransaction" : "refundTransaction");
    assert.ok(fixture.write);
    return fixture.write();
  });

  const { cache } = isolatedCacheSession(async () => ({
    ok: true, value: { entry: { value: "generation", version: "v1", freshUntil: Date.now() + 60_000, staleUntil: Date.now() + 60_000 }, lease: null },
  }));
  const handler = createAppHandler(app);
  const requirements = await handler(new Request("https://executor.invalid/", {
    method: "POST", body: JSON.stringify({ operation: "requirements" }),
  }), hostContext({ app: {} }));
  const { value } = await requirements.json();
  const call = async (transactionId: string, amount = "1.25", refundBillingFields?: string) => {
    const input = fixture.operation === "charge_profile"
      ? { operation: fixture.operation, args: { amount, customerProfileId: transactionId, customerPaymentProfileId: "12345" } }
      : { operation: fixture.operation ?? "refund_transaction", args: { transactionId, amount } };
    const response = await handler(new Request("https://executor.invalid/", {
      method: "POST", body: JSON.stringify({ operation: "call", kind: "mutation", tool: "write", input }),
    }), { ...hostContext({ app: {}, user: { merchant: {
      id: "acc_fixture", method: "production", generation: 1,
      fields: { apiLoginId: "fixture", transactionKey: "fixture-key", ...(refundBillingFields ? { refundBillingFields } : {}) },
      provider: value.accounts.user.merchant.definition,
    } } }, { tool: "write", input }), storage, cache, files: [{ path, content: migration }] });
    const text = await response.text();
    assert.equal(response.status, 200, text);
    assert.doesNotMatch(text, /PRIVATE|cannot be left blank|is required/);
    return JSON.parse(text).value;
  };

  fixture = { name: "required original billing data is unavailable", expected: "not_submitted" };
  const missing = await call("10000", "1.25", "billTo.zip, customer.id, billTo.company, billTo.firstName");
  assert.equal(missing.status, "not_submitted");
  assert.equal(missing.error.code, "invalid_input");
  assert.equal(missing.error.message, "Original transaction billing fields unavailable: billTo.firstName, billTo.company, billTo.zip, customer.id.");
  assert.equal(missing.receipt, undefined);
  assert.deepEqual(requests, ["lookup"]);
  fixture = { name: "required billing data becomes available", expected: "succeeded", write: approved,
    lookup: (transId) => Response.json({ messages: ok, transaction: { ...original, transId, billTo: { firstName: "Synthetic", company: "Example Co", zip: "00000" }, customer: { id: "FIXTURE" } } }) };
  const recovered = await call("10000", "1.25", "billTo.zip, customer.id, billTo.company, billTo.firstName");
  assert.equal(recovered.receipt.state, "succeeded");
  assert.equal(recovered.replayed, false);
  assert.deepEqual(requests, ["lookup", "lookup", "refundTransaction"]);

  const assertRecovery = async (row: Fixture, result: Awaited<ReturnType<typeof call>>, transactionId: string) => {
    assert.equal(result.status, row.expected, row.name);
    assert.equal(result.error.code, row.code, row.name);
    assert.equal(result.receipt, undefined, row.name);
    const initialRequests = row.write ? ["lookup", "refundTransaction"] : ["lookup"];
    assert.deepEqual(requests, initialRequests, row.name);

    fixture = { name: "preflight or credentials recover", write: approved, expected: "succeeded" };
    const recovered = await call(transactionId);
    assert.equal(recovered.receipt.state, "succeeded", row.name);
    assert.equal(recovered.replayed, false, row.name);
    assert.deepEqual(requests, [...initialRequests, "lookup", "refundTransaction"], row.name);
  };

  const assertReceipt = (row: Fixture, result: Awaited<ReturnType<typeof call>>) => {
    assert.equal(result.receipt.state, row.expected, row.name);
    if (row.expected === "completion_unknown" && result.error) {
      assert.equal(result.error.code, "completion_unknown", row.name);
    }
    if (row.cause) {
      assert.deepEqual(result.error?.cause, row.cause, row.name);
      assert.equal(result.error.providerCode, undefined, row.name);
      assert.match(result.error.message, /outcome could not be confirmed/, row.name);
    }
    assert.equal(result.receipt.providerCode, row.code, row.name);
    const transactionResponse = row.transactionId
      ? { transId: row.transactionId, ...(row.responseCode ? { responseCode: row.responseCode } : {}) }
      : undefined;
    assert.deepEqual(result.result?.transactionResponse, row.expected === "succeeded"
      ? { responseCode: "1", transId: "90001" }
      : transactionResponse, row.name);
    const diagnostics = row.resultDiagnostics ?? (row.expected === "succeeded" ? { httpStatus: 201, gatewayCode: "I00001" } : undefined);
    assert.deepEqual(result.result?.diagnostics, diagnostics, row.name);
  };

  const assertReplay = async (row: Fixture, result: Awaited<ReturnType<typeof call>>, transactionId: string) => {
    const replay = await call(transactionId);
    assert.equal(replay.replayed, true, row.name);
    assert.deepEqual(replay.receipt, result.receipt, row.name);
    assert.equal(replay.result, undefined, row.name);
    assert.equal(replay.error, undefined, row.name);
    const expectedRequests = row.operation === "charge_profile" ? ["authCaptureTransaction"] : ["lookup", "refundTransaction"];
    if (row.operation === "paypal_refund") expectedRequests.unshift("getDetailsTransaction");
    assert.deepEqual(requests, expectedRequests, row.name);
  };

  for (const [index, row] of fixtures.entries()) {
    fixture = row;
    requests.length = 0;
    const transactionId = String(10001 + index);
    const result = await call(transactionId);
    if (row.diagnostics) {
      assert.deepEqual(result.error?.diagnostics, row.diagnostics, row.name);
      assert.equal(result.error.phase, row.lookup ? "preflight" : "write", row.name);
    }
    if (row.expected === "not_submitted") {
      await assertRecovery(row, result, transactionId);
      continue;
    }

    assertReceipt(row, result);
    await assertReplay(row, result, transactionId);
  }
});
