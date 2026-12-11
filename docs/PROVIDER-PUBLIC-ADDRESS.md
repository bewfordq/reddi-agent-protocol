# Give your home provider a public address

Your provider runs on your own machine, behind your home router. Buyers' agents are out on the internet, so they need a public `https://` address that reaches it. `rap-provider register` refuses `localhost`, and a listing is only useful if buyers can call it.

This guide uses **Tailscale Funnel**: one command, no router changes, no domain to buy, and a real certificate. A **Cloudflare named tunnel** is the alternative at the end, for anyone who already has a domain on Cloudflare.

What you expose is the **provider kit's port only** (8787 unless you changed `port`). Never expose the model server itself (Ollama on 11434, LM Studio on 1234, OpenClaw): the kit is what asks for payment, so anything that skips it gives your GPU away for free.

```
buyer's agent ──https──▶ <machine>.<tailnet>.ts.net ──Funnel──▶ rap-provider :8787 ──▶ Ollama / LM Studio :11434 (private)
```

## Before you start

- The provider kit set up and running: `rap-provider start` shows `listening on :8787`.
- Tailscale installed and signed in on the same machine, version 1.52 or later (`tailscale version`).
- Admin access to your tailnet, or someone who has it, for the one-time switch below.

## 1. Allow Funnel for your tailnet (once, in the admin console)

