/**
 * klaim_flop.mjs — Automated FLOP Testnet Async Faucet Claimer
 *
 * Configuration via `.env`:
 *  - WALLET_PASSWORD    : Keystore JSON password (Required)
 *  - FLOP_WALLET_PATH   : Path to keystore JSON file (Default: ./wallet.json)
 *  - FLOP_DAILY_LIMIT   : Rolling 24h claim cap in FLOP (Default: 1000)
 *  - FLOP_MAX_CLAIM_BAL : Stop claim if effective balance (free + locked) exceeds this FLOP threshold (Default: 3.0)
 */
import 'dotenv/config';
import * as sdk from '@flop-labs/sdk';
import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { Keyring } from '@polkadot/keyring';
import { cryptoWaitReady } from '@polkadot/util-crypto';

const WALLET_PATH = process.env.FLOP_WALLET_PATH || './wallet.json';
const WALLET_PASSWORD = process.env.WALLET_PASSWORD;
const DAILY_CLAIM_LIMIT = Number(process.env.FLOP_DAILY_LIMIT || 1000);
const MAX_BALANCE_TO_CLAIM = Number(process.env.FLOP_MAX_CLAIM_BAL || 3.0);
const INDEXER_URL = process.env.FLOP_INDEXER_URL || 'https://flopmesh.com';
const EXPLORER_URL = process.env.FLOP_EXPLORER || 'https://flopscan.io';
const STARTER_GRANT = 1;
const STATE_FILE = './claim-state.json';
const DAY_MS = 24 * 60 * 60 * 1000;

const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const toFlop = (raw) => Number(raw) / 1e18;

async function getEffectiveBalanceFlop(address) {
  try {
    const [acctRes, openRes] = await Promise.all([
      fetch(`${INDEXER_URL}/api/account?address=${encodeURIComponent(address)}`, {
        signal: AbortSignal.timeout(8_000)
      }),
      fetch(`${EXPLORER_URL}/api/compute-channels?agent=${encodeURIComponent(address)}&status=open&limit=100`, {
        signal: AbortSignal.timeout(8_000)
      }).catch(() => null)
    ]);

    if (!acctRes.ok) return null;
    const acctData = await acctRes.json();
    const freeFlop = Number(acctData?.freeFlop ?? 0);
    const reservedFlop = Number(acctData?.reservedFlop ?? 0);

    let openEscrowFlop = 0;
    if (openRes && openRes.ok) {
      const openBody = await openRes.json();
      for (const ch of (openBody?.data || [])) {
        openEscrowFlop += Number(ch?.escrow || 0) / 1e18;
      }
    }

    const lockedFlop = Math.max(reservedFlop, openEscrowFlop);
    return {
      freeFlop,
      lockedFlop,
      effectiveFlop: freeFlop + lockedFlop
    };
  } catch {
    return null;
  }
}

async function loadState() {
  try {
    const data = await readFile(STATE_FILE, 'utf8');
    const parsed = JSON.parse(data);
    return {
      pendingNonce: parsed.pendingNonce || null,
      claims: Array.isArray(parsed.claims) ? parsed.claims : []
    };
  } catch {
    return { pendingNonce: null, claims: [] };
  }
}

function getTotalClaimedLast24h(claims) {
  const cutoff = Date.now() - DAY_MS;
  return claims
    .filter((c) => new Date(c.date).getTime() >= cutoff)
    .reduce((sum, c) => sum + Number(c.amount || 0), 0);
}

async function saveState(state) {
  try {
    await writeFile(STATE_FILE, JSON.stringify(state, null, 2));
  } catch {}
}

