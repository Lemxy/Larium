import assert from 'node:assert/strict';
import { test } from 'node:test';
import { envFor } from './env.ts';

test('агент не получает токен ребёнка и ключи банка', () => {
  const all = { OWNER_TOKEN: 'o', INTERNAL_TOKEN: 'i', TBC_CLIENT_ID: 'c', TBC_CLIENT_SECRET: 's', GROQ_API_KEY: 'g', AGENT_TOKEN: 'a', PATH: 'p' };
  assert.deepEqual(Object.keys(envFor('agent', all)).sort(), ['AGENT_TOKEN', 'GROQ_API_KEY', 'PATH']);
  assert.ok('AGENT_KEY_FILE' in envFor('agent', { AGENT_KEY_FILE: 'k.pem' }));
  assert.ok(['GROQ_API_KEY_2', 'GROQ_API_KEY_5'].every((k) => k in envFor('agent', { GROQ_API_KEY_2: 'g2', GROQ_API_KEY_5: 'g5' })));
  assert.ok(!('GROQ_API_KEY_2' in envFor('web', { GROQ_API_KEY_2: 'g2' })));
  assert.deepEqual(Object.keys(envFor('web', { ...all, CHILD_PASSWORD: 'w' })).sort(), ['CHILD_PASSWORD', 'OWNER_TOKEN', 'PATH']);
});
