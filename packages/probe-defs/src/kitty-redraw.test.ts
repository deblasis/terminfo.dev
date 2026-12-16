/**
 * @failure The kitty animation probe's redraw control takes one whole-window capture after a write and
 *   reads an unpainted screen as "a repaint witness is missing", failing a row the terminal supports
 *   (run 49678035257 read probe-invalid for extensions.kitty-graphics.animation after 17 supported runs).
 * @level l1
 * @consumer The kitty graphics animation probe's redraw control (kitty-capture.ts, extensions.ts).
 * @reach direct packages/probe-defs/src/kitty-capture.ts
 * @testonly none
 */
import { expect, test } from "vitest"
import { KITTY_REDRAW_SAMPLES, sampleKittyRedraw } from "./kitty-capture.ts"

interface Whole {
  readonly pixelsDigest: string
}

const io = (frames: readonly Whole[], waits: number[] = []) => {
  let clock = 1_000
  let calls = 0
  return {
    waits,
    shoots: () => calls,
    shoot: async (): Promise<Whole> => {
      const frame = frames[Math.min(calls, frames.length - 1)]
      calls += 1
      if (frame === undefined) throw new Error("no frame")
      return frame
    },
    // These cases are about sampling, not about the write; the between-hook case supplies its own.
    between: async () => {},
    wait: async (ms: number) => {
      waits.push(ms)
      clock += ms
    },
    now: () => clock,
  }
}

const STALE: Whole = { pixelsDigest: "sha256:46da98db7a-steady-screen-without-the-glyph" }
const PAINTED: Whole = { pixelsDigest: "sha256:b91544908f-screen-with-the-glyph" }

test("a redraw pair that shows the paint on the first sample is taken as is, with no waiting", async () => {
  const injected = io([STALE, PAINTED])
  const read = await sampleKittyRedraw(injected)
  expect(read.pair).toEqual([STALE.pixelsDigest, PAINTED.pixelsDigest])
  expect(injected.shoots()).toBe(2)
  expect(injected.waits).toEqual([])
})

test("a redraw pair whose second capture lands before the paint re-samples until the screen differs", async () => {
  // Run 49678035257: the write reached the terminal, the app had not repainted, and the whole-window
  // digest came back as the steady screen twice. The paint shows on the third capture.
  const injected = io([STALE, STALE, STALE, PAINTED])
  const read = await sampleKittyRedraw(injected)
  expect(read.pair).toEqual([STALE.pixelsDigest, PAINTED.pixelsDigest])
  expect(injected.shoots()).toBe(4)
  expect(injected.waits.length).toBe(2)
})

test("a redraw pair that never shows the paint stops at the sample bound and reports the equal pair", async () => {
  const injected = io([STALE])
  const read = await sampleKittyRedraw(injected)
  expect(read.pair).toEqual([STALE.pixelsDigest, STALE.pixelsDigest])
  expect(injected.shoots()).toBe(KITTY_REDRAW_SAMPLES)
})

test("a redraw sample without a whole-window digest is not retried: nothing could ever differ", async () => {
  const injected = io([STALE, {} as Whole])
  const read = await sampleKittyRedraw(injected)
  expect(read.pair).toEqual([STALE.pixelsDigest, undefined])
  expect(injected.shoots()).toBe(2)
  expect(injected.waits).toEqual([])
})


test("the write that must change the screen runs between the first and second captures, once", async () => {
  const order: string[] = []
  const frames = [STALE, PAINTED]
  let calls = 0
  const read = await sampleKittyRedraw({
    shoot: async () => {
      order.push("shoot")
      const frame = frames[Math.min(calls, frames.length - 1)]
      calls += 1
      if (frame === undefined) throw new Error("no frame")
      return frame
    },
    between: async () => {
      order.push("write")
    },
    wait: async () => {
      order.push("wait")
    },
  })
  expect(order).toEqual(["shoot", "write", "shoot"])
  expect(read.pair).toEqual([STALE.pixelsDigest, PAINTED.pixelsDigest])
})