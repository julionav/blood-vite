#!/usr/bin/env node
// Who gets a project, the native server or Node? And does the native server read the config to the
// same values as Vite? Every shape that it takes is also resolved by Vite's own resolveConfig(), and
// each value is compared. A shape that it does not take has to be refused with the right reason.
//
//   node test/decision.test.mjs                 the table, then 400 made up configs
//   node test/decision.test.mjs --fuzz N        N made up configs; --seed S for others
//   node test/decision.test.mjs WORD            only the rows with this word in their name
//   BLOOD_VITE_NATIVE=<file> ...                 this program instead of the built one
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { installed } from "../native/fixtures/harness.mjs";
import { differences, valuesOf } from "./native.mjs";
import { installAsVite, nativeProgram, repoRoot } from "./package.mjs";

function findPreactModules() {
  const roots = [
    process.env.BLOOD_VITE_TEMPLATES_DIR,
    path.join(repoRoot, ".conformance/templates"),
  ].filter(Boolean);
  for (const base of roots) {
    if (!fs.existsSync(base)) continue;
    for (const entry of fs.readdirSync(base)) {
      if (!entry.startsWith("create-vite-")) continue;
      const nm = path.join(base, entry, "preact-ts/vite/node_modules");
      if (fs.existsSync(path.join(nm, "@preact/preset-vite/package.json")) && fs.existsSync(path.join(nm, "@prefresh/core/package.json"))) {
        return nm;
      }
    }
  }
  const cache = path.join(repoRoot, ".conformance/preact-decision");
  const nm = path.join(cache, "node_modules");
  if (!fs.existsSync(path.join(cache, "ready"))) {
    fs.rmSync(cache, { recursive: true, force: true });
    fs.mkdirSync(cache, { recursive: true });
    fs.writeFileSync(path.join(cache, "package.json"), JSON.stringify({ name: "preact-decision", private: true, type: "module", dependencies: { preact: "^11.3.0" }, devDependencies: { "@preact/preset-vite": "^2.10.6" } }));
    execFileSync("npm", ["install", "--no-audit", "--no-fund", "--loglevel=error"], { cwd: cache, stdio: ["ignore", "ignore", "inherit"] });
    fs.writeFileSync(path.join(cache, "ready"), "");
  }
  return nm;
}

const args = process.argv.slice(2);
const option = (name) => { const at = args.indexOf(name); return at < 0 ? undefined : Number(args.splice(at, 2)[1]); };
const seed = option("--seed") ?? 1;
const fuzz = option("--fuzz") ?? (args.length ? 0 : 400);
const [only] = args;
const program = nativeProgram();
const packageDir = installAsVite();
const vite = await import(pathToFileURL(path.join(packageDir, "dist/node/index.js")).href);
const modules = installed("react-ts");
const preactModules = findPreactModules();
const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "bv-decision-"));
process.on("exit", () => fs.rmSync(tmp, { recursive: true, force: true }));

const cleanEnv = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR };
const HTML = '<!doctype html><div id="root"></div><script type="module" src="/src/main.ts"></script>';
const BASE = { "index.html": HTML, "src/main.ts": "export {}", "package.json": '{"name":"app","private":true,"type":"module"}' };
const REACT = 'import react from "@vitejs/plugin-react";\n';
const PREACT = 'import preact from "@preact/preset-vite";\n';
const VUE = 'import vue from "@vitejs/plugin-vue";\n';
const SVELTE = 'import { svelte } from "@sveltejs/vite-plugin-svelte";\n';
const TSCONFIG_PATHS = 'import tsconfigPaths from "vite-tsconfig-paths";\n';
const SOLID_V3 = 'import solid from "@solidjs/vite-plugin";\n';
const SOLID_V2 = 'import solid from "vite-plugin-solid";\n';
const TS = (body, before = "") => ({ "vite.config.ts": `import { defineConfig } from "vite";\n${before}export default defineConfig(${body});\n` });
const react = (options = "") => TS(`{ plugins: [react(${options})] }`, REACT);
const preact = (options = "") => TS(`{ plugins: [preact(${options})] }`, PREACT);
const PATH = 'import path from "node:path";\n';

