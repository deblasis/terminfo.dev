/**
 * The fork's in-process test seam as an InputMechanism.
 *
 * Why this and not SendInput: the seam drives the app's REAL input handlers on its UI thread, with
 * nothing focused and no OS input synthesized (windows/Ghostty/Testing/TestSeam.cs). The repo's rule
 * against global input synthesis stands; this is the sanctioned route for an arm that owns the app.
 *
 * Wire: `\\.\pipe\wintty-test-seam-<32-hex token>`, one JSON object per line in, one per line out,
 * `{"ok": true, ...}` or `{"ok": false, "error": "<reason>"}`. Two gates are the app's: the token in
 * WINTTY_TEST_SEAM (a weak spelling gets no seam), and WINTTY_TEST_SEAM_INPUT=1 for the ops that
 * make a live shell act.
 */
import { createConnection } from "node:net"
import type { InputButton, InputMechanism, OwnedFrame } from "./input-fixture.ts"
import { keysymForSeam } from "./windows-input.ts"
import { loadWin32InputOs } from "./windows-user32.ts"

const PIPE_PREFIX = "wintty-test-seam-"
const SESSION_TOKEN = /^[0-9a-f]{32}$/u
/** A missing reply fails the request and disconnects the seam instead of hanging the collector. */
const SEAM_REQUEST_TIMEOUT_MS = 5000
/** The largest reply line the client buffers before treating the stream as disconnected (1 MiB). */
export const SEAM_MAX_REPLY_BYTES = 1024 * 1024

/** A refusal from the seam, or from this client before anything was sent. */
export class SeamInputRefused extends Error {
  override name = "SeamInputRefused"
}

export interface SeamInputOptions {
  /** The app's WINTTY_TEST_SEAM session token. */
  readonly token: string
  /**
   * Injection seam for tests: a connected duplex. Production connects to the named pipe. The
   * signal aborts a connect whose deadline has passed.
   */
  readonly connect?: (path: string, signal?: AbortSignal) => Promise<NodeJS.ReadWriteStream>
  /** Injection seam for tests: the layout's character scan. Production asks user32. */
  readonly keyScan?: (char: string) => { vk: number; shiftState: number } | null
  /** Per-request reply timeout; defaults to SEAM_REQUEST_TIMEOUT_MS. */
  readonly timeoutMs?: number
}

/** The token this run's app was launched with, or undefined when the seam is off. */
export function seamTokenFromEnvironment(env: NodeJS.ProcessEnv): string | undefined {
  const token = env.WINTTY_TEST_SEAM
  if (token === undefined) return undefined
  if (!SESSION_TOKEN.test(token)) {
    throw new SeamInputRefused(
      "WINTTY_TEST_SEAM must be a 32-character hex session token; the app refuses a weaker spelling",
    )
  }
  return token
}

export interface SeamNotificationEntry {
  readonly id: number
  readonly title: string
  readonly body: string
  readonly surfaceKey: string
}

export interface SeamNotificationProblem {
  readonly id: number
  readonly reason: string
}

export interface SeamNotificationLog {
  readonly lastId: number
  readonly entries: readonly SeamNotificationEntry[]
  readonly problems: readonly SeamNotificationProblem[]
}

export interface SeamNotificationInfo {
  readonly tokenDigest: string
}

export interface SeamNotificationControl {
  readonly title: string
  readonly body: string
  readonly surfaceKey?: string
}

