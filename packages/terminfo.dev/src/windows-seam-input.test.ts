/**
 * @failure The seam client sends a different op or key than the probe asked for, or hides a refusal.
 * @level l1
 * @consumer serve.ts's owned Wintty input fixture, which hands this mechanism to every input row.
 * @testonly none
 */
import { spawn } from "node:child_process"
import { EventEmitter } from "node:events"
import { createServer, type Server, type Socket } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "vitest"
import {
  createSeamInputMechanism,
  SEAM_MAX_REPLY_BYTES,
  SeamInputRefused,
  seamTokenFromEnvironment,
} from "./windows-seam-input.ts"
import { createInjectedInput } from "./input-fixture.ts"

const TOKEN = "0123456789abcdef0123456789abcdef"

/** A duplex that answers each line the way the seam does, and records what was sent. */
class FakePipe extends EventEmitter {
  readonly lines: string[] = []
  /** Per-op answers, for the refusal cases. */
  readonly answers = new Map<string, { ok: boolean; error?: string; [key: string]: unknown }>()
  /** Ops that never answer, for the timeout case. */
  readonly silent = new Set<string>()

  setEncoding(): void {}

  destroyed = false

  destroy(): void {
    this.destroyed = true
    this.emit("close")
  }

  write(line: string): boolean {
    this.lines.push(line)
    const request = JSON.parse(line) as { op: string }
    if (this.silent.has(request.op)) return true
    const answer = this.answers.get(request.op) ?? { ok: true }
    queueMicrotask(() => this.emit("data", `${JSON.stringify({ op: request.op, ...answer })}\n`))
    return true
  }
}

const scan = (char: string) => {
  if (/^[a-z]$/u.test(char)) return { vk: char.toUpperCase().charCodeAt(0), shiftState: 0 }
  if (/^[A-Z]$/u.test(char)) return { vk: char.charCodeAt(0), shiftState: 1 }
  if (char === "[") return { vk: 0xdb, shiftState: 0 }
  return null
}

function mechanism(pipe: FakePipe) {
  return createSeamInputMechanism({ token: TOKEN, connect: async () => pipe as never, keyScan: scan })
}

test("a weak token is refused before anything connects", () => {
  expect(() => createSeamInputMechanism({ token: "1", connect: async () => new FakePipe() as never })).toThrow(
    SeamInputRefused,
  )
  expect(() => seamTokenFromEnvironment({ WINTTY_TEST_SEAM: "1" })).toThrow(SeamInputRefused)
  expect(seamTokenFromEnvironment({})).toBeUndefined()
})

test("a plain character is a press carrying the text, then a release without it", async () => {
  const pipe = new FakePipe()
  await mechanism(pipe).key("a")
  const sent = pipe.lines.map((line) => JSON.parse(line) as Record<string, unknown>)
  expect(sent).toEqual([
    {
      op: "terminal-key",
      vk: 0x41,
      action: "press",
      ctrl: false,
      shift: false,
      alt: false,
      extended: false,
      unshifted: 0x61,
      char: "a",
    },
    {
      op: "terminal-key",
      vk: 0x41,
      action: "release",
      ctrl: false,
      shift: false,
      alt: false,
      extended: false,
      unshifted: 0x61,
    },
  ])
})

test("a ctrl chord carries the WM_CHAR control byte, so the buffered press is dispatched", async () => {
  // libghostty buffers a press until its text arrives, and a real ctrl+i arrives as the key I
  // with ctrl held plus the control byte 0x09; windowsCtrlLetter then recovers the letter.
  const pipe = new FakePipe()
  await mechanism(pipe).key("ctrl+i")
  const sent = pipe.lines.map((line) => JSON.parse(line) as Record<string, unknown>)
  expect(sent[0]).toMatchObject({ vk: 0x49, action: "press", ctrl: true, unshifted: 0x69, char: "\t" })
  expect(sent[1]).toMatchObject({ vk: 0x49, action: "release", ctrl: true })
  expect(sent[1]?.char).toBeUndefined()
})

test("a keypad key carries the character it produces", async () => {
  const pipe = new FakePipe()
  await mechanism(pipe).key("KP_Add")
  const sent = pipe.lines.map((line) => JSON.parse(line) as Record<string, unknown>)
  expect(sent[0]).toMatchObject({ vk: 0x6b, action: "press", char: "+" })
  expect(sent[0]?.unshifted).toBe(0x2b)
})

