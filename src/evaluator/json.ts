/**
 * A strict JSON reader that walks objects and arrays itself and keeps the text of chosen values.
 *
 * The document's parameter values are kept as the JSON text they were written with, so a number
 * a double cannot hold reaches the caller unrounded, as the Rust reference's `RawValue` keeps it.
 * The grammar is RFC 8259's: no `NaN` or `Infinity`, no trailing comma, no byte order mark, no
 * control character inside a string, and nothing but whitespace after the value.
 */

/** The text is not JSON, or not JSON of the shape the reader asked for. */
export class JsonShapeError extends Error {
  override readonly name = "JsonShapeError";
}

const WHITESPACE = /[ \t\n\r]*/y;
const NUMBER = /-?(?:0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?/y;
const HEX_DIGITS = /^[0-9a-fA-F]{4}$/;
const ESCAPED_CHARACTER_BY_LETTER: Readonly<Record<string, string>> = {
  '"': '"',
  "\\": "\\",
  "/": "/",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
};
const LITERALS = ["true", "false", "null"] as const;

/** The index of the first non-whitespace character at or after `index`. */
export function skipWhitespace(text: string, index: number): number {
  WHITESPACE.lastIndex = index;
  WHITESPACE.test(text);
  return WHITESPACE.lastIndex;
}

/** Throws a `JsonShapeError` saying what was expected at `index`. */
export function failAt(text: string, index: number, expectation: string): never {
  const lineStart = text.lastIndexOf("\n", index - 1) + 1;
  let line = 1;
  for (let at = text.indexOf("\n"); at !== -1 && at < index; at = text.indexOf("\n", at + 1)) {
    line += 1;
  }
  const column = index - lineStart + 1;
  throw new JsonShapeError(`expected ${expectation} at line ${line} column ${column}`);
}

/** The string literal starting at `index`, decoded, and the index after it. */
function scanString(text: string, index: number): [string, number] {
  if (text[index] !== '"') {
    failAt(text, index, "a string");
  }
  const chunks: string[] = [];
  let chunkStart = index + 1;
  let at = chunkStart;
  for (;;) {
    const unit = text.charCodeAt(at);
    if (Number.isNaN(unit)) {
      failAt(text, at, "the end of the string");
    }
    if (unit < 0x20) {
      failAt(text, at, "no control character in a string");
    }
    if (unit === 0x22) {
      chunks.push(text.slice(chunkStart, at));
      return [chunks.join(""), at + 1];
    }
    if (unit !== 0x5c) {
      at += 1;
      continue;
    }
    chunks.push(text.slice(chunkStart, at));
    const letter = text.charAt(at + 1);
    if (letter === "u") {
      const digits = text.slice(at + 2, at + 6);
      if (!HEX_DIGITS.test(digits)) {
        failAt(text, at, "four hexadecimal digits after \\u");
      }
      chunks.push(String.fromCharCode(Number.parseInt(digits, 16)));
      at += 6;
    } else {
      const escaped = ESCAPED_CHARACTER_BY_LETTER[letter];
      if (escaped === undefined) {
        failAt(text, at, "a valid escape");
      }
      chunks.push(escaped);
      at += 2;
    }
    chunkStart = at;
  }
}

/** The number or literal starting at `index`, and the index after it. */
function scanScalar(text: string, index: number): number {
  for (const literal of LITERALS) {
    if (text.startsWith(literal, index)) {
      return index + literal.length;
    }
  }
  NUMBER.lastIndex = index;
  if (!NUMBER.test(text)) {
    failAt(text, index, "a JSON value");
  }
  return NUMBER.lastIndex;
}

/** The index of the first value after an object key and its colon. */
function skipKey(text: string, index: number): number {
  const [, end] = scanString(text, index);
  const colon = skipWhitespace(text, end);
  if (text[colon] !== ":") {
    failAt(text, colon, "':'");
  }
  return skipWhitespace(text, colon + 1);
}

/**
 * Checks the JSON value starting at `index` and returns the index after it.
 *
 * Nested values are walked with an explicit stack, so no depth of nesting exhausts the call stack.
 */
export function skipValue(text: string, index: number): number {
  const closers: string[] = [];
  let at = index;
  for (;;) {
    const opener = text[at];
    if (opener === "{" || opener === "[") {
      const closer = opener === "{" ? "}" : "]";
      at = skipWhitespace(text, at + 1);
      if (text[at] !== closer) {
        closers.push(closer);
        if (closer === "}") {
          at = skipKey(text, at);
        }
        continue;
      }
      at += 1;
    } else if (opener === '"') {
      [, at] = scanString(text, at);
    } else {
      at = scanScalar(text, at);
    }
    for (;;) {
      const closer = closers.at(-1);
      if (closer === undefined) {
        return at;
      }
      at = skipWhitespace(text, at);
      if (text[at] === ",") {
        at = skipWhitespace(text, at + 1);
        if (closer === "}") {
          at = skipKey(text, at);
        }
        break;
      }
      if (text[at] !== closer) {
        failAt(text, at, `',' or '${closer}'`);
      }
      closers.pop();
      at += 1;
    }
  }
}

/** The JSON value at `index` as its own text, and the index after it. */
export function readTextValue(text: string, index: number): [string, number] {
  const end = skipValue(text, index);
  return [text.slice(index, end), end];
}

/** The JSON string at `index`, which must hold valid Unicode text (no lone surrogate). */
export function readString(text: string, index: number): [string, number] {
  const [value, end] = scanString(text, index);
  if (!value.isWellFormed()) {
    failAt(text, index, "a string of valid Unicode text");
  }
  return [value, end];
}

/** The JSON boolean at `index`. */
export function readBoolean(text: string, index: number): [boolean, number] {
  for (const value of [true, false]) {
    if (text.startsWith(String(value), index)) {
      return [value, index + String(value).length];
    }
  }
  failAt(text, index, "a boolean");
}

/** The JSON number at `index`, which must be written as an integer: no fraction, no exponent. */
export function readInteger(text: string, index: number): [bigint, number] {
  NUMBER.lastIndex = index;
  const match = NUMBER.exec(text);
  if (match === null || match[1] !== undefined || match[2] !== undefined) {
    failAt(text, index, "an integer");
  }
  return [BigInt(match[0]), NUMBER.lastIndex];
}

/**
 * Reads the object at `index`, handing each key and the index of its value to `readMember`.
 *
 * `readMember` reads the value and returns the index after it. Returns the index after the
 * object.
 */
export function readObject(
  text: string,
  index: number,
  readMember: (key: string, valueIndex: number) => number,
): number {
  let at = skipWhitespace(text, index);
  if (text[at] !== "{") {
    failAt(text, at, "an object");
  }
  at = skipWhitespace(text, at + 1);
  if (text[at] === "}") {
    return at + 1;
  }
  for (;;) {
    const [key, keyEnd] = readString(text, at);
    at = skipWhitespace(text, keyEnd);
    if (text[at] !== ":") {
      failAt(text, at, "':'");
    }
    at = skipWhitespace(text, readMember(key, skipWhitespace(text, at + 1)));
    if (text[at] === ",") {
      at = skipWhitespace(text, at + 1);
    } else if (text[at] === "}") {
      return at + 1;
    } else {
      failAt(text, at, "',' or '}'");
    }
  }
}

/**
 * Reads the array at `index`, handing the index of each element to `readElement`.
 *
 * `readElement` reads the element and returns the index after it. Returns the index after the
 * array.
 */
export function readArray(
  text: string,
  index: number,
  readElement: (elementIndex: number) => number,
): number {
  let at = skipWhitespace(text, index);
  if (text[at] !== "[") {
    failAt(text, at, "an array");
  }
  at = skipWhitespace(text, at + 1);
  if (text[at] === "]") {
    return at + 1;
  }
  for (;;) {
    at = skipWhitespace(text, readElement(at));
    if (text[at] === ",") {
      at = skipWhitespace(text, at + 1);
    } else if (text[at] === "]") {
      return at + 1;
    } else {
      failAt(text, at, "',' or ']'");
    }
  }
}
