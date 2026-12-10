import type { Metadata } from "next";
import { headers } from "next/headers";
import { redirect } from "next/navigation";

import { BUDGET_NETWORK_LABEL } from "@/lib/budget/network";
import { BUDGET_NETWORK } from "@/lib/budget/runtime";
import { authorizeParams, CONNECT_MESSAGES } from "@/lib/mcp-connector/form";
import { describeRequest, freshFormToken, readAuthorizeRequest } from "@/lib/mcp-connector/oauth";
import { connectorRuntimeAt } from "@/lib/mcp-connector/runtime";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Connect a chat app to your Budget",
  description: "Let Claude, ChatGPT or another chat app spend from your Budget, with a cap you choose.",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

const field = "mt-2 w-full rounded-xl border border-white/15 bg-black/40 px-4 py-3 font-mono text-sm text-white placeholder:text-gray-500 focus:border-brand-green/60 focus:outline-none";
const button = "rounded-xl bg-brand-green px-5 py-3 text-sm font-semibold text-black hover:bg-brand-green/90";

async function pageOrigin(): Promise<string> {
  const h = await headers();
  const host = h.get("x-forwarded-host") ?? h.get("host") ?? "localhost";
  const proto = h.get("x-forwarded-proto") ?? (host.startsWith("localhost") ? "http" : "https");
  return `${proto}://${host}`;
}

function Disconnect() {
  return (
    <section className="rounded-3xl border border-white/10 bg-paper-raised p-6" data-testid="connect-disconnect">
      <h2 className="font-display text-xl font-semibold">Disconnect every app</h2>
      <p className="mt-2 text-sm leading-6 text-gray-300">Paste your Budget key to end every chat-app connection to it at once. Your Budget stays open.</p>
      <form method="post" action="/api/mcp/oauth/disconnect" className="mt-4 space-y-3">
        <input name="key" type="password" autoComplete="off" spellCheck={false} required placeholder="rap_budget_…" className={field} aria-label="Budget key" />
        <button type="submit" className="rounded-xl border border-white/20 px-5 py-3 text-sm font-semibold text-white hover:bg-white/5">Disconnect all</button>
      </form>
    </section>
  );
}

function Shell({ children, origin }: { children: React.ReactNode; origin: string }) {
  return (
    <div className="min-h-screen bg-page text-white">
      <div className="mx-auto max-w-2xl space-y-6 px-4 pb-16 pt-12 sm:px-6">
        <header>
          <p className="section-label">Budget</p>
          <h1 className="mt-3 font-display text-3xl font-bold tracking-tight md:text-4xl">Connect a chat app to your Budget</h1>
          <p className="mt-3 text-sm leading-6 text-gray-400" data-testid="connect-origin">
            Paste your Budget key only on this address: <span className="font-mono text-gray-200">{origin}</span>. The chat app never sees your key; it gets a token that can spend only up to the cap you set here.
          </p>
        </header>
        {children}
      </div>
    </div>
  );
}

