/**
 * @failure A kitty keyboard flag query gets its DA1 sentinel in front, so the reply reads out of order and the row becomes probe-invalid.
 * @level l1
 * @consumer probes/unified.ts's `queryWithSentinelOutcome`, and tty.ts's order.
 * @testonly none
 */
import { expect, test } from "vitest"
import { sentinelFirstAllowed } from "./tty.ts"

// Measured: runs 17, 21, 22 and 25 sent DA1 first for every row, and 7 rows became
// probe-invalid with "Unreadable or out-of-order Kitty keyboard flags / DA1 reply": the six
// extensions.kitty-keyboard rows and input.csi-u, all of which query with CSI ? u. That query's
// reply is CSI ? flags u, and a DA1 in front of it is not part of the reply.

test("the kitty keyboard flag query keeps DA1 after it", () => {
  expect(sentinelFirstAllowed("\x1b[?u", true)).toBe(false)
})

test("a kitty flag query with parameters keeps DA1 after it", () => {
  expect(sentinelFirstAllowed("\x1b[?1u", true)).toBe(false)
  expect(sentinelFirstAllowed("\x1b[?1;2u", true)).toBe(false)
})

test("an ordinary query may carry DA1 first when the row asks", () => {
  expect(sentinelFirstAllowed("\x1b[6n", true)).toBe(true)
  expect(sentinelFirstAllowed("\x1b[c", true)).toBe(true)
  expect(sentinelFirstAllowed("\x1b[>q", true)).toBe(true)
})

test("a row that does not ask never gets DA1 first", () => {
  expect(sentinelFirstAllowed("\x1b[6n", false)).toBe(false)
})

test("a sequence that merely contains u is not the kitty query", () => {
  expect(sentinelFirstAllowed("\x1b[?u\x1b[6n", true)).toBe(true)
})