// name, files, the reason that has to be given when it is Node's, and { args, env, cwd, more }.
// `args` are for the program, `more` the same for resolveConfig().
const native = null;
const table = [
  ["no config", {}, native],
  ["an empty object", { "vite.config.js": "export default {}" }, native],
  ["the config of create-vite", react(), native],
  ["react() without a value", { "vite.config.js": `${REACT}export default { plugins: [react({}), null, false, [undefined]] }` }, native],
  ["js", { "vite.config.js": `import { defineConfig } from "vite"\n${REACT}export default defineConfig({ plugins: [react()], server: { port: 4000, strictPort: true, host: true } })` }, native],
  ["mjs before ts", { "vite.config.mjs": "export default { base: '/' , server: { port: 1111 } }", "vite.config.ts": "export default { server: { port: 2222 } }" }, native],
  ["js before mjs", { "vite.config.js": "export default { server: { port: 1111 } }", "vite.config.mjs": "export default { server: { port: 2222 } }" }, native],
  ["cts", { "vite.config.cts": "export default { server: { port: 1111 } }" }, native],
  ["module.exports", { "vite.config.cjs": "module.exports = { server: { port: 1111 } }" }, native],
  ["a project that is no module", { "package.json": '{"name":"app"}', "vite.config.js": `${PATH}export default { resolve: { alias: { "@": path.resolve(__dirname, "src") } } }` }, native],
  ["satisfies", { "vite.config.ts": 'import type { UserConfig } from "vite";\nexport default { server: { port: 1234 } } satisfies UserConfig' }, native],
  ["satisfies on defineConfig", { "vite.config.ts": 'import { defineConfig, type UserConfig } from "vite";\nexport default defineConfig({ server: { port: 1234 } }) satisfies UserConfig' }, native],
  ["as on arrow function", { "vite.config.ts": 'import type { UserConfigExport } from "vite";\nexport default (({ mode }) => ({ base: "/app/", define: { __M__: JSON.stringify(mode) } })) as UserConfigExport' }, native],
  ["const defineConfig", { "vite.config.ts": 'import { defineConfig } from "vite";\nconst config = defineConfig({ server: { port: 1234 } });\nexport default config' }, native],
  ["as", { "vite.config.ts": 'import { type UserConfig } from "vite/types";\nexport default { server: { port: 1234 } } as UserConfig' }, native],
  ["a variable with the config", { "vite.config.ts": 'import type { UserConfig } from "vite";\nconst config: UserConfig = { server: { port: 1234 } };\nexport default config' }, native],

  ["alias by path.resolve(__dirname)", TS('{ resolve: { alias: { "@": path.resolve(__dirname, "./src"), "~": path.join(__dirname, "src/") } } }', PATH), native],
  ["alias by import.meta.dirname", TS('{ resolve: { alias: { "@": resolve(import.meta.dirname, "src") } } }', 'import { resolve } from "path";\n'), native],
  ["alias by fileURLToPath", TS('{ resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)), here: fileURLToPath(new URL(".", import.meta.url)) } } }', 'import { fileURLToPath, URL } from "node:url";\n'), native],
  ["alias by default url import", TS('{ resolve: { alias: { "@": url.fileURLToPath(new URL("src", import.meta.url)) } } }', 'import url from "node:url";\n'), native],
  ["alias as a list", TS('{ resolve: { alias: [{ find: "a", replacement: "/src/a" }, { find: "b/", replacement: "/src/b/" }] } }'), native],
  ["alias with an expression", TS('{ resolve: { alias: [{ find: /^a/, replacement: "/src/a" }] } }'), /`resolve\.alias` in vite\.config\.ts/],
  ["alias with a resolver", TS('{ resolve: { alias: [{ find: "a", replacement: "/src/a", customResolver() {} }] } }'), /`resolve\.alias`/],
  ["alias in the current folder", TS('{ resolve: { alias: { "@": path.resolve("src") } } }', PATH), native],
  ["dirname of a file", TS('{ resolve: { alias: { up: path.dirname(__dirname), own: path.dirname(__filename) } } }', PATH), native],
  ["empty parts of a path", TS('{ resolve: { alias: { a: path.join(__dirname, "", "src"), b: path.resolve(__dirname, ""), c: path.join(__dirname, "..", "x//y/./z") } } }', PATH), native],
  ["resolve.dedupe", TS('{ resolve: { dedupe: ["react"] } }'), native],
  ["resolve.conditions", TS('{ resolve: { conditions: ["x"] } }'), /`resolve\.conditions`/],
  ["resolve.tsconfigPaths true", TS("{ resolve: { tsconfigPaths: true } }"), native],
  ["resolve.tsconfigPaths false", TS("{ resolve: { tsconfigPaths: false } }"), native],
  ["resolve.tsconfigPaths with alias", TS('{ resolve: { tsconfigPaths: true, alias: { "@": path.resolve(__dirname, "src") } } }', PATH), native],
  ["resolve.tsconfigPaths invalid", TS('{ resolve: { tsconfigPaths: "yes" } }'), /`resolve\.tsconfigPaths` in vite\.config\.ts/],

  ["a name twice", TS('{ server: { host: true, port: 1 }, server: { port: 2 } }'), native],
  ["a spread after a name", TS('{ server: { host: true }, ...shared, base: "/" }', 'const shared = { server: { port: 3000 }, base: "/x/" };\n'), native],
  ["a spread before a name", TS('{ ...shared, server: { ...shared.server, strictPort: true } }', 'const shared = { server: { port: 3000, host: "127.0.0.1" } };\n'), native],
  ["a spread with a condition", TS('{ ...(process.env.CI ? { server: { port: 1 } } : {}), ...(false && { base: "/x" }) }'), native],
  ["a spread of an unknown thing", TS('{ ...shared }', 'import { shared } from "./shared";\n'), /`\.\/shared`/],
  ["__proto__", TS('{ __proto__: { server: { port: 1 } } }'), /`__proto__`/],
  ["a getter", TS('{ get server() { return { port: 1 } } }'), native],
  ["a number as a name", TS('{ define: { b: 1, 1: 2 } }'), /`define\.1`|a name that is no text/],
  ["a number as text as a name", TS('{ define: { b: 1, "1": 2 } }'), /`define\.1`|a name that is a number/],
  ["a method of every object", TS('{ base: shared.constructor ? "/x/" : "/" }', "const shared = {};\n"), native],

  ["a function of command and mode", { "vite.config.ts": 'import { defineConfig } from "vite";\nexport default defineConfig(({ command, mode }) => ({ base: command === "build" ? "/x/" : "/", define: { __MODE__: JSON.stringify(mode) } }))' }, native],
  ["the same with --mode", { "vite.config.ts": 'export default ({ mode }) => ({ define: { __MODE__: JSON.stringify(mode) }, server: { port: mode === "staging" ? 1 : 2 } })' }, native, { args: ["--mode", "staging"], more: { mode: "staging" } }],
  ["an async function", { "vite.config.ts": "export default async (env) => { const port = 3000; return { server: { port }, define: { a: JSON.stringify(env.isPreview) } } }" }, native],
  ["if in a function", { "vite.config.ts": 'export default ({ command, mode }) => { const port = 1; if (command === "build") { const port = 9; return { base: "/x/" } } else if (mode === "development") { const port = 2; if (port) return { server: { port } } } return { server: { port } } }' }, native],
  ["a block that goes on", { "vite.config.ts": 'export default ({ mode }) => { const port = 1; if (mode) { const port = 2 } return { server: { port } } }' }, native],
  ["the mode in the file", TS('{ mode: "staging", define: { a: "import.meta.env.MODE" } }'), native],
  ["a function with a statement", { "vite.config.ts": 'export default () => { console.log("hi"); return {} }' }, native],
  ["a statement at the top", { "vite.config.ts": "process.env.X = '1'\nexport default {}" }, /a statement that has to run in vite\.config\.ts:1/],
  ["let", { "vite.config.ts": "let port = 1\nexport default { server: { port } }" }, native],
  ["await", { "vite.config.ts": 'const x = await import("./x.js")\nexport default {}' }, /vite\.config\.ts:1/],

  ["a port from the environment", TS('{ server: { port: Number(process.env.PORT) || 3000 } }'), native],
  ["a port that is set there", TS('{ server: { port: parseInt(process.env.PORT ?? "5173", 10) } }'), native, { env: { PORT: "4321" } }],
  ["a port that is no number", TS('{ server: { port: Number(process.env.PORT) || 3000 } }'), native, { env: { PORT: "x" } }],
  ["a variable compared with null", TS('{ base: process.env.NOPE == null ? "/" : "/x/", server: { port: process.env.HOME != undefined ? 1 : 2 } }'), native],
  ["a comparison that converts", TS('{ base: "1" == true ? "/x/" : "/" }'), native],
  ["NODE_ENV in the file", TS('{ define: { env: JSON.stringify(process.env.NODE_ENV), dev: process.env.NODE_ENV !== "production" } }'), native],
  ["loadEnv", { "vite.config.ts": 'import { defineConfig, loadEnv } from "vite";\nexport default defineConfig(({ mode }) => { const env = loadEnv(mode, process.cwd(), ""); return { server: { port: Number(env.PORT) }, define: { "process.env.API": JSON.stringify(env.API), nope: JSON.stringify(env.NOPE), e: JSON.stringify(env.NODE_ENV), home: JSON.stringify(env.HOME) } } })', ".env": "PORT=4001\nAPI=a", ".env.development": "API=\"${PORT}/x\"" }, native],
  ["loadEnv with prefixes", { "vite.config.ts": 'import { loadEnv } from "vite";\nexport default ({ mode }) => ({ define: { a: JSON.stringify(loadEnv(mode, import.meta.dirname, ["A_", "B_"])), b: JSON.stringify(loadEnv(mode, "env")) } })', ".env": "A_1=1\nB_2=2\nC_3=3", "env/.env": "VITE_X=9" }, native],
  ["the whole environment", TS('{ define: { "process.env": process.env } }'), /`define\.process\.env`|process/],
  ["--port over the file", TS("{ server: { port: 1 } }"), native, { args: ["--port", "7000", "--host", "0.0.0.0", "--cors"], more: { server: { port: 7000, host: "0.0.0.0", cors: true } } }],

  [".env files", { ".env": "VITE_A=1\nVITE_B=${VITE_A}2 # c\nSECRET=x", ".env.local": 'VITE_A="q\\nr"', ".env.development": "VITE_C='$x'", ".env.production": "VITE_A=no" }, native],
  ["envPrefix and envDir", { ...TS('{ envDir: "./env", envPrefix: ["APP_", "PUB_"] }'), "env/.env": "APP_A=1\nPUB_B=2\nVITE_C=3", ".env": "APP_A=9" }, native],
  ["NODE_ENV in .env", { ".env": "NODE_ENV=production" }, /NODE_ENV in a \.env file/],
  ["an environment variable with the prefix", {}, native, { env: { VITE_FROM_SHELL: "a\"b" } }],

  ["define", TS('{ define: { __A__: 1, __B__: "x", __C__: JSON.stringify({ a: [1, null, true], b: "é" }), "import.meta.env.FOO": "1", __D__: { a: "b" }, __E__: null, __F__: undefined, __G__: JSON.stringify("v") } }'), native],
  ["define with a number to write again", TS("{ define: { a: 1.50 } }"), /`define\.a`/],
  ["publicDir, cacheDir, envDir", TS('{ publicDir: "static", cacheDir: ".cache/vite", envDir: ".." }'), native],
  ["publicDir: false", TS("{ publicDir: false }"), native],
  ["root", { ...TS('{ root: "app" }'), "app/index.html": HTML, "app/.env": "VITE_X=1" }, native],
  ["root on the command line", { "app/index.html": HTML, "app/vite.config.js": "export default { server: { port: 9 } }" }, native, { args: ["app"], more: { root: "app" } }],
  ["--config in another folder", { "conf/my.config.js": `${REACT}export default { plugins: [react()], server: { port: 77 } }` }, native, { args: ["--config", "conf/my.config.js"], more: { configFile: "conf/my.config.js" } }],
  ["base", TS('{ base: "/app/" }'), native],
  ["base without trailing slash", TS('{ base: "/foo" }'), native],
  ["base without leading slash", TS('{ base: "sub/app" }'), native],
  ["--base", {}, native, { args: ["--base", "/app"], more: { base: "/app" } }],
  ["base with query", TS('{ base: "/app?x=1" }'), /the base `\/app\?x=1`/],
  ["base with relative dot", TS('{ base: "../app/" }'), /the base `\.\.\/app\/`/],
  ["base with dot segment", TS('{ base: "/a/../b/" }'), /the base `\/a\/\.\.\/b\/`/],
  ["base for the build only", { "vite.config.ts": 'export default ({ command }) => ({ base: command === "serve" ? "/" : "/repo/" })' }, native],
  ["top-level input", TS('{ input: ["index.html", "src/main.ts"] }'), native],
  ["top-level input missing file", TS('{ input: ["nope.html"] }'), /`input` in vite\.config\.ts/],
  ["optimizeDeps include and exclude", TS('{ optimizeDeps: { include: ["lodash"], exclude: ["foo"] } }'), native],
  ["optimizeDeps with react", TS('{ plugins: [react()], optimizeDeps: { include: ["lodash"], exclude: ["foo"] } }', REACT), native],
  ["optimizeDeps nested include", TS('{ optimizeDeps: { include: ["a > b"] } }'), /`optimizeDeps\.include` in vite\.config\.ts/],
  ["optimizeDeps unknown option", TS('{ optimizeDeps: { noDiscovery: true } }'), /`optimizeDeps\.noDiscovery` in vite\.config\.ts/],

  ["options for the build", TS('{ build: { outDir: "../out", target: "es2020", sourcemap: true, minify: "terser", cssMinify: false, lib: { entry: "src/main.ts" }, rollupOptions: { external: ["react"], output: { manualChunks: (id) => id, globals: { react: "React" } } } } }'), native],
  ["pages of the build", { ...TS('{ build: { rolldownOptions: { input: { main: resolve(import.meta.dirname, "index.html"), other: resolve(__dirname, "other/index.html") } } } }', 'import { resolve } from "node:path";\n'), "other/index.html": HTML }, native],
  ["the old name with the new one", TS('{ build: { rolldownOptions: { input: "index.html" }, rollupOptions: { input: "src/main.ts" } } }'), native],
  ["an input that is not there", TS('{ build: { rollupOptions: { input: "nope.html" } } }'), /rolldownOptions\.input/],
  ["an output folder in the options", TS('{ build: { rollupOptions: { output: { dir: "x" } } } }'), /rolldownOptions\.output/],
  ["options of the build from a call", TS("{ build: { rollupOptions: make() } }", "const make = () => ({ input: 'x' });\n"), /build\.rolldownOptions\.input|a function in vite\.config\.ts:2/],
  ["assetsInlineLimit", TS("{ build: { assetsInlineLimit: 0 } }"), native],
  ["assetsInlineLimit as a function", TS("{ build: { assetsInlineLimit: () => false } }"), /assetsInlineLimit/],
  ["preview and test", { "vite.config.ts": `import { defineConfig } from "vitest/config";\n${REACT}export default defineConfig({ plugins: [react()], preview: { port: 1, proxy: { "/a": "http://x" } }, test: { environment: "jsdom", globals: true, exclude: ["a"] } })` }, native],

  ["server options", TS('{ server: { host: "0.0.0.0", port: 5000, strictPort: false, cors: false, open: false, allowedHosts: ["a.test", ".b.test"], headers: { "X-A": "b" }, hmr: { overlay: false }, warmup: { clientFiles: ["./src/*.ts"] }, fs: { strict: false, allow: [".."] } } }'), native],
  ["allowedHosts: true", TS("{ server: { allowedHosts: true, host: false } }"), native],
  ["server.proxy string shorthand", TS('{ server: { proxy: { "/api": "http://localhost:3000" } } }'), native],
  ["server.proxy object options", TS('{ server: { proxy: { "/api": { target: "http://localhost:3000/v1", changeOrigin: true, ws: true, headers: { "X-Proxy": "1" }, secure: false, prependPath: true, ignorePath: false, timeout: 5000, proxyTimeout: 2000, rewriteWsOrigin: true, xfwd: true }, "^/fallback/.*": { target: "http://127.0.0.1:4000" }, "/ws": "ws://localhost:3001" } } }'), native],
  ["server.proxy with rewrite function", TS('{ server: { proxy: { "/api": { target: "http://localhost:3000", rewrite: (p) => p.replace(/^\\/api/, "") } } } }'), /`server\.proxy\.rewrite`.*in vite\.config\.ts:2/],
  ["server.proxy with configure function", TS('{ server: { proxy: { "/api": { target: "http://localhost:3000", configure: (p) => {} } } } }'), /`server\.proxy\.configure`.*in vite\.config\.ts:2/],
  ["server.proxy with bypass function", TS('{ server: { proxy: { "/api": { target: "http://localhost:3000", bypass: () => false } } } }'), /`server\.proxy\.bypass`.*in vite\.config\.ts:2/],
  ["server.proxy with https target", TS('{ server: { proxy: { "/api": "https://example.com" } } }'), /`server\.proxy` HTTPS target in vite\.config\.ts/],
  ["server.proxy with unknown option", TS('{ server: { proxy: { "/api": { target: "http://localhost:3000", hostRewrite: "a.test" } } } }'), /`server\.proxy\.hostRewrite` in vite\.config\.ts/],
  ["server.hmr: false", TS("{ server: { hmr: false } }"), /`server\.hmr`/],
  ["server.hmr.port", TS("{ server: { hmr: { port: 1 } } }"), /`server\.hmr\.port`/],
  ["server.https", TS("{ server: { https: {} } }"), /`server\.https`/],
  ["server.open", TS("{ server: { open: true } }"), /`server\.open`/],
  ["server.fs.deny", TS('{ server: { fs: { deny: [".env"] } } }'), native],
  ["server.fs.deny globs", TS('{ server: { fs: { deny: [".env", ".env.*", "secret-?.txt", "secret-[0-9].txt", "*.{crt,pem}"] } } }'), native],
  ["server.fs.deny empty", TS('{ server: { fs: { deny: [] } } }'), native],
  ["server.fs.deny extglob", TS('{ server: { fs: { deny: ["!(*.js)"] } } }'), /`server\.fs\.deny`/],
  ["server.fs.deny invalid", TS('{ server: { fs: { deny: ".env" } } }'), /`server\.fs\.deny`/],
  ["server.watch", TS("{ server: { watch: { usePolling: true } } }"), /`server\.watch`/],
  ["--open", {}, /`--open`/, { args: ["--open"] }],
  ["--debug", {}, /`--debug`/, { args: ["--debug"] }],
  ["an unknown option", {}, /`--nope`/, { args: ["--nope"] }],
  ["DEBUG", {}, /DEBUG=vite:\*/, { env: { DEBUG: "vite:*" } }],
  ["NODE_ENV=production", {}, /NODE_ENV=production/, { env: { NODE_ENV: "production" } }],
  ["NODE_ENV=test", {}, native, { env: { NODE_ENV: "test" } }],
  ["code in NODE_OPTIONS", {}, /NODE_OPTIONS with --import/, { env: { NODE_OPTIONS: "--max-old-space-size=100 --import ./x.mjs" } }],
  ["memory in NODE_OPTIONS", {}, native, { env: { NODE_OPTIONS: "--max-old-space-size=4000" } }],
  ["log level and screen", TS('{ logLevel: "warn", clearScreen: false }'), native],
  ["the same on the command line", TS('{ logLevel: "warn", clearScreen: true }'), native, { args: ["-l", "error", "--no-clearScreen"], more: { logLevel: "error", clearScreen: false } }],

  ...["css", "json", "html", "esbuild", "oxc", "ssr", "worker", "experimental", "environments", "builder", "legacy", "future", "assetsInclude", "customLogger", "appType", "devtools", "notAnOption"].map((key) =>
    [`the option ${key}`, TS(`{ ${key}: {} }`), new RegExp(`\`${key}\` in vite\\.config\\.ts`)]),
  ["another plugin", { "vite.config.ts": 'import svelte from "@sveltejs/vite-plugin-svelte";\nexport default { plugins: [svelte()] }' }, /`@sveltejs\/vite-plugin-svelte` in vite\.config\.ts:1/],
  ["vue", TS("{ plugins: [vue()] }", VUE), native],
  ["vue with empty object", TS("{ plugins: [vue({}), undefined] }", VUE), native],
  ["vue with user define override", TS('{ plugins: [vue()], define: { __VUE_OPTIONS_API__: false } }', VUE), native],
  ["vue with options", TS("{ plugins: [vue({ customElement: true })] }", VUE), /`@vitejs\/plugin-vue` with options/],
  ["vue twice", TS("{ plugins: [vue(), vue()] }", VUE), /`@vitejs\/plugin-vue` twice/],
  ["vue that is not installed", TS("{ plugins: [vue()] }", VUE), /`@vitejs\/plugin-vue` is not installed/, { without: ["@vitejs/plugin-vue"] }],
  ["vue without compiler-sfc", TS("{ plugins: [vue()] }", VUE), /`@vitejs\/plugin-vue` is not installed/, { without: ["@vue/compiler-sfc"] }],
  ["another plugin beside react", { "vite.config.ts": `${REACT}import legacy from "@vitejs/plugin-legacy";\nexport default { plugins: [react(), legacy()] }` }, /`@vitejs\/plugin-legacy` in vite\.config\.ts:2/],
  ["tailwindcss that is not installed", { "vite.config.ts": `${REACT}import tailwindcss from "@tailwindcss/vite";\nexport default { plugins: [react(), tailwindcss()] }` }, /`@tailwindcss\/vite` is not installed/],
  ["tailwindcss with options", { "vite.config.ts": `${REACT}import tailwindcss from "@tailwindcss/vite";\nexport default { plugins: [react(), tailwindcss({ optimize: false })] }` }, /`@tailwindcss\/vite` with options/],
  ["tailwindcss twice", { "vite.config.ts": `${REACT}import tailwindcss from "@tailwindcss/vite";\nexport default { plugins: [react(), tailwindcss(), tailwindcss()] }` }, /`@tailwindcss\/vite` (?:twice|is not installed)/],
  ["svelte that is not installed", TS("{ plugins: [svelte()] }", SVELTE), /`@sveltejs\/vite-plugin-svelte` is not installed/],
  ["svelte with options", TS("{ plugins: [svelte({ emitCss: false })] }", SVELTE), /`@sveltejs\/vite-plugin-svelte` with options/],
  ["svelte twice", TS("{ plugins: [svelte(), svelte()] }", SVELTE), /`@sveltejs\/vite-plugin-svelte` (?:twice|is not installed)/],
  ["svelte", TS("{ plugins: [svelte()] }", SVELTE), native, { withSvelte: true }],
  ["svelte with empty svelte.config.js", { ...TS("{ plugins: [svelte({})] }", SVELTE), "svelte.config.js": "export default {}\n" }, native, { withSvelte: true }],
  ["svelte with vitePreprocess svelte.config.js", { ...TS("{ plugins: [svelte()] }", SVELTE), "svelte.config.js": 'import { vitePreprocess } from "@sveltejs/vite-plugin-svelte";\nexport default { preprocess: vitePreprocess() }\n' }, native, { withSvelte: true }],
  ["svelte with optimizeDeps.exclude svelte", TS('{ plugins: [svelte()], optimizeDeps: { exclude: ["svelte"] } }', SVELTE), native, { withSvelte: true }],
  ["svelte with custom compilerOptions in svelte.config.js", { ...TS("{ plugins: [svelte()] }", SVELTE), "svelte.config.js": "export default { compilerOptions: { runes: true } }\n" }, /custom Svelte config/, { withSvelte: true }],
  ["svelte with custom preprocessor in svelte.config.js", { ...TS("{ plugins: [svelte()] }", SVELTE), "svelte.config.js": "export default { preprocess: [{ markup({ content }) { return { code: content } } }] }\n" }, /custom Svelte preprocessor/, { withSvelte: true }],
  ["svelte with vitePreprocess custom style option", { ...TS("{ plugins: [svelte()] }", SVELTE), "svelte.config.js": 'import { vitePreprocess } from "@sveltejs/vite-plugin-svelte";\nexport default { preprocess: vitePreprocess({ style: false }) }\n' }, /custom Svelte preprocessor/, { withSvelte: true }],
  ["tanstackStart that is not installed", { "vite.config.ts": `${REACT}import { tanstackStart } from "@tanstack/react-start/plugin/vite";\nexport default { plugins: [tanstackStart(), react()] }` }, /`@tanstack\/react-start\/plugin\/vite` is not installed/],
  ["tanstackStart with options", { "vite.config.ts": `${REACT}import { tanstackStart } from "@tanstack/react-start/plugin/vite";\nexport default { plugins: [tanstackStart({ customOption: true }), react()] }` }, /`@tanstack\/react-start\/plugin\/vite` with options/],
  ["tanstackStart twice", { "vite.config.ts": `${REACT}import { tanstackStart } from "@tanstack/react-start/plugin/vite";\nexport default { plugins: [tanstackStart(), tanstackStart(), react()] }` }, /`@tanstack\/react-start\/plugin\/vite` (?:twice|is not installed)/],
  ["vite-tsconfig-paths", TS("{ plugins: [tsconfigPaths()] }", TSCONFIG_PATHS), native],
  ["vite-tsconfig-paths with empty object", TS("{ plugins: [tsconfigPaths({}), undefined] }", TSCONFIG_PATHS), native],
  ["vite-tsconfig-paths with react", TS("{ plugins: [react(), tsconfigPaths()] }", `${REACT}${TSCONFIG_PATHS}`), native],
  ["vite-tsconfig-paths with options", TS('{ plugins: [tsconfigPaths({ root: "." })] }', TSCONFIG_PATHS), /`vite-tsconfig-paths` with options/],
  ["vite-tsconfig-paths twice", TS("{ plugins: [tsconfigPaths(), tsconfigPaths()] }", TSCONFIG_PATHS), /`vite-tsconfig-paths` twice/],
  ["vite-tsconfig-paths that is not installed", TS("{ plugins: [tsconfigPaths()] }", TSCONFIG_PATHS), /`vite-tsconfig-paths` is not installed/, { without: ["vite-tsconfig-paths"] }],
  ["@solidjs/vite-plugin", TS("{ plugins: [solid()] }", SOLID_V3), native],
  ["@solidjs/vite-plugin with empty object", TS("{ plugins: [solid({}), undefined] }", SOLID_V3), native],
  ["@solidjs/vite-plugin with options", TS("{ plugins: [solid({ dev: false })] }", SOLID_V3), /`@solidjs\/vite-plugin` with options/],
  ["@solidjs/vite-plugin twice", TS("{ plugins: [solid(), solid()] }", SOLID_V3), /`@solidjs\/vite-plugin` twice/],
  ["@solidjs/vite-plugin that is not installed", TS("{ plugins: [solid()] }", SOLID_V3), /`@solidjs\/vite-plugin` is not installed/, { without: ["@solidjs/vite-plugin"] }],
  ["vite-plugin-solid", TS("{ plugins: [solid()] }", SOLID_V2), native],
  ["vite-plugin-solid with empty object", TS("{ plugins: [solid({}), undefined] }", SOLID_V2), native],
  ["vite-plugin-solid with options", TS("{ plugins: [solid({ ssr: true })] }", SOLID_V2), /`vite-plugin-solid` with options/],
  ["vite-plugin-solid twice", TS("{ plugins: [solid(), solid()] }", SOLID_V2), /`vite-plugin-solid` twice/],
  ["vite-plugin-solid that is not installed", TS("{ plugins: [solid()] }", SOLID_V2), /`vite-plugin-solid` is not installed/, { without: ["vite-plugin-solid"] }],
  ["a plugin in the file", { "vite.config.ts": `${REACT}export default { plugins: [react(), { name: "own", transform: (code) => code }] }` }, native],
  ["a plugin with configureServer", { "vite.config.ts": `${REACT}export default { plugins: [react(), { name: "own", configureServer() {} }] }` }, /`own` \(`configureServer`\)/],
  ["react with options", react('{ jsxRuntime: "classic" }'), /`@vitejs\/plugin-react` with options/],
  ["react with the compiler", react("{ compiler: true }"), /`@vitejs\/plugin-react` with options/],
  ["react twice", TS("{ plugins: [react(), react()] }", REACT), /twice/],
  ["react for the build only", { "vite.config.ts": `${REACT}export default ({ command }) => ({ plugins: [command === "build" && react()] })` }, native],
  ["react that is not installed", { ...react(), "node_modules/.keep": "" }, /in a version that is not known/, { without: ["@vitejs"] }],
  ["a patched react", react(), /in a version that is not known/, { patch: { "@vitejs/plugin-react/dist/index.js": (s) => s.replace("return plugins;", "return plugins.slice();") } }],
  ["a patched runtime of react", react(), /in a version that is not known/, { patch: { "@vitejs/plugin-react/dist/refresh-runtime.js": (s) => `${s} ` } }],
  ["react with another entry", react(), /in a version that is not known/, { patch: { "@vitejs/plugin-react/package.json": (s) => s.replace('"./dist/index.js"', '"./dist/other.js"') } }],
  ["preact()", preact(), native, { preact: true }],
  ["preact() named import", TS("{ plugins: [preact()] }", 'import { preact } from "@preact/preset-vite";\n'), native, { preact: true }],
  ["preact() with empty object", TS("{ plugins: [preact({}), undefined] }", PREACT), native, { preact: true }],
  ["preact() with alias and optimizeDeps", TS('{ plugins: [preact()], resolve: { alias: { "@": path.resolve(__dirname, "src") } }, optimizeDeps: { include: ["lodash"], exclude: ["foo"] } }', `${PREACT}${PATH}`), native, { preact: true }],
  ["preact() for build only", { "vite.config.ts": `${PREACT}export default ({ command }) => ({ plugins: [command === "build" && preact()] })` }, native, { preact: true }],
  ["preact() with options", preact("{ prefreshEnabled: false }"), /`@preact\/preset-vite` with options/, { preact: true }],
  ["preact() with reactAliasesEnabled", preact("{ reactAliasesEnabled: false }"), /`@preact\/preset-vite` with options/, { preact: true }],
  ["preact() twice", TS("{ plugins: [preact(), preact()] }", PREACT), /`@preact\/preset-vite` twice/, { preact: true }],
  ["preact() with react()", TS("{ plugins: [react(), preact()] }", `${REACT}${PREACT}`), /`@preact\/preset-vite` with `@vitejs\/plugin-react`/, { preact: true }],
  ["react() with solid()", TS("{ plugins: [react(), solid()] }", `${REACT}${SOLID_V3}`), /`@solidjs\/vite-plugin` with `@vitejs\/plugin-react`/],
  ["preact() with svelte()", TS("{ plugins: [preact(), svelte()] }", `${PREACT}${SVELTE}`), /`@sveltejs\/vite-plugin-svelte` with `@preact\/preset-vite`/, { preact: true, withSvelte: true }],
  ["vue() with svelte()", TS("{ plugins: [vue(), svelte()] }", `${VUE}${SVELTE}`), /`@sveltejs\/vite-plugin-svelte` with `@vitejs\/plugin-vue`/, { withSvelte: true }],
  ["react() with vue()", TS("{ plugins: [react(), vue()] }", `${REACT}${VUE}`), /`@vitejs\/plugin-vue` with `@vitejs\/plugin-react`/],
  ["preact() not installed", preact(), /`@preact\/preset-vite` is not installed/],
  ["preact() without @prefresh/core", preact(), /`@preact\/preset-vite` is not installed/, { preact: true, without: ["@prefresh"] }],
  ["preact() without preact", preact(), /`@preact\/preset-vite` is not installed/, { preact: true, without: ["preact"] }],
  ["a config with a syntax error", { "vite.config.ts": "export default {" }, /a syntax error in vite\.config\.ts/],
  ["a config that is not there", {}, /the config file `nope\.ts`/, { args: ["-c", "nope.ts"] }],

  ["postcss.config.js", { "postcss.config.js": "export default {}" }, /PostCSS \(postcss\.config\.js\)/],
  ["tailwind by PostCSS", { "postcss.config.cjs": "module.exports = { plugins: { tailwindcss: {} } }", "tailwind.config.js": "" }, /PostCSS \(postcss\.config\.cjs\)/],
  [".postcssrc.json", { ".postcssrc.json": "{}" }, /PostCSS \(\.postcssrc\.json\)/],
  ["postcss in package.json", { "package.json": '{"name":"a","postcss":{}}' }, /PostCSS \(package\.json\)/],
  ["postcss.config above, in the workspace", { "pnpm-workspace.yaml": "packages: [app]", "postcss.config.mjs": "", "app/index.html": HTML, "app/package.json": "{}" }, /PostCSS \(\.\.\/postcss\.config\.mjs\)/, { cwd: "app" }],
  ["postcss.config above the workspace", { "postcss.config.mjs": "", "w/pnpm-workspace.yaml": "packages: [app]", "w/app/index.html": HTML, "w/app/package.json": "{}" }, native, { cwd: "w/app" }],

  ["a workspace of npm", { "package.json": '{"workspaces":["packages/*"]}', "packages/app/index.html": HTML, "packages/app/package.json": "{}", "packages/app/vite.config.js": "export default {}" }, native, { cwd: "packages/app" }],
  ["a workspace of pnpm", { "pnpm-workspace.yaml": "packages: ['*']", "app/index.html": HTML, "app/package.json": "{}", ...{ "app/vite.config.ts": react()["vite.config.ts"] } }, native, { cwd: "app" }],
  ["pnpm with its store elsewhere", { "node_modules/.modules.yaml": JSON.stringify({ virtualStoreDir: "../../store" }), ".npmrc": "" }, native],
  ["Plug'n'Play", { ".pnp.cjs": "" }, /Plug'n'Play/],
  ["no package.json", { "package.json": null }, native],
  ["a broken package.json", { "package.json": "{", "vite.config.js": "export default {}" }, /package\.json/],
  ["a folder with a #", {}, /`#`/, { folder: "a#b" }],
];

