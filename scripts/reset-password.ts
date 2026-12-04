import { AuthConfigError, openExistingAuth } from "../src/lib/auth";
import { interactiveReset, PasswordResetError } from "../src/lib/password-reset";
import { LineEditor } from "./line-editor";

/**
 * `pnpm auth:reset-password`: local administrator reset of a Xi account's password.
 * Interactive terminal only — never piped, never over HTTP. No password is ever echoed or logged.
 * The database is opened as it is and only written once the operator has answered `yes`.
 */

const BRACKETED_PASTE_ON = "\u001b[?2004h", BRACKETED_PASTE_OFF = "\u001b[?2004l";

/** One raw-mode session for the whole command: input typed ahead of a question is kept for it. */
function terminal() {
  const { stdin, stdout } = process;
  const editor = new LineEditor();
  let waiting: { visible: boolean; resolve: (value: string) => void; reject: (error: Error) => void } | null = null;
  let buffered = "";
  const deliver = (chunk: string) => {
    if (!waiting) { buffered += chunk; return; }
    const { echo, result } = editor.feed(chunk, waiting.visible);
    if (echo) stdout.write(echo);
    if (!result) return;
    const current = waiting; waiting = null;
    stdout.write("\r\n");
    if ("abort" in result) current.reject(new PasswordResetError("aborted", "Interrupted. Nothing was changed."));
    else current.resolve(result.line);
  };
  stdin.setRawMode(true);
  stdin.setEncoding("utf8");
  stdin.on("data", deliver);
  stdin.resume();
  stdout.write(BRACKETED_PASTE_ON);
  return {
    readLine(question: string, visible: boolean) {
      stdout.write(question);
      return new Promise<string>((resolve, reject) => {
        waiting = { visible, resolve, reject };
        const early = buffered; buffered = "";
        deliver(early);
      });
    },
    close() {
      stdout.write(BRACKETED_PASTE_OFF);
      stdin.off("data", deliver);
      stdin.setRawMode(false);
      stdin.pause();
    },
  };
}

async function main() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.error("This command only runs in a local interactive terminal (input cannot be redirected).");
    process.exitCode = 2;
    return;
  }
  let opened: ReturnType<typeof openExistingAuth>;
  try {
    opened = openExistingAuth();
  } catch (error) {
    // Configuration messages are ours and carry no secret; anything else stays generic.
    console.error(error instanceof AuthConfigError ? error.message : "Authentication could not be initialised. Nothing was changed.");
    process.exitCode = 1;
    return;
  }
  const io = terminal();
  try {
    await interactiveReset(opened.auth, {
      ask: (question) => io.readLine(question, true),
      askSecret: (question) => io.readLine(question, false),
      info: (message) => console.log(message),
    });
  } catch (error) {
    // Only our own messages are shown: an unexpected error could carry request data.
    console.error(error instanceof PasswordResetError ? error.message : "The password could not be reset. Nothing was changed.");
    process.exitCode = error instanceof PasswordResetError && error.code === "aborted" ? 130 : 1;
  } finally {
    io.close();
    opened.database.close();
  }
}
main();
