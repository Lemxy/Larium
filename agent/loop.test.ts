import assert from 'node:assert/strict';
import { test } from 'node:test';
import { calendar, explain, priceCap, runTurn, type Tool } from './loop.ts';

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
  assert.doesNotMatch(explain(bought('shop1'), offers), /საჩივრები/);
  const flagged = [{ ...offer('shop1', 650), complaints: 2 }, offer('shop2', 590)];
  assert.match(explain(bought('shop1'), flagged), /საჩივრები მაღაზიებზე: „shop1“ 2\./);
});

test('в одном ходе гречка сравнивается только с гречкой, а не с хлебом из соседнего поиска', async () => {
  const replies = [
    { tool_calls: [call('search_products', '{"q":"წიწიბურა"}'), call('search_products', '{"q":"პური"}')] },
    { tool_calls: [call('request_purchase', '{"shopId":"shop2","productId":"q1","quantity":1}')] },
    { content: 'ok' },
  ];
  const results: Record<string, string> = {
    'წიწიბურა': '{"products":[{"shopId":"shop1","productId":"p1","name":"წიწიბურა 1 კგ","category":"grocery","price":650,"inStock":true},{"shopId":"shop2","productId":"q1","name":"წიწიბურა 1 კგ","category":"grocery","price":590,"inStock":true}]}',
    'პური': '{"products":[{"shopId":"shop1","productId":"p9","name":"პური თონის","category":"grocery","price":120,"inStock":true}]}',
  };
  const result = await runTurn({
    llm: async () => replies.shift()!,
    callTool: async (name, args) => name === 'search_products' ? results[args.q]
      : '{"purchaseId":"x","status":"paid","total":590,"shopId":"shop2","productId":"q1","product":{"name":"წიწიბურა 1 კგ"}}',
    tools: [tool('search_products'), tool('request_purchase')], messages: [], turnId: 't',
  });
  assert.match(result.reply, /შევადარე 2 ვარიანტი.*ეს ყველაზე იაფია/);
  assert.doesNotMatch(result.reply.split('\n').slice(0, 2).join('\n'), /პური თონის/);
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

test('найденный, но не заказанный товар не пропадает из ответа рядом с покупкой', async () => {
  const replies = [
    { tool_calls: [call('search_products', '{"q":"წიწიბურა"}'), call('search_products', '{"q":"წამალი"}'), call('search_products', '{"q":"ჩაი"}')] },
    { tool_calls: [call('request_purchase', '{"shopId":"shop1","productId":"p1","quantity":1}')] },
    { content: 'ok' },
  ];
  const results: Record<string, string> = {
    'წიწიბურა': '{"products":[{"shopId":"shop1","productId":"p1","name":"წიწიბურა 1 კგ","category":"grocery","price":650,"inStock":true}]}',
    'წამალი': '{"products":[{"shopId":"shop1","productId":"p2","name":"წნევის წამალი","category":"pharmacy_rx","price":1800,"inStock":true}]}',
    'ჩაი': '{"products":[]}',
  };
  const result = await runTurn({
    llm: async () => replies.shift()!,
    callTool: async (name, args) => name === 'search_products' ? results[args.q]
      : '{"purchaseId":"x","status":"paid","total":650,"shopId":"shop1","productId":"p1","product":{"name":"წიწიბურა 1 კგ"}}',
    tools: [tool('search_products'), tool('request_purchase')], messages: [], turnId: 't',
  });
  assert.match(result.reply, /წიწიბურა 1 კგ: გადახდილია/);
  assert.match(result.reply, /„წამალი“: ვიპოვე, მაგრამ არ ვიყიდე.*წნევის წამალი/);
  assert.match(result.reply, /„ჩაი“: ვერ მოვძებნე/);
  assert.doesNotMatch(result.reply, /„წიწიბურა“/);
});

test('календарь даёт даты по Тбилиси', () => {
  assert.match(calendar(new Date('2026-12-04T21:00:00Z')), /2026-12-05 Saturday.*2026-12-11 Friday/);
});

test('модель упала после покупки: покупка не теряется, подписи в модель не уходят', async () => {
  let sent = '';
  let step = 0;
  const result = await runTurn({
    llm: async (messages) => {
      if (step++) { sent = messages.at(-1)!.content; throw new Error('LLM error'); }
      return { tool_calls: [call('request_purchase', '{"shopId":"s","productId":"p","quantity":1}')] };
    },
    callTool: async () => '{"purchaseId":"x","status":"paid","total":650,"product":{"name":"n"},"paymentMandateJws":"long-jws"}',
    tools: [tool('request_purchase')], messages: [], turnId: 't',
  });
  assert.match(result.reply, /n: გადახდილია/);
  assert.match(result.reply, /ვერ დავასრულე/);
  assert.deepEqual(result.purchases.map((p) => p.purchaseId), ['x']);
  assert.doesNotMatch(sent, /long-jws/);
});

test('потолок цены из слов пользователя: дороже него заявка не уходит', async () => {
  assert.equal(priceCap('მიყიდე ყურსასმენი 150 ლარამდე'), 15000);
  assert.equal(priceCap('არაუმეტეს 12,50 ლარის ჩაი'), 1250);
  assert.equal(priceCap('მიყიდე 2 კგ შაქარი'), null);
  const buy = (productId: string) => call('request_purchase', `{"shopId":"s","productId":"${productId}","quantity":1}`);
  const replies = [{ tool_calls: [call('search_products', '{"q":"n"}')] }, { tool_calls: [buy('dear'), buy('ok')] }, { content: 'done' }];
  const requested: string[] = [];
  await runTurn({
    llm: async () => replies.shift()!,
    callTool: async (name, args) => {
      if (name === 'search_products') return '{"products":[{"shopId":"s","productId":"dear","name":"n","category":"household","price":22000},{"shopId":"s","productId":"ok","name":"n","category":"household","price":9000}]}';
      requested.push(args.productId);
      return '{}';
    },
    tools: [tool('search_products'), tool('request_purchase')], messages: [{ role: 'user', content: '150 ლარამდე' }], turnId: 't',
  });
  assert.deepEqual(requested, ['ok']);
});

test('не хватает баланса: ответ говорит об этом и о запросе пополнения, второй запрос в том же ходе не уходит', async () => {
  const buy = call('request_purchase', '{"shopId":"s","productId":"p","quantity":1}');
  const topup = call('request_topup', '{"amount":700}');
  const replies = [{ tool_calls: [buy] }, { tool_calls: [topup, topup] }, { content: 'ok' }];
  const calls: string[] = [];
  const result = await runTurn({
    llm: async () => replies.shift()!,
    callTool: async (name) => {
      calls.push(name);
      return name === 'request_topup'
        ? '{"reference":"Ref1","amount":700,"usdc":2592593,"status":"pending"}'
        : '{"purchaseId":"x","status":"failed","reasonCode":"insufficient_funds","total":650,"product":{"name":"n"}}';
    },
    tools: [tool('request_purchase'), tool('request_topup')], messages: [], turnId: 't',
  });
  assert.deepEqual(calls, ['request_purchase', 'request_topup']);
  assert.deepEqual(result.topups.map((t) => t.reference), ['Ref1']);
  assert.equal(result.reply, 'n: ოჯახის ბალანსზე თანხა არ კმარა. თანხა არ ჩამოიჭრა.\n'
    + 'გადამხდელს გავუგზავნე ბალანსის შევსების მოთხოვნა: 7.00 ₾ = 2.592593 USDC (Solana Devnet). თანხის მოსვლისთანავე ყიდვას თავად გავაგრძელებ.');
});
