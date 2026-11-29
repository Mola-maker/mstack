/**
 * cmd-unkernel: `mola unkernel exec -- <command>`.
 *
 * Optional. The `unkernel` npm package is a peer, resolved at runtime. Its
 * kernel wasm is GPL-2.0 and is not part of this package. A missing module
 * is an install hint (exit 69), not a crash.
 *
 * The mount is the git worktree the user is already in (`git rev-parse
 * --show-toplevel`), at /work, read-only unless --write. Network is off
 * unless --net. Neither flag makes this a security sandbox: the guest is a
 * Linux kernel inside this Node process.
 */

import { fileURLToPath } from "node:url";
import type { Io, PluginContext } from "@mola/plugin-sdk";
import { ExitCode, MolaError, definePlugin } from "@mola/plugin-sdk";
import { USAGE } from "./plan.js";
import { executeUnkernel, importUnkernel, jspiBuiltins, nodeMajor, type ExecOutput } from "./runtime.js";
import { locateUnkernel, reportUnkernel, unkernelFrom } from "./probe.js";

export * from "./plan.js";
export * from "./git.js";
export * from "./runtime.js";
export * from "./probe.js";

const here = fileURLToPath(import.meta.url);

/** Tokens after `unkernel exec` in the raw argv (the router drops dashes). */
export function tokensAfterExec(argv: string[]): string[] {
  const i = argv.indexOf("unkernel");
  if (i < 0) return [];
  const rest = argv.slice(i + 1);
  if (rest[0] !== "exec") return [];
  return rest.slice(1);
}

function publish(io: Io, output: ExecOutput): void {
  io.data({
    command: output.command,
    stdout: output.stdout,
    stderr: output.stderr,
    exitCode: output.exitCode,
    signal: output.signal,
    net: output.net,
    distro: output.distro,
    memoryMiB: output.memoryMiB,
    guestCwd: output.guestCwd,
    mounts: output.mounts,
  });
  if (io.json) return;
  if (output.net) {
    process.stderr.write("guest network is on via the host's sockets. This is not a security sandbox.\n");
  }
  if (output.stdout.length > 0) {
    process.stdout.write(output.stdout);
    if (!output.stdout.endsWith("\n")) process.stdout.write("\n");
  }
  if (output.stderr.length > 0) {
    process.stderr.write(output.stderr);
    if (!output.stderr.endsWith("\n")) process.stderr.write("\n");
  }
  process.stderr.write(`exit: ${output.exitCode}\n`);
}

export default definePlugin({
  activate(ctx: PluginContext) {
    ctx.doctor.registerCheck({
      id: "unkernel",
      description: "optional unkernel guest: Node >= 24, JSPI (WebAssembly.Suspending), and the unkernel package",
      async run() {
        const nodeVersion = process.version;
        const jspi = jspiBuiltins();
        const from = unkernelFrom(here, process.cwd());
        const located = locateUnkernel(from);
        let support: { ok: boolean; problems: string[] } | undefined;
        // Importing unkernel on Node 22 can throw. Report the three facts first.
        if (nodeMajor(nodeVersion) >= 24 && jspi && located.installed) {
          try {
            const api = await importUnkernel(from);
            support = await api.checkSupport();
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            support = { ok: false, problems: [message] };
          }
        }
        return reportUnkernel({ nodeVersion, jspi, located, support });
      },
    });

    ctx.commands.register({
      path: ["unkernel"],
      description: "optional unkernel guest (needs the unkernel package; not a sandbox)",
      async handler() {
        throw new MolaError("USAGE_ERROR", USAGE, ExitCode.Usage);
      },
    });

    ctx.commands.register({
      path: ["unkernel", "exec"],
      description: "one command; this git worktree at /work, read-only, network off (not a sandbox)",
      async handler(_args, io) {
        const output = await executeUnkernel(tokensAfterExec(process.argv), io.cwd, {
          run: (argv, opts) => ctx.process.exec(argv, opts),
          load: (files) => importUnkernel(files),
          fromFiles: unkernelFrom(here, io.cwd),
          nodeVersion: process.version,
          jspi: jspiBuiltins(),
        });
        publish(io, output);
        return output.exitCode as ExitCode;
      },
    });
  },
});
