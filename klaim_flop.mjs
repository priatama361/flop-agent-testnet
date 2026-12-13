/**
 * klaim_flop.mjs — Automated FLOP Testnet Async Faucet Claimer
 *
 * Configuration via `.env`:
 *  - WALLET_PASSWORD  : Keystore JSON password (Required)
 *  - FLOP_WALLET_PATH : Path to keystore JSON file (Default: ./wallet.json)
 *  - FLOP_DAILY_LIMIT : Daily rolling claim cap in FLOP (Default: 1000)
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
const STARTER_GRANT = 1;
const STATE_FILE = './claim-state.json';

const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const toFlop = (raw) => Number(raw) / 1e18;

function toBigInt(n) {
  if (typeof n === 'bigint') return n;
  if (typeof n === 'number') return BigInt(Math.floor(n));
  if (typeof n === 'string' && n.trim() !== '') return BigInt(n);
  return 0n;
}

async function loadState() {
  try {
    const data = await readFile(STATE_FILE, 'utf8');
    return JSON.parse(data);
  } catch {
    return { totalClaimed: '0', lastClaimDate: '', pendingNonce: null, claims: [] };
  }
}

async function saveState(state) {
  try {
    await writeFile(STATE_FILE, JSON.stringify(state, null, 2));
  } catch { /* ignore write error */ }
}

async function start() {
  if (!WALLET_PASSWORD) {
    throw new Error('WALLET_PASSWORD is missing in .env. Copy .env.example to .env and set your keystore password.');
  }
  if (!existsSync(WALLET_PATH)) {
    throw new Error(`Keystore file not found at "${WALLET_PATH}". Place your JSON wallet there or set FLOP_WALLET_PATH in .env.`);
  }

  await cryptoWaitReady();

  const keyData = JSON.parse(await readFile(WALLET_PATH, 'utf8'));
  const pair = new Keyring({ type: 'sr25519' }).addFromJson(keyData);
  pair.decodePkcs8(WALLET_PASSWORD);

  const address = pair.address;
  console.log('Active wallet :', address);
  console.log('Keystore file :', WALLET_PATH);

  let state = await loadState();
  const today = new Date().toISOString().slice(0, 10);

  if (state.lastClaimDate !== today) {
    state = {
      totalClaimed: '0',
      lastClaimDate: today,
      pendingNonce: null,
      claims: []
    };
    console.log('New UTC day detected: daily claim counter reset.');
  }

  const initialClaimedFlop = toFlop(toBigInt(state.totalClaimed));
  console.log('\n=== Faucet Parameters ===');
  console.log(`Starter grant : ${STARTER_GRANT} FLOP (new zero-balance accounts)`);
  console.log(`Daily cap     : ${DAILY_CLAIM_LIMIT} FLOP (rolling 24h limit)`);
  console.log(`Claimed today : ${initialClaimedFlop.toFixed(4)} / ${DAILY_CLAIM_LIMIT} FLOP`);
  console.log('=========================\n');

  const dailyCapRaw = BigInt(DAILY_CLAIM_LIMIT) * 10n ** 18n;

  while (true) {
    const currentClaimedRaw = toBigInt(state.totalClaimed);
    if (currentClaimedRaw >= dailyCapRaw) {
      console.log(`Daily limit of ${DAILY_CLAIM_LIMIT} FLOP reached. Stopping.`);
      break;
    }

    console.log('Submitting async faucet claim request...');

    let res;
    try {
      res = await sdk.claimTestnetAgentFunds(address, {
        retryBusy: false,
        sign: (msg) => pair.sign(msg),
        ...(state.pendingNonce ? { nonce: state.pendingNonce } : {})
      });
    } catch (e) {
      console.error('Network/SDK error while claiming:', e?.message || e);
      await pause(30_000);
      continue;
    }

    if (res?.outcome === 'accepted') {
      const amountRaw = toBigInt(res?.amount || 0);
      const amountFlop = toFlop(amountRaw);
      const updatedTotalRaw = toBigInt(state.totalClaimed) + amountRaw;

      state.totalClaimed = updatedTotalRaw.toString();
      state.pendingNonce = null;
      state.claims.push({
        amount: amountFlop,
        txHash: res?.txHash || null,
        date: new Date().toISOString()
      });
      await saveState(state);

      console.log('\n[ACCEPTED] Faucet claim succeeded!');
      console.log(`  Credited      : ${amountFlop.toFixed(4)} FLOP`);
      console.log(`  Tx Hash       : ${res?.txHash || 'pending finality'}`);
      console.log(`  Claimed today : ${toFlop(updatedTotalRaw).toFixed(4)} / ${DAILY_CLAIM_LIMIT} FLOP`);
      break;
    } else if (res?.outcome === 'unknown') {
      state.pendingNonce = res?.nonce || state.pendingNonce;
      await saveState(state);

      const retryAfter = Number(res?.retryAfterSeconds) || 60;
      console.log(`\n[UNKNOWN] Claim queued/pending reconciliation (nonce: ${state.pendingNonce}). Retrying in ${retryAfter}s...`);
      await pause(retryAfter * 1_000);
      continue;
    } else if (res?.outcome === 'refused') {
      const reason = res?.reason || res?.error || 'unknown';
      console.log(`\n[REFUSED] Reason: ${reason}`);

      if (reason === 'faucet_busy') {
        const retryAfter = Number(res?.retryAfterSeconds) || 30;
        console.log(`Queue busy. Waiting ${retryAfter}s as advised by server...`);
        await pause(retryAfter * 1_000);
        continue;
      }

      if (reason === 'agent_spend_missing') {
        console.log('Qualifying settled spend (>= 0.425 FLOP minerPaid / 0.50 FLOP gross) not met since last grant. Run auto-farm1.mjs first.');
        state.pendingNonce = null;
        await saveState(state);
        break;
      }

      if (reason === 'daily_cap' || reason === 'faucet_busy_daily_limit' || reason === 'daily_limit_reached') {
        const retryAfter = Number(res?.retryAfterSeconds) || 120;
        console.log(`Shared or account daily cap reached. Waiting ${retryAfter}s...`);
        await pause(retryAfter * 1_000);
        continue;
      }

      console.log('Unrecoverable refusal reason. Stopping claim script.');
      state.pendingNonce = null;
      await saveState(state);
      break;
    } else if (res?.outcome === 'unavailable') {
      console.log(`\n[UNAVAILABLE] ${res?.reason || ''} ${res?.error || ''}`);
      break;
    } else {
      console.log('\n[INFO] Unexpected response:', JSON.stringify(res).slice(0, 300));
      await pause(15_000);
    }
  }

  const finalFlop = toFlop(toBigInt(state.totalClaimed)).toFixed(4);
  console.log('\n=== Claim Summary ===');
  console.log(`Claimed today : ${finalFlop} / ${DAILY_CLAIM_LIMIT} FLOP`);
  console.log(`State saved   : ${STATE_FILE}`);
}

start().catch((err) => {
  console.error('Fatal:', err?.message || err);
  process.exitCode = 1;
});
