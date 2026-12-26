/**
 * @failure The Windows window census refuses the console window a run is bound to, so classic conhost keeps grading as if it had no window; or a console handle widens the census for a run that passed none. A hosted measurement installs its pixel capture while the measured app's splash window is still up, refuses it for "2 candidates", and reports a run with no pixel route (49680165943 read 130 supported against 185 on identical code).
 * @level l2
 * @consumer Windows pixel capture on the classic conhost arm (#41648) and the GitHub-hosted Windows measurement collector's pixel route (windows-capture.ts).
 * @testonly none
 * @reach none
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "vitest"
import {
  createWindowsCapture,
  selectWindowsCaptureWindow,
  type Win32CaptureOs,
  type Win32CaptureWindow,
} from "./windows-capture.ts"

const APP_PID = 6112
const CONSOLE_PID = 660
const CONSOLE_HWND = 0x30182n
const OTHER_HWND = 0x40100n

const consoleWindow = (over: Partial<Win32CaptureWindow> = {}): Win32CaptureWindow => ({
  hwnd: CONSOLE_HWND,
  ownerPid: CONSOLE_PID,
  visible: true,
  iconic: false,
  className: "ConsoleWindowClass",
  dpi: 96,
  client: { width: 960, height: 480 },
  window: { x: 0, y: 0, width: 976, height: 519 },
  ...over,
})

const fakeOs = (rows: () => readonly Win32CaptureWindow[], asked: (bigint | undefined)[]) =>
  ({
    enumerateOwnedWindows(appPid: number, consoleHwnd?: bigint): Win32CaptureWindow[] {
      expect(appPid).toBe(APP_PID)
      asked.push(consoleHwnd)
      return [...rows()]
    },
    captureClientBgra(_hwnd: bigint, width: number, height: number): Uint8Array {
      return new Uint8Array(width * height * 4)
    },
    windowTitle(): string {
      return ""
    },
  }) satisfies Win32CaptureOs

const checkpoint = (featureId: string) => ({ featureId, role: "target" as const, label: featureId })

test("selects the console window this run is bound to, though another process owns it", () => {
  const census = selectWindowsCaptureWindow([consoleWindow()], APP_PID, CONSOLE_HWND, CONSOLE_HWND)
  expect(census.selected.window.hwnd).toBe(CONSOLE_HWND)
  expect(census.selected.disposition).toBe("selected")
})

test("refuses the bound console window when the run passes no console handle", () => {
  expect(() => selectWindowsCaptureWindow([consoleWindow()], APP_PID)).toThrow("found 0 candidates")
})

test("still refuses a bound handle that is absent from a census taken without a console handle", () => {
  expect(() => selectWindowsCaptureWindow([consoleWindow()], APP_PID, CONSOLE_HWND)).toThrow("no longer present")
})

test("selects the console window beside a visible window of the measured app, which it names a rival", () => {
  const appWindow = consoleWindow({ hwnd: OTHER_HWND, ownerPid: APP_PID, className: "BunWindowClass" })
  const census = selectWindowsCaptureWindow([consoleWindow(), appWindow], APP_PID, CONSOLE_HWND, CONSOLE_HWND)
  expect(census.selected.window.hwnd).toBe(CONSOLE_HWND)
  expect(census.ownedWindows.find((row) => row.window.hwnd === OTHER_HWND)?.disposition).toBe("rival")
})

test("refuses a bound console window that is hidden", () => {
  expect(() =>
    selectWindowsCaptureWindow([consoleWindow({ visible: false })], APP_PID, CONSOLE_HWND, CONSOLE_HWND),
  ).toThrow("is unusable (hidden)")
})

test("asks the window list with the bound console handle at install and twice for each picture", async () => {
  const directory = mkdtempSync(join(tmpdir(), "conhost-capture-"))
  try {
    const asked: (bigint | undefined)[] = []
    const capture = await createWindowsCapture(directory, {
      appPid: APP_PID,
      consoleHwnd: CONSOLE_HWND,
      os: fakeOs(() => [consoleWindow()], asked),
      onRetained: () => {},
    })
    expect(capture.windowId).toBe("0x30182")
    expect(asked).toEqual([CONSOLE_HWND])
    await capture.captureRaw(checkpoint("conhost.window"))
    expect(asked).toEqual([CONSOLE_HWND, CONSOLE_HWND, CONSOLE_HWND])
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("refuses a picture when the console window's owner changes between the start and the picture", async () => {
  const directory = mkdtempSync(join(tmpdir(), "conhost-owner-"))
  try {
    let ownerPid = CONSOLE_PID
    const asked: (bigint | undefined)[] = []
    const capture = await createWindowsCapture(directory, {
      appPid: APP_PID,
      consoleHwnd: CONSOLE_HWND,
      os: fakeOs(() => [consoleWindow({ ownerPid })], asked),
      onRetained: () => {},
    })
    ownerPid = 777
    await expect(capture.captureRaw(checkpoint("conhost.window"))).rejects.toThrow("changed during capture")
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

// Every row below is copied from the censuses the collector itself recorded. The void run's
// refusal line (49680165943) lists the app's owned windows at install time; the good run's
// capture traces (49681197554, all 1162 of them) never contain a splash at all: it is destroyed,
// not hidden, so a window that is still up at one instant is gone at the next.
function window(
  partial: Partial<Win32CaptureWindow> & Pick<Win32CaptureWindow, "hwnd" | "className">,
): Win32CaptureWindow {
  return {
    ownerPid: APP_PID,
    visible: false,
    iconic: false,
    dpi: 96,
    client: { width: 0, height: 0 },
    window: { x: 0, y: 0, width: 0, height: 0 },
    ...partial,
  }
}

const HIDDEN_HELPERS: Win32CaptureWindow[] = [
  window({ hwnd: 0x2017cn, className: "IME" }),
  window({ hwnd: 0x40216n, className: "MSCTFIME UI" }),
  window({ hwnd: 0x5018en, className: "IME" }),
  // The main window's hidden XAML island: same class as the visible main window, zero client.
  window({ hwnd: 0x900a0n, className: "WinUIDesktopWin32WindowClass", client: { width: 768, height: 511 } }),
]

const MAIN = window({
  hwnd: 0x2018an,
  className: "WinUIDesktopWin32WindowClass",
  visible: true,
  client: { width: 752, height: 511 },
  window: { x: 104, y: 104, width: 768, height: 519 },
})

const SPLASH = window({
  hwnd: 0x11020an,
  className: "WinttySplash",
  visible: true,
  client: { width: 768, height: 519 },
  window: { x: 104, y: 104, width: 768, height: 519 },
})

test("the selector refuses two visible non-zero-client windows by name, splash or not", () => {
  expect(() => selectWindowsCaptureWindow([...HIDDEN_HELPERS, SPLASH, MAIN], APP_PID)).toThrow(
    /requires one owned visible non-zero-client window.*found 2 candidates/,
  )
})

test("the selector takes the one visible non-zero-client window once the splash is gone", () => {
  const census = selectWindowsCaptureWindow([...HIDDEN_HELPERS, MAIN], APP_PID)
  expect(census.selected.window.hwnd).toBe(MAIN.hwnd)
})

test("install waits out a splash window that is still up at the first enumeration (49680165943)", async () => {
  let enumerations = 0
  const os = {
    // The splash is up for the first three enumerations, then destroyed, as hosted runs show.
    enumerateOwnedWindows: () => {
      enumerations += 1
      return enumerations <= 3 ? [...HIDDEN_HELPERS, SPLASH, MAIN] : [...HIDDEN_HELPERS, MAIN]
    },
    windowTitle: () => "wintty",
    captureClientBgra: () => {
      throw new Error("the install path captures nothing")
    },
  }
  const directory = mkdtempSync(join(tmpdir(), "windows-capture-splash-"))
  try {
    const capture = await createWindowsCapture(directory, {
      appPid: APP_PID,
      os,
      // The splash is up for three polls; the bound only has to outlast them.
      settleMs: 2000,
      onRetained: () => {},
    })
    expect(capture.windowId).toBe("0x2018a")
    expect(enumerations).toBeGreaterThan(3)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("install still refuses two visible windows that both stay up", async () => {
  let enumerations = 0
  const os = {
    enumerateOwnedWindows: () => {
      enumerations += 1
      return [...HIDDEN_HELPERS, SPLASH, MAIN]
    },
    windowTitle: () => "wintty",
    captureClientBgra: () => {
      throw new Error("the install path captures nothing")
    },
  }
  const directory = mkdtempSync(join(tmpdir(), "windows-capture-rivals-"))
  try {
    await expect(
      // A short bound: the wait must end well inside the test timeout, then refuse by name.
      createWindowsCapture(directory, { appPid: APP_PID, os, settleMs: 300, onRetained: () => {} }),
    ).rejects.toThrow(/found 2 candidates.*WinttySplash/)
    // Bounded: the wait ends, it does not spin for ever on a window that never leaves.
    expect(enumerations).toBeLessThan(1000)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
