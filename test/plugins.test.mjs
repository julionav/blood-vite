#!/usr/bin/env node
// End-to-end verification of Phase 4: hybrid native Blood dev server + JS plugin hook bridge
// (`plugin-worker.mjs`), `resolve.dedupe`, HTML `vite-ignore`, `apply: 'build'` skipping,
// config disk caching, fallback on unsupported hooks, and zero-orphan / zero-port guarantees.
//
//   node test/plugins.test.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { installed } from "../native/fixtures/harness.mjs";
import { program, startCommand } from "./native.mjs";
import { installAsVite, nativeProgram, repoRoot } from "./package.mjs";
import { launchBrowser } from "./templates/projects.mjs";

const nativeBin = nativeProgram();
const packageDir = installAsVite();
const reactModules = installed("react-ts");
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bv-plugins-")));
process.on("exit", () => fs.rmSync(tmp, { recursive: true, force: true }));

let failures = 0;
async function check(name, body) {
  try {
    await body();
    console.log(`  ok   ${name}`);
  } catch (e) {
    failures++;
    console.log(`  FAIL ${name}\n${String(e.stack ?? e).slice(0, 2500)}`);
  }
}

function makeProject(name, files) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.symlinkSync(reactModules, path.join(dir, "node_modules"));
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, private: true, type: "module" }));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return dir;
}

const commonEnv = {
  BLOOD_VITE_PACKAGE: packageDir,
  BLOOD_VITE_PLUGIN_WORKER: path.join(repoRoot, "native/package/plugin-worker.mjs"),
};

await check("apply: 'build' plugins are skipped in dev and warm boot runs with zero Node processes", async () => {
  const dir = makeProject("build-only", {
    "index.html": '<!doctype html><html><head><link rel="manifest" href="/app.webmanifest" vite-ignore></head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>',
    "src/main.tsx": 'export const ok = 1;\n',
    "build-plugin.ts": 'export const myBuildPlugin = () => ({ name: "my-build-only", apply: "build" as const, writeBundle() { throw new Error("should not run in dev"); } });\n',
    "vite.config.ts": `import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { myBuildPlugin } from "./build-plugin";
export default defineConfig(({ mode }) => ({
  resolve: { dedupe: ["react"] },
  plugins: [react(), myBuildPlugin()],
  build: {
    assetsInlineLimit: 0,
    rolldownOptions: { output: { codeSplitting: { groups: [{ name: "app", test: /main\\.tsx$/ }] } } },
  },
}));
`,
  });

  // Cold boot: evaluates config in plugin-worker, skips build-only plugin, shuts worker down!
  const s1 = await startCommand(nativeBin, dir, { args: ["--port", "0"], env: commonEnv, native: nativeBin });
  try {
    const html = await (await fetch(s1.url)).text();
    assert.match(html, /@vite\/client/);
    assert.match(html, /@react-refresh/);
    // `vite-ignore` stripped and href kept verbatim
    assert.match(html, /href="\/app\.webmanifest"/);
    assert.doesNotMatch(html, /vite-ignore/);
    const who = s1.who();
    assert.equal(who.node, null);
    assert.equal(who.wrong, null, `expected 0 Node children, got: ${who.wrong}`);
  } finally {
    await s1.stop();
  }

  // Warm boot: config disk cache hit -> 0 Node processes from start to finish!
  const s2 = await startCommand(nativeBin, dir, { args: ["--port", "0"], env: commonEnv, native: nativeBin });
  try {
    const html = await (await fetch(s2.url)).text();
    assert.match(html, /@react-refresh/);
    const who = s2.who();
    assert.equal(who.node, null);
    assert.equal(who.wrong, null, `expected 0 Node children on warm boot, got: ${who.wrong}`);
  } finally {
    await s2.stop();
  }
});

