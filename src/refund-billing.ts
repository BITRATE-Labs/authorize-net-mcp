import { z } from 'zod';
import { PreflightError } from './operation.js';

// Authorize.net expects the customer address keys in schema order.
const billToLimits = {
  firstName: 50, lastName: 50, company: 50, address: 60, city: 40,
  state: 40, zip: 20, country: 60, phoneNumber: 25, faxNumber: 25,
} as const;
const emailAddress = z.email();
const configurableFields = [
  'billTo.firstName', 'billTo.lastName', 'billTo.address', 'billTo.city',
  'billTo.state', 'billTo.zip', 'billTo.country', 'customer.id', 'customer.email',
] as const;
export type RefundBillingField = (typeof configurableFields)[number];

export function parseRefundBillingFields(value: string | undefined): RefundBillingField[] {
  const requested = (value ?? '').split(',').map(field => field.trim()).filter(Boolean);
  const fields = configurableFields.filter(field => requested.includes(field));
  if (fields.length !== new Set(requested).size) {
    throw new PreflightError('The merchant refund billing field setting contains an unknown field.');
  }
  return fields;
}

function billingText(value: unknown, limit: number): string | undefined {
  if (typeof value !== 'string') return;
  const text = value.trim();
  if (text && text.length <= limit && !/^[*xX]+$/.test(text)) return text;
}

export function originalRefundBilling(original: Record<string, unknown>, required: readonly RefundBillingField[] = []) {
  const billing = original.billTo as Record<string, unknown> | undefined;
  const originalCustomer = original.customer as Record<string, unknown> | undefined;
  const billTo = Object.fromEntries(Object.entries(billToLimits).flatMap(([key, limit]) => {
    const value = billingText(billing?.[key], limit);
    return value === undefined ? [] : [[key, value]];
  }));
  const id = billingText(originalCustomer?.id, 20);
  const email = billingText(originalCustomer?.email, 255);
  const customer = {
    ...(id && /^[A-Za-z0-9]+$/.test(id) ? { id } : {}),
    ...(email && emailAddress.safeParse(email).success ? { email } : {}),
  };
  const missing = required.filter(field => {
    const [section, key] = field.split('.');
    return !Object.hasOwn(section === 'customer' ? customer : billTo, key!);
  });
  if (missing.length) {
    throw new PreflightError('Original transaction billing fields unavailable: ' + missing.join(', ') + '.');
  }

  return {
    ...(Object.keys(customer).length ? { customer } : {}),
    ...(Object.keys(billTo).length ? { billTo } : {}),
    // Copying an optional address must not opt the customer into a receipt.
    ...(customer.email && !required.includes('customer.email')
      ? { transactionSettings: { setting: [{ settingName: 'emailCustomer', settingValue: 'false' }] } }
      : {}),
  };
}
