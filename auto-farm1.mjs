/**
 * auto-farm1.mjs — Automated FLOP Testnet Inference Farmer
 *
 * Configuration via .env:
 *  - WALLET_PASSWORD         : Keystore JSON password (Required)
 *  - FLOP_WALLET_PATH        : Path to keystore JSON file (Default: ./wallet.json)
 *  - FLOP_RPC                : WebSocket RPC endpoint (Default: wss://testnet.flop.network)
 *  - FLOP_STOP_FLOP          : Minimum balance threshold to stop farming (Default: 2.0)
 *  - FLOP_MAX_TOKENS         : Max output tokens per session (Default: 256)
 *  - FLOP_TURN_PAUSE_MS      : Delay between settled turns in ms (Default: 20000)
 *  - FLOP_SESSION_TIMEOUT_MS : Watchdog timeout per session in ms (Default: 600000)
 *  - FLOP_CLOCK_FIX          : Set to "0" to disable automatic clock skew adjustment
 */
import { readFile } from 'node:fs/promises';
import 'dotenv/config';
import { Keyring } from '@polkadot/keyring';
import { cryptoWaitReady, decodeAddress } from '@polkadot/util-crypto';
import { hexToU8a, u8aEq, u8aToHex } from '@polkadot/util';
import * as sdk from '@flop-labs/sdk';
import { assertFinalizedHeadFresh } from './node_modules/@flop-labs/sdk/dist/compute-channel/flop-submitter.js';
import { offerFromRow } from './node_modules/@flop-labs/sdk/dist/compute-channel/offer-row.js';
import { createDirectSessionRuntime } from './node_modules/@flop-labs/sdk/dist/compute-channel/direct-session-chain.js';
import { channelIdV1 } from './node_modules/@flop-labs/sdk/dist/compute-channel/transcript.js';

const { FLOP_RPC, WALLET_PASSWORD } = process.env;
const WALLET_PATH = process.env.FLOP_WALLET_PATH || './wallet.json';
const FEED_URL = process.env.FLOP_INDEXER_URL || 'https://flopmesh.com';

const MAILBOX_URL = process.env.FLOP_MAILBOX || 'https://mailbox.testnet.flop.network';
const EXPLORER_URL = process.env.FLOP_EXPLORER || 'https://testnet.flopscan.io';

const STOP_FLOP = Number(process.env.FLOP_STOP_FLOP || 2.0);
const FEE_BUFFER_FLOP = 0.05; // Ruang untuk fee extrinsic di atas batas stop
const MAX_TOKENS = 256;
const TURN_PAUSE_MS = 20_000;

const SESSION_TIMEOUT_MS = Number(process.env.FLOP_SESSION_TIMEOUT_MS || 600_000);

const FETCH_TIMEOUT_MS = Number(process.env.FLOP_FETCH_TIMEOUT_MS || 45_000);

const QUERIES = [
  'Write a thorough technical overview of state-channel settlement in decentralized AI inference networks.',
  'Compare hardware enclaves (TEE) and zero-knowledge proofs for verifiable GPU computation.',
  'Explain exponential backoff, idempotency keys, and nonce management for high-throughput blockchain clients.',
  'Describe deterministic token metering and receipt verification in trustless inference protocols.'
];

const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const toFlop = (raw) => Number(raw) / 1e18;
const minerCooldowns = new Map();
let lastMiner = '';
let preparedChannelId = null; // channelId dari onPrepared, cadangan bila error tanpa err.channelId

