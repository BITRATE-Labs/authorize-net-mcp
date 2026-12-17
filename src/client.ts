import { asObject, PreflightError, refundReference, type BuildContext, type Operation } from "./operation.js";
import type { RefundBillingField } from "./refund-billing.js";

type Payload = Record<string, unknown>;
type NumberSource = { source?: string };
export type Environment = "sandbox" | "production";
const hosts: Record<Environment, string> = {
  sandbox: "apitest.authorize.net",
  production: "api.authorize.net",
};

const maxResponseBytes = 2 * 1024 * 1024;
const errorBodyTimeoutMs = 1_000;
const maxRequestBytes = 64 * 1024;
const maxWriteResultBytes = 128 * 1024;
const maxReadResultBytes = 1024 * 1024;
const restPath = /^\/rest\/v1\/(?:eventtypes|webhooks(?:\/[a-f0-9-]{36}(?:\/pings)?)?|notifications(?:\/[a-f0-9-]{36})?)(?:\?[^#]*)?$/i;
const authFailureCodes = new Set(["E00005", "E00006", "E00007", "E00008"]);
const processingErrorCodes = new Set(["E00001", "E00027", "E00049"]);
const definitiveRefundErrorCodes = new Set(["50", "51", "54", "55"]);

export type ErrorCode =
  | "invalid_input" | "unavailable" | "write_disabled" | "provider_rejected"
  | "credentials_rejected" | "provider_unavailable" | "invalid_response" | "completion_unknown";

type GatewayEvidence = {
  gatewayCode?: string;
  transactionResponseCode?: string;
  transactionErrorCodes?: string[];
  missingField?: string;
  transactionId?: string;
};
type FailureDiagnostics = GatewayEvidence & {
  stage: "fetch" | "http_response" | "decode" | "gateway" | "projection" | "output_size";
  httpStatus?: number;
  unverifiedGateway?: GatewayEvidence;
};

export class ClientError extends Error {
  diagnostics?: FailureDiagnostics;

  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly providerCode?: string,
    readonly providerTransactionId?: string,
  ) {
    super(providerCode ? `${message} [${providerCode}]` : message);
    this.name = "ClientError";
  }

  withDiagnostics(diagnostics: FailureDiagnostics): this {
    this.diagnostics = diagnostics;
    return this;
  }

  details() {
    return {
      code: this.code, message: this.message,
      ...(this.providerCode ? { providerCode: this.providerCode } : {}),
      ...(this.providerTransactionId ? { providerTransactionId: this.providerTransactionId } : {}),
      ...(this.diagnostics ? { diagnostics: this.diagnostics } : {}),
    };
  }
}

interface ClientConfig {
  environment: Environment;
  apiLoginId: string;
  transactionKey: string;
  fetch: typeof globalThis.fetch;
  signal?: AbortSignal;
  allowWrites?: boolean;
  onWriteDispatch?: () => void;
  refundBillingFields?: readonly RefundBillingField[];
  webhookOrigin?: string;
  hostedReturnOrigin?: string;
}

function encode(value: unknown): string {
  const body = JSON.stringify(value);
  if (new TextEncoder().encode(body).length > maxRequestBytes) {
    throw new ClientError("invalid_input", "The request exceeds the permitted size.");
  }
  return body;
}

async function decode(response: Response, signal?: AbortSignal): Promise<unknown> {
  if (response.status === 204 || response.body === null) return {};
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener("abort", cancel, { once: true });
  let json = "";
  let bytes = 0;
  try {
    signal?.throwIfAborted();
    while (true) {
      const chunk = await reader.read();
      signal?.throwIfAborted();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > maxResponseBytes) throw new Error("Response limit exceeded.");
      json += decoder.decode(chunk.value, { stream: true });
    }
    json += decoder.decode();
    return json === "" ? {} : JSON.parse(json, preserveProviderNumbers);
  } finally {
    signal?.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

function preserveProviderNumbers(key: string, value: unknown, context?: NumberSource): unknown {
  if (typeof value !== "number") return value;
  const source = context?.source;
  if (/(?:^id$|id$)/i.test(key) && /^\d+$/.test(source ?? String(value))) {
    if (source === undefined && !Number.isSafeInteger(value)) throw new Error("Unsafe provider ID.");
    return source ?? String(value);
  }
  if (/(?:amount|price|fee|balance)$/i.test(key)) {
    const decimal = source ?? String(value);
    if (!/^-?\d+(?:\.\d+)?$/.test(decimal)) throw new Error("Unexpected provider decimal.");
    return decimal;
  }
  return value;
}

function transactionWithOutcome(body: Payload): boolean {
  const response = body.transactionResponse;
  if (!response || typeof response !== "object" || Array.isArray(response)) return false;
  const result = response as Payload;
  return ["1", "2", "4"].includes(String(result.responseCode))
    && typeof result.transId === "string"
    && /^[0-9]+$/.test(result.transId)
    && result.transId !== "0";
}

function normalizeNumericCode(code: unknown): unknown {
  return typeof code === "number" ? String(code) : code;
}

function providerTransactionId(value: unknown): string | undefined {
  return typeof value === "string" && /^[1-9]\d{0,31}$/.test(value) ? value : undefined;
}

function refundErrorCodes(response: Payload, gatewayCode?: string) {
  const codes = Array.isArray(response.errors)
    ? response.errors.map((entry: unknown) => normalizeNumericCode(asObject(entry).errorCode))
      .filter((code: unknown): code is string => typeof code === "string" && /^\d{1,8}$/.test(code))
    : [];
  // A validation error with a credit reference or a different envelope may be contradictory.
  const missingRequiredField = gatewayCode === "E00027"
    && (response.transId === undefined || response.transId === "0")
    && Array.isArray(response.errors) && codes.length === response.errors.length
    && codes.length > 0 && codes.every((code) => code === "33");
  const definitiveError = missingRequiredField ? "33" : codes.find((code) => definitiveRefundErrorCodes.has(code));
  return { codes, definitiveError };
}

function refundResult(result: Payload, originalId: string, approvedEnvelope: boolean, gatewayCode?: string): Payload {
  const response = asObject(result.transactionResponse);
  const responseCode = normalizeNumericCode(response.responseCode);
  const transId = providerTransactionId(response.transId);
  const { codes, definitiveError } = refundErrorCodes(response, gatewayCode);
  if (responseCode === "2" || (responseCode === "3" && definitiveError)) {
    throw new ClientError("provider_rejected", "Authorize.net rejected the refund.", definitiveError ?? codes[0]);
  }
  // The credit has its own ID. Some gateways omit the original reference on the write response.
  const creditId = transId !== originalId ? transId : undefined;
  const reference = refundReference(response);
  const consistent = reference === undefined || reference === originalId;
  if (approvedEnvelope && creditId && consistent && (responseCode === "1" || responseCode === "4")) return result;
  throw uncertain(true, creditId);
}

function gatewayPayload(body: unknown, requestName?: string): Payload {
  const envelope = recordOrEmpty(body);
  const wrapper = requestName ? `${requestName.slice(0, -"Request".length)}Response` : undefined;
  return wrapper && Object.hasOwn(envelope, wrapper) && !Object.hasOwn(envelope, "messages")
    ? recordOrEmpty(envelope[wrapper]) : envelope;
}

function gatewayMessageCode(entries: unknown[], parse: (entry: unknown) => Payload): string | undefined {
  return entries
    .map((entry: unknown) => parse(entry).code)
    .find((code: unknown): code is string => typeof code === "string" && /^[EI]\d{5}$/.test(code));
}

function gatewayResult(body: unknown, requestName: string, writes: boolean, refundOriginalId?: string): Payload {
  const result = gatewayPayload(body, requestName);
  const messages = asObject(result.messages);
  if (messages.resultCode === "Ok") {
    if (refundOriginalId) return refundResult(result, refundOriginalId, true);
    if (writes && requestName === "createTransactionRequest" && !transactionWithOutcome(result)) {
      throw new Error("The transaction response lacks a confirmed outcome.");
    }
    return result;
  }
  return rejectedGatewayResult(result, messages, writes, refundOriginalId);
}

function rejectedGatewayResult(
  result: Payload, messages: Payload, writes: boolean, refundOriginalId?: string,
): Payload {
  if (messages.resultCode !== "Error" || !Array.isArray(messages.message)) {
    throw new Error("Malformed gateway result.");
  }
  const providerCode = gatewayMessageCode(messages.message, asObject);
  if (refundOriginalId && result.transactionResponse !== undefined) {
    return refundResult(result, refundOriginalId, false, providerCode);
  }
  if (providerCode && authFailureCodes.has(providerCode)) {
    throw new ClientError("credentials_rejected", "Authorize.net rejected the merchant credentials.", providerCode);
  }
  if (!refundOriginalId && transactionWithOutcome(result)) return result;
  if (!providerCode) throw new Error("Missing gateway error code.");
  if (writes && processingErrorCodes.has(providerCode)) throw uncertain(true);
  throw new ClientError("provider_rejected", "Authorize.net rejected this request.", providerCode);
}

function recordOrEmpty(value: unknown): Payload {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Payload : {};
}

const requiredFieldNames = new Map([
  ["card number", "payment.creditCard.cardNumber"],
  ["credit card number", "payment.creditCard.cardNumber"],
  ["expiration date", "payment.creditCard.expirationDate"],
  ["amount", "amount"],
  ["first name", "billTo.firstName"],
  ["last name", "billTo.lastName"],
  ["company", "billTo.company"],
  ["company name", "billTo.company"],
  ["address", "billTo.address"],
  ["city", "billTo.city"],
  ["state", "billTo.state"],
  ["state/province", "billTo.state"],
  ["zip", "billTo.zip"],
  ["zip code", "billTo.zip"],
  ["zip/postal code", "billTo.zip"],
  ["postal code", "billTo.zip"],
  ["country", "billTo.country"],
  ["phone", "billTo.phoneNumber"],
  ["phone number", "billTo.phoneNumber"],
  ["fax", "billTo.faxNumber"],
  ["fax number", "billTo.faxNumber"],
  ["customer id", "customer.id"],
  ["email", "customer.email"],
]);

function missingRequiredFieldName(errors: unknown): string | undefined {
  if (!Array.isArray(errors)) return undefined;
  for (const entry of errors) {
    const { errorCode, errorText } = recordOrEmpty(entry);
    if (normalizeNumericCode(errorCode) !== "33" || typeof errorText !== "string" || errorText.length > 128) continue;
    // Match a complete validation message and return only a known request field.
    const match = /^(?:the )?(?:(?:bill to|billing) )?([a-z /]+?) (?:cannot be left blank|is required)\.?$/i.exec(errorText.trim());
    const label = match?.[1].toLowerCase();
    const field = label && (requiredFieldNames.get(label) ?? requiredFieldNames.get(label.replace(/^customer /, "")));
    if (field) return field;
  }
}

function diagnosticErrorCodes(errors: unknown, selectedCode?: string) {
  const transactionErrorCodes = new Set<string>();
  if (selectedCode && /^\d{1,8}$/.test(selectedCode)) transactionErrorCodes.add(selectedCode);
  if (Array.isArray(errors)) {
    for (const entry of errors) {
      const code = normalizeNumericCode(recordOrEmpty(entry).errorCode);
      if (typeof code === "string" && /^\d{1,8}$/.test(code)) transactionErrorCodes.add(code);
      if (transactionErrorCodes.size === 8) break;
    }
  }
  return transactionErrorCodes;
}

function gatewayEvidence(body: unknown, requestName?: string, selectedCode?: string): GatewayEvidence {
  const result = gatewayPayload(body, requestName);
  const messages = recordOrEmpty(result.messages);
  if (messages.resultCode !== "Ok" && messages.resultCode !== "Error") return {};
  const transaction = recordOrEmpty(result.transactionResponse);
  const gatewayCode = Array.isArray(messages.message) ? gatewayMessageCode(messages.message, recordOrEmpty) : undefined;
  const responseCode = normalizeNumericCode(transaction.responseCode);
  const transactionErrorCodes = diagnosticErrorCodes(transaction.errors, selectedCode);
  const transId = providerTransactionId(transaction.transId);
  const missingField = selectedCode === "33" && responseCode === "3"
    ? missingRequiredFieldName(transaction.errors) : undefined;
  return {
    ...(missingField ? { missingField } : {}),
    ...(gatewayCode ? { gatewayCode } : {}),
    ...(typeof responseCode === "string" && /^[1-4]$/.test(responseCode) ? { transactionResponseCode: responseCode } : {}),
    ...(transactionErrorCodes.size ? { transactionErrorCodes: [...transactionErrorCodes] } : {}),
    ...(transId ? { transactionId: transId } : {}),
  };
}

function uncertain(writes: boolean, providerTransactionId?: string): ClientError {
  return writes
    ? new ClientError("completion_unknown", "The provider may have received the write. Reconcile its state before another submission.", undefined, providerTransactionId)
    : new ClientError("provider_unavailable", "The Authorize.net request did not complete.");
}

async function rejectHttpResponse(
  response: Response, signal: AbortSignal, writes: boolean, requestName?: string,
): Promise<never> {
  const httpStatus = response.status;
  // Treat an error body as evidence only. An intermediary may have supplied the response.
  const value = requestName
    ? await decode(response, AbortSignal.any([signal, AbortSignal.timeout(errorBodyTimeoutMs)])).catch(() => undefined)
    : undefined;
  if (!requestName) void response.body?.cancel().catch(() => {});
  const evidence = gatewayEvidence(value, requestName);
  const diagnostics = {
    stage: "http_response" as const, httpStatus,
    ...(Object.keys(evidence).length ? { unverifiedGateway: evidence } : {}),
  };
  if (httpStatus === 401) {
    throw new ClientError("credentials_rejected", "Authorize.net rejected the merchant credentials.").withDiagnostics(diagnostics);
  }
  if (!requestName && [400, 403, 404, 405, 422].includes(httpStatus)) {
    throw new ClientError("provider_rejected", `Authorize.net rejected this request (HTTP ${httpStatus}).`).withDiagnostics(diagnostics);
  }
  throw uncertain(writes).withDiagnostics(diagnostics);
}

function projectResult(
  operation: Extract<Operation, { status: "available" }>,
  input: unknown,
  payload: Payload,
  family: "gateway" | "rest",
  diagnostics?: { httpStatus: number; gatewayCode?: string },
): Payload {
  const writes = operation.kind === "write";
  try {
    const projected = operation.project(payload, input);
    const result = diagnostics ? { ...projected, diagnostics } : projected;
    if (new TextEncoder().encode(JSON.stringify(result)).length > (writes ? maxWriteResultBytes : maxReadResultBytes)) {
      if (writes) throw new Error("Result limit exceeded.");
      throw new ClientError("invalid_response", "The provider result exceeds the output size limit. Use a smaller page if paging is available.")
        .withDiagnostics({ stage: "output_size" });
    }
    return result;
  } catch (cause) {
    if (cause instanceof ClientError && cause.diagnostics?.stage === "output_size") throw cause;
    const evidence = family === "gateway" ? gatewayEvidence(payload) : {};
    const error = writes ? uncertain(true, evidence.transactionId)
      : new ClientError("invalid_response", "The provider result exceeded the operation output contract.");
    throw error.withDiagnostics({ stage: "projection", ...evidence });
  }
}

export function createClient(config: ClientConfig) {
  if (!Object.hasOwn(hosts, config.environment) || !config.apiLoginId || !config.transactionKey) {
    throw new ClientError("credentials_rejected", "A Sandbox or Production merchant connection is required.");
  }
  const origin = `https://${hosts[config.environment]}`;
  const auth = { name: config.apiLoginId, transactionKey: config.transactionKey };

  async function request(
    path: string, init: RequestInit, writes: boolean, requestName?: string, refundOriginalId?: string,
  ): Promise<{ value: unknown; httpStatus: number }> {
    const deadline = AbortSignal.timeout(15_000);
    const signal = config.signal ? AbortSignal.any([config.signal, deadline]) : deadline;
    if (signal.aborted) {
      throw new ClientError("provider_unavailable", "The request was canceled before dispatch.");
    }
    let response: Response;
    if (writes) config.onWriteDispatch?.();
    try {
      response = await config.fetch(`${origin}${path}`, { ...init, redirect: "manual", signal });
    } catch {
      throw uncertain(writes).withDiagnostics({ stage: "fetch" });
    }

    const httpStatus = response.status;
    if (!response.ok) return rejectHttpResponse(response, signal, writes, requestName);

    let value;
    try {
      value = await decode(response);
    } catch {
      const error = writes ? uncertain(true) : new ClientError("invalid_response", "Authorize.net returned an unexpected response.");
      throw error.withDiagnostics({ stage: "decode", httpStatus });
    }
    if (!requestName) return { value, httpStatus };
    try {
      return { value: gatewayResult(value, requestName, writes, refundOriginalId), httpStatus };
    } catch (failure) {
      const error = failure instanceof ClientError ? failure
        : writes ? uncertain(true) : new ClientError("invalid_response", "Authorize.net returned an unexpected response.");
      throw error.withDiagnostics({ stage: "gateway", httpStatus, ...gatewayEvidence(value, requestName, error.providerCode) });
    }
  }

  async function requestGateway(name: string, body: Payload, writes: boolean) {
    if (!/^[A-Za-z][A-Za-z0-9]*Request$/.test(name) || Object.hasOwn(body, "merchantAuthentication")) {
      throw new ClientError("invalid_input", "The operation request is invalid.");
    }
    const transaction = recordOrEmpty(body.transactionRequest);
    let refundOriginalId: string | undefined;
    if (writes && name === "createTransactionRequest" && transaction.transactionType === "refundTransaction") {
      if (typeof transaction.refTransId !== "string" || !transaction.refTransId) {
        throw new ClientError("invalid_input", "A linked refund needs the original transaction ID.");
      }
      refundOriginalId = transaction.refTransId;
    }
    const { value, httpStatus } = await request("/xml/v1/request.api", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: encode({ [name]: { merchantAuthentication: auth, ...body } }),
    }, writes, name, refundOriginalId);
    const payload = asObject(value);
    if (!refundOriginalId) return { payload };
    // Only approved and held credits reach here. A hold remains uncertain in the receipt.
    const { gatewayCode } = gatewayEvidence(payload, name);
    return { payload, diagnostics: { httpStatus, ...(gatewayCode ? { gatewayCode } : {}) } };
  }

  async function requestRest(
    method: "GET" | "POST" | "PUT" | "DELETE", path: string, body: Payload | undefined, writes: boolean,
  ): Promise<Payload> {
    if (!restPath.test(path) || (method === "GET") === writes) {
      throw new ClientError("invalid_input", "The operation route is invalid.");
    }
    const { value } = await request(path, {
      method,
      headers: {
        Authorization: `Basic ${btoa(`${auth.name}:${auth.transactionKey}`)}`,
        Accept: "application/json",
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body === undefined ? undefined : encode(body),
    }, writes);
    if (Array.isArray(value)) return { items: value };
    return asObject(value);
  }

  const context: BuildContext = {
    refundBillingFields: config.refundBillingFields,
    webhookOrigin: config.webhookOrigin,
    hostedReturnOrigin: config.hostedReturnOrigin,
    readTransaction: async (transId) =>
      asObject((await requestGateway("getTransactionDetailsRequest", { transId }, false)).payload.transaction),
    readPaypal: async (refTransId) => asObject((await requestGateway("createTransactionRequest", {
      transactionRequest: { transactionType: "getDetailsTransaction", refTransId },
    }, false)).payload.transactionResponse),
    readSubscription: async (subscriptionId) =>
      asObject((await requestGateway("ARBGetSubscriptionRequest", { subscriptionId, includeTransactions: true }, false)).payload.subscription),
    readCustomerProfile: async (customerProfileId) =>
      asObject((await requestGateway("getCustomerProfileRequest", { customerProfileId }, false)).payload.profile),
    readWebhook: (id) => requestRest("GET", `/rest/v1/webhooks/${id}`, undefined, false),
  };

  return {
    async authenticate() {
      await requestGateway("authenticateTestRequest", {}, false);
    },
    async execute(operation: Operation, args: unknown): Promise<Payload> {
      if (operation.status === "unavailable") {
        throw new ClientError("unavailable", operation.reason);
      }
      const writes = operation.kind === "write";
      if (writes && config.allowWrites !== true) {
        throw new ClientError("write_disabled", "This invocation is not authorized to write.");
      }

      const parsed = operation.input.safeParse(args);
      if (!parsed.success) {
        throw new ClientError("invalid_input", "Arguments do not match the operation schema.");
      }
      let wire;
      try {
        wire = await operation.build(parsed.data, context);
      } catch (error) {
        if (error instanceof ClientError) throw error;
        if (error instanceof PreflightError) throw new ClientError("invalid_input", error.message);
        throw new ClientError("invalid_input", "The operation failed its preflight checks.");
      }
      const { payload, diagnostics } = wire.family === "gateway"
        ? await requestGateway(wire.name, wire.body, writes)
        : { payload: await requestRest(wire.method, wire.path, wire.body, writes), diagnostics: undefined };
      return projectResult(operation, parsed.data, payload, wire.family, diagnostics);
    },
  };
}