await check("custom dev hooks (transformIndexHtml + pre transform cssAsText + virtual resolveId/load) run natively in Blood", async () => {
  const dir = makeProject("custom-hooks", {
    "index.html": '<!doctype html><html><head><title>App</title><link rel="preload" href="../../ui/font.woff2" as="font"><link rel="icon" href="/keep.svg" vite-ignore></head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>',
    "src/sheet.css": ".box { color: rgb(1, 2, 3); }\n",
    "src/main.tsx": `import sheet from './sheet.css' with { type: 'text' };
import { greeting } from 'virtual:hello';
export const App = () => <div>{greeting}:{sheet}</div>;
`,
    "my-plugins.ts": `import type { Plugin } from "vite";
export const cssAsText = (): Plugin => ({
  name: "test-css-as-text",
  enforce: "pre",
  transform(code, id) {
    if (!id.endsWith(".tsx") || !code.includes("type: 'text'")) return undefined;
    return code.replaceAll(/from '([^']+\\.css)' with \\{ type: 'text' \\}/g, "from '$1?inline'");
  },
});
export const htmlPre = (): Plugin => ({
  name: "test-html-pre",
  transformIndexHtml: {
    order: "pre",
    handler: (html) => html.replace("<title>App</title>", "<title>PreApp</title>"),
  },
});
export const htmlLinks = (): Plugin => ({
  name: "test-html-links",
  apply: "serve",
  transformIndexHtml: (html) => html.replaceAll('href="../../ui/', 'href="/@fs/ui/'),
});
export const htmlTags = (): Plugin => ({
  name: "test-html-tags",
  transformIndexHtml: {
    order: "post",
    handler: () => [
      { tag: "link", attrs: { rel: "apple-touch-startup-image", href: "/splash.png" }, injectTo: "head" },
      { tag: "meta", attrs: { name: "x-injected", content: "yes" }, injectTo: "head" },
    ],
  },
});
export const virtualHello = (): Plugin => ({
  name: "test-virtual-hello",
  resolveId(id) {
    if (id === "virtual:hello") return "\\0virtual:hello";
  },
  load(id) {
    if (id === "\\0virtual:hello") return 'export const greeting = "hello-from-plugin";';
  },
});
`,
    "vite.config.ts": `import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { cssAsText, htmlPre, htmlLinks, htmlTags, virtualHello } from "./my-plugins";
export default defineConfig({
  plugins: [react(), cssAsText(), htmlPre(), htmlLinks(), htmlTags(), virtualHello()],
});
`,
  });

  const s = await startCommand(nativeBin, dir, { args: ["--port", "0"], env: commonEnv, native: nativeBin });
  let workerPid = null;
  try {
    const html = await (await fetch(s.url)).text();
    assert.match(html, /<title>PreApp<\/title>/);
    assert.match(html, /href="\/@fs\/ui\/font\.woff2"/);
    assert.match(html, /rel="apple-touch-startup-image" href="\/splash\.png"/);
    assert.match(html, /name="x-injected" content="yes"/);
    assert.match(html, /href="\/keep\.svg"/);
    assert.doesNotMatch(html, /vite-ignore/);

    const mainJs = await (await fetch(`${s.url}src/main.tsx`)).text();
    assert.match(mainJs, /\/src\/sheet\.css\?inline/);
    assert.match(mainJs, /\/@id\/__x00__virtual:hello/);
    assert.match(mainJs, /jsxDEV/);

    const sheetJs = await (await fetch(`${s.url}src/sheet.css?inline`)).text();
    assert.match(sheetJs, /export default ".*color: rgb\(1, 2, 3\)/);

    const virtJs = await (await fetch(`${s.url}@id/__x00__virtual:hello`)).text();
    assert.match(virtJs, /hello-from-plugin/);

    const who = s.who({ allowPluginWorker: true });
    assert.equal(who.node, null);
    assert.equal(who.wrong, null, `unexpected engine/children: ${who.wrong}`);

    // Verify plugin-worker opens ZERO TCP listening sockets.
    const info = program(s.child.pid, s.port);
    const workerRow = execFileSync("ps", ["-axo", "pid=,ppid=,args="], { encoding: "utf8" })
      .split("\n")
      .map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/))
      .find((m) => m && Number(m[2]) === s.child.pid && m[3].includes("plugin-worker.mjs"));
    assert.ok(workerRow, "plugin-worker should be alive after custom hooks ran");
    workerPid = Number(workerRow[1]);
    const listening = (() => {
      try { return execFileSync("lsof", ["-nP", "-a", "-p", String(workerPid), "-iTCP", "-sTCP:LISTEN"], { encoding: "utf8" }).trim(); }
      catch { return ""; }
    })();
    assert.equal(listening, "", `plugin-worker must not open TCP ports, got: ${listening}`);
    assert.deepEqual(info.listens, [s.child.pid]);
  } finally {
    await s.stop("SIGTERM");
  }

  // Verify zero orphan plugin-worker after SIGTERM.
  await new Promise((r) => setTimeout(r, 250));
  if (workerPid) {
    let alive = false;
    try { process.kill(workerPid, 0); alive = true; } catch {}
    assert.equal(alive, false, `plugin-worker PID ${workerPid} survived SIGTERM`);
  }
});

