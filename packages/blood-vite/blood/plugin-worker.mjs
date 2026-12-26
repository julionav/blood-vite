// On-demand persistent JS config & plugin hook worker for blood-vite's hybrid native dev server.
// Speaks newline-delimited JSON over stdin/stdout, opens zero TCP ports, and exits cleanly on stdin EOF.
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

// Keep stdout strictly for NDJSON protocol frames.
console.log = (...args) => console.error(...args);

// Built-in plugin names whose behavior blood-vite implements natively.
const REACT_NAMES = new Set([
  "vite:react-babel",
  "vite:react:refresh-wrapper",
  "vite:react:config-post",
  "vite:react-refresh-fbm",
  "vite:react-refresh",
  "vite:react-virtual-preamble",
]);
const TAILWIND_NAMES = new Set([
  "@tailwindcss/vite:scan",
  "@tailwindcss/vite:generate:serve",
  "@tailwindcss/vite:generate:build",
]);
const PREACT_NAMES = new Set([
  "vite:preact-jsx",
  "preact:config",
  "preact:devtools",
  "preact:transform-hook-names",
  "prefresh",
]);
const VUE_NAMES = new Set(["vite:vue"]);
const SVELTE_NAMES = new Set([
  "vite-plugin-svelte:config",
  "vite-plugin-svelte:load-custom",
  "vite-plugin-svelte:preprocess",
  "vite-plugin-svelte-inspector",
  "vite-plugin-svelte",
  "vite-plugin-svelte:setup-optimizer",
  "vite-plugin-svelte:load-compiled-css",
  "vite-plugin-svelte:compile",
  "vite-plugin-svelte:compile-module",
  "vite-plugin-svelte:hot-update",
]);
const SOLID_NAMES = new Set([
  "solid",
  "solid:boundary-modules",
  "solid:diagnostics",
  "solid:performance-tracks",
]);
const TSCONFIG_PATHS_NAMES = new Set(["vite-tsconfig-paths"]);

// Keys allowed on a custom dev plugin bridged by this worker.
// Build-only Rollup/Rolldown hooks never run during `vite` dev, so they are safe to ignore.
const ALLOWED_PLUGIN_KEYS = new Set([
  "name",
  "enforce",
  "apply",
  "resolveId",
  "load",
  "transform",
  "transformIndexHtml",
  // Build-only Rollup/Rolldown hooks (unused in dev)
  "buildEnd",
  "moduleParsed",
  "outputOptions",
  "renderStart",
  "renderError",
  "renderChunk",
  "augmentChunkHash",
  "banner",
  "footer",
  "intro",
  "outro",
  "generateBundle",
  "writeBundle",
  "closeBundle",
  "renderDynamicImport",
  "resolveFileUrl",
  "resolveImportMeta",
  "onLog",
]);

const ALLOWED_TOP_KEYS = new Set([
  "root",
  "base",
  "mode",
  "define",
  "publicDir",
  "cacheDir",
  "envDir",
  "envPrefix",
  "appType",
  "clearScreen",
  "logLevel",
  "plugins",
  "resolve",
  "server",
  "input",
  "optimizeDeps",
  "build",
  "preview",
  "test",
]);

let viteMod = null;
async function loadVite(packageDir) {
  if (viteMod) return viteMod;
  const entry = path.join(packageDir, "dist/node/index.js");
  viteMod = await import(pathToFileURL(entry).href);
  return viteMod;
}

async function flattenPlugins(input, out = []) {
  const resolved = await input;
  if (!resolved) return out;
  if (Array.isArray(resolved)) {
    for (const item of resolved) await flattenPlugins(item, out);
  } else if (typeof resolved === "object") {
    out.push(resolved);
  }
  return out;
}

function isPlainNumberJson(v) {
  if (typeof v !== "number" || !Number.isFinite(v)) return false;
  if (Object.is(v, -0)) return false;
  return true;
}

function serializeDefineValue(v) {
  if (typeof v === "string") return v;
  if (v === undefined) return "undefined";
  if (v === null) return "null";
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number") {
    if (!isPlainNumberJson(v)) return null;
    return JSON.stringify(v);
  }
  if (Array.isArray(v)) {
    const parts = [];
    for (const item of v) {
      if (typeof item === "string") parts.push(JSON.stringify(item));
      else {
        const s = serializeDefineJson(item);
        if (s === null) return null;
        parts.push(s);
      }
    }
    return `[${parts.join(",")}]`;
  }
  if (typeof v === "object") return serializeDefineJson(v);
  return null;
}

function serializeDefineJson(v) {
  if (v === null) return "null";
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "string") return JSON.stringify(v);
  if (typeof v === "number") return isPlainNumberJson(v) ? JSON.stringify(v) : null;
  if (Array.isArray(v)) {
    const parts = [];
    for (const item of v) {
      const s = serializeDefineJson(item);
      if (s === null) return null;
      parts.push(s);
    }
    return `[${parts.join(",")}]`;
  }
  if (typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype) {
    const parts = [];
    for (const [k, val] of Object.entries(v)) {
      if (val === undefined) continue;
      if (/^\d/.test(k)) return null;
      const s = serializeDefineJson(val);
      if (s === null) return null;
      parts.push(`${JSON.stringify(k)}:${s}`);
    }
    return `{${parts.join(",")}}`;
  }
  return null;
}

