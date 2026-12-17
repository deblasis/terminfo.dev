import { createHash, randomUUID } from "node:crypto"
import { createClipboardTransaction, type ClipboardTraceEvent, type LinuxClipboardAdapter } from "./linux-clipboard.ts"

/** The OS pasteboard operations the Windows clipboard fixture drives; injectable for tests. */
export interface WindowsClipboardOs {
  /** CF_UNICODETEXT text on the clipboard, or "" when the clipboard holds none. */
  readText(): Promise<string>
  /** Replace the clipboard with CF_UNICODETEXT carrying `text`. */
  writeText(text: string): Promise<void>
  /** Leave the clipboard empty. */
  clear(): Promise<void>
}

const CF_UNICODETEXT = 13
const GMEM_MOVEABLE = 0x0002
const ERROR_ACCESS_DENIED = 5
const CLIPBOARD_OPEN_ATTEMPTS = 20
const CLIPBOARD_RETRY_MS = 15

type FfiSymbol = (...args: never[]) => number
type FfiBigSymbol = (...args: never[]) => bigint

interface FfiModule {
  dlopen(
    path: string,
    symbols: Record<string, { args: readonly unknown[]; returns: unknown }>,
  ): { symbols: Record<string, unknown> }
  FFIType: Record<string, unknown>
  ptr(data: Uint8Array): unknown
  toBuffer(pointer: number, byteOffset?: number, byteLength?: number): Uint8Array
}

interface ClipboardUser32Symbols {
  OpenClipboard: FfiSymbol
  CloseClipboard: FfiSymbol
  EmptyClipboard: FfiSymbol
  IsClipboardFormatAvailable: FfiSymbol
  GetClipboardData: FfiSymbol
  SetClipboardData: FfiSymbol
}

interface ClipboardKernel32Symbols {
  GlobalAlloc: FfiSymbol
  GlobalLock: FfiSymbol
  GlobalUnlock: FfiSymbol
  GlobalSize: FfiBigSymbol
  GlobalFree: FfiSymbol
  GetLastError: FfiSymbol
}

export function windowsClipboardUser32Declaration(types: {
  ptr: unknown
  u32: unknown
  u64: unknown
  i32: unknown
}): Record<string, { args: readonly unknown[]; returns: unknown }> {
  return {
    // hWndNewOwner HWND (NULL = the current task) -> BOOL
    OpenClipboard: { args: [types.u64], returns: types.i32 },
    CloseClipboard: { args: [], returns: types.i32 },
    EmptyClipboard: { args: [], returns: types.i32 },
    // uFormat UINT -> BOOL
    IsClipboardFormatAvailable: { args: [types.u32], returns: types.i32 },
    // uFormat UINT -> HANDLE (HGLOBAL under CF_UNICODETEXT)
    GetClipboardData: { args: [types.u32], returns: types.ptr },
    // uFormat UINT, hMem HANDLE -> HANDLE (the system owns the memory on success)
    SetClipboardData: { args: [types.u32, types.ptr], returns: types.ptr },
  }
}

export function windowsClipboardKernel32Declaration(types: {
  ptr: unknown
  u32: unknown
  u64: unknown
  i32: unknown
}): Record<string, { args: readonly unknown[]; returns: unknown }> {
  return {
    // uFlags UINT, dwBytes SIZE_T -> HGLOBAL
    GlobalAlloc: { args: [types.u32, types.u64], returns: types.ptr },
    // hMem HGLOBAL -> LPVOID
    GlobalLock: { args: [types.ptr], returns: types.ptr },
    // hMem HGLOBAL -> BOOL
    GlobalUnlock: { args: [types.ptr], returns: types.i32 },
    // hMem HGLOBAL -> SIZE_T
    GlobalSize: { args: [types.ptr], returns: types.u64 },
    // hMem HGLOBAL -> HGLOBAL (NULL on success)
    GlobalFree: { args: [types.ptr], returns: types.ptr },
    GetLastError: { args: [], returns: types.u32 },
  }
}

/** CF_UNICODETEXT is a NUL-terminated UTF-16LE string; the first NUL code unit ends it. */
export function decodeUnicodeClipboardText(bytes: Uint8Array): string {
  let end = bytes.byteLength - (bytes.byteLength % 2)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  for (let at = 0; at < end; at += 2) {
    if (view.getUint16(at, true) === 0) {
      end = at
      break
    }
  }
  return new TextDecoder("utf-16le").decode(bytes.subarray(0, end))
}

export function encodeUnicodeClipboardText(text: string): Uint8Array {
  const body = Buffer.from(text, "utf16le")
  const bytes = new Uint8Array(body.byteLength + 2)
  bytes.set(body, 0)
  return bytes
}

