#!/usr/bin/env node
// Build the npm package @molamaker/mstack: the `mola` CLI with its workspace packages bundled in, plus the skills,
// hooks, agents, the model-routing config, and the /go progress script. The @mola/* packages are not published
// one by one; they travel inside this tarball as bundleDependencies, so `npm i -g @molamaker/mstack` needs
// nothing else from the registry.
//
//   cd cli && pnpm install && pnpm -r build && cd ..
//   node scripts/pack-npm.mjs            # stage into cli/.npm-pack and `npm pack` there
//   node scripts/pack-npm.mjs --stage    # stage only
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// What a global install must contain for the CLI and the shipped /go command to work.
// `config/agent-instructions.md` stays out: it is a personal magpie library file, not runtime data.
// Routing walks up from @mola/plugin-sdk to the directory that holds .claude-plugin/plugin.json and then
// reads config/model-routing.json beside it. /go calls scripts/go-progress.mjs from the plugin root.
export const SHIPPED_DIRS = ['skills', 'hooks', 'agents', 'commands', '.claude-plugin']
export const SHIPPED_FILES = [
  'config/model-routing.json',
  'config/dsh-roles/m-think.yml',
  'config/dsh-roles/m-build.yml',
  'config/dsh-roles/m-operate.yml',
  'config/dsh-roles/m-bulk.yml',
  'scripts/go-progress.mjs',
  'README.md',
  'LICENSE',
  'NOTICE.md',
  'CHANGELOG.md',
]

/** npm `files` whitelist. `config` and `scripts` are the dirs the file list above lands in. */
export const NPM_FILES = ['bin', ...SHIPPED_DIRS, 'config', 'scripts', 'README.md', 'LICENSE', 'NOTICE.md', 'CHANGELOG.md']

/** Copy the runtime trees into a stage directory. Does not touch the CLI build. */
export function copyRuntime(repo, stage) {
  for (const d of SHIPPED_DIRS) {
    if (existsSync(join(repo, d))) cpSync(join(repo, d), join(stage, d), { recursive: true, filter: (src) => !/[\\/](node_modules|\.omc)([\\/]|$)/.test(src) })
  }
  for (const f of SHIPPED_FILES) {
    const src = join(repo, f)
    if (!existsSync(src)) continue
    const dest = join(stage, f)
    mkdirSync(dirname(dest), { recursive: true })
    cpSync(src, dest)
  }
}

/**
 * The unkernel kernel is GPL-2.0 and its wasm is not approved for this
 * tarball. Drop the optional peer (and any direct dependency) so
 * `npm i -g @molamaker/mstack` does not fetch it. The command resolves the
 * package at runtime and tells the user how to install it.
 */
export function withoutBundledKernel(pkg) {
  const out = { ...pkg }
  for (const key of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    if (!out[key] || !Object.prototype.hasOwnProperty.call(out[key], 'unkernel')) continue
    const { unkernel: _drop, ...rest } = out[key]
    if (Object.keys(rest).length) out[key] = rest
    else delete out[key]
  }
  if (out.peerDependenciesMeta?.unkernel) {
    const { unkernel: _drop, ...meta } = out.peerDependenciesMeta
    if (Object.keys(meta).length) out.peerDependenciesMeta = meta
    else delete out.peerDependenciesMeta
  }
  return out
}

/** Paths under dir that would ship the kernel or a distro image. */
export function findKernelPayload(dir) {
  const hits = []
  const walk = (d) => {
    for (const ent of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, ent.name)
      if (ent.isDirectory()) walk(p)
      else if (ent.name === 'unkernel.wasm' || ent.name.endsWith('.erofs')) hits.push(p)
    }
  }
  if (existsSync(dir)) walk(dir)
  return hits
}

const repo = resolve(fileURLToPath(new URL('..', import.meta.url)))
const cli = join(repo, 'cli')
const stage = join(cli, '.npm-pack')
const NAME = '@molamaker/mstack'

const pkgDirs = [
  join(cli, 'packages', 'core'),
  join(cli, 'packages', 'plugin-sdk'),
  join(cli, 'packages', 'rpc'),
  join(cli, 'packages', 'mola'),
  ...readdirSync(join(cli, 'packages', 'plugins')).map((d) => join(cli, 'packages', 'plugins', d)),
].filter((d) => existsSync(join(d, 'package.json')))