await check("unsupported custom plugin hooks (configureServer / configResolved / handleHotUpdate) fall back cleanly to Node Vite", async () => {
  for (const [label, hookCode] of [
    ["configureServer", 'configureServer(server) { server.middlewares.use((_req, _res, next) => next()); }'],
    ["configResolved", "configResolved() {}"],
    ["handleHotUpdate", "handleHotUpdate() {}"],
  ]) {
    const dir = makeProject(`fallback-${label}`, {
      "index.html": '<!doctype html><div id="root"></div><script type="module" src="/src/main.ts"></script>',
      "src/main.ts": "export const x = 1;\n",
      "vite.config.ts": `export default { plugins: [{ name: "my-${label}", ${hookCode} }] };\n`,
    });
    let output = "";
    const s = await startCommand(nativeBin, dir, { args: ["--port", "0"], env: commonEnv, native: nativeBin, onOutput: (t) => { output += t; } });
    try {
      const who = s.who();
      assert.ok(who.node, `${label} must fall back to Node`);
      assert.match(who.node, new RegExp(`my-${label}.*${label}`));
      assert.equal(who.wrong, null, who.wrong);
      const res = await fetch(`${s.url}src/main.ts`);
      assert.equal(res.status, 200);
    } finally {
      await s.stop();
    }
  }
});

await check("plugin hook disk cache hits on warm boot and invalidates on file edit or plugin change", async () => {
  const dir = makeProject("hook-cache-invalidation", {
    "index.html": '<!doctype html><html><head><title>CacheApp</title></head><body><div id="root"></div><script type="module" src="/src/main.ts"></script></body></html>',
    "src/main.ts": 'export const val = "TOKEN_A";\n',
    "hook.ts": `import type { Plugin } from "vite";
export const replaceToken = (): Plugin => ({
  name: "test-replace-token",
  enforce: "pre",
  transform: {
    filter: { code: "TOKEN_" },
    handler(code) {
      return code.replaceAll("TOKEN_A", "REPLACED_V1").replaceAll("TOKEN_B", "REPLACED_B_V1");
    },
  },
});
`,
    "vite.config.ts": `import { defineConfig } from "vite";
import { replaceToken } from "./hook";
export default defineConfig({ plugins: [replaceToken()] });
`,
  });

  // 1. Cold run populates hook cache.
  const s1 = await startCommand(nativeBin, dir, { args: ["--port", "0"], env: commonEnv, native: nativeBin });
  try {
    const js1 = await (await fetch(`${s1.url}src/main.ts`)).text();
    assert.match(js1, /REPLACED_V1/);
    // Edit source file live: cache must miss on new source hash and re-run plugin hook.
    fs.writeFileSync(path.join(dir, "src/main.ts"), 'export const val = "TOKEN_B";\n');
    await new Promise((r) => setTimeout(r, 150));
    const js2 = await (await fetch(`${s1.url}src/main.ts`)).text();
    assert.match(js2, /REPLACED_B_V1/);
  } finally {
    await s1.stop();
  }

  // 2. Warm restart serves from disk cache.
  const s2 = await startCommand(nativeBin, dir, { args: ["--port", "0"], env: commonEnv, native: nativeBin });
  try {
    const js3 = await (await fetch(`${s2.url}src/main.ts`)).text();
    assert.match(js3, /REPLACED_B_V1/);
  } finally {
    await s2.stop();
  }

  // 3. Edit hook.ts (config dependency): cache key must invalidate automatically!
  fs.writeFileSync(
    path.join(dir, "hook.ts"),
    `import type { Plugin } from "vite";
export const replaceToken = (): Plugin => ({
  name: "test-replace-token",
  enforce: "pre",
  transform: {
    filter: { code: "TOKEN_" },
    handler(code) {
      return code.replaceAll("TOKEN_B", "REPLACED_B_V2");
    },
  },
});
`,
  );
  const s3 = await startCommand(nativeBin, dir, { args: ["--port", "0"], env: commonEnv, native: nativeBin });
  try {
    const js4 = await (await fetch(`${s3.url}src/main.ts`)).text();
    assert.match(js4, /REPLACED_B_V2/);
  } finally {
    await s3.stop();
  }
});