const nativeFetch = globalThis.fetch;
globalThis.fetch = function fetchWithTimeout(input, init) {
  if (init?.signal) return nativeFetch(input, init);
  return nativeFetch(input, { ...(init || {}), signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
};

function withTimeout(promise, ms, label = 'sesi') {
  promise.catch(() => {  });
  let timer;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} melebihi ${Math.round(ms / 1000)} s`)), ms);
    timer.unref?.();
  });
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}

function recordMinerFailure(miner, errorMsg = '') {
  const msg = errorMsg.toLowerCase();

  if (/no live signed offer|offernonceused|already accepted/.test(msg)) return;
  if (/outcome unknown|reconcile|disconnected|websocket|not connected|finalized head|no healthy rpc|api-ws|sesi melebihi/i.test(msg)) return;

  const isTransient = /busy|timeout|expired|429|503|rate|capacity|reserved|full/.test(msg);
  const cooldownMs = isTransient ? 60_000 : 15 * 60_000;
  minerCooldowns.set(miner, Date.now() + cooldownMs);
}

class FinalizedEraSubmitter {
  constructor(api, signer, waitForFinality = true) {
    this.inner = new sdk.computeChannel.FlopChainSubmitter(api, signer, waitForFinality);
  }
  get payer() { return this.inner.payer; }
  get waitsForFinality() { return this.inner.waitsForFinality; }
  prepare(pallet, method, args, boundFee, checkpoint) {
    return this.inner.prepare(pallet, method, args, boundFee, checkpoint);
  }
  async submit(pallet, method, args) {
    const prepared = await this.prepare(pallet, method, args);
    return prepared.send();
  }
}

async function probe(rpc, pin) {
  const api = await sdk.connectFlopApi(rpc, undefined, { expectedGenesisHash: pin, timeoutMs: 8_000 });
  const finHash = await api.rpc.chain.getFinalizedHead();
  const [fin, best] = await Promise.all([api.rpc.chain.getHeader(finHash), api.rpc.chain.getHeader()]);

  let ageMs = null;
  try {
    const ts = await (await api.at(finHash)).query.timestamp.now();
    ageMs = Date.now() - Number(ts.toString());
  } catch {  }
  return { api, finHash, fin: fin.number.toNumber(), best: best.number.toNumber(), ageMs };
}

async function connectHealthyFast(rpc, pin) {
  let fallback = null;
  for (let round = 1; round <= 4; round++) {
    const settled = await Promise.allSettled(Array.from({ length: 8 }, () => probe(rpc, pin)));
    const answers = settled.filter((s) => s.status === 'fulfilled').map((s) => s.value);
    const candidates = answers
      .filter((c) => c.best - c.fin < 32) // gap finality masuk akal
      .sort((a, b) => b.fin - a.fin);

    if (candidates.length) {
      const chosen = candidates[0];
      for (const c of candidates) if (c !== chosen) await c.api.disconnect().catch(() => {});
      if (fallback && fallback !== chosen) await fallback.api.disconnect().catch(() => {});
      for (const c of answers) if (!candidates.includes(c)) await c.api.disconnect().catch(() => {});
      const age = chosen.ageMs == null ? '?' : `${(chosen.ageMs / 1000).toFixed(1)} s`;
      console.log(`[RPC ${round}] ${answers.length}/8 menjawab; dipakai finalized=${chosen.fin} gap=${chosen.best - chosen.fin} umur=${age}`);
      return chosen.api;
    }

    if (answers[0] && !fallback) fallback = answers.sort((a, b) => b.fin - a.fin)[0];
    console.log(`[RPC ${round}] ${answers.length}/8 menjawab; belum ada node dengan finality wajar`);
    for (const c of answers) if (c !== fallback) await c.api.disconnect().catch(() => {});
    await pause(2_000);
  }
  if (fallback) {
    console.warn('[RPC] memakai node terbaik yang tersedia; signing akan ditolak bila head masih basi.');
    return fallback.api;
  }
  throw new Error('tidak ada node RPC yang bisa dipakai');
}

async function assertSane(api) {
  const finHash = await api.rpc.chain.getFinalizedHead();
  const [fin, best] = await Promise.all([api.rpc.chain.getHeader(finHash), api.rpc.chain.getHeader()]);
  const gap = best.number.toNumber() - fin.number.toNumber();
  if (gap >= 32) throw new Error(`finality tertinggal ${gap} blok`);
  return fin.number.toNumber();
}

async function calibrateClock(api, log) {
  if (process.env.FLOP_CLOCK_FIX === '0') return 0;

  const samples = [];
  const until = Date.now() + 10_000;
  while (Date.now() < until && samples.length < 40) {
    try {
      const hash = await api.rpc.chain.getBlockHash();
      const ts = await (await api.at(hash)).query.timestamp.now();
      samples.push(Date.now() - Number(ts.toString()));
    } catch {  }
    await pause(250);
  }
  if (samples.length < 3) {
    log('[jam] sampel timestamp tidak cukup; koreksi jam dilewati.');
    return 0;
  }
  samples.sort((a, b) => a - b);
  const skew = Math.max(-10_000, Math.min(10_000, samples[Math.floor(samples.length * 0.1)]));
  if (Math.abs(skew) < 1_500) {
    log(`[jam] selisih terhadap rantai ${skew} ms; tidak perlu koreksi.`);
    return 0;
  }
  const nativeNow = Date.now.bind(Date);
  Date.now = () => nativeNow() - skew;
  log(`[jam] jam mesin ${skew > 0 ? 'di depan' : 'di belakang'} rantai ${(Math.abs(skew) / 1000).toFixed(2)} s; Date.now() dikoreksi untuk proses ini.`);
  return skew;
}

async function assertFresh(api) {
  const finHash = await api.rpc.chain.getFinalizedHead();
  await assertFinalizedHeadFresh(api, finHash);
  return finHash;
}

async function ensureApi(current, rpc, pin) {
  if (current?.isConnected) {
    try { await assertSane(current); return current; } catch {  }
    try { await pause(2_000); await assertSane(current); return current; } catch {  }
  }
  if (current) await current.disconnect().catch(() => {});
  return connectHealthyFast(rpc, pin);
}

async function fetchLive() {
  const res = await fetch(`${FEED_URL}/live`);
  if (!res.ok) throw new Error(`GET /live -> HTTP ${res.status}`);
  return res.json();
}

let chainMeta = { at: 0 };

async function chainMetaFor(api, force = false) {
  if (!force && Date.now() - chainMeta.at < 2_000 && chainMeta.at) return chainMeta;
  const bestHash = await api.rpc.chain.getBlockHash();
  const [at, header] = await Promise.all([api.at(bestHash), api.rpc.chain.getHeader(bestHash)]);
  const feeProfile = await sdk.computeChannel.newSessionOfferFeeProfile(at);
  const maxTurns = Number(at.consts.computeChannel.maxSettlementTurns.toString());
  chainMeta = {
    at: Date.now(), bestHash, at,
    block: BigInt(header.number.toString()),
    feeProfile, maxTurns,
    genesis: api.genesisHash.toU8a()
  };
  return chainMeta;
}

async function mailboxOffers(miner, block) {
  const url = `${MAILBOX_URL}/api/session-offers?miner=${encodeURIComponent(miner)}&minExpiry=${block + 1n}&limit=8`;
  const res = await fetch(url, { signal: AbortSignal.timeout(6_000) });
  if (!res.ok) throw new Error(`mailbox HTTP ${res.status}`);
  const body = await res.json();
  return Array.isArray(body?.data) ? body.data : [];
}

async function scanOffers(api, { budgetRaw, liveMap, miners }) {
  const meta = await chainMetaFor(api);
  const allowed = miners ?? [...liveMap.keys()];
  if (!allowed.length) return { offers: [], block: meta.block };

  const batches = await Promise.allSettled(allowed.map((miner) => mailboxOffers(miner, meta.block)));
  const rows = [];
  for (const b of batches) if (b.status === 'fulfilled') rows.push(...b.value);

  const covered = new Set(rows.map((r) => r?.offer?.miner).filter(Boolean));
  if (covered.size < allowed.length) {
    try {
      const res = await fetch(`${FEED_URL}/api/session-offers?limit=100`, { signal: AbortSignal.timeout(8_000) });
      if (res.ok) {
        const body = await res.json();
        for (const row of body.data || []) {
          const m = row?.offer?.miner;
          if (m && !covered.has(m)) rows.push(row);
        }
      }
    } catch {  }
  }

  const seen = new Set();
  const out = [];
  for (const row of rows) {
    try {
      const { offer, minerSignature } = offerFromRow(row);
      const info = liveMap.get(offer.miner);
      if (!info) continue;
      if (miners && !miners.includes(offer.miner)) continue;
      const key = `${offer.miner}|${offer.nonce}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (offer.forward || offer.feeProfile !== meta.feeProfile) continue;
      if (offer.expiry <= meta.block + 90n) continue;
      if (offer.maxTurns < 1 || offer.maxTurns > meta.maxTurns) continue;
      if (offer.maxDuration <= 0n) continue;
      if (offer.minEscrow > budgetRaw) continue;
      if (!sdk.computeChannel.verify(
        decodeAddress(offer.miner),
        sdk.computeChannel.sessionOfferMessage(meta.genesis, offer),
        minerSignature
      )) continue;

      out.push({ offer, minerSignature, info, rel: row?.onChainFacts?.reliability || null });
    } catch {  }
  }

  let available = out;
  if (out.length) {
    try {
      const flags = await meta.at.query.computeChannel.usedOfferNonces.multi(
        out.map((c) => [c.offer.miner, c.offer.nonce])
      );
      available = out.filter((_, i) => flags[i]?.isNone);
    } catch {  }
  }
  return { offers: available, block: meta.block };
}