function main() {
  const version = JSON.parse(readFileSync(join(repo, '.claude-plugin', 'plugin.json'), 'utf8')).version
  const read = (d) => JSON.parse(readFileSync(join(d, 'package.json'), 'utf8'))
  const versions = new Map(pkgDirs.map((d) => [read(d).name, read(d).version]))

  rmSync(stage, { recursive: true, force: true })
  mkdirSync(stage, { recursive: true })

  const bundled = []
  for (const dir of pkgDirs) {
    const pkg = read(dir)
    if (!existsSync(join(dir, 'dist'))) throw new Error(`${pkg.name}: no dist/ (run pnpm -r build first)`)
    const out = join(stage, 'node_modules', ...pkg.name.split('/'))
    mkdirSync(out, { recursive: true })
    // compiled code without the compiled tests
    cpSync(join(dir, 'dist'), join(out, 'dist'), { recursive: true, filter: (src) => !/[\\/]dist[\\/]test([\\/]|$)/.test(src) && !src.endsWith('.tsbuildinfo') })
    if (existsSync(join(dir, 'mola-plugin.json'))) cpSync(join(dir, 'mola-plugin.json'), join(out, 'mola-plugin.json'))
    // workspace:* → the exact version that travels with it; dev-only fields go
    const deps = {}
    for (const [k, v] of Object.entries(pkg.dependencies ?? {})) deps[k] = String(v).startsWith('workspace:') ? versions.get(k) : v
    const { devDependencies: _d, scripts: _s, ...rest } = pkg
    // the CLI reports its own package.json version: give the staged `mola` the release version
    const own = pkg.name === 'mola' ? { version } : {}
    const stagedPkg = withoutBundledKernel({ ...rest, ...own, dependencies: deps })
    if (stagedPkg.dependencies?.unkernel || stagedPkg.optionalDependencies?.unkernel || stagedPkg.peerDependencies?.unkernel) {
      throw new Error(`${pkg.name}: staged package.json still depends on unkernel`)
    }
    writeFileSync(join(out, 'package.json'), JSON.stringify(stagedPkg, null, 2) + '\n')
    bundled.push(pkg.name)
  }

  copyRuntime(repo, stage)

  mkdirSync(join(stage, 'bin'))
  writeFileSync(join(stage, 'bin', 'mola.js'), '#!/usr/bin/env node\n// the mola CLI bundled in this package; it finds the skills shipped beside it by walking up from its own files\nawait import("../node_modules/mola/dist/bin.js");\n')

  const dependencies = Object.fromEntries(bundled.map((n) => [n, versions.get(n)]))
  const rootPkg = withoutBundledKernel({
    name: NAME,
    version,
    description: 'mstack: workflow skills for coding agents (think, plan, dispatch, verify, review, ship) and the mola CLI that runs them: unattended runs, a web console, a terminal console, model routing.',
    type: 'module',
    bin: { mola: 'bin/mola.js' },
    engines: { node: '>=22' },
    license: 'MIT',
    repository: { type: 'git', url: 'git+https://github.com/Mola-maker/mstack.git' },
    homepage: 'https://github.com/Mola-maker/mstack#readme',
    keywords: ['agents', 'claude-code', 'deepseek-harness', 'codex', 'skills', 'workflow', 'cli'],
    files: NPM_FILES,
    dependencies,
    bundleDependencies: bundled,
    publishConfig: { access: 'public' },
  })
  writeFileSync(join(stage, 'package.json'), JSON.stringify(rootPkg, null, 2) + '\n')

  console.log(`staged ${NAME}@${version}: ${bundled.length} bundled packages, in ${stage}`)
  const payload = findKernelPayload(stage)
  if (payload.length) throw new Error(`refusing to pack unkernel kernel or distro images:\n${payload.join('\n')}`)
  if (!process.argv.includes('--stage')) {
    const out = execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['pack', '--json'], { cwd: stage, encoding: 'utf8', shell: process.platform === 'win32' })
    // npm 10 prints an array, npm 11 an object keyed by package name
    const parsed = JSON.parse(out.slice(out.search(/[[{]/)))
    const info = Array.isArray(parsed) ? parsed[0] : (parsed.filename ? parsed : Object.values(parsed)[0])
    console.log(`packed ${join(stage, info.filename)}: ${info.entryCount} files, ${(info.size / 1024).toFixed(0)} KiB`)
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
