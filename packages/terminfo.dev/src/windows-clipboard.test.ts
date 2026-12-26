/**
 * @failure A hosted Windows clipboard read runs without a grant, reuses another adapter's sentinel, or records clipboard text into the trace.
 * @level l1
 * @consumer createWindowsClipboardAdapter and the Unicode clipboard helpers in windows-clipboard.ts.
 * @testonly none
 */
import { expect, test } from "vitest"
import type { ProbeCallbackResult } from "@terminfo/probe-defs"
import {
  createWindowsClipboardAdapter,
  decodeUnicodeClipboardText,
  encodeUnicodeClipboardText,
  windowsClipboardKernel32Declaration,
  windowsClipboardUser32Declaration,
  type WindowsClipboardOs,
} from "./windows-clipboard.ts"

interface FakeClipboard extends WindowsClipboardOs {
  value: string
  writes: string[]
  clears: number
}

function fakeClipboard(initial: string): FakeClipboard {
  const state: FakeClipboard = {
    value: initial,
    writes: [],
    clears: 0,
    readText: async () => state.value,
    writeText: async (text: string) => {
      state.writes.push(text)
      state.value = text
    },
    clear: async () => {
      state.clears += 1
      state.value = ""
    },
  }
  return state
}

/**
 * @failure A seam-granted clipboard read is presented as the app's default, or the grant never reaches the
 * terminal before the read is queried.
 * @level l1
 * @consumer owned-terminal.ts hosted Wintty clipboard -> unified.ts read gate -> liveClipboardProbe read rows.
 * @testonly none
 */
test("a seam-granted adapter arms the grant before the callback and records an allow profile naming it", async () => {
  const os = fakeClipboard("")
  const armed: number[] = []
  const adapter = await createWindowsClipboardAdapter({
    appId: "wintty",
    disposableHost: { receiptKind: "github-hosted-runner" },
    assertOwned: async () => {},
    os,
    grantRead: async () => {
      armed.push(armed.length + 1)
    },
  })

  expect(adapter.profile).toBe("allow")
  expect(armed).toEqual([])
  let seen: unknown
  await adapter.withClipboardFixture(
    async (fixture) => {
      seen = fixture.readProfile
      expect(armed).toHaveLength(1)
      return { pass: true } as ProbeCallbackResult
    },
    () => {},
    async () => {},
  )
  expect(seen).toEqual({ profile: "allow", setting: "seam:clipboard-answer (one OSC 52 read, Allow, not remembered)" })
  expect(armed).toHaveLength(1)
})

test("an ungranted adapter keeps the default profile and never arms anything", async () => {
  const os = fakeClipboard("")
  const armed: number[] = []
  const adapter = await createWindowsClipboardAdapter({
    appId: "wintty",
    disposableHost: { receiptKind: "github-hosted-runner" },
    assertOwned: async () => {},
    os,
    readDefault: { posture: "ask", source: "fixture default" },
  })
  expect(adapter.profile).toBe("default")
  await adapter.withClipboardFixture(
    async () => ({ pass: true }) as ProbeCallbackResult,
    () => {},
    async () => {},
  )
  expect(armed).toEqual([])
})

test("a disposable hosted Windows clipboard writes its own sentinel and restores it around the callback", async () => {
  const os = fakeClipboard("PRE-EXISTING SECRET")
  let owned = 0
  const adapter = await createWindowsClipboardAdapter({
    appId: "wintty",
    disposableHost: { receiptKind: "github-hosted-runner" },
    assertOwned: async () => {
      owned += 1
    },
    os,
  })
  const sentinel = os.value
  expect(sentinel).toMatch(/^terminfo owned clipboard /)
  expect(sentinel).not.toBe("PRE-EXISTING SECRET")
  expect(os.writes).toEqual([sentinel])
  expect(owned).toBe(1)
  expect(adapter.profile).toBe("default")
  expect(adapter.pasteboard).toBe("windows")
  expect(adapter.pasteboardApp).toBe("wintty")
  expect(adapter.config).toBe(null)
  const result = await adapter.withClipboardFixture(
    async (fixture) => {
      expect(fixture.baseline).toBe(sentinel)
      expect(await fixture.readText()).toBe(sentinel)
      await fixture.writeText("run value")
      expect(await fixture.readText()).toBe("run value")
      return { pass: true, note: "wrote" } as ProbeCallbackResult
    },
    () => {},
    async () => {},
  )
  expect(result.pass).toBe(true)
  expect(os.value).toBe(sentinel)
  await adapter.dispose()
  expect(os.value).toBe("")
})

