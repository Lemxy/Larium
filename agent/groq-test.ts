// Проверка: понимает ли модель Groq грузинский и правильно ли вызывает поиск товара.
// Запуск из корня репозитория: node --env-file=.env agent/groq-test.ts
const key = process.env.GROQ_API_KEY;
if (!key) throw new Error('Нет GROQ_API_KEY в .env');
const model = process.env.GROQ_MODEL || 'openai/gpt-oss-120b';

const tools = [{
  type: 'function',
  function: {
    name: 'search_products',
    description: 'Search shop catalogs. The catalogs are in Georgian, so write q in Georgian.',
    parameters: {
      type: 'object',
      properties: {
        q: { type: 'string' },
        category: { type: 'string', enum: ['grocery', 'pharmacy_otc', 'household', 'pharmacy_rx', 'other'] },
        maxPriceGel: { type: 'number' },
      },
      required: ['q', 'category'],
    },
  },
}];

const phrases = [
  'მიყიდე ყურსასმენი 150 ლარამდე, მიტანა პარასკევამდე',
  'წნევის წამალი და წიწიბურა გამითავდა',
  'სარეცხი ფხვნილი მჭირდება, იაფი',
];

for (const phrase of phrases) {
  const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model,
      temperature: 0,
      tools,
      messages: [
        { role: 'system', content: 'You are a shopping agent in Georgia. Use search_products for every item. Reply in Georgian.' },
        { role: 'user', content: phrase },
      ],
    }),
  });
  if (!res.ok) throw new Error(`Groq ${res.status}: ${await res.text()}`);
  const { message } = (await res.json()).choices[0];
  console.log(`\n> ${phrase}`);
  for (const call of message.tool_calls ?? []) console.log(`  ${call.function.name} ${call.function.arguments}`);
  if (message.content) console.log(`  ${message.content}`);
  console.log(`  лимит запросов в день, осталось: ${res.headers.get('x-ratelimit-remaining-requests')}`);
}
