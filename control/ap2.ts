// Мандаты в духе AP2 v0.2 (https://ap2-protocol.org/ap2/specification/): названия vct, ограничений и полей.
// Цепочка подписей ES256 (компактный JWS):
//   ребёнок подписывает открытый мандат, в cnf которого ключ агента;
//   магазин подписывает checkout_jwt (корзина и цена);
//   агент своим ключом подписывает закрытый мандат с transaction_id = sha256(checkout_jwt);
//   payment подписывает квитанции платежа и возврата.
// НЕ полный AP2: нет SD-JWT (выборочное раскрытие), мандаты в JSON, а не в формате SD-JWT VC.
// Подтверждение человеком при превышении лимита AP2 не описывает, это наш шаг (ge.larium.confirmation.1).
import { createHash } from 'node:crypto';
import { asPublicJwk, decodeJws, verifyJws, type PublicJwk } from './jws.ts';

type Limits = { budget: number; perPurchaseLimit: number; categories: string[]; validUntil: string };
const CURRENCY = 'GEL';
export const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('base64url');
const now = () => Math.floor(Date.now() / 1000);

export const openPaymentMandate = (l: Limits, agentKey: PublicJwk, iat = now()) => ({
  vct: 'mandate.payment.open.1',
  cnf: { jwk: agentKey }, // закрытые мандаты по этому открытому подписывает только этот агент
  constraints: [
    { type: 'payment.amount_range', currency: CURRENCY, max: l.perPurchaseLimit },
    { type: 'payment.budget', currency: CURRENCY, max: l.budget },
    { type: 'payment.execution_date', not_after: l.validUntil },
    { type: 'ge.larium.allowed_categories', allowed: l.categories }, // своё ограничение, в AP2 категорий нет
  ],
  iat,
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

export const checkoutHash = (checkoutJwt: string) => createHash('sha256').update(checkoutJwt).digest('base64url');

// Закрытый мандат строит агент из checkout_jwt магазина и подписывает своим ключом.
export const closedPaymentMandate = (checkoutJwt: string, checkout: any) => ({
  vct: 'mandate.payment.1',
  transaction_id: checkoutHash(checkoutJwt),
  payee: { id: checkout.merchant.id, name: checkout.merchant.name },
  payment_amount: { amount: checkout.total.amount, currency: CURRENCY },
  payment_instrument: { id: 'tbc-sandbox-family', type: 'bank_transfer' },
  iat: now(),
});

const TYPES = ['payment.amount_range', 'payment.budget', 'payment.execution_date', 'ge.larium.allowed_categories'];

// Открытый мандат от ребёнка: ровно наши четыре ограничения, иначе часть его условий мы бы молча не проверяли.
export function parseOpenMandate(document: any): Limits | null {
  if (document?.vct !== 'mandate.payment.open.1' || !asPublicJwk(document.cnf?.jwk)
    || !Number.isSafeInteger(document.iat) || !Array.isArray(document.constraints)
    || document.constraints.length !== TYPES.length || !TYPES.every((t) => document.constraints.some((c: any) => c?.type === t))) return null;
  return readMandate(document);
}

// Покупку можно оплатить, только если корзину подписал магазин, а закрытый мандат над ней подписал агент из cnf.
export function checkPurchase(o: {
  checkoutJwt: unknown; paymentMandate: unknown; shopKey: PublicJwk | null; agentKey: PublicJwk | null;
  shopId: string; productId: string; quantity: number; total: number;
}): string | null {
  const c = verifyJws(o.checkoutJwt, o.shopKey);
  const item = c?.items?.length === 1 ? c.items[0] : null;
  if (!c || c.merchant?.id !== o.shopId || item?.productId !== o.productId || item?.quantity !== o.quantity
    || c.total?.amount !== o.total || c.total?.currency !== CURRENCY || !(c.exp > now())) return 'bad_checkout';
  const m = verifyJws(o.paymentMandate, o.agentKey);
  if (!m || m.vct !== 'mandate.payment.1' || m.transaction_id !== checkoutHash(o.checkoutJwt as string)
    || m.payee?.id !== o.shopId || m.payment_amount?.amount !== o.total || m.payment_amount?.currency !== CURRENCY) return 'bad_payment_mandate';
  return null;
}

// Квитанция payment должна быть подписана его ключом и совпадать с закрытым мандатом этой покупки.
export function checkReceipt(jws: unknown, key: PublicJwk | null, row: any, result: 'success' | 'failed', operation = 'payment') {
  const r = verifyJws(jws, key);
  return !!r && r.operation === operation && r.payment_id === row.purchaseId && r.reference === hash(JSON.parse(row.paymentMandate))
    && r.amount?.amount === row.total && r.amount?.currency === CURRENCY && r.status === (result === 'success' ? 'Success' : 'Error');
}

export const confirmation = (p: { purchaseId: string; total: number }, iat = now()) =>
  ({ vct: 'ge.larium.confirmation.1', purchase_id: p.purchaseId, amount: { amount: p.total, currency: CURRENCY }, iat });

export function checkConfirmation(jws: unknown, key: PublicJwk | null, p: { purchaseId: string; total: number }) {
  const c = verifyJws(jws, key);
  return !!c && c.vct === 'ge.larium.confirmation.1' && c.purchase_id === p.purchaseId && c.amount?.amount === p.total
    && c.amount?.currency === CURRENCY && Number.isSafeInteger(c.iat) && Math.abs(now() - c.iat) <= 600; // старое не принимаем
}

// Возврат по жалобе тоже одобряет ребёнок. Отдельный vct: подтверждение оплаты нельзя выдать за возврат.
export const refundApproval = (p: { purchaseId: string; total: number }, iat = now()) =>
  ({ ...confirmation(p, iat), vct: 'ge.larium.refund.1' });

export function checkRefundApproval(jws: unknown, key: PublicJwk | null, p: { purchaseId: string; total: number }) {
  const c = verifyJws(jws, key);
  return !!c && c.vct === 'ge.larium.refund.1' && c.purchase_id === p.purchaseId && c.amount?.amount === p.total
    && c.amount?.currency === CURRENCY && Number.isSafeInteger(c.iat) && Math.abs(now() - c.iat) <= 600;
}

// Для показа: в покупке может лежать и отклонённая, испорченная подпись, она не должна ломать список.
export function decoded(jws: string | null) {
  try { return jws ? { ...decodeJws(jws), jws } : null; } catch { return null; }
}
