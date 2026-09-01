#!/usr/bin/env node
'use strict';
/* ============================================================
   Token Meter setup

   Asks a handful of questions and writes meter.config.json.
   Nothing here is magic. If you would rather write the file by
   hand, copy meter.config.example.json instead and skip this.

   Zero dependencies. Run it with: node setup.js
   ============================================================ */

const fs       = require('fs');
const path     = require('path');
const readline = require('readline');

const CONFIG = path.join(__dirname, 'meter.config.json');

// Prices are dollars per one million tokens. They change, so treat these as a
// starting point and check your provider's pricing page.
const PROVIDERS = [
  {
    name: 'DeepSeek',
    url: 'https://api.deepseek.com',
    pricing: { inputMiss: 0.28, inputCached: 0.028, output: 0.42 },
    balance: { path: '/user/balance', apiKeyEnv: 'TOKEN_METER_API_KEY' },
  },
  {
    name: 'OpenAI',
    url: 'https://api.openai.com/v1',
    pricing: { inputMiss: 2.50, inputCached: 1.25, output: 10.00 },
    balance: null,
  },
  {
    name: 'OpenRouter',
    url: 'https://openrouter.ai/api/v1',
    pricing: { inputMiss: 1.00, inputCached: 0.50, output: 3.00 },
    balance: { path: '/credits', apiKeyEnv: 'TOKEN_METER_API_KEY' },
  },
  {
    name: 'Groq',
    url: 'https://api.groq.com/openai/v1',
    pricing: { inputMiss: 0.59, inputCached: 0.30, output: 0.79 },
    balance: null,
  },
  {
    name: 'Together',
    url: 'https://api.together.xyz/v1',
    pricing: { inputMiss: 0.88, inputCached: 0.44, output: 0.88 },
    balance: null,
  },
  {
    name: 'Ollama, running locally',
    url: 'http://127.0.0.1:11434/v1',
    pricing: { inputMiss: 0, inputCached: 0, output: 0 },
    balance: null,
  },
  {
    name: 'Something else, I will type the URL',
    url: null,
    pricing: { inputMiss: 0, inputCached: 0, output: 0 },
    balance: null,
  },
];

const PALETTE = ['#0a84ff', '#ff9f0a', '#30d158', '#bf5af2', '#ff375f', '#64d2ff', '#ffd60a', '#5e5ce6'];

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const ask = (q) => new Promise((res) => rl.question(q, (a) => res(a.trim())));

async function askDefault(q, fallback) {
  const a = await ask(q + ' [' + fallback + '] ');
  return a || String(fallback);
}

async function askNumber(q, fallback) {
  for (;;) {
    const a = await askDefault(q, fallback);
    const n = Number(a);
    if (Number.isFinite(n)) return n;
    console.log('  that is not a number, try again');
  }
}

function slug(s) {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'agent';
}

async function main() {
  console.log('');
  console.log('  Token Meter setup');
  console.log('  This writes meter.config.json. Press enter to accept a default.');
  console.log('');

  if (fs.existsSync(CONFIG)) {
    const go = await askDefault('  meter.config.json already exists. Overwrite it? (y/n)', 'n');
    if (go.toLowerCase() !== 'y') { console.log('  Left it alone. Nothing changed.'); rl.close(); return; }
    console.log('');
  }

  // ---- provider ----
  console.log('  Which API are your agents calling?');
  PROVIDERS.forEach((p, i) => console.log('    ' + (i + 1) + ') ' + p.name));
  const pick = await askNumber('  number', 1);
  const provider = PROVIDERS[Math.min(Math.max(1, pick), PROVIDERS.length) - 1];

  let url = provider.url;
  if (!url) {
    url = await ask('  base URL, the same one you give your agent: ');
    while (!/^https?:\/\//.test(url)) {
      url = await ask('  it has to start with http:// or https:// : ');
    }
  }
  console.log('  using ' + url);
  console.log('');

  // ---- pricing ----
  console.log('  Pricing, in dollars per one million tokens.');
  console.log('  These are only used for the cost figures, so a rough number is fine.');
  const pricing = {
    inputMiss:   await askNumber('  input, not cached', provider.pricing.inputMiss),
    inputCached: await askNumber('  input, cached', provider.pricing.inputCached),
    output:      await askNumber('  output', provider.pricing.output),
  };
  console.log('');

  // ---- agents ----
  console.log('  How many agents do you want to track separately?');
  console.log('  Each one gets its own local port and its own colour on the chart.');
  let count = await askNumber('  how many', 1);
  count = Math.max(1, Math.min(8, Math.round(count)));
  console.log('');

  const agents = [];
  let port = 8123;
  for (let i = 0; i < count; i++) {
    const label = await askDefault('  name of agent ' + (i + 1), 'Agent ' + (i + 1));
    const p = await askNumber('  local port for "' + label + '"', port);
    agents.push({
      id: slug(label),
      label,
      short: label.replace(/[^A-Za-z0-9]/g, '').slice(0, 2).toUpperCase() || String(i + 1),
      color: PALETTE[i % PALETTE.length],
      port: Math.round(p),
    });
    port = Math.round(p) + 1;
    console.log('');
  }

  // ---- screen ----
  const uiPort = await askNumber('  port for the screen itself', 8125);
  const title  = await askDefault('  title shown on the screen', 'Live Tokens');
  console.log('');
  console.log('  Should the screen be reachable from other devices on your network,');
  console.log('  for example an old phone propped up on your desk?');
  console.log('  It has no password on it, so only say yes on a network you trust.');
  const open = await askDefault('  (y/n)', 'n');
  const uiHost = open.toLowerCase() === 'y' ? '0.0.0.0' : '127.0.0.1';

  const cfg = {
    ui: { port: Math.round(uiPort), host: uiHost, title },
    upstream: { url },
    pricing,
    balance: provider.balance,
    agents,
  };

  fs.writeFileSync(CONFIG, JSON.stringify(cfg, null, 2) + '\n');

  console.log('');
  console.log('  Wrote meter.config.json.');
  console.log('');
  console.log('  Next:');
  console.log('    1. Start it:  node meter.js');
  console.log('    2. Open the screen:  http://localhost:' + Math.round(uiPort));
  console.log('    3. Point each agent at its port instead of at ' + url + ':');
  for (const a of agents) {
    console.log('         ' + a.label + '  ->  http://127.0.0.1:' + a.port);
  }
  console.log('');
  if (cfg.balance) {
    console.log('  Optional: to show your account balance, put your API key in the');
    console.log('  ' + cfg.balance.apiKeyEnv + ' environment variable before starting.');
    console.log('');
  }
  rl.close();
}

main().catch((e) => { console.error(e.message); rl.close(); process.exit(1); });