function extractEntries(val, name, baseName) {
  if (val === undefined || val === null) return { ok: true, list: [] };
  if (typeof val === "string") return { ok: true, list: val ? [val] : [] };
  if (Array.isArray(val)) {
    if (val.length === 0) return { ok: false, why: `\`${name}\` in ${baseName}` };
    for (const item of val) {
      if (typeof item !== "string") return { ok: false, why: `\`${name}\` in ${baseName}` };
    }
    return { ok: true, list: [...val] };
  }
  if (typeof val === "object") {
    const vals = Object.values(val);
    if (vals.length === 0) return { ok: false, why: `\`${name}\` in ${baseName}` };
    for (const item of vals) {
      if (typeof item !== "string") return { ok: false, why: `\`${name}\` in ${baseName}` };
    }
    return { ok: true, list: [...vals] };
  }
  return { ok: false, why: `\`${name}\` in ${baseName}` };
}

function harmlessOutput(v) {
  if (v === undefined || v === null) return true;
  if (Array.isArray(v)) {
    return v.every((one) => one && typeof one === "object" && !Array.isArray(one) && harmlessOutput(one));
  }
  if (typeof v === "object") {
    return v.dir === undefined;
  }
  return false;
}

function normalizeHook(hook) {
  if (!hook) return null;
  if (typeof hook === "function") return { handler: hook, order: undefined, filter: undefined };
  if (typeof hook === "object" && typeof hook.handler === "function") {
    return { handler: hook.handler, order: hook.order ?? hook.enforce, filter: hook.filter };
  }
  return "invalid";
}

function compileMatcher(spec) {
  if (spec === undefined || spec === null) return null;
  const list = Array.isArray(spec) ? spec : [spec];
  return (value) => {
    for (const item of list) {
      if (typeof item === "string") {
        if (value.includes(item)) return true;
      } else if (item instanceof RegExp) {
        item.lastIndex = 0;
        if (item.test(value)) return true;
      }
    }
    return false;
  };
}

function matchesFilter(filter, value) {
  if (!filter) return true;
  if (typeof filter === "string" || filter instanceof RegExp || Array.isArray(filter)) {
    const m = compileMatcher(filter);
    return m ? m(value) : true;
  }
  if (typeof filter === "object") {
    if (filter.exclude !== undefined) {
      const ex = compileMatcher(filter.exclude);
      if (ex && ex(value)) return false;
    }
    if (filter.include !== undefined) {
      const inc = compileMatcher(filter.include);
      if (inc && !inc(value)) return false;
    }
    return true;
  }
  return true;
}

function extractStringIncludes(spec) {
  if (typeof spec === "string") return spec ? [spec] : null;
  if (Array.isArray(spec) && spec.length > 0 && spec.every((x) => typeof x === "string" && x)) return [...spec];
  if (spec && typeof spec === "object" && !Array.isArray(spec) && !(spec instanceof RegExp) && spec.include !== undefined) {
    return extractStringIncludes(spec.include);
  }
  return null;
}

function collectStageFilters(hooks, field) {
  if (hooks.length === 0) return [];
  const all = [];
  for (const h of hooks) {
    const inc = h.filter ? extractStringIncludes(h.filter[field]) : null;
    if (!inc) return [];
    for (const s of inc) {
      if (!all.includes(s)) all.push(s);
    }
  }
  return all;
}

function checkHookFilter(filter, id, code) {
  if (!filter) return true;
  if (filter.id !== undefined && !matchesFilter(filter.id, id)) return false;
  if (code !== undefined && filter.code !== undefined && !matchesFilter(filter.code, code)) return false;
  return true;
}

// Active plugin hook state kept in memory between requests.
let activeState = {
  resolveId: [],
  load: [],
  transformPre: [],
  transformNormal: [],
  transformPost: [],
  htmlPre: [],
  htmlNormal: [],
  htmlPost: [],
};

function makePluginContext(pluginName) {
  return {
    meta: { watchMode: true },
    warn(msg) {
      const text = typeof msg === "string" ? msg : msg?.message ?? String(msg);
      console.error(`[blood-vite] (${pluginName}) warning: ${text}`);
    },
    error(msg) {
      const err = typeof msg === "string" ? new Error(msg) : msg instanceof Error ? msg : new Error(msg?.message ?? String(msg));
      err.plugin = pluginName;
      throw err;
    },
  };
}

async function verifyNativeReact(reactPlugins, mode) {
  const babel = reactPlugins.find((p) => p.name === "vite:react-babel");
  const refresh = reactPlugins.find((p) => p.name === "vite:react-refresh");
  if (!refresh) return false;
  // Default @vitejs/plugin-react@6 has no transform hook on vite:react-babel.
  // Passing `babel`, `compiler`, `include`, `exclude`, or `jsxImportSource` alters this.
  if (babel) {
    if (babel.transform) return false;
    if (typeof babel.config === "function") {
      try {
        const res = await babel.config({}, { command: "serve", mode });
        if (res?.oxc?.jsx?.runtime && res.oxc.jsx.runtime !== "automatic") return false;
        if (res?.oxc?.jsx?.importSource) return false;
      } catch {
        return false;
      }
    }
  }
  // Check transformIndexHtml didn't customize reactRefreshHost.
  if (typeof refresh.transformIndexHtml === "function") {
    try {
      const tags = refresh.transformIndexHtml("", { path: "/index.html", filename: "/index.html" });
      if (Array.isArray(tags) && tags.some((t) => typeof t?.children === "string" && t.children.includes("http"))) {
        return false;
      }
    } catch {}
  }
  return true;
}

function snapshotEnv() {
  const copy = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k === "BLOOD_VITE_LOOKED") continue;
    copy[k] = v;
  }
  return JSON.stringify(copy);
}

