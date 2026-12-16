/**
 * The Wintty hosted Windows notification observer.
 *
 * The hosted Windows arm cannot install the Linux D-Bus Notify recorder: Wintty raises toasts through
 * WinAppSDK's AppNotificationManager, which has no externally ownable service to bind. Wintty's opt-in test
 * seam therefore records what its real toast sink accepted (title/body/surface after a successful
 * AppNotificationManager.Show, or the failure reason) and exposes it through notification-info /
 * notification-log / notification-control.
 *
 * One fixture:
 * - proves the app and this collector name the same WINTTY_TEST_SEAM channel (SHA-256 digest compared locally,
 *   never published);
 * - sends an independent control through the app's real toast path and requires the seam log to show its id;
 * - launches a child in the terminal-inherited environment to send a terminal-side control through the seam;
 * - polls the seam log while the probe writes the target OSC and reads later entries synchronously the way
 *   the probe's NotificationFixture contract expects.
 */
import { spawn } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import type { TermProbeSource } from "@terminfo/probe-defs"
import { qualifyNotificationDefaults } from "./notification-defaults.ts"
import type { SeamInputMechanism, SeamNotificationLog } from "./windows-seam-input.ts"

type NotificationFixture = Parameters<Parameters<NonNullable<TermProbeSource["withNotificationObserver"]>>[0]>[0]

export const WINDOWS_NOTIFICATION_RECORD_PATH = "wintty-seam:notification-log"
export const WINDOWS_NOTIFICATION_DEADLINE_MS = 1000
export const WINDOWS_NOTIFICATION_POLL_MS = 15
const WINTTY_SEAM_TOKEN = /^[0-9a-f]{32}$/u

export interface TerminalSideControlRequest {
  readonly token: string
  readonly environment: NodeJS.ProcessEnv
  readonly nonce: string
  readonly timeoutMs: number
}

export type RunTerminalSideControl = (input: TerminalSideControlRequest) => Promise<{ readonly id: number }>

export interface WindowsNotificationObserverOptions {
  readonly seam: SeamInputMechanism
  readonly token: string
  readonly launchLine?: string
  readonly deadlineMs?: number
  readonly pollMs?: number
  /** The terminal-inherited environment. Defaults to this collector's own; tests inject a fixed map. */
  readonly environment?: NodeJS.ProcessEnv
  /** Test seam for the terminal-side child process; production spawns a child with the environment above. */
  readonly runTerminalSideControl?: RunTerminalSideControl
}

export interface SeamNotificationObserver {
  readonly fixture: NotificationFixture
  close(): Promise<void>
}

export type SeamNotificationObserverFactory = () => Promise<SeamNotificationObserver>

interface ObservedNotification {
  readonly id: number
  readonly appName: string
  readonly summary: string
  readonly body: string
}

