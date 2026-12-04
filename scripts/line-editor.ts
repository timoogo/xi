/**
 * Line input for a terminal in raw mode, as used by the password reset command.
 *
 * Raw mode hands over every byte: keys arrive as escape sequences (arrows `ESC [ D`, Home
 * `ESC [ H` or `ESC O H`, Delete `ESC [ 3 ~`…), a paste arrives in one chunk, and a sequence or
 * several answers can be split across chunks or packed into one. This editor keeps what it has not
 * used yet for the next line, and:
 * - inserts printable characters, removes the last one on Backspace and clears the line on Ctrl+U;
 * - ignores every escape sequence (no cursor movement: what you see is the end of the line);
 * - inserts bracketed pastes (`ESC [ 200 ~` … `ESC [ 201 ~`) without their line breaks, so a
 *   pasted password never submits itself;
 * - submits on Enter (`\r`, `\n` or `\r\n`) and aborts on Ctrl+C or Ctrl+D.
 */
export type LineResult = { line: string } | { abort: true };

const ESC = "\u001b";
const PASTE_START = `${ESC}[200~`, PASTE_END = `${ESC}[201~`;

export class LineEditor {
  #pending = "";
  #value: string[] = [];
  #pasting = false;
  #afterCR = false;

  /**
   * Adds input and edits the current line. Returns what to echo (nothing when `visible` is false)
   * and, once Enter or an abort key is read, the result; the rest stays for the next line.
   */
  feed(chunk: string, visible: boolean): { echo: string; result?: LineResult } {
    this.#pending += chunk;
    let echo = "";
    while (this.#pending) {
      const char = [...this.#pending.slice(0, 2)][0];
      if (char === ESC) {
        const length = sequenceLength(this.#pending);
        if (length === 0) break; // incomplete: wait for the rest of the sequence
        const sequence = this.#pending.slice(0, length);
        this.#pending = this.#pending.slice(length);
        this.#afterCR = false;
        if (sequence === PASTE_START) this.#pasting = true;
        else if (sequence === PASTE_END) this.#pasting = false;
        continue;
      }
      this.#pending = this.#pending.slice(char.length);
      if (char === "\n" && this.#afterCR) { this.#afterCR = false; continue; } // second half of \r\n
      this.#afterCR = char === "\r";
      if (this.#pasting) {
        if (char >= " " && char !== "\u007f") { this.#value.push(char); if (visible) echo += char; }
        continue;
      }
      if (char === "\u0003" || char === "\u0004") return this.#finish(echo, { abort: true });
      if (char === "\r" || char === "\n") return this.#finish(echo, { line: this.#value.join("") });
      if (char === "\u007f" || char === "\b") {
        if (this.#value.pop() !== undefined && visible) echo += "\b \b";
      } else if (char === "\u0015") {
        if (visible) echo += "\b \b".repeat(this.#value.length);
        this.#value = [];
      } else if (char >= " ") {
        this.#value.push(char);
        if (visible) echo += char;
      }
    }
    return { echo };
  }

  #finish(echo: string, result: LineResult) {
    this.#value = [];
    this.#pasting = false;
    return { echo, result };
  }
}

/** Length of the escape sequence at the start of `input`, or 0 while it is incomplete. */
function sequenceLength(input: string) {
  if (input.length < 2) return 0;
  const kind = input[1];
  if (kind === "[") {
    // CSI: parameter and intermediate bytes, then one final byte (@ to ~).
    for (let i = 2; i < input.length; i++) {
      const code = input.charCodeAt(i);
      if (code >= 0x40 && code <= 0x7e) return i + 1;
      if (code < 0x20 || code > 0x7e) return i; // malformed: drop what came before
    }
    return 0;
  }
  if (kind === "O") return input.length < 3 ? 0 : 3; // SS3: ESC O + one key (Home, End, F1–F4)
  return 1; // a lone ESC (or Alt+key): drop the ESC and read the next character normally
}