async function isOfferUsable(api, candidate) {
  const meta = await chainMetaFor(api);
  if (candidate.offer.expiry <= meta.block + 30n) return false;
  const used = await meta.at.query.computeChannel.usedOfferNonces(candidate.offer.miner, candidate.offer.nonce);
  return used.isNone;
}

function shuffle(list) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

async function readChannel(api, channelIdHex) {
  const head = await api.rpc.chain.getFinalizedHead();
  const [at, header] = await Promise.all([api.at(head), api.rpc.chain.getHeader(head)]);
  const raw = await at.query.computeChannel.channels(hexToU8a(channelIdHex));
  if (raw.isNone) return null;
  const c = raw.unwrap();
  return {
    state: c.state.type,
    escrow: BigInt(c.escrow.toString()),
    openedAt: BigInt(c.openedAt.toString()),
    maxDuration: BigInt(c.sla.maxDuration.toString()),
    endBlock: BigInt(c.openedAt.toString()) + BigInt(c.sla.maxDuration.toString()),
    now: BigInt(header.number.toString())
  };
}

async function discoverOpenChannels(address) {
  const found = new Map();
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      let offset = 0;
      for (;;) {
        const url = `${EXPLORER_URL}/api/compute-channels?agent=${encodeURIComponent(address)}&status=open&limit=100&offset=${offset}`;
        const res = await fetch(url);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = await res.json();
        for (const ch of body.data || []) if (ch?.channelId) found.set(ch.channelId.toLowerCase(), ch);
        if (!body.pagination?.hasMore || (body.data || []).length === 0) break;
        offset += body.data.length;
      }
      return [...found.keys()];
    } catch {
      await pause(1_500 * (attempt + 1));
    }
  }
  return [...found.keys()];
}

