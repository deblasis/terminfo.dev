/**
 * The launch claim of the owned Windows arm, reduced to what can be checked without a live process.
 *
 * The hosted Windows arm trusts a github-hosted-runner receipt for every launch fact. The owned arm
 * has no receipt and must not forge one: the receipt claims a disposable VM, and this machine is a
 * real desktop. So it measures its own launch instead, from three facts a collector can read about
 * itself and its process table. Nothing here starts a process at module load; every table and every
 * path reader is injected, so each refusal is testable off Windows.
 *
 * What the arm claims, and no more: "this collector was started by the terminal process this launch
 * started, and that process is the only one running this image". It claims nothing about the machine.
 */
import { win32 } from "node:path"
import type { WindowsProcessRow } from "./windows-process-ancestry.ts"

/** The variable the launch script exports to name the executable it started. */
export const WINDOWS_OWNED_LAUNCH_ENV = "TERMINFO_OWNED_WINDOWS_LAUNCH" as const

export interface WindowsOwnedLaunch {
  /** The image the launch started, as an absolute Win32 path. */
  readonly executablePath: string
}

/**
 * The claim is one absolute path. A bare name would match whichever image comes first on `PATH`, and
 * a drive-relative one resolves against a current directory the collector did not choose.
 */
export function parseWindowsOwnedLaunch(value: string | undefined): WindowsOwnedLaunch | undefined {
  const trimmed = value?.trim()
  if (!trimmed) return undefined
  if (!win32.isAbsolute(trimmed)) return undefined
  if (trimmed.includes("\0")) return undefined
  return { executablePath: win32.normalize(trimmed) }
}

/**
 * The run id the terminal was started with must be this run's. The launch script sets both
 * variables; a collector typed into any Wintty window has either no `WINTTY_TEST_RUN_ID` or a
 * different one. Returns the refusal sentence, or undefined when the two agree.
 */
export function launchRunIdMismatch(runId: string, terminalRunId: string | undefined): string | undefined {
  const theirs = terminalRunId?.trim()
  if (!theirs) {
    return "WINTTY_TEST_RUN_ID is not set, so this collector was not started by the measurement launch"
  }
  if (theirs !== runId) {
    return "WINTTY_TEST_RUN_ID differs from TERMINFO_RUN_ID, so this collector belongs to another launch"
  }
  return undefined
}

/** Windows compares paths without case; a trailing separator means a directory, not an image. */
const sameImage = (left: string, right: string): boolean =>
  win32.normalize(left).toLowerCase() === win32.normalize(right).toLowerCase()

export interface ImageOwner {
  readonly pid: number
  readonly executablePath: string
}

/**
 * The one process in the whole table that runs the launched image. Every process whose name could be
 * the image is asked for its real path, so a second build of the same program is told apart from a
 * second copy of this one. Two copies of this image refuse: the launch isolated one instance, and a
 * second one means that isolation did not hold, so nothing here may speak for "the" terminal.
 */
export function requireSingleProcessWithImage(
  rows: readonly WindowsProcessRow[],
  executablePath: string,
  imagePath: (pid: number) => { readonly executablePath: string } | undefined,
  candidate: (row: WindowsProcessRow) => boolean = (row) =>
    win32.basename(executablePath).toLowerCase() === row.comm.toLowerCase(),
): ImageOwner {
  const owners: ImageOwner[] = []
  for (const row of rows) {
    if (!candidate(row)) continue
    const path = imagePath(row.pid)
    if (path === undefined) {
      throw new Error(
        `Cannot read the image path of ${row.comm} pid ${String(row.pid)}, so this run cannot tell whether it runs the launched image`,
      )
    }
    if (sameImage(path.executablePath, executablePath)) {
      owners.push({ pid: row.pid, executablePath: path.executablePath })
    }
  }
  const base = win32.basename(executablePath)
  if (owners.length === 0) {
    throw new Error(`No process in the table runs the launched image ${JSON.stringify(executablePath)}`)
  }
  if (owners.length > 1) {
    throw new Error(
      `${String(owners.length)} processes run ${base} from this launch (${owners.map((owner) => `pid ${String(owner.pid)}`).join(", ")}); ` +
        "the launch isolates one instance, so this run cannot say which one is the subject",
    )
  }
  return owners[0] as ImageOwner
}