interface ObservedProblem {
  readonly id: number
  readonly reason: string
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function sameTokenDigest(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex")
}

function positiveNumber(value: number | undefined, fallback: number, label: string): number {
  const resolved = value ?? fallback
  if (!Number.isFinite(resolved) || resolved <= 0) {
    throw new Error(`Windows notification observer ${label} must be a positive number; received ${String(resolved)}`)
  }
  return resolved
}

async function defaultRunTerminalSideControl(input: TerminalSideControlRequest): Promise<{ readonly id: number }> {
  const script = [
    'const net = require("node:net");',
    'const token = process.env.WINTTY_TEST_SEAM || "";',
    'if (!/^[0-9a-f]{32}$/.test(token)) { process.stderr.write("WINTTY_TEST_SEAM is missing or malformed\\n"); process.exit(2); }',
    `const body = ${JSON.stringify(input.nonce)};`,
    `const pipe = ${JSON.stringify("\\\\.\\pipe\\wintty-test-seam-")} + token;`,
    "function connect() {",
    "  const socket = net.createConnection(pipe);",
    '  let state = "connecting";',
    '  let buffer = "";',
    '  socket.setEncoding("utf8");',
    '  socket.on("connect", () => {',
    '    state = "sent";',
    '    socket.write(JSON.stringify({ op: "notification-control", title: "terminfo-terminal-control", body }) + "\\n");',
    "  });",
    '  socket.on("data", (chunk) => {',
    "    buffer += chunk;",
    '    const end = buffer.indexOf("\\n");',
    "    if (end < 0) return;",
    "    let reply;",
    '    try { reply = JSON.parse(buffer.slice(0, end)); } catch { process.stderr.write("bad seam reply\\n"); process.exit(4); }',
    '    if (reply.ok !== true || typeof reply.id !== "number") { process.stderr.write(String(reply.error || "notification-control refused") + "\\n"); process.exit(3); }',
    '    state = "replied";',
    "    socket.end();",
    "    process.stdout.write(String(reply.id), () => process.exit(0));",
    "  });",
    '  socket.on("error", (error) => {',
    "    socket.destroy();",
    '    if (state === "connecting") { setTimeout(connect, 25); return; }',
    '    if (state === "replied") return;',
    '    process.stderr.write(error.message + "\\n"); process.exit(5);',
    "  });",
    "}",
    "connect();",
  ].join("\n")
  return await new Promise<{ readonly id: number }>((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", script], {
      env: input.environment,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    })
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk
    })
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk
    })
    let timer: ReturnType<typeof setTimeout> | undefined
    let settled = false
    const finish = (error: Error | undefined) => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      if (error !== undefined) {
        reject(error)
        return
      }
      const id = Number(stdout.trim())
      if (!Number.isSafeInteger(id) || id < 1) {
        reject(new Error(`terminal-side control returned no notification id: ${JSON.stringify(stdout)}`))
        return
      }
      resolve({ id })
    }
    timer = setTimeout(() => {
      child.kill()
      finish(new Error(`terminal-side control timed out after ${String(input.timeoutMs)}ms`))
    }, input.timeoutMs)
    child.on("error", (error) => finish(error))
    child.on("exit", (code, signal) => {
      if (code !== 0) {
        finish(
          new Error(`terminal-side control exited ${code === null ? String(signal) : String(code)}: ${stderr.trim()}`),
        )
        return
      }
      finish(undefined)
    })
  })
}

