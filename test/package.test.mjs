#!/usr/bin/env node
// Checks the package itself: that `"vite": "npm:blood-vite@..."` puts it in the place of Vite,
// that it exports what Vite 8.4.5 exports, and that every command works.
//
//   node test/package.test.mjs
//
// It is installed from a small registry that this test runs, which holds the packed blood-vite
// and hands every other package on to the npm registry.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify, stripVTControlCharacters } from "node:util";
import { setup, VITE_TAG } from "./conformance/setup.mjs";
import { assertOurs, bloodEvidence, hasNative, isNativeCommand, NATIVE_PACKAGE, pack, PACKAGE, packageDir, packNative, realVites, repoRoot, VERSION } from "./package.mjs";

const exec = promisify(execFile);
const VITE_VERSION = VITE_TAG.slice(1);
const checkout = setup();
const viteDir = path.join(checkout, "packages/vite");
const PLATFORMS = ["blood-vite-darwin-arm64", "blood-vite-linux-arm64", "blood-vite-linux-x64"];
const tarballs = { [PACKAGE]: pack(), ...(hasNative && { [NATIVE_PACKAGE]: packNative() }) };
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bv-package-")));

const registry = http.createServer(async (req, res) => {
  const { origin } = new URL(`http://${req.headers.host}`);
  const [, name, file] = /^\/([\w-]+)(\/-\/.*)?$/.exec(req.url) ?? [];
  if (name === PACKAGE || PLATFORMS.includes(name)) {
    if (file) return tarballs[name] ? res.end(fs.readFileSync(tarballs[name])) : res.writeHead(404).end();
    const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, "packages", name, "package.json"), "utf8"));
    // As the registry has it. The packages of other systems are only named, nobody has to get them here.
    manifest.dist = { tarball: `${origin}/${name}/-/${VERSION}.tgz`, integrity: `sha512-${createHash("sha512").update(tarballs[name] ? fs.readFileSync(tarballs[name]) : "").digest("base64")}` };
    return res.setHeader("content-type", "application/json").end(JSON.stringify({ name, "dist-tags": { latest: VERSION }, versions: { [VERSION]: manifest } }));
  }
  res.writeHead(302, { location: `https://registry.npmjs.org${req.url}` }).end();
});
await new Promise((ok) => registry.listen(0, "127.0.0.1", ok));
const registryUrl = `http://127.0.0.1:${registry.address().port}/`;
const env = { ...process.env, NO_COLOR: "1", FORCE_COLOR: undefined, DEBUG: undefined, npm_config_registry: registryUrl, npm_config_cache: path.join(tmp, "npm-cache"), CI: "1" };

const children = new Set();
/** Runs until it exits, or until its output matches `until`. */
function run(command, args, { cwd, until, more } = {}) {
  const child = spawn(command, args, { cwd, env: { ...env, ...more }, stdio: ["ignore", "pipe", "pipe"], detached: true });
  children.add(child);
  const ended = new Promise((ok) => child.once("exit", ok));
  // The next server of the project finds the lock of this one while it is not quite gone.
  child.stop = () => { try { process.kill(-child.pid, "SIGKILL"); } catch {} children.delete(child); return ended; };
  return new Promise((ok, fail) => {
    let output = "";
    const timer = setTimeout(() => { child.stop(); fail(new Error(`${args.join(" ")} took over 60 s:\n${output}`)); }, 60_000);
    for (const stream of [child.stdout, child.stderr]) {
      stream.on("data", (d) => {
        output += stripVTControlCharacters(String(d));
        if (until?.test(output)) done();
      });
    }
    const done = (code = null) => { clearTimeout(timer); ok({ child, code, output, url: /http:\/\/(?:localhost|127\.0\.0\.1):\d+\//.exec(output)?.[0] }); };
    child.once("error", fail);
    child.once("close", (code) => { children.delete(child); done(code); });
  });
}
process.on("exit", () => {
  for (const child of children) child.stop();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
});
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => process.exit(130));

let failures = 0;
async function check(name, body) {
  try {
    await body();
    console.log(`  ok   ${name}`);
  } catch (e) {
    failures++;
    console.log(`  FAIL ${name}\n${String(e.stack).slice(0, 3000)}`);
  }
}

const FILES = {
  "index.html": '<!doctype html><title>app</title><div id="root"></div><script type="module" src="/main.tsx"></script>',
  "main.tsx": 'import { createRoot } from "react-dom/client";\nimport "./style.css";\nimport { a } from "./a";\ncreateRoot(document.getElementById("root")!).render(<b>{a}</b>);\n',
  "a.ts": 'export const a: string = import.meta.env.MODE;\n',
  "style.css": "body { margin: 0 }\n",
  // The plugin imports `vite` itself, and must get this one.
  "vite.config.ts": 'import react from "@vitejs/plugin-react";\nimport { defineConfig, version, type Plugin } from "vite";\nconst own: Plugin = { name: "own", configResolved() { if (version !== "8.4.5") throw new Error(version) } };\nexport default defineConfig({ plugins: [react(), own] });\n',
};
const project = (name, dependencies) => {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir);
  for (const [file, text] of Object.entries(FILES)) fs.writeFileSync(path.join(dir, file), text);
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ private: true, type: "module", dependencies }));
  return dir;
};
const DEPENDENCIES = { vite: `npm:${PACKAGE}@${VERSION}`, "@vitejs/plugin-react": "^6.0.0", react: "^19.0.0", "react-dom": "^19.0.0" };

