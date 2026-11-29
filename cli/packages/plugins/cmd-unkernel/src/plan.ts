/**
 * Argument plan for `mola unkernel exec`.
 *
 * The guest command is one program (busybox on the base shell), not a shell
 * pipeline: `mola unkernel exec -- sh -c "uname -a"` when a shell is needed.
 * Flags are read from the raw argv because the router turns `-a` into a flag.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { ExitCode, MolaError } from "@mola/plugin-sdk";

/** Version whose SDK this plugin was written against (npm `unkernel`). */
export const UNKERNEL_VERSION = "0.2.0-261128-df6d726";

export const DEFAULT_MEMORY_MIB = 256;
export const DEFAULT_TIMEOUT_SEC = 60;

/**
 * Shown when the package cannot be loaded. The wasm stays in the `unkernel`
 * package; `@molamaker/mstack` does not vendor or pack it.
 */
export const INSTALL_HINT =
  "unkernel is optional and is not bundled with mola (the kernel is GPL-2.0; the npm package is MIT AND GPL-2.0-only, and its wasm is not packed into @molamaker/mstack). " +
  `Install the tested release so Node can resolve it from this process: npm install -g unkernel@${UNKERNEL_VERSION} ` +
  `or npm install unkernel@${UNKERNEL_VERSION} in the project you run from.`;

export const USAGE = [
  "usage: mola unkernel exec [--mem <mib>] [--timeout <sec>] [--distro none|alpine|debian|<image>] [--mount <host>:<guest>[:ro|:rw]] [--write] [--net] [--] <command> [args...]",
  "Mounts the git worktree you are already in at /work (read-only unless --write). Does not create a worktree.",
  "Network is off unless --net, which gives the guest the host's sockets (unkernel directBackend). This is not a security sandbox.",
  "This slice does not listen on a port. There is no --forward; a later forward would bind 127.0.0.1 only.",
  `Defaults: --mem ${DEFAULT_MEMORY_MIB}, --timeout ${DEFAULT_TIMEOUT_SEC}, --distro none (no image download), mounts read-only, network off.`,
  "alpine and debian download a distro image once into the unkernel cache. The base shell (--distro none) does not.",
  INSTALL_HINT,
].join("\n");

export function usage(message?: string): MolaError {
  return new MolaError("USAGE_ERROR", message ? `${message}\n${USAGE}` : USAGE, ExitCode.Usage);
}

export interface MountPlan {
  host: string;
  guest: string;
  readOnly: boolean;
  /** "worktree" is the automatic /work mount; "flag" came from --mount. */
  source: "worktree" | "flag";
}

export interface ParsedExec {
  memoryMiB: number;
  timeoutSec: number;
  /** False unless --net. --no-net is the default, accepted so it can be said explicitly. */
  net: boolean;
  /** "none", "alpine", "debian", or an absolute image path. */
  distro: string;
  /** Makes the automatic /work mount writable. Extra mounts stay read-only unless they say :rw. */
  write: boolean;
  extraMounts: MountPlan[];
  command: string[];
}

export interface ExecPlan extends ParsedExec {
  mounts: MountPlan[];
  guestCwd: string;
}

const GLOBAL_BOOL = new Set(["--json", "--verbose", "--quiet", "--yes", "--no-color", "-v", "-q"]);

function takeValue(tokens: string[], i: number, flag: string): { value: string; next: number } {
  const cur = tokens[i];
  const eq = cur.indexOf("=");
  if (eq >= 0) return { value: cur.slice(eq + 1), next: i + 1 };
  const value = tokens[i + 1];
  if (value === undefined || value === "--" || value.startsWith("-")) throw usage(`${flag} needs a value`);
  return { value, next: i + 2 };
}

function intInRange(flag: string, raw: string, min: number, max: number): number {
  if (!/^\d+$/.test(raw)) throw usage(`${flag} is a whole number from ${min} to ${max}`);
  const n = Number(raw);
  if (n < min || n > max) throw usage(`${flag} is a whole number from ${min} to ${max}`);
  return n;
}

/** host:guest[:ro|:rw]. Missing mode is read-only. Guest paths are Linux paths. */
export function parseMountSpec(spec: string, cwd: string): { host: string; guest: string; readOnly: boolean } {
  let body = spec;
  let readOnly = true;
  if (body.endsWith(":ro")) body = body.slice(0, -3);
  else if (body.endsWith(":rw")) {
    readOnly = false;
    body = body.slice(0, -3);
  }
  const idx = body.lastIndexOf(":");
  if (idx <= 0) throw usage(`--mount ${spec} must be host:guest[:ro|:rw]`);
  let guest = body.slice(idx + 1);
  if (guest.length > 1 && guest.endsWith("/")) guest = guest.slice(0, -1);
  if (!guest.startsWith("/") || guest === "/" || guest.includes("\0") || guest.split("/").includes("..")) {
    throw usage(`--mount guest path must be an absolute Linux path other than / and must not contain "..": ${guest}`);
  }
  const host = path.resolve(cwd, body.slice(0, idx));
  let st: fs.Stats;
  try {
    st = fs.statSync(host);
  } catch {
    throw usage(`--mount host is not a directory: ${host}`);
  }
  if (!st.isDirectory()) throw usage(`--mount host is not a directory: ${host}`);
  return { host, guest, readOnly };
}

/**
 * Flags end at the first positional or at `--`. Guest args after that keep
 * their dashes (`uname -a`). `--forward` and friends are refused: this slice
 * opens no socket.
 */
