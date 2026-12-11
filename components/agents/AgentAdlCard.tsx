"use client"

import { useEffect, useState } from "react"
import { Badge } from "@/components/ui/badge"
import { Card } from "@/components/ui/card"
import { allowedAnswers, timesThousand } from "@/lib/listings/decision-terms"

type AdlIntent = {
  asset?: { symbol?: string; network?: string }
  price?: { per?: string; inputPerMillion?: string; outputPerMillion?: string; maxPerCall?: string; amount?: string; outputUnit?: { unit?: string; tokensPerUnit?: string } }
  settlement?: string
  budget?: { acceptedJudges?: string[]; minReservation?: string }
}
type AdlResponse = {
  ok: true
  source: "provider" | "generated" | null
  level: number
  status: "pass" | "fail"
  adl: { metadata?: { description?: string }; model?: { cost?: { latencyBudget?: string } }; harness?: { evalGates?: { id?: string; type?: string; required?: boolean; evidence?: { schema?: unknown } }[] }; extensions?: { x402?: { intents?: AdlIntent[]; protocolFee?: { bps?: number; launchRate?: { bps?: number; endsAt?: string } } }; receipts?: { refs?: { format?: string }[] } } }
}

/** The price of one output unit: outputPerMillion x tokensPerUnit / 1,000,000, exact. Same rule as adlPricePerUnit in the protocol package, kept here so the page does not load the validator. */
export function pricePerUnit(outputPerMillion: string, tokensPerUnit: string): string | undefined {
  const m = /^([0-9]+)(?:\.([0-9]+))?$/.exec(outputPerMillion)
  if (!m || !/^[1-9][0-9]{0,8}$/.test(tokensPerUnit)) return undefined
  const fraction = m[2] ?? ""
  const digits = (BigInt(m[1] + fraction) * BigInt(tokensPerUnit)).toString().padStart(fraction.length + 7, "0")
  const cut = digits.length - fraction.length - 6
  const rest = digits.slice(cut).replace(/0+$/, "")
  return rest ? `${digits.slice(0, cut)}.${rest}` : digits.slice(0, cut)
}

const percent = (bps?: number) => (typeof bps === "number" ? `${bps / 100}%` : "")

/**
 * A listed provider's Agent Definition Language (ADL v0.3) document: what it
 * charges and how it settles, the fee and the receipt it returns, with the
 * full YAML. Renders nothing for a provider without a listed ADL.
 */
