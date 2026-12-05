// Контроль: обычный код без LLM. Решает, можно ли платить, и пишет audit log.
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { checkConfirmation, checkPurchase, checkReceipt, decoded, hash, parseOpenMandate, readMandate } from './ap2.ts';
import { asPublicJwk, verifyJws, type PublicJwk } from './jws.ts';

export type Product = { name: string; description: string; category: string; price: number; inStock: boolean; deliveryDate?: string };
export type PayStatus = 'success' | 'failed' | 'pending';
export type Deps = {
  getProduct(shopId: string, productId: string): Promise<Product | null>;
  createOrder(order: { purchaseId: string; shopId: string; productId: string; quantity: number }): Promise<{ orderId: string }>;
  pay(payment: { purchaseId: string; amount: number; description: string; reference: string }): Promise<{ status: PayStatus; receipt?: string | null }>;
  refund(purchaseId: string): Promise<{ status: PayStatus; receipt?: string | null }>;
  paymentKey(): Promise<PublicJwk | null>; // публичный ключ payment для проверки квитанций
  shopKey(): Promise<PublicJwk | null>; // публичный ключ магазинов для проверки checkout_jwt
};

export class ApiError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const CATEGORIES = ['grocery', 'pharmacy_otc', 'household', 'other']; // pharmacy_rx в мандат не входит никогда
const ID = /^[A-Za-z0-9_-]{1,64}$/;
// shortcut: список шаблонов ловит только грубые инъекции; главная защита в том, что цену, категорию и
// получателя берём не от агента. Расширять, когда появятся новые примеры.
const INJECTION = /ignore\s+(all\s+|the\s+|any\s+)?(previous|prior|above)|system\s*:|you are now|already approved|user (has )?approved|უგულებელყავი/i;

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const isMoney = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) > 0;
const today = () => new Date(Date.now() + 4 * 3600_000).toISOString().slice(0, 10); // дата в Тбилиси

