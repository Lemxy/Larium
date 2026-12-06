// Мок-магазины для демо: три вымышленных магазина из catalog.json. Запуск: node run.ts shop
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { newSigningKey, publicJwk, signJws } from '../control/jws.ts';

type Item = {
  productId: string; name: string; category: string; price: number; deliveryDays: number;
  description?: string; demo?: { outOfStockAfterOrder?: boolean };
};
type Catalog = { shops: { shopId: string; name: string; products: Item[] }[] };
type Callback = (event: { purchaseId: string; orderId: string; status: 'out_of_stock' }) => Promise<void>;

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const dayInTbilisi = (offset: number, now = Date.now()) =>
  new Date(now + 4 * 3600_000 + offset * 86_400_000).toISOString().slice(0, 10);

// МОК: правило магазина по претензиям. Настоящий магазин решал бы сам, у нас решение по заключению о фото,
// которое Larium прикладывает к претензии. Без заключения (нет ключа Gemini) фото «смотрит сотрудник» и принимает.
export type Evidence = { photo: boolean; inspection: { matches: string; damage: string; screen: boolean } | null };
export function claimDecision(kind: string, e: Evidence): { decision: 'accepted' | 'rejected'; reason: string } {
  const reject = (reason: string) => ({ decision: 'rejected' as const, reason });
  if (kind === 'not_delivered') return { decision: 'accepted', reason: 'no_delivery_proof' };
  if (!e.photo) return reject('no_photo');
  const x = e.inspection;
  if (!x) return { decision: 'accepted', reason: 'checked_by_staff' };
  if (x.screen) return reject('photo_from_screen');
  if (x.matches !== 'yes') return reject('photo_not_matching');
  if (x.damage !== 'yes') return reject('no_damage_visible');
  return { decision: 'accepted', reason: 'damage_confirmed' };
}

// Этапы заказа для отслеживания у мамы.
export const STAGES = ['ordered', 'collected', 'packed', 'shipped', 'delivered'] as const;

