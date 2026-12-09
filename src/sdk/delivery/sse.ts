/** Splitting a Server-Sent Events stream into frames, read as the SSE format tells a client to. */

const LF = 0x0a;
const CR = 0x0d;

/** One frame of an event stream. */
export interface SseFrame {
  readonly id: string | undefined;
  readonly event: string | undefined;
  readonly data: string;
  /** Whether the frame holds only comments, which a service sends as a heartbeat. */
  readonly isComment: boolean;
}

/**
 * The frame of `block`, its LF-ended lines without the blank line that ends it. A field other than
 * `id`, `event` and `data` (`retry` included) is skipped.
 */
export function readSseFrame(block: string): SseFrame {
  let id: string | undefined;
  let event: string | undefined;
  const dataLines: string[] = [];
  let isComment = true;
  for (const line of block.split("\n")) {
    if (line.startsWith(":")) {
      continue;
    }
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    const rawValue = colon < 0 ? "" : line.slice(colon + 1);
    const value = rawValue.startsWith(" ") ? rawValue.slice(1) : rawValue;
    if (field === "id") {
      id = value;
    } else if (field === "event") {
      event = value;
    } else if (field === "data") {
      dataLines.push(value);
    } else {
      continue;
    }
    isComment = false;
  }
  return { id, event, data: dataLines.join("\n"), isComment };
}

/**
 * Splits the bytes of an event stream into frames, whatever chunks they arrive in. Lines may end
 * with CRLF, LF or CR; bytes that are not UTF-8 decode to U+FFFD.
 */
export class SseFrameDecoder {
  // Bytes past the last complete frame, kept as bytes so a character split across two chunks is
  // decoded whole; only the first `#length` bytes are in use.
  #buffer = new Uint8Array(0);
  #length = 0;
  // How many leading bytes of the buffer were searched for a frame end without finding one.
  #searchedLength = 0;
  // Whether the last byte pushed was a CR, which already ended a line: an LF right after it ends
  // no second line.
  #isLastByteCr = false;
  readonly #decoder = new TextDecoder("utf-8", { ignoreBOM: true });

  /**
   * The frames that `chunk` completes, in order; the bytes of a frame still open wait for the
   * next chunk.
   */
  push(chunk: Uint8Array): SseFrame[] {
    this.#appendWithLfLineEnds(chunk);
    const frames: SseFrame[] = [];
    // A frame end may straddle the last searched byte and the first new one.
    let start = Math.max(this.#searchedLength - 1, 0);
    let consumed = 0;
    for (;;) {
      const end = this.#findFrameEnd(start);
      if (end < 0) {
        break;
      }
      const block = this.#decoder.decode(this.#buffer.subarray(consumed, end));
      frames.push(readSseFrame(block));
      consumed = end + 2;
      start = consumed;
    }
    if (consumed > 0) {
      this.#buffer.copyWithin(0, consumed, this.#length);
      this.#length -= consumed;
    }
    this.#searchedLength = this.#length;
    return frames;
  }

  #findFrameEnd(start: number): number {
    for (let index = start; index + 1 < this.#length; index += 1) {
      if (this.#buffer[index] === LF && this.#buffer[index + 1] === LF) {
        return index;
      }
    }
    return -1;
  }

  /** Append `chunk` with every CRLF and every lone CR as an LF. */
  #appendWithLfLineEnds(chunk: Uint8Array): void {
    if (chunk.length === 0) {
      return;
    }
    this.#reserve(chunk.length);
    let previous = this.#isLastByteCr ? CR : -1;
    for (const byte of chunk) {
      // The LF of a CRLF, split across chunks or not: the CR already ended the line.
      if (!(byte === LF && previous === CR)) {
        this.#buffer[this.#length] = byte === CR ? LF : byte;
        this.#length += 1;
      }
      previous = byte;
    }
    this.#isLastByteCr = previous === CR;
  }

  #reserve(extra: number): void {
    const needed = this.#length + extra;
    if (needed <= this.#buffer.length) {
      return;
    }
    const grown = new Uint8Array(Math.max(needed, this.#buffer.length * 2));
    grown.set(this.#buffer.subarray(0, this.#length));
    this.#buffer = grown;
  }
}
