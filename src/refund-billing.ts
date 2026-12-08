import { z } from 'zod';
import { PreflightError } from './operation.js';

const fieldLimits = {
  'billTo.firstName': 50,
  'billTo.lastName': 50,
  'billTo.address': 60,
  'billTo.city': 40,
  'billTo.state': 40,
  'billTo.zip': 20,
  'billTo.country': 60,
  'customer.email': 255,
} as const;
const email = z.email();
const wireFields = Object.keys(fieldLimits).filter(isRefundBillingField);

export type RefundBillingField = keyof typeof fieldLimits;

function isRefundBillingField(field: string): field is RefundBillingField {
  return Object.hasOwn(fieldLimits, field);
}

export function parseRefundBillingFields(value: string | undefined): RefundBillingField[] {
  if (!value?.trim()) return [];
  const fields = value.split(',').map(field => field.trim()).filter(Boolean);
  if (!fields.every(isRefundBillingField)) throw new PreflightError('The merchant refund billing field setting contains an unknown field.');
  return [...new Set(fields)];
}

export function requiredRefundBilling(original: Record<string, unknown>, required: readonly RefundBillingField[] = []) {
  const customer: Record<string, string> = {};
  const billTo: Record<string, string> = {};
  const missing = [];
  // Gateway JSON follows the XSD sequence, regardless of configuration order.
  for (const path of wireFields.filter(field => required.includes(field))) {
    const parent = path === 'customer.email' ? 'customer' : 'billTo';
    const key = path.slice(parent.length + 1);
    const source = original[parent];
    const value = source && typeof source === 'object' && Object.hasOwn(source, key)
      ? (source as Record<string, unknown>)[key] : undefined;
    // The gateway documents billing fields as strings. A numeric ZIP may have lost leading zeroes.
    const text = typeof value === 'string' ? value.trim() : '';
    if (!text || text.length > fieldLimits[path] || /^[*xX]+$/.test(text) ||
      (path === 'customer.email' && !email.safeParse(text).success)) {
      missing.push(path);
      continue;
    }
    (parent === 'customer' ? customer : billTo)[key] = text;
  }
  if (missing.length) {
    throw new PreflightError('Original transaction billing fields unavailable: ' + missing.join(', ') + '.');
  }
  // Gateway JSON follows the XML order: customer precedes billTo.
  return {
    ...(Object.keys(customer).length ? { customer } : {}),
    ...(Object.keys(billTo).length ? { billTo } : {}),
  };
}
