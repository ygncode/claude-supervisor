import assert from "node:assert/strict";
import { classifyPane } from "./classifier";

const active = classifyPane(`✻ Creating… (2m 17s · ↓ 8.8k tokens · thinking with max effort)\n❯\n⏵⏵ accept edits on · esc to interrupt`);
assert.equal(active.status, "active");
assert.equal(active.claudeLike, true);

const question = classifyPane(`I found two valid approaches. Which option should I use?\n❯\n⏵⏵ accept edits on`);
assert.equal(question.status, "idle");
assert.equal(question.question, true);

const permission = classifyPane(`Bash command\n  rm -rf dist\nDo you want to proceed?\n❯ 1. Yes\n  2. No, and tell Claude what to do differently\nEsc to cancel`);
assert.equal(permission.status, "permission");
assert.equal(permission.dangerous, true);

const routinePermission = classifyPane(`Bash command\n  npm test\nDo you want to proceed?\n❯ 1. Yes\n  2. No\nEsc to cancel`);
assert.equal(routinePermission.status, "permission");
assert.equal(routinePermission.dangerous, false);

const failed = classifyPane(`Test run completed.\n\nCommand exited with code 1\n\n❯\n⏵⏵ accept edits on`);
assert.equal(failed.status, "idle");
assert.equal(failed.unresolvedFailure, true);

const fixed = classifyPane(`Done — fixed the prior build error.\nAll tests passed.\n\n❯\n⏵⏵ accept edits on`);
assert.equal(fixed.unresolvedFailure, false);

// Old activity and permission prompts in scrollback must not override the live tail.
const stale = classifyPane(`✻ Creating…\nDo you want to proceed?\n❯ 1. Yes\n${Array.from({ length: 18 }, (_, index) => `completed line ${index + 1}`).join("\n")}\nDone.\n❯\n⏵⏵ accept edits on`);
assert.equal(stale.status, "idle");
assert.equal(stale.dangerous, false);

const missing = classifyPane("", false);
assert.equal(missing.status, "missing");
assert.equal(missing.claudeLike, false);
assert.equal(missing.unresolvedFailure, false);

console.log("claude-supervisor classifier tests passed");
