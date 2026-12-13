/**
 * @failure The restored-grid failure says only "does not match", so the observed grid stays unknown and the cause cannot be read from a run.
 * @level l1
 * @consumer text-qualification.ts, the restore branch's blank-grid check.
 * @testonly none
 */
import { expect, test } from "vitest"
import { describeRestoredGridMismatch } from "./text-qualification.ts"

// Run 23 reached the restored-grid check for the first time and failed there with
// "Restored text grid does not match the complete blank grid". The message hides whether the
// frame still held scrollback (ED 3 not applied), the tail read kept a row, or the cell read
// disagreed with the frame: three different faults, one string.

test("a grid that matches the blank grid has no mismatch to describe", () => {
  expect(describeRestoredGridMismatch({ rows: 2, cols: 3, text: "   \n   " })).toBeUndefined()
})

test("a scrollback line above the blank grid is named by its row and its content", () => {
  const d = describeRestoredGridMismatch({ rows: 2, cols: 3, text: "abc\n   " })
  expect(d).toMatch(/row 1/u)
  expect(d).toMatch(/abc/u)
})

test("the digest mismatch names which digest disagreed", () => {
  const d = describeRestoredGridMismatch(
    { rows: 1, cols: 2, text: "  " },
    { frameMatches: true, cellMatches: false },
  )
  expect(d).toMatch(/cell/iu)
  expect(d).not.toMatch(/frame/iu)
})

test("a row longer than the grid is named as such, not dumped whole", () => {
  const long = "x".repeat(300)
  const d = describeRestoredGridMismatch({ rows: 1, cols: 4, text: long })
  expect(d).toMatch(/row 1/u)
  expect(d.length).toBeLessThan(300)
})
