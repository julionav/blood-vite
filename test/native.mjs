// For every suite that has the native program under test: who serves, and did it read the config as
// Vite does?
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";

/** What the system says: the program that `pid` is, those it has started, and who listens on `port`. */
export function program(pid, port) {
  const run = (...args) => { try { return execFileSync(...args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return ""; } };
  const rows = run("ps", ["-axo", "pid=,ppid=,comm="]).split("\n").map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/)?.slice(1)).filter(Boolean);
  const argRows = run("ps", ["-axo", "pid=,ppid=,args="]).split("\n").map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/)?.slice(1)).filter(Boolean);
  const file = (row) => { try { return fs.realpathSync(process.platform === "linux" ? `/proc/${row[0]}/exe` : row[2]); } catch { return row[2]; } };
  const own = rows.find(([p]) => Number(p) === pid);
  return {
    runs: own && file(own),
    started: rows.filter(([, parent]) => Number(parent) === pid).map(file),
    startedArgs: argRows.filter(([, parent]) => Number(parent) === pid).map((r) => r[2]),
    listens: run("lsof", ["-nP", "-t", `-iTCP:${port}`, "-sTCP:LISTEN"]).split("\n").map(Number),
    server: pid,
  };
}

// The command is a hard link to the program of the other package, once it has run.
const same = (a, b) => { try { const [x, y] = [a, b].map((f) => fs.statSync(f)); return x.dev === y.dev && x.ino === y.ino; } catch { return false; } };

/** The lines of a file for BLOOD_VITE_ENGINE_LOG. */
export const readLines = (file) => fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));

const running = new Set();
process.on("exit", () => { for (const child of running) child.kill("SIGKILL"); });

/**
 * Starts the command `file` in the folder `root` as a user does, and answers when it says where it
 * listens. `native` is the program that it has to be when it does not say that Node has the project.
 */
export async function startCommand(file, root, { args = [], env = {}, native, onOutput } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bv-engine-"));
  const log = path.join(dir, "engine.jsonl");
  fs.writeFileSync(log, "");
  const clean = { ...process.env, NO_COLOR: "1" };
  for (const name of ["NODE_ENV", "NODE_OPTIONS", "FORCE_COLOR", "BLOOD_VITE_ENGINE"]) delete clean[name];
  const child = spawn(file, args, { cwd: root, env: { ...clean, ...env, BLOOD_VITE_ENGINE_LOG: log }, stdio: ["ignore", "pipe", "pipe"] });
  running.add(child);
  let output = "";
  for (const [stream, name] of [[child.stdout, "stdout"], [child.stderr, "stderr"]]) stream.on("data", (d) => {
    const text = stripVTControlCharacters(String(d));
    output += text;
    onOutput?.(text, name);
  });
  const ended = new Promise((ok) => child.once("exit", ok)).then(() => running.delete(child));
  const remove = () => fs.rmSync(dir, { recursive: true, force: true });
  for (const until = Date.now() + 20_000; !/Local: +\S+\n/.test(output); await new Promise((ok) => setTimeout(ok, 5))) {
    if (child.exitCode !== null || Date.now() > until) { child.kill("SIGKILL"); remove(); throw new Error(`the command did not start a server:\n${output}`); }
  }
  const url = output.match(/Local: +(\S+)\n/)[1];
  const { port, origin } = new URL(url);
  return {
    child, url, origin, port: Number(port), events: () => readLines(log),
    /** Who has served until now: `node` is the reason why it is Node, or null. `wrong` when not everything says the same. */
    who({ allowCssWorker = false, allowSolidWorker = false, allowVueWorker = false, allowSvelteWorker = false, allowTanstackSsrWorker = false, allowPluginWorker = false } = {}) {
      const events = readLines(log);
      const node = events.find((e) => e.event === "fallback")?.reason ?? null;
      const is = program(child.pid, port);
      const extraChildren = (allowCssWorker || allowSolidWorker || allowVueWorker || allowSvelteWorker || allowTanstackSsrWorker || allowPluginWorker)
        ? is.startedArgs.filter((a) =>
            !(allowCssWorker && a.includes("blood/css-worker.mjs")) &&
            !(allowSolidWorker && a.includes("blood/solid-worker.mjs")) &&
            !(allowVueWorker && a.includes("blood/vue-worker.mjs")) &&
            !(allowSvelteWorker && a.includes("blood/svelte-worker.mjs")) &&
            !(allowTanstackSsrWorker && a.includes("blood/tanstack-ssr-worker.mjs")) &&
            !(allowPluginWorker && a.includes("plugin-worker.mjs")))
        : is.started;
      const wrong = child.exitCode !== null ? `it had ended with ${child.exitCode}`
        : !is.listens.includes(child.pid) ? `the port belongs to ${is.listens}, not to ${child.pid}`
        : node ? (path.basename(is.runs ?? "") !== "node" ? `Node has to serve because of ${node}, but it is ${is.runs}` : null)
        : !same(is.runs, native) || extraChildren.length ? `the native program has to serve, but it is ${[is.runs, ...extraChildren].join(", ")}`
        : events[0]?.event !== "listen" || events.some((e) => e.engine !== "native") ? `the native program wrote ${JSON.stringify(events)}` : null;
      return { node, wrong, fromTheStart: events[0]?.event === "fallback" };
    },
    async stop(signal = "SIGTERM") {
      child.kill(signal);
      await ended;
      remove();
    },
  };
}

