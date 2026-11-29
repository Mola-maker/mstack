// The save step and the template must name the same archive directory.
// A bare `handoff-archive/` is the repo root; the previous handoff belongs next to `.mstack/handoff.md`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const skillDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const skill = readFileSync(join(skillDir, "SKILL.md"), "utf8");
const template = readFileSync(join(skillDir, "references", "handoff-template.md"), "utf8");

test("save moves the previous handoff to .mstack/handoff-archive/", () => {
  assert.match(skill, /move the prior one to `\.mstack\/handoff-archive\/`/);
  assert.match(template, /previous version goes to `\.mstack\/handoff-archive\/`/);
  assert.doesNotMatch(skill, /to `handoff-archive\/`/);
});
