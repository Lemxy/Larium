import assert from 'node:assert/strict';
import { test } from 'node:test';
import { asPublicJwk, newSigningKey, publicJwk, signJws, verifyJws } from './jws.ts';

test('ES256: подпись проверяется своим ключом и не проходит с чужим или после правки', () => {
  const key = newSigningKey();
  const jws = signJws({ amount: 650 }, key);
  assert.deepEqual(verifyJws(jws, publicJwk(key)), { amount: 650 });
  assert.equal(verifyJws(jws, publicJwk(newSigningKey())), null);
  const [h, , s] = jws.split('.');
  const forged = `${h}.${Buffer.from('{"amount":65000}').toString('base64url')}.${s}`;
  assert.equal(verifyJws(forged, publicJwk(key)), null);
  const none = `${Buffer.from('{"alg":"none"}').toString('base64url')}.${jws.split('.')[1]}.`;
  assert.equal(verifyJws(none, publicJwk(key)), null);
});

test('принимаем только публичный ключ P-256 без лишних полей', () => {
  const jwk = publicJwk(newSigningKey());
  assert.deepEqual(asPublicJwk({ ...jwk, d: 'secret', ext: true }), jwk);
  assert.equal(asPublicJwk({ kty: 'RSA' }), null);
  assert.equal(asPublicJwk({ ...jwk, x: 'AAAA' }), null);
});