// shortcut: один ключ на все три мок-магазина и новый при каждом запуске; у настоящего магазина свой постоянный ключ.
// МОК: этапы заказа идут сами по таймеру stageMs (по умолчанию 30 секунд на этап, чтобы показать на демо),
// настоящий магазин сообщал бы их сам.
export function createShops(catalog: Catalog, callback: Callback, callbackDelayMs = 3000, signingKey = newSigningKey(), stageMs = 30_000) {
  const outOfStock = new Set<string>();
  const orders = new Map<string, { orderId: string; key: string; at: number }>(); // purchaseId -> заказ, повтор не создаёт второй
  const claims = new Map<string, string>(); // purchaseId -> подписанное решение, повтор получает то же
  const stage = (at: number) => STAGES[Math.min(STAGES.length - 1, Math.floor((Date.now() - at) / stageMs))];
  const view = (shopId: string, shopName: string, p: Item) => ({
    shopId, shopName, productId: p.productId, name: p.name, description: p.description ?? p.name,
    category: p.category, price: p.price, inStock: !outOfStock.has(`${shopId}/${p.productId}`),
    deliveryDate: dayInTbilisi(p.deliveryDays),
  });
  const all = () => catalog.shops.flatMap((s) => s.products.map((p) => ({ item: p, product: view(s.shopId, s.name, p) })));
  const find = (shopId: string, productId: string) => all().find((x) => x.product.shopId === shopId && x.product.productId === productId);

  function order(body: any) {
    const { purchaseId, shopId, productId, quantity } = body ?? {};
    if (![purchaseId, shopId, productId].every((v) => typeof v === 'string' && ID.test(v))
      || !Number.isInteger(quantity) || quantity < 1) return { status: 400, data: { error: { code: 'bad_request', message: 'bad_request' } } };
    const key = `${shopId}/${productId}/${quantity}`;
    const existing = orders.get(purchaseId);
    if (existing) {
      return existing.key === key ? { status: 200, data: { orderId: existing.orderId, status: 'accepted' } }
        : { status: 409, data: { error: { code: 'purchase_id_reused', message: 'purchase_id_reused' } } };
    }
    const found = find(shopId, productId);
    if (!found) return { status: 404, data: { error: { code: 'not_found', message: 'not_found' } } };
    if (!found.product.inStock) return { status: 409, data: { error: { code: 'out_of_stock', message: 'out_of_stock' } } };
    const orderId = `o-${purchaseId}`;
    orders.set(purchaseId, { orderId, key, at: Date.now() });
    if (found.item.demo?.outOfStockAfterOrder) {
      // Демо сбоя: заказ принят, потом склад сообщает, что товара нет. После callback товар «привозят»
      // снова, чтобы сценарий можно было повторить без перезапуска.
      const stockKey = `${shopId}/${productId}`;
      outOfStock.add(stockKey);
      setTimeout(() => callback({ purchaseId, orderId, status: 'out_of_stock' })
        .catch((e) => console.error('callback:', String(e)))
        .finally(() => setTimeout(() => outOfStock.delete(stockKey), callbackDelayMs)), callbackDelayMs);
    }
    return { status: 200, data: { orderId, status: 'accepted' } };
  }

  // Претензия по доставленному заказу. Решение магазин подписывает: control проверит, что вернуть деньги решил он.
  function claim(body: any) {
    const { purchaseId, kind, evidence } = body ?? {};
    if (typeof purchaseId !== 'string' || !ID.test(purchaseId) || !['not_delivered', 'damaged'].includes(kind)
      || typeof evidence?.photo !== 'boolean') return { status: 400, data: { error: { code: 'bad_request', message: 'bad_request' } } };
    const o = orders.get(purchaseId);
    if (!o) return { status: 404, data: { error: { code: 'not_found', message: 'not_found' } } };
    if (!claims.has(purchaseId)) {
      const { decision, reason } = claimDecision(kind, { photo: evidence.photo, inspection: evidence.inspection ?? null });
      claims.set(purchaseId, signJws({ iss: o.key.split('/')[0], purchase_id: purchaseId, decision, reason, iat: Math.floor(Date.now() / 1000) }, signingKey));
    }
    return { status: 200, data: { decision_jwt: claims.get(purchaseId) } };
  }

  // AP2 checkout_jwt: магазин подписывает корзину и цену, так что ни агент, ни control не могут их изменить.
  function checkout(body: any) {
    const { shopId, productId, quantity } = body ?? {};
    if (![shopId, productId].every((v) => typeof v === 'string' && ID.test(v)) || !Number.isInteger(quantity) || quantity < 1 || quantity > 100) {
      return { status: 400, data: { error: { code: 'bad_request', message: 'bad_request' } } };
    }
    const found = find(shopId, productId);
    if (!found) return { status: 404, data: { error: { code: 'not_found', message: 'not_found' } } };
    const p = found.product;
    const iat = Math.floor(Date.now() / 1000);
    const checkout_jwt = signJws({
      iss: shopId, merchant: { id: shopId, name: p.shopName }, jti: randomUUID(), iat, exp: iat + 3600,
      items: [{ productId, name: p.name, quantity, price: p.price }],
      total: { amount: p.price * quantity, currency: 'GEL' },
    }, signingKey);
    return { status: 200, data: { checkout_jwt } };
  }

  return createServer(async (req, res) => {
    const send = (status: number, data: unknown) =>
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify(data));
    try {
      const url = new URL(req.url ?? '/', 'http://shops');
      const [, a, shopId, productId, extra] = url.pathname.split('/');
      if (req.method === 'GET' && a === 'products' && !extra) {
        if (shopId || productId) {
          const found = shopId && productId ? find(shopId, productId) : undefined;
          return void (found ? send(200, found.product) : send(404, { error: { code: 'not_found', message: 'not_found' } }));
        }
        const q = (url.searchParams.get('q') ?? '').trim().toLowerCase();
        return void send(200, { products: all().map((x) => x.product).filter((p) => p.name.toLowerCase().includes(q)) });
      }
      if (req.method === 'GET' && a === 'orders' && shopId && !productId) {
        const o = orders.get(shopId); // здесь shopId это purchaseId из пути /orders/{purchaseId}
        return void (o ? send(200, { orderId: o.orderId, stage: stage(o.at) }) : send(404, { error: { code: 'not_found', message: 'not_found' } }));
      }
      if (req.method === 'GET' && url.pathname === '/jwks') return void send(200, { keys: [publicJwk(signingKey)] });
      if (req.method === 'POST' && ['/orders', '/checkout', '/claims'].includes(url.pathname)) {
        let text = '';
        for await (const chunk of req.setEncoding('utf8')) {
          text += chunk;
          if (text.length > 10_000) return void send(413, { error: { code: 'too_large', message: 'too_large' } });
        }
        let body: any = null;
        try { body = JSON.parse(text); } catch {}
        const { status, data } = url.pathname === '/orders' ? order(body) : url.pathname === '/claims' ? claim(body) : checkout(body);
        return void send(status, data);
      }
      send(404, { error: { code: 'not_found', message: 'not_found' } });
    } catch (e) {
      console.error(e);
      send(500, { error: { code: 'error', message: 'error' } });
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const catalog: Catalog = JSON.parse(readFileSync(new URL('catalog.json', import.meta.url), 'utf8'));
  const control = process.env.CONTROL_URL ?? 'http://localhost:4003';
  const callback: Callback = async (event) => {
    const res = await fetch(`${control}/callbacks/shop`, {
      method: 'POST',
      headers: { authorization: `Bearer ${process.env.SHOP_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify(event),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`control: ${res.status}`);
  };
  createShops(catalog, callback).listen(4001, '127.0.0.1', () => console.log('shops: http://localhost:4001'));
}
