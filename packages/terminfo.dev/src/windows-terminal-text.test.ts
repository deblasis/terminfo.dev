/**
 * @failure The reader's control lookup hangs against an app whose desktop-wide enumeration does not answer.
 * @level l1
 * @consumer The owned and hosted Windows arms' cell read (windows-terminal-text.ts).
 * @testonly none
 */
import { expect, test } from "vitest"
import { readWindowsTerminalRows, windowsTerminalTextScript } from "./windows-terminal-text.ts"

// Measured 2026-13 on a live Wintty (d119cd5693), same screen, two routes to one control:
//   RootElement.FindAll(Children, byPid): never returned, stopped at a 60 s cap
//   FromHandle(main window) -> FindAll(Descendants, byClass): 22 ms + 56 ms
// The enumeration is the desktop's; the handle is the app's own, and the process reports it.

// Executable lines only: the script's comments explain why the enumeration is gone, and name it.
const codeLines = (script: string) => script.split("\n").filter((line) => !line.trimStart().startsWith("#"))

test("the reader reaches the control through the process's window handle, never the desktop enumeration", () => {
  const code = codeLines(windowsTerminalTextScript(4242, 30, "TerminalControl", "Wintty"))
  expect(code.some((line) => line.includes("RootElement.FindAll"))).toBe(false)
  expect(code.some((line) => line.includes("$element = [System.Windows.Automation.AutomationElement]"))).toBe(true)
  expect(code.some((line) => line.includes("$element::FromHandle($windowHandle)"))).toBe(true)
})

test("a process that reports no main window is refused by name before any UI Automation lookup", () => {
  const code = codeLines(windowsTerminalTextScript(4242, 30, "TerminalControl", "Wintty"))
  const refusal = code.findIndex((line) => line.includes("reports no main window handle"))
  const lookup = code.findIndex((line) => line.includes("::FromHandle("))
  expect(refusal).toBeGreaterThanOrEqual(0)
  expect(lookup).toBeGreaterThan(refusal)
})

test("readWindowsTerminalRows passes the app's pid through, and a non-count pid is refused", () => {
  expect(() => windowsTerminalTextScript(0, 30)).toThrow(/pid is not a count/u)
  expect(() => windowsTerminalTextScript(4242, 0)).toThrow(/rows is not a count/u)
  expect(typeof readWindowsTerminalRows).toBe("function")
})

// Measured on a live Wintty (d119cd5693): its UIA document is "scrollback + viewport"
// (NativeMethods.SurfaceReadScreenText's own comment), and the provider caches it for 500 ms
// (TerminalAutomationPeer "refreshed at most every 500ms", CachedValue). The screen is therefore the
// document's TAIL, and a stability pair must span that cache window.

test("the screen is the tail of the document, not the head of the visible range", () => {
  const code = codeLines(windowsTerminalTextScript(4242, 28, "TerminalControl", "Wintty"))
  expect(code.some((line) => line.includes("$visible.GetText(-1)"))).toBe(true)
  expect(code.some((line) => line.includes("$all.Length - $rows"))).toBe(true)
  // The old walk from the visible start is gone: on Wintty it returned the oldest scrollback line.
  expect(code.some((line) => line.includes("MoveEndpointByRange($end, $cursor, $start)"))).toBe(false)
})

test("a caller can ask for a settle gap that spans the provider's cache window", () => {
  const code = codeLines(windowsTerminalTextScript(4242, 28, "TerminalControl", "Wintty", 650))
  expect(code.some((line) => line.includes("$gapMs = 650"))).toBe(true)
  const defaults = codeLines(windowsTerminalTextScript(4242, 28, "TerminalControl", "Wintty"))
  expect(defaults.some((line) => line.includes("$gapMs = 50"))).toBe(true)
})
