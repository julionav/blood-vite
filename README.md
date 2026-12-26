<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/hero-dark.png">
  <img src="assets/hero-light.png" width="1280" alt="blood-vite: Vite, moving to Blood one module at a time. Experimental, work in progress.">
</picture>

<p>
  <a href="https://www.npmjs.com/package/blood-vite"><img src="https://img.shields.io/npm/v/blood-vite?color=c8102e&label=npm" alt="npm version"></a>
  <a href="https://github.com/bona-sh/blood-vite/actions/workflows/ci.yml"><img src="https://github.com/bona-sh/blood-vite/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-59636e" alt="MIT License"></a>
</p>

> [!CAUTION]
> **Experimental and a work in progress. Do not use this for real projects yet.**
> It is an unofficial fork, not made or supported by the Vite team.

**blood-vite** is a drop-in fork of [Vite](https://github.com/vitejs/vite) 8.4.5 built with [Blood](https://github.com/anomalyco/blood). It ships two layers behind the `vite` / `blood-vite` command:

1. **A native Blood CLI & server** (`blood-vite-<platform>-<arch>`, ~27,600 lines of Blood linking Rolldown 1.5.1, Oxc, `oxc_resolver`, Lightning CSS, and `grass_compiler` via a static C ABI library) that handles supported `vite` / `vite dev`, `vite build`, and `vite preview` workflows directly — serving all **7/7** official `create-vite` TypeScript templates natively in the dev server (`vanilla-ts`, `react-ts`, `lit-ts`, `preact-ts` with zero Node processes when launched directly; `solid-ts`, `vue-ts`, `svelte-ts` with disk-cached lazy compiler workers and zero Node processes on warm boot) and running native zero-Node `vite build` + `vite preview` for `vanilla-ts`, `react-ts`, and `lit-ts`.
2. **A transparent Node handover** (in-process `execv` on the same port) to Vite 8.4.5 with Blood WebAssembly modules (`engine.wasm`) for HMR propagation and import analysis whenever a project or command needs Node.

## Install

Put it in the place of `vite` in `package.json`, so that plugins that import `vite` get the same copy:

```json
{
  "devDependencies": {
    "vite": "npm:blood-vite@8.4.502"
  }
}
```

A package that depends on Vite itself, as Astro and Nuxt do, may still get the real Vite beside it, and then runs that one. So that everything gets blood-vite, also say:

| | |
|---|---|
| npm, Bun | `"overrides": { "vite": "npm:blood-vite@8.4.502" }` in `package.json` |
| Yarn | `"resolutions": { "vite": "npm:blood-vite@8.4.502" }` in `package.json` |
| pnpm | `overrides:` with `vite: npm:blood-vite@8.4.502` below it, in `pnpm-workspace.yaml` |

blood-vite looks for a real Vite a second after it is loaded, and names the packages that get one. When nothing loads blood-vite it cannot tell you: `npm ls vite`, `pnpm why vite` or `yarn why vite` do.

pnpm names the folder `blood-vite` and not `vite`, which a few tools look for: Vitest then shows two frames of Vite in some traces, and Angular's `--live-reload=false` still opens a WebSocket. `nodeLinker: hoisted` in `pnpm-workspace.yaml` gives it the usual name.

Config, plugins and all commands (`vite`, `vite build`, `vite preview`, `vite optimize`) stay the same. Set `BLOOD_VITE_ENGINE=node` to bypass the native dev server. To try it on a folder without installing it: `npx blood-vite@8.4.502`.

It needs the Node versions Vite 8.4.5 needs (20.19+ or 22.12+) for Node handover and worker-assisted features (Tailwind CSS v4, Solid/Vue/Svelte cold compiles & edits, TanStack Start SSR/RPC worker). The version number is Vite's with two digits added, so 8.4.501 is the first build of 8.4.5, and it fits the peer range of plugins made for Vite 8. The `version` that plugins see is `8.4.5`.

## What runs natively vs on Node

### Runs natively in Blood (`vite`, `vite dev`, `vite build`, `vite preview`)

- **Static config & env loading**: `vite.config.{ts,js,mts,mjs}`, `defineConfig`, `loadEnv`, `.env*` files, `base` (root and non-root), `root`, `publicDir`, `envDir`, `envPrefix`, `define`, `resolve.alias`, `resolve.tsconfigPaths` (and `vite-tsconfig-paths`), `server.{host,port,strictPort,cors,headers,fs,proxy,hmr,open,origin}`, `build.{outDir,assetsDir,sourcemap,minify,target,cssCodeSplit,emptyOutDir}`, `preview.{host,port,strictPort,cors,headers,open}`, `optimizeDeps`, `css`, `json`, `assetsInclude`, plus live config & `.env` restart/reload.
- **Pure 0-Node dev frameworks (`vanilla-ts`, `react-ts`, `lit-ts`, `preact-ts`)**: native Oxc transpilation (including TypeScript legacy/stage-3 decorators and `@oxc-project/runtime` helpers — `lit-ts` runs natively and 711/712 transform cases are native), ES module resolution (`oxc_resolver`), `resolve.tsconfigPaths` / `vite-tsconfig-paths`, input `sourceMappingURL=` VLQ source map chaining, npm/pnpm workspace resolution, Rolldown dependency pre-bundling, `@vitejs/plugin-react` React Fast Refresh (verified across 13 builds, 6.0.0–6.4.0), and 100% native `@preact/preset-vite` Preact + Prefresh HMR (`react`→`preact/compat` aliasing, state-preserving updates, zero Node processes on cold and warm boot when launched directly).
- **Disk-cached lazy-worker dev frameworks (`solid-ts`, `vue-ts`, `svelte-ts`)**: served natively by the Blood dev server using a persistent lazy Node compiler worker (`packages/blood-vite/blood/{solid,vue,svelte}-worker.mjs`) spawned only on a cold cache miss or file edit, caching compiled outputs on disk under `node_modules/.vite/blood-{solid,vue,svelte}`:
  - **SolidJS (`@solidjs/vite-plugin` v3 and `vite-plugin-solid` v2)**: `@solidjs/compiler` (v3, used by `create-vite`) and Babel `babel-preset-solid` + `solid-refresh` (v2) compilation, live component & CSS HMR, error overlay recovery, **0 Node processes on warm boot**, and guaranteed worker teardown on `SIGTERM`/`SIGKILL`.
  - **Vue 3 SFC (`@vitejs/plugin-vue`)**: `.vue` `<script setup lang="ts">` / `<template>` / `<style scoped>` & native `grass_compiler` `<style scoped lang="scss">` compilation, state-preserving `<template>` HMR and live scoped style HMR, error overlay recovery, **0 Node processes on warm boot**, and guaranteed teardown on `SIGTERM`/`SIGKILL`.
  - **Svelte 5 (`@sveltejs/vite-plugin-svelte`)**: `.svelte` runes + `<script lang="ts">`, `.svelte.ts` / `.svelte.js` rune modules, native `grass_compiler` `<style lang="scss">`, scoped CSS virtual modules (enforcing `server.fs.strict` path normalization), live component & CSS HMR, error overlay recovery, **0 Node processes on warm boot**, and guaranteed teardown on `SIGTERM`/`SIGKILL`.
- **CSS, CSS Modules & native Sass/SCSS**: plain CSS, recursive `@import` inlining, `url()` / `image-set()` asset rewriting, `.module.css` via Lightning CSS (`:global`/`:local`, `composes`, `@value`, `@keyframes`, HMR, unclosed-block syntax errors), and 100% native Sass/SCSS compilation via `grass_compiler` (`.scss`, `.sass`, `.module.scss`, `_partial` dependency graph & live HMR with zero Node processes, plus `resolve.alias` and `tsconfigPaths` resolution inside Sass `@use`/`@import`).
- **Tailwind CSS v4 (`@tailwindcss/vite`)**: served by the native dev server using a persistent disk-cached Node CSS worker (`packages/blood-vite/blood/css-worker.mjs`). Cold boot runs one worker for compilation and live HMR; warm restarts serve compiled CSS directly from disk cache with **zero Node processes**; worker teardown is guaranteed on graceful exit and parent `SIGKILL`.
- **Native `vite build` & `vite preview` (3/7 templates)**: zero-Node production bundling via Rolldown 1.5.1 + Lightning CSS for `vanilla-ts`, `react-ts`, and `lit-ts` (HTML script/link rewriting, CSS code-splitting & minification, hashed assets, custom `base` and `outDir`), paired with a native `vite preview` static server enforcing Vite 8 Host validation (`CVE-2025-24010`). Framework-plugin production builds (`preact-ts`, `solid-ts`, `vue-ts`, `svelte-ts`) and unsupported build/preview configs fall back quietly to Node.
- **TanStack Start (`@tanstack/react-start`)**: native dev server with a Blood route-tree generator (100% parity with `@tanstack/router-generator`), native Oxc `createServerFn` client stripper (0 server-secret leaks across responses, direct probes, and inline source maps), and a zero-port persistent SSR/RPC worker (`packages/blood-vite/blood/tanstack-ssr-worker.mjs`) communicating over pipes with guaranteed teardown on `SIGTERM` and `SIGKILL`.
- **WebAssembly, JSON & modern module features**: native `.wasm` imports (`?init` and `?url`, `wasm` conformance spec 15/15 native), `.json` modules (named + default exports) and `with { type: 'json' }`, `new URL(..., import.meta.url)`, Web Workers (`?worker`, `?sharedworker`, `new Worker(new URL(..., import.meta.url))`), `import.meta.glob` (lazy and eager), and variable dynamic `import(...)`.
- **Proxy, HTML, HMR & security**: native `server.proxy` (HTTP + WebSocket forwarding), HTML transforms (`%VITE_*%`, `/@vite/client`, `base` rewriting), WebSocket HMR + error overlay + terminal error frames, and Vite 8 security parity (`server.fs.strict`/`allow`, `server.fs.deny` glob patterns, CORS, DNS rebinding / Host checks, WebSocket token).

### Falls back transparently to Node

When any unsupported feature or command is encountered, the native binary hands over cleanly to Node (same process via `execv`, same port) so projects still work:

- **Other CLI commands & advanced build modes**: `vite optimize`, library mode (`build.lib`), SSR builds (`build.ssr`), multi-page / custom Rollup/Rolldown build plugins, framework-plugin production builds (`preact-ts`, `solid-ts`, `vue-ts`, `svelte-ts` `vite build`), and unsupported `build.*` / `preview.*` options.
- **Custom plugin options, multi-framework configs & dynamic configs**: non-default plugin options passed to `@vitejs/plugin-react`, `@preact/preset-vite`, `@solidjs/vite-plugin`, `vite-plugin-solid`, `@vitejs/plugin-vue`, or `@sveltejs/vite-plugin-svelte`; mixing multiple framework plugins in one config (e.g. React + Vue or Solid + Preact); custom Svelte preprocessors in `svelte.config.*` beyond `vitePreprocess()`; other third-party Vite plugins; or arbitrary JS execution / Node imports in `vite.config.*`.
- **Other stylesheets & options**: PostCSS configs (`postcss.config.*`), Less (`.less`), Stylus (`.styl`), `server.proxy.bypass`, custom `css.modules` options, and `optimizeDeps.include` overrides.
- **Programmatic API & other SSR frameworks**: `createServer()` / custom SSR module runner / Yarn PnP / platforms without a native binary.

In the Node engine itself, HMR propagation (`server/hmr.ts`, 277 lines) and import analysis scanning/editing (`plugins/importAnalysis.ts`, 76 lines) run in Blood WASM (`engine.wasm`); the remaining ~45,200 lines of Vite's `src/node` remain JavaScript.

### Caveats

- **"0 Node processes" depends on how `vite` is launched**: After the first run under npm/Bun/Yarn, `bin/blood-vite` replaces itself with the native binary so subsequent starts launch Blood directly with 0 Node processes (and that direct invocation is what the benchmarks below measure). Under **pnpm** (immutable store), `bin/blood-vite` always starts through the Node launcher (`native/package/native.js`), which adds ~40 ms startup overhead and on **Node < 22.15** (no `process.execve`, e.g. Node 20.19 / 22.12) keeps a ~40 MB Node parent process alive while Blood runs.
- **Platform coverage**: Native binaries are built in GitHub Actions CI for **macOS arm64**, **Linux x64**, and **Linux arm64**, with full browser/test suites verified on macOS arm64 and Ubuntu 24.04 x64. **Windows is untested** and has no native binary (Node serves every project there).
- **CSS Modules hashing/formatting**: Native `.module.css` / `.module.scss` uses Lightning CSS (`_[local]_[hash]`) rather than PostCSS (`_[local]_[hash]_[line]`), so generated class hash suffixes and CSS whitespace formatting differ from Vite's PostCSS output while preserving CSS module semantics and HMR.

## Benchmarks

All five benchmark tables below were measured on the **same `4705591` native binary** on **Apple M4 Max, 16 cores, Darwin 25.6.0, Node v22.22.0**, invoking each project's `.bin/vite` directly (npm-style install). Every script alternates server order each round and reports **median (min)**; `cold` removes `node_modules/.vite` (clearing both dependency and framework compiler caches).

> **Host contention note:** This machine was shared with other workloads during measurement (load averages listed per table). Higher load penalizes Node/Vite startup more than the native binary, so look at both the **median** and **min** values — and note that RSS and warm Node process counts are independent of CPU contention.

### All 7 official `create-vite` TypeScript templates (`node scripts/bench-frameworks.mjs --rounds 15`, load avg 51.9)

All 7/7 templates run natively in the dev server with **0 Node child processes on warm boot** (verified by `ps` after Chromium load). Pure 0-Node templates (`vanilla-ts`, `react-ts`, `lit-ts`, `preact-ts`) spawn 0 Node processes on cold boot too; disk-cached lazy-worker templates (`solid-ts`, `vue-ts`, `svelte-ts`) spawn 1 Node compiler worker on cold miss or source edit and serve warm restarts from disk cache with 0 Node processes.

#### Warm (disk caches populated)

| Template | Architecture | blood-vite first 200 | Vite 8.4.5 first 200 | blood-vite full page | Vite 8.4.5 full page | blood-vite RSS (post-load) | Vite 8.4.5 RSS (post-load) | Warm Node procs |
|---|---|---:|---:|---:|---:|---:|---:|:---:|
| `vanilla-ts` | pure 0-Node | **11 (5) ms** | 151 (94) ms | **51 (35) ms** | 213 (138) ms | **24 MB** | 95 MB | **0** |
| `react-ts` | pure 0-Node | **17 (9) ms** | 296 (147) ms | **101 (68) ms** | 463 (252) ms | **53 MB** | 144 MB | **0** |
| `lit-ts` | pure 0-Node | **14 (7) ms** | 489 (112) ms | **74 (44) ms** | 741 (177) ms | **26 MB** | 97 MB | **0** |
| `preact-ts` | pure 0-Node | **9 (7) ms** | 258 (188) ms | **52 (38) ms** | 395 (302) ms | **28 MB** | 151 MB | **0** |
| `solid-ts` | lazy worker (0-Node warm) | **9 (6) ms** | 260 (114) ms | **66 (42) ms** | 443 (205) ms | **41 MB** | 134 MB | **0** |
| `vue-ts` | lazy worker (0-Node warm) | **22 (8) ms** | 2369 (260) ms | **111 (47) ms** | 3431 (369) ms | **36 MB** | 134 MB | **0** |
| `svelte-ts` | lazy worker (0-Node warm) | **23 (10) ms** | 744 (325) ms | **87 (64) ms** | 1044 (450) ms | **37 MB** | 145 MB | **0** |

#### Cold (dep + framework compiler caches cleared)

| Template | Architecture | blood-vite first 200 | Vite 8.4.5 first 200 | blood-vite full page | Vite 8.4.5 full page | blood-vite RSS (post-load) | Vite 8.4.5 RSS (post-load) | Cold Node procs |
|---|---|---:|---:|---:|---:|---:|---:|:---:|
| `vanilla-ts` | pure 0-Node | **11 (6) ms** | 167 (104) ms | **54 (34) ms** | 254 (152) ms | **25 MB** | 104 MB | **0** |
| `react-ts` | pure 0-Node | **16 (10) ms** | 211 (138) ms | **231 (183) ms** | 441 (299) ms | **101 MB** | 183 MB | **0** |
| `lit-ts` | pure 0-Node | **22 (8) ms** | 312 (113) ms | **167 (91) ms** | 605 (226) ms | **47 MB** | 121 MB | **0** |
| `preact-ts` | pure 0-Node | **8 (7) ms** | 509 (190) ms | **101 (93) ms** | 1008 (357) ms | **49 MB** | 164 MB | **0** |
| `solid-ts` | lazy worker (0-Node warm) | **13 (7) ms** | 264 (126) ms | **266 (184) ms** | 537 (249) ms | **152 MB** | 183 MB | 1 |
| `vue-ts` | lazy worker (0-Node warm) | **42 (9) ms** | 2089 (215) ms | **909 (243) ms** | 3134 (369) ms | **133 MB** | 161 MB | 1 |
| `svelte-ts` | lazy worker (0-Node warm) | **19 (10) ms** | 976 (487) ms | **657 (416) ms** | 1223 (653) ms | **171 MB** | 311 MB | 1 |

### Single-app dev startup & memory (`node scripts/bench.mjs --rounds 15`, React+TS, load avg 239.6)

| Server | first 200, warm | first 200, cold | page, warm | page, cold | memory, warm |
|---|---:|---:|---:|---:|---:|
| **blood-vite (native)** | **14 (7) ms** | **18 (7) ms** | **65 (38) ms** | **230 (127) ms** | **53 (51) MB** |
| blood-vite on Node | 296 (120) ms | 446 (135) ms | 454 (186) ms | 878 (285) ms | 149 (145) MB |
| Vite 8.4.5 | 193 (115) ms | 240 (125) ms | 342 (182) ms | 467 (265) ms | 144 (140) MB |

### Production build (`node scripts/bench-build.mjs --rounds 5`, alternating order, React+TS)

| Modules | `blood-vite build` med (min) | `vite build` med (min) | Speedup | Peak RSS (`blood-vite` vs `vite`) | Preview E2E |
|---:|---:|---:|---:|---:|:---:|
| 5 | **121.4 (112.1) ms** | 332.3 (270.9) ms | **2.74x** | **47.8 MB** vs 128.2 MB (**2.68x less**) | ✓ Chromium |
| 250 | **141.3 (108.4) ms** | 260.8 (204.1) ms | **1.85x** | **60.4 MB** vs 146.2 MB (**2.42x less**) | ✓ Chromium |
| 1000 | **186.3 (143.3) ms** | 278.6 (204.1) ms | **1.50x** | **92.1 MB** vs 184.4 MB (**2.00x less**) | ✓ Chromium |

### TanStack Start dev server (`node test/tanstack/oracle.mjs --bench --rounds 5`, alternating order, load avg 92.9)

| Metric | Real Vite 8.4.5 med (min) | **blood-vite (native)** med (min) | Speedup / Ratio |
|---|---:|---:|---:|
| Cold boot → first SSR 200 | 2339.2 (1127.0) ms | **296.6 (205.2) ms** | **7.89x** |
| Warm boot → first SSR 200 | 1759.8 (1179.4) ms | **260.5 (199.0) ms** | **6.75x** |
| Chromium render + hydration + RPC | 1209.8 (1017.3) ms | **835.0 (795.1) ms** | **1.45x** |
| TSX HMR edit → DOM update | 100.5 (67.1) ms | **83.3 (82.1) ms** | **1.21x** |
| CSS HMR edit → style update | **50.0 (48.5) ms** | 67.2 (31.4) ms | 0.74x |
| Process-tree RSS after workload | 244.6 (242.4) MB | **227.6 (226.4) MB** | **1.07x** |

### Multi-size React + TS dev scale (`node scripts/bench-scale.mjs --rounds 5 --sizes 5,250,1000`, 3 HMR edits/round, load avg 39.0)

| Modules | Server | first 200, warm | first 200, cold | page, warm | page, cold | HMR edit, warm | peak RSS, warm |
|---:|---|---:|---:|---:|---:|---:|---:|
| 5 | **blood-vite** | **23 (11) ms** | **25 (10) ms** | **71 (54) ms** | **209 (185) ms** | **51 (47) ms** | **55 (52) MB** |
| 5 | Vite 8.4.5 | 269 (197) ms | 284 (230) ms | 399 (295) ms | 485 (422) ms | 96 (51) ms | 148 (146) MB |
| 250 | **blood-vite** | **7 (7) ms** | **13 (8) ms** | **71 (65) ms** | **192 (154) ms** | **43 (34) ms** | **61 (59) MB** |
| 250 | Vite 8.4.5 | 255 (123) ms | 161 (130) ms | 626 (320) ms | 683 (363) ms | 93 (48) ms | 181 (181) MB |
| 1000 | **blood-vite** | **16 (8) ms** | **18 (7) ms** | **231 (177) ms** | **297 (205) ms** | **48 (43) ms** | **73 (72) MB** |
| 1000 | Vite 8.4.5 | 232 (150) ms | 184 (126) ms | 958 (748) ms | 1489 (775) ms | 97 (47) ms | 260 (251) MB |

## Verification

Verified on macOS arm64 (Node v22.22.0) and Linux x64 (GitHub Actions CI) against real Vite 8.4.5:

| Suite | Result |
|---|---|
| Blood Rust FFI unit tests (`cd native/rust/blood && blood test`) | **13 / 13** passed |
| Blood server compiler checks & unit tests (`cd native && blood check && blood lint && blood test`) | `check` ok, 0 lint findings, **173 / 173** passed (darwin-arm64, linux-x64, linux-arm64) |
| New `create-vite` browser templates ([`test/templates/run.mjs`](test/templates/run.mjs)) | **66 / 66** checks across **7 / 7** templates served natively (**0 Node Vite fallbacks**; pure 0-Node verified for `vanilla-ts`, `react-ts`, `lit-ts`, `preact-ts`; 0-Node warm boot for `solid-ts`, `vue-ts`, `svelte-ts` verified in per-framework suites below) |
| Native Preact + Prefresh E2E ([`test/preact.test.mjs`](test/preact.test.mjs)) | **4 / 4** checks (Prefresh state-preserving HMR, `react`→`preact/compat` alias, CSS HMR, error overlay recovery, **0 Node processes**) |
| Native SolidJS E2E ([`test/solid.test.mjs`](test/solid.test.mjs)) | **6 / 6** checks (`@solidjs/vite-plugin@3.0.1` 100% `resolveConfig` parity, cold boot + HMR, error overlay recovery, warm disk-cache **0 Node processes**, 0 orphans on `SIGTERM`/`SIGKILL`) |
| Native Vue 3 SFC E2E ([`test/vue.test.mjs`](test/vue.test.mjs)) | **6 / 6** checks (`<template>` state-preserving HMR, `<style scoped>` & `<style scoped lang="scss">` HMR, error overlay recovery, warm disk-cache **0 Node processes**, 0 orphans on `SIGTERM`/`SIGKILL`) |
| Native Svelte 5 E2E ([`test/svelte.test.mjs`](test/svelte.test.mjs)) | **7 / 7** checks (100% `resolveConfig` parity, Svelte 5 runes/TS/scoped CSS/SCSS/`.svelte.ts`, live HMR, error overlay recovery, `server.fs.strict` traversal block, warm disk-cache **0 Node processes**, 0 orphans on `SIGTERM`/`SIGKILL`) |
| Vite's playground suite via `vite` CLI ([`test/conformance/run.mjs --native`](test/conformance/run.mjs)) | **1,280 / 1,281** counted tests pass (**21 specs native: 74/75***, incl. `wasm` 15/15, `multiple-entrypoints`, `tsconfig-json`; 53 Node: 1,038/1,038; 22 embedded-server: 168/168) |
| Differential module transform parity ([`test/transform/run.mjs --native`](test/transform/run.mjs)) | **711 / 711** native + **1 / 1** Node handover = **712 / 712** identical to Vite (25 Node-only config/API cases not asked) |
| Native HTTP/WS/HMR contract ([`native/fixtures/contract.mjs`](native/fixtures/contract.mjs)) | **800 / 809** steps byte-identical across all 15 recorded scenarios (`9` diffs: PostCSS vs Lightning CSS formatting/hash/error prefix and 2 error-frame line offsets) |
| Native `vite build` & `vite preview` E2E ([`test/build-preview.test.mjs`](test/build-preview.test.mjs)) | **3 / 3** checks (0-Node React+TS build+preview in Chromium, custom `base`/`outDir`, quiet Node fallback) |
| Native Sass/SCSS E2E ([`test/sass.test.mjs`](test/sass.test.mjs)) | **5 / 5** checks (`.scss`/`.sass`/`.module.scss`/`_partial` HMR, error overlay recovery, recursive mixin 500, 0 Node processes) |
| Tailwind CSS v4 E2E & worker lifecycle ([`test/tailwind.test.mjs`](test/tailwind.test.mjs)) | **5 / 5** checks (cold boot + live HMR, error overlay & recovery, graceful exit 0 orphans, warm disk-cache 0 Node processes, SIGKILL 0 orphans) |
| TanStack Start route-tree parity ([`test/tanstack/routes-parity.mjs`](test/tanstack/routes-parity.mjs)) | **PASS** (19 / 19 routes 100% parity with `@tanstack/router-generator` + strict `tsc --noEmit` clean) |
| TanStack Start differential oracle ([`test/tanstack/oracle.mjs`](test/tanstack/oracle.mjs)) | **PASS** (native HTTP/SSR/API/DOM/hydration/nav/RPC/HMR parity, 0 console/hydration errors, 0 secret leaks across 524 responses + 8 probes + 514 inline sourcemaps, 0 worker ports, 0 orphans on SIGTERM/SIGKILL) |
| Multi-folder & real-world browser projects ([`test/projects.test.mjs`](test/projects.test.mjs)) | **8 / 8** projects in **36** states (6 native: npm/pnpm workspaces, Tailwind `@tailwindcss/vite`, workspace CSS modules, live JS config & `.env`; 2 Node for PostCSS) |
| Static config decision & fuzzing ([`test/decision.test.mjs`](test/decision.test.mjs)) | **223 / 223** shapes (99 native, 124 Node) + **400** generated configs (364 matched Vite, 36 refused) |
| `@vitejs/plugin-react` build matrix ([`test/react.test.mjs`](test/react.test.mjs)) | **15 / 15** checks (13 builds 6.0.0–6.4.0 native + 2 modified-runtime fallbacks) |
| Security parity ([`test/security.test.mjs`](test/security.test.mjs)) | **14 / 14** checks match Vite (**11 native** incl. `server.fs.deny` globs, 1 Node handover, 2 Node API) |
| Vite's Node unit tests + Blood WASM specs ([`test/unit.mjs`](test/unit.mjs)) | **89 / 89** files, **1,408** passed (7 skipped) |
| Package install, overrides, exports, types & CLI ([`test/package.test.mjs`](test/package.test.mjs)) | **28 / 28** checks passed |
| Scripts & release integrity ([`test/scripts.test.mjs`](test/scripts.test.mjs)) | **7 / 7** checks passed |
| Cloudflare Workers `workerd` suite ([`test/worker.test.mjs`](test/worker.test.mjs)) | **6 / 6** checks passed |

\* The single failure in `conformance --native` is `assets-sanitize`, which fails identically with real Vite's CLI because the suite sets `fs.strict` on `.env`.

## Work on it

You need Node 22.15 or newer, git, [Blood](https://github.com/anomalyco/blood) 0.0.19, clang, and (for rebuilding the native Rust tools library) Rust/cmake. The WASM build downloads its compiler and linker once (550 MB unpacked) so the same source produces identical bytes on every machine.

```sh
node scripts/build.mjs                # builds native binary + packages/blood-vite
node scripts/build.mjs --native       # rebuilds only the native binary for this system

cd native/rust/blood && blood test
cd native && blood check && blood lint && blood test
node test/decision.test.mjs
node test/security.test.mjs
node test/preact.test.mjs
node test/solid.test.mjs
node test/vue.test.mjs
node test/svelte.test.mjs
node test/sass.test.mjs
node test/tailwind.test.mjs
node test/build-preview.test.mjs
node test/tanstack/routes-parity.mjs
node test/tanstack/oracle.mjs
node test/projects.test.mjs
node test/templates/run.mjs
node test/transform/run.mjs --native
node test/conformance/run.mjs --native
node test/react.test.mjs
node test/unit.mjs
node test/package.test.mjs
node test/scripts.test.mjs
node test/worker.test.mjs
```

Benchmarks:

```sh
node scripts/bench-frameworks.mjs --rounds 15
node scripts/bench.mjs --rounds 15
node scripts/bench-build.mjs --rounds 5
node test/tanstack/oracle.mjs --bench --rounds 5
node scripts/bench-scale.mjs --rounds 5 --sizes 5,250,1000
```

Repository layout:

```
native/server/          the native Blood CLI, dev server, builder, preview server, framework & TanStack Start support
native/rust/            static C-ABI library wrapping Rolldown 1.5.1, Oxc, oxc_resolver, Lightning CSS, and grass_compiler
native/package/         launcher, native probe, and lazy workers (css-worker.mjs, solid-worker.mjs, vue-worker.mjs, svelte-worker.mjs, tanstack-ssr-worker.mjs)
native/fixtures/        recorded Vite 8.4.5 HTTP/WS/HMR contract suite
engine/upstream.json    the Vite release this is built from
engine/patches/         patches to Vite's files for the Node/WASM fallback engine
engine/src/             TypeScript glue calling engine.wasm
engine/blood/           Blood WASM modules (HMR propagation, import analysis)
packages/blood-vite/    the main npm package (built outputs are not tracked)
packages/blood-vite-*/  per-platform native binary packages
packages/blood-vite-worker/   Cloudflare Workers engine
```

### Release

`node scripts/release.mjs stage <dir>` builds the package, copies the CI-built native binaries (`darwin-arm64`, `linux-x64`, `linux-arm64`), and stages them. Commit, merge to `main` and tag that commit with `v` and the version. The release workflow builds the source again, on Linux and on macOS, checks that the commit holds the same files byte for byte, `engine.wasm` included, runs all suites on it and asks the npm broker to publish. Then `node scripts/release.mjs unstage` and commit.

## License

[MIT](LICENSE). Vite is MIT licensed too, copyright VoidZero Inc. and Vite contributors: see [`engine/LICENSE-vite`](engine/LICENSE-vite) and [`NOTICE.md`](packages/blood-vite/NOTICE.md).