async function handleLoadConfig(req) {
  const { configFile, root, mode = "development", packageDir, bundledConfig, bundledDeps } = req;
  const baseName = path.basename(configFile);

  if (!process.env.NODE_ENV) process.env.NODE_ENV = "development";
  let loaded = null;
  let fastRaw = null;
  let envBefore = snapshotEnv();
  if (bundledConfig && fs.existsSync(bundledConfig)) {
    try {
      const mod = await import(`${pathToFileURL(bundledConfig).href}?t=${Date.now()}`);
      fastRaw = mod.default;
      const resolved = typeof fastRaw === "function" ? await fastRaw({ command: "serve", mode }) : await fastRaw;
      if (resolved && typeof resolved === "object" && !Array.isArray(resolved)) {
        const p = Object.getPrototypeOf(resolved);
        if (p === Object.prototype || p === null) {
          loaded = {
            path: configFile,
            config: resolved,
            dependencies: Array.isArray(bundledDeps) && bundledDeps.length > 0 ? bundledDeps : [configFile],
          };
        }
      }
    } catch {
      loaded = null;
      fastRaw = null;
    }
  }
  if (!loaded) {
    const vite = await loadVite(packageDir);
    envBefore = snapshotEnv();
    try {
      loaded = await vite.loadConfigFromFile({ command: "serve", mode }, configFile, root, "silent");
    } catch (err) {
      return {
        ok: false,
        broken: String(err?.stack ?? err?.message ?? err),
        why: "",
      };
    }
  }
  if (snapshotEnv() !== envBefore) {
    return { ok: false, why: "" };
  }
  if (!loaded || !loaded.config || typeof loaded.config !== "object" || Array.isArray(loaded.config)) {
    return { ok: false, why: `something that is no object in ${baseName}` };
  }
  const proto = Object.getPrototypeOf(loaded.config);
  if (proto !== Object.prototype && proto !== null) {
    return { ok: false, why: "" };
  }

  let rawConfig = loaded.config;
  let effectiveMode = mode;
  // Mirror Blood's static loader: if config sets `mode` without CLI `--mode`, Vite uses it.
  if (req.cliMode === "" && typeof rawConfig.mode === "string" && rawConfig.mode && rawConfig.mode !== mode) {
    effectiveMode = rawConfig.mode;
    try {
      if (typeof fastRaw === "function") {
        const reloaded = await fastRaw({ command: "serve", mode: "development" });
        if (reloaded && typeof reloaded === "object") rawConfig = reloaded;
      } else if (!fastRaw) {
        const vite = await loadVite(packageDir);
        const reloaded = await vite.loadConfigFromFile({ command: "serve", mode: "development" }, configFile, root, "silent");
        if (reloaded?.config && typeof reloaded.config === "object") rawConfig = reloaded.config;
      }
    } catch {}
  }

  for (const key of Object.keys(rawConfig)) {
    if (rawConfig[key] === undefined) continue;
    if (!ALLOWED_TOP_KEYS.has(key)) {
      return { ok: false, why: `\`${key}\` in ${baseName}` };
    }
  }

  // Flatten and classify plugins.
  const flatPlugins = await flattenPlugins(rawConfig.plugins);
  const reactPlugins = [];
  const tailwindPlugins = [];
  const preactPlugins = [];
  const vuePlugins = [];
  const sveltePlugins = [];
  const solidPlugins = [];
  const tsconfigPathsPlugins = [];
  const customPlugins = [];

  for (const p of flatPlugins) {
    if (!p || typeof p !== "object") continue;
    if (p.apply === "build") continue;
    if (typeof p.apply === "function") {
      let active = false;
      try {
        active = !!p.apply(rawConfig, { command: "serve", mode: effectiveMode });
      } catch {
        return { ok: false, why: `plugin \`${p.name ?? "unnamed"}\` apply() in ${baseName}` };
      }
      if (!active) continue;
    }
    const name = typeof p.name === "string" ? p.name : "";
    if (REACT_NAMES.has(name)) { reactPlugins.push(p); continue; }
    if (TAILWIND_NAMES.has(name)) { tailwindPlugins.push(p); continue; }
    if (PREACT_NAMES.has(name)) { preactPlugins.push(p); continue; }
    if (VUE_NAMES.has(name)) { vuePlugins.push(p); continue; }
    if (SVELTE_NAMES.has(name)) { sveltePlugins.push(p); continue; }
    if (SOLID_NAMES.has(name)) { solidPlugins.push(p); continue; }
    if (TSCONFIG_PATHS_NAMES.has(name)) { tsconfigPathsPlugins.push(p); continue; }
    customPlugins.push(p);
  }

  // Verify native plugin groups aren't customized with unsupported options.
  const nativePlugins = {
    react: false,
    tailwind: false,
    preact: false,
    vue: false,
    svelte: false,
    solid: false,
    solidKind: "",
    tsconfigPaths: false,
  };

  if (reactPlugins.length > 0) {
    const refreshCount = reactPlugins.filter((p) => p.name === "vite:react-refresh").length;
    if (refreshCount > 1) return { ok: false, why: `the plugin \`@vitejs/plugin-react\` twice in ${baseName}` };
    if (!(await verifyNativeReact(reactPlugins, effectiveMode))) {
      return { ok: false, why: `the plugin \`@vitejs/plugin-react\` with options in ${baseName}` };
    }
    nativePlugins.react = true;
  }
  if (tailwindPlugins.length > 0) {
    const scanCount = tailwindPlugins.filter((p) => p.name === "@tailwindcss/vite:scan").length;
    if (scanCount > 1) return { ok: false, why: `the plugin \`@tailwindcss/vite\` twice in ${baseName}` };
    nativePlugins.tailwind = true;
  }
  if (preactPlugins.length > 0) {
    // Only accept default preact() when exact count matches single preset invocation.
    const jsxCount = preactPlugins.filter((p) => p.name === "vite:preact-jsx").length;
    if (jsxCount !== 1) return { ok: false, why: `the plugin \`@preact/preset-vite\` in ${baseName}` };
    nativePlugins.preact = true;
  }
  if (vuePlugins.length > 0) {
    if (vuePlugins.length > 1) return { ok: false, why: `the plugin \`@vitejs/plugin-vue\` twice in ${baseName}` };
    nativePlugins.vue = true;
  }
  if (sveltePlugins.length > 0) {
    const mainCount = sveltePlugins.filter((p) => p.name === "vite-plugin-svelte").length;
    if (mainCount !== 1) return { ok: false, why: `the plugin \`@sveltejs/vite-plugin-svelte\` in ${baseName}` };
    nativePlugins.svelte = true;
  }
  if (solidPlugins.length > 0) {
    const mainCount = solidPlugins.filter((p) => p.name === "solid").length;
    if (mainCount !== 1) return { ok: false, why: `the plugin \`solid\` in ${baseName}` };
    nativePlugins.solid = true;
    nativePlugins.solidKind = solidPlugins.some((p) => p.name === "solid:boundary-modules") ? "v3" : "v2";
  }
  if (tsconfigPathsPlugins.length > 0) {
    if (tsconfigPathsPlugins.length > 1) return { ok: false, why: `the plugin \`vite-tsconfig-paths\` twice in ${baseName}` };
    nativePlugins.tsconfigPaths = true;
  }

  // Mutual exclusion across framework plugins.
  const activeFrameworks = [
    nativePlugins.react && "@vitejs/plugin-react",
    nativePlugins.preact && "@preact/preset-vite",
    nativePlugins.vue && "@vitejs/plugin-vue",
    nativePlugins.svelte && "@sveltejs/vite-plugin-svelte",
    nativePlugins.solid && (nativePlugins.solidKind === "v3" ? "@solidjs/vite-plugin" : "vite-plugin-solid"),
  ].filter(Boolean);
  if (activeFrameworks.length > 1) {
    return { ok: false, why: `the plugin \`${activeFrameworks[1]}\` with \`${activeFrameworks[0]}\` in ${baseName}` };
  }

  // Validate custom dev plugins and sort hooks by enforce/order.
  const preCustom = [];
  const normalCustom = [];
  const postCustom = [];
  const customNames = [];
  for (let i = 0; i < customPlugins.length; i++) {
    const p = customPlugins[i];
    const pname = typeof p.name === "string" && p.name ? p.name : `custom-plugin-${i}`;
    for (const key of Object.keys(p)) {
      if (p[key] === undefined) continue;
      if (!ALLOWED_PLUGIN_KEYS.has(key)) {
        return { ok: false, why: `the plugin \`${pname}\` (\`${key}\`) in ${baseName}` };
      }
    }
    for (const hName of ["resolveId", "load", "transform", "transformIndexHtml"]) {
      if (p[hName] !== undefined && normalizeHook(p[hName]) === "invalid") {
        return { ok: false, why: `the plugin \`${pname}\` (\`${hName}\`) in ${baseName}` };
      }
    }
    customNames.push(pname);
    if (p.enforce === "pre") preCustom.push({ name: pname, plugin: p });
    else if (p.enforce === "post") postCustom.push({ name: pname, plugin: p });
    else normalCustom.push({ name: pname, plugin: p });
  }

  const orderedCustom = [...preCustom, ...normalCustom, ...postCustom];
  const nextState = {
    resolveId: [],
    load: [],
    transformPre: [],
    transformNormal: [],
    transformPost: [],
    htmlPre: [],
    htmlNormal: [],
    htmlPost: [],
  };

  for (const { name, plugin } of orderedCustom) {
    if (plugin.resolveId) {
      const h = normalizeHook(plugin.resolveId);
      nextState.resolveId.push({ name, ...h });
    }
    if (plugin.load) {
      const h = normalizeHook(plugin.load);
      nextState.load.push({ name, ...h });
    }
    if (plugin.transform) {
      const h = normalizeHook(plugin.transform);
      const bucket = h.order === "pre" || (!h.order && plugin.enforce === "pre")
        ? nextState.transformPre
        : h.order === "post" || (!h.order && plugin.enforce === "post")
          ? nextState.transformPost
          : nextState.transformNormal;
      bucket.push({ name, ...h });
    }
    if (plugin.transformIndexHtml) {
      const h = normalizeHook(plugin.transformIndexHtml);
      const order = h.order ?? plugin.enforce ?? "normal";
      if (order === "pre") nextState.htmlPre.push({ name, ...h });
      else if (order === "post") nextState.htmlPost.push({ name, ...h });
      else nextState.htmlNormal.push({ name, ...h });
    }
  }

  // Validate and serialize all supported config fields (matching Blood's static validator).
  const cfg = {};

  if (rawConfig.root !== undefined) {
    if (typeof rawConfig.root !== "string") return { ok: false, why: `\`root\` in ${baseName}` };
    cfg.root = rawConfig.root;
  }
  if (rawConfig.base !== undefined) {
    if (typeof rawConfig.base !== "string") return { ok: false, why: `\`base\` in ${baseName}` };
    cfg.base = rawConfig.base;
  }
  if (rawConfig.mode !== undefined) {
    if (typeof rawConfig.mode !== "string") return { ok: false, why: `\`mode\` in ${baseName}` };
    cfg.mode = rawConfig.mode;
  }
  if (rawConfig.publicDir !== undefined) {
    if (rawConfig.publicDir === false || rawConfig.publicDir === "") cfg.publicDir = false;
    else if (typeof rawConfig.publicDir === "string") cfg.publicDir = rawConfig.publicDir;
    else return { ok: false, why: `\`publicDir\` in ${baseName}` };
  }
  if (rawConfig.cacheDir !== undefined) {
    if (typeof rawConfig.cacheDir !== "string") return { ok: false, why: `\`cacheDir\` in ${baseName}` };
    cfg.cacheDir = rawConfig.cacheDir;
  }
  if (rawConfig.envDir !== undefined) {
    if (typeof rawConfig.envDir !== "string") return { ok: false, why: `\`envDir\` in ${baseName}` };
    cfg.envDir = rawConfig.envDir;
  }
  if (rawConfig.envPrefix !== undefined) {
    const list = Array.isArray(rawConfig.envPrefix) ? rawConfig.envPrefix : [rawConfig.envPrefix];
    for (const p of list) {
      if (typeof p !== "string" || !p || p.includes(" ") || p.includes("\t")) {
        return { ok: false, why: `\`envPrefix\` in ${baseName}` };
      }
    }
    cfg.envPrefix = list;
  }
  if (rawConfig.appType !== undefined && rawConfig.appType !== "spa") {
    return { ok: false, why: `\`appType\` in ${baseName}` };
  }
  if (rawConfig.clearScreen !== undefined) {
    if (typeof rawConfig.clearScreen !== "boolean") return { ok: false, why: `\`clearScreen\` in ${baseName}` };
    cfg.clearScreen = rawConfig.clearScreen;
  }
  if (rawConfig.logLevel !== undefined) {
    if (!["info", "warn", "error", "silent"].includes(rawConfig.logLevel)) {
      return { ok: false, why: `\`logLevel\` in ${baseName}` };
    }
    cfg.logLevel = rawConfig.logLevel;
  }
  if (rawConfig.define !== undefined) {
    if (!rawConfig.define || typeof rawConfig.define !== "object" || Array.isArray(rawConfig.define)) {
      return { ok: false, why: `\`define\` in ${baseName}` };
    }
    const def = {};
    for (const [k, v] of Object.entries(rawConfig.define)) {
      if (/^\d/.test(k)) return { ok: false, why: `\`define.${k}\` in ${baseName}` };
      const s = serializeDefineValue(v);
      if (s === null) return { ok: false, why: `\`define.${k}\` in ${baseName}` };
      def[k] = s;
    }
    cfg.define = def;
  }
  if (rawConfig.resolve !== undefined) {
    if (!rawConfig.resolve || typeof rawConfig.resolve !== "object" || Array.isArray(rawConfig.resolve)) {
      return { ok: false, why: `\`resolve\` in ${baseName}` };
    }
    const r = rawConfig.resolve;
    for (const k of Object.keys(r)) {
      if (r[k] === undefined) continue;
      if (!["alias", "dedupe", "tsconfigPaths"].includes(k)) {
        return { ok: false, why: `\`resolve.${k}\` in ${baseName}` };
      }
    }
    if (r.alias !== undefined) {
      const aliases = [];
      if (Array.isArray(r.alias)) {
        for (const one of r.alias) {
          if (!one || typeof one !== "object") return { ok: false, why: `\`resolve.alias\` in ${baseName}` };
          for (const k of Object.keys(one)) {
            if (k !== "find" && k !== "replacement") return { ok: false, why: `\`resolve.alias\` in ${baseName}` };
          }
          if (typeof one.find !== "string" || !one.find || typeof one.replacement !== "string") {
            return { ok: false, why: `\`resolve.alias\` in ${baseName}` };
          }
          if (one.find.startsWith("#") || /[()[\]{}]/.test(one.find) || /[()[\]{}]/.test(one.replacement)) {
            return { ok: false, why: `\`resolve.alias\` in ${baseName}` };
          }
          aliases.push([one.find, one.replacement]);
        }
      } else if (r.alias && typeof r.alias === "object") {
        for (const [find, to] of Object.entries(r.alias)) {
          if (!find || typeof to !== "string") return { ok: false, why: `\`resolve.alias\` in ${baseName}` };
          if (find.startsWith("#") || /[()[\]{}]/.test(find) || /[()[\]{}]/.test(to)) {
            return { ok: false, why: `\`resolve.alias\` in ${baseName}` };
          }
          aliases.push([find, to]);
        }
      } else {
        return { ok: false, why: `\`resolve.alias\` in ${baseName}` };
      }
      cfg.alias = aliases;
    }
    if (r.dedupe !== undefined) {
      if (!Array.isArray(r.dedupe) || r.dedupe.some((d) => typeof d !== "string" || !d)) {
        return { ok: false, why: `\`resolve.dedupe\` in ${baseName}` };
      }
      cfg.dedupe = [...new Set(r.dedupe)];
    }
    if (r.tsconfigPaths !== undefined) {
      if (typeof r.tsconfigPaths !== "boolean") return { ok: false, why: `\`resolve.tsconfigPaths\` in ${baseName}` };
      cfg.tsconfigPaths = r.tsconfigPaths;
    }
  }
  if (rawConfig.optimizeDeps !== undefined) {
    if (!rawConfig.optimizeDeps || typeof rawConfig.optimizeDeps !== "object" || Array.isArray(rawConfig.optimizeDeps)) {
      return { ok: false, why: `\`optimizeDeps\` in ${baseName}` };
    }
    for (const [k, v] of Object.entries(rawConfig.optimizeDeps)) {
      if (v === undefined) continue;
      if (k === "include" || k === "exclude") {
        if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || !x || x.includes(">"))) {
          return { ok: false, why: `\`optimizeDeps.${k}\` in ${baseName}` };
        }
        cfg[k === "include" ? "optimizeInclude" : "optimizeExclude"] = [...v];
      } else {
        return { ok: false, why: `\`optimizeDeps.${k}\` in ${baseName}` };
      }
    }
  }
  if (rawConfig.input !== undefined) {
    const res = extractEntries(rawConfig.input, "input", baseName);
    if (!res.ok) return res;
    cfg.input = res.list;
    cfg.hasTopInput = true;
  }
  if (rawConfig.build !== undefined) {
    if (!rawConfig.build || typeof rawConfig.build !== "object" || Array.isArray(rawConfig.build)) {
      return { ok: false, why: `\`build\` in ${baseName}` };
    }
    const b = rawConfig.build;
    if (b.assetsInlineLimit !== undefined) {
      if (typeof b.assetsInlineLimit !== "number" || !Number.isInteger(b.assetsInlineLimit) || b.assetsInlineLimit < 0) {
        return { ok: false, why: `\`build.assetsInlineLimit\` in ${baseName}` };
      }
      cfg.assetsInlineLimit = b.assetsInlineLimit;
    }
    if (b.outDir !== undefined) {
      if (typeof b.outDir !== "string") return { ok: false, why: `\`build.outDir\` in ${baseName}` };
      cfg.outDir = b.outDir;
    }
    const ro = b.rolldownOptions !== undefined && b.rolldownOptions !== null ? b.rolldownOptions : b.rollupOptions;
    if (ro !== undefined && ro !== null) {
      if (typeof ro !== "object" || Array.isArray(ro)) return { ok: false, why: `\`build.rolldownOptions\` in ${baseName}` };
      if (ro.input !== undefined && !cfg.hasTopInput) {
        const res = extractEntries(ro.input, "build.rolldownOptions.input", baseName);
        if (!res.ok) return res;
        cfg.input = res.list;
      }
      if (ro.output !== undefined && !harmlessOutput(ro.output)) {
        return { ok: false, why: `\`build.rolldownOptions.output\` in ${baseName}` };
      }
    }
  }
  if (rawConfig.server !== undefined) {
    if (!rawConfig.server || typeof rawConfig.server !== "object" || Array.isArray(rawConfig.server)) {
      return { ok: false, why: `\`server\` in ${baseName}` };
    }
    const s = rawConfig.server;
    const srv = {};
    for (const [k, v] of Object.entries(s)) {
      if (v === undefined) continue;
      if (k === "port") {
        if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > 65535) return { ok: false, why: `\`server.port\` in ${baseName}` };
        srv.port = v;
      } else if (k === "strictPort" || k === "cors" || k === "forwardConsole") {
        if (typeof v !== "boolean") return { ok: false, why: `\`server.${k}\` in ${baseName}` };
        srv[k] = v;
      } else if (k === "host") {
        if (typeof v !== "boolean" && (typeof v !== "string" || !v)) return { ok: false, why: `\`server.host\` in ${baseName}` };
        srv.host = v;
      } else if (k === "open") {
        if (v !== false) return { ok: false, why: `\`server.open\` in ${baseName}` };
      } else if (k === "allowedHosts") {
        if (v === true) srv.allowedHosts = true;
        else if (Array.isArray(v) && v.every((x) => typeof x === "string")) srv.allowedHosts = v;
        else return { ok: false, why: `\`server.allowedHosts\` in ${baseName}` };
      } else if (k === "headers") {
        if (!v || typeof v !== "object" || Array.isArray(v)) return { ok: false, why: `\`server.headers\` in ${baseName}` };
        const hdrs = {};
        for (const [hk, hv] of Object.entries(v)) {
          if (hv === undefined) continue;
          if (typeof hv !== "string") return { ok: false, why: `\`server.headers.${hk}\` in ${baseName}` };
          hdrs[hk] = hv;
        }
        srv.headers = hdrs;
      } else if (k === "warmup") {
        // Harmless in dev
      } else if (k === "hmr") {
        if (!v || typeof v !== "object" || Array.isArray(v)) return { ok: false, why: `\`server.hmr\` in ${baseName}` };
        for (const [hk, hv] of Object.entries(v)) {
          if (hk !== "overlay") return { ok: false, why: `\`server.hmr.${hk}\` in ${baseName}` };
          if (hv !== undefined) {
            if (typeof hv !== "boolean") return { ok: false, why: `\`server.hmr.overlay\` in ${baseName}` };
            srv.overlay = hv;
          }
        }
      } else if (k === "fs") {
        if (!v || typeof v !== "object" || Array.isArray(v)) return { ok: false, why: `\`server.fs\` in ${baseName}` };
        srv.fs = {};
        for (const [fk, fv] of Object.entries(v)) {
          if (fv === undefined) continue;
          if (fk === "strict") {
            if (typeof fv !== "boolean") return { ok: false, why: `\`server.fs.strict\` in ${baseName}` };
            srv.fs.strict = fv;
          } else if (fk === "allow") {
            if (!Array.isArray(fv) || fv.length === 0 || fv.some((x) => typeof x !== "string")) {
              return { ok: false, why: `\`server.fs.allow\` in ${baseName}` };
            }
            srv.fs.allow = fv;
          } else if (fk === "deny") {
            if (!Array.isArray(fv) || fv.some((x) => typeof x !== "string")) {
              return { ok: false, why: `\`server.fs.deny\` in ${baseName}` };
            }
            srv.fs.deny = fv;
          } else {
            return { ok: false, why: `\`server.fs.${fk}\` in ${baseName}` };
          }
        }
      } else if (k === "proxy") {
        if (v === null) continue;
        if (typeof v !== "object" || Array.isArray(v)) return { ok: false, why: `\`server.proxy\` in ${baseName}` };
        const proxies = [];
        for (const [ctx, pv] of Object.entries(v)) {
          if (pv === undefined || pv === null || pv === false) continue;
          if (typeof pv === "string") {
            proxies.push({ context: ctx, target: pv, shorthand: true });
          } else if (typeof pv === "object" && !Array.isArray(pv)) {
            const allowedProxy = new Set(["target", "changeOrigin", "ws", "headers", "secure", "prependPath", "ignorePath", "timeout", "proxyTimeout", "rewriteWsOrigin", "xfwd"]);
            for (const pk of Object.keys(pv)) {
              if (pv[pk] === undefined) continue;
              if (!allowedProxy.has(pk)) return { ok: false, why: `\`server.proxy.${pk}\` in ${baseName}` };
            }
            if (typeof pv.target !== "string" || !pv.target) return { ok: false, why: `\`server.proxy.target\` in ${baseName}` };
            proxies.push({ context: ctx, ...pv, shorthand: false });
          } else {
            return { ok: false, why: `\`server.proxy\` in ${baseName}` };
          }
        }
        srv.proxy = proxies;
      } else {
        return { ok: false, why: `\`server.${k}\` in ${baseName}` };
      }
    }
    cfg.server = srv;
  }

  activeState = nextState;
  const deps = Array.isArray(loaded.dependencies)
    ? loaded.dependencies.map((d) => (path.isAbsolute(d) ? d : path.resolve(root, d)))
    : [];

  return {
    ok: true,
    config: cfg,
    nativePlugins,
    customHooks: {
      names: customNames,
      resolveId: nextState.resolveId.length > 0,
      load: nextState.load.length > 0,
      transformPre: nextState.transformPre.length > 0,
      transformNormal: nextState.transformNormal.length > 0,
      transformPost: nextState.transformPost.length > 0,
      transformPreCodeFilters: collectStageFilters(nextState.transformPre, "code"),
      transformPreIdFilters: collectStageFilters(nextState.transformPre, "id"),
      transformNormalCodeFilters: collectStageFilters(nextState.transformNormal, "code"),
      transformNormalIdFilters: collectStageFilters(nextState.transformNormal, "id"),
      transformPostCodeFilters: collectStageFilters(nextState.transformPost, "code"),
      transformPostIdFilters: collectStageFilters(nextState.transformPost, "id"),
      htmlPre: nextState.htmlPre.length > 0,
      htmlPost: nextState.htmlNormal.length > 0 || nextState.htmlPost.length > 0,
    },
    dependencies: deps,
  };
}