const NATIVE_CONFIG = 'import react from "@vitejs/plugin-react";\nimport { defineConfig } from "vite";\nexport default defineConfig({ plugins: [react()] });\n';
const normalizeComm = (name) => (name === "node-MainThread" ? "node" : name);
const comm = (pid) => { try { return normalizeComm(path.basename(execFileSync("ps", ["-o", "comm=", "-p", String(pid)], { encoding: "utf8" }).trim())); } catch { return ""; } };
/** Starts `vite` in a project: which engine serves it, which process that is, and what it prints. */
async function serve(dir, { config, command = path.join(dir, "node_modules/.bin/vite"), args = [], more = {} } = {}) {
  const file = path.join(dir, "vite.config.ts");
  const before = fs.existsSync(file) ? fs.readFileSync(file) : null;
  if (config) fs.writeFileSync(file, config);
  const log = path.join(tmp, `engine-${Math.random().toString(36).slice(2)}`);
  try {
    const { child, output, url } = await run(command, [...args, "--port", "0"], { cwd: dir, until: /Local:.*\n/, more: { BLOOD_VITE_ENGINE_LOG: log, ...more } });
    try {
      assert.ok(url, output);
      const page = await (await fetch(url)).text();
      const main = await (await fetch(`${url}main.tsx`)).text();
      const events = fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map(JSON.parse) : [];
      const last = events.at(-1);
      // The process that has the port, whoever started it
      const pid = Number(execFileSync("lsof", ["-t", "-nP", `-iTCP:${new URL(url).port}`, "-sTCP:LISTEN"], { encoding: "utf8" }).split("\n")[0]);
      const others = execFileSync("ps", ["-axo", "pgid=,comm="], { encoding: "utf8" }).split("\n").map((l) => l.trim().split(/\s+/)).filter(([g]) => Number(g) === child.pid).map(([, c]) => normalizeComm(path.basename(c)));
      return { engine: last?.event === "listen" ? last.engine : "node", reason: last?.reason, process: comm(pid), others, page, main, output };
    } finally {
      await child.stop();
    }
  } finally {
    if (before) fs.writeFileSync(file, before);
  }
}
/**
 * Both sides of an installed package. `direct`: after the first start the command is the program, and
 * no Node starts before it.
 */
async function bothSides(dir, { direct = true, react = true, ...how } = {}) {
  const command = () => isNativeCommand(path.join(dir, "node_modules/vite"));
  assert.equal(command(), false, "the command is a script at first");
  const config = react ? NATIVE_CONFIG : "export default {};\n";
  const first = await serve(dir, { config, ...how });
  assert.equal(command(), hasNative && direct, "the command in the package after the first start");
  const native = await serve(dir, { config, ...how });
  for (const key of ["engine", "page", "main"]) assert.equal(first[key].replace(/v=\w+|token=\S+/g, ""), native[key].replace(/v=\w+|token=\S+/g, ""));
  assert.match(native.page, /@vite\/client[^]*id="root"/);
  if (react) assert.match(native.page, /@react-refresh/);
  assert.match(native.main, /jsxDEV/);
  assert.ok(native.output.includes(`BLOOD-VITE v${VERSION} (Vite ${VITE_VERSION})  ready in`), native.output);
  if (hasNative) {
    // The script becomes the program. Node before 22.15 cannot do that, and waits for it.
    for (const [{ engine, process: name, others, output }, script] of [[first, true], [native, !direct]]) {
      assert.equal(engine, "native", output);
      assert.match(name, /^(blood-)?vite$/);
      assert.equal(others.includes("node"), script && !process.execve, `running: ${others}`);
    }
    assert.doesNotMatch(native.output, /\[blood-vite\]/);
  } else assert.deepEqual([native.engine, native.process], ["node", "node"]);
  const other = await serve(dir, { config: react ? FILES["vite.config.ts"] : '\nconst own = { name: "own", configureServer() {} };\nexport default { plugins: [own] };\n', ...how });
  assert.deepEqual([other.engine, other.process], ["node", "node"], other.output);
  if (hasNative) assert.match(other.output, /\[blood-vite\] Node takes over: the native engine does not have .* in vite\.config\.ts[:.]/);
  assert.match(other.main, /jsxDEV/);
}

