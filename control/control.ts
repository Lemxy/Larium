// Контроль: обычный код без LLM. Решает, можно ли платить, и пишет audit log.
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { closedPaymentMandate, openPaymentMandate, paymentReceipt, readMandate } from './ap2.ts';

export type Product = { name: string; description: string; category: string; price: number; inStock: boolean; deliveryDate?: string };
export type PayStatus = 'success' | 'failed' | 'pending';
export type Deps = {
  getProduct(shopId: string, productId: string): Promise<Product | null>;
  createOrder(order: { purchaseId: string; shopId: string; productId: string; quantity: number }): Promise<{ orderId: string }>;
  pay(payment: { purchaseId: string; amount: number; description: string }): Promise<PayStatus>;
  refund(purchaseId: string): Promise<PayStatus>;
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
  `);

  const log = (type: string, purchaseId: string | null, message: string) =>
    db.prepare('INSERT INTO events (at, type, purchaseId, message) VALUES (?, ?, ?, ?)')
      .run(new Date().toISOString(), type, purchaseId, message);

  const row = (purchaseId: string): any => db.prepare('SELECT * FROM purchases WHERE purchaseId = ?').get(purchaseId);
  const view = (r: any) => ({
    purchaseId: r.purchaseId, status: r.status, total: r.total, reasonCode: r.reasonCode, shopId: r.shopId,
    productId: r.productId, quantity: r.quantity, reason: r.reason, deliverBy: r.deliverBy, product: JSON.parse(r.product),
    paymentMandate: r.paymentMandate ? JSON.parse(r.paymentMandate) : null,
    paymentReceipt: paymentReceipt(r),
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

  const mandate = () => {
    const m = stored();
    return m ? { ...readMandate(m.document), spent: spent(m.id), ap2: m.document } : null;
  };

  function setMandate(body: any) {
    const { budget, perPurchaseLimit, categories, validUntil } = body ?? {};
    if (!isMoney(budget) || !isMoney(perPurchaseLimit) || !Array.isArray(categories)
      || !categories.every((c) => CATEGORIES.includes(c))
      || typeof validUntil !== 'string' || !DATE.test(validUntil)) {
      throw new ApiError(400, 'bad_mandate', 'Нужны budget, perPurchaseLimit (целые тетри), categories, validUntil (ГГГГ-ММ-ДД)');
    }
    const document = openPaymentMandate({ budget, perPurchaseLimit, categories, validUntil });
    const data = JSON.stringify({ id: randomUUID(), document });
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
    let result: PayStatus = 'pending';
    try { result = await deps.refund(purchaseId); } catch (e) { log('refund_error', purchaseId, String(e)); }
    settleRefund(purchaseId, result);
  }

  function settleRefund(purchaseId: string, result: PayStatus) {
    if (row(purchaseId)?.status !== 'refunding') return;
    if (result === 'success') setStatus(purchaseId, 'refunded', 'Деньги вернулись', 'out_of_stock');
    if (result === 'failed') log('refund_failed', purchaseId, 'Банк отклонил возврат, нужна ручная проверка');
  }

  // 'pending' и неизвестный исход оставляют paying: деньги могли уйти, ждём callback от payment.
  async function settlePayment(purchaseId: string, result: PayStatus) {
    const r = row(purchaseId);
    if (r?.status !== 'paying') return;
    if (result === 'failed') return setStatus(purchaseId, 'failed', 'Банк отклонил платёж, деньги не списаны', 'declined');
    if (result !== 'success') return;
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
    db.prepare('UPDATE purchases SET paymentMandate = ?, mandateId = ? WHERE purchaseId = ?')
      .run(JSON.stringify(closedPaymentMandate(r)), stored()!.id, purchaseId);
    let result: PayStatus = 'pending';
    try {
      result = await deps.pay({ purchaseId, amount: r.total, description: JSON.parse(r.product).name });
    } catch (e) {
      log('payment_unknown', purchaseId, String(e));
    }
    await settlePayment(purchaseId, result);
  }

  async function purchase(body: any) {
    const { requestId, shopId, productId, quantity, reason = '', deliverBy = null } = body ?? {};
    if (![requestId, shopId, productId].every((v) => typeof v === 'string' && ID.test(v))
      || !Number.isInteger(quantity) || quantity < 1 || quantity > 100 || typeof reason !== 'string'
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

    // От этой строки до INSERT нет await: параллельные заявки не могут вместе превысить бюджет.
    const raced = existing();
    if (raced) return raced;
    const total = product.price * quantity;
    const purchaseId = randomUUID();
    let status = 'paying';
    let reasonCode = forbidden(product, deliverBy);
    if (reasonCode) status = 'rejected';
    else {
      const m = mandate()!;
      if (total > m.perPurchaseLimit || m.spent + total > m.budget) [status, reasonCode] = ['needs_confirmation', 'over_limit'];
    }
    db.prepare(`INSERT INTO purchases
      (purchaseId, requestId, shopId, productId, quantity, reason, status, total, reasonCode, product, mandateId, deliverBy)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(purchaseId, requestId, shopId, productId, quantity, reason.slice(0, 500), status, total, reasonCode,
        JSON.stringify(product), stored()?.id ?? null, deliverBy);
    const blocked = reasonCode === 'suspicious_description';
    log(blocked ? 'payment_blocked' : status, purchaseId, `${product.name}, ${total} тетри${reasonCode ? `, ${reasonCode}` : ''}`);
    if (status === 'paying') await execute(purchaseId);
    return get(purchaseId);
  }

  const waiting = (purchaseId: string) => {
    const p = get(purchaseId);
    if (p.status !== 'needs_confirmation') throw new ApiError(409, 'not_waiting', `Покупка в статусе ${p.status}`);
    return p;
  };

  async function confirm(purchaseId: string) {
    const p = waiting(purchaseId);
    const now = await deps.getProduct(p.shopId, p.productId);
    waiting(purchaseId); // пока ждали магазин, статус мог измениться
    // Ребёнок подтверждал конкретную цену: если товар изменился, платить нельзя.
    const code = !now || now.price * p.quantity !== p.total ? 'product_changed' : forbidden(now, p.deliverBy);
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
    const { purchaseId, operation, status } = body ?? {};
    if (!['payment', 'refund'].includes(operation) || !['success', 'failed', 'pending'].includes(status)) {
      throw new ApiError(400, 'bad_request', 'Нужны purchaseId, operation (payment|refund), status');
    }
    get(String(purchaseId));
    if (operation === 'refund') settleRefund(purchaseId, status);
    else await settlePayment(purchaseId, status);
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
