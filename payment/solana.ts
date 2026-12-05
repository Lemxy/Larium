// Пополнение через Solana Pay в Devnet: запрос с уникальным reference, поиск транзакции по нему и проверка суммы.
// Только JSON-RPC через fetch, без @solana/web3.js. Mainnet не используется никогда: адрес RPC зашит.
import { randomBytes } from 'node:crypto';

export const DEVNET = 'https://api.devnet.solana.com';
export const USDC_DEVNET = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU'; // тестовый USDC от Circle (faucet.circle.com), 6 знаков
// МОК: курс и обмен USDC на лари выдуманы. В реальном продукте здесь был бы лицензированный провайдер обмена.
export const MOCK_TETRI_PER_USDC = 270; // 1 USDC = 2.70 ₾

export type Rpc = (method: string, params: unknown[]) => Promise<any>;
export type Expected = { reference: string; recipient: string; mint: string; usdc: number }; // usdc в микро-USDC

export const devnet: Rpc = async (method, params) => {
  const res = await fetch(DEVNET, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(10_000),
  });
  const data: any = await res.json();
  if (data.error) throw new Error(`Solana RPC ${method}: ${data.error.message}`);
  return data.result;
};

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export function base58(bytes: Uint8Array): string {
  let n = BigInt(`0x${Buffer.from(bytes).toString('hex') || '0'}`);
  let s = '';
  while (n > 0n) { s = ALPHABET[Number(n % 58n)] + s; n /= 58n; }
  for (const b of bytes) { if (b) break; s = `1${s}`; }
  return s;
}

export const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
export const SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;
// Reference это случайный 32-байтный ключ: кошелёк кладёт его в транзакцию, по нему её и находим.
export const newReference = () => base58(randomBytes(32));
export const usdcFor = (tetri: number) => Math.ceil((tetri * 1_000_000) / MOCK_TETRI_PER_USDC);
export const usdcText = (micro: number) => (micro / 1_000_000).toFixed(6).replace(/\.?0+$/, '');

// Solana Pay transfer request: https://docs.solanapay.com/spec
export const transferUrl = (t: Expected, message: string) =>
  `solana:${t.recipient}?amount=${usdcText(t.usdc)}&spl-token=${t.mint}&reference=${t.reference}`
  + `&label=Larium&message=${encodeURIComponent(message)}`;

// Транзакция засчитывается, если она успешна, содержит reference и получатель получил не меньше суммы в нужном токене.
export async function checkTransfer(rpc: Rpc, signature: string, t: Expected): Promise<boolean> {
  const tx = await rpc('getTransaction', [signature, { encoding: 'jsonParsed', commitment: 'confirmed', maxSupportedTransactionVersion: 0 }]);
  if (!tx || tx.meta?.err !== null) return false;
  const keys = (tx.transaction?.message?.accountKeys ?? []).map((k: any) => (typeof k === 'string' ? k : k.pubkey));
  if (!keys.includes(t.reference)) return false;
  // Счёт получателя мог появиться в этой же транзакции, тогда до неё баланса нет: считаем 0.
  const held = (list: any[] = []) => list.filter((b) => b.owner === t.recipient && b.mint === t.mint)
    .reduce((sum, b) => sum + BigInt(b.uiTokenAmount.amount), 0n);
  return held(tx.meta.postTokenBalances) - held(tx.meta.preTokenBalances) >= BigInt(t.usdc);
}

// Ищем по reference все подписи и берём первую, что прошла проверку.
export async function findTransfer(rpc: Rpc, t: Expected): Promise<{ signature: string } | { error: 'not_found' | 'wrong_transfer' }> {
  const found: any[] = await rpc('getSignaturesForAddress', [t.reference, { commitment: 'confirmed', limit: 20 }]);
  const ok = found.filter((s) => s.err === null);
  for (const { signature } of ok) if (await checkTransfer(rpc, signature, t)) return { signature };
  return { error: ok.length ? 'wrong_transfer' : 'not_found' };
}
