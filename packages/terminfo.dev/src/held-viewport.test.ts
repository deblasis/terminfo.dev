/**
 * @failure A held viewport that is still repainting is read from a stale or blank crop, so the shift it reports does not match the screen.
 * @level l1
 * @consumer createHeldViewportReader in held-viewport.ts, the held-viewport rows' crop reader.
 * @testonly none
 */
import { expect, test } from "vitest"
import type { ObservationFrame, ViewportScroll } from "@terminfo/probe-defs"
import { createHeldViewportReader, type HeldViewportGeometry, type RecordedRawFrame } from "./held-viewport.ts"

const COLS = 4
const ROWS = 4
const CELL = 8

const geometry: HeldViewportGeometry = {
  origin: { x: 0, y: 0 },
  cell: { width: CELL, height: CELL },
  cols: COLS,
  rows: ROWS,
  window: "windows window 0x1",
}

/** A decoded frame whose rows carry distinct values (each row half text colour, half background). */
function screen(values: readonly number[]): { width: number; height: number; rgba: Uint8Array } {
  const width = COLS * CELL
  const height = ROWS * CELL
  const rgba = new Uint8Array(width * height * 4)
  values.forEach((value, row) => {
    for (let y = 0; y < CELL; y++) {
      for (let x = 0; x < width; x++) {
        const at = ((row * CELL + y) * width + x) * 4
        const lit = value > 0 && x < CELL
        rgba[at] = lit ? value : 0
        rgba[at + 1] = lit ? value * 7 : 0
        rgba[at + 2] = lit ? value * 13 : 0
        rgba[at + 3] = 255
      }
    }
  })
  return { width, height, rgba }
}

// Value 0 is a uniform row (blank to cropRows); 1..4 are distinct bottom rows; 5 is the line scrolled in.
const BLANK = screen([0, 0, 0, 0])
const BOTTOM = screen([1, 2, 3, 4])
const HELD = screen([5, 1, 2, 3])

function recorded(call: number, role: ObservationFrame["role"]): ObservationFrame {
  const ref = `sha256:${String(call).padStart(64, "0")}`
  return {
    kind: "pixels",
    role,
    label: `capture ${call}`,
    capturedAt: call,
    ref,
    sourceRef: ref,
  } as unknown as ObservationFrame
}

function harness(decoded: (call: number) => ReturnType<typeof screen>) {
  const pressed: string[] = []
  let calls = 0
  const route: ViewportScroll = {
    route: "test route",
    async press(step) {
      pressed.push(step)
    },
  }
  const reader = createHeldViewportReader({
    featureId: "scrollback.accumulate",
    route: () => route,
    geometry: () => geometry,
    captureRaw: async (_label, _deadline, role): Promise<RecordedRawFrame> => {
      const call = ++calls
      return { recorded: recorded(call, role), decoded: decoded(call) }
    },
    mark: () => ({ mode: "record", started: 0, unsettled: 0, abandoned: false }),
    timeoutMs: 5000,
    settleMs: 0,
  })
  return { reader, pressed }
}

test("a held view still repainting after the step is re-sampled until two crops agree", async () => {
  // b0: BOTTOM, BOTTOM. After pageUp the first crop is still the stale bottom, then HELD, HELD.
  const shots = [BOTTOM, BOTTOM, BOTTOM, HELD, HELD, BOTTOM, BOTTOM]
  const { reader, pressed } = harness((call) => shots[Math.min(call - 1, shots.length - 1)]!)
  const reading = await reader.read("pageUp", "after growth, pageUp")
  expect(reading.status).toBe("candidate")
  if (reading.status !== "candidate") return
  expect(reading.candidate.shift).toBe(1)
  expect(pressed).toEqual(["pageUp", "bottom"])
})

test("a blank bottom reference captured before the fixture painted is re-sampled", async () => {
  const shots = [BLANK, BOTTOM, BOTTOM, HELD, HELD, BOTTOM, BOTTOM]
  const { reader } = harness((call) => shots[Math.min(call - 1, shots.length - 1)]!)
  const reading = await reader.read("pageUp", "empty check, top")
  expect(reading.status).toBe("candidate")
  if (reading.status !== "candidate") return
  expect(reading.candidate.shift).toBe(1)
})

test("a stable screen costs one confirming crop and keeps the existing shift", async () => {
  const shots = [BOTTOM, BOTTOM, HELD, HELD, BOTTOM, BOTTOM]
  const { reader, pressed } = harness((call) => shots[Math.min(call - 1, shots.length - 1)]!)
  const reading = await reader.read("pageUp", "stable pageUp")
  expect(reading.status).toBe("candidate")
  if (reading.status !== "candidate") return
  expect(reading.candidate.shift).toBe(1)
  expect(pressed).toEqual(["pageUp", "bottom"])
})

test("a view that never settles reports the still-moving reason after the sample budget", async () => {
  const { reader } = harness((call) => {
    if (call <= 2) return BOTTOM
    return call % 2 === 0 ? HELD : BOTTOM
  })
  const reading = await reader.read("pageUp", "never settles")
  expect(reading.status).toBe("unavailable")
  if (reading.status !== "unavailable") return
  expect(reading.reason).toBe("no-unique-shift")
  expect(reading.detail).toContain("the two held crops differ: the view was still moving")
  expect(reading.restored).toBe("bottom-pressed")
})
