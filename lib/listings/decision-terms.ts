/**
 * What a listing page says about a provider priced per decision (ADL v0.3
 * `outputUnit.unit: "decision"`): the price of 1,000 decisions and the answers
 * its document says it gives. Pure, so the page does not load the validator.
 */

/** A decimal amount times 1,000, exact: the point moves three places. */
export function timesThousand(amount: string): string | undefined {
  const m = /^([0-9]+)(?:\.([0-9]+))?$/.exec(amount)
  if (!m) return undefined
  const fraction = (m[2] ?? "").padEnd(3, "0")
  const whole = (m[1] + fraction.slice(0, 3)).replace(/^0+(?=[0-9])/, "")
  const rest = fraction.slice(3).replace(/0+$/, "")
  return rest ? `${whole}.${rest}` : whole
}

/**
 * The answers a decision provider's ADL says it gives, in words: its required
 * output check (`decision-answer-shape`) holds the JSON Schema of an answer.
 * Undefined when the document states none.
 */
export function allowedAnswers(gates: { id?: string; type?: string; required?: boolean; evidence?: { schema?: unknown } }[] | undefined): string | undefined {
  const gate = gates?.find((g) => g.type === "output-check" && g.required === true && g.id === "decision-answer-shape")
  const schema = gate?.evidence?.schema as { properties?: { answer?: { enum?: unknown[]; type?: string; minimum?: number; maximum?: number } } } | undefined
  if (!schema || typeof schema !== "object") return undefined
  const answer = schema.properties?.answer
  if (Array.isArray(answer?.enum) && answer.enum.length > 0) return answer.enum.map((label) => String(label).slice(0, 64)).slice(0, 32).join(", ")
  if (answer?.type === "boolean") return "true or false"
  if (answer?.type === "number" && typeof answer.minimum === "number" && typeof answer.maximum === "number") return `A number from ${answer.minimum} to ${answer.maximum}`
  return "A fixed JSON shape (see the document)"
}
