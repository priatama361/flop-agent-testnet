/**
 * auto-cycle.mjs — Automated Farm & Async Faucet Refill Orchestrator
 *
 * Runs `auto-farm1.mjs` until effective balance (free + locked) drops to the
 * stop threshold, waits for finality, then triggers `klaim_flop.mjs` for a 2x
 * refill and repeats until the rolling 24h cap (1000 FLOP) is reached.
 */
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import 'dotenv/config';

const DAILY_LIMIT = Number(process.env.FLOP_DAILY_LIMIT || 1000);
const STATE_FILE = './claim-state.json';
const DAY_MS = 24 * 60 * 60 * 1000;

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

function runScript(scriptName) {
  return new Promise((resolve, reject) => {
    console.log(`\n========================================`);
    console.log(`[CYCLE] Starting ${scriptName} at ${new Date().toLocaleTimeString()}`);
    console.log(`========================================`);

    const child = spawn(process.execPath, [scriptName], {
      stdio: 'inherit',
      env: process.env
    });

    child.on('error', reject);
    child.on('close', (code) => {
      console.log(`[CYCLE] ${scriptName} exited with code ${code}`);
      resolve(code);
    });
  });
}

async function getRolling24hClaimed() {
  try {
    const raw = JSON.parse(await readFile(STATE_FILE, 'utf8'));
    const cutoff = Date.now() - DAY_MS;
    return (raw.claims || [])
      .filter((c) => new Date(c.date).getTime() >= cutoff)
      .reduce((sum, c) => sum + Number(c.amount || 0), 0);
  } catch {
    return 0;
  }
}

async function main() {
  let cycle = 1;
  while (true) {
    const claimed24h = await getRolling24hClaimed();
    if (claimed24h >= DAILY_LIMIT) {
      console.log(`\n[CYCLE] Rolling 24h cap reached (${claimed24h.toFixed(2)}/${DAILY_LIMIT} FLOP). Stopping orchestrator.`);
      break;
    }

    console.log(`\n>>> CYCLE #${cycle} | Claimed (24h): ${claimed24h.toFixed(2)}/${DAILY_LIMIT} FLOP <<<`);

    // Step 1: Spend balance down to stop threshold (free + locked <= STOP_FLOP)
    await runScript('./auto-farm1.mjs');

    // Step 2: Wait 25s so the final settled blocks are finalized on-chain
    console.log('[CYCLE] Waiting 25s for block finality before claiming refill...');
    await pause(25_000);

    // Step 3: Claim 2x refill (automatically skips if effective balance > threshold)
    await runScript('./klaim_flop.mjs');

    // Step 4: Wait 15s for newly granted FLOP to finalize before next farm cycle
    console.log('[CYCLE] Waiting 15s before starting next cycle...');
    await pause(15_000);
    cycle++;
  }
}

main().catch((err) => {
  console.error('[CYCLE] Fatal error:', err?.message || err);
  process.exitCode = 1;
});