export function AgentAdlCard({ wallet }: { wallet: string }) {
  const [data, setData] = useState<AdlResponse | null>(null)
  const [yaml, setYaml] = useState<string>("")
  const href = `/api/listings/${encodeURIComponent(wallet)}/adl`

  useEffect(() => {
    let live = true
    ;(async () => {
      try {
        const [json, text] = await Promise.all([fetch(`${href}?format=json`), fetch(href)])
        if (!json.ok || !text.ok) return
        const body = (await json.json()) as AdlResponse
        const yamlText = await text.text()
        if (live && body.ok) {
          setData(body)
          setYaml(yamlText)
        }
      } catch {
        // No ADL card when it cannot be read.
      }
    })()
    return () => {
      live = false
    }
  }, [href])

  if (!data) return null
  const x402 = data.adl.extensions?.x402
  const intent = x402?.intents?.[0]
  const price = intent?.price
  const symbol = intent?.asset?.symbol ?? ""
  const fee = x402?.protocolFee
  const unit = price?.per === "token" ? price.outputUnit : undefined
  const perUnit = unit?.unit && unit.tokensPerUnit && price?.outputPerMillion
    ? pricePerUnit(price.outputPerMillion, unit.tokensPerUnit)
    : undefined
  // A decision provider sells one answer at one price, from Budgets only.
  const decision = unit?.unit === "decision" && perUnit !== undefined
  const perThousand = decision ? timesThousand(perUnit) : undefined
  const answers = decision ? allowedAnswers(data.adl.harness?.evalGates) : undefined
  const latency = decision ? data.adl.model?.cost?.latencyBudget : undefined
  const judges = intent?.budget?.acceptedJudges
  const launchEnds = fee?.launchRate?.endsAt ? new Date(fee.launchRate.endsAt).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }) : ""

  return (
    <Card className="space-y-4 p-6" data-testid="agent-adl">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="section-label">Agent definition (ADL v0.3)</p>
        <div className="flex flex-wrap gap-2">
          <Badge variant="outline" className={data.status === "pass" ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300" : "border-amber-500/30 bg-amber-500/10 text-amber-300"}>
            {data.status === "pass" ? `✓ Level ${data.level}` : "Does not pass Level 3"}
          </Badge>
          <Badge variant="outline" className="border-white/10 bg-white/5 text-gray-300">
            {data.source === "provider" ? "Published by the provider" : "Described from the listing"}
          </Badge>
        </div>
      </div>
      <dl className="grid gap-3 text-sm sm:grid-cols-2">
        {price?.per === "token" ? (
          <>
            {perUnit && unit?.unit ? (
              <div data-testid="agent-adl-unit-price">
                <dt className="text-xs uppercase tracking-wider text-gray-500">Price per {unit.unit}</dt>
                <dd className="mt-1 text-white">
                  {perUnit} {symbol}
                  {perThousand ? <span className="text-gray-400" data-testid="agent-adl-per-thousand"> ({perThousand} {symbol} per 1,000 decisions)</span> : null}
                </dd>
              </div>
            ) : null}
            {decision ? (
              <>
                {answers ? (
                  <div data-testid="agent-adl-answers">
                    <dt className="text-xs uppercase tracking-wider text-gray-500">Answers it gives</dt>
                    <dd className="mt-1 text-white">{answers}</dd>
                    <dd className="mt-1 text-xs text-gray-400">The provider promises the shape of an answer, not that it is right.</dd>
                  </div>
                ) : null}
                {latency ? (
                  <div>
                    <dt className="text-xs uppercase tracking-wider text-gray-500">Usual time to answer</dt>
                    <dd className="mt-1 text-white">{latency.slice(0, 24)}, as stated by the provider</dd>
                  </div>
                ) : null}
              </>
            ) : (
              <>
                <div>
                  <dt className="text-xs uppercase tracking-wider text-gray-500">Price per million tokens</dt>
                  <dd className="mt-1 text-white">{price.inputPerMillion} in / {price.outputPerMillion} out {symbol}</dd>
                </div>
                <div>
                  <dt className="text-xs uppercase tracking-wider text-gray-500">Most one call can cost</dt>
                  <dd className="mt-1 text-white">{price.maxPerCall} {symbol}</dd>
                </div>
              </>
            )}
          </>
        ) : price?.per === "call" ? (
          <div>
            <dt className="text-xs uppercase tracking-wider text-gray-500">Price per job</dt>
            <dd className="mt-1 text-white">{price.amount} {symbol}</dd>
          </div>
        ) : null}
        <div>
          <dt className="text-xs uppercase tracking-wider text-gray-500">Settlement</dt>
          <dd className="mt-1 text-white">{decision ? "From a Budget only: one price for each valid answer, nothing for an answer that does not fit" : intent?.settlement === "metered-escrow" ? "Metered escrow: pay for the tokens used" : intent?.settlement === "escrow" ? "Escrow" : intent?.settlement ?? ""}</dd>
        </div>
        {judges ? (
          <div data-testid="agent-adl-budgets">
            <dt className="text-xs uppercase tracking-wider text-gray-500">Budgets</dt>
            <dd className="mt-1 text-white">
              {judges.length === 0 ? "Takes Budgets with no judge" : `Takes Budgets, with no judge or ${judges.length === 1 ? "its accepted judge" : `one of its ${judges.length} accepted judges`}`}
              {intent?.budget?.minReservation ? `. Smallest share ${intent.budget.minReservation} ${symbol}` : ""}
            </dd>
          </div>
        ) : null}
        <div>
          <dt className="text-xs uppercase tracking-wider text-gray-500">Protocol fee</dt>
          <dd className="mt-1 text-white">
            {percent(fee?.bps)}
            {fee?.launchRate ? `, ${percent(fee.launchRate.bps)} launch rate until ${launchEnds}` : ""}
          </dd>
        </div>
        <div>
          <dt className="text-xs uppercase tracking-wider text-gray-500">Receipt</dt>
          <dd className="mt-1 text-white">{data.adl.extensions?.receipts?.refs?.[0]?.format ?? ""}, signed by the provider</dd>
        </div>
      </dl>
      <details className="rounded-lg border border-white/10 bg-white/5">
        <summary className="cursor-pointer px-4 py-2 text-sm text-gray-300">Show the ADL document</summary>
        <pre className="max-h-96 overflow-auto px-4 pb-4 text-xs leading-relaxed text-gray-300">{yaml}</pre>
      </details>
      <a href={href} download={`${wallet}.adl.yaml`} className="inline-block text-sm text-indigo-300 hover:text-white">
        Download adl.yaml
      </a>
    </Card>
  )
}
