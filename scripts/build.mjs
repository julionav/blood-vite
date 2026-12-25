#!/usr/bin/env node
// Builds packages/blood-vite: gets Vite's source at the commit in engine/upstream.json, applies
// engine/patches and engine/src (see engine.mjs), builds the Blood engine, Vite's bundles and its
// type declarations, and puts the package together. Also builds the wasm of blood-vite-worker.
//
//   node scripts/build.mjs            the package and the native program for this system
//   node scripts/build.mjs --fast     no type declarations, for trying out an edit
//   node scripts/build.mjs --native   only the native program, packages/blood-vite-<system>-<cpu>
//   node scripts/build.mjs --node     without the native program: no Rust is needed
//   node scripts/build.mjs --worker   only packages/blood-vite-worker
//
// The native program needs rustup, cmake and clang too, and some 4 minutes the first time.
// Edits in the working copy (.engine/vite) that are not saved yet are built too, and listed.
// Needs git, Node and blood. What else the wasm needs is downloaded once, see wasm.mjs.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { prepare, repoRoot, workDir, workVite } from "./engine.mjs";
import { buildWasm } from "./wasm.mjs";

const flags = process.argv.slice(2);
const unknown = flags.filter((f) => !["--fast", "--worker", "--native", "--node"].includes(f));
if (unknown.length) throw new Error(`unknown flag: ${unknown.join(" ")}`);

const run = (cmd, args, cwd) => {
  console.log(`> ${[path.basename(cmd), ...args].join(" ")}`);
  execFileSync(cmd, args, { cwd, stdio: "inherit" });
};

if (flags.includes("--worker")) {
  await buildWasm("vite_wasm", path.join(repoRoot, "packages/blood-vite-worker/dist/blood_vite.wasm"));
  process.exit(0);
}

/** The native server: the Rust tools as a library, and the Blood program with it linked in. */
function buildNative() {
  const system = `${process.platform}-${process.arch}`;
  const dir = path.join(repoRoot, `packages/blood-vite-${system}`);
  if (!fs.existsSync(path.join(dir, "package.json"))) {
    console.log(`There is no native program for ${system}: Node serves every project there.`);
    return;
  }
  const own = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
  const main = JSON.parse(fs.readFileSync(path.join(repoRoot, "packages/blood-vite/package.json"), "utf8"));
  if (own.version !== main.version || main.optionalDependencies[own.name] !== main.version) throw new Error(`${own.name} does not have the version of blood-vite, ${main.version}`);
  run(path.join(repoRoot, "native/rust/build.sh"), []);
  fs.rmSync(path.join(dir, "bin"), { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, "bin"));
  const file = path.join(dir, "bin/blood-vite");
  // A new file each time: macOS remembers the signature of the one that was there.
  run("blood", ["build", "server.main", "--release", "-o", file], path.join(repoRoot, "native"));
  run("strip", [file]);
  if (process.platform === "darwin") run("codesign", ["--force", "--sign", "-", file]);
  const notices = ["native/server/NOTICE.md", "native/rust/NOTICE.md", "engine/LICENSE-vite"].map((f) => fs.readFileSync(path.join(repoRoot, f), "utf8"));
  fs.writeFileSync(path.join(dir, "NOTICE.md"), `${notices.join("\n\n").replace(/\]\(\.\.\/(?:\.\.\/)?[^)]*\)/g, "]")}\n`);
  fs.copyFileSync(path.join(repoRoot, "native/rust/licenses/LICENSES.txt"), path.join(dir, "LICENSES.txt"));
  console.log(`built ${path.relative(repoRoot, file)}, ${(fs.statSync(file).size / 1e6).toFixed(1)} MB`);
}
if (!flags.includes("--node")) buildNative();
if (flags.includes("--native")) process.exit(0);

const edited = prepare();
if (edited.length) console.log(`Building edits that are not saved in engine/ yet:\n  ${edited.join("\n  ")}`);

await buildWasm("vite_engine", path.join(workVite, "blood/engine.wasm"));

const bin = (name) => [workVite, workDir].map((d) => path.join(d, "node_modules/.bin", name)).find((f) => fs.existsSync(f)) || name;
const license = fs.readFileSync(path.join(workVite, "LICENSE.md"));
fs.rmSync(path.join(workVite, "dist"), { recursive: true, force: true });
run(bin("rolldown"), ["--config", "rolldown.config.ts"], workVite);
const builtLicense = fs.readFileSync(path.join(workVite, "LICENSE.md")); // lists what was bundled
fs.writeFileSync(path.join(workVite, "LICENSE.md"), license);
if (!flags.includes("--fast")) {
  run(bin("rolldown"), ["--config", "rolldown.dts.config.ts"], workVite);
  run(bin("tsc"), ["--project", "tsconfig.check.json"], workVite);
}

