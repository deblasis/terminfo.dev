/**
 * @failure The arm names a console host that is not this collector's, so its cell read is another console's.
 * @level l1
 * @consumer windows-console-cells.ts `consoleHostForConsole`, used by the owned and hosted Windows arms.
 * @testonly none
 */
import { expect, test } from "vitest"
import { consoleHostForConsole, type WindowsProcessRow } from "./windows-console-cells.ts"

// Wintty starts two surfaces, so the terminal pid has two OpenConsole.exe children and the
// "only child of the terminal" rule refused in every run, which refused 85 rows. The host that
// matters is the one attached to THIS console. `GetConsoleProcessList` lists the pids on it; the
// host is the one of them whose image is a console host.

const row = (pid: number, ppid: number, comm: string): WindowsProcessRow => ({ pid, ppid, comm })
const table = [
  row(400, 312, "Wintty.exe"),
  row(500, 400, "pwsh.exe"),
  row(600, 500, "bun.exe"),
  row(700, 400, "OpenConsole.exe"), // the first surface's host
  row(800, 400, "OpenConsole.exe"), // the second surface's host
  row(900, 1, "conhost.exe"),
]

test("the host is the one console-host image among the pids on THIS console", () => {
  expect(consoleHostForConsole([600, 500, 800], table)).toEqual({
    status: "named",
    host: { image: "OpenConsole.exe", pid: 800, ppid: 400 },
  })
})

test("a second surface's host is not mistaken for this one", () => {
  const other = consoleHostForConsole([600, 500, 700], table)
  expect(other.status === "named" && other.host.pid).toBe(700)
})

test("two console hosts on one console refuse by name, listing both", () => {
  const r = consoleHostForConsole([600, 700, 800], table)
  expect(r.status).toBe("refused")
  expect(r.status === "refused" && r.reason).toMatch(/700.*800|800.*700/u)
})

test("no console host among the pids refuses by name", () => {
  const r = consoleHostForConsole([600, 500], table)
  expect(r.status).toBe("refused")
  expect(r.status === "refused" && r.reason).toMatch(/OpenConsole\.exe|conhost\.exe/u)
})

test("a classic conhost is a console host, and image names ignore case", () => {
  const upper = table.map((x) => (x.pid === 900 ? row(900, 1, "CONHOST.EXE") : x))
  const r = consoleHostForConsole([600, 900], upper)
  expect(r.status === "named" && r.host.image).toBe("conhost.exe")
})

test("a pid on the console that the table does not list is skipped, not an error", () => {
  const r = consoleHostForConsole([600, 4242, 800], table)
  expect(r.status === "named" && r.host.pid).toBe(800)
})

test("an empty pid list refuses by name", () => {
  const r = consoleHostForConsole([], table)
  expect(r.status).toBe("refused")
  expect(r.status === "refused" && r.reason).toMatch(/no process/u)
})