// Vite-compatible HTML tag descriptor serialization & injection.
const VOID_TAGS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);

function serializeAttrs(attrs) {
  if (!attrs) return "";
  let out = "";
  for (const [k, v] of Object.entries(attrs)) {
    if (v === true) out += ` ${k}`;
    else if (v !== false && v !== undefined && v !== null) out += ` ${k}=${JSON.stringify(String(v))}`;
  }
  return out;
}

function serializeTag({ tag, attrs, children }, indent = "") {
  if (VOID_TAGS.has(tag)) return `<${tag}${serializeAttrs(attrs)}>`;
  const inner = Array.isArray(children)
    ? `\n${children.map((c) => `${indent}  ${serializeTag(c, `${indent}  `)}`).join("\n")}\n${indent}`
    : typeof children === "string"
      ? children
      : "";
  return `<${tag}${serializeAttrs(attrs)}>${inner}</${tag}>`;
}

function serializeTags(tags, indent) {
  return tags.map((t) => `${indent}${serializeTag(t, indent)}`).join("\n");
}

function injectToHead(html, tags, prepend = false) {
  if (!tags.length) return html;
  if (prepend) {
    const m = /([ \t]*)<head[^>]*>/i.exec(html);
    if (m) {
      const indent = m[1] + (m[1].startsWith("\t") ? "\t" : "  ");
      const at = m.index + m[0].length;
      return `${html.slice(0, at)}\n${serializeTags(tags, indent)}${html.slice(at)}`;
    }
  } else {
    const m = /([ \t]*)<\/head>/i.exec(html);
    if (m) {
      const indent = m[1] + (m[1].startsWith("\t") ? "\t" : "  ");
      return `${html.slice(0, m.index)}${serializeTags(tags, indent)}\n${html.slice(m.index)}`;
    }
  }
  const hm = /([ \t]*)<html[^>]*>/i.exec(html);
  if (hm) {
    const at = hm.index + hm[0].length;
    return `${html.slice(0, at)}\n${serializeTags(tags, hm[1])}${html.slice(at)}`;
  }
  return `${serializeTags(tags, "")}\n${html}`;
}

