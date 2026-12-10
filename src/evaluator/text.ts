/**
 * UTF-8 helpers shared by the evaluator: strict decoding, encoding that refuses what UTF-8
 * cannot hold, and the code point order the Rust reference sorts names in.
 */

const UTF8_ENCODER = new TextEncoder();
// `ignoreBOM` keeps a byte order mark in the text, so the reader that follows refuses it.
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** The bytes of a string read as UTF-8; throws `TypeError` on bytes that are not UTF-8. */
export function decodeUtf8(bytes: Uint8Array): string {
  return UTF8_DECODER.decode(bytes);
}

/**
 * The UTF-8 bytes of `text`.
 *
 * @throws RangeError `text` holds a lone surrogate, which no UTF-8 text can.
 */
export function encodeUtf8(text: string): Uint8Array {
  if (!text.isWellFormed()) {
    throw new RangeError("the text holds a lone surrogate");
  }
  return UTF8_ENCODER.encode(text);
}

/**
 * Orders two well-formed strings by code point, which is the byte order of their UTF-8 forms;
 * JavaScript's own string comparison orders by UTF-16 code unit, which puts U+E000..U+FFFF after
 * every character above U+FFFF.
 */
export function compareCodePoints(left: string, right: string): number {
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const leftUnit = left.charCodeAt(index);
    const rightUnit = right.charCodeAt(index);
    if (leftUnit !== rightUnit) {
      return rankCodeUnit(leftUnit) - rankCodeUnit(rightUnit);
    }
  }
  return left.length - right.length;
}

/** Moves surrogates above U+E000..U+FFFF, so the first differing unit orders as its code point. */
function rankCodeUnit(unit: number): number {
  if (unit >= 0xd800 && unit <= 0xdfff) {
    return unit + 0x2000;
  }
  return unit >= 0xe000 ? unit - 0x800 : unit;
}
