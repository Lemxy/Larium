import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseInspection } from './inspect.ts';

test('ответ Gemini: берём только известные поля, мусор отбрасываем', () => {
  const ok = parseInspection(JSON.stringify({ matches: 'yes', damage: 'unclear', screen: false, summary: ' რძის პაკეტი ', refund: true }));
  assert.deepEqual(ok, { matches: 'yes', damage: 'unclear', screen: false, summary: 'რძის პაკეტი' });
  assert.equal(parseInspection('{"matches":"maybe","damage":"yes","screen":false,"summary":"x"}'), null);
  assert.equal(parseInspection('not json'), null);
  assert.equal(parseInspection(JSON.stringify({ matches: 'no', damage: 'no', screen: true, summary: 'x'.repeat(500) }))!.summary.length, 240);
});