function injectToBody(html, tags, prepend = false) {
  if (!tags.length) return html;
  if (prepend) {
    const m = /([ \t]*)<body[^>]*>/i.exec(html);
    if (m) {
      const indent = m[1] + (m[1].startsWith("\t") ? "\t" : "  ");
      const at = m.index + m[0].length;
      return `${html.slice(0, at)}\n${serializeTags(tags, indent)}${html.slice(at)}`;
    }
  } else {
    const m = /([ \t]*)<\/body>/i.exec(html);
    if (m) {
      const indent = m[1] + (m[1].startsWith("\t") ? "\t" : "  ");
      return `${html.slice(0, m.index)}${serializeTags(tags, indent)}\n${html.slice(m.index)}`;
    }
  }
  return `${html}\n${serializeTags(tags, "")}`;
}

async function handleTransformHtml(req) {
  const { stage, path: htmlPath, filename, originalUrl } = req;
  let html = req.html;
  const hooks = stage === "pre"
    ? activeState.htmlPre
    : [...activeState.htmlNormal, ...activeState.htmlPost];
  const ctx = { path: htmlPath, filename, originalUrl };
  for (const h of hooks) {
    const res = await h.handler.call(makePluginContext(h.name), html, ctx);
    if (!res) continue;
    if (typeof res === "string") {
      html = res;
      continue;
    }
    let tags;
    if (Array.isArray(res)) {
      tags = res;
    } else {
      if (typeof res.html === "string") html = res.html;
      tags = res.tags;
    }
    if (Array.isArray(tags) && tags.length > 0) {
      const headPrepend = [];
      const head = [];
      const bodyPrepend = [];
      const body = [];
      for (const t of tags) {
        if (t.injectTo === "body") body.push(t);
        else if (t.injectTo === "body-prepend") bodyPrepend.push(t);
        else if (t.injectTo === "head") head.push(t);
        else headPrepend.push(t);
      }
      html = injectToHead(html, headPrepend, true);
      html = injectToHead(html, head, false);
      html = injectToBody(html, bodyPrepend, true);
      html = injectToBody(html, body, false);
    }
  }
  return { ok: true, html };
}

