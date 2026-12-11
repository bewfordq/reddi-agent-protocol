# Buying a Budget with a phone QR (#1375)

Status: devnet only, off by default. Mainnet waits for a security review of this path and the owner's go.

## What the person sees

On `/budget`, after picking the token, amount, providers and alert email, "Pay with your phone instead" shows a Solana Pay QR. The person scans it with a phone wallet (Phantom, Solflare) set to devnet and approves one transaction. The desktop page finds the open, switches the key on and shows the agent's `rap_budget_….<id>` key once. The same key works for the agent on every device it runs on.

## Why it differs from the connect-wallet path

The connect-wallet path asks the wallet to sign a message (`relayAuthorizationMessage`) and then the open transaction. A Solana Pay transaction request can only ask for a transaction. So the payer's consent rides in the Budget's address:

- `budgetCommitmentMessage` holds every line of `relayAuthorizationMessage` except the Budget address (network, payer, providers, per-provider maximum, alert contact, site, program, token, total, windows, judge, agent key hash, issued at).
- The Budget's 16-byte nonce is the first 16 bytes of its SHA-256, and the Budget's address is `["budget", payer, nonce]` under RAP's program.
- Only the payer can sign `open_budget`, so a Budget at that address proves the payer's wallet signed for those terms. A record with any term changed names an address where nothing was opened.

The record is stored with `authorization.kind = "commitment"` and no signature. `recordAuthorizationProblem` (run by the signer before every approval, call signature and incident close) rebuilds the message from the record, derives the address and requires it to equal the record's Budget, under RAP's own program, on devnet only.

## Flow and routes

| Step | Route | What happens |
| --- | --- | --- |
| 1 | `POST /api/budget/v1/qr/prepare` | Checks the terms; answers an AES-GCM sealed ticket, the `solana:` link and the agent secret (derived from the ticket id under `TRY_RELAY_SECRET`, never in the link). Nothing stored. |
| 2 | `GET/POST /api/budget/v1/qr/pay?t=` | Solana Pay transaction request. The wallet's account is the payer. The first wallet claims the ticket (durable counter, fails closed); the same wallet asking again gets the same Budget; another wallet gets `qr_used`. Stores the pending record and answers the open with the ticket's reference key (read-only, after the program's accounts) and a display-only memo. |
| 3 | `POST /api/budget/v1/qr/status` | The page polls; finds the transaction by reference, reads its fee payer and rebuilds the address from the ticket. The page then calls `/activate` as usual. |

A QR lasts 8 minutes (under the 10-minute authorization age the record must meet).

## Switches

- `BUDGET_QR=on` on the devnet app. Ignored on a mainnet build.
- Needs `TRY_RELAY_SECRET` and the Supabase counter (`budget_rate_hit`) the Budget routes already use.
- Refused where the alert email must be confirmed (`BUDGET_REQUIRE_CONFIRMED_EMAIL=true`, and always on mainnet): that proof is per wallet, and the wallet is not known until the scan.

## Points for the security review

1. The payer's wallet shows the transaction (amount, program) and a memo, but not the alert address or the agent key hash as the signed message does. That is why mainnet is refused in both the app and the signer for now.
2. Whoever shows the QR holds the agent key. A QR shown on another site with our link would give that site the key to a Budget the scanner pays for. It can pay only the providers the payer's transaction names, within the per-provider cap, and the payer can still close it early. The page tells people to scan only QRs on pages they opened.
3. Anyone can post any wallet address to a QR link, which stores a pending record naming that wallet. Such records count toward the network total but not toward that wallet's own limit, and expire after an hour if never opened.
4. A stranger who scans a person's QR first claims it; the person makes a fresh QR (denial of service only).
