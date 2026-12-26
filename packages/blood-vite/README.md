<img src="https://raw.githubusercontent.com/bona-sh/blood-vite/main/assets/hero-light.png" width="1280" alt="blood-vite: Vite, moving to Blood one module at a time. Experimental, work in progress.">

> **Experimental and a work in progress. Do not use this for real projects yet.** It is an unofficial fork, not made or supported by the Vite team.

**blood-vite** is a drop-in fork of [Vite](https://github.com/vitejs/vite) 8.4.5 built with [Blood](https://github.com/anomalyco/blood). Supported dev, production build, and preview workflows (`vite` / `vite dev`, `vite build`, `vite preview`) run directly on a native Blood binary (`blood-vite-<platform>-<arch>`) linking Rolldown 1.5.1, Oxc, `oxc_resolver`, Lightning CSS, and `grass_compiler`:

- **Dev server — all 7/7 official `create-vite` TypeScript templates natively**: pure 0-Node `vanilla-ts`, `react-ts` (React Fast Refresh), `lit-ts` (TypeScript decorators), and `preact-ts` (`@preact/preset-vite` + Prefresh), plus disk-cached lazy-worker `solid-ts` (`@solidjs/vite-plugin` v3 & `vite-plugin-solid` v2), `vue-ts` (`@vitejs/plugin-vue`), and `svelte-ts` (`@sveltejs/vite-plugin-svelte`) with **0 Node processes on warm boot** (when launched directly; pnpm and Node < 22.15 keep a thin launcher).
- **Production build & preview — 3/7 templates natively**: zero-Node `vite build` + `vite preview` for `vanilla-ts`, `react-ts`, and `lit-ts`.
- **Built-in features**: native Sass/SCSS (`.scss`, `.sass`, `.module.scss`, `_partial` HMR), `resolve.tsconfigPaths` / `vite-tsconfig-paths`, `.wasm` imports, CSS Modules, JSON, `import.meta.glob`, Web Workers, `server.proxy`, `server.fs.deny` globs, disk-cached Tailwind CSS v4 (`@tailwindcss/vite`), and TanStack Start (`@tanstack/react-start`) with native route-tree generation, Oxc `createServerFn` client stripping, and a zero-port persistent SSR/RPC worker.
- **Transparent Node fallback**: unsupported features and commands (`vite optimize`, framework-plugin production builds for Preact/Solid/Vue/Svelte, library/SSR builds, custom plugin options, multiple framework plugins in one config, custom Svelte preprocessors, Less/Stylus/PostCSS configs, custom JS plugins) hand over transparently to Vite 8.4.5 on Node (with Blood WASM modules for HMR propagation and import analysis).

Put it in the place of `vite`, so that plugins that import `vite` get the same copy:

```json
{
  "devDependencies": {
    "vite": "npm:blood-vite@8.4.501"
  }
}
```

A package that depends on Vite itself, as Astro and Nuxt do, may still get the real one. So that everything gets blood-vite, set the same value for `vite` under `overrides` (npm and Bun: in `package.json`, pnpm: in `pnpm-workspace.yaml`) or `resolutions` (Yarn). [More about that](https://github.com/bona-sh/blood-vite#install).

Config, plugins and commands stay the same, see [Vite's documentation](https://vite.dev). Set `BLOOD_VITE_ENGINE=node` to bypass the native dev server. To try it on a folder without installing it: `npx blood-vite`.

The version number is Vite's with two digits added. The `version` that plugins see is `8.4.5`.

Verified capabilities, caveats, benchmarks, and test suites: https://github.com/bona-sh/blood-vite

Report problems [there](https://github.com/bona-sh/blood-vite/issues), not to Vite. Licenses: [`LICENSE`](LICENSE), [`LICENSE-vite.md`](LICENSE-vite.md) and [`NOTICE.md`](NOTICE.md).
