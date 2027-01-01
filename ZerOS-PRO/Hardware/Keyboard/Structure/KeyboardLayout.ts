/**
 * @module ZerOS.Hardware.Keyboard.KeyboardLayout
 * @description USB HID keyboard usage mapping shared by browser and headless input.
 *
 * ZKP2 key fields carry USB HID Keyboard/Keypad page usages (1..65535), not
 * Unicode code points. This table converts browser KeyboardEvent.code values
 * and US-layout characters to those usages; text outside the layout travels as
 * a TextCommit event instead.
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Keyboard {
      export const HidUsageByCode: Readonly<Record<string, number>> = {
        KeyA: 0x04, KeyB: 0x05, KeyC: 0x06, KeyD: 0x07, KeyE: 0x08, KeyF: 0x09,
        KeyG: 0x0a, KeyH: 0x0b, KeyI: 0x0c, KeyJ: 0x0d, KeyK: 0x0e, KeyL: 0x0f,
        KeyM: 0x10, KeyN: 0x11, KeyO: 0x12, KeyP: 0x13, KeyQ: 0x14, KeyR: 0x15,
        KeyS: 0x16, KeyT: 0x17, KeyU: 0x18, KeyV: 0x19, KeyW: 0x1a, KeyX: 0x1b,
        KeyY: 0x1c, KeyZ: 0x1d,
        Digit1: 0x1e, Digit2: 0x1f, Digit3: 0x20, Digit4: 0x21, Digit5: 0x22,
        Digit6: 0x23, Digit7: 0x24, Digit8: 0x25, Digit9: 0x26, Digit0: 0x27,
        Enter: 0x28, NumpadEnter: 0x58, Escape: 0x29, Backspace: 0x2a, Tab: 0x2b,
        Space: 0x2c, Minus: 0x2d, Equal: 0x2e, BracketLeft: 0x2f, IntlHash: 0x32,
        BracketRight: 0x30, Backslash: 0x31, Semicolon: 0x33, Quote: 0x34,
        Backquote: 0x35, Comma: 0x36, Period: 0x37, Slash: 0x38,
        CapsLock: 0x39, F1: 0x3a, F2: 0x3b, F3: 0x3c, F4: 0x3d, F5: 0x3e,
        F6: 0x3f, F7: 0x40, F8: 0x41, F9: 0x42, F10: 0x43, F11: 0x44, F12: 0x45,
        PrintScreen: 0x46, ScrollLock: 0x47, Pause: 0x48, Insert: 0x49,
        Home: 0x4a, PageUp: 0x4b, Delete: 0x4c, End: 0x4d, PageDown: 0x4e,
        ArrowRight: 0x4f, ArrowLeft: 0x50, ArrowDown: 0x51, ArrowUp: 0x52,
        NumLock: 0x53, NumpadDivide: 0x54, NumpadMultiply: 0x55, NumpadSubtract: 0x56,
        NumpadAdd: 0x57, Numpad1: 0x59, Numpad2: 0x5a, Numpad3: 0x5b,
        Numpad4: 0x5c, Numpad5: 0x5d, Numpad6: 0x5e, Numpad7: 0x5f,
        Numpad8: 0x60, Numpad9: 0x61, Numpad0: 0x62, NumpadDecimal: 0x63,
        IntlBackslash: 0x64, ContextMenu: 0x65, NumpadEqual: 0x67,
        F13: 0x68, F14: 0x69, F15: 0x6a, F16: 0x6b, F17: 0x6c, F18: 0x6d,
        F19: 0x6e, F20: 0x6f, F21: 0x70, F22: 0x71, F23: 0x72, F24: 0x73,
        NumpadComma: 0x85, IntlRo: 0x87, KanaMode: 0x88, IntlYen: 0x89,
        Convert: 0x8a, NonConvert: 0x8b, Lang1: 0x90, Lang2: 0x91, Lang3: 0x92, Lang4: 0x93, Lang5: 0x94,
        NumpadParenLeft: 0xb6, NumpadParenRight: 0xb7,
        NumpadBackspace: 0xbb, NumpadClear: 0xd8,
        ControlLeft: 0xe0, ShiftLeft: 0xe1, AltLeft: 0xe2, MetaLeft: 0xe3,
        ControlRight: 0xe4, ShiftRight: 0xe5, AltRight: 0xe6, MetaRight: 0xe7,
      };

      export function hidUsageOfCode(code: string): number | null {
        return Object.hasOwn(HidUsageByCode, code) ? HidUsageByCode[code] ?? null : null;
      }

      // ZKP2 has no lock-state bits. The browser already resolves NumLock and
      // temporary Shift inversion into .key, including after a focus change.
      const KeypadNavigation: Readonly<Record<string, string>> = {
        Numpad0: "Insert", Numpad1: "End", Numpad2: "ArrowDown", Numpad3: "PageDown",
        Numpad4: "ArrowLeft", Numpad5: "Clear", Numpad6: "ArrowRight", Numpad7: "Home",
        Numpad8: "ArrowUp", Numpad9: "PageUp", NumpadDecimal: "Delete",
      };

      export function keypadUsage(code: string, key: string): number | null {
        if (KeypadNavigation[code] === key) {
          return hidUsageOfCode(key === "Clear" ? "NumpadClear" : key);
        }
        if (code === "NumpadDecimal" && key === ",") return hidUsageOfCode("NumpadComma");
        if (code === "NumpadComma" && key === ".") return hidUsageOfCode("NumpadDecimal");
        return hidUsageOfCode(code);
      }

      export interface CharacterKey {
        readonly code: string;
        readonly usage: number;
        readonly modifiers: number;
      }

      const ShiftedCharacters: Readonly<Record<string, readonly [string, number]>> = {
        "!": ["Digit1", 1], "@": ["Digit2", 1], "#": ["Digit3", 1],
        "$": ["Digit4", 1], "%": ["Digit5", 1], "^": ["Digit6", 1],
        "&": ["Digit7", 1], "*": ["Digit8", 1], "(": ["Digit9", 1],
        ")": ["Digit0", 1], "_": ["Minus", 1], "+": ["Equal", 1],
        "{": ["BracketLeft", 1], "}": ["BracketRight", 1], "|": ["Backslash", 1],
        ":": ["Semicolon", 1], "\"": ["Quote", 1], "<": ["Comma", 1],
        ">": ["Period", 1], "?": ["Slash", 1], "~": ["Backquote", 1],
        "A": ["KeyA", 1], "B": ["KeyB", 1], "C": ["KeyC", 1], "D": ["KeyD", 1],
        "E": ["KeyE", 1], "F": ["KeyF", 1], "G": ["KeyG", 1], "H": ["KeyH", 1],
        "I": ["KeyI", 1], "J": ["KeyJ", 1], "K": ["KeyK", 1], "L": ["KeyL", 1],
        "M": ["KeyM", 1], "N": ["KeyN", 1], "O": ["KeyO", 1], "P": ["KeyP", 1],
        "Q": ["KeyQ", 1], "R": ["KeyR", 1], "S": ["KeyS", 1], "T": ["KeyT", 1],
        "U": ["KeyU", 1], "V": ["KeyV", 1], "W": ["KeyW", 1], "X": ["KeyX", 1],
        "Y": ["KeyY", 1], "Z": ["KeyZ", 1],
      };

      const PlainCharacters: Readonly<Record<string, readonly [string, number]>> = {
        " ": ["Space", 0], "-": ["Minus", 0], "=": ["Equal", 0],
        "[": ["BracketLeft", 0], "]": ["BracketRight", 0], "\\": ["Backslash", 0],
        ";": ["Semicolon", 0], "'": ["Quote", 0], ",": ["Comma", 0],
        ".": ["Period", 0], "/": ["Slash", 0], "`": ["Backquote", 0],
        "a": ["KeyA", 0], "b": ["KeyB", 0], "c": ["KeyC", 0], "d": ["KeyD", 0],
        "e": ["KeyE", 0], "f": ["KeyF", 0], "g": ["KeyG", 0], "h": ["KeyH", 0],
        "i": ["KeyI", 0], "j": ["KeyJ", 0], "k": ["KeyK", 0], "l": ["KeyL", 0],
        "m": ["KeyM", 0], "n": ["KeyN", 0], "o": ["KeyO", 0], "p": ["KeyP", 0],
        "q": ["KeyQ", 0], "r": ["KeyR", 0], "s": ["KeyS", 0], "t": ["KeyT", 0],
        "u": ["KeyU", 0], "v": ["KeyV", 0], "w": ["KeyW", 0], "x": ["KeyX", 0],
        "y": ["KeyY", 0], "z": ["KeyZ", 0],
        "0": ["Digit0", 0], "1": ["Digit1", 0], "2": ["Digit2", 0],
        "3": ["Digit3", 0], "4": ["Digit4", 0], "5": ["Digit5", 0],
        "6": ["Digit6", 0], "7": ["Digit7", 0], "8": ["Digit8", 0],
        "9": ["Digit9", 0],
      };

      /** Map a US-layout character to its HID key usage and modifiers. */
      export function characterToKey(character: string): CharacterKey | null {
        if (character === "\n" || character === "\r") {
          return { code: "Enter", usage: 0x28, modifiers: 0 };
        }
        if (character === "\t") {
          return { code: "Tab", usage: 0x2b, modifiers: 0 };
        }
        if (character === "\b" || character === "\u007f") {
          return { code: "Backspace", usage: 0x2a, modifiers: 0 };
        }
        const shifted = ShiftedCharacters[character];
        if (shifted !== undefined) {
          const usage = HidUsageByCode[shifted[0]] ?? 0;
          return { code: shifted[0], usage, modifiers: shifted[1] };
        }
        const plain = PlainCharacters[character];
        if (plain !== undefined) {
          const usage = HidUsageByCode[plain[0]] ?? 0;
          return { code: plain[0], usage, modifiers: plain[1] };
        }
        return null;
      }
    }
  }
}
