/**
 * Boot unkernel, run one program, stop the kernel.
 *
 * Network stays off unless the plan says so: createKernel is called without
 * `net` (the SDK default, the same as the CLI --no-net). Mounts pass
 * `readOnly` explicitly because the SDK's own default is writable.
 * Nothing here listens. directBackend() is outbound host sockets only, and
 * only after --net. That is not a security sandbox.
 */

import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { ExitCode, MolaError } from "@mola/plugin-sdk";
import type { ExecPlan } from "./plan.js";
import { INSTALL_HINT, parseExecInvocation, withWorktree } from "./plan.js";
import { resolveWorktree, type Runner } from "./git.js";

export interface GuestExecResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: number | null;
}

export interface GuestKernel {
  exec(file: string, args?: readonly string[], opts?: { cwd?: string; signal?: AbortSignal }): Promise<GuestExecResult>;
  stop(): Promise<unknown>;
}

/** The slice of the unkernel SDK this command calls. Loaded at runtime. */
export interface UnkernelApi {
  checkSupport(): Promise<{ ok: boolean; problems: string[] }>;
  createKernel(opts: {
    memoryMiB?: number;
    net?: unknown;
    distro?: string;
    mounts?: Record<string, { fs: unknown; readOnly: boolean }>;
  }): Promise<GuestKernel>;
  nodeFs(dir: string): unknown;
  directBackend(): unknown;
  fetchDistro(name: string): Promise<string>;
}

export type ResolveFn = (fromFile: string, spec: string) => string;

export function nodeResolve(fromFile: string, spec: string): string {
  return createRequire(fromFile).resolve(spec);
}

export function isNotFound(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  return code === "MODULE_NOT_FOUND" || code === "ERR_MODULE_NOT_FOUND";
}

export function missingUnkernelError(): MolaError {
  return new MolaError("UPSTREAM_UNAVAILABLE", INSTALL_HINT, ExitCode.Unavailable);
}

export function nodeMajor(version: string): number {
  const n = Number(version.replace(/^v/, "").split(".")[0]);
  return Number.isFinite(n) ? n : 0;
}

/** JSPI is WebAssembly.Suspending plus WebAssembly.promising. Node 22 has neither. */
export function jspiBuiltins(wasm?: { Suspending?: unknown; promising?: unknown }): boolean {
  const extra = wasm ?? (globalThis as { WebAssembly?: { Suspending?: unknown; promising?: unknown } }).WebAssembly;
  return typeof extra?.Suspending === "function" && typeof extra?.promising === "function";
}

/** Null when this process can load a kernel. The string is the reason it cannot. */
export function runtimeBlock(nodeVersion: string, jspi: boolean): string | null {
  if (nodeMajor(nodeVersion) < 24) {
    return `Node ${nodeVersion} cannot run unkernel (need Node >= 24, with JSPI). ${INSTALL_HINT}`;
  }
  if (!jspi) {
    return `JSPI is missing (WebAssembly.Suspending and WebAssembly.promising). unkernel cannot boot here. ${INSTALL_HINT}`;
  }
  return null;
}

/**
 * Import `unkernel` from the first from-file whose node resolution finds it.
 * A missing package becomes the install hint, not a raw MODULE_NOT_FOUND.
 */
export async function importUnkernel(fromFiles: string[], resolve: ResolveFn = nodeResolve): Promise<UnkernelApi> {
  for (const from of fromFiles) {
    let entry: string;
    try {
      entry = resolve(from, "unkernel");
    } catch (err) {
      if (isNotFound(err)) continue;
      throw err;
    }
    try {
      const mod = (await import(pathToFileURL(entry).href)) as Partial<UnkernelApi>;
      if (typeof mod.createKernel !== "function" || typeof mod.nodeFs !== "function" || typeof mod.directBackend !== "function" || typeof mod.checkSupport !== "function" || typeof mod.fetchDistro !== "function") {
        throw new MolaError("UPSTREAM_UNAVAILABLE", `unkernel at ${entry} is missing createKernel, nodeFs, directBackend, checkSupport, or fetchDistro. ${INSTALL_HINT}`, ExitCode.Unavailable);
      }
      return mod as UnkernelApi;
    } catch (err) {
      if (err instanceof MolaError) throw err;
      throw new MolaError(
        "UPSTREAM_UNAVAILABLE",
        `unkernel at ${entry} failed to load: ${err instanceof Error ? err.message : String(err)}. It needs Node >= 24 with JSPI. ${INSTALL_HINT}`,
        ExitCode.Unavailable,
      );
    }
  }
  throw missingUnkernelError();
}