let number = 0;
function make(files, { folder, cwd = ".", without = [], patch = {}, preact: withPreact = false, withSvelte = false } = {}) {
  const top = path.join(tmp, folder ?? String(++number), "project");
  for (const [name, text] of Object.entries({ ...BASE, ...files })) {
    if (text === null) continue;
    fs.mkdirSync(path.dirname(path.join(top, name)), { recursive: true });
    fs.writeFileSync(path.join(top, name), text);
  }
  const root = path.join(top, cwd);
  const into = path.join(top, "node_modules");
  fs.mkdirSync(path.join(into, "@vitejs"), { recursive: true });
  fs.symlinkSync(packageDir, path.join(into, "vite"));
  if (withPreact) {
    for (const entry of fs.readdirSync(preactModules)) {
      if (entry === "vite" || entry === ".bin" || entry === ".vite" || entry === ".package-lock.json" || entry === "@vitejs" || without.includes(entry)) continue;
      if (!fs.existsSync(path.join(into, entry))) {
        if (entry === "@preact" && without.length) fs.cpSync(path.join(preactModules, entry), path.join(into, entry), { recursive: true });
        else fs.symlinkSync(path.join(preactModules, entry), path.join(into, entry));
      }
    }
  }
  if (!fs.existsSync(path.join(into, "react"))) fs.symlinkSync(path.join(modules, "react"), path.join(into, "react"));
  if (!without.includes("@vitejs")) fs.cpSync(path.join(modules, "@vitejs/plugin-react"), path.join(into, "@vitejs/plugin-react"), { recursive: true });
  // What the plugin imports, and vitest's defineConfig, which is Vite's
  if (!fs.existsSync(path.join(into, "@rolldown"))) fs.symlinkSync(path.join(modules, "@rolldown"), path.join(into, "@rolldown"));
  fs.mkdirSync(path.join(into, "vitest"));
  fs.writeFileSync(path.join(into, "vitest/package.json"), '{"name":"vitest","type":"module","exports":{"./config":"./config.js"}}');
  fs.writeFileSync(path.join(into, "vitest/config.js"), 'export { defineConfig } from "vite";');
  if (!without.includes("vite-tsconfig-paths")) {
    fs.mkdirSync(path.join(into, "vite-tsconfig-paths"));
    fs.writeFileSync(path.join(into, "vite-tsconfig-paths/package.json"), '{"name":"vite-tsconfig-paths","type":"module","exports":{".":"./index.js"}}');
    fs.writeFileSync(path.join(into, "vite-tsconfig-paths/index.js"), 'export default function tsconfigPaths() { return { name: "vite-tsconfig-paths" }; }');
  }
  fs.mkdirSync(path.join(into, "solid-js"));
  fs.writeFileSync(path.join(into, "solid-js/package.json"), '{"name":"solid-js","type":"module","exports":{".":"./index.js"}}');
  fs.writeFileSync(path.join(into, "solid-js/index.js"), "export {};");
  if (!without.includes("@solidjs/vite-plugin")) {
    fs.mkdirSync(path.join(into, "@solidjs/vite-plugin"), { recursive: true });
    fs.mkdirSync(path.join(into, "@solidjs/compiler"), { recursive: true });
    fs.mkdirSync(path.join(into, "@solidjs/web"), { recursive: true });
    fs.writeFileSync(path.join(into, "@solidjs/compiler/package.json"), '{"name":"@solidjs/compiler","type":"module"}');
    fs.writeFileSync(path.join(into, "@solidjs/web/package.json"), '{"name":"@solidjs/web","type":"module"}');
    fs.writeFileSync(path.join(into, "@solidjs/vite-plugin/package.json"), '{"name":"@solidjs/vite-plugin","type":"module","exports":{".":"./index.js"}}');
    fs.writeFileSync(
      path.join(into, "@solidjs/vite-plugin/index.js"),
      'export default function solid() { return { name: "solid", config: () => ({ define: { __SOLID_SERVER_COMPONENTS__: "false" }, optimizeDeps: { include: ["solid-js", "@solidjs/web", "solid-js/refresh", "solid-js/attribution", "@solidjs/web/performance-tracks"] } }) }; }',
    );
  }
  if (!without.includes("vite-plugin-solid")) {
    fs.mkdirSync(path.join(into, "vite-plugin-solid"), { recursive: true });
    const babelScope = path.join(into, "@babel");
    const babelIsSymlink = fs.existsSync(babelScope) && fs.lstatSync(babelScope).isSymbolicLink();
    if (!babelIsSymlink && !fs.existsSync(path.join(into, "@babel/core/package.json"))) {
      fs.mkdirSync(path.join(into, "@babel/core"), { recursive: true });
      fs.writeFileSync(path.join(into, "@babel/core/package.json"), '{"name":"@babel/core","type":"module"}');
    }
    if (!fs.existsSync(path.join(into, "babel-preset-solid/package.json"))) {
      fs.mkdirSync(path.join(into, "babel-preset-solid"), { recursive: true });
      fs.writeFileSync(path.join(into, "babel-preset-solid/package.json"), '{"name":"babel-preset-solid","type":"module"}');
    }
    fs.writeFileSync(path.join(into, "vite-plugin-solid/package.json"), '{"name":"vite-plugin-solid","type":"module","exports":{".":"./index.js"}}');
    fs.writeFileSync(
      path.join(into, "vite-plugin-solid/index.js"),
      'export default function solid() { return { name: "solid", config: () => ({ optimizeDeps: { include: ["solid-js", "solid-js/web"] } }) }; }',
    );
  }
  if (!without.includes("@vitejs/plugin-vue")) {
    fs.mkdirSync(path.join(into, "@vitejs/plugin-vue"), { recursive: true });
    fs.writeFileSync(path.join(into, "@vitejs/plugin-vue/package.json"), '{"name":"@vitejs/plugin-vue","type":"module","exports":{".":"./index.js"}}');
    fs.writeFileSync(
      path.join(into, "@vitejs/plugin-vue/index.js"),
      `export default function vue() {
  return {
    name: "vite:vue",
    config(config) {
      const parseDefine = (v) => { try { return typeof v === "string" ? JSON.parse(v) : v; } catch { return v; } };
      return {
        resolve: { dedupe: config.build?.ssr ? [] : ["vue"] },
        define: {
          __VUE_OPTIONS_API__: parseDefine(config.define?.__VUE_OPTIONS_API__) ?? true,
          __VUE_PROD_DEVTOOLS__: parseDefine(config.define?.__VUE_PROD_DEVTOOLS__) ?? false,
          __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: parseDefine(config.define?.__VUE_PROD_HYDRATION_MISMATCH_DETAILS__) ?? false,
        },
      };
    },
  };
}\n`,
    );
  }
  if (!without.includes("@vue/compiler-sfc")) {
    fs.mkdirSync(path.join(into, "@vue/compiler-sfc"), { recursive: true });
    fs.writeFileSync(path.join(into, "@vue/compiler-sfc/package.json"), '{"name":"@vue/compiler-sfc","version":"3.5.48"}');
    fs.mkdirSync(path.join(into, "vue"), { recursive: true });
    fs.writeFileSync(path.join(into, "vue/package.json"), '{"name":"vue","version":"3.5.48"}');
  }
  if (withSvelte) {
    fs.mkdirSync(path.join(into, "svelte"));
    fs.writeFileSync(path.join(into, "svelte/package.json"), JSON.stringify({
      name: "svelte",
      version: "5.62.0",
      type: "module",
      exports: {
        ".": { types: "./index.d.ts", default: "./index.js" },
        "./store": { types: "./store.d.ts", default: "./store.js" },
        "./compiler": { types: "./compiler.d.ts", default: "./compiler.js" },
        "./server": { types: "./server.d.ts", default: "./server.js" },
        "./package.json": "./package.json",
      },
    }));
    fs.writeFileSync(path.join(into, "svelte/index.js"), "export {};\n");
    fs.mkdirSync(path.join(into, "@sveltejs/vite-plugin-svelte"), { recursive: true });
    fs.writeFileSync(path.join(into, "@sveltejs/vite-plugin-svelte/package.json"), '{"name":"@sveltejs/vite-plugin-svelte","version":"7.3.3","type":"module","exports":{".":"./index.js"}}');
    fs.writeFileSync(path.join(into, "@sveltejs/vite-plugin-svelte/index.js"), [
      "export function vitePreprocess() { return { name: 'vite-preprocess' }; }",
      "export function svelte() {",
      "  return {",
      "    name: 'vite-plugin-svelte',",
      "    config(cfg) {",
      "      const excluded = cfg?.optimizeDeps?.exclude ?? [];",
      "      if (excluded.includes('svelte')) return {};",
      "      return { optimizeDeps: { include: ['svelte', 'svelte/store'] } };",
      "    },",
      "  };",
      "}",
    ].join("\n"));
  }
  for (const [name, change] of Object.entries(patch)) {
    const file = path.join(into, name);
    const before = fs.readFileSync(file, "utf8");
    if (change(before) === before) throw new Error(`the patch of ${name} changes nothing`);
    fs.writeFileSync(file, change(before));
  }
  return root;
}

