// On-demand persistent CSS worker for Tailwind CSS v4 (`@tailwindcss/vite`).
// Speaks newline-delimited JSON over stdin/stdout and exits cleanly on stdin EOF.
import fs from "node:fs";
import fsp from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

// Keep stdout exclusively for JSON protocol frames.
console.log = (...args) => console.error(...args);

const toolchains = new Map();
const sheets = new Map();

async function loadToolchain(tailwindDir) {
  let cached = toolchains.get(tailwindDir);
  if (cached) return cached;
  const req = createRequire(path.join(tailwindDir, "package.json"));
  const nodeMod = await import(pathToFileURL(req.resolve("@tailwindcss/node")).href);
  const cacheMod = await import(pathToFileURL(req.resolve("@tailwindcss/node/require-cache")).href);
  const oxideMod = await import(pathToFileURL(req.resolve("@tailwindcss/oxide")).href);
  cached = {
    compile: nodeMod.compile,
    Features: nodeMod.Features,
    normalizePath: nodeMod.normalizePath,
    clearRequireCache: cacheMod.clearRequireCache,
    Scanner: oxideMod.Scanner,
  };
  toolchains.set(tailwindDir, cached);
  return cached;
}

function makeAliasResolver(aliases, root, isCss) {
  if (!Array.isArray(aliases) || aliases.length === 0) return undefined;
  return async (spec, _base) => {
    for (const [find, to] of aliases) {
      if (!find) continue;
      let target = null;
      if (spec === find) target = to;
      else if (spec.startsWith(`${find}/`)) target = `${to}${spec.slice(find.length)}`;
      if (!target) continue;
      const abs = path.isAbsolute(target) ? target : path.resolve(root, target);
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        if (isCss ? abs.endsWith(".css") : !abs.endsWith(".css")) return abs;
      }
      if (isCss && fs.existsSync(`${abs}.css`) && fs.statSync(`${abs}.css`).isFile()) {
        return `${abs}.css`;
      }
    }
    return undefined;
  };
}

async function statMtime(filePath) {
  try {
    return (await fsp.stat(filePath)).mtimeMs;
  } catch {
    return null;
  }
}

async function depsChanged(buildDeps) {
  for (const [dep, mtime] of buildDeps) {
    if (mtime === null) return true;
    const now = await statMtime(dep);
    if (now === null || now > mtime) return true;
  }
  return false;
}

function formatError(err, defaultFile) {
  const message = String(err?.message ?? err ?? "Tailwind CSS compilation failed");
  const file = typeof err?.file === "string" && err.file ? err.file : defaultFile;
  let line = 0;
  let column = 0;
  if (typeof err?.line === "number" && err.line > 0) line = err.line;
  else if (typeof err?.loc?.line === "number" && err.loc.line > 0) line = err.loc.line;
  if (typeof err?.column === "number" && err.column >= 0) column = err.column;
  else if (typeof err?.loc?.column === "number" && err.loc.column >= 0) column = err.loc.column;
  return { ok: false, message, file, line, column };
}

async function handleCompile(req) {
  const { file, source, root, tailwindDir, aliases = [] } = req;
  const cleanFile = path.resolve(file);
  const tc = await loadToolchain(tailwindDir);
  const { compile, Features, clearRequireCache, Scanner } = tc;
  const aliasesKey = JSON.stringify(aliases);

  let state = sheets.get(cleanFile);
  const needsRebuild =
    !state ||
    state.tailwindDir !== tailwindDir ||
    state.root !== root ||
    state.lastSource !== source ||
    state.aliasesKey !== aliasesKey ||
    (await depsChanged(state.buildDeps));

  if (needsRebuild) {
    if (state) {
      clearRequireCache(Array.from(state.buildDeps.keys()));
    }
    const buildDeps = new Map();
    const depPromises = [];
    const addDep = (depPath) => {
      depPromises.push(
        statMtime(depPath).then((m) => {
          buildDeps.set(depPath, m);
        }),
      );
    };
    addDep(cleanFile);

    const compiler = await compile(source, {
      from: cleanFile,
      base: path.dirname(cleanFile),
      shouldRewriteUrls: true,
      onDependency: (dep) => addDep(dep),
      customCssResolver: makeAliasResolver(aliases, root, true),
      customJsResolver: makeAliasResolver(aliases, root, false),
    });
    await Promise.all(depPromises);

    const sources = (
      compiler.root === "none"
        ? []
        : compiler.root === null
          ? [{ base: root, pattern: "**/*", negated: false }]
          : [{ ...compiler.root, negated: false }]
    ).concat(compiler.sources);

    const scanner = new Scanner({ sources });
    state = {
      tailwindDir,
      root,
      lastSource: source,
      aliasesKey,
      compiler,
      scanner,
      buildDeps,
    };
    sheets.set(cleanFile, state);
  }

  const featureMask =
    Features.AtApply |
    Features.JsPluginCompat |
    Features.ThemeFunction |
    Features.Utilities |
    Features.Variants;

  if ((state.compiler.features & featureMask) === 0) {
    sheets.delete(cleanFile);
    return { ok: true, isTailwind: false };
  }

  const candidates = new Set();
  const scannedFiles = [];
  const globs = [];

  const hasExplicitNodeModulesSource = (state.compiler.sources ?? []).some(
    (src) => typeof src?.base === "string" && src.base.includes("node_modules") ||
      typeof src?.pattern === "string" && src.pattern.includes("node_modules"),
  );
  const inNodeModules = (p) => p.includes("/node_modules/") || p.endsWith("/node_modules");

  if (state.compiler.features & Features.Utilities) {
    // Validate explicit source(...) root directory just like @tailwindcss/vite.
    const rootOpt = state.compiler.root;
    if (rootOpt !== "none" && rootOpt !== null) {
      const target = path.resolve(rootOpt.base, rootOpt.pattern);
      const isDir = await fsp.stat(target).then((s) => s.isDirectory(), () => false);
      if (!isDir) {
        throw new Error(`The path given to \`source(…)\` must be a directory but got \`source(${target})\` instead.`);
      }
    }
    for (const candidate of state.scanner.scan()) {
      candidates.add(candidate);
    }
    for (const f of state.scanner.files) {
      if (!hasExplicitNodeModulesSource && inNodeModules(f)) continue;
      scannedFiles.push(f);
    }
    for (const g of state.scanner.globs) {
      if (!g.pattern || g.pattern[0] === "!") continue;
      if (!hasExplicitNodeModulesSource && inNodeModules(g.base)) continue;
      globs.push({ base: g.base, pattern: g.pattern });
    }
  }

  const css = state.compiler.build([...candidates]);
  const deps = Array.from(state.buildDeps.keys()).filter((d) => d !== cleanFile);

  return {
    ok: true,
    isTailwind: true,
    css,
    deps,
    scannedFiles,
    globs,
  };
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
      // Clear cached state for this sheet on error so the next fixed compile starts fresh.
      if (req.file) sheets.delete(path.resolve(req.file));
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