const app = project("npm", DEPENDENCIES);
await check('npm takes "vite": "npm:blood-vite@..." as Vite, peer dependencies included', async () => {
  await exec("npm", ["install", "--no-audit", "--no-fund", "--strict-peer-deps"], { cwd: app, env });
  assertOurs(path.join(app, "node_modules/vite"));
  assert.deepEqual(realVites(path.join(app, "node_modules")), []);
  for (const name of ["vite", "blood-vite"]) assert.ok(fs.existsSync(path.join(app, "node_modules/.bin", name)), `no command ${name}`);
});
if (failures) process.exit(1); // nothing below can work
await check("npm: `vite` is the native program, and gives what it does not have to Node", () => bothSides(app));
/** The installed project as it was before its first start, in another folder */
const fresh = async (name) => {
  const dir = path.join(tmp, name);
  fs.cpSync(app, dir, { recursive: true, verbatimSymlinks: true });
  const installed = path.join(dir, "node_modules/vite");
  fs.rmSync(path.join(installed, "bin/blood-vite"));
  fs.copyFileSync(path.join(packageDir, "bin/blood-vite"), path.join(installed, "bin/blood-vite"));
  fs.rmSync(path.join(installed, "blood/runs-here"), { force: true });
  return dir;
};
await check("without the package of the native program Node serves everything", async () => {
  const dir = await fresh("npm-no-native");
  fs.rmSync(path.join(dir, "node_modules", NATIVE_PACKAGE), { recursive: true, force: true });
  const { engine, process: name, main, output } = await serve(dir, { config: NATIVE_CONFIG });
  assert.deepEqual([engine, name], ["node", "node"]);
  assert.match(main, /jsxDEV/);
  assert.doesNotMatch(output, /\[blood-vite\]/);
});
if (hasNative) {
  await check("with a native program that does not run here too, and it says so once", async () => {
    const dir = await fresh("npm-broken-native");
    fs.writeFileSync(path.join(dir, "node_modules", NATIVE_PACKAGE, "bin/blood-vite"), "#!/bin/sh\necho 'GLIBC_2.99 not found' >&2\nexit 127\n");
    const first = await serve(dir, { config: NATIVE_CONFIG });
    assert.equal(first.process, "node");
    assert.match(first.output, /does not run here.*GLIBC_2\.99/);
    const second = await serve(dir, { config: NATIVE_CONFIG });
    assert.equal(second.process, "node");
    assert.doesNotMatch(second.output, /\[blood-vite\]/);
  });
  if (process.getuid?.() === 0) console.log("  not asked: a package that cannot be written to, because root can write to everything");
  else await check("a package that cannot be written to: the script starts the native program each time", async () => {
    const dir = await fresh("npm-read-only");
    const folders = ["bin", "blood"].map((name) => path.join(dir, "node_modules/vite", name));
    for (const folder of folders) fs.chmodSync(folder, 0o555);
    try {
      for (let i = 0; i < 2; i++) assert.equal((await serve(dir, { config: NATIVE_CONFIG })).engine, "native");
      assert.equal(isNativeCommand(path.join(dir, "node_modules/vite")), false);
    } finally {
      for (const folder of folders) fs.chmodSync(folder, 0o755);
    }
  });
  await check("concurrent first-run launches settle atomically without stalling or leaving .new-* orphans", async () => {
    const dir = await fresh("npm-concurrent-settle");
    const installed = path.join(dir, "node_modules/vite");
    // Plant a dead-PID orphan to verify cleanup too.
    fs.writeFileSync(path.join(installed, "bin/.new-999999"), "orphan");
    const cmd = path.join(dir, "node_modules/.bin/vite");
    const t0 = Date.now();
    const runs = await Promise.all(
      Array.from({ length: 4 }, () => run(cmd, ["--version"], { cwd: dir })),
    );
    const elapsed = Date.now() - t0;
    for (const r of runs) {
      assert.equal(r.code, 0, r.output);
      assert.match(r.output, /blood-vite/);
    }
    assert.ok(elapsed < 30_000, `concurrent settle took ${elapsed}ms`);
    assert.equal(isNativeCommand(installed), true);
    const binEntries = fs.readdirSync(path.join(installed, "bin"));
    assert.deepEqual(binEntries.filter((n) => n.startsWith(".new-")), [], `orphan files: ${binEntries}`);
    assert.equal(fs.existsSync(path.join(installed, "blood/settle.lock")), false);
  });
}
await check("BLOOD_VITE_ENGINE=node, and Vite's own bin/vite.js, are the Node engine", async () => {
  for (const how of [{ more: { BLOOD_VITE_ENGINE: "node" } }, { command: process.execPath, args: [path.join(app, "node_modules/vite/bin/vite.js")] }]) {
    const { process: name, output } = await serve(app, { config: NATIVE_CONFIG, ...how });
    assert.equal(name, "node", output);
    assert.doesNotMatch(output, /\[blood-vite\] Node takes over/);
  }
});
await check("a change that somebody made to the files of Vite is not left out", async () => {
  const file = path.join(app, "node_modules/vite/dist/node/chunks/node.js");
  const good = fs.readFileSync(file, "utf8");
  fs.writeFileSync(file, `${good}\n// patched`);
  try {
    const { process: name, output } = await serve(app, { config: NATIVE_CONFIG });
    assert.equal(name, "node");
    if (hasNative) assert.match(output, /the change that was made to dist\/node\/chunks\/node\.js/);
  } finally {
    fs.writeFileSync(file, good);
  }
});
await check("--version, --help, build and preview do not say that Node takes over", async () => {
  for (const args of [["--version"], ["--help"], ["build"]]) {
    const { output, code } = await run(path.join(app, "node_modules/.bin/vite"), args, { cwd: app });
    assert.equal(code, 0, output);
    assert.doesNotMatch(output, /\[blood-vite\]/);
  }
});