export interface ExecOutput {
  stdout: string;
  stderr: string;
  exitCode: number;
  signal: number | null;
  net: boolean;
  distro: string;
  memoryMiB: number;
  guestCwd: string;
  command: string[];
  mounts: { host: string; guest: string; readOnly: boolean }[];
}

/**
 * Start a kernel and run the plan. `net` is set only when plan.net is true.
 * Every mount's readOnly is passed through; a missing boolean is a bug.
 */
export async function bootAndExec(plan: ExecPlan, api: UnkernelApi): Promise<ExecOutput> {
  const mounts: Record<string, { fs: unknown; readOnly: boolean }> = {};
  for (const m of plan.mounts) {
    if (m.readOnly !== true && m.readOnly !== false) {
      throw new MolaError("INTERNAL_ERROR", `mount ${m.guest} has no readOnly flag`, ExitCode.Software);
    }
    mounts[m.guest] = { fs: api.nodeFs(m.host), readOnly: m.readOnly };
  }
  const opts: {
    memoryMiB: number;
    mounts: typeof mounts;
    net?: unknown;
    distro?: string;
  } = { memoryMiB: plan.memoryMiB, mounts };
  if (plan.net) opts.net = api.directBackend();
  if (plan.distro === "alpine" || plan.distro === "debian") opts.distro = await api.fetchDistro(plan.distro);
  else if (plan.distro !== "none") opts.distro = plan.distro;

  const vm = await api.createKernel(opts);
  try {
    const [file, ...args] = plan.command;
    let result: GuestExecResult;
    try {
      result = await vm.exec(file, args, { cwd: plan.guestCwd, signal: AbortSignal.timeout(plan.timeoutSec * 1000) });
    } catch (err) {
      if (isTimeout(err)) {
        throw new MolaError("UPSTREAM_UNAVAILABLE", `command timed out after ${plan.timeoutSec}s`, 124 as ExitCode);
      }
      throw err instanceof MolaError
        ? err
        : new MolaError("UPSTREAM_UNAVAILABLE", `unkernel exec failed: ${err instanceof Error ? err.message : String(err)}`, ExitCode.Unavailable);
    }
    const signal = result.signal;
    const exitCode = result.exitCode === null || result.exitCode === undefined ? (signal != null ? 128 + signal : 1) : result.exitCode;
    return {
      stdout: typeof result.stdout === "string" ? result.stdout : "",
      stderr: typeof result.stderr === "string" ? result.stderr : "",
      exitCode,
      signal: signal ?? null,
      net: plan.net,
      distro: plan.distro,
      memoryMiB: plan.memoryMiB,
      guestCwd: plan.guestCwd,
      command: plan.command,
      mounts: plan.mounts.map(({ host, guest, readOnly }) => ({ host, guest, readOnly })),
    };
  } finally {
    try {
      await vm.stop();
    } catch {
      // the kernel may already have halted
    }
  }
}

function isTimeout(err: unknown): boolean {
  return !!err && typeof err === "object" && (err as { name?: string }).name === "TimeoutError";
}

export interface ExecDeps {
  run: Runner;
  load: (fromFiles: string[]) => Promise<UnkernelApi>;
  fromFiles: string[];
  nodeVersion: string;
  jspi: boolean;
}

/** Parse, find the existing worktree, load unkernel, run one command. */
export async function executeUnkernel(tokens: string[], cwd: string, deps: ExecDeps): Promise<ExecOutput> {
  const parsed = parseExecInvocation(tokens, cwd);
  const block = runtimeBlock(deps.nodeVersion, deps.jspi);
  if (block) throw new MolaError("UPSTREAM_UNAVAILABLE", block, ExitCode.Unavailable);
  const root = await resolveWorktree(deps.run, cwd);
  const plan = withWorktree(parsed, cwd, root);
  let api: UnkernelApi;
  try {
    api = await deps.load(deps.fromFiles);
  } catch (err) {
    if (err instanceof MolaError) throw err;
    if (isNotFound(err)) throw missingUnkernelError();
    throw new MolaError("UPSTREAM_UNAVAILABLE", `unkernel failed to load: ${err instanceof Error ? err.message : String(err)}. ${INSTALL_HINT}`, ExitCode.Unavailable);
  }
  const support = await api.checkSupport();
  if (!support.ok) {
    throw new MolaError(
      "UPSTREAM_UNAVAILABLE",
      `unkernel checkSupport failed: ${support.problems.join("; ") || "not ok"}. ${INSTALL_HINT}`,
      ExitCode.Unavailable,
    );
  }
  return bootAndExec(plan, api);
}
