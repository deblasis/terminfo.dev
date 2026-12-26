/**
 * @failure The SendInput records and the test seam disagree about one keysym, so a probe injects a different key than it reports.
 * @level l1
 * @consumer windows-input.ts (`keyEvents`, `keysymForSeam`) and the seam input mechanism.
 * @testonly none
 */
import { expect, test } from "vitest"
import { keyEvents, keysymForSeam, WindowsInputRefused } from "./windows-input.ts"

// The seam cannot hold keys down, so it carries modifiers as booleans beside one virtual key.
// Both spellings must name the SAME key: a disagreement would silently change what a probe injects.

// A US layout, enough for the keysyms the probes use: letters type unshifted, capitals need shift,
// "[" is its own key.
const os = {
  keyScan: (char: string) => {
    if (/^[a-z]$/u.test(char)) return { vk: char.toUpperCase().charCodeAt(0), shiftState: 0 }
    if (/^[A-Z]$/u.test(char)) return { vk: char.charCodeAt(0), shiftState: 1 }
    if (char === "[") return { vk: 0xdb, shiftState: 0 }
    return null
  },
  scanCode: (vk: number) => (vk === 0x21 ? 0x49 : vk),
}

test("a plain letter is the same virtual key in both spellings", () => {
  expect(keysymForSeam("a", os).vk).toBe(keyEvents("a", os)[0]?.vk)
  expect(keysymForSeam("a", os)).toEqual({
    vk: 0x41,
    extended: false,
    ctrl: false,
    shift: false,
    alt: false,
    unshifted: "a",
    text: "a",
  })
})

test("ctrl+b is ctrl plus B in both, and the records show ctrl down, b down, b up, ctrl up", () => {
  // A ctrl chord carries the WM_CHAR control byte, not the letter: that byte is what dispatches
  // the buffered press in the app (windowsCtrlLetter recovers the letter from it).
  expect(keysymForSeam("ctrl+b", os)).toEqual({
    vk: 0x42,
    extended: false,
    ctrl: true,
    shift: false,
    alt: false,
    unshifted: "b",
    text: "\x02",
  })
  expect(keyEvents("ctrl+b", os).map((event) => [event.vk, event.flags ?? 0])).toEqual([
    [0x11, 0],
    [0x42, 0],
    [0x42, 2],
    [0x11, 2],
  ])
})

test("a named key keeps its extended flag", () => {
  expect(keysymForSeam("Prior", os)).toEqual({ vk: 0x21, extended: true, ctrl: false, shift: false, alt: false })
  expect(keyEvents("Prior", os)[0]?.flags).toBe(1)
})

test("a named character goes through the layout", () => {
  expect(keysymForSeam("bracketleft", os)).toEqual({
    vk: 0xdb,
    extended: false,
    ctrl: false,
    shift: false,
    alt: false,
    unshifted: "[",
    text: "[",
  })
})

test("a capital's layout shift becomes the shift modifier", () => {
  expect(keysymForSeam("A", os)).toEqual({
    vk: 0x41,
    extended: false,
    ctrl: false,
    shift: true,
    alt: false,
    unshifted: "a",
    text: "A",
  })
  expect(keyEvents("A", os).map((event) => event.vk)).toEqual([0x10, 0x41, 0x41, 0x10])
})

test("the seam refuses the Windows key rather than dropping it", () => {
  expect(() => keysymForSeam("super+a", os)).toThrow(WindowsInputRefused)
})

test("an unknown keysym refuses by name in both spellings", () => {
  expect(() => keysymForSeam("nope+nope", os)).toThrow(WindowsInputRefused)
  expect(() => keyEvents("nope+nope", os)).toThrow(WindowsInputRefused)
})