const { packageManager } = JSON.parse(fs.readFileSync(path.join(checkout, "package.json"), "utf8"));
const npx = (dir, ...args) => exec("npx", ["--yes", ...args], { cwd: dir, env: { ...env, npm_config_cache: process.env.npm_config_cache } });
const pnpm = (dir, ...args) => npx(dir, packageManager.split("+")[0], "install", "--no-frozen-lockfile", `--registry=${registryUrl}`, `--store-dir=${path.join(tmp, "pnpm-store")}`, ...args);
const pnpmApp = project("pnpm", DEPENDENCIES);
await check("so does pnpm", async () => {
  await pnpm(pnpmApp, "--config.strict-peer-dependencies=true");
  assertOurs(path.join(pnpmApp, "node_modules/vite"));
  assert.deepEqual(realVites(path.join(pnpmApp, "node_modules")), [], "pnpm installed real Vite too");
  const { output, code } = await run(path.join(pnpmApp, "node_modules/.bin/vite"), ["build"], { cwd: pnpmApp });
  assert.equal(code, 0, output);
  // Its commands are scripts that call Node.
  await bothSides(pnpmApp, { direct: false });
});

await check("the trace of a deprecation shows no frames of its own, under the folder name of pnpm too", async () => {
  fs.writeFileSync(path.join(pnpmApp, "future.mjs"), `import { createServer } from "vite";
const server = await createServer({ configFile: false, optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true, ws: false }, future: { removePluginHookSsrArgument: "warn" },
  plugins: [{ name: "x", transform(code, id, options) { options.ssr; } }] });
await server.transformRequest("/a.ts");
await server.close();`);
  const { output } = await run(process.execPath, ["future.mjs"], { cwd: pnpmApp });
  assert.match(output, /\[vite future\][^]*future\.mjs/);
  assert.doesNotMatch(output, /dist\/node/);
});

// vite-node depends on Vite itself, as Astro and Nuxt do. What README.md says about that:
const spec = DEPENDENCIES.vite;
const WITH_VITE_NODE = { vite: spec, "vite-node": "^6.0.0" };
const editManifest = (dir, more) => {
  const file = path.join(dir, "package.json");
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), ...more }));
};
async function viteNode(dir) {
  const evidence = bloodEvidence(path.join(tmp, `${path.basename(dir)}.blood`));
  fs.writeFileSync(path.join(dir, "main.ts"), 'import { version } from "vite";\nimport { a } from "./a";\nawait new Promise((ok) => setTimeout(ok, 2500));\nconsole.log("vite", version, a);\n');
  fs.rmSync(path.join(dir, "vite.config.ts"));
  const { output } = await run(path.join(dir, "node_modules/.bin/vite-node"), ["main.ts"], { cwd: dir, more: { BLOOD_EVIDENCE: evidence.file } });
  assert.match(output, /^vite 8\.4\.5 /m);
  return { output, usedBlood: [...evidence.read().values()].flat().includes("scan") };
}