export interface SeamInputMechanism extends InputMechanism {
  /** Primary screen row counts from the app's own page list (the scrollback claim). */
  readScreenHistory(): Promise<{ totalLines: number; screenLines: number }>
  /** SHA-256 of the session token the app's seam was launched with, for channel comparison. */
  readNotificationInfo(): Promise<SeamNotificationInfo>
  /** Toast deliveries and failed attempts recorded after `afterId`, with the app's latest id. */
  readNotificationLog(afterId: number): Promise<SeamNotificationLog>
  /** Ask the app's real toast sink for a control notification; returns its recorded entry id. */
  sendNotificationControl(input: SeamNotificationControl): Promise<number>
  /**
   * Drop this client's connection so another process (the terminal-side control child) can take the
   * single-instance seam pipe; the next request reconnects.
   */
  yieldConnection?(): Promise<void>
  /**
   * Arm the app's one-shot clipboard-read grant: the next OSC 52 read prompt is answered Allow (never
   * remembered). Reports whether a grant is pending afterwards.
   */
  clipboardAnswer(): Promise<{ pending: 0 | 1 }>
}

const SHA256_HEX = /^[0-9a-f]{64}$/u

function notificationId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1
}

/** One line in, one line out, strictly one request at a time. */
export function createSeamInputMechanism(options: SeamInputOptions): SeamInputMechanism {
  if (!SESSION_TOKEN.test(options.token)) {
    throw new SeamInputRefused("the seam mechanism needs a 32-character hex session token")
  }
  const path = `\\\\.\\pipe\\${PIPE_PREFIX}${options.token}`
  const timeoutMs = options.timeoutMs ?? SEAM_REQUEST_TIMEOUT_MS
  const redact = (text: string): string => text.replaceAll(options.token, "<token>")
  const connect =
    options.connect ??
    ((pipe: string, signal?: AbortSignal): Promise<NodeJS.ReadWriteStream> => {
      const { promise, resolve, reject } = Promise.withResolvers<NodeJS.ReadWriteStream>()
      const socket = createConnection(pipe)
      if (signal?.aborted === true) socket.destroy()
      else signal?.addEventListener("abort", () => socket.destroy(), { once: true })
      socket.once("connect", () => resolve(socket))
      socket.once("error", reject)
      // The pipe stays usable for requests but must not keep the collector alive: the CLI has no
      // explicit exit, so a refed socket here left the process running after run.json was written
      // until the workflow's waiter expired.
      socket.unref()
      return promise
    })

  let opened: Promise<NodeJS.ReadWriteStream> | undefined
  let buffer = ""
  let answer: ((line: string) => void) | undefined
  let broken: string | undefined
  let queue: Promise<unknown> = Promise.resolve()

  async function ready(): Promise<NodeJS.ReadWriteStream> {
    if (broken !== undefined) throw new SeamInputRefused(broken)
    if (opened === undefined) {
      let connecting: Promise<NodeJS.ReadWriteStream>
      // The connect itself had no deadline, so a pipe that accepts the name and never completes
      // held the whole queue. Bound it with the per-request timeout, and treat a deadline that
      // fires like a missing reply: disconnected.
      const abort = new AbortController()
      const attempt = connect(path, abort.signal)
      let deadline: ReturnType<typeof setTimeout> | undefined
      let timedOut = false
      connecting = Promise.race([
        attempt,
        new Promise<NodeJS.ReadWriteStream>((_resolve, reject) => {
          deadline = setTimeout(() => {
            timedOut = true
            abort.abort()
            const reason = `connect: no seam connection within ${String(timeoutMs)} ms; the seam is treated as disconnected`
            broken = reason
            reject(new SeamInputRefused(reason))
          }, timeoutMs)
          ;(deadline as { unref?: () => void }).unref?.()
        }),
      ])
        .then((stream) => {
          if (deadline !== undefined) clearTimeout(deadline)
          stream.setEncoding("utf8")
          stream.on("data", (chunk: string) => {
            buffer += chunk
            if (buffer.length > SEAM_MAX_REPLY_BYTES) {
              buffer = ""
              const reason = `reply exceeds ${String(SEAM_MAX_REPLY_BYTES)} bytes; the seam is treated as disconnected`
              broken = reason
              const settle = answer
              answer = undefined
              settle?.(JSON.stringify({ ok: false, op: "connection", error: reason }))
              stream.destroy()
              return
            }
            for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
              const line = buffer.slice(0, end)
              buffer = buffer.slice(end + 1)
              const settle = answer
              answer = undefined
              settle?.(line)
            }
          })
          // One listener for the connection's life. A listener per request is never consumed on a
          // socket that does not error, and they accumulate until the emitter warns.
          stream.on("error", (error: Error) => {
            const settle = answer
            answer = undefined
            settle?.(JSON.stringify({ ok: false, op: "connection", error: redact(error.message) }))
          })
          return stream
        })
        .catch((error: unknown) => {
          abort.abort()
          if (deadline !== undefined) clearTimeout(deadline)
          if (opened === connecting) opened = undefined
          const message = error instanceof Error ? error.message : String(error)
          throw new SeamInputRefused(redact(message))
        })
      void attempt.then(
        (stream) => {
          // A connect that lands after the deadline must not stay open.
          if (timedOut) (stream as { destroy?: () => void }).destroy?.()
        },
        () => undefined,
      )
      opened = connecting
    }
    return opened
  }

  async function requestNow(op: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (broken !== undefined) throw new SeamInputRefused(broken)
    const stream = await ready()
    const line = `${JSON.stringify({ op, ...args })}\n`
    const { promise: reply, resolve } = Promise.withResolvers<string>()
    answer = resolve
    stream.write(line)
    let timer: ReturnType<typeof setTimeout> | undefined
    let text: string
    try {
      text = await Promise.race([
        reply,
        new Promise<string>((_resolved, reject) => {
          timer = setTimeout(() => {
            if (answer === resolve) answer = undefined
            stream.destroy()
            broken = `${op}: no seam reply within ${String(timeoutMs)} ms; the seam is treated as disconnected`
            reject(new SeamInputRefused(broken))
          }, timeoutMs)
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
    let parsed: { ok?: unknown; error?: unknown }
    try {
      parsed = JSON.parse(text) as { ok?: unknown; error?: unknown }
    } catch {
      throw new SeamInputRefused(`${op}: the seam answered non-JSON ${JSON.stringify(text.slice(0, 120))}`)
    }
    if (parsed.ok !== true) {
      const reason = typeof parsed.error === "string" ? parsed.error : "refused"
      throw new SeamInputRefused(`${op}: ${reason}`)
    }
    return parsed as Record<string, unknown>
  }

  /** One group of requests that must not interleave with another group (a keystroke is a group). */
  function sequence<T>(run: () => Promise<T>): Promise<T> {
    const result = queue.then(run)
    queue = result.catch(() => undefined)
    return result
  }

  async function sendMouse(action: "press" | "release", button: InputButton): Promise<void> {
    if (button < 1 || button > 3) {
      throw new SeamInputRefused(`the seam has no button ${button}: only the three real buttons press and release`)
    }
    await requestNow("mouse", { action, button })
  }

  return {
    // Nothing needs focusing: the seam drives the active pane's own handlers on the UI thread.
    async focus() {
      await ready()
    },
    // The Wintty seam accepts one client connection at a time. A second process (the terminal-side
    // control child) needs the pipe while the collector is idle: drain the queue, close our
    // connection, and let the next request open a fresh one once the app accepts again.
    async yieldConnection(): Promise<void> {
      await queue.catch(() => undefined)
      const pending = opened
      if (pending === undefined) return
      opened = undefined
      answer = undefined
      let stream: NodeJS.ReadWriteStream
      try {
        stream = await pending
      } catch {
        buffer = ""
        return
      }
      await new Promise<void>((resolve) => {
        let settled = false
        let timer: ReturnType<typeof setTimeout> | undefined
        const done = () => {
          if (settled) return
          settled = true
          if (timer !== undefined) clearTimeout(timer)
          resolve()
        }
        timer = setTimeout(done, 250)
        ;(timer as { unref?: () => void }).unref?.()
        const closeable = stream as {
          once?: (event: string, listener: () => void) => void
          destroy?: () => void
        }
        closeable.once?.("close", done)
        closeable.once?.("error", done)
        closeable.destroy?.()
      })
      answer = undefined
      buffer = ""
    },
    // Focus leaves through the app's own focus-state handler and comes back, so the terminal's
    // focus-reporting mode sees a real change. The seam has no second OS window: the helper rung
    // is the away state the terminal answers CSI O for, then CSI I on the return.
    async focusRoundTrip(work?: (readFocus: () => Promise<string>) => Promise<void>) {
      const ownedWindowId = "seam:terminal"
      const helperWindowId = "seam:away"
      await sequence(() => requestNow("surface-focus", { focused: false }))
      try {
        await work?.(async () => helperWindowId)
      } finally {
        await sequence(() => requestNow("surface-focus", { focused: true }))
      }
      return {
        ownedWindowId,
        helperWindowId,
        focusedWindowIds: [ownedWindowId, helperWindowId, ownedWindowId] as [string, string, string],
      }
    },
    // Read the app's own primary-screen history counts (row scrollback claim). The app reads its
    // terminal's primary page list by key, never the active screen, so an alt-screen excursion is
    // measured against the primary count. Incoherent replies refuse here and reach the probe as a
    // named history-reader failure, never as a guessed count.
    async readScreenHistory(): Promise<{ totalLines: number; screenLines: number }> {
      const reply = await sequence(() => requestNow("screen-history", {}))
      const totalLines = reply.totalLines
      const screenLines = reply.screenLines
      if (
        typeof totalLines !== "number" ||
        !Number.isSafeInteger(totalLines) ||
        totalLines < 0 ||
        typeof screenLines !== "number" ||
        !Number.isSafeInteger(screenLines) ||
        screenLines < 0
      ) {
        throw new SeamInputRefused(`screen-history: reply lacks coherent line counts: ${JSON.stringify(reply)}`)
      }
      if (totalLines < screenLines) {
        throw new SeamInputRefused(
          `screen-history: totalLines ${String(totalLines)} is below screenLines ${String(screenLines)}`,
        )
      }
      return { totalLines, screenLines }
    },
    async readNotificationInfo(): Promise<SeamNotificationInfo> {
      const reply = await sequence(() => requestNow("notification-info", {}))
      const tokenDigest = reply.tokenDigest
      if (typeof tokenDigest !== "string" || !SHA256_HEX.test(tokenDigest)) {
        throw new SeamInputRefused(`notification-info: reply lacks a sha256 token digest: ${JSON.stringify(reply)}`)
      }
      return { tokenDigest }
    },
    async readNotificationLog(afterId: number): Promise<SeamNotificationLog> {
      if (!Number.isSafeInteger(afterId) || afterId < 0) {
        throw new SeamInputRefused("notification-log: afterId must be a non-negative integer")
      }
      const reply = await sequence(() => requestNow("notification-log", { afterId }))
      const lastId = reply.lastId
      if (typeof lastId !== "number" || !Number.isSafeInteger(lastId) || lastId < 0) {
        throw new SeamInputRefused(`notification-log: malformed lastId in ${JSON.stringify(reply)}`)
      }
      if (lastId < afterId) {
        throw new SeamInputRefused(`notification-log: lastId ${String(lastId)} is below afterId ${String(afterId)}`)
      }
      if (!Array.isArray(reply.entries) || !Array.isArray(reply.problems)) {
        throw new SeamInputRefused(`notification-log: malformed reply ${JSON.stringify(reply)}`)
      }
      const entries: SeamNotificationEntry[] = reply.entries.map((entry: unknown) => {
        if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
          throw new SeamInputRefused(`notification-log: malformed entry ${JSON.stringify(entry)}`)
        }
        const value = entry as Record<string, unknown>
        if (
          !notificationId(value.id) ||
          value.id <= afterId ||
          value.id > lastId ||
          typeof value.title !== "string" ||
          typeof value.body !== "string" ||
          typeof value.surfaceKey !== "string"
        ) {
          throw new SeamInputRefused(`notification-log: malformed entry ${JSON.stringify(entry)}`)
        }
        return { id: value.id, title: value.title, body: value.body, surfaceKey: value.surfaceKey }
      })
      const problems: SeamNotificationProblem[] = reply.problems.map((problem: unknown) => {
        if (typeof problem !== "object" || problem === null || Array.isArray(problem)) {
          throw new SeamInputRefused(`notification-log: malformed problem ${JSON.stringify(problem)}`)
        }
        const value = problem as Record<string, unknown>
        if (!notificationId(value.id) || value.id <= afterId || value.id > lastId || typeof value.reason !== "string") {
          throw new SeamInputRefused(`notification-log: malformed problem ${JSON.stringify(problem)}`)
        }
        return { id: value.id, reason: value.reason }
      })
      return { lastId, entries, problems }
    },
    async sendNotificationControl(input: SeamNotificationControl): Promise<number> {
      if (typeof input.body !== "string" || input.body.length === 0) {
        throw new SeamInputRefused("notification-control: a non-empty body is required")
      }
      const reply = await sequence(() =>
        requestNow("notification-control", {
          title: input.title,
          body: input.body,
          ...(input.surfaceKey === undefined ? {} : { surfaceKey: input.surfaceKey }),
        }),
      )
      if (!notificationId(reply.id)) {
        throw new SeamInputRefused(`notification-control: reply lacks a notification id: ${JSON.stringify(reply)}`)
      }
      return reply.id
    },
    async clipboardAnswer(): Promise<{ pending: 0 | 1 }> {
      const reply = await sequence(() => requestNow("clipboard-answer", {}))
      if (reply.pending !== 0 && reply.pending !== 1) {
        throw new SeamInputRefused(`clipboard-answer: reply lacks a pending flag: ${JSON.stringify(reply)}`)
      }
      if (reply.pending !== 1) {
        throw new SeamInputRefused("clipboard-answer: no clipboard-read grant is pending after arming")
      }
      return { pending: reply.pending }
    },
    // The seam places the pointer at the active pane's centre and ignores requested coordinates, so
    // the frame only has to admit the points the adapter bounds-checks.
    async geometry(): Promise<OwnedFrame> {
      return { x: 0, y: 0, width: 1_000_000, height: 1_000_000 }
    },
    async moveTo(x: number, y: number) {
      await sequence(() => requestNow("mouse-pos", { x, y }))
    },
    async click(button: InputButton) {
      await sequence(async () => {
        if (button === 4 || button === 5) {
          await requestNow("scroll", { notches: button === 4 ? 1 : -1 })
          return
        }
        await sendMouse("press", button)
        await sendMouse("release", button)
      })
    },
    async press(button: InputButton) {
      await sequence(() =>
        button === 4 || button === 5
          ? requestNow("scroll", { notches: button === 4 ? 1 : -1 })
          : sendMouse("press", button),
      )
    },
    async release(button: InputButton) {
      if (button === 4 || button === 5) return
      await sequence(() => sendMouse("release", button))
    },
    async key(keys: string) {
      const scan = options.keyScan ?? ((char: string) => loadWin32InputOs().keyScan(char))
      const parsed = keysymForSeam(keys, { keyScan: scan })
      await sequence(async () => {
        for (const action of ["press", "release"] as const) {
          await requestNow("terminal-key", {
            vk: parsed.vk,
            action,
            ctrl: parsed.ctrl,
            shift: parsed.shift,
            alt: parsed.alt,
            extended: parsed.extended,
            // One keystroke carries the key AND the character it produces; libghostty's encoder
            // then decides text-or-report per mode (modifyOtherKeys, DECKPAM). The key's own
            // character travels on both halves, the typed text on the press only.
            ...(parsed.unshifted === undefined ? {} : { unshifted: parsed.unshifted.codePointAt(0) }),
            ...(action === "press" && parsed.text !== undefined ? { char: parsed.text } : {}),
          })
        }
      })
    },
  }
}
