import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { verifyJws } from '../control/jws.ts';
import { claimDecision, createShops } from './server.ts';

const catalog = JSON.parse(readFileSync(new URL('catalog.json', import.meta.url), 'utf8'));

async function withShops(fn: (url: string, events: any[]) => Promise<void>, stageMs?: number) {
  const events: any[] = [];
  const server = createShops(catalog, async (e) => { events.push(e); }, 10, undefined, stageMs).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  try { await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, events); } finally { server.close(); }
}
const post = (url: string, body: unknown) =>
  fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

test('поиск идёт по всем магазинам, у товара есть магазин и дата доставки', () => withShops(async (url) => {
  const { products } = await (await fetch(`${url}/products?q=${encodeURIComponent('წიწიბურა')}`)).json();
  assert.deepEqual(products.map((p: any) => p.shopId).sort(), ['shop1', 'shop2']);
  assert.match(products[0].deliveryDate, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(products[0].shopName);
  assert.equal((await fetch(`${url}/products/shop1/nope`)).status, 404);
}));

test('повтор заказа с тем же purchaseId не создаёт второй, другой товар отклоняется', () => withShops(async (url) => {
  const order = { purchaseId: 'x1', shopId: 'shop1', productId: 'p1', quantity: 1 };
  const a = await (await post(`${url}/orders`, order)).json();
  const b = await (await post(`${url}/orders`, order)).json();
  assert.equal(a.orderId, b.orderId);
  assert.equal((await post(`${url}/orders`, { ...order, productId: 'p4' })).status, 409);
}));

test('демо: товар пропадает после заказа, приходит один callback, потом товар возвращается', () => withShops(async (url, events) => {
  await post(`${url}/orders`, { purchaseId: 'r1', shopId: 'shop1', productId: 'p6', quantity: 1 });
  assert.equal((await (await fetch(`${url}/products/shop1/p6`)).json()).inStock, false);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(events, [{ purchaseId: 'r1', orderId: 'o-r1', status: 'out_of_stock' }]);
  assert.equal((await (await fetch(`${url}/products/shop1/p6`)).json()).inStock, true);
}));

test('checkout_jwt подписан ключом магазина и фиксирует цену и количество', () => withShops(async (url) => {
  const { keys } = await (await fetch(`${url}/jwks`)).json();
  const { checkout_jwt } = await (await post(`${url}/checkout`, { shopId: 'shop2', productId: 'q1', quantity: 2 })).json();
  const c = verifyJws(checkout_jwt, keys[0]);
  assert.equal(c.merchant.id, 'shop2');
  assert.deepEqual(c.total, { amount: 1180, currency: 'GEL' });
  assert.ok(c.exp > c.iat);
  assert.equal((await post(`${url}/checkout`, { shopId: 'shop2', productId: 'q1', quantity: 0 })).status, 400);
}));

test('этапы заказа идут по порядку и останавливаются на доставке; чужой заказ не найден', () => withShops(async (url) => {
  const stage = async (id: string) => (await fetch(`${url}/orders/${id}`)).json();
  await post(`${url}/orders`, { purchaseId: 't1', shopId: 'shop1', productId: 'p1', quantity: 1 });
  assert.equal((await stage('t1')).stage, 'ordered');
  await new Promise((r) => setTimeout(r, 75));
  assert.equal((await stage('t1')).stage, 'collected');
  await new Promise((r) => setTimeout(r, 250));
  assert.deepEqual(await stage('t1'), { orderId: 'o-t1', stage: 'delivered' });
  assert.equal((await fetch(`${url}/orders/nope`)).status, 404);
}, 50));

test('претензия: магазин подписывает решение, повтор получает то же, на чужой заказ 404', () => withShops(async (url) => {
  const { keys } = await (await fetch(`${url}/jwks`)).json();
  await post(`${url}/orders`, { purchaseId: 'c1', shopId: 'shop2', productId: 'q1', quantity: 1 });
  const evidence = { photo: true, inspection: { matches: 'yes', damage: 'yes', screen: false } };
  const first = await (await post(`${url}/claims`, { purchaseId: 'c1', kind: 'damaged', evidence })).json();
  const d = verifyJws(first.decision_jwt, keys[0]);
  assert.deepEqual([d.iss, d.purchase_id, d.decision, d.reason], ['shop2', 'c1', 'accepted', 'damage_confirmed']);
  const again = await (await post(`${url}/claims`, { purchaseId: 'c1', kind: 'damaged', evidence: { photo: false } })).json();
  assert.equal(again.decision_jwt, first.decision_jwt);
  assert.equal((await post(`${url}/claims`, { purchaseId: 'nope', kind: 'damaged', evidence })).status, 404);
  assert.equal((await post(`${url}/claims`, { purchaseId: 'c1', kind: 'lost' })).status, 400);
}));

test('правило магазина: повреждение принимает только по фото, где виден товар и порча', () => {
  const x = (matches: string, damage: string, screen = false) => ({ photo: true, inspection: { matches, damage, screen } });
  assert.equal(claimDecision('not_delivered', { photo: false, inspection: null }).decision, 'accepted');
  assert.equal(claimDecision('damaged', { photo: false, inspection: null }).reason, 'no_photo');
  assert.equal(claimDecision('damaged', { photo: true, inspection: null }).decision, 'accepted');
  assert.equal(claimDecision('damaged', x('yes', 'yes', true)).reason, 'photo_from_screen');
  assert.equal(claimDecision('damaged', x('no', 'yes')).reason, 'photo_not_matching');
  assert.equal(claimDecision('damaged', x('yes', 'unclear')).reason, 'no_damage_visible');
});