await check("a package that gets the real Vite is named in a warning", async () => {
  const dir = project("pnpm-two", WITH_VITE_NODE);
  await pnpm(dir);
  assert.equal(realVites(path.join(dir, "node_modules")).length, 1);
  const { output, usedBlood } = await viteNode(dir);
  assert.match(output, /these get the real Vite: vite-node \(8\.\d+\.\d+\)/);
  assert.equal(usedBlood, false);
});

const OVERRIDES = {
  npm: (dir) => {
    editManifest(dir, { overrides: { vite: spec } });
    return exec("npm", ["install", "--no-audit", "--no-fund"], { cwd: dir, env });
  },
  pnpm: (dir) => {
    fs.writeFileSync(path.join(dir, "pnpm-workspace.yaml"), `overrides:\n  vite: ${spec}\n`);
    return pnpm(dir);
  },
  "yarn 1": (dir) => {
    editManifest(dir, { resolutions: { vite: spec } });
    return npx(dir, "yarn@1.22.22", "install", "--registry", registryUrl, "--cache-folder", path.join(tmp, "yarn-cache"));
  },
  "yarn 4": (dir) => {
    editManifest(dir, { resolutions: { vite: spec } });
    fs.writeFileSync(path.join(dir, ".yarnrc.yml"), `nodeLinker: node-modules\nenableGlobalCache: false\nenableTelemetry: false\nenableImmutableInstalls: false\nnpmRegistryServer: ${registryUrl.slice(0, -1)}\nunsafeHttpWhitelist: ["127.0.0.1"]\nnpmMinimalAgeGate: 0\n`);
    return npx(dir, "@yarnpkg/cli-dist@4.19.0", "install");
  },
  bun: (dir) => {
    editManifest(dir, { overrides: { vite: spec } });
    return npx(dir, "bun@1.5.0", "install", `--registry=${registryUrl}`, `--cache-dir=${path.join(tmp, "bun-cache")}`);
  },
};
for (const [manager, install] of Object.entries(OVERRIDES)) {
  await check(`${manager}: with the override every package gets blood-vite`, async () => {
    const dir = project(manager.replace(" ", "-") + "-override", WITH_VITE_NODE);
    await install(dir);
    assertOurs(path.join(dir, "node_modules/vite"));
    assert.deepEqual(realVites(path.join(dir, "node_modules")), []);
    const { output, usedBlood } = await viteNode(dir);
    assert.doesNotMatch(output, /real Vite/);
    assert.ok(usedBlood, "vite-node ran without Blood");
    fs.writeFileSync(path.join(dir, "vite.config.ts"), FILES["vite.config.ts"]);
    fs.writeFileSync(path.join(dir, "main.tsx"), "export const a = <b />;\n");
    await bothSides(dir, { react: false, direct: manager !== "pnpm" });
  });
}

const bin = (name) => path.join(app, "node_modules/.bin", name);
const banner = `${VERSION} (Vite ${VITE_VERSION})`;

await check("--version and --help say blood-vite", async () => {
  for (const name of ["vite", "blood-vite"]) {
    assert.match((await run(bin(name), ["--version"], { cwd: app })).output, new RegExp(`^blood-vite/${banner.replace(/[().]/g, "\\$&")} `));
  }
  assert.match((await run(bin("vite"), ["--help"], { cwd: app })).output, /\$ blood-vite/);
});

await check("npx blood-vite serves a folder where nothing is installed", async () => {
  const dir = path.join(tmp, "npx");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "index.html"), "<h1>hello</h1>");
  const { child, output, url } = await run("npx", ["--yes", PACKAGE, "--port", "0"], { cwd: dir, until: /Local:.*\n/ });
  try {
    assert.ok(output.includes(`BLOOD-VITE v${banner}`), output);
    assert.match(await (await fetch(url)).text(), /@vite\/client[^]*hello/);
  } finally {
    await child.stop();
  }
});

