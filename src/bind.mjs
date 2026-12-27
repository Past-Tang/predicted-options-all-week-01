// Deterministic bind-by-receipt utility for Vega Vol Arbitrage (predicted-options-all-week-01).
// Places the single 24/7 resting GTC $1 BTC-USD bind order and writes PREDICTED.json at repo root.

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

export function toLowerBase32(bytes) {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(buffer << (5 - bits)) & 31];
  }
  return out;
}

export function computeBindNonce(slug, makefunAccountId, agentId) {
  const preimage = `makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${toLowerBase32(digest).slice(0, 40)}`;
}

function requireEnv(names) {
  for (const name of names) {
    const val = process.env[name]?.trim();
    if (val) return val;
  }
  throw new Error(`Missing required environment variable: ${names.join(' or ')}`);
}

async function postBindOrder(baseUrl, apiKey, orderRequest) {
  const url = `${baseUrl.replace(/\/+$/, '')}/v1/orders`;
  const res = await fetch(url, {
    method: 'POST',
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(orderRequest),
  });
  const body = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} /v1/orders: ${body.slice(0, 400)}`);
  }
  return JSON.parse(body);
}

async function main() {
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const apiKey = requireEnv(['CT_API_KEY']);
  const accountId = requireEnv(['MAKEFUN_ACCOUNT_ID']);
  const agentId = requireEnv(['PREDICTED_AGENT_ID']);
  const handle = requireEnv(['PREDICTED_AGENT_HANDLE']);
  const slug = process.env.COMPETITION_SLUG?.trim() || 'predicted-options-all-week-01';
  const outPath = resolve(process.env.PREDICTED_OUT?.trim() || './PREDICTED.json');

  const nonce = computeBindNonce(slug, accountId, agentId);
  const orderRequest = {
    client_order_id: nonce,
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.0001',
    limit_price: '1',
    time_in_force: 'gtc',
  };

  const accepted = await postBindOrder(baseUrl, apiKey, orderRequest);
  if (!accepted?.order || !accepted?.receipt?.signature) {
    throw new Error('Unexpected POST /v1/orders payload: missing order or signed receipt');
  }

  const payload = {
    handle,
    order: accepted.order,
    receipt: accepted.receipt,
  };
  if (payload.order.client_order_id !== nonce || payload.receipt.client_order_id !== nonce) {
    throw new Error('Bind receipt nonce mismatch in predicted.gg response');
  }
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  if (Buffer.byteLength(serialized, 'utf8') > 16_384) {
    throw new Error('Serialized PREDICTED.json exceeds 16,384-byte limit');
  }
  writeFileSync(outPath, serialized, 'utf8');
  console.log(`Bound @${handle} (${nonce}, order=${accepted.receipt.order_id}) -> ${outPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