async function handleResolveId(req) {
  const { spec, importer } = req;
  for (const h of activeState.resolveId) {
    if (!checkHookFilter(h.filter, spec)) continue;
    const res = await h.handler.call(makePluginContext(h.name), spec, importer || undefined, { ssr: false });
    if (res === null || res === undefined) continue;
    if (typeof res === "string") return { ok: true, matched: true, resolved: res, external: false };
    if (typeof res === "object" && typeof res.id === "string") {
      return { ok: true, matched: true, resolved: res.id, external: !!res.external };
    }
  }
  return { ok: true, matched: false };
}

async function handleLoad(req) {
  const { moduleId } = req;
  for (const h of activeState.load) {
    if (!checkHookFilter(h.filter, moduleId)) continue;
    const res = await h.handler.call(makePluginContext(h.name), moduleId, { ssr: false });
    if (res === null || res === undefined) continue;
    if (typeof res === "string") return { ok: true, matched: true, code: res, map: "" };
    if (typeof res === "object" && typeof res.code === "string") {
      const map = res.map && typeof res.map === "object" ? JSON.stringify(res.map) : typeof res.map === "string" ? res.map : "";
      return { ok: true, matched: true, code: res.code, map };
    }
  }
  return { ok: true, matched: false };
}

async function handleTransform(req) {
  const { stage, moduleId } = req;
  const hooks = stage === "pre"
    ? activeState.transformPre
    : stage === "post"
      ? activeState.transformPost
      : activeState.transformNormal;
  let code = req.code;
  let changed = false;
  let map = "";
  for (const h of hooks) {
    if (!checkHookFilter(h.filter, moduleId, code)) continue;
    try {
      const res = await h.handler.call(makePluginContext(h.name), code, moduleId, { ssr: false });
      if (res === null || res === undefined) continue;
      if (typeof res === "string") {
        if (res !== code) {
          code = res;
          changed = true;
          map = "";
        }
      } else if (typeof res === "object" && typeof res.code === "string") {
        if (res.code !== code || res.map) {
          code = res.code;
          changed = true;
          map = res.map && typeof res.map === "object" ? JSON.stringify(res.map) : typeof res.map === "string" ? res.map : "";
        }
      }
    } catch (err) {
      return {
        ok: false,
        plugin: err?.plugin ?? h.name,
        message: String(err?.message ?? err),
        line: typeof err?.loc?.line === "number" ? err.loc.line : 0,
        column: typeof err?.loc?.column === "number" ? err.loc.column : 0,
      };
    }
  }
  if (!changed) return { ok: true, changed: false };
  return { ok: true, changed: true, code, map };
}

