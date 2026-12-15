import assert from "node:assert/strict";
import {
  globalMaxSessionsFromSettings,
  globalSpawnLimitReason,
  MANAGED_SESSIONS_FORMAT,
  managedSessionsFromList,
  maxSessionsFromSettings,
  spawnLimitReason,
} from "./limits";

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


// Global cap shared by all supervisors.
assert.equal(globalMaxSessionsFromSettings({}), 6);
assert.equal(globalMaxSessionsFromSettings({ supervisors: {} }), 6);
assert.equal(globalMaxSessionsFromSettings({ supervisors: { maxSessions: "3" } }), 6);
assert.equal(globalMaxSessionsFromSettings({ supervisors: { maxSessions: 2.5 } }), 6);
assert.equal(globalMaxSessionsFromSettings({ supervisors: { maxSessions: 0 } }), undefined);
assert.equal(globalMaxSessionsFromSettings({ supervisors: { maxSessions: -1 } }), undefined);
assert.equal(globalMaxSessionsFromSettings({ supervisors: { maxSessions: 3 } }), 3);
assert.equal(MANAGED_SESSIONS_FORMAT.split("\t").length, 5);
assert.deepEqual(
  managedSessionsFromList("main\t\t\t\t\npi-supervisor-a\t1\t\t\t\nclaude-b\t\t1\t\t\ncodex-c\t\t\t1\t\nagy-d\t\t\t\t1\n"),
  ["pi-supervisor-a", "claude-b", "codex-c", "agy-d"],
);
assert.equal(globalSpawnLimitReason(undefined, ["a", "b"]), undefined);
assert.equal(globalSpawnLimitReason(3, ["a", "b"]), undefined);
const globalFull = globalSpawnLimitReason(2, ["pi-supervisor-a", "claude-b"]) ?? "";
assert.match(globalFull, /global limit of 2/);
assert.match(globalFull, /pi-supervisor-a, claude-b/);
assert.match(globalFull, /supervisors\.maxSessions/);

console.log("claude-supervisor limit tests passed");