/** What the program says about a project: { engine, reason } or { engine, config }. */
function decide(root, { args = [], env = {} } = {}) {
  const out = execFileSync(program, args, { cwd: root, env: { ...cleanEnv, ...env, BLOOD_VITE_ENGINE: "print", BLOOD_VITE_PACKAGE: packageDir }, encoding: "utf8", timeout: 20_000 });
  return JSON.parse(out);
}

/** The same values from Vite. */
async function resolve(root, { more = {}, env = {} } = {}) {
  const before = { ...process.env };
  const cwd = process.cwd();
  const replace = (all) => { for (const k of Object.keys(process.env)) delete process.env[k]; Object.assign(process.env, all); };
  replace({ ...cleanEnv, ...env });
  process.chdir(root);
  try {
    return await valuesOf(vite, more);
  } finally {
    process.chdir(cwd);
    replace(before);
  }
}

let failures = 0;
let taken = 0;
const fail = (name, why) => { failures++; console.log(`  FAIL ${name}\n         ${why}`); };
const rows = table.filter(([name]) => !only || name.includes(only));
for (const [name, files, reason, how = {}] of rows) {
  try {
    const root = make(files, how);
    const said = decide(root, how);
    if (reason) {
      if (said.engine !== "node") fail(name, "the native server takes it");
      else if (!reason.test(said.reason)) fail(name, `the reason is "${said.reason}"`);
      continue;
    }
    if (said.engine !== "native") { fail(name, `Node has to do it because of ${said.reason}`); continue; }
    taken++;
    const wrong = differences(said.config, await resolve(root, how));
    if (wrong.length) fail(name, wrong.join("\n         "));
  } catch (error) {
    fail(name, error.stack);
  }
}
console.log(`${rows.length - failures} of ${rows.length} shapes as they should be: ${taken} are taken and read as Vite reads them, ${rows.length - taken} are for Node.`);

