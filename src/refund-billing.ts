import { z } from 'zod';

// Authorize.net expects the customer address keys in schema order.
const billToLimits = {
  firstName: 50, lastName: 50, company: 50, address: 60, city: 40,
  state: 40, zip: 20, country: 60, phoneNumber: 25, faxNumber: 25,
} as const;
const emailAddress = z.email();

function billingText(value: unknown, limit: number): string | undefined {
  if (typeof value !== 'string') return;
  const text = value.trim();
  if (text && text.length <= limit && !/^[*xX]+$/.test(text)) return text;
}

export function originalRefundBilling(original: Record<string, unknown>) {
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
  return {
    ...(Object.keys(customer).length ? { customer } : {}),
    ...(Object.keys(billTo).length ? { billTo } : {}),
    // Email may be needed for validation. Including it does not opt the customer into a receipt.
    ...('email' in customer ? { transactionSettings: { setting: [{ settingName: 'emailCustomer', settingValue: 'false' }] } } : {}),
  };
}
