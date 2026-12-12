import assert from "node:assert/strict";
import { maxSessionsFromSettings, spawnLimitReason } from "./limits";

// Unlimited unless a positive whole number is set.
assert.equal(maxSessionsFromSettings({}), undefined);
assert.equal(maxSessionsFromSettings({ claudeSupervisor: { maxSessions: 0 } }), undefined);
assert.equal(maxSessionsFromSettings({ claudeSupervisor: { maxSessions: "4" } }), undefined);
assert.equal(maxSessionsFromSettings({ claudeSupervisor: { maxSessions: 4 } }), 4);
// Another supervisor's cap does not apply here.
assert.equal(maxSessionsFromSettings({ piSupervisor: { maxSessions: 4 } }), undefined);

assert.equal(spawnLimitReason(undefined, ["a", "b", "c"]), undefined);
assert.equal(spawnLimitReason(3, ["a", "b"]), undefined);
const full = spawnLimitReason(2, ["claude-a", "claude-b"]) ?? "";
assert.match(full, /limit of 2/);
assert.match(full, /claudeSupervisor\.maxSessions/);

console.log("claude-supervisor limit tests passed");
