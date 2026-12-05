import assert from 'node:assert/strict';
import { test } from 'node:test';
import { verifyJws } from '../control/jws.ts';
import { createPayments, type Bank, type Status } from './payment.ts';

function setup(over: Partial<Bank> = {}, declineAmount = 0) {
  const calls: { refund: boolean }[] = [];
  const events: { operation: string; status: Status }[] = [];
  const bank: Bank = {
    transfer: async (o) => { calls.push(o); return 1; },
    find: async () => 1,
    status: async () => 'success',
    ...over,
  };
  const payments = createPayments(':memory:', bank, async (e) => { events.push(e); }, declineAmount);
  return { payments, calls, events };
}

test('повторные и параллельные вызовы дают один перевод', async () => {
  const { payments, calls } = setup();
  await Promise.all([payments.pay('p1', 650, 'x'), payments.pay('p1', 650, 'x')]);
  assert.equal(await payments.pay('p1', 650, 'x'), 'success');
  assert.equal(calls.length, 1);
  await assert.rejects(payments.pay('p1', 700, 'x'), /amount_mismatch/);
});

test('возврат только после успешного платежа и только один раз', async () => {
  const { payments, calls } = setup();
  await assert.rejects(payments.refund('p1'), /nothing_to_refund/);
  await payments.pay('p1', 650, 'x');
  await payments.refund('p1');
  await payments.refund('p1');
  assert.deepEqual(calls.map((c) => c.refund), [false, true]);
});

test('имитация отказа не доходит до банка', async () => {
  const { payments, calls } = setup({}, 1313);
  assert.equal(await payments.pay('p1', 1313, 'x'), 'failed');
  assert.equal(calls.length, 0);
});

test('обрыв связи: pending, затем поиск по externalId и один callback', async () => {
  const { payments, events } = setup({ transfer: async () => { throw new Error('timeout'); } });
  assert.equal(await payments.pay('p1', 650, 'x'), 'pending');
  await payments.poll();
  await payments.poll();
  assert.deepEqual(events.map((e) => [e.operation, e.status]), [['payment', 'success']]);
});

test('итог сразу известен, но control мог не дождаться ответа: callback всё равно приходит, один раз', async () => {
  const { payments, events } = setup({}, 1313);
  assert.equal(await payments.pay('p1', 650, 'x'), 'success');
  assert.equal(await payments.pay('p2', 1313, 'x'), 'failed');
  await payments.poll();
  await payments.poll();
  assert.deepEqual(events.map((e) => [e.purchaseId, e.status, !!e.receipt]), [['p1', 'success', true], ['p2', 'failed', true]]);
});

test('квитанция подписана ключом payment: успех и отказ, с reference закрытого мандата', async () => {
  const { payments } = setup({}, 1313);
  await payments.pay('p1', 650, 'x', 'ref-1');
  await payments.pay('p2', 1313, 'x', 'ref-2');
  const ok = verifyJws(payments.receipt('p1'), payments.publicKey);
  assert.deepEqual([ok.status, ok.payment_id, ok.reference, ok.amount.amount], ['Success', 'p1', 'ref-1', 650]);
  assert.equal(verifyJws(payments.receipt('p2'), payments.publicKey).status, 'Error');
  await payments.refund('p1');
  const back = verifyJws(payments.receipt('p1', 'refund'), payments.publicKey);
  assert.deepEqual([back.operation, back.status, back.reference], ['refund', 'Success', 'ref-1']);
});

test('callback после обрыва связи несёт подписанную квитанцию', async () => {
  const events: any[] = [];
  const bank: Bank = { transfer: async () => { throw new Error('timeout'); }, find: async () => 7, status: async () => 'success' };
  const payments = createPayments(':memory:', bank, async (e) => { events.push(e); });
  await payments.pay('p1', 650, 'x', 'ref');
  await payments.poll();
  assert.equal(verifyJws(events[0].receipt, payments.publicKey).transfer_id, 7);
});