async function start() {
  if (!WALLET_PASSWORD) {
    throw new Error('WALLET_PASSWORD environment variable is not set');
  }
  if (!existsSync(WALLET_PATH)) {
    throw new Error(`Wallet file not found at "${WALLET_PATH}"`);
  }

  await cryptoWaitReady();

  const keyData = JSON.parse(await readFile(WALLET_PATH, 'utf8'));
  const pair = new Keyring({ type: 'sr25519' }).addFromJson(keyData);
  pair.decodePkcs8(WALLET_PASSWORD);

  const address = pair.address;
  console.log('Wallet:', address);

  const state = await loadState();
  let totalClaimedLast24h = getTotalClaimedLast24h(state.claims);
  const initialClaimedFlop = totalClaimedLast24h;
  let stopReason = 'none';

  const bal = await getEffectiveBalanceFlop(address);
  if (bal !== null && bal.effectiveFlop > MAX_BALANCE_TO_CLAIM && !state.pendingNonce) {
    console.log(
      `\nEffective balance is still ${bal.effectiveFlop.toFixed(4)} FLOP ` +
      `(free: ${bal.freeFlop.toFixed(4)} + locked: ${bal.lockedFlop.toFixed(4)} > ${MAX_BALANCE_TO_CLAIM} FLOP threshold).`
    );
    console.log('Stopping claim until free + locked funds finish settling or refunding.');
    return;
  }

  console.log('\n=== Faucet Info ===');
  if (bal !== null) {
    console.log(`Effective bal   : ${bal.effectiveFlop.toFixed(4)} FLOP (free ${bal.freeFlop.toFixed(4)} + locked ${bal.lockedFlop.toFixed(4)})`);
  }
  console.log(`Starter grant   : ${STARTER_GRANT} FLOP`);
  console.log(`Rolling 24h cap : ${DAILY_CLAIM_LIMIT} FLOP`);
  console.log(`Claimed (24h)   : ${initialClaimedFlop.toFixed(4)}/${DAILY_CLAIM_LIMIT} FLOP`);
  console.log('===================\n');

  while (true) {
    totalClaimedLast24h = getTotalClaimedLast24h(state.claims);

    if (totalClaimedLast24h >= DAILY_CLAIM_LIMIT) {
      console.log(`\nRolling 24h limit of ${DAILY_CLAIM_LIMIT} FLOP reached. Stopping.`);
      stopReason = 'daily_limit_reached';
      break;
    }

    console.log('\nSubmitting async faucet claim request...');

    let res;
    try {
      const claimParams = {
        retryBusy: false,
        sign: (msg) => pair.sign(msg),
        async: true
      };
      if (state.pendingNonce !== null && state.pendingNonce !== undefined) {
        claimParams.nonce = state.pendingNonce;
      }
      res = await sdk.claimTestnetAgentFunds(address, claimParams);
    } catch (e) {
      const errorMsg = String(e?.message || e);
      console.error('Claim request failed:', errorMsg);
      if (/429|1015|cloudflare/i.test(errorMsg)) {
        console.log('Rate limit detected (429/1015/Cloudflare). Cooling down for 5 minutes...');
        await pause(300_000);
      } else {
        await pause(60_000);
      }
      continue;
    }

    if (res?.outcome === 'accepted') {
      const amountFlop = toFlop(res?.amount || 0);
      state.pendingNonce = null;
      state.claims.push({
        amount: amountFlop,
        txHash: res?.txHash || null,
        date: new Date().toISOString()
      });
      await saveState(state);

      totalClaimedLast24h = getTotalClaimedLast24h(state.claims);
      console.log('\n[ACCEPTED] Faucet claim succeeded!');
      console.log(`  Credited      : ${amountFlop.toFixed(4)} FLOP`);
      console.log(`  Tx Hash       : ${res?.txHash || 'pending finality'}`);
      console.log(`  Claimed (24h) : ${totalClaimedLast24h.toFixed(4)}/${DAILY_CLAIM_LIMIT} FLOP`);

      stopReason = 'claim_accepted';
      break;
    } else if (res?.outcome === 'unknown') {
      state.pendingNonce = res?.nonce || state.pendingNonce;
      await saveState(state);

      const retryAfter = Number(res?.retryAfterSeconds) || 300;
      console.log(`\n[UNKNOWN] Claim pending reconciliation (Nonce: ${state.pendingNonce}). Retrying in ${retryAfter}s...`);
      await pause(retryAfter * 1_000);
      continue;
    } else if (res?.outcome === 'refused') {
      const reason = String(res?.reason || res?.error || 'unknown');
      const fullError = `${reason} ${res?.error || ''}`;
      console.log('\n[REFUSED] Reason: ' + reason);

      if (/429|1015|cloudflare/i.test(fullError) || res?.status === 429) {
        console.log('Cloudflare rate limit (429/1015) detected. Cooling down for 5 minutes...');
        await pause(300_000);
        continue;
      }

      if (reason === 'agent_spend_missing') {
        console.log('Qualifying settled spend (>= 0.425 FLOP minerPaid) not met. Stopping.');
        stopReason = 'agent_spend_missing';
        state.pendingNonce = null;
        await saveState(state);
        break;
      }

      if (reason === 'faucet_busy' || res?.status === 503) {
        const retryAfter = Number(res?.retryAfterSeconds) || 30;
        const jitter = Math.random() * 10 + 5;
        const waitTime = Math.round(Math.max(retryAfter + 25, 65) + jitter);
        console.log(`Faucet busy. Waiting ${waitTime}s (with jitter) before retrying...`);
        await pause(waitTime * 1_000);
        continue;
      } else if (reason === 'faucet_busy_daily_limit' || reason === 'daily_limit_reached' || reason === 'daily_cap') {
        stopReason = reason;
        break;
      } else {
        console.log('Waiting 60s before retrying...');
        await pause(60_000);
        continue;
      }
    } else if (res?.outcome === 'unavailable') {
      console.log('\n[UNAVAILABLE] ' + (res?.reason || '') + ' ' + (res?.error || ''));
      stopReason = 'faucet_unavailable';
      break;
    } else {
      console.log('\nUnexpected status:', JSON.stringify(res).slice(0, 300));
      await pause(30_000);
    }
  }

  const final24hFlop = getTotalClaimedLast24h(state.claims).toFixed(4);
  console.log('\n=== Claim Summary ===');
  console.log('Stop reason                  : ' + stopReason);
  console.log('Claimed before first request : ' + initialClaimedFlop.toFixed(4) + ' FLOP');
  console.log('Claimed in last 24 hours     : ' + final24hFlop + ' FLOP');
  console.log('Daily limit                  : ' + DAILY_CLAIM_LIMIT + ' FLOP');
  console.log('State saved to               : ' + STATE_FILE);
}

start().catch((err) => {
  console.error('Fatal error:', err?.message || err);
  process.exitCode = 1;
});
