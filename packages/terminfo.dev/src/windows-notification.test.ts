/**
 * @failure The Windows notification observer accepts a different notification channel, skips either control, or
 * hides a failed toast attempt, so a silent target write would be read as "the terminal does not notify".
 * @level l1
 * @consumer serve.ts's Wintty Windows route -> unified.ts withNotificationObserver -> extensions.notifications /
 * extensions.osc777-notify.
 * @testonly none
 */
import { createHash } from "node:crypto"
import { expect, test } from "vitest"
import { createSeamNotificationObserver } from "./windows-notification.ts"
import type {
  SeamInputMechanism,
  SeamNotificationControl,
  SeamNotificationEntry,
  SeamNotificationProblem,
} from "./windows-seam-input.ts"

const TOKEN = "0123456789abcdef0123456789abcdef"
const digest = (value: string) => createHash("sha256").update(value).digest("hex")

function makeSeam(overrides: Partial<SeamInputMechanism> = {}) {
  let lastId = 0
  const entries: (SeamNotificationEntry & { id: number })[] = []
  const problems: (SeamNotificationProblem & { id: number })[] = []
  const calls: string[] = []
  const controls: SeamNotificationControl[] = []
  const addEntry = (title: string, body: string, surfaceKey: string): number => {
    const id = ++lastId
    entries.push({ id, title, body, surfaceKey })
    return id
  }
  const addProblem = (reason: string): number => {
    const id = ++lastId
    problems.push({ id, reason })
    return id
  }
  const seam = {
    async readNotificationInfo() {
      calls.push("notification-info")
      return { tokenDigest: digest(TOKEN) }
    },
    async readNotificationLog(afterId: number) {
      calls.push(`notification-log:${String(afterId)}`)
      return {
        lastId,
        entries: entries.filter((entry) => entry.id > afterId),
        problems: problems.filter((problem) => problem.id > afterId),
      }
    },
    async sendNotificationControl(input: SeamNotificationControl) {
      calls.push("notification-control")
      controls.push(input)
      return input.body.includes("unrecorded") ? ++lastId : addEntry(input.title, input.body, input.surfaceKey ?? "")
    },
    ...overrides,
  } as unknown as SeamInputMechanism
  return {
    seam,
    entries,
    problems,
    calls,
    controls,
    addEntry,
    addProblem,
    get lastId() {
      return lastId
    },
  }
}

const environment = (token = TOKEN): NodeJS.ProcessEnv => ({ ...process.env, WINTTY_TEST_SEAM: token })

async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("condition not met before deadline")
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

test("creates the fixture with controls, channel digest, default profile and mapped observations", async () => {
  const fake = makeSeam()
  const sideInputs: { token: string; nonce: string; environment: NodeJS.ProcessEnv }[] = []
  const created = await createSeamNotificationObserver({
    seam: fake.seam,
    token: TOKEN,
    launchLine: "Wintty.exe -e powershell.exe -NoProfile",
    environment: environment(),
    deadlineMs: 200,
    pollMs: 5,
    runTerminalSideControl: async (input) => {
      sideInputs.push({ token: input.token, nonce: input.nonce, environment: input.environment })
      return { id: fake.addEntry("terminfo-terminal-control", input.nonce, "") }
    },
  })
  try {
    const { fixture } = created
    expect(fake.controls).toHaveLength(1)
    expect(fixture.control).toEqual({ nonce: fake.controls[0]!.body, id: 1 })
    expect(sideInputs).toHaveLength(1)
    expect(sideInputs[0]!.token).toBe(TOKEN)
    expect(sideInputs[0]!.environment.WINTTY_TEST_SEAM).toBe(TOKEN)
    expect(fixture.terminalSideControl).toMatchObject({ nonce: sideInputs[0]!.nonce, id: 2 })
    expect(fixture.terminalSideControl?.latencyMs).toBeGreaterThanOrEqual(0)
    expect(fixture.terminalBus.state).toBe("same")
    expect(fixture.terminalBus.reason).toContain("WINTTY_TEST_SEAM")
    expect(fixture.profile.state).toBe("default")
    expect(fixture.recordPath).toBe("wintty-seam:notification-log")
    expect(fixture.deadlineMs).toBe(200)

    // Both controls are before the probe's cursor, so readSince does not return them.
    const cursor = fixture.cursor()
    expect(fixture.readSince(cursor)).toEqual({ entries: [], problems: [] })

    const entryId = fake.addEntry("title", "body", "surface")
    fake.addProblem("Show threw")
    await waitFor(
      () => fixture.readSince(cursor).entries.length === 1 && fixture.readSince(cursor).problems.length === 1,
    )
    expect(fixture.readSince(cursor).entries).toEqual([
      { id: entryId, appName: "Wintty", summary: "title", body: "body" },
    ])
    expect(fixture.readSince(cursor).problems.join(" ")).toContain("Show threw")
  } finally {
    await created.close()
  }
})

