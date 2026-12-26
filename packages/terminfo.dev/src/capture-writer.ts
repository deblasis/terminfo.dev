/** Shared immutable capture finalization and persistence for every collector. */
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import {
  finalizeProbeResult,
  relativizeHostPathsInPlace,
  type CapturedRunDraft,
  type AssertionType,
  type ProbeSubject,
} from "@terminfo/probe-defs"

const DA1_QUERY = "\u001b[c"
const DA1_REPLY = /\u001b\[\?[0-9;]*c/u

function replySource(sequence: string, reply: string, matched = false): "host" | "terminal" | "none" {
  // The sentinel may be sent after the query (the historical order) or before it: the trace records
  // the bytes actually written, so which end carries DA1 depends on that choice. Either way, a DA1
  // answer at byte 0 with the query's reply after it is the terminal's reply.
  //
  // The kitty keyboard flag query and OSC 7501 keep the sentinel after (sentinelFirstAllowed):
  // a DA1 in front breaks their parsers, and OSC 7501's spec puts its reply before the DA1. The
  // terminal answers first and the host's DA1 follows, so the reply is terminal answer + DA1.
  // A DA1 answer after other bytes in that order is credited to the terminal when the query's own
  // pattern matched (match): measured on Wintty, run 51853303771, ESC[?u ESC[c answered
  // ESC[?0u ESC[?62;4;22;52c and OSC 7501 answered its payload then the same DA1. Without a
  // match those bytes are not the query's answer and the row stays the host's.
  const carriesSentinel =
    sequence !== DA1_QUERY && (sequence.endsWith(DA1_QUERY) || sequence.startsWith(DA1_QUERY))
  const da1 = carriesSentinel ? DA1_REPLY.exec(reply) : null
  if (da1 === null) return reply === "" ? "none" : "host"
  if (da1.index > 0) return matched && sequence.endsWith(DA1_QUERY) ? "terminal" : "host"
  return da1.index + da1[0].length < reply.length ? "terminal" : "none"
}

/** The `queries` array of a JSON query trace, if the text is one. */
function queriesFromJson(text: string | undefined): unknown {
  if (text === undefined || !text.startsWith("{")) return undefined
  const parsed: unknown = JSON.parse(text)
  if (parsed === null || typeof parsed !== "object" || !("queries" in parsed)) return undefined
  return parsed.queries
}

/** The console host a reason names: a text read's recorded host, else the ownership receipt's image. */
function consoleHostBinary(run: CapturedRunDraft): string {
  const hosts = new Set(
    run.results.flatMap((cell) =>
      cell.host ? [`${cell.host.image} ${cell.host.executableSha256.slice(0, "sha256:".length + 12)}`] : [],
    ),
  )
  if (hosts.size > 1) throw new Error(`Run ${run.runId} names ${hosts.size} console hosts; one run has one`)
  const [host] = hosts
  if (host !== undefined) return host
  const receipt = run.rawReplies["collector.terminalOwnership"]
  const ownership = receipt === undefined ? undefined : (JSON.parse(receipt) as Record<string, unknown>)
  // The hosted arm records its host under windowsHosted and the owned arm under windowsOwned; both
  // name the program whose buffer a cell read returns.
  const windowsOwnership = (ownership && (ownership.windowsHosted ?? ownership.windowsOwned)) as
    | { consoleHost?: { image?: unknown } }
    | undefined
  const image = windowsOwnership?.consoleHost?.image
  return typeof image === "string" && image !== "" ? image : "(console host binary not recorded)"
}

function consoleHostHold(
  run: CapturedRunDraft,
  cell: { featureId: string; assertionType?: AssertionType; rawReplyRef?: string },
  status: string,
): string | undefined {
  if (run.subject.kind !== "term" || run.subject.os?.toLowerCase() !== "windows") return undefined
  // #39518: conhost.exe IS the Windows console host, so its own query replies are the terminal's replies.
  if (run.subject.id.toLowerCase() === "conhost") return undefined
  if (status !== "supported" && status !== "unsupported") return undefined
  if (cell.assertionType !== "query_reply" || cell.rawReplyRef === undefined) {
    return undefined
  }
  const stored = run.rawReplies[cell.rawReplyRef]
  if (stored === undefined) {
    throw new Error(`Run ${run.runId}: ${cell.featureId} cites raw reply ${cell.rawReplyRef}, which the run lacks`)
  }
  let queries: unknown
  if (stored.startsWith("{")) {
    queries = queriesFromJson(stored)
    if (!Array.isArray(queries) || queries.length === 0) return undefined
  } else {
    // Some probes keep their query trace beside the reply (device.*: <ref>.trace) instead of
    // inside it; without it the sequence is lost and every reply looks host-answered.
    const traced = queriesFromJson(run.rawReplies[`${cell.rawReplyRef}.trace`])
    if (Array.isArray(traced) && traced.length > 0) queries = traced
  }
  const sources = Array.isArray(queries)
    ? queries.map((query: unknown, index) => {
        const { sequence, raw, match } = (query ?? {}) as { sequence?: unknown; raw?: unknown; match?: unknown }
        if (typeof sequence !== "string" || (raw !== undefined && typeof raw !== "string")) {
          throw new Error(`Run ${run.runId}: ${cell.featureId} query ${index} has no readable sequence and reply`)
        }
        return replySource(sequence, raw ?? "", Array.isArray(match))
      })
    : [replySource("", stored)]
  if (sources.every((source) => source === "terminal")) return undefined
  return sources.includes("host")
    ? `answered by the Windows console host ${consoleHostBinary(run)}, not measured on the terminal`
    : "no reply after the console host's DA1; the host may have swallowed the query"
}

/** Finalize one measured capture with applicable source answers. */
export function finalizeCollectedDraft(
  run: CapturedRunDraft,
  intended?: { kind: ProbeSubject["kind"]; id: string; version: string },
): CapturedRunDraft {
  if (run.schemaVersion !== 4 || !Array.isArray(run.results)) {
    throw new Error("Final writer requires the current schema-4 draft; historical runs are read-only")
  }
  if (run.source?.kind !== "live") {
    throw new Error(`Probe source ${String(run.source?.kind)} has no implementation at this source`)
  }
  if (Object.keys(run.source).length !== 1) {
    throw new Error("Current run writer requires exactly { kind: live }")
  }
  if (!run.subject || !run.identity || !run.measuredAt || !run.origin) {
    throw new Error(`Run ${run.runId} has no complete measured identity`)
  }
  if (intended && run.subject.id !== intended.id && run.subject.id !== "unknown") {
    throw new Error(
      `Measured terminal ${run.subject.id} differs from intended ${intended.id}; refusing to relabel capture`,
    )
  }
  if (intended && run.subject.version !== intended.version && run.subject.version !== "unknown") {
    throw new Error(
      `Measured version ${run.subject.version} differs from intended ${intended.version}; refusing to relabel capture`,
    )
  }
  const captured = globalThis.structuredClone(run)
  if (intended) {
    captured.subject.kind = intended.kind
    captured.intendedSubject = { ...captured.intendedSubject, ...intended }
    captured.rawReplies["collector.intent"] = JSON.stringify(intended)
  }
  captured.results = captured.results.map((result) => {
    const reason = consoleHostHold(captured, result, result.status)
    if (reason === undefined) return result
    return {
      ...result,
      reason,
      tests: [
        ...result.tests.filter((test) => test.id !== "console-host"),
        { id: "console-host", status: "probe-todo" as const, attempt: { scope: "none" as const }, reason },
      ],
    }
  })
  // Probe result statuses come only from what this run observed; a stored source answer never sets one (#32246).
  captured.results = captured.results.map((result) => finalizeProbeResult(result))
  // A recorded reason can carry the collector's own paths: a helper binary, a source file, a keychain. They name
  // the host's folder layout, and on a person's Mac the account, which the committed content/ tree forbids (#30568).
  // Custody replies are rewritten the same way, so parseMuxAttachmentProof/outerLaunchMismatch see the `~`/`.`
  // form they admit and no reply is exempt (#44970). The runner account stays: hosted runners and the Linux
  // measurement container run as `runner`.
  const hostPaths = { paths: 0 }
  relativizeHostPathsInPlace(captured, () => {
    hostPaths.paths++
  })
  if (hostPaths.paths > 0) captured.rawReplies["collector.hostPathsRedacted"] = String(hostPaths.paths)
  return captured
}

/** Preserve one immutable collected run under its measured identity. */
export function saveDaemonProbeRun(
  run: CapturedRunDraft,
  directory: string,
  intended?: { kind: ProbeSubject["kind"]; id: string; version: string },
): string {
  const captured = finalizeCollectedDraft(run, intended)
  for (const value of [
    captured.subject.id,
    captured.subject.version,
    captured.subject.os ?? "unknown",
    captured.runId,
  ]) {
    if (!/^[a-zA-Z0-9._-]+$/.test(value)) throw new Error(`Unsafe capture filename component: ${value}`)
  }
  mkdirSync(directory, { recursive: true })
  const bytes = `${JSON.stringify(captured, null, 2)}\n`
  const file = join(
    directory,
    `${captured.subject.id}-${captured.subject.version}-${captured.subject.os ?? "unknown"}-${captured.runId}.draft.json`,
  )
  writeFileSync(file, bytes, { flag: "wx", mode: 0o600 })
  return file
}