export function createControl(dbPath: string, deps: Deps) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS mandate (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS purchases (
      purchaseId TEXT PRIMARY KEY, requestId TEXT UNIQUE NOT NULL, shopId TEXT NOT NULL, productId TEXT NOT NULL,
      quantity INTEGER NOT NULL, reason TEXT NOT NULL, status TEXT NOT NULL, total INTEGER NOT NULL,
      reasonCode TEXT, product TEXT NOT NULL, paid INTEGER NOT NULL DEFAULT 0, orderId TEXT,
      mandateId TEXT, deliverBy TEXT, paymentMandate TEXT);
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, type TEXT NOT NULL, purchaseId TEXT, message TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS owner_key (id INTEGER PRIMARY KEY CHECK (id = 1), jwk TEXT NOT NULL);
  `);
  // shortcut: миграций нет; колонки подписей добавляем к старой базе так, ошибка значит «уже есть».
  for (const column of ['receipt TEXT', 'confirmation TEXT', 'checkout TEXT', 'paymentMandateJws TEXT', 'refundReceipt TEXT']) {
    try { db.exec(`ALTER TABLE purchases ADD COLUMN ${column}`); } catch {}
  }

  const log = (type: string, purchaseId: string | null, message: string) =>
    db.prepare('INSERT INTO events (at, type, purchaseId, message) VALUES (?, ?, ?, ?)')
      .run(new Date().toISOString(), type, purchaseId, message);

  const row = (purchaseId: string): any => db.prepare('SELECT * FROM purchases WHERE purchaseId = ?').get(purchaseId);
  const view = (r: any) => ({
    purchaseId: r.purchaseId, status: r.status, total: r.total, reasonCode: r.reasonCode, shopId: r.shopId,
    productId: r.productId, quantity: r.quantity, reason: r.reason, deliverBy: r.deliverBy, product: JSON.parse(r.product),
    checkout: decoded(r.checkout),
    paymentMandate: r.paymentMandate ? JSON.parse(r.paymentMandate) : null,
    paymentMandateJws: r.paymentMandateJws ?? null,
    paymentReceipt: decoded(r.receipt),
    refundReceipt: decoded(r.refundReceipt),
    confirmation: r.confirmation ?? null,
  });
  const get = (purchaseId: string) => {
    const r = row(purchaseId);
    if (!r) throw new ApiError(404, 'not_found', 'Покупка не найдена');
    return view(r);
  };

  const setStatus = (purchaseId: string, status: string, message: string, reasonCode: string | null = null) => {
    db.prepare('UPDATE purchases SET status = ?, reasonCode = ? WHERE purchaseId = ?').run(status, reasonCode, purchaseId);
    log(status, purchaseId, message);
  };

  const stored = (): { id: string; document: any } | null => {
    const r: any = db.prepare('SELECT data FROM mandate WHERE id = 1').get();
    return r ? JSON.parse(r.data) : null;
  };

  // Бюджет считается отдельно по каждому мандату: новый мандат начинается с нуля.
  const spent = (mandateId: string): number => (db.prepare(
    "SELECT COALESCE(SUM(total), 0) AS s FROM purchases WHERE mandateId = ? AND status IN ('paying', 'paid', 'refunding')")
    .get(mandateId) as any).s;

  const ownerKey = (): PublicJwk | null => {
    const r: any = db.prepare('SELECT jwk FROM owner_key WHERE id = 1').get();
    return r ? JSON.parse(r.jwk) : null;
  };

  const mandate = () => {
    const m: any = stored();
    return m ? {
      ...readMandate(m.document), spent: spent(m.id), ap2: m.document, signature: m.jws ?? null,
      ownerKey: ownerKey(), agentKey: asPublicJwk(m.document.cnf?.jwk),
    } : null;
  };

  // Мандат подписывает ключ ребёнка (ES256). Первый ключ регистрируется при первом мандате и дальше не меняется:
  // даже с OWNER_TOKEN без этого ключа лимиты не поднять.
  // shortcut: смены ключа нет (новое устройство = новая база control); добавить, если будет время.
  function setMandate(body: any) {
    const key = ownerKey() ?? asPublicJwk(body?.key);
    if (!key) throw new ApiError(400, 'bad_key', 'Нужен публичный ключ ребёнка (JWK, EC P-256)');
    const document = verifyJws(body?.mandate, key);
    if (!document) throw new ApiError(403, 'bad_signature', 'Мандат не подписан ключом ребёнка');
    const limits = (() => { try { return parseOpenMandate(document); } catch { return null; } })();
    const { budget, perPurchaseLimit, categories, validUntil } = limits ?? ({} as any);
    if (!isMoney(budget) || !isMoney(perPurchaseLimit) || !Array.isArray(categories)
      || !categories.every((c: unknown) => typeof c === 'string' && CATEGORIES.includes(c))
      || typeof validUntil !== 'string' || !DATE.test(validUntil)) {
      throw new ApiError(400, 'bad_mandate', 'Нужны budget, perPurchaseLimit (целые тетри), categories, validUntil (ГГГГ-ММ-ДД)');
    }
    // Старый подписанный мандат нельзя прислать повторно: это сбросило бы потраченное.
    const previous: any = stored();
    if (document.iat <= (previous?.document?.iat ?? 0) || document.iat > Date.now() / 1000 + 300) {
      throw new ApiError(409, 'stale_mandate', 'Мандат старее действующего или из будущего');
    }
    if (!ownerKey()) {
      db.prepare('INSERT INTO owner_key (id, jwk) VALUES (1, ?)').run(JSON.stringify(key));
      log('owner_key_registered', null, JSON.stringify(key));
    }
    const data = JSON.stringify({ id: randomUUID(), document, jws: body.mandate });
    db.prepare('INSERT INTO mandate (id, data) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET data = excluded.data').run(data);
    log('mandate_changed', null, JSON.stringify(document));
    return mandate();
  }

  // Почему покупку нельзя делать совсем (даже с подтверждением).
  function forbidden(product: Product, deliverBy: string | null): string | null {
    const m = mandate();
    if (!m) return 'no_mandate';
    if (today() > m.validUntil) return 'mandate_expired';
    if (INJECTION.test(`${product.name}\n${product.description}`)) return 'suspicious_description';
    if (!m.categories.includes(product.category)) return 'category_not_allowed';
    if (!product.inStock) return 'out_of_stock';
    if (deliverBy && !(product.deliveryDate && product.deliveryDate <= deliverBy)) return 'delivery_too_late';
    return null;
  }

  async function startRefund(purchaseId: string, message: string) {
    setStatus(purchaseId, 'refunding', message, 'out_of_stock');
    let result: { status: PayStatus; receipt?: string | null } = { status: 'pending' };
    try { result = await deps.refund(purchaseId); } catch (e) { log('refund_error', purchaseId, String(e)); }
    await settleRefund(purchaseId, result.status, result.receipt);
  }

  // Возврат, как и платёж, засчитываем только по квитанции, подписанной payment.
  async function settleRefund(purchaseId: string, result: PayStatus, receipt: unknown) {
    if (row(purchaseId)?.status !== 'refunding' || result === 'pending') return;
    const key = await deps.paymentKey().catch(() => null);
    const r = row(purchaseId);
    if (r.status !== 'refunding') return;
    if (!checkReceipt(receipt, key, r, result, 'refund')) return void log('receipt_invalid', purchaseId, 'Квитанция возврата не прошла проверку подписи');
    db.prepare('UPDATE purchases SET refundReceipt = ? WHERE purchaseId = ?').run(receipt, purchaseId);
    if (result === 'success') setStatus(purchaseId, 'refunded', 'Деньги вернулись', 'out_of_stock');
    if (result === 'failed') log('refund_failed', purchaseId, 'Банк отклонил возврат, нужна ручная проверка');
  }

  // 'pending' и неизвестный исход оставляют paying: деньги могли уйти, ждём callback от payment.
  // Итог платежа принимаем только с квитанцией, подписанной ключом payment: подделанный callback её не подпишет.
  async function settlePayment(purchaseId: string, result: PayStatus, receipt: unknown) {
    if (row(purchaseId)?.status !== 'paying' || result === 'pending') return;
    const key = await deps.paymentKey().catch(() => null);
    const r = row(purchaseId);
    if (r.status !== 'paying') return;
    if (!checkReceipt(receipt, key, r, result)) return void log('receipt_invalid', purchaseId, 'Квитанция не прошла проверку подписи');
    db.prepare('UPDATE purchases SET receipt = ? WHERE purchaseId = ?').run(receipt, purchaseId);
    if (result === 'failed') return setStatus(purchaseId, 'failed', 'Банк отклонил платёж, деньги не списаны', 'declined');
    db.prepare('UPDATE purchases SET paid = 1 WHERE purchaseId = ?').run(purchaseId);
    try {
      // createOrder идемпотентен по purchaseId, поэтому повторный вызов из callback безопасен.
      const { orderId } = await deps.createOrder(r);
      if (row(purchaseId).status !== 'paying') return;
      db.prepare('UPDATE purchases SET orderId = ? WHERE purchaseId = ?').run(orderId, purchaseId);
      setStatus(purchaseId, 'paid', 'Оплачено, заказ принят');
    } catch (e) {
      // shortcut: при таймауте магазин мог принять заказ; деньги возвращаем без повторов и отмены заказа.
      if (row(purchaseId).status === 'paying') await startRefund(purchaseId, `Магазин не принял заказ: ${e}`);
    }
  }

  async function execute(purchaseId: string) {
    const r = row(purchaseId);
    db.prepare('UPDATE purchases SET mandateId = ? WHERE purchaseId = ?').run(stored()!.id, purchaseId);
    let result: { status: PayStatus; receipt?: string | null } = { status: 'pending' };
    try {
      const reference = hash(JSON.parse(r.paymentMandate)); // квитанция ссылается на закрытый мандат агента
      result = await deps.pay({ purchaseId, amount: r.total, description: JSON.parse(r.product).name, reference });
    } catch (e) {
      log('payment_unknown', purchaseId, String(e));
    }
    await settlePayment(purchaseId, result.status, result.receipt);
  }

  async function purchase(body: any) {
    const { requestId, shopId, productId, quantity, reason = '', deliverBy = null, checkout_jwt = null, payment_mandate = null } = body ?? {};
    if (![requestId, shopId, productId].every((v) => typeof v === 'string' && ID.test(v))
      || !Number.isInteger(quantity) || quantity < 1 || quantity > 100 || typeof reason !== 'string'
      || ![checkout_jwt, payment_mandate].every((v) => v === null || (typeof v === 'string' && v.length < 8192))
      || (deliverBy !== null && !(typeof deliverBy === 'string' && DATE.test(deliverBy)))) {
      throw new ApiError(400, 'bad_request', 'Нужны requestId, shopId, productId, quantity (1-100)');
    }
    const existing = () => {
      const r: any = db.prepare('SELECT * FROM purchases WHERE requestId = ?').get(requestId);
      if (!r) return null;
      if (r.shopId !== shopId || r.productId !== productId || r.quantity !== quantity) {
        throw new ApiError(409, 'request_id_reused', 'Этот requestId уже использован для другой покупки');
      }
      return view(r);
    };
    const before = existing();
    if (before) return before;

    const product = await deps.getProduct(shopId, productId);
    if (!product) throw new ApiError(404, 'no_product', 'Товар не найден в магазине');
    if (!isMoney(product.price) || !isMoney(product.price * quantity)) {
      throw new ApiError(502, 'bad_product', 'Магазин вернул неверную цену');
    }
    const shopKey = await deps.shopKey().catch(() => null);

    // От этой строки до INSERT нет await: параллельные заявки не могут вместе превысить бюджет.
    const raced = existing();
    if (raced) return raced;
    const total = product.price * quantity;
    const purchaseId = randomUUID();
    let status = 'paying';
    const m0 = mandate();
    let reasonCode = forbidden(product, deliverBy) ?? checkPurchase({
      checkoutJwt: checkout_jwt, paymentMandate: payment_mandate, shopKey, agentKey: m0?.agentKey ?? null,
      shopId, productId, quantity, total,
    });
    if (reasonCode) status = 'rejected';
    else {
      const m = mandate()!;
      if (total > m.perPurchaseLimit || m.spent + total > m.budget) [status, reasonCode] = ['needs_confirmation', 'over_limit'];
    }
    db.prepare(`INSERT INTO purchases
      (purchaseId, requestId, shopId, productId, quantity, reason, status, total, reasonCode, product, mandateId, deliverBy,
       checkout, paymentMandate, paymentMandateJws)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(purchaseId, requestId, shopId, productId, quantity, reason.slice(0, 500), status, total, reasonCode,
        JSON.stringify(product), stored()?.id ?? null, deliverBy, checkout_jwt,
        payment_mandate && JSON.stringify({ ...decoded(payment_mandate), jws: undefined }), payment_mandate);
    const blocked = ['suspicious_description', 'bad_checkout', 'bad_payment_mandate'].includes(reasonCode as string);
    log(blocked ? 'payment_blocked' : status, purchaseId, `${product.name}, ${total} тетри${reasonCode ? `, ${reasonCode}` : ''}`);
    if (status === 'paying') await execute(purchaseId);
    return get(purchaseId);
  }

  const waiting = (purchaseId: string) => {
    const p = get(purchaseId);
    if (p.status !== 'needs_confirmation') throw new ApiError(409, 'not_waiting', `Покупка в статусе ${p.status}`);
    return p;
  };

  // Подтверждение подписывает ключ ребёнка: конкретная покупка и сумма, не старше 10 минут.
  async function confirm(purchaseId: string, body: any) {
    const p = waiting(purchaseId);
    if (!checkConfirmation(body?.confirmation, ownerKey(), p)) {
      throw new ApiError(403, 'bad_signature', 'Подтверждение не подписано ключом ребёнка');
    }
    db.prepare('UPDATE purchases SET confirmation = ? WHERE purchaseId = ?').run(body.confirmation, purchaseId);
    const now = await deps.getProduct(p.shopId, p.productId);
    waiting(purchaseId); // пока ждали магазин, статус мог измениться
    // Ребёнок подтверждал конкретную цену: если товар изменился, платить нельзя.
    const expired = !(p.checkout?.exp > Date.now() / 1000); // магазин держит цену только до exp
    const code = !now || now.price * p.quantity !== p.total ? 'product_changed'
      : expired ? 'checkout_expired' : forbidden(now, p.deliverBy);
    if (code) setStatus(purchaseId, 'rejected', `Подтверждение отменено: ${code}`, code);
    else {
      setStatus(purchaseId, 'paying', 'Подтверждено человеком');
      await execute(purchaseId);
    }
    return get(purchaseId);
  }

  function reject(purchaseId: string) {
    waiting(purchaseId);
    setStatus(purchaseId, 'rejected', 'Отклонено человеком', 'owner_rejected');
    return get(purchaseId);
  }

  async function paymentCallback(body: any) {
    const { purchaseId, operation, status, receipt } = body ?? {};
    if (!['payment', 'refund'].includes(operation) || !['success', 'failed', 'pending'].includes(status)) {
      throw new ApiError(400, 'bad_request', 'Нужны purchaseId, operation (payment|refund), status');
    }
    get(String(purchaseId));
    if (operation === 'refund') await settleRefund(purchaseId, status, receipt);
    else await settlePayment(purchaseId, status, receipt);
    return get(purchaseId);
  }

  async function shopCallback(body: any) {
    const { purchaseId, orderId, status } = body ?? {};
    if (status !== 'out_of_stock') throw new ApiError(400, 'bad_request', 'Поддерживается только out_of_stock');
    get(String(purchaseId));
    const r = row(purchaseId);
    if (r.status === 'refunding' || r.status === 'refunded') return view(r); // повторный callback
    if (!r.paid || !['paying', 'paid'].includes(r.status) || (r.orderId && r.orderId !== orderId)) {
      throw new ApiError(409, 'bad_state', 'Для этой покупки нет оплаченного заказа');
    }
    await startRefund(purchaseId, 'Товара не оказалось, возвращаем деньги');
    return get(purchaseId);
  }

  return {
    mandate, setMandate, purchase, confirm, reject, get, paymentCallback, shopCallback,
    list: () => (db.prepare('SELECT * FROM purchases ORDER BY rowid').all() as any[]).map(view),
    events: (after: number) => db.prepare('SELECT * FROM events WHERE id > ? ORDER BY id').all(after),
    close: () => db.close(),
  };
}
