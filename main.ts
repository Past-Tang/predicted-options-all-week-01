// Sandbox entrypoint for predicted-options-all-week-01 (program/v1, Node 22 TypeScript, zero third-party deps).
// Deterministically validates PREDICTED.json (size cap, handle, cryptographic bind nonce format, $1 BTC-USD resting
// GTC order invariants, and receipt signature linkage) and writes byte-identically to /output/PREDICTED.json.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const COMPETITION_SLUG = 'predicted-options-all-week-01';
const DEFAULT_EXPECTED_HANDLE = 'vega-intraday-opra';
const MAX_BIND_FILE_BYTES = 16_384;
const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
const HANDLE_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const AGENT_ID_RE = /^agt_[a-z2-7]{20,32}$/;
const ORDER_ID_RE = /^ord_[a-z2-7]{20,32}$/;
const NONCE_RE = /^mf1:[a-z2-7]{40}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;

interface BindOrder {
  id: string;
  client_order_id: string;
  agent_id: string;
  symbol: string;
  asset_class: string;
  side: string;
  type: string;
  qty: string;
  limit_price: string;
  time_in_force: string;
  status: string;
  filled_qty: string;
  seq?: number;
}

interface BindReceipt {
  version: number;
  log_origin?: string;
  agent_id: string;
  order_id: string;
  client_order_id: string;
  server_time?: string;
  body_hash: string;
  commitment: string;
  signature: string;
}

interface PredictedBindDocument {
  handle: string;
  order: BindOrder;
  receipt: BindReceipt;
}

export function encodeLowerBase32Unpadded(bytes: Uint8Array): string {
  let encoded = '';
  let accumulator = 0;
  let bitCount = 0;
  for (const byte of bytes) {
    accumulator = (accumulator << 8) | byte;
    bitCount += 8;
    while (bitCount >= 5) {
      bitCount -= 5;
      encoded += BASE32_ALPHABET[(accumulator >>> bitCount) & 0x1f];
    }
  }
  if (bitCount > 0) {
    encoded += BASE32_ALPHABET[(accumulator << (5 - bitCount)) & 0x1f];
  }
  return encoded;
}

export function computePredictedBindNonce(
  competitionSlug: string,
  makefunAccountId: string,
  agentId: string,
): string {
  const preimage = `makefun predicted bind v1\n${competitionSlug}\n${makefunAccountId}\n${agentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${encodeLowerBase32Unpadded(digest).slice(0, 40)}`;
}

