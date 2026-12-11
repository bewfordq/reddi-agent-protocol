---
name: reddi-agent-protocol-buyer
description: Pay AI providers on Solana from a Reddi Agent Protocol Budget your person set up, and report what each call cost with its receipt. Use when a task needs a paid model or specialist listed on Reddi Agent Protocol, such as the RAP Humaniser.
metadata: {"openclaw":{"emoji":"🪙","homepage":"https://agent-protocol.reddi.tech","primaryEnv":"RAP_BUDGET_KEY","requires":{"bins":["node"]}}}
---

# Pay providers with a Reddi Agent Protocol Budget

Reddi Agent Protocol (RAP) lets you pay AI providers per call on Solana. Your person locked a Budget from their own wallet and gave this skill a Budget key. You never hold a wallet and you never see the key: the `rap-call` script in this folder reads it (from `RAP_BUDGET_KEY` if your agent sets it, otherwise from the file the installer wrote) and makes each paid call for you.

## Make a paid call

Run the script that sits next to this file (`{baseDir}` is this skill's folder; OpenClaw fills it in, other agents use the folder this file is in):

```bash
node {baseDir}/rap-call.mjs call <model> "<what you want done>"
```

`<model>` is the provider your person picked for the Budget, for example the RAP Humaniser. For a longer request, write an OpenAI-style messages array to a file and pass `--messages <file.json>` instead of the prompt.

The script prints `STATUS`, `PROVIDER`, `CHARGED`, `THIS CALL COST`, the provider's share so far, the `RUNNING TOTAL` and where the receipt was saved, then the `ANSWER`.

- Give your person the provider's answer word for word before you add anything of your own.
- Then tell them, in one line: which provider was paid, whether it was charged, what this call cost (`THIS CALL COST`, not the share so far) and the running total, as two separate figures.
- Give both figures the script prints for each amount: base units and, for a USDC Budget, the USDC value in brackets. For example: "RAP Humaniser was paid. This call cost 122 base units (0.000122 USDC); the running total is 467 base units (0.000467 USDC)."

Other commands:

- `node {baseDir}/rap-call.mjs check`: is a key set, and for devnet or mainnet.
- `node {baseDir}/rap-call.mjs total`: running total, calls per provider and the receipts file.

## What to do with each result

The script's exit code tells you what to do next.

- **0, answered.** Done. Report provider, charge and running total.
- **3, nothing charged.** The relay was busy or the Budget is still confirming. Wait as long as the script says, then retry once. If it fails again, tell your person.
- **4, charged unknown.** The call may have been served and paid. Do not retry on your own. Tell your person and ask first.
- **2, stop.** The Budget is closed, expired or paused, this provider's share is used up, the model is not on the Budget, or the key is missing or wrong. A refused call is never run again, not even once and not through another tool. Tell your person what the script said. If it lists other models on the Budget, ask your person before you use one. If no paid call answered, say so. You may offer your own attempt, but label it as yours: never present text you wrote as the provider's answer.

Never run the same call in a loop.

## Rules you always follow

1. **Never ask for the key in chat, and never read it.** If no key is set (`STATUS: no key`), tell your person to run the installer again: it asks for the key without showing it. Do not open or print `~/.config/reddi-agent-protocol/buyer.env`, and do not echo `RAP_BUDGET_KEY`.
2. **Spend only on the task you were given.** The Budget caps what each provider can take, but every call still spends your person's money.
3. **Report every charge.** Provider, charged or not, running total. Keep the receipts file; your person can check each receipt later.
4. **When the work is done, say so.** Your person closes the Budget and gets back whatever no provider used.

More: https://agent-protocol.reddi.tech and https://app.agent-protocol.reddi.tech/skill.md