/** Build one notification fixture from the Wintty seam; throws if the channel or its control is unproven. */
export async function createSeamNotificationObserver(
  options: WindowsNotificationObserverOptions,
): Promise<SeamNotificationObserver> {
  const { seam, token } = options
  const environment = options.environment ?? process.env
  if (!WINTTY_SEAM_TOKEN.test(token)) {
    throw new Error("Wintty notification observer needs a 32-character hex WINTTY_TEST_SEAM token")
  }
  if (environment.WINTTY_TEST_SEAM !== token) {
    throw new Error(
      "Wintty notification observer: the terminal environment does not carry the WINTTY_TEST_SEAM token this channel uses",
    )
  }
  const deadlineMs = positiveNumber(options.deadlineMs, WINDOWS_NOTIFICATION_DEADLINE_MS, "deadlineMs")
  const pollMs = positiveNumber(options.pollMs, WINDOWS_NOTIFICATION_POLL_MS, "pollMs")
  const info = await seam.readNotificationInfo()
  const expectedDigest = sameTokenDigest(token)
  if (info.tokenDigest !== expectedDigest) {
    throw new Error(
      "Wintty notification observer: the app seam's channel digest differs from the terminal environment's WINTTY_TEST_SEAM token",
    )
  }
  const terminalBus = {
    state: "same" as const,
    reason:
      "The collector environment inherited from the verified terminal launch and the Wintty seam name the same WINTTY_TEST_SEAM notification channel (SHA-256 digest compared)",
  }
  const profile = qualifyNotificationDefaults(
    options.launchLine === undefined ? {} : { launchLine: options.launchLine },
  )

  let lastId = 0
  const observedEntries: ObservedNotification[] = []
  const observedProblems: ObservedProblem[] = []
  let pollError: string | undefined
  const apply = (log: SeamNotificationLog) => {
    if (log.lastId < lastId) {
      throw new Error(
        `Wintty notification log moved backwards: lastId ${String(log.lastId)} is below ${String(lastId)}`,
      )
    }
    for (const entry of log.entries) {
      observedEntries.push({ id: entry.id, appName: "Wintty", summary: entry.title, body: entry.body })
    }
    for (const problem of log.problems) {
      observedProblems.push({ id: problem.id, reason: problem.reason })
    }
    lastId = log.lastId
  }
  const sync = async () => {
    apply(await seam.readNotificationLog(lastId))
  }
  const waitObserved = async (predicate: () => boolean, timeoutMs: number): Promise<boolean> => {
    const startedAt = Date.now()
    let lastError: unknown
    for (;;) {
      try {
        await sync()
        lastError = undefined
      } catch (error) {
        lastError = error
      }
      if (predicate()) return true
      const remaining = timeoutMs - (Date.now() - startedAt)
      if (remaining <= 0) {
        if (lastError !== undefined) throw lastError
        return false
      }
      await sleep(Math.min(25, Math.max(1, remaining)))
    }
  }

  const controlNonce = `terminfo-notify-control-${randomBytes(12).toString("hex")}`
  let controlId: number
  try {
    controlId = await seam.sendNotificationControl({
      title: "terminfo-control",
      body: controlNonce,
      surfaceKey: "seam:control",
    })
  } catch (error) {
    throw new Error(
      `Wintty notification control notification failed: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (
    !(await waitObserved(
      () => observedEntries.some((entry) => entry.id === controlId && entry.body === controlNonce),
      deadlineMs,
    ))
  ) {
    throw new Error(
      `Wintty notification control notification ${controlNonce} (id ${String(controlId)}) was not recorded by the seam observer`,
    )
  }

  let terminalSideControl: { readonly nonce: string; readonly id: number; readonly latencyMs: number } | undefined
  let terminalSideControlRefusal: string | undefined
  const terminalNonce = `terminfo-notify-terminal-control-${randomBytes(12).toString("hex")}`
  const runTerminalSideControl = options.runTerminalSideControl ?? defaultRunTerminalSideControl
  const terminalStartedAt = Date.now()
  try {
    await seam.yieldConnection?.()
    const result = await runTerminalSideControl({
      token,
      environment,
      nonce: terminalNonce,
      timeoutMs: Math.max(deadlineMs, 5000),
    })
    if (!Number.isSafeInteger(result.id) || result.id < 1) {
      throw new Error(`terminal-side control returned invalid notification id ${String(result.id)}`)
    }
    if (
      !(await waitObserved(
        () => observedEntries.some((entry) => entry.id === result.id && entry.body === terminalNonce),
        deadlineMs,
      ))
    ) {
      throw new Error(
        `terminal-side control notification ${terminalNonce} (id ${String(result.id)}) was not recorded by the seam observer`,
      )
    }
    terminalSideControl = {
      nonce: terminalNonce,
      id: result.id,
      latencyMs: Math.max(0, Date.now() - terminalStartedAt),
    }
  } catch (error) {
    terminalSideControlRefusal = error instanceof Error ? error.message : String(error)
  }

  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let inFlight: Promise<void> | undefined
  const schedule = () => {
    if (stopped) return
    timer = setTimeout(() => {
      if (stopped) return
      inFlight = sync()
        .catch((error) => {
          pollError ??= error instanceof Error ? error.message : String(error)
        })
        .finally(() => {
          inFlight = undefined
          if (!stopped) schedule()
        })
      ;(timer as { unref?: () => void } | undefined)?.unref?.()
    }, pollMs)
    ;(timer as { unref?: () => void } | undefined)?.unref?.()
  }
  schedule()

  const fixture: NotificationFixture = {
    control: { nonce: controlNonce, id: controlId },
    recordPath: WINDOWS_NOTIFICATION_RECORD_PATH,
    deadlineMs,
    terminalBus,
    ...(terminalSideControl !== undefined
      ? { terminalSideControl }
      : {
          terminalSideControlRefusal: terminalSideControlRefusal ?? "The terminal-side control was not attempted",
        }),
    profile,
    cursor: () => lastId,
    readSince(cursor) {
      const entries = observedEntries
        .filter((entry) => entry.id > cursor)
        .map((entry) => ({ id: entry.id, appName: entry.appName, summary: entry.summary, body: entry.body }))
      const problems = observedProblems
        .filter((problem) => problem.id > cursor)
        .map((problem) => `notification ${String(problem.id)} failed: ${problem.reason}`)
      if (pollError !== undefined) problems.push(`notification observer poll failed: ${pollError}`)
      return { entries, problems }
    },
  }
  return {
    fixture,
    async close() {
      stopped = true
      if (timer !== undefined) clearTimeout(timer)
      if (inFlight !== undefined) await inFlight.catch(() => undefined)
    },
  }
}
