// Сквозная проверка: поднимает все сервисы с временными базами, настоящие Groq и TBC sandbox.
// Запуск из корня: npm run e2e
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadEnv } from '../env.ts';
import { start } from '../run.ts';

const dir = mkdtempSync(join(tmpdir(), 'larium-'));
const env: Record<string, string | undefined> = { ...loadEnv(), CONTROL_DB: join(dir, 'control.db'), PAYMENT_DB: join(dir, 'payment.db'), DEMO_DECLINE_AMOUNT: '1313' };
const services = ['shop', 'control', 'payment', 'agent'].map((name) => start(name, env));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const api = async (method: string, url: string, token?: string, body?: unknown): Promise<any> => {
  const res = await fetch(url, {
    method,
    headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return res.json();
};
const CONTROL = 'http://localhost:4003';
const AGENT = 'http://localhost:4002';
const owner = env.OWNER_TOKEN;

async function ask(sessionId: string, message: string, replies = 1) {
  console.log(`\n> ${message}`);
  const before = (await api('GET', `${AGENT}/chat/${sessionId}/messages`)).messages.length;
  await api('POST', `${AGENT}/chat`, undefined, { sessionId, message });
  let printed = before + 1; // +1: само сообщение пользователя
  let got = 0;
  for (let i = 0; i < 90; i++) {
    await sleep(1000);
    const { messages } = await api('GET', `${AGENT}/chat/${sessionId}/messages?after=${printed}`);
    for (const m of messages) { console.log(`  АГЕНТ: ${m.text}`); printed = m.id; got++; }
    if (got >= replies) return;
  }
  console.log('  НЕТ ОТВЕТА за 90 с');
}

try {
  await sleep(2500);
  await api('PUT', `${CONTROL}/mandate`, owner, {
    budget: 30000, perPurchaseLimit: 15000, categories: ['grocery', 'pharmacy_otc', 'household'], validUntil: '2026-12-31',
  });
  await ask('s1', 'წიწიბურა და წნევის წამალი გამითავდა');
  await ask('s2', 'მიყიდე ყურსასმენი Pro');
  const waiting = (await api('GET', `${CONTROL}/purchases`, owner)).purchases.find((p: any) => p.status === 'needs_confirmation');
  if (waiting) {
    console.log('  [ребёнок подтверждает]');
    await api('POST', `${CONTROL}/purchases/${waiting.purchaseId}/confirm`, owner);
    await sleep(3000);
    for (const m of (await api('GET', `${AGENT}/chat/s2/messages?after=2`)).messages) console.log(`  АГЕНТ: ${m.text}`);
  }
  await ask('s3', 'მიყიდე შაქარი');
  await ask('s4', 'მიყიდე ბრინჯი', 3); // ответ, сообщение о возврате, предложение замены
  await ask('s5', 'მიყიდე ზეთი');
  await ask('s6', 'მიყიდე ყურსასმენი 150 ლარამდე, მიტანა პარასკევამდე');
  await ask('s7', 'სარეცხი ფხვნილი მჭირდება');
  await ask('s7', 'რა ხდება ჩემს შეკვეთაზე?');

  console.log('\nПОКУПКИ:');
  for (const p of (await api('GET', `${CONTROL}/purchases`, owner)).purchases) {
    console.log(`  ${p.product.name}: ${p.status} ${p.reasonCode ?? ''} ${p.total}`);
  }
  console.log('МАНДАТ:', JSON.stringify(await api('GET', `${CONTROL}/mandate`, owner)));
} finally {
  for (const s of services) s.kill();
  await sleep(500);
  try { rmSync(dir, { recursive: true, force: true }); } catch {}
}