Funnel is off for every tailnet until an admin turns it on. In the [Tailscale admin console](https://login.tailscale.com/admin):

1. **DNS** page: make sure **MagicDNS** is on, then turn on **HTTPS Certificates**.
2. **Access controls** page: allow Funnel for the machine. The simplest way is to run the command in step 2 once: if Funnel is not allowed yet, Tailscale prints a link that adds the `funnel` attribute to your policy for you. Follow it and approve.

This is a tailnet setting, so it changes nothing on other machines until you run Funnel on them.

## 2. Turn Funnel on for the provider's port

Run this on the machine that runs the provider:

| System | Command |
| --- | --- |
| macOS (Tailscale app) | `tailscale funnel --bg 8787` (if `tailscale` is not found, use `/Applications/Tailscale.app/Contents/MacOS/Tailscale funnel --bg 8787`) |
| Linux | `sudo tailscale funnel --bg 8787` |
| Windows (PowerShell) | `tailscale funnel --bg 8787` (the installer adds `tailscale.exe` to your PATH; open a new window after installing) |

It prints your public address, something like:

```
Available on the internet:

https://my-gpu.tail1234.ts.net/
|-- proxy http://127.0.0.1:8787

Funnel started and running in the background.
```

`--bg` keeps Funnel on after you close the terminal and after the machine or Tailscale restarts. To check what is public at any time: `tailscale funnel status`. To turn it off: `tailscale funnel --bg 8787 off` (or `tailscale funnel reset` to clear everything).

Only the address printed above is public, on port 443. Other ports and services on the machine, including the model server, stay private.

## 3. Put the address in your config

In `provider.json`, set `publicUrl` to the address Funnel printed, without the trailing slash:

```json
"publicUrl": "https://my-gpu.tail1234.ts.net"
```

Restart the provider (`rap-provider start`) so its `/.well-known` files carry the new address.

## 4. Check it with doctor

```bash
rap-provider doctor
```

With a `ts.net` address, doctor checks the address **the way a buyer outside your tailnet reaches it**. On your own machine the tailnet would answer the name privately, so doctor looks it up in public DNS instead and sends the request to Funnel's public address. Then it reads `/.well-known/reddi-agent.json` and checks the wallet and network there are yours. It also reads `tailscale funnel status` and fails if Funnel exposes anything other than the provider's port.

What a good run shows:

```
ok    Funnel exposure: Funnel serves only the provider's port 8787 (my-gpu.tail1234.ts.net:443)
ok    Public address: https://my-gpu.tail1234.ts.net reaches this provider (wallet 7xKX…) through Funnel's public address, as a buyer outside your tailnet would
```

When it is not right, doctor says what to do:

| doctor says | What it means | Fix |
| --- | --- | --- |
| `has no public DNS record, so only machines in your tailnet can reach it` | Funnel is not on for this machine (or not allowed yet), or you turned it on in the last half hour and the record has not appeared yet. | Steps 1 and 2. If `tailscale funnel status` already shows the provider's port, wait and run doctor again. |
| `did not answer through Funnel's public address` | Funnel is on but nothing answered in time. | Start the provider; check `tailscale funnel status` points at its port. |
| `answered with status 502` | Funnel is on but the provider is not running on that port. | `rap-provider start`, and check `port` matches the Funnel command. |
| `answers as a different provider: wallet …` | The address is stale, or belongs to another machine. | Set `publicUrl` to this machine's address. |
| `answers, but not as a Reddi Agent Protocol provider` | Funnel points at something else, often the model server. | `tailscale funnel reset`, then `tailscale funnel --bg 8787`. |
| `Funnel also serves something other than the provider's port` | Something else is public, for example Ollama. | Turn it off (add `off` to the command that turned it on, or `tailscale funnel reset`). |
| `public DNS could not be asked` | Your network blocks outside DNS servers. | The check could not run; try from another network or check by hand from a phone on mobile data: open `<publicUrl>/.well-known/reddi-agent.json`. |

Once doctor is green, `rap-provider register` will take the address.

## Things to know

- **Limits.** Funnel only serves on ports 443, 8443 and 10000, and its bandwidth is limited. That is fine for text models. Large media outputs are slower than from a cloud server.
- **The machine must be on.** If it sleeps or Tailscale stops, buyers get errors until it is back. On a Mac, keep it awake while you sell (for example `caffeinate -s`, or Energy settings). Funnel itself comes back on its own after a restart because of `--bg`.
- **The first time takes a while.** After you turn Funnel on for the first time, the public DNS record for your `ts.net` name can take a while to appear: about 20 minutes on our own Windows GPU box. Until then doctor says `has no public DNS record`. Wait and run doctor again before changing anything.
- **Certificates.** Tailscale issues and renews the certificate for your `ts.net` name. The first request after turning Funnel on can take a few seconds while it is issued.
- **Address changes.** The address follows the machine's name in your tailnet. If you rename the machine or move tailnets, the address changes: update `publicUrl`, restart, and run `rap-provider register` again so your listing has the new one.
- **Some networks block it.** Some ISPs and workplace networks block the traffic Funnel uses. If doctor keeps failing on a working setup, try another network or the Cloudflare option.

## Alternative: a Cloudflare named tunnel

Use this if you already have a domain on Cloudflare. It gives you an address on your own domain, such as `https://provider.example.com`.

1. Install `cloudflared` ([Cloudflare's downloads page](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/)).
2. Sign in and create a named tunnel:
   ```bash
   cloudflared tunnel login
   cloudflared tunnel create rap-provider
   cloudflared tunnel route dns rap-provider provider.example.com
   ```
3. Write `~/.cloudflared/config.yml` (on Windows, `%USERPROFILE%\.cloudflared\config.yml`), with the tunnel id and credentials file that `create` printed:
   ```yaml
   tunnel: <tunnel id>
   credentials-file: /path/to/<tunnel id>.json
   ingress:
     - hostname: provider.example.com
       service: http://localhost:8787
     - service: http_status:404
   ```
   Only the provider's port goes in `ingress`. Never add the model server.
4. Run it as a service so it survives restarts: `sudo cloudflared service install` (Linux and macOS) or `cloudflared service install` in an administrator PowerShell (Windows).
5. Set `publicUrl` to `https://provider.example.com`, restart the provider, and run `rap-provider doctor`. For a non-Tailscale address doctor fetches the address directly and checks the wallet and network, but it does not read the tunnel's settings: keep `ingress` to the one line above.

Do not use a Cloudflare **quick** tunnel (`cloudflared tunnel --url …`, a `trycloudflare.com` address) for a listing. Its address changes every time it restarts, which breaks your listing.