test("the terminal-side control yields the single seam connection before the child runs", async () => {
  const fake = makeSeam()
  const order: string[] = []
  const seam = {
    ...fake.seam,
    async yieldConnection() {
      order.push("yield")
    },
  } as unknown as SeamInputMechanism
  const created = await createSeamNotificationObserver({
    seam,
    token: TOKEN,
    environment: environment(),
    deadlineMs: 200,
    pollMs: 5,
    runTerminalSideControl: async (input) => {
      order.push("child")
      return { id: fake.addEntry("terminfo-terminal-control", input.nonce, "") }
    },
  })
  try {
    expect(order).toEqual(["yield", "child"])
    expect(created.fixture.terminalSideControl).toBeDefined()
  } finally {
    await created.close()
  }
})

test("a failed terminal-side control is named in the fixture and does not discard the observer", async () => {
  const fake = makeSeam()
  const created = await createSeamNotificationObserver({
    seam: fake.seam,
    token: TOKEN,
    environment: environment(),
    deadlineMs: 100,
    pollMs: 5,
    runTerminalSideControl: async () => {
      throw new Error("child carried no seam token")
    },
  })
  try {
    expect(created.fixture.terminalSideControl).toBeUndefined()
    expect(created.fixture.terminalSideControlRefusal).toContain("child carried no seam token")
    expect(created.fixture.terminalBus.state).toBe("same")
  } finally {
    await created.close()
  }
})

test("a control notification the seam never records refuses the fixture", async () => {
  const fake = makeSeam({
    async sendNotificationControl() {
      return 999
    },
  })
  await expect(
    createSeamNotificationObserver({
      seam: fake.seam,
      token: TOKEN,
      environment: environment(),
      deadlineMs: 30,
      pollMs: 5,
      runTerminalSideControl: async (input) => ({ id: fake.addEntry("terminfo-terminal-control", input.nonce, "") }),
    }).then((created) => created.close()),
  ).rejects.toThrow(/control notification|control.*recorded/iu)
})

test("a seam channel with a different token digest refuses the fixture", async () => {
  const fake = makeSeam({
    async readNotificationInfo() {
      return { tokenDigest: digest("ffffffffffffffffffffffffffffffff") }
    },
  })
  await expect(
    createSeamNotificationObserver({
      seam: fake.seam,
      token: TOKEN,
      environment: environment(),
      runTerminalSideControl: async (input) => ({ id: fake.addEntry("terminfo-terminal-control", input.nonce, "") }),
    }),
  ).rejects.toThrow(/digest|channel/iu)
})

test("an environment that does not carry the seam token refuses the fixture", async () => {
  const fake = makeSeam()
  await expect(
    createSeamNotificationObserver({
      seam: fake.seam,
      token: TOKEN,
      environment: { ...process.env, WINTTY_TEST_SEAM: "" },
      runTerminalSideControl: async (input) => ({ id: fake.addEntry("terminfo-terminal-control", input.nonce, "") }),
    }),
  ).rejects.toThrow(/WINTTY_TEST_SEAM|channel/iu)
})

test("a launch line naming a notification setting reads non-default", async () => {
  const fake = makeSeam()
  const created = await createSeamNotificationObserver({
    seam: fake.seam,
    token: TOKEN,
    launchLine: "Wintty.exe --notifications=false",
    environment: environment(),
    deadlineMs: 100,
    pollMs: 5,
    runTerminalSideControl: async (input) => ({ id: fake.addEntry("terminfo-terminal-control", input.nonce, "") }),
  })
  try {
    expect(created.fixture.profile.state).toBe("non-default")
    expect(created.fixture.profile.reason).toContain("notification setting")
  } finally {
    await created.close()
  }
})

test("close stops the background observer poll", async () => {
  const fake = makeSeam()
  const created = await createSeamNotificationObserver({
    seam: fake.seam,
    token: TOKEN,
    environment: environment(),
    pollMs: 5,
    runTerminalSideControl: async (input) => ({ id: fake.addEntry("terminfo-terminal-control", input.nonce, "") }),
  })
  await created.close()
  const reads = fake.calls.filter((call) => call.startsWith("notification-log")).length
  await new Promise((resolve) => setTimeout(resolve, 40))
  expect(fake.calls.filter((call) => call.startsWith("notification-log"))).toHaveLength(reads)
})
