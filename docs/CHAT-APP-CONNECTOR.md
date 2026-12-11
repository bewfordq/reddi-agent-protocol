# Chat-app connector

The chat-app connector lets an agent in a chat app (Claude, ChatGPT and other
apps that take a remote MCP connector) spend a Budget on any device the person
is signed in on. It is the hosted counterpart of the buyer skill: the skill
suits agents that can keep a key in a file, the connector suits chat apps that
cannot.

Design, threat model and scenarios: issue #1378.

## What the person does

1. Open a Budget on the Budget page and copy the agent's key.
2. In the chat app, add a custom connector with the address
   `https://<app host>/api/mcp`.
3. The app opens the connect page. Paste the key there, choose how much this
   app may spend (half the Budget by default), and confirm.
4. Ask the agent to use a provider. It sees three tools:
   - `rap_list_providers`: the providers the Budget names and their prices.
   - `rap_budget_status`: what is left in the Budget and for this app.
   - `rap_call`: a paid call to one provider.

To stop an app, disconnect it in the app, or use "Disconnect every app" on the
connect page with the key. Closing the Budget ends every connection.

## What the chat app holds

The key stays on Reddi Agent Protocol's side. The app gets a sign-in token for
one Budget with a spending limit; the agent never sees the key. The server
keeps only hashes of tokens and keeps the key sealed under them, so the stored
record alone cannot spend.

Limits on each connection: the cap the person chose, 20 calls in 10 minutes,
one call at a time, and the same call repeated within 2 minutes returns the
first answer instead of paying again. Sign-ins last an hour and renew until
the Budget closes or 30 days pass.

Command-line agents can still send the key itself as a bearer token to
`/api/mcp`. That path has no per-app cap: the Budget's own per-provider
shares are the limit.

## Settings (operator)

| Setting | Where | Meaning |
| --- | --- | --- |
| `MCP_WRAP_SECRET` | app | 32 or more random bytes (base64 or hex). Without it every connector route answers 503. Changing it ends every connection. |
| `MCP_CONNECTOR=open` | mainnet app | Mainnet refuses every connector route until this is set. |
| `MCP_CONNECTOR_ORIGIN` | app, optional | The public origin, when the request host is not it. |
| `MCP_EXTRA_REDIRECT_URIS` | app, optional | Comma-separated https callbacks for chat apps not built in. |

Migrations: `20261211090000_mcp_connections.sql` and
`20261211091000_budget_mainnet_mcp_connections.sql`.

## Known gaps

- One call can go over the app's cap by its own cost, because the cost is
  known only after the provider answers.
- Connections left unconfirmed are not swept yet.
- Built-in callbacks: Claude, ChatGPT and Grok Bot (web connector, agents,
  desktop app). The ChatGPT and Grok Bot ones come from public reports and are
  confirmed during the proof runs. When a chat app's callback is refused, the
  app logs `[mcp-connector] refused redirect <address>`; add it with
  `MCP_EXTRA_REDIRECT_URIS`.