// ---------------------------------------------------------------- made up configs

let state = seed;
const random = (n) => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return Math.floor((state / 2 ** 32) * n); };
const pick = (list) => list[random(list.length)];
const some = (list) => list.filter(() => random(3) === 0);
const texts = () => pick(['"/"', '"src"', '"./src"', '"../x"', '""', "`a${port}b`", "mode", 'command + "x"', "process.env.NOPE", "process.env.SET", "__dirname", "import.meta.dirname", 'process.env.NOPE ?? "d"', 'process.env.SET || "e"']);
const paths = () => pick([() => `path.resolve(__dirname, ${texts()})`, () => `path.join(__dirname, ${texts()}, ${texts()})`, () => "path.dirname(__filename)", () => 'fileURLToPath(new URL("./src/", import.meta.url))', () => `path.resolve(${texts()}, "/abs", ${texts()})`])();
const conditions = () => pick(['mode === "development"', 'command !== "serve"', "process.env.NOPE", "process.env.SET", "process.env.NOPE == null", "!port", "port", '"a" == "a"', "undefined === null", "!!shared.server", "shared.nope", 'process.env.NODE_ENV === "development"']);
const wrap = (value) => pick([value, value, value, `${conditions()} ? ${value} : ${value}`, `(${value})`]);
const text = () => wrap(texts());
const flag = () => pick(["true", "false", `!!${conditions().startsWith("(") ? "1" : "port"}`, `!(${conditions()})`, "undefined"]);
const ports = () => wrap(pick(["port", "4000", "Number(process.env.NUM)", "parseInt(process.env.NUM, 10)", "Number(process.env.NOPE) || 5", "undefined", "shared.server.port"]));
const object = (parts) => `{ ${parts.filter(Boolean).join(", ")} }`;
const servers = () => object([...some([`port: ${ports()}`, `strictPort: ${flag()}`, `host: ${pick(["true", '"0.0.0.0"', "undefined", "false"])}`, `cors: ${pick(["true", "false"])}`, `allowedHosts: ${pick(["[]", '["x.test"]', "true"])}`, "...shared.server", `hmr: { overlay: ${flag()} }`, `fs: { strict: ${pick(["true", "false"])}, allow: [${text()}, "."], deny: ${pick(['[".env", "secret-?.txt"]', '[]', "undefined"])} }`]), random(4) ? "" : "port"]);
const configs = () => {
  const parts = some([
    () => `server: ${servers()}`, () => `server: ${servers()}`, () => "...shared", () => `...(${conditions()} && { server: ${servers()} })`, () => `...(${conditions()} ? { publicDir: ${text()} } : null)`,
    () => `resolve: { alias: { "@": ${wrap(paths())}, ...(${conditions()} ? { "b": ${paths()} } : {}), "c": ${texts()} } }`, () => `resolve: { alias: [{ find: "a", replacement: ${paths()} }], tsconfigPaths: ${flag()} }`,
    () => `define: { a: ${text()}, b: JSON.stringify(${text()}), c: JSON.stringify({ x: ${text()}, y: [port, null] }), d: ${flag()}, "a": ${pick(["1", "null", '"z"'])} }`,
    () => `publicDir: ${pick([text(), "false"])}`, () => `cacheDir: ${text()}`, () => `envDir: ${text()}`, () => 'envPrefix: ["VITE_", "MY_"]', () => `logLevel: ${pick(['"warn"', "undefined"])}`,
    () => `clearScreen: ${flag()}`, () => `build: { outDir: ${text()}, assetsInlineLimit: ${ports()} }`, () => `plugins: [${pick(["react()", "false", `${conditions()} && react()`, "[react()]"])}]`, () => `mode: ${pick(['"development"', '"other"', "mode"])}`,
    () => `base: ${pick(['"/"', '"/app/"', '"/foo"', '"sub/app"', '""', '"./"'])}`,
    () => `optimizeDeps: { include: ${pick(['[]', '["lodash"]'])}, exclude: ${pick(['[]', '["foo"]'])} }`,
  ]).map((part) => part());
  const body = object(parts);
  const top = pick([(b) => `export default defineConfig(({ mode, command }) => (${b}))`, (b) => `export default ({ command, mode }) => { const env = loadEnv(mode, process.cwd(), ""); if (${conditions()}) { return ${b} } return ${object(parts.toReversed())} }`, (b) => `export default defineConfig(async ({ command, mode }) => { return ${b} })`]);
  return `${REACT}${PATH}import { fileURLToPath } from "node:url";\nimport { defineConfig, loadEnv } from "vite";\nconst port = 3000;\nconst shared = { server: { port: 9, host: true, strictPort: true }, publicDir: "pub" };\n${top(body)}\n`;
};
let same = 0;
const reasons = new Map();
for (let i = 0; i < fuzz; i++) {
  const source = configs();
  const root = make({ "vite.config.js": source, ".env": "VITE_E=1\nMY_E=2" });
  const how = { env: { SET: "/set", NUM: "4567" } };
  let theirs;
  try { theirs = await resolve(root, how); } catch (error) { theirs = error; }
  const said = decide(root, how);
  if (said.engine === "node") {
    const kind = said.reason.replace(/:\d+$/, "").replace(/ in vite\.config\.js.*/, "");
    reasons.set(kind, (reasons.get(kind) ?? 0) + 1);
  } else if (theirs instanceof Error) fail(`made up config ${i}`, `Vite refuses it, ${theirs.message}:\n${source}`);
  else {
    const wrong = differences(said.config, theirs);
    if (wrong.length) fail(`made up config ${i}`, `${wrong.join("\n         ")}\n${source}`);
    else same++;
  }
  fs.rmSync(path.dirname(root), { recursive: true, force: true });
  if (failures > 12) break;
}
if (fuzz) console.log(`${fuzz} made up configs (seed ${seed}): ${same} read as Vite reads them, ${[...reasons.values()].reduce((a, b) => a + b, 0)} refused:\n  ${[...reasons].sort((a, b) => b[1] - a[1]).map(([r, n]) => `${n} ${r}`).join("\n  ")}`);
process.exit(failures ? 1 : 0);
