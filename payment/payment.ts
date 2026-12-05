// Платёжный сервис: переводы через TBC BIS sandbox. Запуск: npm start (из папки payment).
// Проверено на sandbox (payment/probe.ts): повторный transferExternalId он НЕ отклоняет,
// поэтому от двойного списания защищает только наша база.
import { createPrivateKey, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { newSigningKey, publicJwk, signJws } from '../control/jws.ts';
import { ADDRESS, checkTransfer, devnet, MOCK_TETRI_PER_USDC, newReference, transferUrl, USDC_DEVNET, usdcFor, SIGNATURE, type Rpc } from './solana.ts';

export type Status = 'success' | 'failed' | 'pending';
export type Operation = 'payment' | 'refund';
export type Bank = {
  // Возвращает transferId; null = банк точно отклонил; исключение = исход неизвестен.
  transfer(order: { externalId: string; amount: number; description: string; refund: boolean }): Promise<number | null>;
  find(externalId: string): Promise<number | null>;
  status(transferId: number): Promise<Status>;
};

const FAMILY = 'GE29TB7777777777777777';
const SHOP = 'GE29TB9999999999999999';

export function tbcBank(base: string, clientId: string, clientSecret: string) {
  if (base !== 'https://test-api.tbcbank.ge') throw new Error('Разрешён только TBC sandbox');
  let token = { value: '', expires: 0 };

  async function api(path: string, body?: unknown): Promise<{ status: number; data: any }> {
    if (Date.now() > token.expires) {
      const res = await fetch(`${base}/oauth/token`, {
        method: 'POST',
        headers: {
          authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ grant_type: 'client_credentials', scope: 'bab_accounts bab_transfers' }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`TBC token: ${res.status}`);
      const t: any = await res.json();
      token = { value: t.access_token, expires: Date.now() + (t.expires_in - 60) * 1000 };
    }
    const res = await fetch(base + path, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${token.value}`, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(10_000),
    });
    return { status: res.status, data: await res.json().catch(() => null) };
  }

  const bank: Bank = {
    async transfer({ externalId, amount, description, refund }) {
      const [debit, credit] = refund ? [SHOP, FAMILY] : [FAMILY, SHOP];
      const { status, data } = await api('/bab/v1/transfers/single', {
        singleTransferOrders: [{
          transferType: 'TransferWithinBank', transferExternalId: externalId, documentNumber: 10001, position: 1,
          debitAccount: { accountNumber: debit, accountCurrencyCode: 'GEL' },
          amount: { amount: amount / 100, currency: 'GEL' },
          description: description.slice(0, 140),
          creditAccount: { accountNumber: credit, accountCurrencyCode: 'GEL' },
          beneficiaryName: refund ? 'Larium family' : 'Larium shop',
        }],
      });
      const ok = data?.succeeded?.[0];
      if (status === 207 && ok) return ok.transferId ?? ok.id;
      if (status === 207 && data?.failed?.length) return null;
      if (status >= 400 && status < 500) return null;
      throw new Error(`TBC transfer: ${status}`);
    },
    async find(externalId) {
      const { status, data } = await api(`/bab/v1/transfers/single/${externalId}`);
      return status === 200 ? data.transferId : null;
    },
    async status(transferId) {
      const { status, data } = await api(`/bab/v1/transfers/single/${transferId}/status`);
      if (status !== 200) throw new Error(`TBC status: ${status}`);
      if (['Finished', 'Completed'].includes(data.status)) return 'success';
      return ['Failed', 'Cancelled', 'Deleted', 'Error'].includes(data.status) ? 'failed' : 'pending';
    },
  };

  return bank;
}

export function createPayments(
  dbPath: string,
  bank: Bank,
  notify: (event: { purchaseId: string; operation: Operation; status: Status; receipt: string | null }) => Promise<void>,
  declineAmount = 0, // имитация отказа банка: sandbox отказать не умеет
  // МОК: баланс семьи виртуальный, в лари. Sandbox баланс семейного счёта не отдаёт, а пополнение в USDC
  // меняем на лари по выдуманному курсу. startBalance задаёт стартовую сумму (Infinity = без проверки баланса).
  solana: { recipient?: string; rpc?: Rpc; startBalance?: number } = {},
) {
  const { recipient = '', rpc = devnet, startBalance = Infinity } = solana;
  if (recipient && !ADDRESS.test(recipient)) throw new Error('SOLANA_RECIPIENT должен быть адресом Solana (base58)');
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE IF NOT EXISTS transfers (
    purchaseId TEXT NOT NULL, operation TEXT NOT NULL, externalId TEXT NOT NULL, amount INTEGER NOT NULL,
    description TEXT NOT NULL, transferId INTEGER, status TEXT NOT NULL, notify INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (purchaseId, operation));
    CREATE TABLE IF NOT EXISTS signing_key (id INTEGER PRIMARY KEY CHECK (id = 1), pem TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS topups (reference TEXT PRIMARY KEY, amount INTEGER NOT NULL, usdc INTEGER NOT NULL,
      status TEXT NOT NULL, signature TEXT UNIQUE, createdAt TEXT NOT NULL);`);
  // shortcut: миграций нет; колонки квитанции добавляем к старой базе так, ошибка значит «уже есть».
  for (const column of ['reference TEXT', 'receipt TEXT', 'error TEXT']) {
    try { db.exec(`ALTER TABLE transfers ADD COLUMN ${column}`); } catch {}
  }

  // Ключ подписи квитанций создаётся один раз и живёт в базе payment; control знает только публичную часть.
  let pem = (db.prepare('SELECT pem FROM signing_key WHERE id = 1').get() as any)?.pem;
  if (!pem) {
    pem = newSigningKey().export({ format: 'pem', type: 'pkcs8' }) as string;
    db.prepare('INSERT INTO signing_key (id, pem) VALUES (1, ?)').run(pem);
  }
  const signingKey = createPrivateKey(pem);

  // Квитанция AP2 (PaymentReceipt) подписывается один раз, когда исход платежа окончательный.
  const receiptFor = (r: any) => signJws({
    iss: 'larium-payment', iat: Math.floor(Date.now() / 1000), operation: r.operation, payment_id: r.purchaseId, reference: r.reference ?? '',
    amount: { amount: r.amount, currency: 'GEL' },
    ...(r.status === 'success' ? { status: 'Success', transfer_id: r.transferId } : { status: 'Error', error: r.error ?? 'payment_declined' }),
  }, signingKey);

  const row = (purchaseId: string, operation: Operation): any =>
    db.prepare('SELECT * FROM transfers WHERE purchaseId = ? AND operation = ?').get(purchaseId, operation);
  const update = (r: any, values: { transferId?: number; status?: Status; notify?: number }) => {
    const next = { ...row(r.purchaseId, r.operation), ...values };
    if (next.status !== 'pending' && !next.receipt) next.receipt = receiptFor(next);
    db.prepare('UPDATE transfers SET transferId = ?, status = ?, notify = ?, receipt = ? WHERE purchaseId = ? AND operation = ?')
      .run(next.transferId, next.status, next.notify, next.receipt ?? null, r.purchaseId, r.operation);
  };

  // Платёж в пути (pending) уже занимает деньги: иначе два параллельных платежа потратили бы одно и то же.
  const balance = (): number => startBalance + (db.prepare(`SELECT
    (SELECT COALESCE(SUM(amount), 0) FROM topups WHERE status = 'credited')
    - (SELECT COALESCE(SUM(amount), 0) FROM transfers WHERE operation = 'payment' AND status IN ('success', 'pending'))
    + (SELECT COALESCE(SUM(amount), 0) FROM transfers WHERE operation = 'refund' AND status = 'success') AS b`).get() as any).b;

  async function start(purchaseId: string, operation: Operation, amount: number, description: string, reference = ''): Promise<Status> {
    const existing = row(purchaseId, operation);
    if (existing) {
      if (existing.amount !== amount) throw new Error('amount_mismatch');
      return existing.status;
    }
    // Строка пишется ДО запроса в банк: повторный вызов никогда не отправит второй перевод.
    // Баланс проверяется и строка пишется без await между ними: параллельные платежи не уйдут в минус вместе.
    const short = operation === 'payment' && balance() < amount;
    const externalId = randomUUID();
    db.prepare('INSERT INTO transfers (purchaseId, operation, externalId, amount, description, status, reference, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(purchaseId, operation, externalId, amount, description, 'pending', reference, short ? 'insufficient_funds' : null);
    const r = row(purchaseId, operation);
    // Итог всегда дублируем callback'ом из poll(): control мог не дождаться ответа (свой таймаут) или упасть.
    // Повторный callback безопасен: control меняет статус только из paying/refunding.
    if (operation === 'payment' && (amount === declineAmount || short)) {
      update(r, { status: 'failed', notify: 1 });
      return 'failed';
    }
    try {
      const transferId = await bank.transfer({ externalId, amount, description, refund: operation === 'refund' });
      if (transferId === null) update(r, { status: 'failed' });
      else {
        update(r, { transferId });
        update(r, { status: await bank.status(transferId) });
      }
    } catch (e) {
      console.error('bank:', String(e)); // исход неизвестен, разберётся poll()
    }
    update(r, { notify: 1 });
    return row(purchaseId, operation).status;
  }

  // BIS не шлёт callbacks: опрашиваем незавершённые переводы и сообщаем control.
  // shortcut: перевод, которого банк так и не нашёл, остаётся pending; разбирать вручную.
  async function poll() {
    for (const r of db.prepare('SELECT * FROM transfers WHERE notify = 1').all() as any[]) {
      try {
        let { transferId, status } = r;
        if (status === 'pending') {
          transferId ??= await bank.find(r.externalId);
          if (transferId === null) continue;
          status = await bank.status(transferId);
          update(r, { transferId, status });
        }
        if (status === 'pending') continue;
        await notify({ purchaseId: r.purchaseId, operation: r.operation, status, receipt: row(r.purchaseId, r.operation).receipt ?? null });
        update(r, { notify: 0 });
      } catch (e) {
        console.error('poll:', String(e));
      }
    }
  }

  const topupRow = (reference: string): any => db.prepare('SELECT * FROM topups WHERE reference = ?').get(reference);
  const topupView = (t: any) => t && {
    ...t, recipient, mint: USDC_DEVNET, network: 'devnet', rate: { tetriPerUsdc: MOCK_TETRI_PER_USDC, mock: true },
    url: transferUrl({ ...t, recipient, mint: USDC_DEVNET }, 'Larium: ოჯახის ბალანსის შევსება'),
  };

  // Запрос на пополнение: сумма в лари, к оплате USDC по мок-курсу, reference уникален.
  function requestTopup(amount: number) {
    if (!recipient) throw new Error('no_recipient');
    const reference = newReference();
    db.prepare('INSERT INTO topups (reference, amount, usdc, status, createdAt) VALUES (?, ?, ?, ?, ?)')
      .run(reference, amount, usdcFor(amount), 'pending', new Date().toISOString());
    return topupView(topupRow(reference));
  }

  // Подпись транзакции приносит агент, но верим только своей проверке в Devnet: reference, получатель, токен, сумма.
  async function confirmTopup(reference: string, signature: string) {
    const t = topupRow(reference);
    if (!t) throw new Error('not_found');
    if (t.status === 'credited') return topupView(t);
    if (!await checkTransfer(rpc, signature, { reference, recipient, mint: USDC_DEVNET, usdc: t.usdc })) throw new Error('transfer_not_valid');
    try {
      db.prepare("UPDATE topups SET status = 'credited', signature = ? WHERE reference = ? AND status = 'pending'").run(signature, reference);
    } catch {
      throw new Error('signature_used'); // одна транзакция не пополняет дважды
    }
    return topupView(topupRow(reference));
  }

  return {
    balance, requestTopup, confirmTopup,
    topup: (reference: string) => topupView(topupRow(reference)) ?? null,
    topups: () => (db.prepare('SELECT * FROM topups ORDER BY createdAt DESC LIMIT 20').all() as any[]).map(topupView),
    pay: (purchaseId: string, amount: number, description: string, reference = '') =>
      start(purchaseId, 'payment', amount, description, reference),
    receipt: (purchaseId: string, operation: Operation = 'payment'): string | null => row(purchaseId, operation)?.receipt ?? null,
    publicKey: publicJwk(signingKey),
    refund: async (purchaseId: string): Promise<Status> => {
      const paid = row(purchaseId, 'payment');
      if (paid?.status !== 'success') throw new Error('nothing_to_refund');
      return start(purchaseId, 'refund', paid.amount, `Refund: ${paid.description}`, paid.reference ?? '');
    },
    get: (purchaseId: string) => ({ payment: row(purchaseId, 'payment') ?? null, refund: row(purchaseId, 'refund') ?? null }),
    poll,
  };
}

export function createApp(payments: ReturnType<typeof createPayments>, token: string) {
  if (!token) throw new Error('Нужен INTERNAL_TOKEN');
  const expected = Buffer.from(`Bearer ${token}`);

  return createServer(async (req, res) => {
    const send = (status: number, data: unknown) =>
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify(data));
    const fail = (status: number, code: string) => send(status, { error: { code, message: code } });
    try {
      const given = Buffer.from(req.headers.authorization ?? '');
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) return void fail(401, 'unauthorized');
      const [, a, id, action] = (req.url ?? '').split('/');
      const readJson = async () => {
        let text = '';
        for await (const chunk of req.setEncoding('utf8')) {
          text += chunk;
          if (text.length > 10_000) throw new Error('too_large');
        }
        try { return JSON.parse(text) ?? {}; } catch { throw new Error('bad_json'); }
      };
      if (req.method === 'GET' && req.url === '/balance') {
        return void send(200, { balance: payments.balance(), currency: 'GEL', mock: 'virtual GEL: start balance + Solana Devnet top-ups at a mock rate' });
      }
      if (req.method === 'GET' && req.url === '/jwks') return void send(200, { keys: [payments.publicKey] });
      if (a === 'topups') {
        if (req.method === 'GET' && !id) return void send(200, { topups: payments.topups() });
        if (req.method === 'GET' && id && !action) {
          const t = payments.topup(id);
          return void (t ? send(200, t) : fail(404, 'not_found'));
        }
        if (req.method === 'POST' && !id) {
          const { amount } = await readJson();
          if (!Number.isSafeInteger(amount) || amount <= 0 || amount > 100_000) return void fail(400, 'bad_request');
          return void send(200, payments.requestTopup(amount));
        }
        if (req.method === 'POST' && id && action === 'confirm') {
          const { signature } = await readJson();
          if (typeof signature !== 'string' || !SIGNATURE.test(signature)) return void fail(400, 'bad_request');
          return void send(200, await payments.confirmTopup(id, signature));
        }
      }
      if (a !== 'payments') return void fail(404, 'not_found');
      if (req.method === 'GET' && id && !action) return void send(200, payments.get(id));
      if (req.method === 'POST' && id && action === 'refund') {
        return void send(200, { status: await payments.refund(id), receipt: payments.receipt(id, 'refund') });
      }
      if (req.method === 'POST' && !id) {
        const body = await readJson();
        const { purchaseId, amount, description, reference } = body ?? {};
        if (typeof purchaseId !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(purchaseId)
          || !Number.isSafeInteger(amount) || amount <= 0 || typeof description !== 'string' || !description
          || typeof reference !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(reference)) {
          return void fail(400, 'bad_request');
        }
        const status = await payments.pay(purchaseId, amount, description, reference);
        return void send(200, { status, receipt: payments.receipt(purchaseId) });
      }
      fail(404, 'not_found');
    } catch (e: any) {
      if (['amount_mismatch', 'nothing_to_refund', 'transfer_not_valid', 'signature_used'].includes(e.message)) return void fail(409, e.message);
      if (e.message === 'not_found') return void fail(404, e.message);
      if (e.message === 'too_large') return void fail(413, e.message);
      if (e.message === 'bad_json') return void fail(400, e.message);
      if (e.message === 'no_recipient') return void fail(503, e.message); // SOLANA_RECIPIENT не задан
      console.error(e);
      fail(502, 'upstream_error');
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const env = process.env;
  const token = env.INTERNAL_TOKEN ?? '';
  const control = env.CONTROL_URL ?? 'http://localhost:4003';
  const bank = tbcBank(env.TBC_BASE_URL ?? '', env.TBC_CLIENT_ID ?? '', env.TBC_CLIENT_SECRET ?? '');
  const payments = createPayments(
    env.PAYMENT_DB ?? fileURLToPath(new URL('payment.db', import.meta.url)),
    bank,
    async (event) => {
      const res = await fetch(`${control}/callbacks/payment`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(event),
      });
      if (!res.ok) throw new Error(`control callback: ${res.status}`);
    },
    Number(env.DEMO_DECLINE_AMOUNT) || 0,
    { recipient: env.SOLANA_RECIPIENT ?? '', startBalance: Number(env.MOCK_START_BALANCE || 50_000) },
  );
  setInterval(payments.poll, 3000);
  createApp(payments, token).listen(4004, '127.0.0.1', () => console.log('payment: http://localhost:4004'));
}