test("a drag moves the pointer between press and release", async () => {
  const pipe = new FakePipe()
  const seam = mechanism(pipe)
  await seam.press(1)
  await seam.moveTo(450, 300)
  await seam.release(1)
  const sent = pipe.lines.map((line) => JSON.parse(line) as Record<string, unknown>)
  expect(sent.map((line) => line.op)).toEqual(["mouse", "mouse-pos", "mouse"])
  expect(sent[1]).toMatchObject({ x: 450, y: 300 })
})

test("a click is a press and a release; wheel 4 and 5 are scroll notches", async () => {
  const pipe = new FakePipe()
  const seam = mechanism(pipe)
  await seam.click(1)
  await seam.click(4)
  await seam.click(5)
  expect(pipe.lines.map((line) => JSON.parse(line).op)).toEqual(["mouse", "mouse", "scroll", "scroll"])
  expect(JSON.parse(pipe.lines[0] ?? "{}").action).toBe("press")
  expect(JSON.parse(pipe.lines[1] ?? "{}").action).toBe("release")
  expect(JSON.parse(pipe.lines[2] ?? "{}").notches).toBe(1)
  expect(JSON.parse(pipe.lines[3] ?? "{}").notches).toBe(-1)
})

test("a middle click is a real button; a button the seam lacks refuses by name", async () => {
  const pipe = new FakePipe()
  await mechanism(pipe).click(2)
  expect(JSON.parse(pipe.lines[0] ?? "{}").button).toBe(2)
  const untouched = new FakePipe()
  await expect(mechanism(untouched).click(9)).rejects.toThrow(/no button 9/u)
  expect(untouched.lines).toEqual([])
})

test("the seam's refusal reaches the caller with its reason", async () => {
  const pipe = new FakePipe()
  pipe.answers.set("terminal-key", { ok: false, error: "send-text is off" })
  await expect(mechanism(pipe).key("a")).rejects.toThrow(/terminal-key: send-text is off/u)
})

test("requests are serialized: two keys do not interleave their lines", async () => {
  const pipe = new FakePipe()
  const seam = mechanism(pipe)
  await Promise.all([seam.key("a"), seam.key("b")])
  expect(pipe.lines.map((line) => JSON.parse(line).vk)).toEqual([0x41, 0x41, 0x42, 0x42])
})

test("a seam that never answers refuses after the timeout and is treated as disconnected", async () => {
  const pipe = new FakePipe()
  pipe.silent.add("terminal-key")
  const seam = createSeamInputMechanism({
    token: TOKEN,
    connect: async () => pipe as never,
    keyScan: scan,
    timeoutMs: 20,
  })
  await expect(seam.key("a")).rejects.toThrow(/terminal-key: no seam reply within 20 ms/u)
  await expect(seam.key("a")).rejects.toThrow(/disconnected/u)
  expect(pipe.lines).toHaveLength(1)
})

test("a reply over the buffer limit disconnects the seam instead of growing without bound", async () => {
  class OversizedPipe extends FakePipe {
    override write(line: string): boolean {
      this.lines.push(line)
      queueMicrotask(() => this.emit("data", "x".repeat(SEAM_MAX_REPLY_BYTES + 1)))
      return true
    }
  }
  const pipe = new OversizedPipe()
  const seam = createSeamInputMechanism({
    token: TOKEN,
    keyScan: scan,
    connect: async () => pipe as never,
    timeoutMs: 60_000,
  })
  await expect(seam.key("a")).rejects.toThrow(/reply exceeds \d+ bytes/u)
  expect(pipe.destroyed).toBe(true)
  await expect(seam.key("b")).rejects.toThrow(/disconnected/u)
  expect(pipe.lines).toHaveLength(1)
})

test("a stream error never exposes the session token", async () => {
  class ErrorPipe extends FakePipe {
    override write(line: string): boolean {
      this.lines.push(line)
      queueMicrotask(() => this.emit("error", new Error(`connect ENOENT \\\\.\\pipe\\wintty-test-seam-${TOKEN}`)))
      return true
    }
  }
  const pipe = new ErrorPipe()
  let message = ""
  try {
    await mechanism(pipe).key("a")
  } catch (error) {
    message = (error as Error).message
  }
  expect(message).toMatch(/terminal-key: /u)
  expect(message).toContain("<token>")
  expect(message).not.toContain(TOKEN)
})