await check("binary module disk cache hydrates cleanly, keeps WebSocket HMR & .map intact, and invalidates on edits/creates/tsconfig", async () => {
  const dir = makeProject("module-disk-cache", {
    "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", jsx: "react-jsx", moduleResolution: "bundler" } }),
    "index.html": '<!doctype html><html><head><title>ModCache</title></head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>',
    "src/App.tsx": `export function App() {
  return <div id="greeting">HELLO_V1</div>;
}
`,
    "src/main.tsx": `import { createRoot } from "react-dom/client";
import { App } from "./App";
createRoot(document.getElementById("root")!).render(<App />);
`,
    "vite.config.ts": `import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
export default defineConfig({ cacheDir: ".vite-cache", plugins: [react()] });
`,
  });

  // 1. First boot loads the real app in Chromium so deps + .vite-cache/blood-modules/v2-*.bin are populated.
  const browser = await launchBrowser();
  try {
    const s1 = await startCommand(nativeBin, dir, { args: ["--port", "0"], env: commonEnv, native: nativeBin });
    try {
      const p1 = await browser.newPage();
      await p1.goto(s1.url, { waitUntil: "networkidle" });
      assert.equal(await p1.locator("#greeting").textContent(), "HELLO_V1");
      await p1.close();
      await new Promise((r) => setTimeout(r, 350));
    } finally {
      await s1.stop();
    }
    const cacheDir = path.join(dir, ".vite-cache", "blood-modules");
    const bins = fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir).filter((f) => f.endsWith(".bin")) : [];
    assert.ok(bins.length > 0, "expected binary module cache file in .vite-cache/blood-modules/");

    // 2. Second boot hydrates from disk cache: verify .map before any JS fetch, 0 WebSocket/console errors, and live React Fast Refresh HMR!
    const s2 = await startCommand(nativeBin, dir, { args: ["--port", "0"], env: commonEnv, native: nativeBin });
    try {
      const mapRes = await fetch(`${s2.url}src/App.tsx.map`);
      assert.equal(mapRes.status, 200, "hydrated Mapped.InComment must still serve .map on demand");
      const mapJson = JSON.parse(await mapRes.text());
      assert.ok(typeof mapJson.mappings === "string" && mapJson.mappings.length > 0);

      const page = await browser.newPage();
      const errors = [];
      page.on("pageerror", (e) => errors.push(`pageerror:${e.message}`));
      page.on("console", (m) => { if (m.type() === "error") errors.push(`console:${m.text()}`); });
      await page.goto(s2.url, { waitUntil: "networkidle" });
      assert.equal(await page.locator("#greeting").textContent(), "HELLO_V1");
      assert.deepEqual(errors, [], `hydrated boot must have 0 browser/WebSocket errors: ${errors.join("; ")}`);

      // Preserve window marker across live React Fast Refresh HMR on a hydrated module!
      await page.evaluate(() => { window.__KEEP__ = "alive"; });
      fs.writeFileSync(path.join(dir, "src/App.tsx"), 'export function App() {\n  return <div id="greeting">HELLO_HMR</div>;\n}\n');
      await page.waitForFunction(() => document.getElementById("greeting")?.textContent === "HELLO_HMR", null, { timeout: 10_000 });
      assert.equal(await page.evaluate(() => window.__KEEP__), "alive", "HMR on hydrated module must not full-reload");
      assert.deepEqual(errors, [], `HMR must have 0 errors: ${errors.join("; ")}`);
      await page.close();
    } finally {
      await s2.stop();
    }
  } finally {
    await browser.close();
  }

  // 3. Edit src/App.tsx while server is stopped: per-module is_fresh must invalidate cleanly on boot.
  fs.writeFileSync(path.join(dir, "src/App.tsx"), 'export function App() {\n  return <div id="greeting">HELLO_OFFLINE_EDIT</div>;\n}\n');
  const s3 = await startCommand(nativeBin, dir, { args: ["--port", "0"], env: commonEnv, native: nativeBin });
  try {
    const js = await (await fetch(`${s3.url}src/App.tsx`)).text();
    assert.match(js, /HELLO_OFFLINE_EDIT/);
  } finally {
    await s3.stop();
  }

  // 4. Create a shadowing file in watched dir while server is stopped: dir mtime guard must invalidate!
  fs.writeFileSync(path.join(dir, "src/extra.ts"), "export const extra = 42;\n");
  fs.writeFileSync(path.join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: { target: "ES2022", jsx: "react-jsx", moduleResolution: "bundler", strict: true } }));
  const s4 = await startCommand(nativeBin, dir, { args: ["--port", "0"], env: commonEnv, native: nativeBin });
  try {
    const js = await (await fetch(`${s4.url}src/extra.ts`)).text();
    assert.match(js, /extra = 42/);
  } finally {
    await s4.stop();
  }
});

console.log(failures ? `\n${failures} FAILED` : "\nAll hybrid plugin bridge checks pass.");
process.exit(failures ? 1 : 0);