function writeLine(obj) {
  return new Promise((resolve, reject) => {
    process.stdout.write(`${JSON.stringify(obj)}\n`, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

async function main() {
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let req;
    try {
      req = JSON.parse(trimmed);
    } catch (err) {
      await writeLine({ id: 0, ok: false, message: `Invalid JSON request: ${err.message}` });
      continue;
    }
    const id = req.id ?? 0;
    try {
      if (req.cmd === "shutdown") {
        await writeLine({ id, ok: true });
        return;
      }
      if (req.cmd === "load_config") {
        await writeLine({ id, ...(await handleLoadConfig(req)) });
        continue;
      }
      if (req.cmd === "transform_html") {
        await writeLine({ id, ...(await handleTransformHtml(req)) });
        continue;
      }
      if (req.cmd === "resolve_id") {
        await writeLine({ id, ...(await handleResolveId(req)) });
        continue;
      }
      if (req.cmd === "load") {
        await writeLine({ id, ...(await handleLoad(req)) });
        continue;
      }
      if (req.cmd === "transform") {
        await writeLine({ id, ...(await handleTransform(req)) });
        continue;
      }
      await writeLine({ id, ok: false, message: `Unknown command: ${req.cmd}` });
    } catch (err) {
      await writeLine({ id, ok: false, message: String(err?.message ?? err) });
    }
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
