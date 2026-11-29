/**
 * Doctor facts for the optional path. A missing package or an old Node is a
 * warning: the rest of mola runs without unkernel. The command itself errors.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { CheckResult } from "@mola/plugin-sdk";
import { INSTALL_HINT } from "./plan.js";
import { nodeMajor, nodeResolve, type ResolveFn } from "./runtime.js";

export interface LocatedPackage {
  installed: boolean;
  version?: string;
  path?: string;
}

export function locateUnkernel(fromFiles: string[], resolve: ResolveFn = nodeResolve): LocatedPackage {
  for (const from of fromFiles) {
    let pkgJson: string;
    try {
      pkgJson = resolve(from, "unkernel/package.json");
    } catch {
      continue;
    }
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgJson, "utf8")) as { version?: string };
      return { installed: true, version: typeof pkg.version === "string" ? pkg.version : undefined, path: pkgJson };
    } catch {
      return { installed: true, path: pkgJson };
    }
  }
  return { installed: false };
}

export interface ProbeInput {
  nodeVersion: string;
  jspi: boolean;
  located: LocatedPackage;
  /** Set only when Node, JSPI, and the package were all present enough to import. */
  support?: { ok: boolean; problems: string[] };
}

/** ok is always true: this check must not fail `mola doctor`. warn marks the gap. */
export function reportUnkernel(input: ProbeInput): CheckResult {
  const nodeOk = nodeMajor(input.nodeVersion) >= 24;
  const parts = [
    nodeOk ? `node ${input.nodeVersion}` : `node ${input.nodeVersion} (need >= 24)`,
    input.jspi ? "JSPI ok (WebAssembly.Suspending)" : "JSPI missing (WebAssembly.Suspending / promising)",
    input.located.installed
      ? `unkernel ${input.located.version ?? "unknown"}${input.located.path ? ` (${input.located.path})` : ""}`
      : `unkernel not installed. ${INSTALL_HINT}`,
  ];
  if (input.support) {
    parts.push(input.support.ok ? "checkSupport ok" : `checkSupport failed: ${input.support.problems.join("; ") || "not ok"}`);
  }
  const ready = nodeOk && input.jspi && input.located.installed && input.support?.ok === true;
  if (ready) return { ok: true, message: parts.join("; ") };
  return { ok: true, warn: true, message: `optional path cannot run: ${parts.join("; ")}` };
}

/**
 * Node resolution starts at a filename. The project directory is first (a
 * local install), then this plugin file (a global `unkernel` beside mola).
 * The package.json does not have to exist.
 */
export function unkernelFrom(pluginFile: string, cwd: string): string[] {
  return [path.join(cwd, "package.json"), pluginFile];
}
