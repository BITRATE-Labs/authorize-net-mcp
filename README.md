# Authorize.Net MCP

Inspect payments, issue linked refunds and check whether a credit settled. The MCP also supports recurring billing, customer profiles, settlement batches and webhooks. Connect your own Authorize.Net merchant account.

## In action

- “Did credit 90001 settle against payment 10001 for $3.25?” The read-only `verify_refund` operation checks the exact credit and reports `pending`, `settled` or `review`.
- “Which of these subscriptions renew annually?” The `get_subscription_schedules` tool reads the billing interval for each supplied subscription ID.

See the [linked refund guide](skills/linked-refunds/SKILL.md) for the checks before submission, settlement verification and recovery after a lost response.

| Runtime | Supported operations |
| --- | --- |
| Local MCP server over stdio or Streamable HTTP | Sandbox and production reads and writes, with permissions managed by your MCP client |
| Executor community app | Sandbox and production reads and writes. Production writes require human approval. Sandbox writes use harness permissions. |

## Start a local MCP server

Install Node.js 24, then build the server.

```sh
git clone https://github.com/BITRATE-Labs/authorize-net-mcp.git
cd authorize-net-mcp
npm install --no-package-lock
npm run build:stdio
```

Supply credentials through your client or process environment. `AUTHORIZE_NET_ENVIRONMENT` defaults to `sandbox`. Set it to `production` to work with your live merchant.

| Environment variable | Value |
| --- | --- |
| `AUTHORIZE_NET_API_LOGIN_ID` | Your merchant API Login ID |
| `AUTHORIZE_NET_TRANSACTION_KEY` | Your merchant Transaction Key |
| `AUTHORIZE_NET_ENVIRONMENT` | `sandbox` or `production` |
| `AUTHORIZE_NET_WEBHOOK_DESTINATION_ORIGIN` | Optional merchant-controlled HTTPS origin for webhook changes |
| `AUTHORIZE_NET_REFUND_BILLING_FIELDS` | Optional comma-separated billing field paths the merchant requires on linked card refunds |

- **stdio.** Configure your client to launch `node` with the absolute path to `dist/stdio.js` as its argument.
- **Streamable HTTP.** Run `node dist/stdio.js --http` and point your client at `http://127.0.0.1:3000/mcp`. Pass a port after `--http` to change it. Local processes can call this endpoint using the merchant credentials supplied to the server.

Tool discovery works before credentials are configured. To verify a connection, call `read` with `{"operation":"authenticate_test","args":{}}`. The standalone `write` tool advertises `destructiveHint: true` and `idempotentHint: false` so your client can apply its permission policy. Restrict access to `write` in your client for a read-only workflow.

## Install in Executor

