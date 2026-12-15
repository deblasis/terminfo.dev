/**
 * @failure A click delivery control leaves its own release unread, so the measurement that follows reads that
 *   release as its report and never injects the event it is there to measure. A terminal that answers the wheel
 *   and the drag correctly is then graded Unsupported, and which row it costs depends only on whether the
 *   release reached the buffer before or after the measurement's read: on Wintty the same three rows were
 *   supported and unsupported across four seam runs, every failure showing `control ...M` and `report ...m`
 *   at one cell (runs 49525779044, 49529270566, 49535369672).
 * @level l1
 * @consumer altScroll1007, buttonEventMouse and xtestWheel in input.ts, through the click arm of
 *   deliveryControl; the live tty's readResponse returns on the first match and leaves the rest buffered.
 * @testonly none
 */
import { describe, expect, test } from "vitest"
import { ALL_PROBES } from "./index.ts"
import type { ProbeCallbackResult, TermProbeSource } from "./types.ts"

const PRESS = "\x1b[<0;38;12M"
const RELEASE = "\x1b[<0;38;12m"

/**
 * What the tty does, as far as a probe can see: a read runs its inject, then answers with the first match in
 * the buffer and consumes exactly through that match (tty.ts readResponse). Nothing else is taken.
 *
 * The answer follows the modes the probe wrote, as a terminal's would: a click is a press and its release, a
 * wheel is a button-4 press under SGR reporting and a cursor-up once alternate scroll is also on.
 */
function bufferedTty() {
  let buffer = ""
  const written: string[] = []
  const modes = new Set<string>()
  let wheel: "answers" | "silent" = "answers"
  const answer = (event: "click" | "wheel" | "drag"): string => {
    switch (event) {
      case "click":
        return PRESS + RELEASE
      case "wheel":
        if (wheel === "silent") return ""
        return modes.has("1007") ? "\x1b[A" : "\x1b[<64;38;12M"
      case "drag":
        return "\x1b[<32;39;12M" + RELEASE
    }
  }
  const source = {
    kind: "live",
    cols: 80,
    rows: 24,
    write(text: string) {
      written.push(text)
      for (const match of text.matchAll(/\x1b\[\?(\d+)([hl])/g)) {
        if (match[2] === "h") modes.add(match[1])
        else modes.delete(match[1])
      }
    },
    input: {
      async injectClick(button: 1 | 4 | 5) {
        buffer += answer(button === 1 ? "click" : "wheel")
      },
      async injectDrag() {
        buffer += answer("drag")
      },
    },
    async readInput(pattern: RegExp, _timeoutMs = 1000, inject?: () => Promise<void>) {
      if (inject) await inject()
      const match = pattern.exec(buffer)
      if (!match) return null
      buffer = buffer.slice(match.index + match[0].length)
      return [match[0]]
    },
  } as unknown as TermProbeSource
  return { source, written, silentWheel: () => (wheel = "silent") }
}

function arm(id: string) {
  const probe = ALL_PROBES.find((candidate) => candidate.id === id)?.term
  if (!probe) throw new Error(`${id} has no term arm`)
  return probe
}

function outcome(result: ProbeCallbackResult): string {
  const observation = result.observation
  if (!observation) throw new Error(`${result.pass ? "passing" : "failing"} result has no observation`)
  if ("outcome" in observation && observation.outcome) return String(observation.outcome)
  return result.pass ? "supported" : "unsupported"
}

describe("a click delivery control consumes the whole click before the measurement reads", () => {
  test("alternate scroll: the control's release is not read as the wheel's report", async () => {
    const { source } = bufferedTty()
    const result = await arm("modes.alt-scroll-1007")(source)
    const observed = JSON.parse(String(result.response)) as { control?: string; report?: string | null }
    expect(observed.control).toBe(PRESS)
    expect(observed.report).toBe("\x1b[A")
    expect(outcome(result)).toBe("supported")
  })

  test("alternate scroll: with a silent wheel the row is Unsupported on the wheel's silence, not on a stale release", async () => {
    const { source, silentWheel } = bufferedTty()
    silentWheel()
    const result = await arm("modes.alt-scroll-1007")(source)
    const observed = JSON.parse(String(result.response)) as { report?: string | null }
    expect(observed.report).toBeNull()
    expect(outcome(result)).toBe("unsupported")
  })

  test("button-event tracking: the control's release is not read as the drag's report", async () => {
    const { source } = bufferedTty()
    const result = await arm("input.button-event-mouse")(source)
    expect(outcome(result)).toBe("supported")
    expect(String(result.response)).not.toContain(RELEASE)
  })

  test("wheel under 1000+1006: the control's release is not read as the wheel's report", async () => {
    const { source } = bufferedTty()
    const result = await arm("input.xtest-wheel")(source)
    expect(outcome(result)).toBe("supported")
  })
})
