# FLOP Testnet Automation Suite

Node.js tools for running AI inference tasks and managing testnet refills automatically.

## Included Scripts
- `auto-cycle.mjs`: Runs full farm-and-claim loops until the daily cap is reached.
- `auto-farm1.mjs`: Handles GPU session execution and expired channel refunds.
- `klaim_flop.mjs`: Requests 2x spend refills safely once balance drops low.

## Quick Setup
1. Clone `https://github.com/priatama361/flop-agent-testnet.git` and run `npm install`.
2. Copy `.env.example` to `.env` and add your keystore password and file path.
3. Run `npm run cycle` for full automation, or `npm run farm` / `npm run claim` separately.
