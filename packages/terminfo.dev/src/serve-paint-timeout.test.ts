/**
 * @failure A paint timeout wrapped in a restoration failure is rethrown and loses the batch.
 * @level l1
 * @consumer serve.ts's capture-calibration catch: a paint timeout must be one of the named refusals.
 * @testonly none
 */
import { expect, test } from "vitest"
import { isCapturePaintTimeout } from "./serve.ts"

// Measured (the adversarial seat, ADV-1-7): the paint timeout that killed runs 13-16 was raised inside
// the restore grid, where capture-calibration.ts wraps it in an AggregateError named
// CaptureRestoreFailed with the timeout as `.cause`. A check of the outer name never sees it.

const timeout = () => {
  const error = new Error("Capture calibration restore grid paint confirmation: paint witness timeout after capture")
  error.name = "CapturePaintTimeout"
  return error
}

test("a bare paint timeout is recognised", () => {
  expect(isCapturePaintTimeout(timeout())).toBe(true)
})

test("a paint timeout wrapped as a restoration failure is recognised through its cause", () => {
  const inner = timeout()
  const primary = new Error("Capture calibration: fractional pitch")
  const wrapped = new AggregateError([primary, inner], "primary; secondary capture restoration failure", {
    cause: primary,
  })
  wrapped.name = "CaptureRestoreFailed"
  // serve.ts's old check read the outer name only: this is the shape it missed.
  expect(wrapped.name).toBe("CaptureRestoreFailed")
  expect(isCapturePaintTimeout(wrapped)).toBe(true)
})

test("a restoration failure with no paint timeout anywhere in it is not one", () => {
  const primary = new Error("Capture calibration: fractional pitch")
  const secondary = new Error("screencapture exited 1")
  const wrapped = new AggregateError([primary, secondary], "primary; secondary", { cause: primary })
  wrapped.name = "CaptureRestoreFailed"
  expect(isCapturePaintTimeout(wrapped)).toBe(false)
})

test("a non-error and a cycle are not one, and do not hang", () => {
  expect(isCapturePaintTimeout("CapturePaintTimeout")).toBe(false)
  const a = new Error("a")
  const b = new Error("b", { cause: a })
  a.cause = b
  expect(isCapturePaintTimeout(a)).toBe(false)
})