function resolveBunFfi(): FfiModule {
  const mod =
    typeof process.getBuiltinModule === "function"
      ? (process.getBuiltinModule("bun:ffi") as Partial<FfiModule> | undefined)
      : undefined
  if (
    !mod ||
    typeof mod.dlopen !== "function" ||
    typeof mod.ptr !== "function" ||
    typeof mod.toBuffer !== "function" ||
    !mod.FFIType
  ) {
    throw new Error("Windows clipboard: bun:ffi is not available in this runtime")
  }
  return mod as FfiModule
}

/** Production Win32 clipboard backed by user32.dll + kernel32.dll via bun:ffi. */
export function loadWindowsClipboardOs(): WindowsClipboardOs {
  if (process.platform !== "win32") {
    throw new Error("Windows clipboard fixture is only available on Windows")
  }
  const ffi = resolveBunFfi()
  const t = ffi.FFIType
  const user32 = ffi.dlopen(
    "user32.dll",
    windowsClipboardUser32Declaration({ ptr: t.ptr, u32: t.u32, u64: t.u64, i32: t.i32 }),
  ).symbols as unknown as ClipboardUser32Symbols
  const kernel32 = ffi.dlopen(
    "kernel32.dll",
    windowsClipboardKernel32Declaration({ ptr: t.ptr, u32: t.u32, u64: t.u64, i32: t.i32 }),
  ).symbols as unknown as ClipboardKernel32Symbols

  const raw = (value: number | bigint): never => value as never
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

  // Another process (a clipboard manager or the terminal itself) can hold the clipboard open
  // briefly; OpenClipboard then fails with ERROR_ACCESS_DENIED, so retry a short bounded window.
  async function openClipboard(): Promise<void> {
    for (let attempt = 1; attempt <= CLIPBOARD_OPEN_ATTEMPTS; attempt++) {
      if (user32.OpenClipboard(raw(0n)) !== 0) return
      const error = kernel32.GetLastError()
      if (error !== ERROR_ACCESS_DENIED || attempt === CLIPBOARD_OPEN_ATTEMPTS) {
        throw new Error(
          `Windows clipboard: OpenClipboard failed after ${String(attempt)} attempt(s) (GetLastError ${String(error)})`,
        )
      }
      await sleep(CLIPBOARD_RETRY_MS)
    }
  }

  return {
    async readText(): Promise<string> {
      await openClipboard()
      try {
        if (user32.IsClipboardFormatAvailable(raw(CF_UNICODETEXT)) === 0) return ""
        const data = user32.GetClipboardData(raw(CF_UNICODETEXT))
        if (data === 0) return ""
        const size = Number(kernel32.GlobalSize(raw(data)))
        if (!Number.isSafeInteger(size) || size <= 0) return ""
        const locked = kernel32.GlobalLock(raw(data))
        if (locked === 0) {
          throw new Error(`Windows clipboard: GlobalLock failed (GetLastError ${String(kernel32.GetLastError())})`)
        }
        try {
          return decodeUnicodeClipboardText(ffi.toBuffer(locked, 0, size))
        } finally {
          kernel32.GlobalUnlock(raw(data))
        }
      } finally {
        user32.CloseClipboard()
      }
    },

    async writeText(text: string): Promise<void> {
      const bytes = encodeUnicodeClipboardText(text)
      await openClipboard()
      let allocated = 0
      try {
        if (user32.EmptyClipboard() === 0) {
          throw new Error(`Windows clipboard: EmptyClipboard failed (GetLastError ${String(kernel32.GetLastError())})`)
        }
        allocated = kernel32.GlobalAlloc(raw(GMEM_MOVEABLE), raw(BigInt(bytes.byteLength)))
        if (allocated === 0) {
          throw new Error(
            `Windows clipboard: GlobalAlloc(${String(bytes.byteLength)}) failed (GetLastError ${String(kernel32.GetLastError())})`,
          )
        }
        const locked = kernel32.GlobalLock(raw(allocated))
        if (locked === 0) {
          throw new Error(`Windows clipboard: GlobalLock failed (GetLastError ${String(kernel32.GetLastError())})`)
        }
        try {
          ffi.toBuffer(locked, 0, bytes.byteLength).set(bytes)
        } finally {
          kernel32.GlobalUnlock(raw(allocated))
        }
        if (user32.SetClipboardData(raw(CF_UNICODETEXT), raw(allocated)) === 0) {
          throw new Error(
            `Windows clipboard: SetClipboardData failed (GetLastError ${String(kernel32.GetLastError())})`,
          )
        }
        // The system owns the global memory once SetClipboardData accepts it.
        allocated = 0
      } finally {
        if (allocated !== 0) kernel32.GlobalFree(raw(allocated))
        user32.CloseClipboard()
      }
    },

    async clear(): Promise<void> {
      await openClipboard()
      try {
        if (user32.EmptyClipboard() === 0) {
          throw new Error(`Windows clipboard: EmptyClipboard failed (GetLastError ${String(kernel32.GetLastError())})`)
        }
      } finally {
        user32.CloseClipboard()
      }
    },
  }
}

