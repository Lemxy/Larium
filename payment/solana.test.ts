import assert from 'node:assert/strict';
import { test } from 'node:test';
import { verifyJws } from '../control/jws.ts';
import { createPayments } from './payment.ts';
import { base58, findTransfer, newReference, transferUrl, USDC_DEVNET, usdcFor, type Rpc } from './solana.ts';

const recipient = base58(Buffer.alloc(32, 7));
// Ответ getTransaction (jsonParsed) с переводом токена получателю.
const tx = (o: { reference: string; usdc: number; to?: string; mint?: string; err?: unknown; newAccount?: boolean }) => {
  const balance = (amount: number) => [{ accountIndex: 2, owner: o.to ?? recipient, mint: o.mint ?? USDC_DEVNET, uiTokenAmount: { amount: String(amount), decimals: 6 } }];
  return {
    meta: { err: o.err ?? null, preTokenBalances: o.newAccount ? [] : balance(5_000_000), postTokenBalances: balance((o.newAccount ? 0 : 5_000_000) + o.usdc) },
    transaction: { message: { accountKeys: [{ pubkey: 'payer', signer: true }, { pubkey: o.reference, signer: false }] } },
  };
};
// Поддельный Devnet: подписи по reference и транзакции по подписи.
function fakeRpc(txs: Record<string, any>): Rpc & { calls: string[] } {
  const calls: string[] = [];
  const rpc = async (method: string, params: any[]) => {
    calls.push(method);
    if (method === 'getSignaturesForAddress') {
      return Object.entries(txs).filter(([, t]) => t.transaction.message.accountKeys.some((k: any) => k.pubkey === params[0]))
        .map(([signature, t]) => ({ signature, err: t.meta.err }));
    }
    if (method === 'getTransaction') return txs[params[0]] ?? null;
    throw new Error(method);
  };
  return Object.assign(rpc, { calls });
}

test('base58 и reference: 32 случайных байта, каждый раз новый', () => {
  assert.equal(base58(Buffer.from([0, 0, 1])), '112');
  assert.equal(base58(Buffer.from('hello world')), 'StV1DL6CwTryKyV');
  assert.notEqual(newReference(), newReference());
  assert.match(newReference(), /^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
});

test('ссылка Solana Pay: получатель, сумма USDC по мок-курсу, токен и reference', () => {
  assert.equal(usdcFor(2700), 10_000_000); // 27 ₾ = 10 USDC
  assert.equal(usdcFor(100), 370_371); // округление вверх: семья не получает меньше
  const url = transferUrl({ recipient, usdc: 10_500_000, mint: USDC_DEVNET, reference: 'Ref1' }, 'შევსება');
  assert.equal(url, `solana:${recipient}?amount=10.5&spl-token=${USDC_DEVNET}&reference=Ref1&label=Larium&message=${encodeURIComponent('შევსება')}`);
});

test('транзакция находится по reference, сумма проверяется', async () => {
  const t = { reference: newReference(), recipient, mint: USDC_DEVNET, usdc: 10_000_000 };
  const other = newReference();
  const rpc = fakeRpc({ sigOther: tx({ reference: other, usdc: 10_000_000 }), sigGood: tx({ reference: t.reference, usdc: 10_000_000, newAccount: true }) });
  assert.deepEqual(await findTransfer(rpc, t), { signature: 'sigGood' });
  assert.deepEqual(await findTransfer(rpc, { ...t, reference: newReference() }), { error: 'not_found' });
});

test('меньшая сумма, чужой токен, чужой получатель и упавшая транзакция не засчитываются', async () => {
  const t = { reference: newReference(), recipient, mint: USDC_DEVNET, usdc: 10_000_000 };
  for (const bad of [
    tx({ reference: t.reference, usdc: 9_999_999 }),
    tx({ reference: t.reference, usdc: 10_000_000, mint: base58(Buffer.alloc(32, 9)) }),
    tx({ reference: t.reference, usdc: 10_000_000, to: base58(Buffer.alloc(32, 8)) }),
  ]) assert.deepEqual(await findTransfer(fakeRpc({ sig: bad }), t), { error: 'wrong_transfer' });
  assert.deepEqual(await findTransfer(fakeRpc({ sig: tx({ reference: t.reference, usdc: 10_000_000, err: { InstructionError: [0, 'x'] } }) }), t), { error: 'not_found' });
  // Переплату принимаем: начисляем запрошенную сумму.
  assert.deepEqual(await findTransfer(fakeRpc({ sig: tx({ reference: t.reference, usdc: 12_000_000 }) }), t), { signature: 'sig' });
});

test('баланс семьи: без денег платёж отклонён до банка, после проверенного пополнения проходит', async () => {
  const txs: Record<string, any> = {};
  const transfers: unknown[] = [];
  const bank = { transfer: async (o: unknown) => { transfers.push(o); return 1; }, find: async () => 1, status: async () => 'success' as const };
  const payments = createPayments(':memory:', bank, async () => {}, 0, { recipient, rpc: fakeRpc(txs), startBalance: 1000 });

  assert.equal(await payments.pay('p1', 1500, 'x'), 'failed');
  assert.equal(transfers.length, 0);
  assert.equal(verifyJws(payments.receipt('p1'), payments.publicKey)?.error, 'insufficient_funds');

  const t = payments.requestTopup(2700);
  assert.equal(t.usdc, 10_000_000);
  assert.ok(t.url.startsWith(`solana:${recipient}?amount=10&`));
  await assert.rejects(payments.confirmTopup(t.reference, 'sigMissing'), /transfer_not_valid/);
  txs.sigLow = tx({ reference: t.reference, usdc: 9_000_000 });
  await assert.rejects(payments.confirmTopup(t.reference, 'sigLow'), /transfer_not_valid/);
  assert.equal(payments.balance(), 1000);

  const t2 = payments.requestTopup(2700);
  txs.sigOk = tx({ reference: t.reference, usdc: 10_000_000 });
  txs.sigOk.transaction.message.accountKeys.push({ pubkey: t2.reference }); // одна транзакция с двумя reference
  assert.equal((await payments.confirmTopup(t.reference, 'sigOk')).status, 'credited');
  assert.equal((await payments.confirmTopup(t.reference, 'sigOk')).status, 'credited'); // повтор не начисляет второй раз
  await assert.rejects(payments.confirmTopup(t2.reference, 'sigOk'), /signature_used/);
  assert.equal(payments.balance(), 3700);

  assert.equal(await payments.pay('p2', 1500, 'x'), 'success');
  assert.equal(payments.balance(), 2200);
  await payments.refund('p2');
  assert.equal(payments.balance(), 3700);
});

test('без SOLANA_RECIPIENT запрос на пополнение не создаётся', () => {
  const bank = { transfer: async () => 1, find: async () => 1, status: async () => 'success' as const };
  assert.throws(() => createPayments(':memory:', bank, async () => {}).requestTopup(100), /no_recipient/);
});
