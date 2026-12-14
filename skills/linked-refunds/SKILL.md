---
name: linked-refunds
description: Check a settled Authorize.Net payment, submit one authorized linked card or PayPal refund, and verify the credit or investigate an uncertain outcome.
---

# Linked refunds

Use one merchant connection throughout. A request to check status authorizes reads only. For a status check with a known credit ID, go straight to verification.

## Before a refund

1. Confirm the intended merchant, environment, original transaction ID, currency and exact amount. Use `describe_operation` for the current input contracts.
2. Use `read` with `get_transaction` and `{ "transId": "<original ID>" }`. Check the returned ID, payment type, `settledSuccessfully` status and `settleAmount`. Confirm currency separately if the provider omits it. For cards, the connector uses the original masked card and available billing details. Never supply card data, invented values or an alternate customer's details.
3. Check for previous credits, unresolved attempts, disputes and available refundable balance in the merchant's records and relevant gateway inventory. A charge can still look fully paid after a refund. Stop if the balance, target or authority is unclear.
4. Obtain explicit approval for that refund. Confirm the exact original and amount immediately before submission. Executor production also requires the human approval prompt.

## Submit once

Use `write` with `refund_transaction` for cards or `paypal_refund` for PayPal. The arguments are `transactionId` (original ID) and `amount` (a positive decimal string in the original currency). On an approval pause, resume the same request. Never rerun a program to continue it.

Save the first response privately, including the receipt state, `replayed`, `result.transactionResponse.transId` (credit ID), response code and available diagnostics. Omit billing details and credentials. A successful submission still needs a settlement check.

- `not_submitted` means preflight stopped the write or the gateway rejected authentication before processing. Correct the cause and revalidate before requesting another submission.
- `provider_error` means a definitive rejection. Inspect the first error and `error.diagnostics.missingField` when present. The same normalized request returns the existing receipt.
- `in_flight`, a held response (code 4), `completion_unknown` or a lost response requires read-only investigation. Do not repeat a write to look up its receipt. Do not change the amount, operation or account to bypass a receipt.
- A replay returns a stored outcome. It cannot establish the current credit status. Standalone writes have no Executor receipt protection.

## Verify a credit

Call `read` with the approved amount, original ID and distinct credit ID. These example values are fictional.

```json
{"operation":"verify_refund","args":{"transactionId":"10001","creditId":"90001","amount":"3.25"}}
```

Inspect `result.verification.status`. A successful tool call alone proves nothing about settlement.

- `settled` confirms the matching gateway credit. Report the batch time from `result.transaction.batch.settlementTimeUTC` if present. Customer bank posting remains separate.
- `pending` means the matching credit is awaiting settlement. Check `result.verification.amountField`. Pending credits may use `authAmount` if `settleAmount` is absent. Final settlement always requires `settleAmount`. Repeat only this read after the next batch.
- `review` lists missing, unexpected or inconsistent fields in `result.verification.fields`. Compare the transaction with the original approval and stop. A held credit still reporting response code 4 needs review even if its status says settled. Verification requires code 1 and a positive original reference. A failed lookup also leaves the refund unverified.

## If the credit ID is missing

Treat IDs in error diagnostics, especially `unverifiedGateway`, as candidates. Check `list_unsettled_transactions` and `list_settled_batches` around and after the attempt, then `list_batch_transactions` for each relevant batch. Follow paging, allow for delayed settlement, and check candidate credits with `verify_refund`. Match the attempt time and merchant records too, especially for repeated amounts. An empty page or a matching amount alone cannot resolve an uncertain submission. Report the checked window, any gaps and the remaining uncertainty. Never automatically retry.
