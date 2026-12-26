// Persistent lightweight stdin/stdout SSR & Server-Function RPC worker for TanStack Start.
// Binds ZERO listening TCP ports: speaks newline-delimited JSON over stdin/stdout and exits
// cleanly on stdin EOF / SIGTERM / SIGINT (zero orphans).
import fs from "node:fs";
import module, { createRequire } from "node:module";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

// Keep stdout exclusively for NDJSON protocol frames.
console.log = (...args) => console.error(...args);

// Exit immediately on parent disconnect or signals to guarantee zero orphan processes.
process.on("SIGTERM", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));
process.stdin.on("close", () => process.exit(0));

const TSS_SERVERFN_SPLIT_PARAM = "tss-serverfn-split";
const CODE_EXTS = [".tsx", ".ts", ".jsx", ".js", ".mts", ".mjs"];
const CSS_RE = /\.(?:css|scss|sass|less|styl|stylus|pcss|postcss)(?:$|\?)/i;

const state = {
  initialized: false,
  root: "",
  tanstackDir: "",
  packageDir: "",
  base: "/",
  gen: 0,
  transformSync: null,
  parseSync: null,
  serverEntryPath: "",
  startEntryPath: "",
  routerEntryPath: "",
  cachedServerEntry: null,
  cachedServerGen: -1,
};

