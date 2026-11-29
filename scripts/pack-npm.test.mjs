// The npm tarball is also the mstack checkout the CLI walks up to. 0.11.0 shipped
// commands/go.md and .claude-plugin/plugin.json but not the files those two need.
// The unkernel kernel wasm stays out of that tarball.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { NPM_FILES, SHIPPED_FILES, copyRuntime, findKernelPayload, withoutBundledKernel } from "./pack-npm.mjs";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");

test("the staged package carries routing config and the /go script, and not personal instructions", () => {
  const src = readFileSync(new URL("./pack-npm.mjs", import.meta.url), "utf8");
  assert.match(src, /config\/model-routing\.json/, "pack-npm.mjs must ship config/model-routing.json");
  assert.match(src, /scripts\/go-progress\.mjs/, "pack-npm.mjs must ship scripts/go-progress.mjs");
  for (const rel of ["config/model-routing.json", "scripts/go-progress.mjs", "config/dsh-roles/m-think.yml", "config/dsh-roles/m-build.yml", "config/dsh-roles/m-operate.yml", "config/dsh-roles/m-bulk.yml"]) {
    assert.ok(SHIPPED_FILES.includes(rel), rel);
  }
  assert.equal(SHIPPED_FILES.includes("config/agent-instructions.md"), false);
  assert.ok(NPM_FILES.includes("config") && NPM_FILES.includes("scripts"));

  const stage = mkdtempSync(join(tmpdir(), "mstack-pack-"));
  try {
    copyRuntime(repo, stage);
    assert.equal(existsSync(join(stage, "config", "agent-instructions.md")), false);
    const routing = JSON.parse(readFileSync(join(stage, "config", "model-routing.json"), "utf8"));
    assert.ok(routing.tasks && Object.keys(routing.tasks).length > 0);
    assert.match(readFileSync(join(stage, "commands", "go.md"), "utf8"), /\$\{CLAUDE_PLUGIN_ROOT\}\/scripts\/go-progress\.mjs/);
    assert.equal(existsSync(join(stage, "scripts", "go-progress.mjs")), true);

    // same walk as plugin-sdk routingFilePath: from the bundled plugin-sdk up to plugin.json
    const dist = join(stage, "node_modules", "@mola", "plugin-sdk", "dist");
    mkdirSync(dist, { recursive: true });
    writeFileSync(join(dist, "routing.js"), "");
    let dir = dist;
    let found = null;
    for (let i = 0; i < 16; i++) {
      if (existsSync(join(dir, ".claude-plugin", "plugin.json"))) {
        found = join(dir, "config", "model-routing.json");
        break;
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    assert.equal(found, join(stage, "config", "model-routing.json"));
    assert.equal(existsSync(found), true);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
});

test("withoutBundledKernel drops unkernel and keeps the other dependencies", () => {
  const out = withoutBundledKernel({
    name: "@mola/plugin-cmd-unkernel",
    dependencies: { "@mola/plugin-sdk": "0.1.0" },
    optionalDependencies: { unkernel: "0.2.0-261128-df6d726" },
    peerDependencies: { unkernel: "0.2.0-261128-df6d726", other: "1.0.0" },
    peerDependenciesMeta: { unkernel: { optional: true }, other: { optional: true } },
  });
  assert.deepEqual(out.dependencies, { "@mola/plugin-sdk": "0.1.0" });
  assert.equal(out.optionalDependencies, undefined);
  assert.deepEqual(out.peerDependencies, { other: "1.0.0" });
  assert.deepEqual(out.peerDependenciesMeta, { other: { optional: true } });
  assert.equal(out.name, "@mola/plugin-cmd-unkernel");
});

test("findKernelPayload names unkernel.wasm and distro images", () => {
  const dir = mkdtempSync(join(tmpdir(), "mola-pack-"));
  mkdirSync(join(dir, "dist"));
  writeFileSync(join(dir, "dist", "index.js"), "ok");
  assert.deepEqual(findKernelPayload(dir), []);
  writeFileSync(join(dir, "dist", "unkernel.wasm"), "nope");
  writeFileSync(join(dir, "alpine.erofs"), "nope");
  const hits = findKernelPayload(dir);
  assert.equal(hits.length, 2);
  assert.ok(hits.some((p) => p.endsWith("unkernel.wasm")));
  assert.ok(hits.some((p) => p.endsWith("alpine.erofs")));
});
