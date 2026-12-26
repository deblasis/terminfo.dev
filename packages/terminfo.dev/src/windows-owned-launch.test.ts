/**
 * @failure An owned Windows launch runs unowned: the claim is not one absolute exe path, the run id differs, or a second process carries the image.
 * @level l1
 * @consumer parseWindowsOwnedLaunch, launchRunIdMismatch and requireSingleProcessWithImage in windows-owned-launch.ts.
 * @testonly none
 */
import { describe, expect, test } from "vitest"
import {
  launchRunIdMismatch,
  parseWindowsOwnedLaunch,
  requireSingleProcessWithImage,
  WINDOWS_OWNED_LAUNCH_ENV,
} from "./windows-owned-launch.ts"

const RUN = "0123456789abcdef0123456789abcdef"
const exe = "C:\\fixture\\Wintty.exe"

const row = (pid: number, ppid: number, comm: string) => ({ pid, ppid, comm })

/** A table where Wintty.exe (pid 400) spawned powershell (500) which spawned bun (600). */
const oneInstance = [
  row(600, 500, "bun.exe"),
  row(500, 400, "powershell.exe"),
  row(400, 312, "Wintty.exe"),
  row(312, 1, "explorer.exe"),
]

describe("the owned Windows launch claim", () => {
  test("the claim is one absolute exe path and nothing else", () => {
    expect(parseWindowsOwnedLaunch(exe)).toEqual({ executablePath: exe })
    expect(parseWindowsOwnedLaunch("Wintty.exe")).toBeUndefined()
    expect(parseWindowsOwnedLaunch("")).toBeUndefined()
    expect(parseWindowsOwnedLaunch(undefined)).toBeUndefined()
    expect(parseWindowsOwnedLaunch("C:relative\\Wintty.exe")).toBeUndefined()
    expect(WINDOWS_OWNED_LAUNCH_ENV).toBe("TERMINFO_OWNED_WINDOWS_LAUNCH")
  })

  test("the launch run id must be this run's, from the terminal's own test-origin variable", () => {
    expect(launchRunIdMismatch(RUN, RUN)).toBeUndefined()
    expect(launchRunIdMismatch(RUN, undefined)).toBe(
      "WINTTY_TEST_RUN_ID is not set, so this collector was not started by the measurement launch",
    )
    expect(launchRunIdMismatch(RUN, "ffffffffffffffffffffffffffffffff")).toBe(
      "WINTTY_TEST_RUN_ID differs from TERMINFO_RUN_ID, so this collector belongs to another launch",
    )
    expect(launchRunIdMismatch(RUN, "")).toMatch(/not set/u)
  })
})

describe("one instance of the launched image", () => {
  const image = (pid: number) => ({ pid, executablePath: exe })

  test("exactly one process carrying the image is the owner", () => {
    expect(requireSingleProcessWithImage(oneInstance, exe, (pid) => (pid === 400 ? image(400) : undefined))).toEqual({
      pid: 400,
      executablePath: exe,
    })
  })

  test("a second Wintty of the same build anywhere on the machine refuses, naming both pids", () => {
    const two = [...oneInstance, row(401, 312, "Wintty.exe")]
    const paths = (pid: number) => (pid === 400 || pid === 401 ? image(pid) : undefined)
    expect(() => requireSingleProcessWithImage(two, exe, paths)).toThrow(/400.*401|401.*400/u)
  })

  test("a candidate whose image path cannot be read refuses instead of being skipped", () => {
    const opaque = [...oneInstance, row(401, 312, "Wintty.exe")]
    const paths = (pid: number) => (pid === 400 ? image(400) : undefined)
    expect(() => requireSingleProcessWithImage(opaque, exe, paths)).toThrow(/401/u)
  })

  test("a Wintty of another build is not this launch's and does not count", () => {
    const other = [...oneInstance, row(402, 312, "Wintty.exe")]
    const paths = (pid: number) => {
      if (pid === 402) return { pid, executablePath: "C:\\other\\Wintty.exe" }
      return pid === 400 ? image(400) : undefined
    }
    expect(requireSingleProcessWithImage(other, exe, paths)?.pid).toBe(400)
  })

  test("no process carrying the image refuses, and says what the image was", () => {
    expect(() => requireSingleProcessWithImage([row(600, 1, "bun.exe")], exe, () => undefined)).toThrow(/Wintty\.exe/u)
  })

  test("the comparison of paths ignores case, as Windows does", () => {
    const paths = () => ({ pid: 400, executablePath: "c:\\FIXTURE\\wintty.exe" })
    expect(requireSingleProcessWithImage(oneInstance, exe, paths)?.pid).toBe(400)
  })
})