// What the native program made of a configuration (`Config.to_json` in native/server) beside what
// Vite's own resolveConfig() makes of it.

const sorted = (o) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1)));
const quiet = { info() {}, warn() {}, warnOnce() {}, error() {}, clearScreen() {}, hasErrorLogged: () => false };

/** Vite's values, under the names of the native program. `inline` is what the command line gave. */
export async function valuesOf(vite, inline = {}) {
  const c = await vite.resolveConfig({ customLogger: quiet, ...inline }, "serve");
  const host = c.server.host;
  const input = c.input ?? c.build.rolldownOptions.input;
  return {
    root: c.root, base: c.base, mode: c.mode, nodeEnv: process.env.NODE_ENV, configFile: c.configFile ?? "", publicDir: c.publicDir, cacheDir: c.cacheDir,
    outDir: path.resolve(c.root, c.build.outDir), react: c.plugins.some((p) => p.name === "vite:react-refresh"), preact: c.plugins.some((p) => p.name === "vite:preact-jsx"), vue: c.plugins.some((p) => p.name === "vite:vue"), tailwind: c.plugins.some((p) => p.name === "@tailwindcss/vite:scan"),
    svelte: c.plugins.some((p) => p.name === "vite-plugin-svelte"),
    tsconfigPathsPlugin: c.plugins.some((p) => p.name === "vite-tsconfig-paths"),
    tanstackStart: c.plugins.some((p) => p.name === "tanstack-react-start:config"),
    solid: c.plugins.some((p) => p.name === "solid"),
    strictPort: !!c.server.strictPort, cors: c.server.cors !== false, allHosts: c.server.allowedHosts === true, overlay: c.server.hmr?.overlay !== false, tsconfigPaths: !!c.resolve.tsconfigPaths, fsStrict: c.server.fs.strict !== false,
    forwardConsole: !!(c.server.forwardConsole?.enabled ?? c.server.forwardConsole), clearScreen: c.clearScreen !== false,
    port: c.server.port, inlineLimit: c.build.assetsInlineLimit, host: host === undefined ? null : host, logLevel: c.logLevel ?? "info",
    envPrefix: [c.envPrefix ?? "VITE_"].flat(), allowedHosts: c.server.allowedHosts === true ? [] : c.server.allowedHosts, fsAllow: c.server.fs.allow, fsDeny: c.server.fs.deny,
    dedupe: c.resolve.dedupe ?? [],
    input: input ? (typeof input === "string" ? [input] : Object.values(input)).map((f) => path.resolve(c.root, f)) : [],
    optimizeInclude: c.optimizeDeps.include ?? [],
    optimizeExclude: c.optimizeDeps.exclude ?? [],
    env: sorted(Object.fromEntries(Object.entries(c.env).map(([k, v]) => [k, JSON.stringify(v)]))),
    define: sorted(Object.fromEntries(Object.entries(c.define ?? {}).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v) ?? "undefined"]))),
    headers: c.server.headers ?? {}, alias: c.resolve.alias.filter((a) => typeof a.find === "string").map((a) => [a.find, a.replacement]),
    proxy: Object.entries(c.server.proxy ?? {}).filter(([, v]) => v).map(([context, v]) => {
      const o = typeof v === "string" ? { target: v, changeOrigin: true } : v;
      const target = String(o.target ?? "");
      return {
        context,
        target,
        changeOrigin: !!o.changeOrigin,
        ws: !!(o.ws || target.startsWith("ws:") || target.startsWith("wss:")),
        secure: o.secure !== false,
        prependPath: o.prependPath !== false,
        ignorePath: !!o.ignorePath,
        timeout: o.timeout ?? 0,
        proxyTimeout: o.proxyTimeout ?? 0,
        rewriteWsOrigin: !!o.rewriteWsOrigin,
        xfwd: !!o.xfwd,
        headers: o.headers ?? {},
      };
    }),
  };
}

/** Every value that is not the same, as text. */
export function differences(ours, theirs) {
  const { force, ...mine } = ours;
  mine.react = !!mine.react;
  mine.preact = !!mine.preact;
  mine.vue = !!mine.vue;
  mine.tailwind = !!mine.tailwind;
  mine.svelte = !!mine.svelte;
  mine.tsconfigPathsPlugin = !!mine.tsconfigPathsPlugin;
  mine.tanstackStart = !!mine.tanstackStart;
  mine.solid = !!mine.solid;
  mine.env = sorted(mine.env);
  mine.define = sorted(mine.define);
  // Vite adds the name in `host` more than once.
  for (const one of [mine, theirs]) one.allowedHosts = one.allHosts ? [] : [...new Set(one.allowedHosts)];
  const out = [];
  for (const key of new Set([...Object.keys(mine), ...Object.keys(theirs)])) {
    const [a, b] = [mine, theirs].map((o) => JSON.stringify(o[key]));
    if (a !== b) out.push(`${key}: ${a}, in Vite ${b}`);
  }
  return out;
}
