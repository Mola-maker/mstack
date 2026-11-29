import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { MolaError, type Io, type PluginContext } from "@mola/plugin-sdk";
import plugin, {
  INSTALL_HINT,
  UNKERNEL_VERSION,
  executeUnkernel,
  importUnkernel,
  jspiBuiltins,
  locateUnkernel,
  nodeMajor,
  parseExecInvocation,
  reportUnkernel,
  resolveWorktree,
  tokensAfterExec,
  withWorktree,
  type ExecDeps,
  type GuestKernel,
  type UnkernelApi,
} from "@mola/plugin-cmd-unkernel";

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function repo(): string {
  const dir = path.join(tmp("mola-uk-"), "proj");
  fs.mkdirSync(dir);
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.email", "t@t"]);
  git(dir, ["config", "user.name", "t"]);
  fs.writeFileSync(path.join(dir, "f.txt"), "x\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "init"]);
  return dir;
}

interface Capture {
  opts?: { memoryMiB?: number; net?: unknown; distro?: string; mounts?: Record<string, { fs: unknown; readOnly: boolean }> };
  exec?: { file: string; args: readonly string[] | undefined; cwd?: string };
  stopped: boolean;
  created: number;
  fetched: string[];
}

function fakeApi(cap: Capture, execResult?: Partial<{ stdout: string; stderr: string; exitCode: number | null; signal: number | null }>): UnkernelApi {
  return {
    async checkSupport() {
      return { ok: true, problems: [] };
    },
    nodeFs(dir: string) {
      return { dir };
    },
    directBackend() {
      return { kind: "direct" };
    },
    async fetchDistro(name: string) {
      cap.fetched.push(name);
      return `/cache/${name}.erofs`;
    },
    async createKernel(opts) {
      cap.created++;
      cap.opts = opts;
      const kernel: GuestKernel = {
        async exec(file, args, eopts) {
          cap.exec = { file, args, cwd: eopts?.cwd };
          return {
            stdout: execResult?.stdout ?? "Linux\n",
            stderr: execResult?.stderr ?? "",
            exitCode: execResult?.exitCode === undefined ? 0 : execResult.exitCode,
            signal: execResult?.signal ?? null,
          };
        },
        async stop() {
          cap.stopped = true;
        },
      };
      return kernel;
    },
  };
}

function gitRunner(root: string, calls: string[][]): ExecDeps["run"] {
  return async (argv) => {
    calls.push(argv);
    if (argv[0] === "git" && argv[1] === "rev-parse" && argv[2] === "--is-inside-work-tree") {
      return { code: 0, stdout: "true\n", stderr: "" };
    }
    if (argv[0] === "git" && argv[1] === "rev-parse" && argv[2] === "--show-toplevel") {
      return { code: 0, stdout: `${root}\n`, stderr: "" };
    }
    return { code: 1, stdout: "", stderr: `unexpected ${argv.join(" ")}` };
  };
}

function deps(root: string, api: UnkernelApi, calls: string[][] = []): ExecDeps {
  return {
    run: gitRunner(root, calls),
    load: async () => api,
    fromFiles: [path.join(root, "package.json")],
    nodeVersion: "v24.0.0",
    jspi: true,
  };
}

test("missing unkernel is an install hint, not a crash", async () => {
  const root = tmp("mola-uk-miss-");
  const calls: string[][] = [];
  await assert.rejects(
    () =>
      executeUnkernel(["true"], root, {
        ...deps(root, fakeApi({ stopped: false, created: 0, fetched: [] }), undefined),
        run: gitRunner(root, calls),
        load: () => importUnkernel([path.join(root, "package.json")], () => {
          throw Object.assign(new Error("Cannot find package 'unkernel'"), { code: "MODULE_NOT_FOUND" });
        }),
      }),
    (err: unknown) => {
      assert.ok(err instanceof MolaError);
      assert.equal(err.code, "UPSTREAM_UNAVAILABLE");
      assert.equal(err.exitCode, 69);
      assert.match(err.message, new RegExp(`npm install -g unkernel@${UNKERNEL_VERSION.replaceAll(".", "\\.")}`));
      assert.match(err.message, /not bundled/);
      assert.match(err.message, /GPL-2\.0/);
      assert.equal(err.message.includes("Cannot find package"), false);
      return true;
    },
  );
});

test("default boot passes no net and a read-only /work mount, then returns stdout, stderr, and the exit code", async () => {
  const root = tmp("mola-uk-ok-");
  const sub = path.join(root, "pkg");
  fs.mkdirSync(sub);
  const cap: Capture = { stopped: false, created: 0, fetched: [] };
  const calls: string[][] = [];
  const out = await executeUnkernel(["uname", "-a"], sub, deps(root, fakeApi(cap), calls));
  assert.equal(out.stdout, "Linux\n");
  assert.equal(out.stderr, "");
  assert.equal(out.exitCode, 0);
  assert.equal(out.net, false);
  assert.equal(out.guestCwd, "/work/pkg");
  assert.equal(cap.stopped, true);
  assert.equal(cap.created, 1);
  assert.deepEqual(cap.fetched, []);
  assert.equal(cap.opts?.net, undefined);
  assert.equal("distro" in (cap.opts ?? {}), false);
  assert.equal(cap.opts?.memoryMiB, 256);
  assert.deepEqual(Object.keys(cap.opts ?? {}).sort(), ["memoryMiB", "mounts"]);
  const work = cap.opts?.mounts?.["/work"];
  assert.ok(work);
  assert.equal(work.readOnly, true);
  assert.deepEqual(work.fs, { dir: root });
  assert.deepEqual(cap.exec, { file: "uname", args: ["-a"], cwd: "/work/pkg" });
  assert.ok(calls.every((c) => c[0] === "git" && c[1] === "rev-parse"));
  assert.equal(calls.some((c) => c.includes("worktree") && c[1] === "worktree"), false);
});

test("--net is the only way the guest gets a backend, and --write is the only way /work is writable", async () => {
  const root = tmp("mola-uk-opt-");
  const off: Capture = { stopped: false, created: 0, fetched: [] };
  await executeUnkernel(["--no-net", "--read-only", "true"], root, deps(root, fakeApi(off)));
  assert.equal(off.opts?.net, undefined);
  assert.equal(off.opts?.mounts?.["/work"].readOnly, true);

  const on: Capture = { stopped: false, created: 0, fetched: [] };
  await executeUnkernel(["--net", "--write", "true"], root, deps(root, fakeApi(on)));
  assert.deepEqual(on.opts?.net, { kind: "direct" });
  assert.equal(on.opts?.mounts?.["/work"].readOnly, false);
});

test("an extra mount is read-only unless it says :rw, and --write does not flip it", async () => {
  const root = tmp("mola-uk-mnt-");
  const extra = path.join(root, "extra");
  fs.mkdirSync(extra);
  const cap: Capture = { stopped: false, created: 0, fetched: [] };
  await executeUnkernel(["--write", "--mount", `${extra}:/extra`, "true"], root, deps(root, fakeApi(cap)));
  assert.equal(cap.opts?.mounts?.["/work"].readOnly, false);
  assert.equal(cap.opts?.mounts?.["/extra"].readOnly, true);
  assert.deepEqual(cap.opts?.mounts?.["/extra"].fs, { dir: extra });

  const rw: Capture = { stopped: false, created: 0, fetched: [] };
  await executeUnkernel(["--mount", `${extra}:/extra:rw`, "true"], root, deps(root, fakeApi(rw)));
  assert.equal(rw.opts?.mounts?.["/work"].readOnly, true);
  assert.equal(rw.opts?.mounts?.["/extra"].readOnly, false);
});

test("--distro none does not download; alpine asks fetchDistro and still passes no net", async () => {
  const root = tmp("mola-uk-dist-");
  const none: Capture = { stopped: false, created: 0, fetched: [] };
  await executeUnkernel(["--distro", "none", "true"], root, deps(root, fakeApi(none)));
  assert.deepEqual(none.fetched, []);
  assert.equal("distro" in (none.opts ?? {}), false);
  assert.equal(none.opts?.net, undefined);

  const alpine: Capture = { stopped: false, created: 0, fetched: [] };
  await executeUnkernel(["--distro", "alpine", "true"], root, deps(root, fakeApi(alpine)));
  assert.deepEqual(alpine.fetched, ["alpine"]);
  assert.equal(alpine.opts?.distro, "/cache/alpine.erofs");
  assert.equal(alpine.opts?.net, undefined);
});

test("a non-zero guest exit is the command's exit, and the kernel is stopped when exec throws", async () => {
  const root = tmp("mola-uk-exit-");
  const cap: Capture = { stopped: false, created: 0, fetched: [] };
  const out = await executeUnkernel(["false"], root, deps(root, fakeApi(cap, { stdout: "", stderr: "no\n", exitCode: 3, signal: null })));
  assert.equal(out.exitCode, 3);
  assert.equal(out.stderr, "no\n");
  assert.equal(cap.stopped, true);

  const boom: Capture = { stopped: false, created: 0, fetched: [] };
  const api = fakeApi(boom);
  const real = api.createKernel.bind(api);
  api.createKernel = async (opts) => {
    const vm = await real(opts);
    vm.exec = async () => {
      throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
    };
    return vm;
  };
  await assert.rejects(() => executeUnkernel(["sleep"], root, deps(root, api)), (err: unknown) => {
    assert.ok(err instanceof MolaError);
    assert.equal(err.exitCode, 124);
    return true;
  });
  assert.equal(boom.stopped, true);
});

test("Node < 24 fails before loading unkernel or asking git to create anything", async () => {
  let loaded = false;
  const calls: string[][] = [];
  const root = tmp("mola-uk-node-");
  await assert.rejects(
    () =>
      executeUnkernel(["true"], root, {
        run: gitRunner(root, calls),
        load: async () => {
          loaded = true;
          throw new Error("should not load");
        },
        fromFiles: [],
        nodeVersion: "v22.23.4",
        jspi: false,
      }),
    (err: unknown) => {
      assert.ok(err instanceof MolaError);
      assert.match(err.message, /Node >= 24/);
      assert.match(err.message, /npm install -g unkernel@/);
      return true;
    },
  );
  assert.equal(loaded, false);
  assert.deepEqual(calls, []);
});

test("refuses flags that would listen, and says a later forward binds 127.0.0.1", () => {
  const cwd = tmp("mola-uk-flag-");
  assert.throws(() => parseExecInvocation(["--forward", "8000:80", "true"], cwd), (err: unknown) => {
    assert.ok(err instanceof MolaError);
    assert.equal(err.exitCode, 64);
    assert.match(err.message, /127\.0\.0\.1/);
    assert.match(err.message, /does not listen/);
    return true;
  });
  assert.throws(() => parseExecInvocation(["--listen", "0.0.0.0:80"], cwd), /127\.0\.0\.1/);
});

test("not a git directory does not create a worktree", async () => {
  const dir = tmp("mola-uk-nogit-");
  const calls: string[][] = [];
  await assert.rejects(
    () =>
      resolveWorktree(async (argv, opts) => {
        calls.push([...argv]);
        try {
          const stdout = execFileSync(argv[0], argv.slice(1), { cwd: opts?.cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
          return { code: 0, stdout, stderr: "" };
        } catch (err) {
          const e = err as { status?: number; stdout?: string; stderr?: string };
          return { code: e.status ?? 1, stdout: String(e.stdout ?? ""), stderr: String(e.stderr ?? "") };
        }
      }, dir),
    /does not create one/,
  );
  assert.ok(calls.every((c) => c[1] === "rev-parse"));
});

test("a linked worktree is mounted as itself, not the main checkout", async () => {
  const main = repo();
  const wt = path.join(path.dirname(main), "wt");
  git(main, ["worktree", "add", "-q", "-b", "agent/wt", wt]);
  fs.mkdirSync(path.join(wt, "sub"));
  const calls: string[][] = [];
  const root = await resolveWorktree(async (argv, opts) => {
    calls.push([...argv]);
    const stdout = execFileSync(argv[0], argv.slice(1), { cwd: opts?.cwd, encoding: "utf8" });
    return { code: 0, stdout, stderr: "" };
  }, path.join(wt, "sub"));
  assert.equal(path.resolve(root), path.resolve(wt));
  assert.ok(calls.every((c) => c[1] === "rev-parse"));
  const plan = withWorktree(parseExecInvocation(["true"], path.join(wt, "sub")), path.join(wt, "sub"), root);
  assert.equal(plan.mounts[0].host, path.resolve(wt));
  assert.equal(plan.mounts[0].guest, "/work");
  assert.equal(plan.mounts[0].readOnly, true);
  assert.equal(plan.mounts[0].source, "worktree");
  assert.equal(plan.guestCwd, "/work/sub");
  assert.equal(plan.net, false);
});

test("doctor reports Node, JSPI, and whether unkernel is installed, and never fails the run", () => {
  const missing = reportUnkernel({ nodeVersion: "v22.23.4", jspi: false, located: { installed: false } });
  assert.equal(missing.ok, true);
  assert.equal(missing.warn, true);
  assert.match(missing.message ?? "", /need >= 24/);
  assert.match(missing.message ?? "", /JSPI missing/);
  assert.match(missing.message ?? "", /unkernel not installed/);
  assert.match(missing.message ?? "", /npm install -g unkernel@/);

  const ready = reportUnkernel({
    nodeVersion: "v24.2.0",
    jspi: true,
    located: { installed: true, version: UNKERNEL_VERSION, path: "/pkg/unkernel/package.json" },
    support: { ok: true, problems: [] },
  });
  assert.equal(ready.ok, true);
  assert.equal(ready.warn, undefined);
  assert.match(ready.message ?? "", /JSPI ok/);
  assert.match(ready.message ?? "", new RegExp(UNKERNEL_VERSION.replaceAll(".", "\\.")));
  assert.match(ready.message ?? "", /checkSupport ok/);

  const noPkg = reportUnkernel({ nodeVersion: "v24.2.0", jspi: true, located: { installed: false } });
  assert.equal(noPkg.ok, true);
  assert.equal(noPkg.warn, true);
  assert.match(noPkg.message ?? "", /not bundled/);
  assert.match(noPkg.message ?? "", /npm install -g unkernel@/);
});

test("the plugin registers the command and a non-failing doctor check", async () => {
  const commands: { path: string[]; description: string; handler: (args: unknown, io: Io) => Promise<number> }[] = [];
  const checks: { id: string; run: () => Promise<{ ok: boolean; message?: string }> }[] = [];
  const ctx = {
    commands: { register: (c: { path: string[] }) => (commands.push(c as never), () => {}) },
    doctor: { registerCheck: (c: { id: string }) => (checks.push(c as never), () => {}) },
    process: {
      exec: async () => {
        throw new Error("git should not run for a usage error");
      },
    },
  } as unknown as PluginContext;
  plugin.activate(ctx);
  assert.deepEqual(commands.map((c) => c.path), [["unkernel"], ["unkernel", "exec"]]);
  assert.match(commands[1].description, /read-only/);
  assert.match(commands[1].description, /network off/);
  assert.equal(checks[0].id, "unkernel");
  const report = await checks[0].run();
  assert.equal(report.ok, true);
  assert.match(report.message ?? "", /unkernel|JSPI|node/i);

  const prev = process.argv;
  process.argv = [prev[0], prev[1], "unkernel", "exec", "--forward", "1:2"];
  try {
    await assert.rejects(() => commands[1].handler({ positionals: [], flags: {} }, fakeIo()), /127\.0\.0\.1/);
  } finally {
    process.argv = prev;
  }
});

test("this package does not depend on unkernel and does not vendor the kernel wasm", () => {
  // compiled test lives in dist/test, so the package root is two levels up
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as {
    dependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
    peerDependenciesMeta?: { unkernel?: { optional?: boolean } };
  };
  assert.equal(pkg.dependencies?.unkernel, undefined);
  assert.equal(pkg.optionalDependencies?.unkernel, undefined);
  assert.equal(pkg.peerDependencies?.unkernel, UNKERNEL_VERSION);
  assert.equal(pkg.peerDependenciesMeta?.unkernel?.optional, true);
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === "node_modules" || ent.name === "dist") continue;
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else files.push(p);
    }
  };
  walk(root);
  assert.equal(files.some((f) => f.endsWith("unkernel.wasm") || f.endsWith(".erofs")), false);
  assert.match(INSTALL_HINT, /not bundled/);
});

