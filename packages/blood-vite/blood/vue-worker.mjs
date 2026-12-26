// On-demand persistent Vue 3 SFC worker (`@vitejs/plugin-vue` / `@vue/compiler-sfc`).
// Speaks newline-delimited JSON over stdin/stdout, opens zero ports, and exits cleanly on stdin EOF.
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import readline from "node:readline";

// Keep stdout exclusively for JSON protocol frames.
console.log = (...args) => console.error(...args);

const toolchains = new Map();

function sha256(text) {
  return crypto.createHash("sha256").update(text).digest("hex");
}

function slash(p) {
  return p.replace(/\\/g, "/");
}

function tryRequireFrom(id, fromDir) {
  try {
    const req = createRequire(path.join(fromDir, "package.json"));
    return req(id);
  } catch {
    return null;
  }
}

function loadCompiler(vueDir, root) {
  const key = `${vueDir}\0${root}`;
  let cached = toolchains.get(key);
  if (cached) return cached;
  const compiler =
    tryRequireFrom("vue/compiler-sfc", root) ||
    tryRequireFrom("@vue/compiler-sfc", root) ||
    tryRequireFrom("vue/compiler-sfc", vueDir) ||
    tryRequireFrom("@vue/compiler-sfc", vueDir);
  if (!compiler) {
    throw new Error("Failed to resolve @vue/compiler-sfc from project node_modules.");
  }
  toolchains.set(key, compiler);
  return compiler;
}

function formatError(err, defaultFile, lineOffset = 0) {
  const message = String(err?.message ?? err ?? "Vue SFC compilation failed");
  const file = typeof err?.file === "string" && err.file ? err.file : defaultFile;
  let line = 0;
  let column = 0;
  if (typeof err?.loc?.start?.line === "number" && err.loc.start.line > 0) {
    line = err.loc.start.line + lineOffset;
    column = typeof err.loc.start.column === "number" ? err.loc.start.column : 0;
  } else if (typeof err?.loc?.line === "number" && err.loc.line > 0) {
    line = err.loc.line + lineOffset;
    column = typeof err.loc.column === "number" ? err.loc.column : 0;
  } else if (typeof err?.line === "number" && err.line > 0) {
    line = err.line + lineOffset;
    column = typeof err.column === "number" ? err.column : 0;
  }
  return { ok: false, message, file, line, column };
}

const ignoreAttrs = new Set(["id", "index", "src", "type", "lang", "module", "scoped", "generic"]);

function attrsToQuery(attrs, langFallback) {
  let query = "";
  for (const name of Object.keys(attrs || {})) {
    if (ignoreAttrs.has(name)) continue;
    const value = attrs[name];
    query += `&${encodeURIComponent(name)}${value ? `=${encodeURIComponent(String(value))}` : ""}`;
  }
  const lang = attrs && "lang" in attrs && attrs.lang ? attrs.lang : langFallback;
  if (lang) query += `&lang.${lang}`;
  return query;
}