function findSrcEntry(root, stem) {
  for (const ext of CODE_EXTS) {
    const candidate = path.join(root, "src", `${stem}${ext}`);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  return null;
}

function resolveWithExts(basePath) {
  if (fs.existsSync(basePath) && fs.statSync(basePath).isFile()) return basePath;
  for (const ext of CODE_EXTS) {
    const candidate = `${basePath}${ext}`;
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  if (fs.existsSync(basePath) && fs.statSync(basePath).isDirectory()) {
    for (const ext of CODE_EXTS) {
      const candidate = path.join(basePath, `index${ext}`);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
  }
  return null;
}

function encodeDevFunctionId(absFile, root, fnName) {
  const normRoot = root.replace(/\\/g, "/").replace(/\/?$/, "/");
  const normFile = absFile.replace(/\\/g, "/");
  const spec = normFile.startsWith(normRoot)
    ? `/${normFile.slice(normRoot.length)}`
    : `/@fs${normFile.startsWith("/") ? normFile : `/${normFile}`}`;
  const payload = JSON.stringify({ file: `${spec}?${TSS_SERVERFN_SPLIT_PARAM}`, export: fnName });
  return Buffer.from(payload, "utf8").toString("base64url");
}

function applySpanEdits(source, edits) {
  if (!edits.length) return source;
  edits.sort((a, b) => a.start - b.start || a.end - b.end);
  let out = "";
  let cursor = 0;
  for (const e of edits) {
    if (e.start < cursor || e.start > source.length || e.end > source.length || e.end < e.start) continue;
    out += source.slice(cursor, e.start) + e.with;
    cursor = e.end;
  }
  return out + source.slice(cursor);
}

function unwrapTs(node) {
  while (
    node &&
    (node.type === "ParenthesizedExpression" ||
      node.type === "TSAsExpression" ||
      node.type === "TSSatisfiesExpression" ||
      node.type === "TSNonNullExpression" ||
      node.type === "TSTypeAssertion")
  ) {
    node = node.expression;
  }
  return node;
}

function chainRootMatches(node, names) {
  const u = unwrapTs(node);
  if (!u || u.type !== "CallExpression") return false;
  const callee = unwrapTs(u.callee);
  if (!callee) return false;
  if (callee.type === "Identifier") return names.has(callee.name);
  if (callee.type === "MemberExpression") return chainRootMatches(callee.object, names);
  return false;
}

function findHandlerCall(node) {
  const u = unwrapTs(node);
  if (!u || u.type !== "CallExpression") return null;
  const callee = unwrapTs(u.callee);
  if (callee && callee.type === "MemberExpression" && !callee.computed) {
    if (callee.property?.name === "handler") return u;
    return findHandlerCall(callee.object);
  }
  return null;
}

/**
 * Transforms `createServerFn(...).handler(fn)` for SSR caller mode and for `?tss-serverfn-split`
 * provider mode using Oxc's native `parseSync` (from `rolldown/experimental`) — zero Babel!
 */
function transformServerFnForServer(absFile, source, isProvider) {
  if (!source.includes("createServerFn")) return source;
  const parsed = state.parseSync(absFile, source);
  const program = parsed.program;
  if (!program || !Array.isArray(program.body)) return source;

  const serverFnNames = new Set();
  for (const stmt of program.body) {
    if (stmt.type !== "ImportDeclaration" || stmt.importKind === "type") continue;
    const pkg = stmt.source?.value;
    if (
      pkg !== "@tanstack/react-start" &&
      pkg !== "@tanstack/start-client-core" &&
      pkg !== "@tanstack/react-start/server" &&
      pkg !== "@tanstack/react-start/client"
    ) {
      continue;
    }
    for (const sp of stmt.specifiers ?? []) {
      if (sp.type === "ImportSpecifier" && sp.importKind !== "type" && sp.imported?.name === "createServerFn") {
        serverFnNames.add(sp.local.name);
      }
    }
  }
  if (serverFnNames.size === 0) return source;

  const relFilename = path.relative(state.root, absFile).replace(/\\/g, "/");
  const usedNames = new Set();
  const allocName = (varName) => {
    const base = `${varName}_createServerFn_handler`;
    if (!usedNames.has(base)) {
      usedNames.add(base);
      return base;
    }
    let idx = 1;
    while (usedNames.has(`${base}_${idx}`)) idx++;
    const name = `${base}_${idx}`;
    usedNames.add(name);
    return name;
  };

  const edits = [];
  const providerExports = [];
  let changed = false;

  const walk = (node, curVar) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, curVar);
      return;
    }
    if (node.type === "VariableDeclarator") {
      const nextVar = node.id?.type === "Identifier" ? node.id.name : curVar;
      if (node.init) walk(node.init, nextVar);
      return;
    }
    if (node.type === "CallExpression" && chainRootMatches(node, serverFnNames)) {
      const handlerCall = findHandlerCall(node);
      if (handlerCall && handlerCall.arguments?.length > 0) {
        const varName = curVar || "serverFn";
        const fnName = allocName(varName);
        const fnId = encodeDevFunctionId(absFile, state.root, fnName);
        const firstArg = handlerCall.arguments[0];
        const lastArg = handlerCall.arguments[handlerCall.arguments.length - 1];
        if (isProvider) {
          const handlerCode = source.slice(firstArg.start, firstArg.end);
          edits.push({
            start: firstArg.start,
            end: lastArg.end,
            with: `${fnName}, ${handlerCode}`,
          });
          providerExports.push(
            `export const ${fnName} = createServerRpc(${JSON.stringify({
              id: fnId,
              name: varName,
              filename: relFilename,
            })}, (opts) => ${varName}.__executeServer(opts));`,
          );
        } else {
          edits.push({
            start: firstArg.start,
            end: lastArg.end,
            with: `createSsrRpc(${JSON.stringify(fnId)})`,
          });
        }
        changed = true;
      }
      return;
    }
    for (const [k, v] of Object.entries(node)) {
      if (k === "type" || k === "start" || k === "end" || k === "loc") continue;
      if (v && typeof v === "object") walk(v, curVar);
    }
  };

  walk(program, "");
  if (!changed) return source;

  const rewritten = applySpanEdits(source, edits);
  if (isProvider) {
    // Declare provider RPC wrappers BEFORE `rewritten` so `.handler(fnName, fn)` never hits TDZ.
    // The arrow `(opts) => varName.__executeServer(opts)` only reads `varName` when invoked.
    return (
      `import { createServerRpc } from "@tanstack/react-start/server-rpc";\n` +
      `${providerExports.join("\n")}\n` +
      rewritten +
      `\n`
    );
  }
  return `import { createSsrRpc } from "@tanstack/react-start/ssr-rpc";\n${rewritten}`;
}

