import assert from "node:assert/strict";
import { trustKeys } from "./trust";

// Claude Code 2026: the cursor starts on "No, exit".
const claude = `────────────────────────────────────────────────────────────────────────────────
 Accessing workspace:

 /private/tmp/swarm-smoke

 Quick safety check: Is this a project you created or one you trust? (Like your
 own code, a well-known open source project, or work from your team). If not,
 take a moment to review what's in this folder first.

 Claude Code'll be able to read, edit, and execute files here.

 Security guide

 ❯ No, exit
   Yes, I trust this folder

 Enter to confirm · Esc to cancel
`;
assert.deepEqual(trustKeys(claude), ["Down", "Enter"]);

const codex = `  Folder access
  /private/tmp/swarm-smoke

  Trust this folder? Codex can read, edit, and run files here, subject to your permission settings. Folder settings can run code automatically, even without a model request. Continue only if you
  trust these files. Your trust decision will be saved.

› 1. Trust and continue
  2. Back to Agent Command Center

  enter continue · esc back · ⌃c quit
`;
assert.deepEqual(trustKeys(codex), ["Enter"]);

const agy = `Accessing workspace:
/tmp/swarm-smoke

Do you trust the contents of this project?
Antigravity CLI requires permission to read, edit, and execute files here.

> Yes, I trust this folder
  No, exit

  ↑/↓ Navigate · enter Confirm
`;
assert.deepEqual(trustKeys(agy), ["Enter"]);

// Command permission prompts are never answered.
assert.equal(trustKeys(`Bash command\n  rm -rf dist\nDo you want to proceed?\n❯ 1. Yes\n  2. No\nEsc to cancel`), undefined);
assert.equal(trustKeys(`Would you like to run the following command?\n$ npm test\n› 1. Yes, proceed\n  2. No\n`), undefined);
// A trust question with no selectable trust option is left alone.
assert.equal(trustKeys(`Do you trust the contents of this project?\n> No, exit\n`), undefined);
// Text mentioning trust in normal output is not a dialog.
assert.equal(trustKeys(`I updated the trust store config.\n❯ `), undefined);
console.log("trust tests passed");