test("a sentinel that does not round-trip is probe-invalid, never a clipboard negative", async () => {
  const os = fakeClipboard("")
  os.writeText = async () => {}
  const adapter = await createWindowsClipboardAdapter({
    appId: "wintty",
    disposableHost: { receiptKind: "github-hosted-runner" },
    assertOwned: async () => {},
    os,
  })
  const result = await adapter.withClipboardFixture(
    async () => ({ pass: true, note: "never reached" }) as ProbeCallbackResult,
    () => {},
    async () => {},
  )
  expect(result.pass).toBe(false)
  expect(result.tests?.[0]?.status).toBe("probe-invalid")
  expect(result.note).toMatch(/sentinel self-roundtrip failed/)
})

test("a second adapter never reuses the sentinel", async () => {
  const os = fakeClipboard("")
  const make = () =>
    createWindowsClipboardAdapter({
      appId: "wintty",
      disposableHost: { receiptKind: "github-hosted-runner" },
      assertOwned: async () => {},
      os,
    })
  const first = await make()
  const firstSentinel = os.value
  const secondAdapter = await make()
  expect(os.value).not.toBe(firstSentinel)
  await first.dispose()
  await secondAdapter.dispose()
})

test("the trace records clipboard operations and lengths, never a digest of clipboard text", async () => {
  const os = fakeClipboard("")
  const adapter = await createWindowsClipboardAdapter({
    appId: "wintty",
    disposableHost: { receiptKind: "github-hosted-runner" },
    assertOwned: async () => {},
    os,
  })
  const events: Array<Record<string, unknown>> = []
  await adapter.withClipboardFixture(
    async (fixture) => {
      await fixture.readText()
      await fixture.writeText("abc")
      return { pass: true } as ProbeCallbackResult
    },
    (event) => events.push(event as unknown as Record<string, unknown>),
    async () => {},
  )
  expect(events.map((event) => event.kind)).toEqual([
    "clipboard-read",
    "clipboard-read",
    "clipboard-write",
    "clipboard-restore",
    "clipboard-verify",
  ])
  for (const event of events) {
    expect(typeof event.length).toBe("number")
    expect(event).not.toHaveProperty("sha256")
  }
})

test("a disposable clipboard whose host is no longer owned is not cleared on dispose and says so", async () => {
  const os = fakeClipboard("")
  let owned = true
  const errors: string[] = []
  const originalError = console.error
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(" "))
  }
  try {
    const adapter = await createWindowsClipboardAdapter({
      appId: "wintty",
      disposableHost: { receiptKind: "github-hosted-runner" },
      assertOwned: async () => {
        if (!owned) throw new Error("the hosted receipt no longer owns this run")
      },
      os,
    })
    owned = false
    await adapter.dispose()
    expect(os.clears).toBe(0)
    expect(errors.join("\n")).toContain("not cleared")
    expect(errors.join("\n")).toContain("the hosted receipt no longer owns this run")
  } finally {
    console.error = originalError
  }
})

test("Win32 clipboard declarations pin the x64 argument and return types", () => {
  const types = { ptr: "ptr", u32: "u32", u64: "u64", i32: "i32" }
  expect(windowsClipboardUser32Declaration(types)).toEqual({
    OpenClipboard: { args: ["u64"], returns: "i32" },
    CloseClipboard: { args: [], returns: "i32" },
    EmptyClipboard: { args: [], returns: "i32" },
    IsClipboardFormatAvailable: { args: ["u32"], returns: "i32" },
    GetClipboardData: { args: ["u32"], returns: "ptr" },
    SetClipboardData: { args: ["u32", "ptr"], returns: "ptr" },
  })
  expect(windowsClipboardKernel32Declaration(types)).toEqual({
    GlobalAlloc: { args: ["u32", "u64"], returns: "ptr" },
    GlobalLock: { args: ["ptr"], returns: "ptr" },
    GlobalUnlock: { args: ["ptr"], returns: "i32" },
    GlobalSize: { args: ["ptr"], returns: "u64" },
    GlobalFree: { args: ["ptr"], returns: "ptr" },
    GetLastError: { args: [], returns: "u32" },
  })
})

test("CF_UNICODETEXT is NUL-terminated UTF-16LE and the codec round-trips non-BMP text", () => {
  const bytes = encodeUnicodeClipboardText("hi 😀")
  expect(bytes.byteLength).toBe(Buffer.byteLength("hi 😀", "utf16le") + 2)
  expect(bytes.at(-2)).toBe(0)
  expect(bytes.at(-1)).toBe(0)
  expect(decodeUnicodeClipboardText(bytes)).toBe("hi 😀")
  // Stops at the first NUL code unit, as the Win32 format specifies.
  expect(decodeUnicodeClipboardText(new Uint8Array([104, 0, 0, 0, 105, 0]))).toBe("h")
  expect(decodeUnicodeClipboardText(new Uint8Array())).toBe("")
})
