/**
 * @consumer packages/terminfo.dev/src/capture-writer.ts finalizeCollectedDraft, every collector's shared writer.
 * Requirement (#45556, @cpo/term via @chief 8fea5f58): on Windows, the console sits between the probe and the terminal
 *   and can answer, swallow or redraw a command itself, so any result it could have caused reads To do (probe-todo) —
 *   whatever the result's status and whether it came from a query reply or the screen. conhost.exe is the console host
 *   itself, so its own results are not held.
 * @failure a Windows result read from the screen, or an Untestable result, keeps its status though the console host could
 *   have caused it (WezTerm 20240203-110809 read Unsupported for mode 1047 on Windows, Supported on macOS). A reply a
 *   terminal wrote before the console host's DA1 stays To do on the queries the host forwards (kitty keyboard flags,
 *   OSC 7501), or is released on the queries the host can answer itself (DSR, DA, DECRQM, DECRQSS, OSC colour).
 * @level unit (the writer's own hold; no terminal, no run files)
 * @testonly none
 */
import type { CapturedRunDraft, ProbeResult } from "@terminfo/probe-defs"
import { expect, test } from "vitest"
import { finalizeCollectedDraft } from "./capture-writer.ts"
import { consoleHostFromTable } from "./windows-console-cells.ts"

const declaredUntestable = {
  status: "untestable",
  criterionBranch: "headless-observable-review",
  tests: [
    {
      id: "declared-untestable",
      status: "untestable",
      attempt: { scope: "none" },
      reason: "no reader in this embedding",
    },
  ],
} satisfies Partial<ProbeResult>
const unsupported = {
  status: "unsupported",
  tests: [{ id: "reply", status: "unsupported", attempt: { scope: "none" } }],
} satisfies Partial<ProbeResult>
const supported = {
  status: "supported",
  tests: [{ id: "reply", status: "supported", attempt: { scope: "none" } }],
} satisfies Partial<ProbeResult>

function draft(
  id: string,
  os: string,
  result: Partial<ProbeResult>,
  rawReplies: Record<string, string> = {},
  kind: "term" | "mux" = "term",
): CapturedRunDraft {
  return {
    schemaVersion: 4,
    source: { kind: "live" },
    runId: "45556-hold",
    suiteId: "45556",
    probeHash: "45556",
    sourceRevision: "0".repeat(40),
    intendedSubject: { kind, id },
    subject: {
      kind,
      id,
      version: "1",
      os,
      osVersion: null,
      outerTerminal: null,
      mux: null,
      config: null,
      permissions: null,
    },
    identity: "verified",
    measuredAt: "2026-12-16T20:00:00.000Z",
    origin: { kind: "collector" },
    rawReplies,
    assertions: [],
    screenshotRefs: [],
    results: [
      {
        featureId: "extensions.osc666-termprop",
        attempt: { scope: "none" },
        status: "probe-todo",
        tests: [],
        ...result,
      },
    ],
  }
}
const settled = (run: CapturedRunDraft) => finalizeCollectedDraft(run).results[0]!

test("a declared Untestable read from the screen becomes To do on Windows", () => {
  const result = settled(
    draft(
      "wezterm",
      "windows",
      { ...declaredUntestable, assertionType: "screenshot" },
      {
        "collector.terminalOwnership": JSON.stringify({
          windowsHosted: { consoleHost: { image: "OpenConsole.exe" } },
        }),
      },
    ),
  )
  expect(result.status).toBe("probe-todo")
  // One sentence true of every console version, the 1.22 pass-through layer included.
  expect(result.reason).toBe(
    "This run doesn't show that the Windows console host OpenConsole.exe passed the commands on unchanged, so the result can't be pinned to the terminal.",
  )
})

test.each(["term", "mux"] as const)("the backend-only reset method stays Untestable in a Windows %s", (kind) => {
  const reason = "Untestable (no way): reset.method is a method of the Termless backend"
  const run = draft(
    "fixture",
    "windows",
    {
      ...declaredUntestable,
      featureId: "reset.method",
      tests: [{ ...declaredUntestable.tests[0]!, reason }],
    },
    {},
    kind,
  )
  expect(settled(run)).toMatchObject({ status: "untestable", reason })
  expect(settled(run).tests).toEqual(run.results[0]!.tests)
})