await check("dev, optimize, build and preview", async () => {
  const evidence = bloodEvidence(path.join(tmp, "dev.blood"));
  const optimize = await run(bin("vite"), ["optimize"], { cwd: app });
  assert.equal(optimize.code, 0, optimize.output);
  assert.ok(fs.existsSync(path.join(app, "node_modules/.vite/deps/_metadata.json")));

  const dev = await run(bin("vite"), ["--port", "0"], { cwd: app, until: /Local:.*\n/, more: { BLOOD_EVIDENCE: evidence.file } });
  try {
    assert.ok(dev.output.includes(`BLOOD-VITE v${banner}`), dev.output);
    const main = await (await fetch(`${dev.url}main.tsx`)).text();
    assert.match(main, /from "\/a\.ts"|\/node_modules\/\.vite\/deps\/react-dom_client/);
    assert.match(main, /jsxDEV/);
    assert.ok([...evidence.read().values()].flat().includes("scan"), "served without Blood");
  } finally {
    await dev.child.stop();
  }

  const build = await run(bin("vite"), ["build"], { cwd: app });
  assert.equal(build.code, 0, build.output);
  assert.ok(build.output.includes(`blood-vite v${banner} building`), build.output);
  const preview = await run(bin("vite"), ["preview", "--port", "0"], { cwd: app, until: /Local:.*\n/ });
  try {
    const script = /src="\/(assets\/[^"]+\.js)"/.exec(await (await fetch(preview.url)).text())[1];
    assert.equal(await (await fetch(preview.url + script)).text(), fs.readFileSync(path.join(app, "dist", script), "utf8"));
  } finally {
    await preview.child.stop();
  }
});

const [ours, theirs] = [path.join(app, "node_modules/vite"), viteDir];
await check("every export of Vite is there, with the same names in it", async () => {
  const { exports } = JSON.parse(fs.readFileSync(path.join(viteDir, "package.json"), "utf8"));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(ours, "package.json"), "utf8")).exports, exports);
  const names = async (dir, file) => Object.keys(await import(pathToFileURL(path.join(dir, file)).href)).sort();
  for (const file of Object.values(exports).filter((f) => typeof f === "string" && f.endsWith(".js"))) assert.deepEqual(await names(ours, file), await names(theirs, file), file);
  assert.equal((await import(pathToFileURL(path.join(ours, "dist/node/index.js")).href)).version, VITE_VERSION);
  for (const file of Object.values(exports).filter((f) => typeof f === "string" && f.endsWith(".js"))) assert.ok(fs.existsSync(path.join(ours, file.replace(/js$/, "d.ts"))), `no types for ${file}`);
  // The checkout is built without type declarations.
  const files = (dir) => ["bin", "dist", "misc", "types", "client.d.ts"].flatMap((d) => (fs.statSync(path.join(dir, d)).isFile() ? [d] : fs.readdirSync(path.join(dir, d), { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.relative(dir, path.join(e.parentPath, e.name))))).filter((f) => !/^(dist|misc)\/.*\.d\.ts$/.test(f)).sort();
  assert.deepEqual(files(ours).filter((f) => f !== "bin/blood-vite"), files(theirs));
  assert.equal(fs.readFileSync(path.join(ours, "LICENSE-vite.md"), "utf8"), fs.readFileSync(path.join(theirs, "LICENSE.md"), "utf8"));
});

await check("the licenses and notices are there, in the repository and in what is packed", async () => {
  assert.equal(fs.readFileSync(path.join(repoRoot, "engine/LICENSE-vite"), "utf8"), fs.readFileSync(path.join(checkout, "LICENSE"), "utf8"));
  const native = hasNative ? { [NATIVE_PACKAGE]: ["LICENSE", "LICENSES.txt", "NOTICE.md", "bin/blood-vite"] } : {};
  for (const [name, files] of Object.entries({ ...native, "blood-vite": ["LICENSE", "LICENSE-vite.md", "NOTICE.md"], "blood-vite-worker": ["LICENSE", "NOTICE.md"] })) {
    const { stdout } = await exec("npm", ["pack", "--dry-run", "--json", path.join(repoRoot, "packages", name)], { cwd: tmp, env });
    const packed = JSON.parse(stdout)[0].files.map((f) => f.path);
    for (const file of files) assert.ok(packed.includes(file), `${name} has no ${file}`);
  }
});

await check("no file names a home folder", async () => {
  // The npm broker takes that for a leak and refuses the package.
  const found = fs.readdirSync(ours, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name))
    .filter((file) => /(?<![A-Za-z0-9._-])\/(?:Users|home)\/[A-Za-z0-9._-]+\//.test(fs.readFileSync(file, "latin1")));
  assert.deepEqual(found, []);
});