async function handleCompile(req) {
  const { file, source, root, vueDir } = req;
  const cleanFile = path.resolve(file);
  const compiler = loadCompiler(vueDir, root);

  if (typeof compiler.invalidateTypeCache === "function") {
    compiler.invalidateTypeCache(cleanFile);
  }

  const normalizedPath = slash(path.relative(root, cleanFile));
  const sfcId = sha256(normalizedPath).slice(0, 8);

  const { descriptor, errors } = compiler.parse(source, {
    filename: cleanFile,
    sourceMap: true,
  });
  if (errors && errors.length > 0) {
    return formatError(errors[0], cleanFile);
  }
  descriptor.id = sfcId;

  const hasScoped = descriptor.styles.some((s) => s.scoped);
  const hasCssVars = Array.isArray(descriptor.cssVars) && descriptor.cssVars.length > 0;

  let script = null;
  if (descriptor.script || descriptor.scriptSetup) {
    try {
      script = compiler.compileScript(descriptor, {
        id: sfcId,
        isProd: false,
        inlineTemplate: false,
        genDefaultAs: "_sfc_main",
        sourceMap: true,
        fs: {
          fileExists: (f) => fs.existsSync(f),
          readFile: (f) => fs.readFileSync(f, "utf8"),
        },
      });
    } catch (err) {
      const scriptBlock = descriptor.scriptSetup || descriptor.script;
      const offset =
        err?.loc?.start?.line != null
          ? 0
          : scriptBlock?.loc?.start?.line
            ? scriptBlock.loc.start.line - 1
            : 0;
      return formatError(err, cleanFile, offset);
    }
  }

  const scriptLang = descriptor.scriptSetup?.lang || descriptor.script?.lang || "js";
  const scriptCode = script ? script.content : "const _sfc_main = {}";
  const deps = Array.isArray(script?.deps)
    ? [...new Set(script.deps.map((d) => path.resolve(d)).filter((d) => d !== cleanFile))]
    : [];

  let templateCode = "";
  if (descriptor.template) {
    const expressionPlugins = [];
    if (/tsx?$/.test(scriptLang)) expressionPlugins.push("typescript");
    let assetUrlOptions;
    if (cleanFile.startsWith(root)) {
      const relDir = slash(path.relative(root, path.dirname(cleanFile)));
      assetUrlOptions = {
        base: relDir ? `/${relDir}` : "/",
        includeAbsolute: true,
      };
    } else {
      assetUrlOptions = { includeAbsolute: true };
    }
    const tplResult = compiler.compileTemplate({
      id: sfcId,
      filename: cleanFile,
      source: descriptor.template.content,
      scoped: hasScoped,
      slotted: descriptor.slotted,
      isProd: false,
      inMap: descriptor.template.src ? undefined : descriptor.template.map,
      ssr: false,
      transformAssetUrls: assetUrlOptions,
      compilerOptions: {
        scopeId: hasScoped ? `data-v-${sfcId}` : undefined,
        bindingMetadata: script ? script.bindings : undefined,
        expressionPlugins,
        sourceMap: true,
      },
    });
    if (tplResult.errors && tplResult.errors.length > 0) {
      const err = tplResult.errors[0];
      const tplLineOffset = descriptor.template.loc?.start?.line
        ? descriptor.template.loc.start.line - 1
        : 0;
      return formatError(typeof err === "string" ? new Error(err) : err, cleanFile, tplLineOffset);
    }
    templateCode = tplResult.code.replace(
      /\nexport (function|const) (render|ssrRender)/,
      "\n$1 _sfc_$2",
    );
  }

  const styles = [];
  let stylesCode = "";
  const cssModulesEntries = [];
  const styleSigParts = [];

  for (let i = 0; i < descriptor.styles.length; i++) {
    const style = descriptor.styles[i];
    const lang = style.lang || "css";
    const scoped = !!style.scoped;
    const moduleName =
      style.module === true ? "$style" : typeof style.module === "string" ? style.module : "";
    const attrsQuery = attrsToQuery(style.attrs, "css");
    const scopedQuery = scoped ? `&scoped=${sfcId}` : "";
    const baseRequest = `${cleanFile}?vue&type=style&index=${i}${scopedQuery}${attrsQuery}`;
    const styleRequest = moduleName
      ? baseRequest.replace(/\.(\w+)$/, ".module.$1")
      : baseRequest;

    const needsTransform = scoped || hasCssVars;
    const canPreScope =
      needsTransform && lang === "css" && !/@import\b/i.test(style.content);

    let styleCode = style.content;
    let preScoped = false;
    if (canPreScope) {
      const sr = await compiler.compileStyleAsync({
        filename: cleanFile,
        id: `data-v-${sfcId}`,
        isProd: false,
        source: style.content,
        scoped,
      });
      if (sr.errors && sr.errors.length > 0) {
        const err = sr.errors[0];
        const lineOffset = style.loc?.start?.line ? style.loc.start.line - 1 : 0;
        return formatError(err, cleanFile, lineOffset);
      }
      styleCode = sr.code;
      preScoped = true;
    }

    styles.push({
      index: i,
      lang,
      scoped,
      preScoped,
      needsScope: needsTransform && !preScoped,
      moduleName,
      code: styleCode,
    });

    styleSigParts.push({
      index: i,
      lang,
      scoped,
      moduleName,
      // CSS module edits can change exported class maps, so force reload instead of rerender-only.
      moduleHash: moduleName ? sha256(style.content) : "",
    });

    if (moduleName) {
      const styleVar = `style${i}`;
      stylesCode += `\nimport ${styleVar} from ${JSON.stringify(styleRequest)}`;
      cssModulesEntries.push([moduleName, styleVar]);
    } else {
      stylesCode += `\nimport ${JSON.stringify(styleRequest)}`;
    }
  }

  const attachedProps = [];
  if (descriptor.template) {
    attachedProps.push(["render", "_sfc_render"]);
  }
  if (cssModulesEntries.length > 0) {
    const mapping = cssModulesEntries
      .map(([k, v]) => `${JSON.stringify(k)}:${v}`)
      .join(",\n");
    stylesCode += `\nconst cssModules = {\n${mapping}\n}`;
    attachedProps.push(["__cssModules", "cssModules"]);
  }
  if (hasScoped) {
    attachedProps.push(["__scopeId", JSON.stringify(`data-v-${sfcId}`)]);
  }
  attachedProps.push(["__file", JSON.stringify(cleanFile)]);

  const body = [scriptCode, templateCode, stylesCode].filter(Boolean).join("\n");
  const exportCode =
    attachedProps.length === 0
      ? "export default _sfc_main"
      : `import _export_sfc from "\\0plugin-vue:export-helper"\nexport default /*#__PURE__*/_export_sfc(_sfc_main, [${attachedProps.map(([k, v]) => `['${k}',${v}]`).join(",")}])`;

  const scriptHash = sha256(
    JSON.stringify({
      scriptCode,
      hasScoped,
      cssVars: descriptor.cssVars || [],
      styleSigParts,
    }),
  );
  const templateHash = sha256(templateCode);

  return {
    ok: true,
    sfcId,
    scriptLang,
    body,
    exportCode,
    scriptHash,
    templateHash,
    deps,
    styles,
  };
}

async function handleScope(req) {
  const { file, scopeId, source, scoped, root, vueDir } = req;
  const cleanFile = path.resolve(file);
  const compiler = loadCompiler(vueDir, root);
  const sr = await compiler.compileStyleAsync({
    filename: cleanFile,
    id: scopeId,
    isProd: false,
    source,
    scoped: !!scoped,
  });
  if (sr.errors && sr.errors.length > 0) {
    return formatError(sr.errors[0], cleanFile);
  }
  return { ok: true, css: sr.code };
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
      await writeLine({
        id: 0,
        ok: false,
        message: `Invalid JSON request: ${err.message}`,
        file: "",
        line: 0,
        column: 0,
      });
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
      if (req.cmd === "scope") {
        const res = await handleScope(req);
        await writeLine({ id, ...res });
        continue;
      }
      await writeLine({
        id,
        ok: false,
        message: `Unknown command: ${req.cmd}`,
        file: "",
        line: 0,
        column: 0,
      });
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