test("live exec is skipped unless this Node can boot an installed unkernel", async (t) => {
  if (nodeMajor(process.version) < 24 || !jspiBuiltins()) {
    t.skip(`Node ${process.version} has no JSPI; unkernel needs Node >= 24`);
    return;
  }
  const from = [path.join(process.cwd(), "package.json"), fileURLToPath(import.meta.url)];
  if (!locateUnkernel(from).installed) {
    t.skip("unkernel package is not installed");
    return;
  }
  const root = repo();
  const out = await executeUnkernel(["uname"], root, {
    run: async (argv, opts) => {
      try {
        const stdout = execFileSync(argv[0], argv.slice(1), { cwd: opts?.cwd, encoding: "utf8" });
        return { code: 0, stdout, stderr: "" };
      } catch (err) {
        const e = err as { status?: number; stdout?: string; stderr?: string };
        return { code: e.status ?? 1, stdout: String(e.stdout ?? ""), stderr: String(e.stderr ?? "") };
      }
    },
    load: (files) => importUnkernel(files),
    fromFiles: from,
    nodeVersion: process.version,
    jspi: true,
  });
  assert.equal(out.net, false);
  assert.equal(out.mounts[0]?.readOnly, true);
  assert.equal(out.exitCode, 0);
  assert.match(out.stdout, /Linux/);
});

test("JSPI builtins are reported from WebAssembly.Suspending, and tokens follow the command name", () => {
  assert.equal(jspiBuiltins({ Suspending() {}, promising() {} }), true);
  assert.equal(jspiBuiltins({}), false);
  assert.deepEqual(tokensAfterExec(["node", "mola", "--json", "unkernel", "exec", "--", "uname", "-a"]), ["--", "uname", "-a"]);
});

test("locateUnkernel treats MODULE_NOT_FOUND as not installed", () => {
  const located = locateUnkernel(["/nowhere/package.json"], () => {
    throw Object.assign(new Error("missing"), { code: "MODULE_NOT_FOUND" });
  });
  assert.deepEqual(located, { installed: false });
});

function fakeIo(): Io {
  return {
    json: false,
    quiet: false,
    traceId: "t",
    cwd: os.tmpdir(),
    yes: false,
    data() {},
    out() {},
    note() {},
    error() {},
  };
}