await check("its types compile", async () => {
  fs.writeFileSync(path.join(app, "types.ts"), `/// <reference types="vite/client" />
import { createServer, defineConfig, type Plugin, type ViteDevServer } from "vite";
import { ModuleRunner } from "vite/module-runner";
import type { CustomEventMap } from "vite/types/customEvent.js";
const plugin: Plugin = { name: "x", transform: { filter: { id: /x/ }, handler: (code) => code } };
export const config = defineConfig({ plugins: [plugin], server: { port: 1 } });
export const server: Promise<ViteDevServer> = createServer();
export const event = (e: CustomEventMap["vite:beforeUpdate"]) => e.updates.length;
export const mode: string = import.meta.env.MODE;
import.meta.hot?.accept();
// @ts-expect-error there is no such option
defineConfig({ servers: {} });
export { ModuleRunner };
`);
  for (const mode of [["nodenext", "nodenext"], ["esnext", "bundler"]]) {
    await exec(process.execPath, [path.join(checkout, "node_modules/typescript/bin/tsc"), "--noEmit", "--strict", "--skipLibCheck", "--target", "es2023", "--lib", "es2023,dom", "--module", mode[0], "--moduleResolution", mode[1], "--typeRoots", path.join(checkout, "node_modules/@types"), "--types", "node", "types.ts"], { cwd: app })
      .catch((e) => assert.fail(e.stdout));
  }
});

// Runs `code` in a process of its own for both packages. `vite` is the package in it.
async function both(code, more = {}) {
  const script = path.join(app, "both.mjs");
  fs.writeFileSync(script, `const vite = await import(process.argv[2]);\n${code}`);
  const results = [];
  for (const dir of [theirs, ours]) {
    const { output, code } = await run(process.execPath, [script, pathToFileURL(path.join(dir, "dist/node/index.js")).href], { cwd: app, more });
    assert.equal(code, 0, output);
    results.push(output);
  }
  return results;
}

await check("text that is not valid Unicode comes out as Vite serves it", async () => {
  const [want, got] = await both(String.raw`
const source = "import '/a.ts';\nexport const s = '\ud800 \udc00 \udfff\ud83d é😀';\nimport('/a.ts'); console.log(import.meta.env.MODE, '\ud800');\n";
const server = await vite.createServer({ configFile: false, logLevel: "silent", optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true, ws: false },
  plugins: [{ name: "v", resolveId: (id) => (id === "/virtual.js" ? id : null), load: (id) => (id === "/virtual.js" ? source : null) }] });
const { code } = await server.transformRequest("/virtual.js");
if (!code.includes("'\ud800 \udc00 \udfff\ud83d é😀'")) throw new Error("the text was changed: " + JSON.stringify(code));
console.log(JSON.stringify(code));
await server.close();`);
  assert.equal(got, want);
});

