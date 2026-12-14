/**
 * Folder-trust dialogs shown by agent CLIs on first start in a new folder.
 *
 * `trustKeys` reads a pane capture and, when its live tail shows a trust
 * dialog, returns the tmux keys that move to the option which trusts the
 * folder and confirm it. It returns undefined for anything else, so a
 * permission prompt for a command is never answered by mistake.
 */

const QUESTION = /(?:trust this folder\?|do you trust the (?:contents|files)|is this a project you created or one you trust)/i;
const MARKER = /^\s*[❯›>]\s+/;
const HINT = /(?:enter to confirm|enter continue|enter confirm|navigate|esc to (?:cancel|exit)|esc back)/i;
const ACCEPT = /(?:\btrust\b|^yes\b)/i;
const REJECT = /(?:^no\b|\bexit\b|\bback\b|don['’]t|\bcancel\b)/i;

export function trustKeys(raw: string): string[] | undefined {
  const lines = raw.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/\s+$/, "").split("\n").slice(-40);
  const questionAt = lines.findIndex((line) => QUESTION.test(line));
  if (questionAt < 0) return undefined;
  const tail = lines.slice(questionAt + 1);
  const hintAt = tail.findIndex((line) => HINT.test(line));
  if (hintAt < 0) return undefined;
  const body = tail.slice(0, hintAt);
  const cursorAt = body.findIndex((line) => MARKER.test(line));
  if (cursorAt < 0) return undefined;
  // The options are the run of non-blank lines around the cursor line.
  let start = cursorAt;
  while (start > 0 && body[start - 1].trim()) start--;
  let end = cursorAt;
  while (end + 1 < body.length && body[end + 1].trim()) end++;
  const options = body.slice(start, end + 1).map((line) => line.replace(MARKER, "").trim().replace(/^\d+\.\s+/, ""));
  const target = options.findIndex((text) => ACCEPT.test(text) && !REJECT.test(text));
  if (target < 0) return undefined;
  const moves = target - (cursorAt - start);
  return [...Array(Math.abs(moves)).fill(moves > 0 ? "Down" : "Up"), "Enter"];
}
