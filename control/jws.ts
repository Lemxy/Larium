// Компактный JWS с ES256 (ECDSA P-256, SHA-256) на node:crypto. Формат подписи r||s, как в JOSE и WebCrypto.
import { createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from 'node:crypto';

export type PublicJwk = { kty: 'EC'; crv: 'P-256'; x: string; y: string };

const b64 = (data: string | Buffer) => Buffer.from(data).toString('base64url');
const unb64 = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));

export const newSigningKey = () => generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;

export function publicJwk(key: KeyObject): PublicJwk {
  const { x, y } = createPublicKey(key).export({ format: 'jwk' }) as any;
  return { kty: 'EC', crv: 'P-256', x, y };
}

// Принимаем только публичный ключ EC P-256 и храним только нужные поля.
export function asPublicJwk(value: any): PublicJwk | null {
  if (value?.kty !== 'EC' || value?.crv !== 'P-256' || typeof value.x !== 'string' || typeof value.y !== 'string') return null;
  const jwk: PublicJwk = { kty: 'EC', crv: 'P-256', x: value.x, y: value.y };
  try { createPublicKey({ key: jwk, format: 'jwk' }); } catch { return null; }
  return jwk;
}

export function signJws(payload: object, key: KeyObject): string {
  const input = `${b64(JSON.stringify({ alg: 'ES256', typ: 'JWT' }))}.${b64(JSON.stringify(payload))}`;
  return `${input}.${b64(sign('sha256', Buffer.from(input), { key, dsaEncoding: 'ieee-p1363' }))}`;
}

// Возвращает payload, только если подпись верна этим ключом; иначе null.
export function verifyJws(jws: unknown, jwk: PublicJwk | null): any | null {
  if (typeof jws !== 'string' || !jwk || jws.length > 8192) return null;
  const parts = jws.split('.');
  if (parts.length !== 3) return null;
  try {
    if (unb64(parts[0]).alg !== 'ES256') return null; // alg из заголовка не выбирает алгоритм, только проверяется
    const key = createPublicKey({ key: jwk, format: 'jwk' });
    const ok = verify('sha256', Buffer.from(`${parts[0]}.${parts[1]}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(parts[2], 'base64url'));
    return ok ? unb64(parts[1]) : null;
  } catch {
    return null;
  }
}

export const decodeJws = (jws: string) => unb64(jws.split('.')[1]);
