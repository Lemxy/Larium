// Мандаты в духе AP2 v0.2 (https://ap2-protocol.org/ap2/specification/): названия vct, ограничений и полей.
// НЕ соответствует AP2 полностью: нет SD-JWT, подписей ES256, ключа cnf, checkout_jwt и подписанных квитанций.
// Подтверждение человеком при превышении лимита AP2 не описывает, это наш шаг.
import { createHash } from 'node:crypto';

type Limits = { budget: number; perPurchaseLimit: number; categories: string[]; validUntil: string };
const CURRENCY = 'GEL';
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('base64url');
const now = () => Math.floor(Date.now() / 1000);

export const openPaymentMandate = (l: Limits) => ({
  vct: 'mandate.payment.open.1',
  constraints: [
    { type: 'payment.amount_range', currency: CURRENCY, max: l.perPurchaseLimit },
    { type: 'payment.budget', currency: CURRENCY, max: l.budget },
    { type: 'payment.execution_date', not_after: l.validUntil },
    { type: 'ge.larium.allowed_categories', allowed: l.categories }, // своё ограничение, в AP2 категорий нет
  ],
  iat: now(),
});

// Контроль принимает решения именно по ограничениям мандата.
export function readMandate(document: any): Limits {
  const get = (type: string) => document.constraints.find((c: any) => c.type === type);
  return {
    budget: get('payment.budget').max,
    perPurchaseLimit: get('payment.amount_range').max,
    categories: get('ge.larium.allowed_categories').allowed,
    validUntil: get('payment.execution_date').not_after,
  };
}

export const closedPaymentMandate = (p: any) => ({
  vct: 'mandate.payment.1',
  transaction_id: hash([p.purchaseId, p.shopId, p.productId, p.quantity, p.total]),
  payee: { id: p.shopId, name: p.shopId },
  payment_amount: { amount: p.total, currency: CURRENCY },
  payment_instrument: { id: 'tbc-sandbox-family', type: 'bank_transfer' },
  iat: now(),
});

export function paymentReceipt(row: any) {
  if (!row.paymentMandate) return null;
  const status = row.status === 'failed' ? 'Error' : row.paid ? 'Success' : null;
  if (!status) return null;
  return {
    status, iss: 'larium-control', reference: hash(JSON.parse(row.paymentMandate)),
    ...(status === 'Error' ? { error: 'payment_declined' } : { payment_id: row.purchaseId }),
  };
}
