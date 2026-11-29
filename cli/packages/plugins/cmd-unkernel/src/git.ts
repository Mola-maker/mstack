/**
 * The directory to mount is the worktree git already has. `rev-parse
 * --show-toplevel` from inside a linked worktree is that worktree, so this
 * does not create one and does not consult `.mstack/worktree.json`.
 */

import { ExitCode, MolaError } from "@mola/plugin-sdk";

export interface RunnerResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type Runner = (argv: string[], opts?: { cwd?: string }) => Promise<RunnerResult>;

export async function resolveWorktree(run: Runner, cwd: string): Promise<string> {
  let inside: RunnerResult;
  try {
    inside = await run(["git", "rev-parse", "--is-inside-work-tree"], { cwd });
  } catch (err) {
    throw new MolaError(
      "UPSTREAM_UNAVAILABLE",
      `git failed (${err instanceof Error ? err.message : String(err)}). mola unkernel mounts the worktree git already has; it does not create one.`,
      ExitCode.Unavailable,
    );
  }
  if (inside.code !== 0 || inside.stdout.trim() !== "true") {
    throw new MolaError(
      "NO_INPUT",
      `${cwd} is not inside a git worktree. mola unkernel mounts the worktree git already has at /work; it does not create one (mola worktree new does that).`,
      ExitCode.NoInput,
    );
  }
  const top = await run(["git", "rev-parse", "--show-toplevel"], { cwd });
  const root = top.stdout.trim();
  if (top.code !== 0 || !root) {
    throw new MolaError(
      "NO_INPUT",
      `git rev-parse --show-toplevel failed: ${top.stderr.trim() || "no path"}`,
      ExitCode.NoInput,
    );
  }
  return root;
}
