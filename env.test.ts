import assert from 'node:assert/strict';
import { test } from 'node:test';
import { envFor } from './env.ts';

test('агент не получает токен ребёнка и ключи банка', () => {
  const all = { OWNER_TOKEN: 'o', INTERNAL_TOKEN: 'i', TBC_CLIENT_ID: 'c', TBC_CLIENT_SECRET: 's', DEEPSEEK_API_KEY: 'g', AGENT_TOKEN: 'a', PATH: 'p' };
  assert.deepEqual(Object.keys(envFor('agent', all)).sort(), ['AGENT_TOKEN', 'DEEPSEEK_API_KEY', 'PATH']);
  assert.ok('AGENT_KEY_FILE' in envFor('agent', { AGENT_KEY_FILE: 'k.pem' }));
  assert.deepEqual(Object.keys(envFor('web', { ...all, CHILD_PASSWORD: 'w' })).sort(), ['CHILD_PASSWORD', 'OWNER_TOKEN', 'PATH']);
});
