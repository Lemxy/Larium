// Контроль: обычный код без LLM. Решает, можно ли платить, и пишет audit log.
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { checkConfirmation, checkPurchase, checkReceipt, checkRefundApproval, decoded, hash, parseOpenMandate, readMandate } from './ap2.ts';
import { firewall } from './firewall.ts';
import { asPublicJwk, verifyJws, type PublicJwk } from './jws.ts';
import { ADDRESS, SIGNATURE } from '../payment/solana.ts';

export type Product = { name: string; description: string; category: string; price: number; inStock: boolean; deliveryDate?: string };
export type PayStatus = 'success' | 'failed' | 'pending';
export type Deps = {
  getProduct(shopId: string, productId: string): Promise<Product | null>;
  createOrder(order: { purchaseId: string; shopId: string; productId: string; quantity: number }): Promise<{ orderId: string }>;
  pay(payment: { purchaseId: string; amount: number; description: string; reference: string }): Promise<{ status: PayStatus; receipt?: string | null }>;
  refund(purchaseId: string): Promise<{ status: PayStatus; receipt?: string | null }>;
  paymentKey(): Promise<PublicJwk | null>; // публичный ключ payment для проверки квитанций
  shopKey(): Promise<PublicJwk | null>; // публичный ключ магазинов для проверки checkout_jwt и решений по претензиям
  claim(c: { purchaseId: string; kind: string; note: string; approval: string; evidence: unknown }): Promise<{ decision_jwt?: string }>;
  wallet(path: string, body?: unknown): Promise<any>; // баланс и пополнения Solana в payment (/balance, /topups...)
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
const DISPUTES = ['not_delivered', 'damaged'];
const PHOTO = /^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/;
const MAX_PHOTO = 250_000; // знаков base64; страница уменьшает снимок перед отправкой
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
    CREATE TABLE IF NOT EXISTS disputes (
      purchaseId TEXT PRIMARY KEY, kind TEXT NOT NULL, note TEXT NOT NULL, photo TEXT, status TEXT NOT NULL,
      createdAt TEXT NOT NULL, approval TEXT);
  `);
  // shortcut: миграций нет; колонки подписей добавляем к старой базе так, ошибка значит «уже есть».
  try { db.exec('ALTER TABLE disputes ADD COLUMN shopDecision TEXT'); } catch {}
  for (const column of ['receipt TEXT', 'confirmation TEXT', 'checkout TEXT', 'paymentMandateJws TEXT', 'refundReceipt TEXT', 'checks TEXT', 'orderRef TEXT', 'orderNo INTEGER']) {
    try { db.exec(`ALTER TABLE purchases ADD COLUMN ${column}`); } catch {}
  }

  const log = (type: string, purchaseId: string | null, message: string) =>
    db.prepare('INSERT INTO events (at, type, purchaseId, message) VALUES (?, ?, ?, ?)')
      .run(new Date().toISOString(), type, purchaseId, message);

  const row = (purchaseId: string): any => db.prepare('SELECT * FROM purchases WHERE purchaseId = ?').get(purchaseId);
  const disputeRow = (purchaseId: string): any => db.prepare('SELECT * FROM disputes WHERE purchaseId = ?').get(purchaseId);
  // В списке покупок фото не отдаём: он большой и опрашивается каждые пару секунд, фото только в досье.
  const summary = (d: any) => d ? {
    kind: d.kind, note: d.note, status: d.status, createdAt: d.createdAt, hasPhoto: !!d.photo,
    shopReason: d.shopDecision ? (decoded(d.shopDecision) as any)?.reason ?? null : null,
  } : null;
  const view = (r: any) => ({
    dispute: summary(disputeRow(r.purchaseId)),
    purchaseId: r.purchaseId, orderRef: r.orderRef ?? null, orderNo: r.orderNo ?? null, status: r.status, total: r.total, reasonCode: r.reasonCode, shopId: r.shopId,
    productId: r.productId, quantity: r.quantity, reason: r.reason, deliverBy: r.deliverBy, product: JSON.parse(r.product),
    checkout: decoded(r.checkout),
    paymentMandate: r.paymentMandate ? JSON.parse(r.paymentMandate) : null,
    paymentMandateJws: r.paymentMandateJws ?? null,
    paymentReceipt: decoded(r.receipt),
    refundReceipt: decoded(r.refundReceipt),
    confirmation: r.confirmation ?? null,
    checks: r.checks ? JSON.parse(r.checks) : [],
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
    const { budget, categories, validUntil } = limits ?? ({} as any);
    // Дату в прошлом не запрещаем: такой мандат просто ничего не разрешает (так проверяется истёкший мандат).
    if (!isMoney(budget) || !Array.isArray(categories)
      || !categories.length || !categories.every((c: unknown) => typeof c === 'string' && CATEGORIES.includes(c))
      || typeof validUntil !== 'string' || !DATE.test(validUntil)) {
      throw new ApiError(400, 'bad_mandate', 'Нужны budget (целые тетри), хотя бы одна категория, validUntil (ГГГГ-ММ-ДД)');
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

  // Почему покупку нельзя делать совсем (даже с подтверждением). Подписи проверяются только при заявке.
  const forbidden = (product: Product, quantity: number, deliverBy: string | null) =>
    firewall({ product, mandate: mandate(), quantity, deliverBy, today: today() }).find((c) => c.verdict === 'block')?.code ?? null;

  async function startRefund(purchaseId: string, message: string, reasonCode = 'out_of_stock') {
    setStatus(purchaseId, 'refunding', message, reasonCode);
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
    if (result === 'success') setStatus(purchaseId, 'refunded', 'Деньги вернулись', r.reasonCode);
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
    if (result === 'failed') {
      // Нехватку денег payment пишет в подписанную квитанцию: тогда агент просит ребёнка пополнить баланс.
      if (decoded(receipt as string)?.error === 'insufficient_funds') {
        return setStatus(purchaseId, 'failed', 'Не хватает денег на балансе семьи, деньги не списаны', 'insufficient_funds');
      }
      return setStatus(purchaseId, 'failed', 'Банк отклонил платёж, деньги не списаны', 'declined');
    }
    db.prepare('UPDATE purchases SET paid = 1 WHERE purchaseId = ?').run(purchaseId);
    try {
      // createOrder идемпотентен по purchaseId, поэтому повторный вызов из callback безопасен.
      const { orderId } = await deps.createOrder(r);
      if (row(purchaseId).status !== 'paying') return;
      db.prepare('UPDATE purchases SET orderId = ? WHERE purchaseId = ?').run(orderId, purchaseId);
      setStatus(purchaseId, 'paid', 'Оплачено, заказ принят');
    } catch (e) {
      // shortcut: при таймауте магазин мог принять заказ; деньги возвращаем без повторов и отмены заказа.
      if (row(purchaseId).status === 'paying') await startRefund(purchaseId, `Магазин не принял заказ: ${e}`, 'order_failed');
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
    const { requestId, shopId, productId, quantity, reason = '', deliverBy = null, checkout_jwt = null, payment_mandate = null, orderRef = null } = body ?? {};
    if (![requestId, shopId, productId].every((v) => typeof v === 'string' && ID.test(v))
      || !Number.isInteger(quantity) || quantity < 1 || quantity > 100 || typeof reason !== 'string'
      || ![checkout_jwt, payment_mandate].every((v) => v === null || (typeof v === 'string' && v.length < 8192))
      || (deliverBy !== null && !(typeof deliverBy === 'string' && DATE.test(deliverBy)))
      || (orderRef !== null && !(typeof orderRef === 'string' && ID.test(orderRef)))) {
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
    const checks = firewall({
      product, mandate: m0, quantity, deliverBy, today: today(),
      signatureError: m0 ? checkPurchase({
        checkoutJwt: checkout_jwt, paymentMandate: payment_mandate, shopKey, agentKey: m0.agentKey,
        shopId, productId, quantity, total,
      }) : undefined,
    });
    const failed = checks.find((c) => c.verdict === 'block') ?? checks.find((c) => c.verdict === 'hold');
    // Номер заказа для мамы: покупки одного сообщения (orderRef от агента) идут под одним номером.
    const sameOrder: any = orderRef && db.prepare('SELECT orderNo FROM purchases WHERE orderRef = ? AND orderNo IS NOT NULL LIMIT 1').get(orderRef);
    const orderNo = sameOrder?.orderNo ?? (db.prepare('SELECT COALESCE(MAX(orderNo), 0) + 1 AS n FROM purchases').get() as any).n;
    const reasonCode = failed?.code ?? null;
    if (failed) status = failed.verdict === 'block' ? 'rejected' : 'needs_confirmation';
    db.prepare(`INSERT INTO purchases
      (purchaseId, requestId, shopId, productId, quantity, reason, status, total, reasonCode, product, mandateId, deliverBy,
       checkout, paymentMandate, paymentMandateJws, checks, orderRef, orderNo)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(purchaseId, requestId, shopId, productId, quantity, reason.slice(0, 500), status, total, reasonCode,
        JSON.stringify(product), stored()?.id ?? null, deliverBy, checkout_jwt,
        payment_mandate && JSON.stringify({ ...decoded(payment_mandate), jws: undefined }), payment_mandate, JSON.stringify(checks),
        orderRef, orderNo);
    const blocked = ['hidden_text', 'suspicious_description', 'bad_checkout', 'bad_payment_mandate'].includes(reasonCode as string);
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
      : expired ? 'checkout_expired' : forbidden(now, p.quantity, p.deliverBy);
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

  // Проблема после доставки. Заявить может мама, деньги возвращаются только после подписи ребёнка.
  function openDispute(purchaseId: string, body: any) {
    const p = get(purchaseId);
    const { kind, note = '', photo = null } = body ?? {};
    if (!DISPUTES.includes(kind) || typeof note !== 'string' || note.length > 300
      || (photo !== null && !(typeof photo === 'string' && photo.length <= MAX_PHOTO && PHOTO.test(photo)))) {
      throw new ApiError(400, 'bad_request', 'Нужны kind (not_delivered|damaged), note до 300 знаков, photo в JPEG');
    }
    if (p.status !== 'paid') throw new ApiError(409, 'bad_state', 'Жалоба только на оплаченную покупку');
    if (p.dispute) throw new ApiError(409, 'dispute_exists', 'Жалоба на эту покупку уже есть');
    db.prepare("INSERT INTO disputes (purchaseId, kind, note, photo, status, createdAt) VALUES (?, ?, ?, ?, 'open', ?)")
      .run(purchaseId, kind, note, photo, new Date().toISOString());
    log('dispute_opened', purchaseId, `${kind}: ${note}`);
    return get(purchaseId);
  }

  // Досье для человека: заказ, подписи и квитанции, жалоба с фото, все записи журнала по покупке.
  function dossier(purchaseId: string) {
    const purchase = get(purchaseId);
    const d = disputeRow(purchaseId);
    return {
      purchase,
      dispute: d ? {
        ...summary(d), photo: d.photo, approval: d.approval,
        // Тот же файл фото в другой жалобе: признак, что снимок не с этой доставки. Сравниваем байты, не похожесть.
        photoReusedIn: d.photo ? db.prepare('SELECT purchaseId FROM disputes WHERE photo = ? AND purchaseId != ?').all(d.photo, purchaseId).map((x: any) => x.purchaseId) : [],
      } : null,
      events: db.prepare('SELECT * FROM events WHERE purchaseId = ? ORDER BY id').all(purchaseId),
    };
  }

  const openCase = (purchaseId: string) => {
    const p = get(purchaseId);
    if (p.dispute?.status !== 'open' || p.status !== 'paid') throw new ApiError(409, 'not_waiting', 'Нет открытой жалобы');
    return p;
  };

  // Ребёнок подписывает претензию, решает магазин. Деньги возвращаются, только если магазин подписал «accepted».
  async function claimDispute(purchaseId: string, body: any) {
    const p = openCase(purchaseId);
    if (!checkRefundApproval(body?.approval, ownerKey(), p)) {
      throw new ApiError(403, 'bad_signature', 'Претензия не подписана ключом ребёнка');
    }
    // Одна отправка: параллельный повтор не пройдёт условие status = 'open'.
    if (!db.prepare("UPDATE disputes SET status = 'sent', approval = ? WHERE purchaseId = ? AND status = 'open'").run(body.approval, purchaseId).changes) {
      throw new ApiError(409, 'not_waiting', 'Нет открытой жалобы');
    }
    const d = disputeRow(purchaseId);
    const x = body?.evidence?.inspection;
    const verdict = (v: unknown) => ['yes', 'no', 'unclear'].includes(v as string);
    const inspection = x && verdict(x.matches) && verdict(x.damage) && typeof x.screen === 'boolean'
      ? { matches: x.matches, damage: x.damage, screen: x.screen } : null;
    log('dispute_sent', purchaseId, `Претензия отправлена магазину${inspection ? ', с заключением о фото' : ''}`);
    let decision: any = null;
    try {
      const { decision_jwt } = await deps.claim({ purchaseId, kind: d.kind, note: d.note, approval: body.approval, evidence: { photo: !!d.photo, inspection } });
      decision = verifyJws(decision_jwt, await deps.shopKey());
      if (decision?.iss !== p.shopId || decision.purchase_id !== purchaseId || !['accepted', 'rejected'].includes(decision.decision)) throw new Error('bad decision signature');
      db.prepare('UPDATE disputes SET shopDecision = ? WHERE purchaseId = ?').run(decision_jwt, purchaseId);
    } catch (e) {
      db.prepare("UPDATE disputes SET status = 'open' WHERE purchaseId = ?").run(purchaseId); // можно отправить ещё раз
      log('dispute_error', purchaseId, `Магазин не ответил на претензию: ${e}`);
      throw new ApiError(502, 'shop_unavailable', 'Магазин не ответил на претензию');
    }
    if (decision.decision === 'rejected') {
      db.prepare("UPDATE disputes SET status = 'shop_rejected' WHERE purchaseId = ?").run(purchaseId);
      log('dispute_rejected', purchaseId, `Магазин отклонил претензию: ${decision.reason}`);
      return get(purchaseId);
    }
    db.prepare("UPDATE disputes SET status = 'approved' WHERE purchaseId = ?").run(purchaseId);
    log('dispute_accepted', purchaseId, `Магазин принял претензию: ${decision.reason}`);
    await startRefund(purchaseId, 'Магазин принял претензию, возвращает деньги', 'dispute');
    return get(purchaseId);
  }

  function declineDispute(purchaseId: string) {
    openCase(purchaseId);
    db.prepare("UPDATE disputes SET status = 'declined' WHERE purchaseId = ?").run(purchaseId);
    log('dispute_declined', purchaseId, 'Ребёнок отклонил жалобу');
    return get(purchaseId);
  }

  // Пополнение через Solana: control только пропускает запросы агента в payment и пишет их в журнал.
  // Сумму в Devnet проверяет payment сам; агент приносит лишь подпись найденной транзакции.
  async function topup(reference: string) {
    const t = await deps.wallet(`/topups/${reference}`);
    if (!t) throw new ApiError(404, 'not_found', 'Нет такого запроса на пополнение');
    return t;
  }

  async function requestTopup(body: any) {
    const { amount } = body ?? {};
    if (!isMoney(amount) || amount > 100_000) throw new ApiError(400, 'bad_request', 'Нужна сумма amount в тетри, не больше 1000 ₾');
    const t = await deps.wallet('/topups', { amount });
    log('topup_requested', null, `Запрос пополнения ${amount / 100} ₾ = ${t.usdc / 1e6} USDC в Solana Devnet, reference ${t.reference}`);
    return t;
  }

  async function confirmTopup(reference: string, body: any) {
    const { signature } = body ?? {};
    if (!ADDRESS.test(reference) || typeof signature !== 'string' || !SIGNATURE.test(signature)) {
      throw new ApiError(400, 'bad_request', 'Нужны reference и signature транзакции (base58)');
    }
    const before = await topup(reference);
    if (before.status === 'credited') return before;
    let t;
    try {
      t = await deps.wallet(`/topups/${reference}/confirm`, { signature });
    } catch (e) {
      log('topup_rejected', null, `Транзакция ${signature} не подходит к reference ${reference}: ${e}`);
      throw new ApiError(409, 'topup_not_verified', 'Транзакция не найдена в Devnet или сумма не совпала');
    }
    log('topup_credited', null, `Пополнение ${t.amount / 100} ₾ зачислено, транзакция Devnet ${signature}`);
    return t;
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
    // Деньги и так возвращаются целиком: открытая жалоба на эту покупку больше не ждёт решения ребёнка.
    if (db.prepare("UPDATE disputes SET status = 'closed' WHERE purchaseId = ? AND status = 'open'").run(purchaseId).changes) {
      log('dispute_closed', purchaseId, 'Жалоба закрыта: товара нет, деньги возвращаются');
    }
    await startRefund(purchaseId, 'Товара не оказалось, возвращаем деньги');
    return get(purchaseId);
  }

  return {
    mandate, setMandate, purchase, confirm, reject, get, paymentCallback, shopCallback,
    openDispute, dossier, claimDispute, declineDispute, requestTopup, confirmTopup, topup,
    balance: () => deps.wallet('/balance'),
    topups: () => deps.wallet('/topups'),
    list: () => (db.prepare('SELECT * FROM purchases ORDER BY rowid').all() as any[]).map(view),
    events: (after: number) => db.prepare('SELECT * FROM events WHERE id > ? ORDER BY id').all(after),
    close: () => db.close(),
  };
}