async function setupEnvironment(req) {
  if (state.initialized) return;
  state.initialized = true;
  state.root = path.resolve(req.root);
  state.tanstackDir = path.resolve(req.tanstackDir);
  state.packageDir = path.resolve(req.packageDir);
  state.base = req.base || "/";

  const baseNoTrailing = state.base === "/" ? "" : state.base.replace(/\/$/, "");
  process.env.TSS_SERVER_FN_BASE = `${baseNoTrailing}/_serverFn/`;
  process.env.TSS_ROUTER_BASEPATH = baseNoTrailing;
  process.env.TSS_SHELL = "false";
  process.env.TSS_DEV_SERVER = "true";
  process.env.TSS_DEV_SSR_STYLES_ENABLED = "true";
  process.env.TSS_DEV_SSR_STYLES_BASEPATH = state.base;
  process.env.TSS_INLINE_CSS_ENABLED = "false";
  process.env.TSS_DISABLE_CSRF_MIDDLEWARE_WARNING = "false";

  state.serverEntryPath =
    findSrcEntry(state.root, "server") ??
    path.join(state.tanstackDir, "dist/plugin/default-entry/server.ts");
  state.startEntryPath =
    findSrcEntry(state.root, "start") ??
    path.join(state.tanstackDir, "dist/plugin/default-entry/start.ts");
  state.routerEntryPath =
    findSrcEntry(state.root, "router") ?? path.join(state.root, "src/router.tsx");

  // Load rolldown/experimental from blood-vite's own node_modules (fallback to project).
  let expMod = null;
  for (const basePkg of [path.join(state.packageDir, "package.json"), path.join(state.root, "package.json")]) {
    if (!fs.existsSync(basePkg)) continue;
    try {
      const r = createRequire(basePkg);
      const resolved = r.resolve("rolldown/experimental");
      expMod = await import(pathToFileURL(resolved).href);
      break;
    } catch {
      // try next
    }
  }
  if (!expMod || typeof expMod.transformSync !== "function" || typeof expMod.parseSync !== "function") {
    throw new Error("Unable to load rolldown/experimental transformSync/parseSync");
  }
  state.transformSync = expMod.transformSync;
  state.parseSync = expMod.parseSync;

  const projectReq = createRequire(path.join(state.root, "package.json"));
  const rootPrefix = state.root.endsWith(path.sep) ? state.root : `${state.root}${path.sep}`;
  const isUserFile = (absPath) =>
    absPath.startsWith(rootPrefix) && !absPath.includes(`${path.sep}node_modules${path.sep}`);

  const withGen = (absPath, extraQuery = "") => {
    const u = pathToFileURL(absPath);
    if (extraQuery) {
      u.search = `${extraQuery}&__bv_gen=${state.gen}`;
    } else if (isUserFile(absPath)) {
      u.search = `?__bv_gen=${state.gen}`;
    }
    return u.href;
  };

  module.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "tanstack-start-manifest:v") {
        return { url: "bv-virtual:tanstack-start-manifest", shortCircuit: true };
      }
      if (specifier === "#tanstack-start-plugin-adapters") {
        return { url: "bv-virtual:tanstack-start-plugin-adapters", shortCircuit: true };
      }
      if (specifier === "#tanstack-start-server-fn-resolver") {
        return { url: "bv-virtual:tanstack-start-server-fn-resolver", shortCircuit: true };
      }
      if (specifier === "#tanstack-start-entry") {
        return { url: withGen(state.startEntryPath), shortCircuit: true };
      }
      if (specifier === "#tanstack-router-entry") {
        return { url: withGen(state.routerEntryPath), shortCircuit: true };
      }
      if (specifier === "virtual:tanstack-start-server-entry") {
        return { url: withGen(state.serverEntryPath), shortCircuit: true };
      }
      if (CSS_RE.test(specifier)) {
        return { url: `bv-css:${encodeURIComponent(specifier)}`, shortCircuit: true };
      }

      // Resolve relative imports inside user code (extensionless TS/TSX + generation propagation).
      if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL?.startsWith("file:")) {
        const parentPath = fileURLToPath(context.parentURL);
        if (isUserFile(parentPath) || parentPath.startsWith(state.tanstackDir)) {
          const [cleanSpec, rawQuery] = specifier.split("?");
          const candidate = path.resolve(path.dirname(parentPath), cleanSpec);
          const resolved = resolveWithExts(candidate);
          if (resolved) {
            return {
              url: withGen(resolved, rawQuery ? `?${rawQuery}` : ""),
              shortCircuit: true,
            };
          }
        }
      }

      // Resolve project bare specifiers from project root if needed.
      try {
        return nextResolve(specifier, context);
      } catch (err) {
        if (!specifier.startsWith(".") && !specifier.startsWith("/") && !specifier.startsWith("node:")) {
          try {
            const resolved = projectReq.resolve(specifier);
            return { url: pathToFileURL(resolved).href, shortCircuit: true };
          } catch {
            // fall through
          }
        }
        throw err;
      }
    },

    load(url, context, nextLoad) {
      if (url === "bv-virtual:tanstack-start-manifest") {
        const entry = `${state.base.replace(/\/$/, "")}/@id/virtual:tanstack-start-dev-client-entry`;
        const code = `export const tsrStartManifest = () => ({
  routes: {
    __root__: {
      preloads: [${JSON.stringify(entry)}],
      scripts: [{ attrs: { type: "module", async: true, src: ${JSON.stringify(entry)} } }],
    },
  },
});\n`;
        return { format: "module", source: code, shortCircuit: true };
      }
      if (url === "bv-virtual:tanstack-start-plugin-adapters") {
        return {
          format: "module",
          source: "export const pluginSerializationAdapters = [];\nexport const hasPluginAdapters = false;\n",
          shortCircuit: true,
        };
      }
      if (url === "bv-virtual:tanstack-start-server-fn-resolver") {
        const code = `import path from "node:path";
import { pathToFileURL } from "node:url";
export async function getServerFnById(id) {
  const decoded = JSON.parse(Buffer.from(id, "base64url").toString("utf8"));
  let rel = String(decoded.file || "");
  const qIdx = rel.indexOf("?");
  if (qIdx >= 0) rel = rel.slice(0, qIdx);
  let absPath;
  if (rel.startsWith("/@fs/")) absPath = rel.slice(4);
  else if (rel.startsWith("/")) absPath = path.join(globalThis.__BV_TANSTACK_ROOT__, rel.slice(1));
  else absPath = path.resolve(globalThis.__BV_TANSTACK_ROOT__, rel);
  const u = pathToFileURL(absPath);
  u.search = "?${TSS_SERVERFN_SPLIT_PARAM}&__bv_gen=" + globalThis.__BV_TANSTACK_GEN__;
  const mod = await import(u.href);
  const action = mod[decoded.export];
  if (!action) throw new Error("Server function export not found: " + decoded.export);
  return action;
}\n`;
        return { format: "module", source: code, shortCircuit: true };
      }
      if (url.startsWith("bv-css:")) {
        return { format: "module", source: 'export default "";\n', shortCircuit: true };
      }
      if (url.startsWith("file:")) {
        const parsedUrl = new URL(url);
        const absPath = fileURLToPath(parsedUrl);
        const isProvider = parsedUrl.searchParams.has(TSS_SERVERFN_SPLIT_PARAM);
        const ext = path.extname(absPath).toLowerCase();
        const needsCompile =
          isProvider ||
          ext === ".ts" ||
          ext === ".tsx" ||
          ext === ".jsx" ||
          ext === ".mts" ||
          (isUserFile(absPath) && (ext === ".js" || ext === ".mjs"));
        if (needsCompile && fs.existsSync(absPath)) {
          let source = fs.readFileSync(absPath, "utf8");
          if (isUserFile(absPath)) {
            source = transformServerFnForServer(absPath, source, isProvider);
          }
          const lang =
            ext === ".tsx" ? "tsx" : ext === ".ts" || ext === ".mts" ? "ts" : ext === ".jsx" ? "jsx" : "js";
          const res = state.transformSync(absPath, source, {
            lang,
            jsx: { runtime: "automatic", development: true },
            sourcemap: false,
          });
          if (res.errors?.length) {
            throw new Error(res.errors.map((e) => e.message).join("\n"));
          }
          return { format: "module", source: res.code, shortCircuit: true };
        }
      }
      return nextLoad(url, context);
    },
  });
}

