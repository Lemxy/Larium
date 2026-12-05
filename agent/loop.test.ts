import assert from 'node:assert/strict';
import { test } from 'node:test';
import { calendar, explain, runTurn, type Tool } from './loop.ts';

const tool = (name: string): Tool => ({ type: 'function', function: { name, parameters: {} } });
const call = (name: string, args: string) => ({ id: 'c', function: { name, arguments: args } });

test('requestId задаёт код, повтор в одном ходе получает тот же', async () => {
  const buy = call('request_purchase', '{"shopId":"s","productId":"p","quantity":1,"requestId":"от модели"}');
  const replies = [{ tool_calls: [buy] }, { tool_calls: [buy] }, { content: 'ok' }];
  const seen: string[] = [];
  const result = await runTurn({
    llm: async () => replies.shift()!,
    callTool: async (_n, args) => { seen.push(args.requestId); return '{"purchaseId":"x","status":"paid","total":650,"product":{"name":"n"}}'; },
    tools: [tool('request_purchase')], messages: [], turnId: 't',
  });
  assert.equal(seen[0], seen[1]);
  assert.notEqual(seen[0], 'от модели');
  assert.deepEqual(result.purchases.map((p) => p.purchaseId), ['x']);
  assert.equal(result.reply, 'n: გადახდილია, 6.50 ₾.'); // текст модели 'ok' не показываем
});

test('инструмент вне списка не вызывается, бесконечный цикл обрывается', async () => {
  let called = 0;
  let steps = 0;
  await runTurn({
    llm: async () => { steps++; return { tool_calls: [call('request_purchase', '{}')] }; },
    callTool: async () => { called++; return '{}'; },
    tools: [tool('search_products')], messages: [], turnId: 't',
  });
  assert.equal(called, 0);
  assert.equal(steps, 10);
});

test('объяснение выбора сравнивает магазины и не врёт про самый дешёвый', () => {
  const offer = (shopId: string, price: number) => ({ shopId, productId: 'p', name: 'n', category: 'grocery', price, inStock: true });
  const offers = [offer('shop1', 650), offer('shop2', 590)];
  const bought = (shopId: string) => ({ purchaseId: 'x', status: 'paid', total: 1, shopId, productId: 'p', product: { name: 'n' } });
  assert.match(explain(bought('shop2'), offers), /ეს ყველაზე იაფია/);
  assert.match(explain(bought('shop1'), offers), /ეს ყველაზე იაფი არ არის/);
});

test('если ничего не куплено после поиска, показываем увиденное, а не текст модели', async () => {
  const replies = [{ tool_calls: [call('search_products', '{"q":"n"}')] }, { content: 'not found' }];
  const result = await runTurn({
    llm: async () => replies.shift()!,
    callTool: async () => '{"products":[{"shopId":"shop2","productId":"p","name":"n","category":"household","price":9000,"inStock":true}]}',
    tools: [tool('search_products')], messages: [], turnId: 't',
  });
  assert.match(result.reply, /n \(shop2\) 90\.00/);
  assert.doesNotMatch(result.reply, /not found/);
});

test('календарь даёт даты по Тбилиси', () => {
  assert.match(calendar(new Date('2026-12-04T21:00:00Z')), /2026-12-05 Saturday.*2026-12-11 Friday/);
});