export function parseExecInvocation(tokens: string[], cwd: string): ParsedExec {
  let memoryMiB = DEFAULT_MEMORY_MIB;
  let timeoutSec = DEFAULT_TIMEOUT_SEC;
  let net = false;
  let sawNet = false;
  let sawNoNet = false;
  let distro = "none";
  let write = false;
  let sawWrite = false;
  let sawReadOnly = false;
  const extraMounts: MountPlan[] = [];
  let i = 0;
  for (; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === "--") {
      i++;
      break;
    }
    if (GLOBAL_BOOL.has(t) || /^-vv+$/.test(t)) continue;
    if (t === "--cwd" || t === "--config") {
      if (tokens[i + 1] === undefined) throw usage(`${t} needs a value`);
      i++;
      continue;
    }
    if (t === "--net") {
      sawNet = true;
      net = true;
      continue;
    }
    if (t === "--no-net") {
      sawNoNet = true;
      net = false;
      continue;
    }
    if (t === "--write") {
      sawWrite = true;
      write = true;
      continue;
    }
    if (t === "--read-only") {
      sawReadOnly = true;
      write = false;
      continue;
    }
    if (t === "--forward" || t === "--listen" || t === "--port" || t === "--bind" || t === "--host" || t.startsWith("--forward=") || t.startsWith("--listen=") || t.startsWith("--port=") || t.startsWith("--bind=") || t.startsWith("--host=")) {
      throw usage(`${t.split("=")[0]} is not in this slice. mola unkernel does not listen. A later forward would bind 127.0.0.1 only.`);
    }
    if (t === "--mem" || t.startsWith("--mem=")) {
      const got = takeValue(tokens, i, "--mem");
      memoryMiB = intInRange("--mem", got.value, 32, 8192);
      i = got.next - 1;
      continue;
    }
    if (t === "--timeout" || t.startsWith("--timeout=")) {
      const got = takeValue(tokens, i, "--timeout");
      timeoutSec = intInRange("--timeout", got.value, 1, 3600);
      i = got.next - 1;
      continue;
    }
    if (t === "--distro" || t.startsWith("--distro=")) {
      const got = takeValue(tokens, i, "--distro");
      distro = resolveDistro(got.value, cwd);
      i = got.next - 1;
      continue;
    }
    if (t === "--mount" || t.startsWith("--mount=")) {
      const got = takeValue(tokens, i, "--mount");
      const mount = parseMountSpec(got.value, cwd);
      extraMounts.push({ ...mount, source: "flag" });
      i = got.next - 1;
      continue;
    }
    if (t.startsWith("-")) throw usage(`unknown flag ${t}`);
    break;
  }
  if (sawNet && sawNoNet) throw usage("pass only one of --net and --no-net");
  if (sawWrite && sawReadOnly) throw usage("pass only one of --write and --read-only");
  const command = tokens.slice(i);
  if (command.length === 0 || command[0].length === 0) throw usage("name the guest command after the flags (mola unkernel exec -- uname -a)");
  const guests = new Set<string>();
  for (const m of extraMounts) {
    if (guests.has(m.guest)) throw usage(`guest path ${m.guest} is mounted more than once`);
    guests.add(m.guest);
  }
  return { memoryMiB, timeoutSec, net, distro, write, extraMounts, command };
}

function resolveDistro(value: string, cwd: string): string {
  if (value === "none" || value === "alpine" || value === "debian") return value;
  const abs = path.resolve(cwd, value);
  let st: fs.Stats;
  try {
    st = fs.statSync(abs);
  } catch {
    throw usage(`--distro ${value} is not none, alpine, debian, or an existing image file`);
  }
  if (!st.isFile()) throw usage(`--distro ${value} is not a file`);
  return abs;
}

/** Guest cwd corresponding to `cwd` when the worktree root is mounted at /work. */
export function guestCwdFor(worktreeRoot: string, cwd: string): string {
  const rel = path.relative(worktreeRoot, cwd);
  if (!rel || rel === "") return "/work";
  if (rel.startsWith("..") || path.isAbsolute(rel)) return "/work";
  return `/work/${rel.split(path.sep).join("/")}`;
}

/**
 * Attach the automatic /work mount. An explicit --mount of /work replaces it.
 * --write does not flip an explicit mount; :rw does.
 */
export function withWorktree(parsed: ParsedExec, cwd: string, worktreeRoot: string): ExecPlan {
  const root = path.resolve(worktreeRoot);
  let st: fs.Stats;
  try {
    st = fs.statSync(root);
  } catch {
    throw new MolaError("NO_INPUT", `git worktree ${root} is not a directory`, ExitCode.NoInput);
  }
  if (!st.isDirectory()) throw new MolaError("NO_INPUT", `git worktree ${root} is not a directory`, ExitCode.NoInput);
  const explicit = parsed.extraMounts.find((m) => m.guest === "/work");
  if (parsed.write && explicit?.readOnly) {
    throw usage("--write conflicts with --mount ...:/work:ro; drop one of them");
  }
  const mounts: MountPlan[] = explicit
    ? [...parsed.extraMounts]
    : [{ host: root, guest: "/work", readOnly: !parsed.write, source: "worktree" }, ...parsed.extraMounts];
  const work = mounts.find((m) => m.guest === "/work");
  return {
    ...parsed,
    mounts,
    guestCwd: work ? guestCwdFor(work.host, path.resolve(cwd)) : "/",
  };
}