export interface WindowsClipboardAdapterInput {
  /** The app id this clipboard belongs to, the same id the run's subject carries. */
  readonly appId: string
  readonly assertOwned: () => Promise<void>
  /** Injection seam for tests; production loads the Win32 clipboard. */
  readonly os?: WindowsClipboardOs
  /**
   * The disposable-host fact (#30724): a fresh github-hosted-runner clipboard holds nothing worth
   * preserving, so the arm writes its own sentinel first, restores it around each probe, and leaves
   * the clipboard empty when the run ends.
   */
  readonly disposableHost?: { readonly receiptKind: "github-hosted-runner" }
  /** The app's pinned clipboard-read default for this run's version. */
  readonly readDefault?: { readonly posture: "ask" | "deny" | "absent"; readonly source: string }
  readonly readDefaultRefusal?: string
  /**
   * Arms the terminal's one-shot clipboard-read grant through the owned test seam. Its presence opts the
   * adapter into an ALLOW profile, so a granted reading is never presented as the app's shipped default
   * (which asks). Absent: default profile, nothing is armed.
   */
  readonly grantRead?: () => Promise<void>
  /**
   * Arms the terminal's one-shot clipboard-read grant through the owned test seam. Present only when the
   * run drives a Wintty seam that can answer the prompt; the adapter is then an ALLOW profile, so the
   * reading is never presented as the app's shipped default (which asks).
   */
  readonly grantRead?: () => Promise<void>
}

export async function createWindowsClipboardAdapter(
  input: WindowsClipboardAdapterInput,
): Promise<Omit<LinuxClipboardAdapter, "readTitle">> {
  if (input.disposableHost === undefined) {
    throw new Error(
      "Windows clipboard adapter is built only for a github-hosted-runner disposable host; a person's or owned machine's clipboard is not overwritten",
    )
  }
  const disposable = input.disposableHost
  const os = input.os ?? loadWindowsClipboardOs()
  const sentinel = "terminfo owned clipboard " + randomUUID()
  await input.assertOwned()
  await os.writeText(sentinel)
  const baseline = sentinel
  const granted = input.grantRead !== undefined
  const profile = granted ? "allow" : "default"
  const permissions = granted
    ? "clipboard: read=allow (seam grant, one OSC 52 read, not remembered),write=allow; OSC52: write=run,read=run"
    : "clipboard: read=ask,write=allow; OSC52: write=run,read=not-run"
  const readProfile = granted
    ? { profile, setting: "seam:clipboard-answer (one OSC 52 read, Allow, not remembered)" }
    : undefined
  const traceEvent = (trace: (event: ClipboardTraceEvent) => void, kind: ClipboardTraceEvent["kind"], text: string) => {
    // Length only: a digest of foreign text is a guessable fingerprint, so no sha256 is recorded.
    trace({ kind, at: new Date().toISOString(), length: text.length })
  }
  const transaction = createClipboardTransaction(
    baseline,
    {
      async readText(trace, kind, verify) {
        await input.assertOwned()
        await verify()
        const text = await os.readText()
        traceEvent(trace, kind, text)
        return text
      },
      async writeText(text, trace, kind, verify) {
        await input.assertOwned()
        await verify()
        await os.writeText(text)
        traceEvent(trace, kind, text)
      },
    },
    {
      foreignReadDigest: "omit",
      ...(input.readDefault && { readDefault: input.readDefault }),
      ...(input.readDefaultRefusal && { readDefaultRefusal: input.readDefaultRefusal }),
      ...(readProfile && { readProfile }),
    },
  )
  const withClipboardFixture: LinuxClipboardAdapter["withClipboardFixture"] = async (work, trace, verify) => {
    await input.assertOwned()
    const roundtrip = await os.readText()
    if (roundtrip !== sentinel) {
      const reason =
        `Disposable clipboard sentinel self-roundtrip failed on a ${disposable.receiptKind}: wrote a ` +
        `${Buffer.byteLength(sentinel)}-byte sentinel and read back ${Buffer.byteLength(roundtrip)} bytes ` +
        "that are not it, so no clipboard grade under this configuration can be trusted"
      return { pass: false, note: reason, tests: [{ id: "criterion", status: "probe-invalid" as const, reason }] }
    }
    if (granted) await input.grantRead!()
    return transaction(work, trace, verify)
  }
  return {
    profile,
    pasteboard: "windows",
    pasteboardApp: input.appId,
    config: null,
    permissions,
    summary: JSON.stringify({
      platform: "win32",
      pasteboard: "windows",
      pasteboardApp: input.appId,
      disposableHost: disposable,
      profile,
      permissions,
      ...(readProfile && { readProfile }),
      sentinelSha256: createHash("sha256").update(sentinel).digest("hex"),
    }),
    assertOwned: input.assertOwned,
    withClipboardFixture,
    async dispose() {
      try {
        await input.assertOwned()
      } catch (error) {
        console.error(
          `windows disposable clipboard: not cleared; the run no longer owns its host (${error instanceof Error ? error.message : String(error)})`,
        )
        return
      }
      await os.clear()
    },
  }
}