test("an Unsupported read from the screen becomes To do on Windows", () => {
  const result = settled(draft("wezterm", "windows", { ...unsupported, assertionType: "screenshot" }))
  expect(result.status).toBe("probe-todo")
})

test.each(["term", "mux"] as const)("Windows %s screenshots leave a Supported text style To do", (kind) => {
  const result = settled(
    draft("fixture", "windows", { ...supported, featureId: "sgr.faint", assertionType: "screenshot" }, {}, kind),
  )
  expect(result.status).toBe("probe-todo")
  expect(result.tests).toContainEqual(supported.tests[0])
})

test("an Untestable query result with no stored reply becomes To do on Windows", () => {
  const result = settled(draft("alacritty", "windows", { ...declaredUntestable, assertionType: "query_reply" }))
  expect(result.status).toBe("probe-todo")
})

test("a query record without query observations cannot support a Windows result", () => {
  const run = draft(
    "wezterm",
    "windows",
    { ...supported, assertionType: "query_reply", rawReplyRef: "r1" },
    { r1: JSON.stringify({ queries: [] }) },
  )
  expect(settled(run).status).toBe("probe-todo")
})

test("a fresh capture that cites a missing Windows query reply fails", () => {
  const run = draft("wezterm", "windows", { ...supported, assertionType: "query_reply", rawReplyRef: "lost" })
  expect(() => finalizeCollectedDraft(run)).toThrow("cites raw reply lost, which the run lacks")
})

test("the console host's own results and other systems keep their status", () => {
  expect(settled(draft("conhost", "windows", { ...declaredUntestable, assertionType: "screenshot" })).status).toBe(
    "untestable",
  )
  expect(settled(draft("wezterm", "macos", { ...declaredUntestable, assertionType: "screenshot" })).status).toBe(
    "untestable",
  )
})

test("a console host under the shell is named when the terminal has no direct host child", () => {
  const table = [
    { pid: 100, ppid: 1, comm: "mintty.exe" },
    { pid: 101, ppid: 100, comm: "bash.exe" },
    { pid: 102, ppid: 101, comm: "conhost.exe" },
  ]
  expect(consoleHostFromTable(100, table)).toEqual({
    status: "named",
    host: { image: "conhost.exe", pid: 102, ppid: 101 },
  })
})

test.each([
  [supported, "supported"],
  [unsupported, "probe-todo"],
] as const)("a reply after DA1 with initial status $status settles as %s on Windows", (observed, expected) => {
  const stored = JSON.stringify({ queries: [{ sequence: "\u001b[?1047$p\u001b[c", raw: "\u001b[?62;cX" }] })
  const result = settled(
    draft("wezterm", "windows", { ...observed, assertionType: "query_reply", rawReplyRef: "r1" }, { r1: stored }),
  )
  expect(result.status).toBe(expected)
})

// The query goes out first and the DA1 sentinel after it, so a terminal that answers writes its
// reply before the console host's DA1. Measured on Windows: ESC[?u answered ESC[?0u and OSC
// 7501 answered its payload, each followed by the host's DA1, and both rows read "answered by
// the Windows console host" though the criterion had matched. The console host does not answer
// either query: in the conhost run it sends only its DA1 for both.
test.each([
  ["extensions.kitty-keyboard", "\u001b[?u\u001b[c", "\u001b[?0u", ["\u001b[?0u", "0"]],
  [
    "extensions.osc7501-query",
    "\u001b]7501;?\u001b\\\u001b[c",
    "\u001b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\u001b\\",
    [
      "\u001b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\u001b\\",
      "states=idle,working,done,blocked,error:kinds=permission,question,auth",
    ],
  ],
] as const)(
  "a $0 reply that matched its own pattern before the host's DA1 stays Supported on Windows",
  (featureId, sequence, answer, match) => {
    const stored = JSON.stringify({ queries: [{ sequence, raw: `${answer}\u001b[?62;4;22;52c`, match }] })
    const result = settled(
      draft(
        "wintty",
        "windows",
        { ...supported, featureId, assertionType: "query_reply", rawReplyRef: "r1" },
        { r1: stored },
      ),
    )
    expect(result.status).toBe("supported")
  },
)

