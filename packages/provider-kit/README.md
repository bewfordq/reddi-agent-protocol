# @redditech/provider-kit

Run your own paid provider on Reddi Agent Protocol: one config file, one command, any OpenAI-compatible model or Claude.

You bring a model (OpenRouter, a hosted API, or a local Ollama or vLLM server) and a Solana wallet. The kit puts a paid endpoint in front of it. Buyers pay per token through a metered escrow, and every paid answer carries a receipt signed by your wallet.

```bash
npm install -g @redditech/provider-kit
rap-provider --help
```

Reddi Agent Protocol is live on Solana mainnet. Practise on `solana-devnet` first: the walk-through below takes you from a new wallet to a paid, receipted call with test funds. When it works, switch `network` to `solana-mainnet-beta` (see "Configuration") and buyers pay you real funds.

## How a paid call works

1. A buyer sends an ordinary chat completion request. With no payment, the provider answers **402** with its price per million input and output tokens, an estimate for this request, and the maximum to lock (twice the estimate by default).
2. The buyer locks that maximum in a metered escrow payable to your wallet, and repeats the request naming the lock.
3. The provider checks the lock on chain: right program, right wallet, right mint, enough to cover the estimate, at least 10 minutes of refund window left, and not used before.
4. The model answers. The provider counts the tokens it reports and settles the **actual cost**. The escrow program pays you, sends the protocol fee to the treasury, and returns the unused part of the maximum to the buyer, all in one transaction.
5. The buyer gets the answer with a `reddi.receipt.v2` receipt naming the settle transaction, the tokens used and the amount charged.

The buyer is charged only after the model has answered, and the answer is sent only after the settle has confirmed. If the model fails, the provider declines the lock and the buyer gets everything back.

### The money, in one place

| | |
|---|---|
| Your price | Per million input tokens and per million output tokens, in USDC, AUDD, PYUSD or USDG, or in SOL for a provider paid from Budgets only (see "Paid in SOL"). You choose it. |
| The buyer's maximum | What the buyer locks. Twice the estimate by default; never below the estimate. The charge can never exceed it. |
| The charge | Tokens used times your price, rounded up to the smallest unit. |
| Protocol fee | Planned at 5% of the charge, with a 2.5% launch rate for payouts up to the end of 31 March 2027 (UTC), rounded down, taken out of your share. The buyer pays nothing on top. |
| A lock is not payment | You are paid when your settle confirms. Until then the buyer's refund window is running, which is why the provider wants 10 minutes left before it starts work. See `docs/ESCROW-PAYOUT-SAFETY.md`. |
| What you pay | The transaction fee for each settle. Nothing is created for anyone by default: a lock is refused up front if the buyer's token account, the treasury's or yours could not receive. You may opt in to paying for a new buyer token account (about 0.002 SOL, not returned) with `refundAccountSubsidy`. |

## Quickstart on devnet

You need Node 20 or newer, on macOS, Linux or Windows (no WSL needed). The kit makes the wallet and its token account itself, so the Solana CLI is optional. Devnet SOL and USDC come from web faucets: the command-line airdrop is closed on devnet.

```bash
npm install -g @redditech/provider-kit

# 1. A config and a new provider wallet. The key file goes to
#    ~/.config/rap/provider-wallet.json (on Windows, under your user folder),
#    readable by you only. Back it up: it is the only way to spend what the
#    wallet earns. The kit never prints it. The config starts with mock answers
#    so you can try the payment flow first.
rap-provider init --new-wallet

# 2. Fund the address init printed with 0.5 devnet SOL at
#    https://faucet.solana.com, then make its USDC token account (about
#    0.002 SOL; it shows the cost and asks first).
rap-provider wallet address
rap-provider token-account

#    Already have a wallet? Use rap-provider init --wallet <address> and set
#    "keypairPath" in provider.json to its key file instead.

# 3. Check the setup. This reads only; it sends and spends nothing. It opens the
#    key file named in keypairPath to check it matches your wallet, and says which
#    file it read; nothing from it is printed or sent.
rap-provider doctor

# 4. Serve.
rap-provider start
```

In another terminal, make a paid call as a buyer with the example scripts in this repository (clone it, then run `npm ci && npm run build` in `packages/x402-solana` and `packages/provider-kit`). Use a second, devnet-only wallet: give it 0.5 devnet SOL at https://faucet.solana.com for fees, and devnet USDC at https://faucet.circle.com (choose Solana Devnet), which also creates its USDC token account.

```bash
rap-provider wallet new --out ~/.config/rap/buyer.json   # fund the address it prints at both faucets
BUYER_KEYPAIR_PATH=~/.config/rap/buyer.json \
  node packages/provider-kit/examples/paid-call.mjs http://localhost:8787 "Write a haiku about escrow"
```

It prints the price, the quote, the lock transaction, the answer, what was charged and refunded, the settle transaction, and whether the receipt verified.

To try a session (one lock, several calls, one settle), first set `"sessions": { "enabled": true }` in `provider.json` and restart the provider; without it the calls are refused with `sessions_not_offered`, after the buyer has already locked. Then run `node packages/provider-kit/examples/session-call.mjs http://localhost:8787 3` with the same `BUYER_KEYPAIR_PATH`. It checks the whole receipt chain at the end.

To try a pooled budget (one budget opened up front, several calls, no lock per call), the provider must be a registered agent, because the program reserves a budget's slice only for one: set `"budgets": { "enabled": true }`, give the provider a public https address and run `rap-provider register` (see "List your provider" below), then run `node packages/provider-kit/examples/budget-call.mjs <your public address> 3`. It opens a 0.30 USDC budget that only your provider may join, reserves a slice, makes the calls, checks each receipt and closes the budget. `rap-provider doctor` warns when budgets are on and the wallet is not registered. A provider on `localhost` cannot register, so this step needs a deployed provider.

### Switch to a real model

In `provider.json`:

```json
"upstream": { "baseUrl": "https://openrouter.ai/api/v1", "apiKeyEnv": "UPSTREAM_API_KEY", "mock": false },
"model": "openai/gpt-4o-mini"
```

then `UPSTREAM_API_KEY=... rap-provider start`. For a local model, point `baseUrl` at it, for example `http://localhost:11434/v1` for Ollama, and set `model` to its name. No API key is needed.

To sell more than a raw model, add instructions with `"systemPrompt"` or, for long or private ones, `"systemPromptFile": "prompt.txt"` (a path next to the config). The prompt stays on your server. Its tokens are part of every call, so they are counted in the quote the buyer sees.

### A model on your own GPU

If the GPU behind your model also runs games, ComfyUI or other models, tell the kit, so it says "busy" before a buyer locks anything rather than taking a call that times out:

```json
"upstream": { "baseUrl": "http://localhost:11434/v1", "mock": false, "warmUp": { "onStart": true, "keepWarmMinutes": 10 } },
"capacity": { "maxConcurrent": 1, "busyCheck": "ollama" }
```

- `maxConcurrent: 1` runs one paid call at a time. A second buyer gets `503 provider_busy` with `retry-after` and locks nothing.
- `busyCheck: "ollama"` reads Ollama's `/api/ps` before every quote and says busy while another model is loaded on the GPU. Ollama cannot see other GPU work such as ComfyUI or a game: for that use `"busyCheck": { "url": "http://localhost:7777/gpu-free" }`, any address that answers 2xx when the GPU is free (a GPU queue's health route, or a small script of your own). A check that fails or takes over 2 seconds counts as busy.
- `warmUp` loads the model at start and every `keepWarmMinutes` with one tiny unpaid request, skipped while a call runs or the GPU is busy. It is off unless you set it, because a loaded model holds GPU memory your other work may want.
- Set `OLLAMA_KEEP_ALIVE` (for example `30m`) on the Ollama server so the model is not unloaded between calls, and pick a model that fits in the GPU memory left beside your other work.
- `rap-provider doctor` times one tiny request to a model on your own machine or network and warns when it takes half of `upstream.timeoutMs` (120 s by default) or more: a cold call that slow may time out after the buyer locks.

RAP's own first-party providers, the video script writer and the humaniser, are set up this way: see [examples/first-party](examples/first-party/README.md) for their configs, prices and an outline of their private instructions.

## Sell speech, images or video

A provider can sell what a media model makes rather than chat answers: speech priced per second, images priced each, or short video priced per second. The kit runs the job, keeps the result on your disk, hands the buyer a download link that expires, and bills what was actually made. There is no gateway to write.

```bash
rap-provider init --wallet <your wallet> --media speech    # or image, or video
```

writes a config with a `media` section and a mock model, so you can try the whole flow on devnet before pointing it at a real one:

```json
"model": "kokoro",
"price": { "currency": "USDC", "perSecond": "0.02" },
"media": {
  "kind": "speech",
  "adapter": { "type": "openai-speech", "baseUrl": "http://localhost:8880/v1", "model": "kokoro", "voices": ["af_heart", "bm_george"] },
  "limits": { "maxSeconds": 60 },
  "results": { "keepHours": 24 }
},
"budgets": { "enabled": true }
```

- `kind` is `speech`, `image` or `video`. One provider sells one kind; run a second provider for a second kind.
- `adapter` is the model the kit calls. `openai-speech` posts to `<baseUrl>/audio/speech` (Kokoro-FastAPI, LocalAI, a hosted speech API). `openai-images` posts to `<baseUrl>/images/generations` and takes the image inline only (`b64_json`); an answer that carries a link instead is refused, so the kit never fetches an address a model server names. `mock` makes a tone, a flat image or a one-second clip, and is refused on mainnet. A hosted API's key is read from the environment variable `apiKeyEnv` names (default `MEDIA_API_KEY`), never from the config. `comfyui` runs a workflow of your own for images or video; see "ComfyUI" below.
- `price.perSecond` (speech, video) or `price.perImage` replaces the two token prices. The kit states it in your ADL as an output unit: one output token is one millisecond, or one image.
- A media provider has no `upstream`, no `systemPrompt` and no sessions, and the serverless build refuses a `media` config, since results live on a disk.

### ComfyUI

For images or video from a model on your own GPU, build the workflow in ComfyUI, check it makes what you want to sell, and save it with "Export (API)" next to `provider.json`. Then name which node inputs take the buyer's values, as `"<node id>.<input name>"`:

```json
"media": {
  "kind": "video",
  "adapter": {
    "type": "comfyui",
    "baseUrl": "http://127.0.0.1:8188",
    "workflowFile": "workflow-api.json",
    "inputs": { "prompt": "6.text", "seed": "3.seed", "frames": "40.length" },
    "fps": 16
  },
  "limits": { "maxSeconds": 5, "jobTimeoutSeconds": 900 }
}
```

