// On-demand persistent Solid JSX compiler worker for `@solidjs/vite-plugin` (v3 / Solid 2)
// and `vite-plugin-solid` (v2 / Solid 1).
// Speaks newline-delimited JSON over stdin/stdout, binds zero TCP ports, and exits cleanly on stdin EOF.
import { createRequire } from "node:module";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

// Keep stdout exclusively for JSON protocol frames.
console.log = (...args) => console.error(...args);

const toolchains = new Map();

function resolveFrom(bases, specifier) {
  let lastErr;
  for (const base of bases) {
    if (!base) continue;
    try {
      const req = createRequire(path.join(base, "package.json"));
      return req.resolve(specifier);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr ?? new Error(`Cannot resolve ${specifier}`);
}

async function loadV3Toolchain(solidDir, root) {
  const key = `v3:${solidDir}`;
  let cached = toolchains.get(key);
  if (cached) return cached;
  const bases = [solidDir, root];
  const compiler = await import(pathToFileURL(resolveFrom(bases, "@solidjs/compiler")).href);
  let remapping = null;
  try {
    const mod = await import(pathToFileURL(resolveFrom(bases, "@ampproject/remapping")).href);
    remapping = mod.default ?? mod;
  } catch {
    remapping = null;
  }
  let nativeLocations = false;
  try {
    compiler.transform("", {
      filename: "probe.tsx",
      dev: true,
      locations: true,
      root: "/",
    });
    nativeLocations = true;
  } catch {
    nativeLocations = false;
  }
  cached = { kind: "v3", compiler, remapping, nativeLocations };
  toolchains.set(key, cached);
  return cached;
}

async function loadV2Toolchain(solidDir, root) {
  const key = `v2:${solidDir}`;
  let cached = toolchains.get(key);
  if (cached) return cached;
  const bases = [solidDir, root];
  const babelMod = await import(pathToFileURL(resolveFrom(bases, "@babel/core")).href);
  const babel = babelMod.default ?? babelMod;
  const solidPresetMod = await import(pathToFileURL(resolveFrom(bases, "babel-preset-solid")).href);
  const solidPreset = solidPresetMod.default ?? solidPresetMod;
  let tsPreset = null;
  try {
    const tsMod = await import(pathToFileURL(resolveFrom(bases, "@babel/preset-typescript")).href);
    tsPreset = tsMod.default ?? tsMod;
  } catch {
    tsPreset = null;
  }
  let refreshPlugin = null;
  try {
    const refMod = await import(pathToFileURL(resolveFrom(bases, "solid-refresh/babel")).href);
    refreshPlugin = refMod.default ?? refMod;
  } catch {
    refreshPlugin = null;
  }
  cached = { kind: "v2", babel, solidPreset, tsPreset, refreshPlugin };
  toolchains.set(key, cached);
  return cached;
}

function normalizeMap(map) {
  if (!map) return null;
  if (typeof map === "string") {
    try {
      return JSON.parse(map);
    } catch {
      return null;
    }
  }
  return map;
}

function combineSourcemaps(maps, remapping) {
  const chain = maps.map(normalizeMap).filter(Boolean);
  if (chain.length === 0) return "";
  if (chain.length === 1) return JSON.stringify(chain[0]);
  if (typeof remapping === "function") {
    return remapping(chain.reverse(), () => null).toString();
  }
  return JSON.stringify(chain[chain.length - 1]);
}

function formatError(err, defaultFile) {
  const message = String(err?.message ?? err ?? "Solid JSX compilation failed");
  const file = typeof err?.file === "string" && err.file ? err.file : defaultFile;
  let line = 0;
  let column = 0;
  if (typeof err?.loc?.line === "number" && err.loc.line > 0) line = err.loc.line;
  else if (typeof err?.line === "number" && err.line > 0) line = err.line;
  if (typeof err?.loc?.column === "number" && err.loc.column >= 0) column = err.loc.column;
  else if (typeof err?.column === "number" && err.column >= 0) column = err.column;
  return { ok: false, message, file, line, column };
}

async function compileV3(req) {
  const { file, source, root, solidDir } = req;
  const cleanFile = path.resolve(file);
  const inNodeModules = /[\\/]node_modules[\\/]/.test(cleanFile);
  const tc = await loadV3Toolchain(solidDir, root);
  const { compiler, remapping, nativeLocations } = tc;

  let code = source;
  const maps = [];

  if (
    !inNodeModules &&
    typeof compiler.transformSourceNamesAsync === "function" &&
    (code.includes("solid-js") || code.includes("@solidjs/signals"))
  ) {
    const named = await compiler.transformSourceNamesAsync(code, {
      filename: cleanFile,
      ...(nativeLocations ? { locations: true, root } : {}),
      sourceMap: true,
    });
    if (named && typeof named.code === "string" && named.code !== code) {
      code = named.code;
      maps.push(named.map);
    }
  }

  const lazyResult = await compiler.transformLazyAsync(code, {
    filename: cleanFile,
    sourceMap: true,
  });
  code = lazyResult.code;
  maps.push(lazyResult.map);

  if (!inNodeModules) {
    const refreshResult = await compiler.transformRefreshAsync(code, {
      filename: cleanFile,
      bundler: "vite",
      fixRender: true,
      jsx: false,
      importSource: "solid-js/refresh",
      sourceMap: true,
    });
    code = refreshResult.code;
    maps.push(refreshResult.map);
  }

  const result = await compiler.transformAsync(code, {
    generate: "dom",
    hydratable: false,
    dev: true,
    ...(nativeLocations ? { locations: true, root } : {}),
    filename: cleanFile,
    sourceMap: true,
  });
  code = result.code || "";
  maps.push(result.map);

  return {
    ok: true,
    code,
    map: combineSourcemaps(maps, remapping),
    strippedTs: false,
  };
}

async function compileV2(req) {
  const { file, source, root, solidDir } = req;
  const cleanFile = path.resolve(file);
  const inNodeModules = /[\\/]node_modules[\\/]/.test(cleanFile);
  const isTs = /\.[mc]?tsx$/i.test(cleanFile);
  const tc = await loadV2Toolchain(solidDir, root);
  const { babel, solidPreset, tsPreset, refreshPlugin } = tc;

  const presets = [[solidPreset, { generate: "dom", hydratable: false, dev: true }]];
  if (isTs) {
    if (!tsPreset) throw new Error("@babel/preset-typescript is required to compile Solid .tsx files");
    presets.push([tsPreset, {}]);
  }
  const plugins = [];
  if (!inNodeModules && refreshPlugin) {
    plugins.push([refreshPlugin, { bundler: "vite" }]);
  }

  const result = await babel.transformAsync(source, {
    root,
    filename: cleanFile,
    sourceFileName: cleanFile,
    ast: false,
    sourceMaps: true,
    configFile: false,
    babelrc: false,
    presets,
    plugins,
  });

  if (!result || typeof result.code !== "string") {
    throw new Error(`Babel returned empty output for ${cleanFile}`);
  }

  return {
    ok: true,
    code: result.code,
    map: result.map ? JSON.stringify(result.map) : "",
    strippedTs: isTs,
  };
}

async function handleCompile(req) {
  if (req.kind === "v2") return compileV2(req);
  return compileV3(req);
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
      await writeLine({ id: 0, ok: false, message: `Invalid JSON request: ${err.message}`, file: "", line: 0, column: 0 });
      continue;
    }
    const id = req.id ?? 0;
    try {
      if (req.cmd === "shutdown") {
        await writeLine({ id, ok: true });
        return;
      }
      if (req.cmd === "compile") {
        const res = await handleCompile(req);
        await writeLine({ id, ...res });
        continue;
      }
      await writeLine({ id, ok: false, message: `Unknown command: ${req.cmd}`, file: "", line: 0, column: 0 });
    } catch (err) {
      await writeLine({ id, ...formatError(err, req.file ?? "") });
    }
  }
}

main()
  .then(() => {
    process.exit(0);
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