async function start() {
  await cryptoWaitReady();

  const keyData = JSON.parse(await readFile(WALLET_PATH, 'utf8'));
  const pair = new Keyring({ type: 'sr25519' }).addFromJson(keyData);
  pair.decodePkcs8(WALLET_PASSWORD);

  const net = sdk.getFlopNetworkProfile('testnet');
  const rpc = FLOP_RPC || net.rpc;

  let api = await connectHealthyFast(rpc, net.expectedGenesisHash);
  await calibrateClock(api, (m) => console.log(m));
  console.log('Dompet aktif :', pair.address);
  console.log('Batas stop   :', STOP_FLOP, 'FLOP');

  const pending = new Map();

  for (const id of await discoverOpenChannels(pair.address)) {
    try {
      const ch = await readChannel(api, id);
      if (ch && ch.state !== 'Closed') pending.set(id, { escrow: ch.escrow, endBlock: ch.endBlock });
    } catch {  }
  }
  if (pending.size) console.log(`Channel terbuka dari sesi sebelumnya: ${pending.size}`);

  let runtimeCache = new Map(); // key: miner|model|seconds
  let liveCache = { at: 0, map: new Map() };

  async function liveMap(force = false) {
    if (!force && Date.now() - liveCache.at < 30_000 && liveCache.map.size) return liveCache.map;
    const live = await fetchLive();
    const map = new Map(
      (live.miners || [])
        .filter((m) =>
          m.ready && !m.gasPaused &&
          !m.waiting &&
          m.capacity_fits !== false &&
          (m.capacity_free_slots ?? 0) >= 2 &&   // jangan pilih miner yang hampir penuh
          (m.latencyMs ?? 0) <= 1_500            // dan/atau lambat menjawab
        )
        .map((m) => [m.miner, m])
    );
    liveCache = { at: Date.now(), map };
    return map;
  }

  async function reseedPending() {
    try {
      for (const id of await discoverOpenChannels(pair.address)) {
        if (pending.has(id)) continue;
        try {
          const ch = await readChannel(api, id);
          if (ch && ch.state !== 'Closed') {
            pending.set(id, { escrow: ch.escrow, endBlock: ch.endBlock });
            console.log(`[REKONSILIASI] channel ${id.slice(0, 12)}â€¦ masih ${ch.state}; escrow ${toFlop(ch.escrow).toFixed(4)} FLOP`);
          }
        } catch {  }
      }
    } catch {  }
  }

  const healthCache = new Map(); // endpoint -> { at, ok }
  async function minerHealthy(info) {
    const now = Date.now();
    const hit = healthCache.get(info.endpoint);
    if (hit && now - hit.at < 60_000) return hit.ok;
    let ok = false;
    try {
      const res = await nativeFetch(`${info.endpoint.replace(/\/$/, '')}/session/info`, {
        redirect: 'error',
        signal: AbortSignal.timeout(5_000)
      });
      await res.body?.cancel().catch(() => {});
      ok = true;
    } catch { ok = false; }
    healthCache.set(info.endpoint, { at: now, ok });
    if (!ok) console.log(`  miner ${info.name || info.miner.slice(0, 8)} tidak menjawab /session/info (5 s); dilewati`);
    return ok;
  }

  
  const evidenceCache = new Map(); // endpoint|enclaveKey -> timestamp lolos
  async function endpointProven(candidate, identity) {
    const key = `${candidate.info.endpoint}|${candidate.offer.enclaveKey}`;
    const at = evidenceCache.get(key);
    if (at && Date.now() - at < 120_000) return null;

    const { challenge, proof } = await sdk.computeChannel.requestSessionInfoProof(
      candidate.info.endpoint, fetch, AbortSignal.timeout(10_000), 2
    );
    const wire = proof?.model_identity;
    if (!proof?.ready) return 'miner melaporkan belum siap (signed)';
    if (!wire || !u8aEq(hexToU8a(wire.model_hash), candidate.offer.modelHash)) return 'model_hash endpoint beda dengan offer';
    if (wire.precision !== candidate.offer.precision) return 'precision endpoint beda dengan offer';
    if (typeof wire.backend_model_name !== 'string') return 'backend_model_name tidak ditandatangani';

    const ok = sdk.computeChannel.verifySessionInfoEvidence(
      { challenge: u8aToHex(challenge).slice(2), proof },
      {
        genesisHash: api.genesisHash.toU8a(),
        account: decodeAddress(candidate.offer.miner),
        enclaveKey: candidate.offer.enclaveKey,
        modelIdentity: { ...identity, backendModelName: wire.backend_model_name }
      }
    );
    if (!ok) return 'tanda tangan info-proof endpoint tidak cocok dengan identitas miner';
    evidenceCache.set(key, Date.now());
    return null;
  }

  async function reconnect() {
    api = await ensureApi(null, rpc, net.expectedGenesisHash);
    runtimeCache = new Map();
    chainMeta = { at: 0 };
    await reseedPending();
    return api;
  }

  
  async function reclaimExpired() {
    for (const [id, meta] of [...pending]) {
      try {
        const ch = await readChannel(api, id);
        if (!ch || ch.state === 'Closed') {
          pending.delete(id);
          console.log(`[REKONSILIASI] ${id.slice(0, 12)}â€¦ sudah Closed, escrow kembali.`);
          continue;
        }
        if (ch.now <= ch.endBlock) continue;
        console.log(`[REFUND] ${id.slice(0, 12)}â€¦ timeout di blok ${ch.now} (end ${ch.endBlock})`);
        const submitter = new FinalizedEraSubmitter(api, pair, true);
        const res = await submitter.submit('computeChannel', 'timeout', [hexToU8a(id)]);
        const ev = (res.events || []).find((e) => e.section === 'computeChannel' && e.method === 'TimedOutRefunded');
        const refundRaw = ev ? (ev.data.refunded ?? ev.data.escrow ?? ev.data[1] ?? null) : null;
        const refundText = refundRaw != null ? `${toFlop(BigInt(refundRaw)).toFixed(4)} FLOP Â· ` : '';
        console.log(`  OK Â· refund ${refundText}tx ${res.txHash}`);
        pending.delete(id);
      } catch (err) {
        console.error(`  refund ${id.slice(0, 12)}â€¦ gagal: ${String(err?.message || err).slice(0, 160)}`);
      }
    }
  }

  async function runtimeFor(candidate, info) {
    const secs = Math.min(Number(candidate.offer.maxDuration), info.maxDurationSeconds || 1200, 1200);
    const key = `${candidate.offer.miner}|${info.model}|${secs}`;
    if (runtimeCache.has(key)) return runtimeCache.get(key);

    const opts = {
      api,
      signer: pair,
      miner: candidate.offer.miner,
      model: info.model,
      endpoint: info.endpoint,
      indexerUrl: FEED_URL,
      via: 'offer',
      maxFlop: candidate.offer.minEscrow,
      maxDurationSeconds: secs,
      maxTokens: MAX_TOKENS,
      prompt: ''
    };
    const rt = await createDirectSessionRuntime(opts);

    let identityPromise = identityCache.get(info.model);
    if (!identityPromise) {
      identityPromise = rt.resolveIdentity().catch((e) => {
        identityCache.delete(info.model);
        throw e;
      });
      identityCache.set(info.model, identityPromise);
    }
    rt.resolveIdentity = () => identityPromise;
    rt.chain = new sdk.computeChannel.ComputeChannelChainClient(new FinalizedEraSubmitter(api, pair, true));

    const entry = { rt, opts, secs, key };
    runtimeCache.set(key, entry);
    return entry;
  }

  
  async function attemptOffer(candidate, promptText, maxTries = 4) {
    let lastMsg = '';
    for (let tryNo = 1; tryNo <= maxTries; tryNo++) {
      try {
        await assertFresh(api);
      } catch (err) {

        return { ok: false, stale: true, msg: `belum segar: ${err.message}` };
      }

      let entry = null;
      try {
        entry = await runtimeFor(candidate, candidate.info);
        const { rt, opts } = entry;
        opts.maxFlop = candidate.offer.minEscrow;
        opts.prompt = promptText;

        const identity = await rt.resolveIdentity();
        const unproven = await endpointProven(candidate, identity);
        if (unproven) {
          throw Object.assign(new Error(`endpoint tidak lolos info-proof: ${unproven}`), { skipMiner: true });
        }

        rt.offers = async (identity) => (
          u8aEq(candidate.offer.modelHash, identity.modelHash) && candidate.offer.precision === identity.precision
            ? [candidate]
            : []
        );

        try {
          await assertFresh(api);
        } catch (err) {
          throw Object.assign(new Error(err.message), { staleBeforeSign: true });
        }

        console.log(`\nMenjalankan sesi (${tryNo}/${maxTries}): ${candidate.info.model} @ ${candidate.info.endpoint} | escrow ${toFlop(candidate.offer.minEscrow).toFixed(4)} FLOP`);

        preparedChannelId = u8aToHex(channelIdV1(
          api.genesisHash.toU8a(),
          decodeAddress(pair.address),
          decodeAddress(candidate.offer.miner),
          BigInt(candidate.offer.nonce)
        ));
        const res = await withTimeout(sdk.runDirectSession(opts, rt), SESSION_TIMEOUT_MS, 'sesi');
        return { ok: true, res };
      } catch (err) {

        if (entry) runtimeCache.delete(entry.key);
        const msg = [err?.message, err?.cause?.message, err?.cause?.cause?.message]
          .filter(Boolean).join(' | ');

        if (err?.skipMiner) {
          minerCooldowns.set(candidate.offer.miner, Date.now() + 10 * 60_000);
          console.error(`  dilewati: ${msg.slice(0, 200)}`);
          return { ok: false, skipped: true, msg };
        }

        const channelId = err?.channelId ? u8aToHex(err.channelId) : (preparedChannelId || null);
        lastMsg = msg;
        console.error(`  gagal (${tryNo}/${maxTries}): ${msg.slice(0, 280)}`);
        try {
          const diag = sdk.computeChannel.getDirectSessionDiagnostics?.(err);
          if (diag) {
            console.error(`  tahap: ${diag.failure?.stage}/${diag.failure?.code} Â· pemulihan: ${diag.recovery?.stage}/${diag.recovery?.code}/${diag.recovery?.outcome}`);
          }
        } catch {  }

        if (/offernonceused|already accepted|no live signed offer/i.test(msg)) {
          return { ok: false, msg, channelId, consumed: true };
        }

        const preSign = /finalized head is .* s old|finality lags|usable mortal era|clock is off|not connected|disconnected|WebSocket|API-WS|FATAL|no healthy rpc|metadata/i.test(msg);
        if (preSign && tryNo < maxTries) {
          console.log('  belum ada extrinsic terkirim; pindah node lalu ulangi offer yang sama...');
          try { api = await reconnect(); lastFreshCheck = Date.now(); } catch (e) { console.error(`Reconnect gagal: ${e.message}`); }
          continue;
        }
        const stale = /finalized head is .* s old|finality lags|usable mortal era/i.test(msg);
        return { ok: false, msg, channelId, reconnected: preSign, stale };
      }
    }
    return { ok: false, msg: lastMsg || 'gagal setelah beberapa percobaan', reconnected: true };
  }

  let turn = 1;
  let lastFreshCheck = 0;
  let identityCache = new Map(); // model -> Promise<identity>

  while (true) {

    if (!api?.isConnected || Date.now() - lastFreshCheck > 12_000) {
      const previousApi = api;
      try {
        api = await ensureApi(api, rpc, net.expectedGenesisHash);
        lastFreshCheck = Date.now();
        if (api !== previousApi) {
          runtimeCache = new Map();
          chainMeta = { at: 0 };
        }
      } catch (err) {

        console.error(`Sambung ulang gagal: ${String(err?.message || err).slice(0, 160)}`);
        await pause(3_000);
        continue;
      }
    }
    try {
      await reclaimExpired();
    } catch (err) {
      console.error(`Rekonsiliasi gagal: ${String(err?.message || err).slice(0, 160)}`);
    }

    let acct;
    try {
      acct = await api.query.system.account(pair.address);
    } catch (err) {
      console.error(`Baca saldo gagal (${String(err?.message || err).slice(0, 120)}); menyambung ulang...`);
      try { api = await reconnect(); lastFreshCheck = Date.now(); } catch (e) { console.error(`Reconnect gagal: ${e.message}`); }
      await pause(2_000);
      continue;
    }
    const freeRaw = BigInt(acct.data.free.toBigInt());
    const lockedRaw = [...pending.values()].reduce((sum, p) => sum + (p.escrow || 0n), 0n);
    const effectiveRaw = freeRaw + lockedRaw;
    const freeFlop = toFlop(freeRaw);
    const effectiveFlop = toFlop(effectiveRaw);

    console.log(
      `\n[Putaran #${turn}] free ${freeFlop.toFixed(4)} FLOP` +
      (lockedRaw ? ` + terkunci ${toFlop(lockedRaw).toFixed(4)} = ${effectiveFlop.toFixed(4)}` : '') +
      ` (stop di ${STOP_FLOP} FLOP)`
    );

    if (effectiveFlop <= STOP_FLOP) {
      console.log(`Saldo efektif menyentuh ${STOP_FLOP} FLOP. Script dihentikan.`);
      break;
    }

    const budgetFlop = freeFlop - STOP_FLOP - FEE_BUFFER_FLOP;
    const budgetRaw = BigInt(Math.max(0, Math.floor(budgetFlop * 1e18)));
    if (budgetRaw <= 0n) {
      console.log('Sisa saldo bebas tidak cukup untuk membuka channel baru. Menunggu refund channel terkunci...');
      await pause(TURN_PAUSE_MS);
      turn++;
      continue;
    }

    let candidates = [];
    try {
      const live = await liveMap(turn % 10 === 1);
      const now = Date.now();
      const usableMiners = [...live.keys()].filter((m) => (minerCooldowns.get(m) || 0) <= now);
      const scan = await scanOffers(api, { budgetRaw, liveMap: live, miners: usableMiners });
      candidates = scan.offers;
      if (candidates.length) {
        console.log(`[Offer] blok ${scan.block} - segar & terverifikasi: ${candidates.length}`);
      }
    } catch (err) {
      console.error(`Scan offer gagal: ${String(err?.message || err).slice(0, 200)}`);
    }

    const health = (c) => {
      const i = c.info || {};
      const rel = c.rel || {};
      const settled = rel.settledCount ?? 0;
      const timeouts = rel.timeoutCount ?? 0;
      const rate = settled + timeouts > 0 ? timeouts / (settled + timeouts) : 0.35;
      const brokeOpens = (rel.offerOpenFailedCount ?? 0) > Math.max(settled, 20) ? 1.5 : 0;
      return toFlop(c.offer.minEscrow) * 2
        + rate * 6
        + brokeOpens
        + (i.in_progress ?? 0) / 8
        + (i.latencyMs ?? 0) / 1000
        - Math.min(i.capacity_free_slots ?? 0, 6) / 5;
    };
    candidates.sort((a, b) => health(a) - health(b));
    const shortlist = shuffle(candidates.slice(0, 12));
    const ordered = [
      ...shortlist.filter((c) => c.offer.miner !== lastMiner),
      ...shortlist.filter((c) => c.offer.miner === lastMiner)
    ];

    let settled = false;
    let staleWindow = false;
    for (const candidate of ordered.slice(0, 3)) {
      const info = candidate.info;
      lastMiner = candidate.offer.miner;

      const [usable, healthy] = await Promise.all([
        isOfferUsable(api, candidate).catch(() => true), // biar submit yang memutuskan
        minerHealthy(info)
      ]);
      if (!usable) continue;
      if (!healthy) {
        minerCooldowns.set(candidate.offer.miner, Date.now() + 5 * 60_000);
        continue;
      }

      const outcome = await attemptOffer(candidate, QUERIES[(turn - 1) % QUERIES.length]);

      if (outcome.ok) {
        const res = outcome.res;
        minerCooldowns.delete(candidate.offer.miner);
        settled = true;
        console.log('SETTLED!', JSON.stringify({
          miner: res.miner,
          channelId: res.channelId,
          settleTx: res.settleTx,
          reply: String(res.reply || '').slice(0, 160)
        }, null, 2));
        break;
      }

      const msg = outcome.msg || '';
      if (outcome.skipped) {

        continue;
      }
      recordMinerFailure(candidate.offer.miner, msg);

      if (outcome.stale) {
        console.log(`  ${msg.slice(0, 160)} â€” menunggu finality segar...`);
        staleWindow = true;
        break;
      }

      if (outcome.channelId) {
        try {
          const ch = await readChannel(api, outcome.channelId);
          if (ch && ch.state !== 'Closed') {
            pending.set(outcome.channelId, { escrow: ch.escrow, endBlock: ch.endBlock });
            console.log(`  channel ${outcome.channelId.slice(0, 12)}... ${ch.state}; escrow ${toFlop(ch.escrow).toFixed(4)} FLOP direfund di blok ${ch.endBlock}`);
          }
        } catch {  }
      }

      if (/not connected|disconnected|finalized head|no healthy RPC|WebSocket|API-WS|FATAL/i.test(msg) && !outcome.reconnected) {
        try { api = await reconnect(); lastFreshCheck = Date.now(); } catch (e) { console.error(`Reconnect gagal: ${e.message}`); }
      }
    }

    if (settled) {
      console.log(`Menunggu ${TURN_PAUSE_MS / 1000} detik untuk finalitas & rotasi miner...`);
      await pause(TURN_PAUSE_MS);
    } else if (staleWindow) {
      await pause(2_500); // cek cepat: jendela finality segar bisa sangat singkat
    } else if (candidates.length) {
      await pause(1_000); // offer habis diambil bot lain; langsung cari batch berikutnya
    } else {
      await pause(1_500); // supply kosong; poll cepat supaya tidak kalah start
    }

    turn++;
  }

  await api.disconnect().catch(() => {});
}

process.on('SIGINT', () => {
  console.log('\nDihentikan oleh pengguna.');
  process.exit(0);
});

process.on('unhandledRejection', (err) => {
  console.error('Unhandled rejection (diabaikan):', String(err?.message || err).slice(0, 200));
});

start().catch((err) => {
  console.error('Fatal:', err?.message || err);
  process.exitCode = 1;
});
