/**
 * @failure A terminal that starts several surfaces has several console hosts, so "the only child" refuses and the ownership witness is denied its read.
 * @level l1
 * @consumer windows-console-cells.ts `consoleHostsSharingImage`, called from the owned arm when the terminal has more than one console-host child.
 * @testonly none
 */
import { expect, test } from "vitest"
import { consoleHostsSharingImage, type WindowsProcessRow } from "./windows-console-cells.ts"

// The cell read never uses the host's pid: it reads this process's own CONOUT$, and the record's
// ConsoleBufferOwner carries image, path and digest, never a pid. So when every candidate runs the
// same image, the citation a read would make is the same whichever candidate served the console.
// The pid is only how the path is looked up; it is not claimed.

const row = (pid: number, ppid: number, comm: string): WindowsProcessRow => ({ pid, ppid, comm })
const terminal = row(400, 312, "Wintty.exe")
const openA = row(700, 400, "OpenConsole.exe")
const openB = row(800, 400, "OpenConsole.exe")
const classic = row(900, 400, "conhost.exe")

const SYSTEM32 = "C:\\Windows\\System32\\OpenConsole.exe"
const at = (path: string) => ({ status: "named" as const, createdAt: 1n, path })
const sameImage = () => at(SYSTEM32)

test("two hosts of one image are named, and the pid is one of the candidates, not an invention", () => {
  const r = consoleHostsSharingImage([openA, openB], sameImage)
  expect(r.status).toBe("named")
  expect(r.status === "named" && r.host.image).toBe("OpenConsole.exe")
  expect(r.status === "named" && [700, 800]).toContain(r.status === "named" ? r.host.pid : 0)
})

test("the path reader is asked for EVERY candidate: one unexamined candidate would break the proof", () => {
  const asked: number[] = []
  consoleHostsSharingImage([openA, openB], (pid) => {
    asked.push(pid)
    return sameImage()
  })
  expect(asked.sort((a, b) => a - b)).toEqual([700, 800])
})

test("candidates at DIFFERENT paths refuse by name, listing both", () => {
  const r = consoleHostsSharingImage([openA, openB], (pid) =>
    pid === 800 ? at("C:\\Other\\OpenConsole.exe") : sameImage(),
  )
  expect(r.status).toBe("refused")
  expect(r.status === "refused" && r.reason).toMatch(/System32.*Other|Other.*System32/u)
})

test("a different image name among the candidates refuses: a classic conhost beside an OpenConsole", () => {
  const r = consoleHostsSharingImage([openA, classic], sameImage)
  expect(r.status).toBe("refused")
  expect(r.status === "refused" && r.reason).toMatch(/different images/u)
})

test("a candidate whose path cannot be read refuses by name; it is not skipped", () => {
  const r = consoleHostsSharingImage([openA, openB], (pid) =>
    pid === 800 ? { status: "refused" as const, reason: "access denied" } : sameImage(),
  )
  expect(r.status).toBe("refused")
  expect(r.status === "refused" && r.reason).toMatch(/800/u)
})

test("no candidates refuses by name", () => {
  expect(consoleHostsSharingImage([], sameImage).status).toBe("refused")
})

test("a row that is not a console host image is not a candidate", () => {
  const r = consoleHostsSharingImage([terminal], sameImage)
  expect(r.status).toBe("refused")
})
