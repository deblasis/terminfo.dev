/**
 * consoleHostHold: who answered a Windows query reply.
 *
 * A Wintty run answered the kitty keyboard flag query and OSC 7501 correctly
 * (run 51853303771), and each row was recorded as "answered by the Windows
 * console host", because the sentinel is sent AFTER those two queries (a DA1 in
 * front breaks their parsers), the terminal answers first, and the host's DA1
 * answer follows: reply = terminal answer + DA1. replySource read a DA1 answer
 * not at byte 0 as the host's.
 */
import { expect, it } from "vitest"
import { initializeRunDraft } from "@terminfo/probe-defs"
import { finalizeCollectedDraft } from "./capture-writer.ts"

const attempt = { scope: "probe" as const, startedAt: "2026-12-26T00:00:00.000Z" }
const DA1 = "\u001b[?62;4;22;52c"

function finalized(featureId: string, trace: unknown) {
  const draft = initializeRunDraft({
    runId: "console-host-attribution",
    sourceRevision: "1".repeat(40),
    manifest: {
      schemaVersion: 4,
      probeHash: "attribution-suite",
      adapterVersion: "3",
      catalogIds: [featureId],
      probes: { term: [featureId], lib: [], mux: [] },
    },
    source: { kind: "live" },
    intendedSubject: { kind: "term", id: "wintty" },
  })
  draft.subject = {
    kind: "term",
    id: "wintty",
    version: "1.0.0",
    os: "windows",
    osVersion: null,
    outerTerminal: null,
    mux: null,
    config: null,
    permissions: null,
  }
  draft.identity = "unverified"
  draft.measuredAt = attempt.startedAt
  draft.origin = { kind: "collector" } as Parameters<typeof finalizeCollectedDraft>[0]["origin"]
  draft.results = [
    {
      featureId,
      status: "supported",
      attempt,
      reason: "the criterion passed",
      assertionType: "query_reply",
      rawReplyRef: featureId,
      tests: [{ id: "criterion", status: "supported", attempt, reason: "the criterion passed" }],
    },
  ] as unknown as Parameters<typeof finalizeCollectedDraft>[0]["results"]
  draft.rawReplies[featureId] = JSON.stringify(trace)
  return finalizeCollectedDraft(draft).results[0]!
}

it("credits a sentinel-last reply to the terminal when its own pattern matched before the host's DA1", () => {
  // Measured on Wintty (run 51853303771): ESC[?u then the DA1 sentinel, reply
  // ESC[?0u (the terminal's flags) then the host's DA1.
  const result = finalized("extensions.kitty-keyboard", {
    queries: [
      {
        sequence: "\u001b[?u\u001b[c",
        raw: `\u001b[?0u${DA1}`,
        match: ["\u001b[?0u", "0"],
      },
    ],
  })
  expect(result.status).toBe("supported")
  expect(result.reason).not.toMatch(/console host/)
  expect(result.tests.some((test) => test.id === "console-host")).toBe(false)
})

it("credits OSC 7501 the same way: its spec requires the reply before the DA1", () => {
  const payload = "\u001b]7501;?:states=idle,working,done\u001b\\"
  const result = finalized("extensions.osc7501-query", {
    queries: [
      {
        sequence: "\u001b]7501;?\u001b\\\u001b[c",
        raw: `${payload}${DA1}`,
        match: [payload, "states=idle,working,done"],
      },
    ],
  })
  expect(result.status).toBe("supported")
  expect(result.tests.some((test) => test.id === "console-host")).toBe(false)
})

it("still holds a sentinel-last reply whose own pattern did not match", () => {
  // No match: the bytes before the host's DA1 are not the query's answer, so
  // the row is not credited from them.
  const result = finalized("extensions.kitty-keyboard", {
    queries: [{ sequence: "\u001b[?u\u001b[c", raw: `\u001b[?0u${DA1}`, match: null }],
  })
  expect(result.status).toBe("probe-todo")
  expect(result.reason).toMatch(/answered by the Windows console host/)
})

it("keeps a bare host DA1 after the query as the host swallowing it", () => {
  const result = finalized("extensions.kitty-keyboard", {
    queries: [{ sequence: "\u001b[?u\u001b[c", raw: DA1, match: null }],
  })
  expect(result.status).toBe("probe-todo")
  expect(result.reason).toMatch(/no reply after the console host's DA1/)
})

it("credits a sentinel-first reply whose DA1 comes first and the answer follows", () => {
  const result = finalized("input.csi-u", {
    queries: [{ sequence: `\u001b[c\u001b[?u`, raw: `${DA1}\u001b[?0u`, match: ["\u001b[?0u", "0"] }],
  })
  expect(result.status).toBe("supported")
  expect(result.tests.some((test) => test.id === "console-host")).toBe(false)
})

it("leaves a query sent with no sentinel non-terminal (a bare DA1 query is the host's)", () => {
  const result = finalized("device.primary-da", {
    queries: [{ sequence: "\u001b[c", raw: DA1, match: null }],
  })
  expect(result.status).toBe("probe-todo")
  expect(result.reason).toMatch(/answered by the Windows console host/)
})