test("bytes before the host's DA1 that did not match the query's pattern are still the host's", () => {
  const stored = JSON.stringify({
    queries: [{ sequence: "\u001b[?u\u001b[c", raw: "\u001b[?0u\u001b[?62;4;22;52c", match: null }],
  })
  const result = settled(
    draft(
      "wintty",
      "windows",
      { ...supported, featureId: "extensions.kitty-keyboard", assertionType: "query_reply", rawReplyRef: "r1" },
      { r1: stored },
    ),
  )
  expect(result.status).toBe("probe-todo")
  expect(result.reason).toBe(
    "answered by the Windows console host (console host binary not recorded), not measured on the terminal",
  )
})

test("a matched reply before the host's DA1 does not release an Unsupported row on Windows", () => {
  const stored = JSON.stringify({
    queries: [{ sequence: "\u001b[?u\u001b[c", raw: "\u001b[?0u\u001b[?62;4;22;52c", match: ["\u001b[?0u", "0"] }],
  })
  const result = settled(
    draft(
      "wintty",
      "windows",
      { ...unsupported, featureId: "extensions.kitty-keyboard", assertionType: "query_reply", rawReplyRef: "r1" },
      { r1: stored },
    ),
  )
  expect(result.status).toBe("probe-todo")
  expect(result.reason).toBe(
    "the terminal replied, but the Windows console host can still filter the feature's commands or response",
  )
})

// The console host answers these queries itself, with a pattern-matching reply before its own
// DA1: the conhost run records ESC[5n -> ESC[0n, ESC[>c -> ESC[>0;10;1c and more. A reply before
// the DA1 to them is not evidence of the terminal, whatever the pattern says.
test.each([
  ["device.status-report", "\u001b[5n\u001b[c", "\u001b[0n\u001b[?61;1;6;7c", ["\u001b[0n"]],
  ["device.secondary-da", "\u001b[>c\u001b[c", "\u001b[>0;10;1c\u001b[?61;1;6;7c", ["\u001b[>0;10;1c"]],
] as const)("a $0 reply the console host answers itself stays held on Windows", (featureId, sequence, raw, match) => {
  const stored = JSON.stringify({ queries: [{ sequence, raw, match }] })
  const result = settled(
    draft(
      "wezterm",
      "windows",
      { ...supported, featureId, assertionType: "query_reply", rawReplyRef: "r1" },
      { r1: stored },
    ),
  )
  expect(result.status).toBe("probe-todo")
  expect(result.reason).toBe(
    "answered by the Windows console host (console host binary not recorded), not measured on the terminal",
  )
})

test("an empty match list is not a matched reply on Windows", () => {
  const stored = JSON.stringify({
    queries: [{ sequence: "\u001b[?u\u001b[c", raw: "\u001b[?0u\u001b[?62;4;22;52c", match: [] }],
  })
  const result = settled(
    draft(
      "wintty",
      "windows",
      { ...supported, featureId: "extensions.kitty-keyboard", assertionType: "query_reply", rawReplyRef: "r1" },
      { r1: stored },
    ),
  )
  expect(result.status).toBe("probe-todo")
  expect(result.reason).toBe(
    "answered by the Windows console host (console host binary not recorded), not measured on the terminal",
  )
})

test("a match that is not in the bytes before the host's DA1 is not credited on Windows", () => {
  const stored = JSON.stringify({
    queries: [{ sequence: "\u001b[?u\u001b[c", raw: "X\u001b[?62;4;22;52c", match: ["Y"] }],
  })
  const result = settled(
    draft(
      "wintty",
      "windows",
      { ...supported, featureId: "extensions.kitty-keyboard", assertionType: "query_reply", rawReplyRef: "r1" },
      { r1: stored },
    ),
  )
  expect(result.status).toBe("probe-todo")
  expect(result.reason).toBe(
    "answered by the Windows console host (console host binary not recorded), not measured on the terminal",
  )
})
