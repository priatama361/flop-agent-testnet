# FLOP Testnet Auto-Farm & Async Faucet Claimer

Automated Node.js scripts for running verifiable AI inference sessions (earning **Agent Vouchers**) and claiming 2× settled-spend faucet refills (in **async mode**) on the **FLOP Testnet**.

## Features

- **Resilient RPC & Fork Protection (`auto-farm1.mjs`):** Probes multiple RPC endpoints in parallel, selects the node with the freshest finalized head, and signs extrinsics using a mortal era anchored to finalized blocks.
- **Automatic Clock Skew Calibration:** Measures local system clock drift against on-chain timestamps to prevent 16-second finality freshness rejections across Windows, Linux, and macOS.
- **Cryptographic Miner & Offer Verification:** Fetches signed offers from Mailbox/FLOPMesh, batch-checks `usedOfferNonces`, and validates endpoint `info-proof` signatures before locking escrow.
- **Auto-Stop & Channel Timeout Refund:** Stops automatically when effective balance reaches the configured gas reserve (default: `2.0 FLOP`) and reclaims funds from expired channels via `computeChannel.timeout`.
- **Async Faucet Claimer (`klaim_flop.mjs`):** Uses `sdk.claimTestnetAgentFunds()`, respects server `retryAfterSeconds` during `faucet_busy` queues, reconciles `unknown` claim nonces, and tracks the `1,000 FLOP` rolling 24-hour cap in `claim-state.json`.

## Prerequisites

- **Node.js** v20 or newer
- A **FLOP Testnet keystore JSON** wallet (`sr25519`)

## Setup & Installation

1. **Clone the repository and install dependencies:**
   ```bash
   git clone https://github.com
   cd flop-auto-agent
   npm install
   ```

2. **Configure environment variables:**
   Copy `.env.example` to `.env` and fill in your wallet details:
   ```bash
   cp .env.example .env
   ```
   Edit `.env`:
   ```env
   WALLET_PASSWORD=your_keystore_password
   FLOP_WALLET_PATH=./wallet.json
   FLOP_RPC=wss://testnet.flop.network/
   FLOP_STOP_FLOP=2.0
   ```
   *(Place your keystore JSON file in the project root matching `FLOP_WALLET_PATH`).*

## Usage

### 1. Run the Inference Farmer
Spend available Testnet FLOP on verified GPU inference sessions until reaching the stop reserve (`2.0 FLOP`):
```bash
npm run farm
# or: node auto-farm1.mjs
```

### 2. Claim Faucet Refill (2× Settled Spend)
Once your spending sessions are finalized on-chain, claim your 2× refill:
```bash
npm run claim
# or: node klaim_flop.mjs
```

## FLOP Testnet Faucet Rules

| Rule | Value / Requirement |
| :--- | :--- |
| **Starter Grant** | `1 FLOP` for brand-new accounts (`free + reserved == 0`) |
| **Refill Eligibility** | Minimum `0.425 FLOP` finalized `minerPaid` spend (`0.50 FLOP` gross channel) since the prior grant |
| **Refill Scaling** | `2×` finalized gross compute-channel spend (minimum `10 FLOP`) |
| **Daily Account Cap** | `1,000 FLOP` rolling 24-hour cap per account |
| **Address Cooldown** | None once qualifying spend is finalized |

## Security Notice

Never commit your keystore JSON wallet (`wallet*.json`), `.env`, or `claim-state.json` to a public repository. These files are excluded by default in `.gitignore`.
