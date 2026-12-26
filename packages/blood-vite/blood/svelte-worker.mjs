// On-demand persistent Svelte 5 compiler worker (`@sveltejs/vite-plugin-svelte`).
// Speaks newline-delimited JSON over stdin/stdout and exits cleanly on stdin EOF.
import { createRequire } from "node:module";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

// Keep stdout exclusively for JSON protocol frames.
console.log = (...args) => console.error(...args);

const toolchains = new Map();

async function loadToolchain(svelteDir) {
  let cached = toolchains.get(svelteDir);
  if (cached) return cached;
  const req = createRequire(path.join(svelteDir, "package.json"));
  let compilerPath;
  try {
    const sveltePkgPath = req.resolve("svelte/package.json");
    const sveltePkgDir = path.dirname(sveltePkgPath);
    const esmCandidate = path.join(sveltePkgDir, "src/compiler/index.js");
    compilerPath = esmCandidate;
    await import(pathToFileURL(compilerPath).href);
  } catch {
    try {
      compilerPath = req.resolve("svelte/compiler");
    } catch {
      const cwdReq = createRequire(path.join(process.cwd(), "package.json"));
      compilerPath = cwdReq.resolve("svelte/compiler");
    }
  }
  const raw = await import(pathToFileURL(compilerPath).href);
  const compiler = typeof raw.compile === "function" ? raw : raw.default;
  if (typeof compiler?.compile !== "function") {
    throw new Error(`Failed to load svelte/compiler from ${compilerPath}`);
  }
  cached = {
    compile: compiler.compile,
    compileModule: compiler.compileModule,
  };
  toolchains.set(svelteDir, cached);
  return cached;
}

function mapToRelative(map, filename) {
  if (!map || !Array.isArray(map.sources)) return map;
  const dir = path.dirname(filename);
  const sources = map.sources.map((s) => {
    if (typeof s !== "string" || !s) return s;
    if (path.isAbsolute(s)) return path.relative(dir, s).split(path.sep).join("/");
    return s;
  });
  return { ...map, sources };
}

function formatError(err, defaultFile) {
  const message = String(err?.message ?? err ?? "Svelte compilation failed");
  const file = typeof err?.filename === "string" && err.filename ? err.filename : defaultFile;
  let line = 0;
  let column = 0;
  if (typeof err?.start?.line === "number" && err.start.line > 0) line = err.start.line;
  else if (typeof err?.loc?.line === "number" && err.loc.line > 0) line = err.loc.line;
  if (typeof err?.start?.column === "number" && err.start.column >= 0) column = err.start.column;
  else if (typeof err?.loc?.column === "number" && err.loc.column >= 0) column = err.loc.column;
  const frame = typeof err?.frame === "string" ? err.frame : "";
  return { ok: false, message, file, line, column, frame };
}

async function handleCompile(req) {
  const { file, source, svelteDir, emitCss = true } = req;
  const cleanFile = path.resolve(file);
  const tc = await loadToolchain(svelteDir);

  let finalCode = source;
  if (emitCss !== false) {
    const closeStylePos = source.lastIndexOf("</style>");
    if (closeStylePos > -1) {
      // Match @sveltejs/vite-plugin-svelte: ensure scope class is attached to template nodes for CSS HMR.
      finalCode = `${source.slice(0, closeStylePos)} *{}${source.slice(closeStylePos)}`;
    }
  }

  const compiled = tc.compile(finalCode, {
    filename: cleanFile,
    dev: true,
    hmr: true,
    css: emitCss === false ? "injected" : "external",
    generate: "client",
  });

  const jsCode = compiled.js?.code ?? "";
  const jsMap = compiled.js?.map ? JSON.stringify(mapToRelative(compiled.js.map, cleanFile)) : "";
  const cssCode = compiled.css?.code ?? "";
  const cssMap = compiled.css?.map ? JSON.stringify(mapToRelative(compiled.css.map, cleanFile)) : "";
  const hasCss = cssCode.trim().length > 0;

  return {
    ok: true,
    js: jsCode,
    jsMap,
    css: cssCode,
    cssMap,
    hasCss,
  };
}

async function handleCompileModule(req) {
  const { file, source, svelteDir } = req;
  const cleanFile = path.resolve(file);
  const tc = await loadToolchain(svelteDir);

  const compiled = tc.compileModule(source, {
    filename: cleanFile,
    dev: true,
    generate: "client",
  });

  const jsCode = compiled.js?.code ?? "";
  const jsMap = compiled.js?.map ? JSON.stringify(mapToRelative(compiled.js.map, cleanFile)) : "";

  return {
    ok: true,
    js: jsCode,
    jsMap,
    css: "",
    cssMap: "",
    hasCss: false,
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
      await writeLine({ id: 0, ok: false, message: `Invalid JSON request: ${err.message}`, file: "", line: 0, column: 0, frame: "" });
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
      if (req.cmd === "compileModule") {
        const res = await handleCompileModule(req);
        await writeLine({ id, ...res });
        continue;
      }
      await writeLine({ id, ok: false, message: `Unknown command: ${req.cmd}`, file: "", line: 0, column: 0, frame: "" });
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
