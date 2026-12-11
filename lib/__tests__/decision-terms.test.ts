import { allowedAnswers, timesThousand } from "@/lib/listings/decision-terms";

describe("decision provider listing terms (RAP-TUT-DECISION-S6)", () => {
  it("prices 1,000 decisions exactly", () => {
    expect(timesThousand("0.0002")).toBe("0.2");
    expect(timesThousand("0.000001")).toBe("0.001");
    expect(timesThousand("1")).toBe("1000");
    expect(timesThousand("0.0125")).toBe("12.5");
    expect(timesThousand("12.3456")).toBe("12345.6");
    expect(timesThousand("abc")).toBeUndefined();
  });

  const gate = (answer: unknown, extra: Record<string, unknown> = {}) => [
    { id: "inference-receipt-required", type: "receipt-check", required: true, evidence: { schema: {} } },
    { id: "decision-answer-shape", type: "output-check", required: true, evidence: { schema: { type: "object", properties: { answer } } }, ...extra },
  ];

  it("reads the allowed answers from the document's output check", () => {
    expect(allowedAnswers(gate({ enum: ["spam", "not_spam"] }))).toBe("spam, not_spam");
    expect(allowedAnswers(gate({ type: "boolean" }))).toBe("true or false");
    expect(allowedAnswers(gate({ type: "number", minimum: 0, maximum: 1 }))).toBe("A number from 0 to 1");
    expect(allowedAnswers(gate(undefined))).toBe("A fixed JSON shape (see the document)");
  });

  it("says nothing when the document states no answers", () => {
    expect(allowedAnswers(undefined)).toBeUndefined();
    expect(allowedAnswers([])).toBeUndefined();
    expect(allowedAnswers(gate({ enum: ["a", "b"] }, { required: false }))).toBeUndefined();
    expect(allowedAnswers(gate({ enum: ["a", "b"] }, { id: "something-else" }))).toBeUndefined();
  });

  it("bounds what a hostile document can put on the page", () => {
    const many = Array.from({ length: 100 }, (_, n) => `label-${n}-${"x".repeat(200)}`);
    const shown = allowedAnswers(gate({ enum: many }))!;
    expect(shown.split(", ")).toHaveLength(32);
    expect(shown.split(", ")[0]).toHaveLength(64);
  });
});