async function getServerHandler() {
  if (state.cachedServerEntry && state.cachedServerGen === state.gen) {
    return state.cachedServerEntry;
  }
  const u = pathToFileURL(state.serverEntryPath);
  u.search = `?__bv_gen=${state.gen}`;
  const mod = await import(u.href);
  const entry = mod.default;
  if (!entry || typeof entry.fetch !== "function") {
    throw new Error(`TanStack Start server entry ${state.serverEntryPath} did not export default.fetch`);
  }
  state.cachedServerEntry = entry;
  state.cachedServerGen = state.gen;
  return entry;
}

async function handleFetch(req) {
  await setupEnvironment(req);
  const nextGen = Number(req.gen ?? 0);
  if (nextGen !== state.gen) {
    state.gen = nextGen;
    state.cachedServerEntry = null;
  }
  globalThis.__BV_TANSTACK_ROOT__ = state.root;
  globalThis.__BV_TANSTACK_GEN__ = state.gen;

  const entry = await getServerHandler();
  const headers = new Headers();
  for (const [k, v] of req.headers ?? []) {
    if (!k) continue;
    const low = k.toLowerCase();
    if (low === "transfer-encoding" || low === "content-length") continue;
    headers.append(k, v);
  }
  const method = (req.method || "GET").toUpperCase();
  const hasBody = method !== "GET" && method !== "HEAD" && req.bodyBase64;
  const body = hasBody ? Buffer.from(req.bodyBase64, "base64") : undefined;
  const webReq = new Request(req.url, { method, headers, body });
  const webRes = await entry.fetch(webReq);

  const outHeaders = [];
  if (typeof webRes.headers.getSetCookie === "function") {
    for (const sc of webRes.headers.getSetCookie()) {
      outHeaders.push(["set-cookie", sc]);
    }
  }
  for (const [k, v] of webRes.headers.entries()) {
    if (k.toLowerCase() === "set-cookie") continue;
    outHeaders.push([k, v]);
  }
  const buf = Buffer.from(await webRes.arrayBuffer());
  return {
    ok: true,
    status: webRes.status,
    headers: outHeaders,
    bodyBase64: buf.toString("base64"),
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
      await writeLine({ id: 0, ok: false, message: `Invalid JSON request: ${err.message}` });
      continue;
    }
    const id = req.id ?? 0;
    try {
      if (req.cmd === "shutdown") {
        await writeLine({ id, ok: true });
        return;
      }
      if (req.cmd === "fetch") {
        const res = await handleFetch(req);
        await writeLine({ id, ...res });
        continue;
      }
      await writeLine({ id, ok: false, message: `Unknown command: ${req.cmd}` });
    } catch (err) {
      await writeLine({
        id,
        ok: false,
        message: err?.stack || err?.message || String(err),
      });
    }
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