1. Install the community package `@basicbit.executor.community/authorize-net-mcp` in your Executor workspace. Review the listed source revision before copying it. [Executor public apps](https://executor.sh/docs/concepts/apps-and-versions#public-apps-cloud)
2. Link your own merchant connection and select **Sandbox** or **Production**. Enter both values in the Executor browser form. [Authorize.net credential setup](https://developer.authorize.net/hello_world/common_setup_questions.html)
3. To test webhook changes, optionally enter a merchant-controlled HTTPS destination origin such as `https://hooks.example.com`. The app checks the exact origin and the current webhook destination before sending a change.
4. Run `list_operations` and then `describe_operation` before dispatching an operation. Executor requires the merchant link before exposing the app tools.

Use an Authorize.net sandbox merchant in Live Mode to persist test transactions. The Sandbox connection is fixed to the sandbox host independently of the merchant's Test Mode setting. [Authorize.net testing guide](https://developer.authorize.net/hello_world/testing_guide.html)

Existing installations keep their own source. To upgrade, compare the published code with your installed copy. Preserve the app, linked merchant and receipt data. Older connections may lack the optional required billing fields setting. Check account compatibility before changing the provider definition. Never use a fresh installation to resubmit a prior refund.

To install from the signed-in Executor CLI, find the package in `executor apps catalog` and use the full commit shown for it.

```sh
executor apps install --package @basicbit.executor.community/authorize-net-mcp --commit <catalog-commit> --name "Authorize.net MCP"
```

## Tool calls

| Tool | Input | Purpose |
| --- | --- | --- |
| `list_operations` | `{}` | Lists operation IDs, wire requests, effects and implementation availability. |
| `describe_operation` | `{"operation":"get_transaction"}` | Returns the exact input schema or the reason an operation needs another integration. |
| `read` | `{"operation":"get_transaction","args":{"transId":"12345"}}` | Runs a read against the configured merchant and environment. |
| `get_subscription_schedules` | `{"subscriptionIds":["12345","67890"]}` | Reads provider amounts and billing intervals for up to 20 exact ARB IDs. Reports errors per ID and omits customer profiles. |
| `write` | `{"operation":"cancel_subscription","args":{"subscriptionId":"67890"}}` | Runs a write in the configured environment. In Executor, production writes require human approval and sandbox writes use harness permissions. |

The `read` tool returns the provider's successful result fields, including billing details and masked payment data when present. A shared filter removes credentials, payment tokens, capture authorization and verification codes, eCheck identity verification fields, unmasked card and bank numbers, unmasked card expiration dates, and credentials or query strings in HTTP URLs. Read results are limited to 1 MiB. Use a smaller page when an operation offers paging. The connector keeps existing pagination and coverage metadata and does not log read results or put them in write receipts. Give access to clients that are authorized to receive merchant and customer data.

## Issue and verify a refund

1. Check the merchant and environment. Call `read` with `get_transaction` for the original payment. Confirm settlement and the amount still refundable using prior credits and merchant records. The original charge alone cannot establish the remaining balance.
2. With approval for that payment and amount, call `write` once with `refund_transaction` (card) or `paypal_refund`. Use the original `transactionId` and a decimal string for `amount`.
3. Save the first response privately. For approved and held credits, keep the new credit ID in `result.transactionResponse.transId`, the response code, `result.diagnostics.httpStatus` and, when available, `result.diagnostics.gatewayCode`.
4. Pass the credit ID and the original approved values to `read`. Each verification makes one [transaction details request](https://developer.authorize.net/api/reference/index.html#transaction-reporting-get-transaction-details).

```json
{"operation":"verify_refund","args":{"transactionId":"10001","creditId":"90001","amount":"3.25"}}
```

Check `result.verification.status`. A match requires the credit ID, original reference, refund type, transaction response code 1 and exact amount. `amountField` identifies the amount compared.

| Status | Meaning and next step |
| --- | --- |
| `pending` | The credit is awaiting settlement. If `settleAmount` is absent, the check uses `authAmount` for this state only. Repeat the read after the next batch. |
| `settled` | The credit reports `refundSettledSuccessfully` with a matching `settleAmount`. Bank posting can happen later. |
| `review` | Inspect `result.verification.fields` and the returned transaction. An explicit zero or conflicting settlement amount needs review, as does a held response code 4. |

If the provider also supplies a top-level `verification` field, its filtered value is available under `result.verification.providerValue`.

### Original billing details

Linked card refunds reuse populated billing and customer fields from the exact settled charge. The connector uses the original reference and the last four digits of the masked card. It omits unusable optional values and suppresses email receipts when copying an optional email address. When the merchant explicitly requires `customer.email`, the gateway receipt policy applies.

Merchants can keep using **Required refund billing fields** on their Executor connection or `AUTHORIZE_NET_REFUND_BILLING_FIELDS` in the standalone server. Supported paths are `billTo.firstName`, `billTo.lastName`, `billTo.company`, `billTo.address`, `billTo.city`, `billTo.state`, `billTo.zip`, `billTo.country`, `billTo.phoneNumber`, `billTo.faxNumber`, `customer.id`, and `customer.email`. If a configured field is missing or unusable on the original charge, the connector names the field and stops before submitting the refund.

A Transaction Key can authorize financial operations at Authorize.net. The operation catalog and runtime enforce read and write limits. Keep keys scoped to the intended merchant and environment. [Authorize.net credential setup](https://developer.authorize.net/hello_world/common_setup_questions.html)

## Audit recurring revenue

List subscriptions in ascending ID order and follow `result.coverage.nextOffset`. Authorize.net can report zero in `totalNumInResultSet` on later pages that still contain subscriptions. Use the first page's `coverage.totalMatching` and verify the number of distinct IDs across the pages. A short page can end the scan even when the provider total is unknown. The page metadata explains whether the next offset came from the provider total or the page size.

Use `get_subscription_schedules` for exact cadence, with smaller batches for spot checks. Every ID costs one Authorize.net read. Use `complete` and the per-ID outcomes to detect partial results. The gateway list can supply currency. An exact schedule read may omit it. Gateway failures include the sanitized provider code when Authorize.net supplies one.

Each client configuration or Executor installation uses one merchant connection. Use separate configurations to keep Sandbox and Production available at the same time.

## Coverage

The catalog accounts for 53 gateway request envelopes and every documented Webhooks REST route. It has 25 read and 30 write implementations, with 31 additional entries that explain unmet browser, account, or provider prerequisites. Multiple payment variants share a gateway request envelope.

Write operations cover saved-profile payments, capture, void and refund, fraud decisions, supported PayPal continuations, ARB, CIM metadata and webhook management. Availability depends on merchant capabilities. Fresh card or bank data, wallet payloads and form tokens belong in a protected payment flow. See [hosted payment handoffs](docs/hosted.md) and [coverage and verification](docs/coverage.md).

## Refund receipts and recovery

Executor records a fingerprint before dispatch. Equivalent normalized input on the same account and operation returns the existing receipt with `replayed: true`. Replays omit the original credit ID and diagnostics. Standalone MCP writes have no receipt store.

| Executor outcome | What to do |
| --- | --- |
| `succeeded` | The gateway approved a credit. Verify its settlement with `read`. |
| `not_submitted` | Check `error.phase`. Preflight stopped before submission, or the gateway rejected authentication during the write. Correct the cause and revalidate. |
| `provider_error` | The gateway rejected the refund. For reason 33, check `error.diagnostics.missingField` when available. Identical requests retain this outcome even if the underlying issue clears. |
| `in_flight` or `completion_unknown` | Stop submissions and check the credit. A held refund (response code 4) can settle later. If reporting still shows code 4, verification returns `review` even if the status says settled. |

If a write timed out or returned no credit ID, follow the [read-only recovery steps](skills/linked-refunds/SKILL.md#if-the-credit-id-is-missing). Treat IDs from non-2xx error bodies under `error.diagnostics.unverifiedGateway` as unverified. Never use another write to check status.

## Development

Requires Node.js 24. The runtime SDK and direct dependencies are pinned in `package.json`.

```sh
npm install --no-package-lock
npm run typecheck
npm run build:stdio
npm test
```

The tests use fake provider responses and an isolated SQLite fixture. The MCP smoke tests discover tools and run reads and writes against a mock gateway over stdio and Streamable HTTP. To deploy the Executor app into a private workspace, use the app-authoring guide to create an app ID, then deploy from the repository root using the signed-in CLI.

```sh
executor apps deploy --app <app-id> --files .
```

Verify the Sandbox connection and representative operations before publishing the same source through the community registry. Keep the Git commit and Executor deployment ID in the release record. [Executor documentation](https://executor.sh/docs)

## License

[MIT](LICENSE)