export default async function ConnectPage({ searchParams }: { searchParams: SearchParams }) {
  const query = await searchParams;
  const origin = await pageOrigin();
  const rt = connectorRuntimeAt(`${origin}/connect`);
  if (!rt.ok) {
    return (
      <Shell origin={origin}>
        <p className="rounded-2xl border border-white/10 bg-paper-raised p-6 text-gray-300">Chat-app connections are not open on this server yet.</p>
      </Shell>
    );
  }
  const error = typeof query.error === "string" ? CONNECT_MESSAGES[query.error] : undefined;
  const disconnected = typeof query.disconnected === "string" && /^\d{1,3}$/.test(query.disconnected) ? Number(query.disconnected) : undefined;
  const notice = (
    <>
      {error ? <p role="alert" className="rounded-2xl border border-red-400/30 bg-red-500/10 p-4 text-sm text-red-100" data-testid="connect-error">{error}</p> : null}
      {disconnected !== undefined ? (
        <p role="status" className="rounded-2xl border border-brand-green/30 bg-brand-green/10 p-4 text-sm text-gray-100" data-testid="connect-disconnected">
          {disconnected === 1 ? "One app was disconnected." : `${disconnected} apps were disconnected.`}
        </p>
      ) : null}
    </>
  );

  const params = authorizeParams(query);
  if (!params.client_id) {
    return (
      <Shell origin={origin}>
        {notice}
        <section className="rounded-3xl border border-white/10 bg-paper-raised p-6 text-sm leading-6 text-gray-300" data-testid="connect-howto">
          <h2 className="font-display text-xl font-semibold text-white">How to connect</h2>
          <ol className="mt-3 list-decimal space-y-2 pl-5">
            <li>In your chat app, add a custom connector with this address: <span className="break-all font-mono text-gray-100">{rt.deps.resource}</span></li>
            <li>The app sends you back here. Paste your Budget key and choose the most the app may spend.</li>
            <li>Ask your agent for work that needs a RAP provider. It pays from your Budget, call by call.</li>
          </ol>
          <p className="mt-3 text-gray-400">Runs on {BUDGET_NETWORK_LABEL[BUDGET_NETWORK]}.</p>
        </section>
        <Disconnect />
      </Shell>
    );
  }

  const read = readAuthorizeRequest(params, { serverSecret: rt.deps.serverSecret, resource: rt.deps.resource });
  if (!read.ok && read.kind === "redirect") redirect(read.redirect);
  if (!read.ok) {
    return (
      <Shell origin={origin}>
        <p role="alert" className="rounded-2xl border border-red-400/30 bg-red-500/10 p-4 text-sm text-red-100" data-testid="connect-error">{read.message}</p>
        <Disconnect />
      </Shell>
    );
  }
  const shown = describeRequest(read.request);
  const token = freshFormToken(read.request, rt.deps.serverSecret);
  return (
    <Shell origin={origin}>
      {notice}
      <section className="rounded-3xl border border-brand-green/25 bg-paper-raised p-6" data-testid="connect-consent">
        <p className="text-sm text-gray-400">An app that calls itself</p>
        <p className="mt-1 font-display text-2xl font-semibold" data-testid="connect-app-name">{shown.appName}</p>
        <p className="mt-2 text-sm text-gray-300">
          wants to spend from a Budget on {BUDGET_NETWORK_LABEL[BUDGET_NETWORK]}. After you connect, you go back to{" "}
          <span className="font-mono text-white" data-testid="connect-redirect-host">{shown.redirectHost}</span>.
        </p>
        {shown.loopbackOnly ? (
          <p className="mt-3 rounded-xl border border-amber-300/30 bg-amber-400/10 p-3 text-sm text-amber-100" data-testid="connect-loopback-warning">
            This app runs on your own computer. Any program on it could claim to be it: connect only if you just started this from a terminal or desktop app you trust.
          </p>
        ) : null}
        <form method="post" action="/api/mcp/oauth/authorize" className="mt-6 space-y-4">
          {Object.entries(params).map(([name, value]) => (value === undefined ? null : <input key={name} type="hidden" name={name} value={value} />))}
          <input type="hidden" name="form_token" value={token} />
          <label className="block text-sm font-semibold">
            Budget key
            <input name="key" type="password" autoComplete="off" spellCheck={false} required placeholder="rap_budget_…" className={field} />
            <span className="mt-1 block font-normal text-gray-400">The key your Budget page showed once when you opened the Budget.</span>
          </label>
          <label className="block text-sm font-semibold">
            Most this app may spend (optional)
            <input name="cap" inputMode="decimal" autoComplete="off" placeholder="Half the Budget" className={field} />
            <span className="mt-1 block font-normal text-gray-400">In the Budget&apos;s token. Leave it empty for half the Budget.</span>
          </label>
          <button type="submit" className={button}>Connect</button>
        </form>
        <p className="mt-4 text-xs leading-5 text-gray-500">The app can only pay the providers you picked for this Budget, and never more than this cap. It cannot open, close or dispute the Budget.</p>
      </section>
      <Disconnect />
    </Shell>
  );
}