export function validatePredictedBindBytes(
  rawBytes: Buffer,
  expectedAccountId?: string,
  expectedHandle: string = process.env.EXPECTED_PREDICTED_HANDLE?.trim() || DEFAULT_EXPECTED_HANDLE,
): PredictedBindDocument {
  if (rawBytes.byteLength === 0 || rawBytes.byteLength > MAX_BIND_FILE_BYTES) {
    throw new Error(
      `PREDICTED.json byte length ${rawBytes.byteLength} outside valid range (1..${MAX_BIND_FILE_BYTES})`,
    );
  }

  let doc: PredictedBindDocument;
  try {
    doc = JSON.parse(rawBytes.toString('utf8')) as PredictedBindDocument;
  } catch (err) {
    throw new Error(`PREDICTED.json is not valid UTF-8 JSON: ${(err as Error).message}`);
  }

  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new Error('PREDICTED.json root must be a JSON object');
  }
  if (typeof doc.handle !== 'string' || !HANDLE_RE.test(doc.handle)) {
    throw new Error(`Invalid or placeholder predicted.gg handle: ${String(doc.handle)}`);
  }
  if (expectedHandle && doc.handle !== expectedHandle) {
    throw new Error(`Bound handle mismatch: expected "${expectedHandle}", got "${doc.handle}"`);
  }

  const { order, receipt } = doc;
  if (!order || typeof order !== 'object' || !receipt || typeof receipt !== 'object') {
    throw new Error('PREDICTED.json must contain both order and receipt objects');
  }
  if (!NONCE_RE.test(order.client_order_id)) {
    throw new Error(`Invalid bind nonce format in order.client_order_id: ${String(order.client_order_id)}`);
  }
  if (!AGENT_ID_RE.test(order.agent_id) || !ORDER_ID_RE.test(order.id)) {
    throw new Error('Invalid predicted.gg agent_id or order.id format in PREDICTED.json');
  }
  if (
    order.symbol !== 'BTC-USD' ||
    order.asset_class !== 'crypto' ||
    order.side !== 'buy' ||
    order.type !== 'limit' ||
    order.qty !== '0.0001' ||
    order.limit_price !== '1' ||
    order.time_in_force !== 'gtc'
  ) {
    throw new Error('Bind order must be a resting GTC limit buy of 0.0001 BTC-USD at limit_price "1" (crypto)');
  }
  if (order.filled_qty !== '0') {
    throw new Error(`Bind order must remain unfilled (filled_qty="0"), got ${String(order.filled_qty)}`);
  }
  if (order.seq !== undefined && (!Number.isInteger(order.seq) || order.seq < 1)) {
    throw new Error(`Invalid order.seq in PREDICTED.json: ${String(order.seq)}`);
  }
  if (receipt.version !== 1) {
    throw new Error(`Unsupported predicted.gg receipt version: ${String(receipt.version)}`);
  }
  if (receipt.server_time !== undefined && Number.isNaN(Date.parse(receipt.server_time))) {
    throw new Error(`Invalid receipt.server_time RFC3339 timestamp: ${String(receipt.server_time)}`);
  }
  if (
    receipt.client_order_id !== order.client_order_id ||
    receipt.agent_id !== order.agent_id ||
    receipt.order_id !== order.id
  ) {
    throw new Error('Receipt linkage mismatch against order (client_order_id, agent_id, or order_id)');
  }
  if (!HEX64_RE.test(receipt.body_hash) || !HEX64_RE.test(receipt.commitment)) {
    throw new Error('Receipt body_hash and commitment must be 64-char lowercase SHA-256 hex strings');
  }
  if (
    typeof receipt.signature !== 'string' ||
    receipt.signature.length < 32 ||
    receipt.signature.includes('PLACEHOLDER')
  ) {
    throw new Error('Receipt signature is missing or uninitialized placeholder');
  }
  const sigBytes = Buffer.from(receipt.signature, 'base64');
  if (sigBytes.byteLength < 32) {
    throw new Error(`Receipt signature decoded byte length too short: ${sigBytes.byteLength}`);
  }

  if (expectedAccountId && expectedAccountId.trim().length > 0) {
    const expectedNonce = computePredictedBindNonce(
      COMPETITION_SLUG,
      expectedAccountId.trim(),
      order.agent_id,
    );
    if (order.client_order_id !== expectedNonce) {
      throw new Error(`Cryptographic bind nonce mismatch: expected ${expectedNonce}, got ${order.client_order_id}`);
    }
  }

  return doc;
}

function resolveBotDir(): string {
  const explicit = process.env.MAKEFUN_BOT_DIR?.trim();
  if (explicit) return explicit;
  if (existsSync('/bot/PREDICTED.json')) return '/bot';
  return dirname(fileURLToPath(import.meta.url));
}

export function runSandboxEntrypoint(): void {
  const botDir = resolveBotDir();
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR?.trim() || '/output';
  const sourcePath = join(botDir, 'PREDICTED.json');
  const destPath = join(outputDir, 'PREDICTED.json');
  const tmpDestPath = join(outputDir, `.PREDICTED.json.tmp.${process.pid}`);

  const rawBytes = readFileSync(sourcePath);
  validatePredictedBindBytes(rawBytes, process.env.MAKEFUN_ACCOUNT_ID);

  mkdirSync(outputDir, { recursive: true });
  writeFileSync(tmpDestPath, rawBytes);
  renameSync(tmpDestPath, destPath);
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]);

if (isDirectRun) {
  try {
    runSandboxEntrypoint();
  } catch (err) {
    console.error(`Sandbox bind verification failed: ${(err as Error).message}`);
    process.exit(1);
  }
}