// ---------------------------------------------------------------- the package

const pkgDir = path.join(repoRoot, "packages/blood-vite");
const manifest = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"));
const upstream = JSON.parse(fs.readFileSync(path.join(workVite, "package.json"), "utf8"));
for (const field of ["type", "imports", "exports", "dependencies", "peerDependencies", "peerDependenciesMeta", "optionalDependencies", "engines"]) {
  const own = structuredClone(manifest[field]);
  if (field === "optionalDependencies") for (const name of Object.keys(own)) if (name.startsWith("blood-vite-")) delete own[name];
  if (!isDeepStrictEqual(own, upstream[field])) throw new Error(`packages/blood-vite/package.json: "${field}" is not the same as in Vite ${upstream.version}`);
}
if (!manifest.version.startsWith(`${upstream.version}0`)) throw new Error(`packages/blood-vite/package.json: version ${manifest.version} does not start with ${upstream.version}0`);

const KEEP = new Set(["package.json", "README.md", "LICENSE", "NOTICE.md"]);
for (const name of fs.readdirSync(pkgDir)) if (!KEEP.has(name)) fs.rmSync(path.join(pkgDir, name), { recursive: true, force: true });
for (const name of ["bin", "dist", "misc", "types", "client.d.ts"]) fs.cpSync(path.join(workVite, name), path.join(pkgDir, name), { recursive: true });
fs.mkdirSync(path.join(pkgDir, "blood"));
fs.copyFileSync(path.join(workVite, "blood/engine.wasm"), path.join(pkgDir, "blood/engine.wasm"));
fs.writeFileSync(path.join(pkgDir, "LICENSE-vite.md"), builtLicense);
// The commands. The first start puts the native program in the place of the script when it can.
fs.copyFileSync(path.join(repoRoot, "native/package/launch.js"), path.join(pkgDir, "bin/blood-vite"));
fs.chmodSync(path.join(pkgDir, "bin/blood-vite"), 0o755);
for (const name of ["native.js", "check-config.js", "css-worker.mjs", "solid-worker.mjs", "vue-worker.mjs", "svelte-worker.mjs", "tanstack-ssr-worker.mjs", "plugin-worker.mjs"]) fs.copyFileSync(path.join(repoRoot, "native/package", name), path.join(pkgDir, "blood", name));

// Vite's files import `vite/module-runner`, which only works in a folder called vite.
const runner = path.join(pkgDir, "dist/node/module-runner.js");
for (const entry of fs.readdirSync(path.join(pkgDir, "dist"), { recursive: true, withFileTypes: true })) {
  if (!/\.(js|mjs|d\.ts)$/.test(entry.name)) continue;
  const file = path.join(entry.parentPath, entry.name);
  const code = fs.readFileSync(file, "utf8");
  const relative = path.relative(entry.parentPath, runner).split(path.sep).join("/");
  const fixed = code.replace(/(\bfrom\s*|\bimport\s*\(?\s*)(["'])vite\/module-runner\2/g, `$1$2${relative.startsWith(".") ? "" : "./"}${relative}$2`);
  if (fixed !== code) fs.writeFileSync(file, fixed);
  const left = /(\bfrom\s*|\bimport\s*\(?\s*)(["'])vite(\/[^"']*)?\2/.exec(fixed.replace(/\/\*[^]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, ""));
  if (left) throw new Error(`${path.relative(repoRoot, file)} imports Vite by name: ${left[0]}`);
}
// The native server compares this with what is installed, to see that nobody has patched Vite.
const code = ["dist", "bin/vite.js"].flatMap((name) => {
  const at = path.join(pkgDir, name);
  return fs.statSync(at).isFile() ? [name] : fs.readdirSync(at, { recursive: true }).map((f) => path.join(name, f)).filter((f) => /\.m?js$/.test(f));
});
fs.writeFileSync(path.join(pkgDir, "blood/files.txt"), code.sort().map((f) => `${fs.statSync(path.join(pkgDir, f)).size} ${f}\n`).join(""));
console.log(`built ${path.relative(repoRoot, pkgDir)} ${manifest.version}, engine.wasm ${(fs.statSync(path.join(pkgDir, "blood/engine.wasm")).size / 1024).toFixed(1)} KB`);
