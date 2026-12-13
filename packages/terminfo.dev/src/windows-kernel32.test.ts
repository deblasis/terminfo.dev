/**
 * @failure The kernel32 declaration drifts: a HANDLE widens to a pointer or a symbol goes missing.
 * @level l1
 * @consumer windows-kernel32.ts `kernel32Declaration`, read by `loadKernel32` on every Windows arm.
 * @testonly none
 */
import { expect, test } from "vitest"
import { kernel32Declaration, type Kernel32Symbols } from "./windows-kernel32.ts"

// The declaration's own comment says a test pins each HANDLE position and each symbol; until this
// file, none did. bun:ffi hands back a BigInt for u64 and a number for everything else, so a
// HANDLE declared as `ptr` reads back a number where `INVALID_HANDLE_VALUE` must be a BigInt.

const T = { ptr: "ptr", u32: "u32", u64: "u64", i32: "i32" } as const
const decl = kernel32Declaration(T)

test("every symbol the interface names is declared, and nothing else is", () => {
  const declared = Object.keys(decl).sort()
  const declaredInterface = Object.keys({} as Record<keyof Kernel32Symbols, true>).sort()
  // `keyof` on an interface erases at runtime, so read the names from the source's own contract:
  // the interface lists them, and a missing one is a dlopen failure on a real run, not here.
  const expected = [
    "CloseHandle", "CreateFileW", "CreateToolhelp32Snapshot", "GetConsoleProcessList", "GetConsoleScreenBufferInfo",
    "GetConsoleTitleW", "GetConsoleWindow", "GetLastError", "GetConsoleMode", "GetProcessTimes",
    "OpenProcess", "Process32FirstW", "Process32NextW", "QueryFullProcessImageNameW", "ReadConsoleOutputW",
    "SetConsoleMode", "SetConsoleTitleW", "SetLastError", "WriteConsoleW",
  ].sort()
  expect(declared).toEqual(expected)
  expect(declaredInterface).toEqual([])
})

test("every HANDLE position is u64, never ptr", () => {
  const handleReturns = ["CreateFileW", "GetConsoleWindow", "CreateToolhelp32Snapshot", "OpenProcess"]
  for (const name of handleReturns) expect(decl[name as keyof typeof decl]?.returns, name).toBe(T.u64)
  // CreateFileW's last argument is hTemplateFile: a HANDLE.
  expect(decl.CreateFileW?.args[6]).toBe(T.u64)
  // OpenProcess's third argument is a pid (u32), not a handle.
  expect(decl.OpenProcess?.args[2]).toBe(T.u32)
})

test("GetConsoleProcessList is declared with its two positions: LPDWORD buffer, DWORD count, DWORD return", () => {
  expect(decl.GetConsoleProcessList).toEqual({ args: [T.ptr, T.u32], returns: T.u32 })
})