/**
 * A bun child uses the seam once against a pipe server owned by THIS test (the hosted shape:
 * Wintty outlives the collector) and then simply finishes. It must exit by itself: the CLI has no
 * explicit exit, so a refed client socket left the collector alive after run.json was written,
 * until the workflow's waiter expired. The collector runs under bun on the runner, so the child
 * is bun too: Node's strip-only loader cannot import this module's dependency chain.
 */
const SEAM_CHILD = [
  'import { createSeamInputMechanism } from "./windows-seam-input.ts"',
  // bun --eval puts the first script argument at argv[1].
  "const token = process.argv[1]",
  'await createSeamInputMechanism({ token, keyScan: () => ({ vk: 65, shiftState: 0 }) }).key("a")',
  'process.stdout.write("done\\n")',
].join("\n")

/** The bun that runs this test file, when it is bun; Node reports a path ending in node. */
function bunExecPath(): string | undefined {
  const exec = process.execPath.toLowerCase()
  return exec.includes("bun") ? process.execPath : undefined
}

test.skipIf(bunExecPath() === undefined)("the seam pipe does not keep the collector's process alive", async () => {
  const name = `wintty-test-seam-${TOKEN}`
  const path = process.platform === "win32" ? `\\\\.\\pipe\\${name}` : join(tmpdir(), name)
  const server = createServer((socket) => {
    socket.setEncoding("utf8")
    socket.on("data", (chunk: string) => {
      for (const line of chunk.split("\n")) {
        if (!line) continue
        const { op } = JSON.parse(line) as { op: string }
        socket.write(`${JSON.stringify({ op, ok: true })}\n`)
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(path, resolve))
  const child = spawn(bunExecPath() as string, ["--eval", SEAM_CHILD, TOKEN], {
    cwd: import.meta.dirname,
    stdio: ["ignore", "pipe", "pipe"],
  })
  let output = ""
  let errors = ""
  child.stdout.setEncoding("utf8")
  child.stderr.setEncoding("utf8")
  child.stdout.on("data", (chunk: string) => {
    output += chunk
  })
  child.stderr.on("data", (chunk: string) => {
    errors += chunk
  })
  // A real deadline, not a wait: the failure under test is a process that never exits, which only the
  // platform event loop can show, so fake timers cannot stand in. It fires only on the regression.
  const timer = setTimeout(() => child.kill(), 8000)
  try {
    const code = await new Promise<number | null>((resolve) => child.on("exit", resolve))
    // A refed client socket leaves bun running here until the kill above.
    expect(errors).toBe("")
    expect(output).toBe("done\n")
    expect(code).toBe(0)
  } finally {
    clearTimeout(timer)
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test("focusRoundTrip sends focus away before the work and back after, and returns the witness", async () => {
  const pipe = new FakePipe()
  const seam = mechanism(pipe)
  let linesAtWork: number[] = []
  let sawWhileAway: string | undefined
  const witness = await seam.focusRoundTrip!(async (readFocus) => {
    linesAtWork.push(pipe.lines.length)
    sawWhileAway = await readFocus()
  })
  expect(pipe.lines.map((line) => JSON.parse(line) as Record<string, unknown>)).toEqual([
    { op: "surface-focus", focused: false },
    { op: "surface-focus", focused: true },
  ])
  // The away state is on the wire before the work starts; the restore lands after it.
  expect(linesAtWork).toEqual([1])
  expect(sawWhileAway).toBe(witness.helperWindowId)
  expect(witness.helperWindowId).not.toBe(witness.ownedWindowId)
  expect(witness.focusedWindowIds).toEqual([witness.ownedWindowId, witness.helperWindowId, witness.ownedWindowId])
})

test("focusRoundTrip restores focus when the work throws", async () => {
  const pipe = new FakePipe()
  const seam = mechanism(pipe)
  await expect(seam.focusRoundTrip!(() => Promise.reject(new Error("work failed")))).rejects.toThrow("work failed")
  expect(pipe.lines.map((line) => JSON.parse(line) as Record<string, unknown>)).toEqual([
    { op: "surface-focus", focused: false },
    { op: "surface-focus", focused: true },
  ])
})

test("createInjectedInput keeps the seam's focusRoundTrip; a mechanism without one exposes none", () => {
  const seam = createInjectedInput(mechanism(new FakePipe()), "test seam")
  expect(typeof seam.focusRoundTrip).toBe("function")
  const bare = {
    focus: async () => {},
    geometry: async () => ({ x: 0, y: 0, width: 1, height: 1 }),
    moveTo: async () => {},
    click: async () => {},
    press: async () => {},
    release: async () => {},
    key: async () => {},
  }
  expect(createInjectedInput(bare, "XTEST").focusRoundTrip).toBeUndefined()
})

test("screen-history sends the op and returns the app's two counts", async () => {
  const pipe = new FakePipe()
  pipe.answers.set("screen-history", { ok: true, totalLines: 9, screenLines: 5 })
  const seam = mechanism(pipe)
  await expect(seam.readScreenHistory()).resolves.toEqual({ totalLines: 9, screenLines: 5 })
  expect(pipe.lines.map((line) => JSON.parse(line) as Record<string, unknown>)).toEqual([{ op: "screen-history" }])
})

test("screen-history refuses incoherent replies instead of guessing a count", async () => {
  const below = new FakePipe()
  below.answers.set("screen-history", { ok: true, totalLines: 4, screenLines: 5 })
  await expect(mechanism(below).readScreenHistory()).rejects.toThrow(/below screenLines/u)

  const missing = new FakePipe()
  missing.answers.set("screen-history", { ok: true })
  await expect(mechanism(missing).readScreenHistory()).rejects.toThrow(/coherent line counts/u)

  const fractional = new FakePipe()
  fractional.answers.set("screen-history", { ok: true, totalLines: 4.5, screenLines: 5 })
  await expect(mechanism(fractional).readScreenHistory()).rejects.toThrow(/coherent line counts/u)

  const refused = new FakePipe()
  refused.answers.set("screen-history", { ok: false, error: "history is off" })
  await expect(mechanism(refused).readScreenHistory()).rejects.toThrow(/screen-history: history is off/u)
})

test("notification-info returns the app's channel token digest", async () => {
  const pipe = new FakePipe()
  const digest = "a".repeat(64)
  pipe.answers.set("notification-info", { ok: true, tokenDigest: digest })
  await expect(mechanism(pipe).readNotificationInfo()).resolves.toEqual({ tokenDigest: digest })
  expect(pipe.lines.map((line) => JSON.parse(line) as Record<string, unknown>)).toEqual([{ op: "notification-info" }])
})

test("notification-info refuses a reply without a sha256 token digest", async () => {
  const missing = new FakePipe()
  missing.answers.set("notification-info", { ok: true })
  await expect(mechanism(missing).readNotificationInfo()).rejects.toThrow(/token digest/u)

  const malformed = new FakePipe()
  malformed.answers.set("notification-info", { ok: true, tokenDigest: "not-a-digest" })
  await expect(mechanism(malformed).readNotificationInfo()).rejects.toThrow(/token digest/u)
})

test("notification-log sends afterId and returns entries, failures and lastId", async () => {
  const pipe = new FakePipe()
  pipe.answers.set("notification-log", {
    ok: true,
    lastId: 5,
    entries: [{ id: 3, title: "title", body: "body", surfaceKey: "surface" }],
    problems: [{ id: 4, reason: "Show threw" }],
  })
  await expect(mechanism(pipe).readNotificationLog(2)).resolves.toEqual({
    lastId: 5,
    entries: [{ id: 3, title: "title", body: "body", surfaceKey: "surface" }],
    problems: [{ id: 4, reason: "Show threw" }],
  })
  expect(pipe.lines.map((line) => JSON.parse(line) as Record<string, unknown>)).toEqual([
    { op: "notification-log", afterId: 2 },
  ])
})

test("notification-log refuses malformed entries or a lastId below afterId", async () => {
  const malformedEntry = new FakePipe()
  malformedEntry.answers.set("notification-log", {
    ok: true,
    lastId: 2,
    entries: [{ id: "1", title: "t", body: "b", surfaceKey: "" }],
    problems: [],
  })
  await expect(mechanism(malformedEntry).readNotificationLog(0)).rejects.toThrow(/malformed/u)

  const oldEntry = new FakePipe()
  oldEntry.answers.set("notification-log", {
    ok: true,
    lastId: 2,
    entries: [{ id: 1, title: "t", body: "b", surfaceKey: "" }],
    problems: [],
  })
  await expect(mechanism(oldEntry).readNotificationLog(1)).rejects.toThrow(/malformed/u)

  const behind = new FakePipe()
  behind.answers.set("notification-log", { ok: true, lastId: 1, entries: [], problems: [] })
  await expect(mechanism(behind).readNotificationLog(4)).rejects.toThrow(/lastId/u)

  const missing = new FakePipe()
  missing.answers.set("notification-log", { ok: true })
  await expect(mechanism(missing).readNotificationLog(0)).rejects.toThrow(/malformed/u)
})

test("notification-control sends title/body/surfaceKey and returns the recorded id", async () => {
  const pipe = new FakePipe()
  pipe.answers.set("notification-control", { ok: true, id: 7 })
  await expect(
    mechanism(pipe).sendNotificationControl({ title: "control", body: "nonce", surfaceKey: "seam" }),
  ).resolves.toBe(7)
  expect(pipe.lines.map((line) => JSON.parse(line) as Record<string, unknown>)).toEqual([
    { op: "notification-control", title: "control", body: "nonce", surfaceKey: "seam" },
  ])

  const bare = new FakePipe()
  bare.answers.set("notification-control", { ok: true, id: 8 })
  await expect(mechanism(bare).sendNotificationControl({ title: "control", body: "nonce" })).resolves.toBe(8)
  expect(JSON.parse(bare.lines[0] ?? "{}")).toEqual({ op: "notification-control", title: "control", body: "nonce" })
})

test("notification-control refuses an empty body and surfaces a seam refusal", async () => {
  const pipe = new FakePipe()
  await expect(mechanism(pipe).sendNotificationControl({ title: "control", body: "" })).rejects.toThrow(/body/u)
  expect(pipe.lines).toEqual([])

  const refused = new FakePipe()
  refused.answers.set("notification-control", { ok: false, error: "notification-control is off" })
  await expect(mechanism(refused).sendNotificationControl({ title: "control", body: "nonce" })).rejects.toThrow(
    /notification-control: notification-control is off/u,
  )

  const malformed = new FakePipe()
  malformed.answers.set("notification-control", { ok: true })
  await expect(mechanism(malformed).sendNotificationControl({ title: "control", body: "nonce" })).rejects.toThrow(
    /notification id/u,
  )
})

test("yieldConnection closes and detaches the connection so a second process can take the single-instance pipe", async () => {
  const pipes: FakePipe[] = []
  const seam = createSeamInputMechanism({
    token: TOKEN,
    keyScan: scan,
    connect: async () => {
      const pipe = new FakePipe()
      pipes.push(pipe)
      return pipe as never
    },
  })
  await seam.focus()
  expect(pipes).toHaveLength(1)
  expect(pipes[0]!.destroyed).toBe(false)
  await seam.yieldConnection!()
  expect(pipes[0]!.destroyed).toBe(true)
  await seam.focus()
  expect(pipes).toHaveLength(2)
  expect(pipes[1]!.destroyed).toBe(false)
})

test("a failed connection attempt can be retried by the next request", async () => {
  const pipe = new FakePipe()
  let attempts = 0
  const seam = createSeamInputMechanism({
    token: TOKEN,
    keyScan: scan,
    connect: async () => {
      attempts += 1
      if (attempts === 1) throw new Error("pipe still transitioning")
      return pipe as never
    },
  })
  await expect(seam.focus()).rejects.toThrow(/pipe still transitioning/u)
  await seam.focus()
  expect(attempts).toBe(2)
})

test("a connection that never completes refuses after the timeout and is treated as disconnected", async () => {
  let attempts = 0
  const seam = createSeamInputMechanism({
    token: TOKEN,
    keyScan: scan,
    connect: () => {
      attempts += 1
      return new Promise<NodeJS.ReadWriteStream>(() => {})
    },
    timeoutMs: 20,
  })
  await expect(seam.key("a")).rejects.toThrow(/connect: no seam connection within 20 ms/u)
  await expect(seam.key("a")).rejects.toThrow(/disconnected/u)
  expect(attempts).toBe(1)
})

test("a connect deadline leaves focus and later requests disconnected without reconnecting", async () => {
  let attempts = 0
  const pipe = new FakePipe()
  const seam = createSeamInputMechanism({
    token: TOKEN,
    keyScan: scan,
    connect: () => {
      attempts += 1
      return attempts === 1 ? new Promise<NodeJS.ReadWriteStream>(() => {}) : Promise.resolve(pipe as never)
    },
    timeoutMs: 20,
  })
  await expect(seam.key("a")).rejects.toThrow(/connect: no seam connection within 20 ms/u)
  await expect(seam.focus()).rejects.toThrow(/disconnected/u)
  expect(attempts).toBe(1)
  await expect(seam.key("b")).rejects.toThrow(/disconnected/u)
})

test("a connect that misses its deadline has its signal aborted", async () => {
  let captured: AbortSignal | undefined
  const seam = createSeamInputMechanism({
    token: TOKEN,
    keyScan: scan,
    connect: (_path, signal) => {
      captured = signal
      return new Promise<NodeJS.ReadWriteStream>(() => {})
    },
    timeoutMs: 20,
  })
  await expect(seam.key("a")).rejects.toThrow(/within 20 ms/u)
  expect(captured?.aborted).toBe(true)
})

test("a connect error never exposes the session token", async () => {
  const seam = createSeamInputMechanism({
    token: TOKEN,
    keyScan: scan,
    connect: () => Promise.reject(new Error(`connect ENOENT \\\\.\\pipe\\wintty-test-seam-${TOKEN}`)),
  })
  let message = ""
  try {
    await seam.focus()
  } catch (error) {
    message = (error as Error).message
  }
  expect(message).toMatch(/connect ENOENT/u)
  expect(message).toContain("<token>")
  expect(message).not.toContain(TOKEN)
})

test("a connection that lands after the timeout is destroyed", async () => {
  const { promise, resolve } = Promise.withResolvers<NodeJS.ReadWriteStream>()
  const pipe = new FakePipe()
  const seam = createSeamInputMechanism({
    token: TOKEN,
    keyScan: scan,
    connect: () => promise,
    timeoutMs: 20,
  })
  await expect(seam.key("a")).rejects.toThrow(/connect: no seam connection within 20 ms/u)
  resolve(pipe as never)
  await Promise.resolve()
  await Promise.resolve()
  expect(pipe.destroyed).toBe(true)
})

test("yieldConnection settles while the connection is still pending", async () => {
  const seam = createSeamInputMechanism({
    token: TOKEN,
    keyScan: scan,
    connect: () => new Promise<NodeJS.ReadWriteStream>(() => {}),
    timeoutMs: 20,
  })
  const pending = expect(seam.key("a")).rejects.toThrow(/connect: no seam connection within 20 ms/u)
  await seam.yieldConnection!()
  await pending
})

test("yieldConnection detaches a pending focus connect and lets the deadline refuse it", async () => {
  const seam = createSeamInputMechanism({
    token: TOKEN,
    keyScan: scan,
    connect: () => new Promise<NodeJS.ReadWriteStream>(() => {}),
    timeoutMs: 20,
  })
  const focus = expect(seam.focus()).rejects.toThrow(/connect: no seam connection within 20 ms/u)
  await expect(seam.yieldConnection!()).resolves.toBeUndefined()
  await focus
})

test("clipboardAnswer sends the op and reports whether a grant is pending", async () => {
  const pipe = new FakePipe()
  pipe.answers.set("clipboard-answer", { ok: true, pending: 1 })
  await expect(mechanism(pipe).clipboardAnswer()).resolves.toEqual({ pending: 1 })
  expect(pipe.lines.map((line) => JSON.parse(line) as Record<string, unknown>)).toEqual([{ op: "clipboard-answer" }])

  const off = new FakePipe()
  off.answers.set("clipboard-answer", {
    ok: false,
    error: "clipboard-answer is off; set WINTTY_TEST_SEAM_INPUT=1 to arm it",
  })
  await expect(mechanism(off).clipboardAnswer()).rejects.toThrow(/clipboard-answer: .*WINTTY_TEST_SEAM_INPUT/u)

  const malformed = new FakePipe()
  malformed.answers.set("clipboard-answer", { ok: true })
  await expect(mechanism(malformed).clipboardAnswer()).rejects.toThrow(/clipboard-answer: reply lacks a pending flag/u)

  const unarmed = new FakePipe()
  unarmed.answers.set("clipboard-answer", { ok: true, pending: 0 })
  await expect(mechanism(unarmed).clipboardAnswer()).rejects.toThrow(/no clipboard-read grant is pending/u)
})