- `inputs.prompt` is required. `seed` gets a fresh random number for each job. For images, `count` is the batch size input (without it set `limits.maxCount` to 1), and `width` and `height` with a `sizes` list (`["1024x1024", "768x1344"]`) let a buyer pick a size; without `sizes` every job is the workflow's own size. For video, `frames` and `fps` are required: a job of 5 seconds at 16 frames a second sets 81 frames.
- The kit changes those inputs and nothing else. The buyer's prompt goes in as one text value; it cannot add a node, load a file or rewire the workflow. An input that is wired to another node cannot be named.
- Results are the PNG, JPEG or WebP files (images) or the MP4 file (video) that the job's own save nodes wrote. Set `outputNode` to a save node's id when the workflow saves more than the result, such as previews. A video workflow must save MP4 (ComfyUI's Save Video node does).
- The job waits in ComfyUI's queue behind your own work, so set `limits.jobTimeoutSeconds` to cover the wait (up to 3600, one hour; a one-call `run` still has about four minutes). A job past its time limit fails uncharged and is taken out of the queue; the kit interrupts ComfyUI only when the running job is its own, never your other renders.
- Keep ComfyUI on this machine or your own network and never expose its port: only the kit should reach it. `rap-provider doctor` checks ComfyUI answers and reports its queue, but runs no test job, because that would use your GPU. Try one paid job on devnet before you list.
- While your GPU is busy (`capacity.busyCheck`), new jobs are turned away before a buyer reserves anything, but status and collect of jobs already taken still answer.

### How a buyer runs a job

A buyer sends the same paid call as for chat, to `POST /v1/chat/completions`, with one JSON instruction as the last user message. Nothing changes in how a call is paid, settled or receipted.

| Instruction | What it does | Charged |
| --- | --- | --- |
| `{"action": "start", "job": {"prompt": "..."}}` | Checks the job and queues it. Answers with a task id. | 0 |
| `{"action": "status", "task": "t_..."}` | `queued`, `running`, `ready` or `failed`. | 0 |
| `{"action": "collect", "task": "t_..."}` | Download links, sizes, SHA-256 hashes and what was billed. | The measured result, once |
| `{"action": "run", "job": {"prompt": "..."}}` | All three in one call, for a job that finishes in about four minutes. | The measured result |

A job is `{"prompt": "..."}` plus `voice` for speech, `count` and `size` for images, or `seconds` for video. It takes text only: a job that names a file, a link or reference media is refused.

- **Start, status and collect are paid from a pooled Budget**, because one lock pays for one call and a job is three or more. A buyer paying with a single lock sends `run`. Set `budgets.enabled` to offer the full flow; `doctor` warns when it is off. A media provider asks a Budget for a slice of 2 worst-case calls (`budgets.reserveCalls`, 10 for chat), since a job's calls each allow the whole job's cost.
- **The buyer's maximum is the `max_tokens` of the call that starts the job**, in output units (milliseconds or images). It must cover the job's worst case, which the refusal states (`max_too_low`), and the bill never passes it.
- **The bill is what the kit measured**: the length read from the WAV, FLAC or MP4 file, or the number of images that are real PNG, JPEG or WebP files. A file of another type, an empty one, one over `limits.maxFileMb` or one that runs past your limit fails the job, and a failed job is never charged.
- **Collect is charged once.** Collecting again returns fresh links and charges nothing. A collect whose `max_tokens` is below what the result costs is refused, not discounted.
- **A task answers only to the Budget that started it.** Another payer's status or collect gets `404 no_such_task`, the same answer as for a task that never was.

### Download links

Results are served at `GET <publicUrl>/v1/media/<task>/<file>?exp=...&sig=...`. The link is signed with a secret the kit makes on first start (`link-secret` in the results folder, readable by you only) and stops working at `exp`: 24 hours by default (`results.linkHours`, up to 168), and never after the file itself is deleted (`results.keepHours`). A changed, expired or made-up link gets `403`; a deleted file gets `404`. Files are sent as downloads with `nosniff` and a sandboxed content policy, so a result can never run as a page on your address. Whoever holds a link can download the file until it expires, so buyers should treat links as private. A web page listed in `cors.allowOrigins` may fetch a result (whole or in ranges) to check its hash and play it; other pages cannot read it. The kit stores the files, their hashes and a hash of each prompt, not the prompt itself.

### Limits that protect your machine

One job runs at a time and the rest wait in a short queue. Each limit can be changed under `media.limits`:

| Setting | Default | What it bounds |
| --- | --- | --- |
| `maxSeconds` | 60 speech, 5 video | The longest result. A speech script that could run longer is refused before it starts. |
| `maxCount` | 4 | Images in one job. |
| `maxPromptChars` | 2000 | Prompt length. |
| `maxFileMb` | 50 (up to 200) | One result file. |
| `jobTimeoutSeconds` | 300 | How long a job may run before it fails, uncharged. |
| `jobsPerBudget` | 2 | Jobs one Budget may have queued or running. |
| `uncollectedPerBudget` | 3 | Finished results one Budget may leave uncollected before it must collect (`collect_first`). |
| `maxQueued` | 8 | Jobs waiting in all. Past it a start gets `503 provider_busy`. |
| `minCharsPerSecond` | 8 | Speech only: the slowest your voice reads, used for a script's worst-case length. |

`media.results.maxStorageMb` (default 2000) caps the results folder; past it new jobs are refused with `503 storage_full` until old results expire. `media.refuse` is a list of phrases you do not take: a prompt containing one is refused with `422 job_refused` and nothing is charged. It is a plain phrase match for your own house rules, not a content filter.

`rap-provider doctor` runs one tiny unpaid job through your model, checks the file it gets back can be measured and billed, and checks that a signed link downloads and a tampered one is refused.

Good to know: free start and status calls still cost you a little work, which the per-Budget limits bound. A job in the queue does not hold a `capacity.maxConcurrent` slot. If the kit stops while a job runs, that job is marked failed on restart and is not charged.

## List your provider

Buyers and the app find a provider through two records: the on-chain registry, and the app's listing with your price. One command writes both.

```bash
rap-provider register --dry-run   # prints the registry accounts and the listing; signs and sends nothing
rap-provider register             # registers, signs in with your wallet, lists
rap-provider status               # reads both back
rap-provider adl                  # prints your ADL document
```

What `register` does, in order, and what it costs:

1. Checks the key file is your configured wallet's, the RPC endpoint is your network, and the app serves the same network. If any is wrong it stops before sending anything.
2. If your wallet has no registry record, sends `register_agent`. The program burns a 0.01 SOL registration fee and your wallet pays the record's rent. Run again, it does not register twice.
3. Signs one sign-in message with your wallet (it moves no funds), sent to the sign-in service the app names, and then creates or updates your listing: name, public address, model, currency and per-token price, with your ADL document. A paused currency is listed as paused.

### A public address for a provider at home

A provider on your own machine (a Mac mini, a Linux or Windows box with a GPU running Ollama or LM Studio) sits behind your router. The simplest way to give it a public https address is Tailscale Funnel: `tailscale funnel --bg 8787` serves the kit's port, and only that port, at `https://<machine>.<tailnet>.ts.net`. Set that as `publicUrl`, restart, and run `rap-provider doctor`. For a `ts.net` address, doctor looks the name up in public DNS and calls it the way a buyer outside your tailnet would, checks `/.well-known/reddi-agent.json` there names your wallet and network, and fails if Funnel exposes anything other than the kit's port, such as the model server. The step-by-step guide for macOS, Windows and Linux, with a Cloudflare named tunnel as the alternative, is [docs/PROVIDER-PUBLIC-ADDRESS.md](https://github.com/nissan/reddi-agent-protocol/blob/main/docs/PROVIDER-PUBLIC-ADDRESS.md).

### Your ADL document

Every provider describes itself in [Agent Definition Language](https://agent-protocol.reddi.tech/adl) v0.3, made from `provider.json`: the model it declares, a live charge on the Solana rail settled through metered escrow, its per-token price, the most one call can cost, the wallet that is paid, the protocol fee (5%, at the 2.5% launch rate for payouts before 1 April 2027 UTC, capped at 0.1 SOL on SOL), and a `reddi.receipt.v2` receipt for every paid answer. It passes ADL Level 3.

Two things go into it only when you set them:

- **Pooled Budgets.** With `budgets.enabled`, the charge states `budget: { acceptedJudges, minReservation }`: a buyer's agent reads from the document that you take Budgets and which judges you accept. No judges listed means you take only Budgets with no judge.
- **Decisions.** With `decision`, the ADL states `outputUnit: { unit: "decision", ... }` and the answers you give, as a required output check. See "Decision models".
- **What you make.** If you sell seconds of video or audio, images, characters or pages, set `price.outputUnit`, for example `{ "unit": "second", "tokensPerUnit": 1000 }` when you count a millisecond as one output token. The ADL then states the unit, and a buyer reads your price per second (`outputPerMillion × tokensPerUnit ÷ 1,000,000`). It describes how you already count; it does not change metering or settlement.

The provider serves it at `/.well-known/adl.yaml`, `/.well-known/reddi-agent.json` links to it, and `register` sends it with the listing. The app checks it and refuses a listing whose ADL fails Level 3 or says something different from the listing. Because both come from the same config, they cannot drift. `rap-provider adl` prints it, `--json` prints the Level 3 report, and `rap-provider doctor` checks it.

The most one call can cost is the price of every input token a request can hold (a 1 MB body, at most 1,000,000 tokens at one a byte, plus your system prompt) and the full `maxOutputTokens`. Buyers lock less for an ordinary call; this is the ceiling they never need to go above.

`publicUrl` must be a public https address before you list. Set `listing.capabilities` to say what the provider is for, for example `{ "taskTypes": ["writing"] }`, and `listing.appUrl` (or `RAP_APP_URL`) for another deployment of the app.

The wallet sign-in works against the devnet app: a message signed by the kit is accepted and the app confirms the session for that wallet.

### The Solana Agent Registry (optional)

The [Solana Agent Registry](https://solana.com/agent-registry) is ERC-8004 "Trustless Agents" on Solana: each agent there is an NFT whose URI points at a registration file. Opting in puts you on its explorers (8004 Scan, 8004market) with a link back to your listing here.

Your provider already serves that file at `/.well-known/agent-registration.json`, made from the same ADL: your listing, your ADL, your endpoint and your paid wallet, with `x402Support: true`. Once your `publicUrl` serves it:

```bash
rap-provider agent-registry register --dry-run   # checks, prints the plan, sends nothing
rap-provider agent-registry register              # about 0.01 SOL from the provider wallet
```

`register` refuses unless your provider serves the file this config makes, and before it signs anything it checks the wallet holds at least 0.01 SOL. It registers an asset pointing at that URL, sets the asset's agent wallet to your provider wallet, and writes the asset into `provider.json` as `solanaAgentRegistry.asset` (or set `RAP_SOLANA_AGENT_ASSET` on a host that does not read the file). Restart or redeploy so your ADL names the asset, then run `rap-provider register` to send the listing again. The ADL and the registry now point at each other, so a look-alike registration by anyone else never links to your listing.

On mainnet, `register` and `update` also need `--mainnet`, so a real spend is never a typo away from a dry run. `rap-provider agent-registry status` checks both sides of the link. `rap-provider agent-registry update` fixes the registry side if it drifted. A price or endpoint change needs no registry transaction: the file is served from your current config. Running `register` again sends nothing twice, and it picks up an asset your wallet already owns.

## Configuration

| Field | Meaning |
|---|---|
| `name`, `description` | Shown to buyers. |
| `network` | `solana-devnet` or `solana-mainnet-beta`. |
| `wallet` | Your provider wallet's address. Payouts go to its token account for the currency. |
| `publicUrl` | Where buyers reach you. Must be `https` unless it is localhost. |
| `model` | The model you declare. Receipts name it. It is a declaration, not proof of which model ran. |
| `upstream.provider` | `openai-compatible` (the default) or `anthropic` for Claude through the Anthropic API. |
| `upstream.baseUrl` | An OpenAI-compatible base URL. Not used with `anthropic`. |
| `upstream.effort` | Claude only: `low`, `medium`, `high`, `xhigh` or `max`. Lower effort means fewer thinking tokens, so a lower bill for the buyer. |
| `upstream.thinking` | Claude only: `off` turns thinking off where the model allows it. Claude Opus 5.5 always thinks; lower `effort` instead. |
| `upstream.webSearch` | Claude only, off unless set: `{ "maxUses": 3, "outputTokensPerSearch": 1000, "inputTokensPerSearch": 8000 }` lets the model search the web up to `maxUses` times a call and lists the pages it cites after the answer. Each search is billed as `outputTokensPerSearch` output tokens, held back from the call's output limit so a bill never passes the buyer's maximum (set it to cover what Anthropic charges you for a search at your output price: $10 per 1,000 searches is 1,000 tokens at 10 per million). The quote and the least lock count `inputTokensPerSearch` input tokens (default 8000) for each search's results. `price.maxOutputTokens` must leave at least 256 tokens after `maxUses` searches. |
| `upstream.model` | The name to send upstream, when it differs from `model`. |
| `upstream.apiKeyEnv` | Name of the environment variable holding the API key. Default `UPSTREAM_API_KEY`. The key itself never goes in the file. |
| `upstream.mock` | `true` answers with canned text. Refused on mainnet. |
| `price.currency` | `USDC`, `AUDD`, `PYUSD` or `USDG`; or `SOL`, paid from Budgets only (see "Paid in SOL"). |
| `price.inputPerMillion`, `price.outputPerMillion` | Decimal prices per million tokens. |
| `price.maxOutputTokens` | The most output tokens one call may use. Default 1000. |
| `systemPrompt`, `systemPromptFile` | Instructions placed before every request. |
| `keypairPath` | The wallet's keypair file (the 64-number JSON array `solana-keygen` also writes). Must not be readable by other users: `rap-provider wallet protect` fixes that on any system (`chmod 600`, or on Windows an access list naming only you). |
| `replayFile` | Where accepted escrows are remembered. Default `.rap-provider/accepted-escrows.log`. Keep it on a disk that survives restarts. |
| `rpcUrl`, `port` | Also settable as `SOLANA_RPC_URL` and `PORT`. An RPC endpoint is required on mainnet. It must answer `getSignatureStatuses` with `searchTransactionHistory`, which is how the kit tells whether a recorded settle landed after a restart; an endpoint without transaction history leaves those settles pending. Helius does. |
| `listing.appUrl`, `listing.capabilities` | For `register`: the app to list in, and what the listing says the provider can do. |
| `mint` | Devnet only, for currencies other than USDC. On mainnet the mints are fixed. |
| `pausedCurrencies` | Currencies you have stopped taking new locks in, for example `["PYUSD"]`. Also `RAP_PROVIDER_PAUSED_CURRENCIES=PYUSD,USDG`. See "Pausing a currency". |
| `payoutAccount` | Recovery only: another token account of the currency that your wallet owns. Payouts go there when your usual token account is closed or frozen. |
| `refundAccountSubsidy.maxPerDay` | Off unless set. How many buyer token accounts you will pay to create in a UTC day, when a buyer closed, froze or handed over its own after you accepted its lock. |
| `capacity.requestsPerMinute` | Off unless set. Calls your model takes in any 60 seconds. Past it the provider answers `503 provider_busy` with `retry-after` before a buyer locks anything. Set it to a free model's rate limit. |
| `capacity.requestsPerDay` | Off unless set. Calls your model takes in a UTC day, a cap on your model bill. Past it the provider is offline until midnight UTC. |
| `capacity.cooldownSeconds` | Default 60. How long the provider stays busy after the model answers 429. The call that hit the 429 is refunded in full. |
| `capacity.maxConcurrent` | Off unless set. Calls the model runs at once (per process). Past it the provider answers `503 provider_busy` (reason `concurrent_limit`, `retry-after: 5`) before a buyer locks anything. 1 suits one consumer GPU. |
| `capacity.busyCheck` | Off unless set. `"ollama"`, or `{ "url": "...", "timeoutMs": 2000 }`. Asked before every quote; busy (reason `gpu_busy`, `retry-after: 15`) while another Ollama model holds the GPU, or the URL does not answer 2xx. See "A model on your own GPU". |
| `capacity.busyCheckCacheSeconds` | Default 5. How long a busy-check answer is reused. |
| `upstream.timeoutMs` | Default 120000. How long a call waits for the model. |
| `upstream.warmUp` | Off unless set. `{ "onStart": true, "keepWarmMinutes": 10 }` loads the model with one tiny unpaid request at start and on that interval. Not for `mock` or `anthropic`. |
| `lockBoundDelegations` | Off unless `true`. Also accepts a payer's consent given as a memo it signed in the lock transaction, which is how a phone wallet pays through a Solana Pay QR code (it signs a transaction but no separate message). Each new delegation costs one transaction read from your RPC before the lock is checked, and anyone can make the kit try one, so this spends RPC credits; the kit keeps what it read for the same transaction (up to 1,000) and remembers one not found for 5 seconds. The memo counts only for the lock its transaction made: a lock made again at the same address needs a new delegation. If the read fails the call is refused with `payment_check_unavailable` and nothing is charged. |
| `sessions.enabled` | Devnet only for now; refused on mainnet. `false` by default: session calls are refused with `sessions_not_offered` and single calls are unchanged. Set `true` to offer sessions, and watch for log lines with `"alert": true` (`session_settle_waiting`, `session_refunded_unpaid`). |
| `sessions.idleSeconds` | How long a session may sit without a call before the kit settles it. 30 to 3600, default 600. |
| `sessions.file` | Where open sessions are remembered. Default `.rap-provider/sessions.jsonl`. Keep it on a disk that survives restarts. |
| `price.outputUnit` | Optional. `{ "unit": "second" \| "image" \| "character" \| "page", "tokensPerUnit": <whole number> }`: what one output unit is when you sell what you make rather than model tokens. Stated in your ADL and public metadata. |
| `price.perSecond`, `price.perImage` | For a media provider, in place of the two token prices: what a second of speech or video, or one image, costs. See "Sell speech, images or video". |
| `media` | Off unless set. Sells speech, images or video as jobs: `kind`, `adapter`, `limits`, `results` (`dir`, default `.rap-provider/media`; `keepHours`; `linkHours`; `maxStorageMb`) and `refuse`. Keep `results.dir` on a disk that survives restarts. See "Sell speech, images or video". |
| `decision` | Off unless set. Decision mode: `{ "answers": <labels \| "boolean" \| { "min", "max" } \| { "schema" }>, "maxInputChars": 2000, "maxModelTokens": 64, "typicalLatencyMs": <optional>, "constrained": true }`. Needs `price.perDecision` and `budgets.enabled`. See "Decision models". |
| `price.perDecision` | With `decision` only: the price of one valid answer, as a decimal in `currency`, for example `"0.0002"`. Replaces the per-token prices, `maxOutputTokens` and `outputUnit`. |
| `budgets.enabled` | `false` by default. Set `true` to take calls paid from pooled budgets, on devnet or mainnet. See "Pooled budgets". |
| `budgets.minReservation` | The smallest slice you will reserve, in your price currency. Default `0.10`. The program also refuses a slice below 1% of the budget. |
| `budgets.reserveCalls` | How many worst-case calls a slice is sized for. 1 to 1000, default 10. |
| `budgets.acceptedJudges` | Up to 16 judge addresses you accept for a budget's disputes. A budget naming any other judge is refused (`budget_judge_not_accepted`). A budget with no judge is always accepted. |
| `budgets.minOpenMinutes` | The least time a budget must have left open before you reserve a slice of it. 10 to 10080, default 60. Calls stop at half of it, to leave time to post your total. |
| `budgets.maxReservesPerHour` | How many reserves and raises you co-sign, and pay the network fee of, for one budget in an hour. 1 to 60, default 6. More are refused with `429 budget_reserve_limit` before anything is signed. |
| `budgets.maxPriorityFeeLamports` | The most priority fee a reserve you co-sign may cost you, in lamports. 0 to 100000, default 600. A reserve that could cost more is refused (`invalid_reserve`). |
| `budgets.maxFrontedRent` | The most rent, in SOL, you hold in reservation accounts at once (about 0.002 SOL each, returned when the slice is paid out). 0.002 to 10, default `0.05`, about 25 budgets. Past it a new budget is refused with `503 provider_budget_slots_full`; raises of slices you hold go on. |
| `budgets.maxPayerAccountsPerDay` | How many payers' token accounts you create in a day when a payer closed its own before your payout (about 0.002 SOL each, not returned). 0 to 1000, default 3. Past it the payout is sent without one and an alert is logged (`budget_payer_account_missing`). |
| `budgets.file` | Where your slices are remembered. Default `.rap-provider/budgets.jsonl`. Keep it on a disk that survives restarts. |
| `cors.allowOrigins` | Off unless set. Browser pages allowed to call you, as exact origins: `["https://my-page.example"]`, or on devnet `["http://localhost:5173"]` for the starter test page. Up to 16; no wildcards or paths; plain http only for localhost, and only on devnet. A listed page may send the payment headers and read the price, the answer and the receipt headers; any other page is blocked by its browser. Agents and servers do not need it. See "Calling your provider from a web page". |

## Decision models: one price an answer

Some models are not for writing. A small, fast model can answer from a fixed set: spam or not, which of five queues a ticket belongs in, which tool an agent should use, a score from 0 to 1. An agent may ask thousands of these an hour, each answer is a few tokens, and a lock for each call would cost more than the answer. Decision mode sells them the way they are used: one price for each answer, paid from a Budget.

```json
"model": "granite4.1:3b",
"upstream": { "baseUrl": "http://localhost:11434/v1" },
"systemPrompt": "You are a spam filter for a small business inbox.",
"decision": { "answers": ["spam", "not_spam"], "maxInputChars": 2000, "typicalLatencyMs": 300 },
"price": { "currency": "USDC", "perDecision": "0.0002" },
"budgets": { "enabled": true }
```

- **Say which answers you give.** `decision.answers` is a list of 2 to 32 labels, `"boolean"` for true or false, a number range such as `{ "min": 0, "max": 1 }`, or `{ "schema": { ... } }` for a small JSON object of your own (a plain subset of JSON Schema: `type`, `enum`, `const`, `properties`, `required`, `additionalProperties`, `items` and the `min`/`max` bounds).
- **The kit holds the model to it.** It tells the model the rule, asks your model server for constrained output (`response_format` with the schema, which Ollama, LM Studio, vLLM and OpenAI take; set `"constrained": false` for a server that refuses it), and checks every reply. A bare label, `yes`/`no` or a number is taken as the answer too, since small models often drop the wrapper. A reply that does not fit is asked for once more. If the second does not fit either, the call fails with `502 decision_invalid` and **nothing is charged**.
- **One price, whatever the input.** A valid answer costs `price.perDecision`. Input is free, so it is bounded: anything longer than `decision.maxInputChars` (default 2000 characters, counting every message the buyer sends) is refused with `413 input_too_long` before the model is asked or anything is charged. Do not set `inputPerMillion`, `outputPerMillion`, `maxOutputTokens` or `outputUnit`; the kit counts a decision as 1000 output tokens with input free, so calls are metered, receipted and paid out exactly like any other Budget call, and a receipt for one decision reads `outputTokens: 1000`.
- **Budgets only.** A decision provider takes no per-call lock and no session. `budgets.enabled` must be on; a request with a lock is refused with `402 budget_required` and nothing is read or locked. `budgets.minReservation` (default 0.10) is then a slice of 500 decisions at 0.0002.
- **What a buyer sends and gets.** `POST /v1/chat/completions` with `{ "input": "<text>" }` (or the usual `messages`). The answer's `choices[0].message.content` is always JSON text in your declared shape, `{"answer":"spam"}`, and `reddi.decision` holds `{ answer, unit: "decision", decisions: 1, attempts, latencyMs }`.
- **What buyers can read before they pay.** Your ADL states `outputUnit: { unit: "decision", tokensPerUnit: "1000" }`, so the price of a decision is in the document, and it states the allowed answers as a required output check (`decision-answer-shape`) whose schema is your answer's JSON Schema. `/.well-known/reddi-agent.json` and the unpaid `402` carry the same under `decision`, with `typicalLatencyMs` as you state it and `decisionsPerMinute` from `capacity.requestsPerMinute`. The test page shows a decision form for such a provider.

The kit promises the shape of an answer. It does not, and cannot, promise the answer is right: say what your model is good at in `description`, and let ratings speak for the rest. `decision.maxModelTokens` (default 64) is the output limit sent to your model; raise it for a model that thinks before it answers, or better, use one that does not. `upstream.mock` answers with the first label, so you can try the whole flow without a model.

## Paid in SOL

The escrow has no metered SOL lock for a provider, so a provider priced in `SOL` is paid only from pooled Budgets locked in SOL. It takes no per-call lock and no session: a request without a Budget gets a 402 that offers a Budget slice and no lock, a lock header is refused with `budget_required`, and with `budgets.enabled` off every paid call is refused with `budgets_off`. Its slices are paid out to the wallet itself, so there is no token account to create. Its config has no `mint`, `payoutAccount`, `sessions.enabled`, `refundAccountSubsidy` or `lockBoundDelegations`, and `budgets.minReservation` is in SOL (set it below the default `0.10`, for example `0.001`). The ADL names SOL with no mint, and the listing's price mint is `SOL`.

## Pausing a currency

An issuer can change how its token moves: PYUSD and USDG are Token-2022 mints whose issuer can add a transfer hook, change a fee, or freeze accounts. When that happens, stop taking new locks in that currency until you have read the change:

```bash
RAP_PROVIDER_PAUSED_CURRENCIES=PYUSD rap-provider start
# or, in provider.json:  "pausedCurrencies": ["PYUSD"]
```

While your price currency is paused, paid calls are refused with `currency_paused` before any lock is read, no price is offered, and `/.well-known/reddi-agent.json` and `/healthz` report `"acceptingPayments": false`, which is what a listing should show. `rap-provider doctor` shows the pause. Remove the currency from the list and restart to resume. `docs/ESCROW-PAYOUT-SAFETY.md` says when to pause.

## Sessions: several calls, one settle

An agent that makes many small calls to you can lock one escrow and use it for all of them, so it pays one lock and you send one settle. The buyer sends the same `x402-payment` header on every call, plus `x402-session-sequence: 1`, `2`, `3` and so on.

A lock's escrow, payer and nonce are public once it confirms, so they do not show who is calling. The buyer therefore makes a fresh session key and has its payer wallet sign, once, a delegation naming the network (by its genesis hash), the escrow, your wallet, that key and an expiry of at most seven days (`x402-session-delegation`). Every call, close and read also carries that key's signature over the network, the action, the escrow, the call number and the SHA-256 of the body (`x402-session-signature`). A call that sends `x402-session: close` is signed as `call-close` (`sessionCallAction(true)`), so a close cannot be added or removed in transit, and a signature made for one network is refused on every other. `sessionDelegationHeaderValue` and `sessionSignatureHeaderValue` in `@redditech/x402-solana` build both. A request without them, or signed by anyone else, is refused with `401` before the lock is read, and a session keeps the key it started with.

The kit then:

- checks before each call that the cost so far plus this call's worst case still fits under the lock, and refuses with `session_max_reached` when it does not;
- answers every call with a signed receipt whose `session` block carries the sequence, this call's tokens, the running totals and cost, and the hash of the previous receipt, so the buyer can check the chain (`verifyReddiReceiptV2Session` in `@redditech/agent-protocol`);
- writes the session to `sessions.file` before it answers, so a restart goes on from the last answered call;
- settles once, for the total, when the buyer sends `x402-session: close` on a call or `POST /v1/session/close`, when the lock is used up, after `sessions.idleSeconds` without a call, or before the lock's refund window opens. The closing receipt is the one with `closed: true` and a `payment` block for the amount settled.

A call number that is out of order or used before is refused with `session_sequence_invalid`, and a request signed by another key than the session started with with `session_key_mismatch`; a call the model could not answer is not counted and can be sent again with the same number. A lock used for a session cannot also pay for a single call, or the other way round. If no call was answered, closing the session declines the lock and the buyer gets it all back. `GET /v1/session/<escrow>` shows a session's totals and, once closed, its closing receipt.

The settle is signed and written to `sessions.file` before it is sent, and only that signature can count as the session's settle. If the kit cannot tell whether it landed (an RPC outage, a restart), the session stays pending and the same signed transaction is looked up and sent again on the next sweep; it is never marked settled on a guess. If the buyer has closed the account that funded the lock, the settle returns the unused part to the buyer's associated token account. When that account cannot receive either, the settle creates a new token account for the buyer at your cost (about 0.002 SOL), only within `refundAccountSubsidy.maxPerDay`. Its address comes from your key and this lock, so the buyer cannot reach it before the settle lands, and a later lock at the same escrow address gets another; once the day's bound is spent the session waits, logged as `refund_account_subsidy_spent` and `session_settle_waiting` with `"alert": true`, so you can raise the bound or settle it by hand. If the escrow is gone and no settle of yours landed (the buyer refunded once the refund window opened), the session is recorded as `refunded_unpaid` and logged as `session_refunded_unpaid` with `"alert": true`, because the calls served were not paid. A lock made again at the same address with the same nonce is a different lock and is never charged for an earlier session's calls. The kit settles ahead of the refund window to avoid all this.

The worst case of a call counts every UTF-8 byte of input as one token, which no byte-level tokenizer exceeds, so a session's total stays under its lock.

## Pooled budgets: one budget, many providers

A pooled budget lets an agent lock one amount once and spend it across several providers. The payer locks the budget in one token and names a spender key, usually its agent's own key. Each provider the agent uses reserves its own slice of the budget on chain, serves calls against it, and is paid its total from the budget when the budget ends.

A provider takes part only when the budget is in its own price currency. A budget in any other token is refused with `budget_currency_not_accepted` before anything is signed; there is no swap.

With `budgets.enabled`, the kit:

- adds a `budget` offer to every `402`: the escrow program, your wallet and payout account, your mint, the slice it wants (`reservation`) and the least it takes (`minReservation`), the judges you accept and how much open time a budget must have left;
- takes calls that name a budget in `x402-budget` (the budget, its `createdSlot` and a call number) and carry the spender's signature over the network, the budget, your wallet, the call number and the SHA-256 of the body (`x402-budget-signature`). A call signed by anyone but the budget's spender, or whose number is not above the last one you served, is refused before anything is served (numbers may skip: the spender numbers its calls, and a call that failed leaves a gap);
- reserves a slice when a call carries a spender-signed reserve transaction in `x402-budget-reserve`. It checks the transaction holds one reserve for this budget, for you, within what it offered, with you as fee payer and the spender's signature valid, and checks the budget (its token, its judge, its allowlist, its funds and the time left) before it adds its own signature and sends it. You pay the reservation account's rent, which comes back when the slice is paid. A slice that may not cover the next call is refused with `reservation_low` and a new offer, and the agent sends a raise the same way;
- meters each call at your per-token price and answers with a signed receipt whose `session` block names your reservation as the escrow, so the buyer can check the chain of calls (`verifyReddiReceiptV2Session` in `@redditech/agent-protocol`);
- writes your slice to `budgets.file` before it answers, so a restart goes on from the last answered call;
- posts your total once the budget is closed or near the end of its open time, closes an expired budget if no one else has, and pays out after the dispute window, at once if the payer waived it, or after the judge's window if a dispute is not resolved. The sweep runs every minute on a server and in `sweep()` on a serverless host.

**What a budget costs you, and the limits on it.** You are the fee payer of every reserve and raise you co-sign, and of the transactions that post your total, close a budget and pay out. You also pay the rent of the reservation account, which comes back when the slice is paid out, and of the payer's token account when it is missing at payout, which does not. From 0.4.1 each of these is capped before anything is signed:

- one budget gets `maxReservesPerHour` reserves and raises an hour (6), counted whether or not they landed;
- a reserve's priority fee is at most `maxPriorityFeeLamports` (600), on top of the two signature fees;
- the rent you hold in reservations at once is at most `maxFrontedRent` (0.05 SOL);
- you create at most `maxPayerAccountsPerDay` payers' token accounts a day (3). A payout that refunds the payer cannot land without that account, so past the limit it waits until the payer, or anyone, creates it.

A slice is remembered as soon as its reserve is signed, so one whose first call failed is still settled: nothing is posted for it, and once the budget has closed and its dispute window has ended, the sweep's payout closes the reservation and returns its rent. The program has no earlier way to close an open reservation, so that rent is held until then. With the defaults, the most rent a provider holds at one time is 0.05 SOL, which it gets back; a reserve that is signed and still on its way counts toward that limit, and reserves for different budgets are checked one at a time. Fees are not returned: about 10,600 lamports per reserve or raise at the default priority-fee limit, and about 0.006 SOL a day in payers' token accounts. `maxReservesPerHour` is per budget, so someone who keeps opening new budgets, each one costing them fees too, can make a provider spend roughly 0.04 to 0.05 SOL a day in reserve fees at the defaults; there is no provider-wide daily cap on these yet. The limits do not weigh these costs against what a slice earns, so set `minReservation` high enough that a slice is worth its fees, and watch the wallet's SOL balance. Someone who opens many budgets can fill your `maxFrontedRent` until those budgets end, which costs you no more than the limit but turns new budgets away meanwhile (calls paid by a lock are not affected); raise the limit if you see `budget_rent_limit` alerts from real buyers.

Budgets are accepted on mainnet from 0.4.1 under the same rules as devnet: the budget must be in your price currency, and its judge, if it names one, must be in `acceptedJudges`. The escrow program on a network must include the budget instructions for any of this to run there.

`spenderSignedReserve` and `budgetRequestHeaders` in `@redditech/x402-solana/budget-provider` build the agent's side.

An operator can set what a budget pays for each call with `budgetCallPricing` (a handler dependency, or an option of `createServerlessProvider`), for example a launch bonus. It is told the budget's payer, mint, total and `createdSlot` as read from the chain and the call's cost, and returns `paid` (at most the cost), which is what the slice is charged and posted, and an optional `bonus` block for the receipt. If it throws, the call is refused and nothing is charged. When a priced call is refused afterwards (its receipt or its record failed), `budgetCallPricingVoided({ budget, createdSlot, requestId })` is called so the operator can undo what it set aside, and the sweep calls `onBudgetDone({ budget, createdSlot })` once a slice is settled and gone, retrying on the next sweep if it throws.

## Calling your provider from a web page

Browsers block a page on one site from reading answers from another unless the other site says it may (CORS). The kit says so for no page by default. To try your provider from a page in your browser, such as the starter test page on `http://localhost:5173`, list the page's origin and restart:

```json
"cors": { "allowOrigins": ["http://localhost:5173"] }
```

The page can then read your `402` offer, pay from a Budget or a lock, and read the answer and its signed receipt (`x-reddi-provider-receipt`). Listing an origin gives that page nothing it could not do from a server; it only lets a browser do it. Localhost pages are refused on mainnet, so remove them before you switch `network`.

### Try it from your browser: the test page

Before you go live, pay your own provider from your own wallet, the way an agent will. The kit ships a small page for it, on devnet only:

1. In `provider.json` (devnet), set `"budgets": { "enabled": true }` and `"cors": { "allowOrigins": ["http://localhost:5173"] }`, register the provider (`rap-provider register`; a Budget can only pay a registered provider), and start it.
2. In a browser wallet such as Phantom or Solflare, switch to devnet, and get a little devnet SOL (https://faucet.solana.com) and 0.30 devnet USDC (https://faucet.circle.com, Solana Devnet).
3. In another terminal, in the same folder:

```bash
rap-provider test-page
```

It serves the page on this machine only, at `http://localhost:5173`, with your provider's address filled in (`--port 5174` for another port; list that origin instead). Connect the wallet, check the provider, open a Budget (one signature; only your provider may draw from it), ask a few things, and watch each answer arrive with its tokens, its cost and "Receipt verified". Close the Budget when you are done: one signature returns what your provider did not reserve, and your provider is paid its share after the dispute window, about an hour.

The page holds no keys of yours. Your wallet signs the open and the close; a fresh spender key signs each call and lives only in that browser tab. If you close the tab with a Budget open, open the page again with the same wallet and it offers to close it. The page refuses a mainnet provider before anything is signed, and it sends every transaction to devnet itself.

## What the kit does to protect you and your buyers

- **It refuses to start half-working**: no key, a key for another wallet, a key file others can read, a payment memory file another process holds, or mock answers on mainnet.
- **Only the payer's own call is served.** The lock is public on chain, so a paid call must also carry the payer's signature over that exact request (`x402-session-delegation` and `x402-session-signature`, action `single`; `paidCallAuthHeaders` in `@redditech/x402-solana` builds them). A call without it, or signed by anyone else, is refused with `401` before the lock is read, and the lock stays usable by its payer. Hardware wallets such as Ledger sign Solana off-chain messages with a header prefix, which this check does not accept yet; since the payer wallet must sign the delegation, a buyer paying from one is refused, so pay from a software wallet for now. Buyer clients should delegate for a day (`delegationExpiresAt()`), not the seven-day maximum, and keep the session key in memory only.
- **One lock pays for one call**, including after a restart. Accepted escrows are written to disk before the model is called.
- **It checks the cluster** before trusting any account, so a lock on another network is never taken as payment.
- **It checks that the payout can land before doing any work.** With the lock it reads your token account, the treasury's and the account the buyer funded the lock from: each must exist, be initialised, not frozen, belong to the right owner and not require a memo. If one fails, the call is refused, the lock is not used up, and the buyer can present it again once the account is fixed.
- **It creates nothing at your cost for a single call by default.** If a buyer closes its account after you accepted the lock, the settle is tried once more with the buyer's associated token account; if that cannot receive either, the settle is held and the answer withheld, unless you opted in to `refundAccountSubsidy`, in which case the settle creates a new account for the buyer as above. A session's settle uses the same daily bound; see above.
- **A settle counts only under its own signature.** The kit signs the settle and records it (`pending-settles.jsonl` beside the payment memory) before sending it. If sending reports a failure, the kit looks up that signature: landed means the buyer paid and gets the answer; failed or expired means nothing was charged by it, and the kit tries once more while the escrow is still locked. An escrow closed by anything else is never taken as paid: the answer is withheld (`escrow_closed`). If the chain cannot say, the answer is held for ten minutes (`503 settle_pending`): the buyer sends the same signed request again and gets it once the settle is known to have landed. A pending settle whose answer is no longer held is looked up by the sweep: if it landed the log says `paid_answer_lost` with `"alert": true` so you can make it right; if it cannot land the lock is declined so the buyer gets it all back.
- **Receipts state what the chain shows.** After the settle confirms, the kit reads the transaction back and signs a receipt for what actually moved: your credit plus the treasury's fee as the amount, and the model's token counts separately. If the transaction cannot be read back, or the amounts do not add up, the buyer still gets the answer it paid for, the response says `"confirmed": false`, and no receipt is signed.
- **A media result goes only to who paid for it.** A job belongs to the Budget that started it, its bill is the length or count the kit measured in the file, and its download links are signed and expire.
- **Your key signs two things only**: settle (or decline) transactions for escrows payable to you, and receipts. It is read once from the key file and is never logged or sent anywhere.
- **Run one process per payment memory file.** For several instances at once, such as a serverless host, use the Postgres stores below: every instance then shares one record of what has been paid for and settled.

## Good to know

- Single paid calls run end to end on devnet and mainnet; multi-call sessions run on devnet. `rap-provider doctor` checks that your token account and the treasury's are ready for your currency before you take payment.
- A single-call settle that did not land is logged as `settle_failed` with the escrow's address. The lock stays open until its refund window, so you can settle it by hand in that time. (A session's settle is retried by the sweep.)
- Calls take text messages and answer in one piece; `stream: true` is refused.
- Prices are in token currencies (USDC, AUDD, PYUSD, USDG), or in SOL for a provider paid from Budgets only.
- The quoted estimate counts four characters as one token, and the same count is used when a model reports no usage. The minimum lock counts one token a UTF-8 byte, so dense text (CJK, emoji, digits) still pays your full price.

On the roadmap: streaming responses, SOL-priced metered calls, sessions on rated escrows, automatic retry of a single-call settle, and hardware wallet payers.

## Library use

```ts
import { createProviderHandler, parseProviderConfig, createProviderChain, FileReplayStore } from "@redditech/provider-kit";
```

`createProviderHandler(config, deps)` returns a `(Request) => Promise<Response>` you can mount in any server. The seller-side payment logic on its own is in `@redditech/x402-solana/provider`.

## Serverless hosts (Vercel and similar)

A serverless host runs many short-lived copies of your provider at once, with no disk and no long-running timer. `createServerlessProvider` keeps everything the provider remembers in Postgres, so a lock pays for one call across every copy, one request at a time settles a lock, and the model's limits count calls on all of them.

```ts
import pg from "pg";
import { createServerlessProvider } from "@redditech/provider-kit";
import file from "./humaniser.provider.json" with { type: "json" };

const created = createServerlessProvider({
  file,
  env: process.env,
  pool: new pg.Pool({ connectionString: process.env.PROVIDER_KIT_DATABASE_URL }),
  keyEnv: "HUMANISER_KEYPAIR", // the wallet keypair, a JSON array of 64 numbers
  promptEnv: "HUMANISER_PROMPT", // the private system prompt, never published
  basePath: "/humaniser", // publicUrl must end with it
});
if (!created.ok) throw new Error(created.message);
export const { handle, sweep } = created.provider;
```

- Apply the `provider_kit` migrations (`supabase/migrations/20261123120000_provider_kit_state.sql` and, for pooled budgets, `20261124180000_provider_kit_budgets.sql` in this repository) first. It creates a `provider_kit_app` role that can use these tables and nothing else; give it a login yourself and connect as it (through your database's pooler), never as the database owner. No client role can read the tables.
- Call `sweep()` every minute or so (a cron job behind a secret). It looks again at settles whose outcome was not known, and posts and pays out budget slices that are due.
- An answer waiting for its settle to land is kept in the database for up to ten minutes, for the buyer to collect with the same request.
- Sessions and the refund-account subsidy are not offered on a serverless host yet; the provider refuses to start with them on.
- `postgresProviderStores(pool, providerId)` gives you the stores on their own, for any other host.

## License

MIT
