// Что принимает TBC sandbox. Запуск из корня: node --env-file=.env payment/probe.ts
const base = process.env.TBC_BASE_URL!;
if (base !== 'https://test-api.tbcbank.ge') throw new Error('Только sandbox');
const basic = Buffer.from(`${process.env.TBC_CLIENT_ID}:${process.env.TBC_CLIENT_SECRET}`).toString('base64');
const tokenRes = await fetch(`${base}/oauth/token`, {
  method: 'POST',
  headers: { authorization: `Basic ${basic}`, 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({ grant_type: 'client_credentials', scope: 'bab_accounts bab_transfers' }),
});
const token: any = await tokenRes.json().catch(() => ({}));
console.log('token', tokenRes.status, token.expires_in, token.scope, token.access_token ? '' : JSON.stringify(token));
if (!token.access_token) process.exit(1);

async function call(label: string, path: string, body?: unknown) {
  const res = await fetch(base + path, {
    method: body ? 'POST' : 'GET',
    headers: { authorization: `Bearer ${token.access_token}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  console.log(label, res.status, (await res.text()).slice(0, 300));
}

const order = (externalId: string, amount: number, description: string, from = 'GE29TB7777777777777777', to = 'GE29TB9999999999999999') => ({
  singleTransferOrders: [{
    transferType: 'TransferWithinBank', transferExternalId: externalId, documentNumber: 10001, position: 1,
    debitAccount: { accountNumber: from, accountCurrencyCode: 'GEL' }, amount: { amount, currency: 'GEL' },
    description, additionalDescription: 'Test transfer', creditAccount: { accountNumber: to, accountCurrencyCode: 'GEL' },
  }],
});
const path = '/bab/v1/transfers/single';
await call('create           ', path, order('larium-4', 6.5, 'Larium order'));
await call('duplicate extId  ', path, order('larium-4', 6.5, 'Larium order'));
const created: any = await (await fetch(base + path, { method: 'POST', headers: { authorization: `Bearer ${token.access_token}`, 'content-type': 'application/json' }, body: JSON.stringify(order('larium-5', 200, 'Larium order')) })).json();
const id = created.succeeded[0].transferId;
for (let i = 0; i < 3; i++) {
  await call(`status ${id}`, `${path}/${id}/status`);
  await new Promise((r) => setTimeout(r, 3000));
}
await call('by external id   ', `${path}/larium-5`);
await call('balance doc acct ', '/bab/v1/accounts/GE48TB7873440574631292/balances/GEL');