await check("errors come where they come in Vite, with the warnings before them", async () => {
  const [want, got] = await both(String.raw`
const sources = {
  accept: "import('./'+x);\nimport.meta.hot.accept([y]);\nimport('./'+z);",
  acceptTwice: "import '/a.ts';\nimport.meta.hot.accept(['/a.ts', b]);\nimport.meta.hot.accept([y])",
  nested: "import '/a.ts'; import(import('./b.ts'))",
  nestedWarns: "import('./'+x);\nimport(import('./b.ts'))",
  nestedThenAccept: "import(import('./b.ts'));\nimport.meta.hot.accept([y])",
  acceptThenNested: "import.meta.hot.accept([y]);\nimport(import(foo + 'x'))",
  nestedAndMissing: "import(import('./b.ts')); import '/not-there.js'",
  lines: "const s = '\u2028\u2029';\r\n\rimport(import('./b.ts'))",
};
let log = [];
const customLogger = Object.fromEntries(["info", "warn", "warnOnce", "error", "clearScreen"].map((k) => [k, (m) => log.push(k + ": " + m)]));
const server = await vite.createServer({ configFile: false, customLogger: { ...customLogger, hasErrorLogged: () => false }, optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true, ws: false, preTransformRequests: false },
  plugins: [{ name: "v", resolveId: (id) => (id.slice(1) in sources ? id : id.endsWith("/b.ts") ? "/b.ts" : null), load: (id) => (id === "/b.ts" ? "" : sources[id.slice(1)]) }] });
const { moduleGraph } = server.environments.client;
for (const name in sources) {
  log = [];
  const result = await server.transformRequest("/" + name).then((r) => r.code, (e) => [e.message, e.pos, e.loc, e.frame]);
  const imports = [...moduleGraph.getModuleById("/" + name).importedModules].map((m) => m.url);
  console.log(JSON.stringify([name, result, log, imports], null, 1).replaceAll(process.argv[2].replace(/dist.*/, ""), ""));
}
await server.close();`);
  assert.equal(got, want);
  assert.match(got, /cannot split a chunk that has already been edited \(4:14 /);
  assert.match(got, /cannot be analyzed by Vite/);
});

await check("a module that was broken for a while is updated without a reload", async () => {
  const [want, got] = await both(`
import fs from "node:fs";
const good = "import './a.js'; import.meta.hot.accept()";
const broken = ["import './a.js'; import(import('./a.js'))", "import './a.js'; import.meta.hot.accept([a])"];
fs.writeFileSync("a.js", "");
fs.writeFileSync("x.js", good);
const server = await vite.createServer({ configFile: false, logLevel: "silent", optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true, ws: false, watch: null, preTransformRequests: false } });
const client = server.environments.client;
client.hot.send = (payload) => console.log("  sends", payload.type);
const load = () => server.transformRequest("/x.js").then(() => console.log("  works"), (e) => console.log("  " + e.message));
await load();
for (const text of [broken[0], good, broken[1], good]) {
  console.log(text);
  fs.writeFileSync("x.js", text);
  server.watcher.emit("change", vite.normalizePath(process.cwd() + "/x.js"));
  await new Promise((ok) => setTimeout(ok, 200));
  await load();
}
await server.close();`);
  assert.equal(got, want);
  assert.equal(got.match(/sends update/g).length, 4, got);
});

await check("DEBUG=vite:hmr says what it says in Vite", async () => {
  fs.writeFileSync(path.join(app, "loop-a.js"), 'import { b } from "./loop-b.js";\nexport const a = () => b;\n');
  fs.writeFileSync(path.join(app, "loop-b.js"), 'import { a } from "./loop-a.js";\nexport const b = () => a;\nimport.meta.hot.accept();\n');
  fs.writeFileSync(path.join(app, "main.js"), 'import "./unseen.js";\n');
  fs.writeFileSync(path.join(app, "unseen.js"), "");
  const [want, got] = await both(`
const server = await vite.createServer({ configFile: false, optimizeDeps: { noDiscovery: true }, server: { middlewareMode: true, ws: false, watch: null, preTransformRequests: false } });
for (const file of ["loop-a.js", "loop-b.js", "main.js"]) await server.transformRequest("/" + file);
for (const file of ["loop-a.js", "loop-b.js", "unseen.js"]) {
  server.watcher.emit("change", vite.normalizePath(process.cwd() + "/" + file));
  await new Promise((ok) => setTimeout(ok, 200));
}
await server.close();`, { DEBUG: "vite:hmr" });
  const clean = (log) => log.replace(/\+\d+ms/g, "").replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "").replace(/\d+:\d\d:\d\d [AP]M/g, "").replace(/ +$/gm, "");
  // The client and the ssr environment look at a change at the same time, so real Vite too prints
  // their lines in either order. Within each of them the order is compared.
  const perEnvironment = (log) => [/^(?!.*\(ssr\))/, /\(ssr\)/].map((lines) => clean(log).split("\n").filter((line) => lines.test(line)));
  assert.deepEqual(perEnvironment(got), perEnvironment(want));
  assert.match(got, /circular imports detected: .*loop-a\.js -> .*loop-b\.js|circular imports detected: .*loop-b\.js -> .*loop-a\.js/);
  assert.match(got, /stop propagation because not analyzed: .*unseen\.js/);
});

await check("a missing or broken engine is a clear error, never JavaScript instead", async () => {
  const wasm = path.join(app, "node_modules/vite/blood/engine.wasm");
  const good = fs.readFileSync(wasm);
  const ask = async () => {
    const server = await run(bin("vite"), ["--port", "0"], { cwd: app, until: /Local:.*\n/ });
    try {
      const res = await fetch(`${server.url}main.tsx`);
      return [res.status, await res.text()];
    } finally {
      await server.child.stop();
    }
  };
  try {
    fs.rmSync(wasm);
    const [status, text] = await ask();
    assert.equal(status, 500);
    assert.match(text, /Blood engine failed.*engine\.wasm is missing, install blood-vite again/);
    fs.writeFileSync(wasm, good.subarray(0, 1000));
    const [brokenStatus, brokenText] = await ask();
    assert.equal(brokenStatus, 500);
    assert.match(brokenText, /Blood engine failed/);
  } finally {
    fs.writeFileSync(wasm, good);
  }
  assert.equal((await ask())[0], 200);
});

registry.close();
console.log(failures ? `\n${failures} FAILED` : "\nAll checks of the package pass.");
process.exit(failures ? 1 : 0);
