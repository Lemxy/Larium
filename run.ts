// Запуск: node run.ts            (все сервисы)
//         node run.ts control    (один: shop, control, payment, agent)
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { envFor, loadEnv } from './env.ts';

export const FILES: Record<string, string> = {
  shop: 'agent/dev-shop.ts', // временно, пока нет shops/
  control: 'control/server.ts',
  payment: 'payment/payment.ts',
  agent: 'agent/agent.ts',
};

export function start(service: string, all: Record<string, string | undefined> = loadEnv()) {
  if (!FILES[service]) throw new Error(`Нет сервиса ${service}: ${Object.keys(FILES).join(', ')}`);
  return spawn(process.execPath, [FILES[service]], {
    cwd: fileURLToPath(new URL('.', import.meta.url)), env: envFor(service, all), stdio: 'inherit',
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const names = process.argv.slice(2);
  for (const name of names.length ? names : Object.keys(FILES)) start(name);
}
