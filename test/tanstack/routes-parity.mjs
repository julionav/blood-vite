#!/usr/bin/env node
// Differential parity harness: runs BOTH real `@tanstack/router-generator` AND Blood's native
// `native/server/src/tanstack/routes.blood` generator on the exact same 19-route (+ ignored files)
// fixture tree, asserts 100% parity on every route's id/path/fullPath/to/parentId/variableName/
// importPath/lazy/virtual/children + TypeScript interface maps, and verifies Blood's generated
// `routeTree.gen.ts` type-checks cleanly via `tsc --noEmit` against real `@tanstack/react-router`.
//
//   node test/tanstack/routes-parity.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { repoRoot } from "../package.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixturePkg = path.join(here, "fixture/package.json");
const viteCacheDir = path.join(repoRoot, ".conformance/tanstack-oracle/vite");
const nativeDir = path.join(repoRoot, "native");

function ensureDeps() {
  const genPkg = path.join(viteCacheDir, "node_modules/@tanstack/router-generator/package.json");
  if (!fs.existsSync(genPkg)) {
    fs.mkdirSync(viteCacheDir, { recursive: true });
    fs.copyFileSync(fixturePkg, path.join(viteCacheDir, "package.json"));
    execFileSync("npm", ["install", "--no-audit", "--no-fund", "--loglevel=error"], {
      cwd: viteCacheDir,
      stdio: "inherit",
    });
  }
}

const fileRoute = (id) =>
  `import { createFileRoute } from '@tanstack/react-router'\nexport const Route = createFileRoute('${id}')({ component: () => null })\n`;
const lazyRoute = (id) =>
  `import { createLazyFileRoute } from '@tanstack/react-router'\nexport const Route = createLazyFileRoute('${id}')({ component: () => null })\n`;

// 19 active routes + 1 root + 1 paired .lazy.tsx + 3 ignored files/dirs.
const ROUTE_FILES = {
  "__root.tsx": `import { createRootRoute, Outlet } from '@tanstack/react-router'\nexport const Route = createRootRoute({ component: () => Outlet })\n`,
  "index.tsx": fileRoute("/"),
  "about.tsx": fileRoute("/about"),
  "$.tsx": fileRoute("/$"),
  "posts.tsx": fileRoute("/posts"),
  "posts.index.tsx": fileRoute("/posts/"),
  "posts.$postId.tsx": fileRoute("/posts/$postId"),
  "posts.lazy.tsx": lazyRoute("/posts"),
  "posts_.edit.tsx": fileRoute("/posts_/edit"),
  "_layout.tsx": fileRoute("/_layout"),
  "_layout.about-team.tsx": fileRoute("/_layout/about-team"),
  "_layout/child.tsx": fileRoute("/_layout/child"),
  "dashboard/route.tsx": fileRoute("/dashboard"),
  "dashboard/index.tsx": fileRoute("/dashboard/"),
  "dashboard/analytics.tsx": fileRoute("/dashboard/analytics"),
  "files/$.tsx": fileRoute("/files/$"),
  "settings.lazy.tsx": lazyRoute("/settings"),
  "(marketing)/pricing.tsx": fileRoute("/(marketing)/pricing"),
  "(marketing)/_promo.tsx": fileRoute("/(marketing)/_promo"),
  "(marketing)/_promo/deal.tsx": fileRoute("/(marketing)/_promo/deal"),
  "api.health.ts": fileRoute("/api/health"),
  "-components/Button.tsx": `export const Button = () => null\n`,
  "-helpers.ts": `export const helper = 42\n`,
  ".hidden.tsx": `export const hidden = true\n`,
};

function parseInterfaceEntries(tsCode, interfaceName) {
  const re = new RegExp(`export interface ${interfaceName} \\{([\\s\\S]*?)\\n\\}`, "m");
  const match = tsCode.match(re);
  assert.ok(match, `missing interface ${interfaceName} in generated routeTree.gen.ts`);
  const entries = {};
  for (const rawLine of match[1].split("\n")) {
    const line = rawLine.trim().replace(/[,;]$/, "");
    if (!line) continue;
    const colon = line.indexOf(":");
    assert.ok(colon > 0, `unexpected interface line in ${interfaceName}: ${line}`);
    const key = line.slice(0, colon).trim().replace(/^['"]|['"]$/g, "");
    const val = line.slice(colon + 1).trim();
    entries[key] = val;
  }
  return entries;
}

function normalizeImportPath(filePath, routesDir, genTreePath) {
  const rel = path.relative(path.dirname(genTreePath), path.resolve(routesDir, filePath)).replace(/\\/g, "/");
  const noExt = rel.replace(/\.[^.]+$/, "");
  return noExt.startsWith(".") ? noExt : `./${noExt}`;
}

async function runRealRouterGenerator(workDir, routesDir, genTreePath) {
  const genEntry = pathToFileURL(
    path.join(viteCacheDir, "node_modules/@tanstack/router-generator/dist/esm/index.js"),
  ).href;
  const utilsEntry = pathToFileURL(
    path.join(viteCacheDir, "node_modules/@tanstack/router-generator/dist/esm/utils.js"),
  ).href;
  const { Generator, getConfig } = await import(genEntry);
  const { inferFullPath, getResolvedRouteNodeVariableName, sortRouteNodes, createTokenRegex } = await import(utilsEntry);

  const config = getConfig(
    {
      routesDirectory: routesDir,
      generatedRouteTree: genTreePath,
      disableLogging: true,
    },
    workDir,
  );
  const generator = new Generator({ config, root: workDir, writeRouteFiles: false });
  const prevCwd = process.cwd();
  process.chdir(workDir);
  try {
    await generator.run();
  } finally {
    process.chdir(prevCwd);
  }
  const crawl = await generator.getCrawlingResult();
  const code = fs.readFileSync(genTreePath, "utf8");

  const idxRegex = createTokenRegex(config.indexToken, { type: "segment" });
  const sorted = sortRouteNodes(crawl.acc.routeNodes, idxRegex);
  const routes = sorted.map((n) => {
    const pieces = crawl.acc.routePiecesByPath[n.routePath];
    const lazyNode = pieces?.lazy;
    const fullPath = inferFullPath(n);
    const to = fullPath === "/" ? "/" : fullPath.replace(/\/$/, "");
    const pathVal = n.cleanedPath === "/" ? "/" : (n.cleanedPath ?? "").replace(/\/$/, "");
    return {
      id: n.routePath,
      path: pathVal,
      fullPath,
      to,
      parentId: n.parent ? n.parent.routePath : "__root__",
      variableName: n.variableName,
      resolvedVariable: getResolvedRouteNodeVariableName(n),
      importPath: n.isVirtual ? "" : normalizeImportPath(n.filePath, routesDir, genTreePath),
      filePath: n.filePath,
      isVirtual: !!n.isVirtual,
      isNonPath: !!n.isNonPath,
      hasLazy: !!lazyNode,
      lazyImportPath: lazyNode ? normalizeImportPath(lazyNode.filePath, routesDir, genTreePath) : "",
      hasChildren: !!(n.children && n.children.length > 0),
    };
  });

  return {
    rootFilePath: crawl.rootRouteNode.filePath,
    rootImportPath: normalizeImportPath(crawl.rootRouteNode.filePath, routesDir, genTreePath),
    routes,
    code,
  };
}

function runBloodGenerator(routesDir, genTreePath, outJsonPath) {
  execFileSync("blood", ["test", "-k", "parity hook"], {
    cwd: nativeDir,
    env: {
      ...process.env,
      BLOOD_TANSTACK_ROUTES_DIR: routesDir,
      BLOOD_TANSTACK_GEN_TREE: genTreePath,
      BLOOD_TANSTACK_OUT_JSON: outJsonPath,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  return JSON.parse(fs.readFileSync(outJsonPath, "utf8"));
}

async function main() {
  ensureDeps();

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "bv-tanstack-routes-parity-"));
  try {
    const routesDir = path.join(workDir, "src/routes");
    const genTreePath = path.join(workDir, "src/routeTree.gen.ts");
    const outJsonPath = path.join(workDir, "blood-routes.json");

    for (const [rel, content] of Object.entries(ROUTE_FILES)) {
      const full = path.join(routesDir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    }

    // Symlink node_modules from cached fixture so `tsc --noEmit` resolves `@tanstack/react-router`.
    fs.symlinkSync(path.join(viteCacheDir, "node_modules"), path.join(workDir, "node_modules"), "dir");
    fs.writeFileSync(
      path.join(workDir, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            jsx: "react-jsx",
            moduleResolution: "Bundler",
            module: "ESNext",
            target: "ES2022",
            skipLibCheck: true,
            strict: true,
            noEmit: true,
          },
          include: ["src"],
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(
      path.join(workDir, "src/check.ts"),
      `import { createRouter } from '@tanstack/react-router'\nimport { routeTree, type FileRouteTypes } from './routeTree.gen'\nexport const router = createRouter({ routeTree })\nexport type FullPaths = FileRouteTypes['fullPaths']\nexport type ToPaths = FileRouteTypes['to']\nexport type RouteIds = FileRouteTypes['id']\n`,
    );

    const real = await runRealRouterGenerator(workDir, routesDir, genTreePath);
    const blood = runBloodGenerator(routesDir, genTreePath, outJsonPath);

    assert.equal(blood.rootFilePath, real.rootFilePath, "rootFilePath mismatch");
    assert.equal(blood.rootImportPath, real.rootImportPath, "rootImportPath mismatch");
    assert.equal(blood.routes.length, real.routes.length, `route count mismatch: blood=${blood.routes.length}, real=${real.routes.length}`);
    assert.ok(blood.routes.length >= 15, `expected 15+ routes, got ${blood.routes.length}`);

    for (let i = 0; i < real.routes.length; i++) {
      assert.deepEqual(blood.routes[i], real.routes[i], `route #${i} (${real.routes[i].id}) differs from @tanstack/router-generator`);
    }

    // Verify ignored files never leaked into Blood's generated routeTree.gen.ts.
    for (const ignored of ["Button", "helpers", "hidden"]) {
      assert.ok(!blood.code.includes(ignored), `ignored symbol "${ignored}" leaked into routeTree.gen.ts`);
    }

    // Compare generated TypeScript interfaces semantically against real @tanstack/router-generator.
    for (const iface of ["FileRoutesByFullPath", "FileRoutesByTo", "FileRoutesById", "RootRouteChildren"]) {
      const realMap = parseInterfaceEntries(real.code, iface);
      const bloodMap = parseInterfaceEntries(blood.code, iface);
      assert.deepEqual(bloodMap, realMap, `interface ${iface} mismatch between Blood and @tanstack/router-generator`);
    }

    // Verify every route ID also appears in `declare module '@tanstack/react-router' { interface FileRoutesByPath }`.
    for (const r of real.routes) {
      assert.ok(blood.code.includes(`'${r.id}': {\n      id: '${r.id}'`), `missing FileRoutesByPath entry for ${r.id}`);
    }

    // Write Blood's generated `routeTree.gen.ts` and verify `tsc --noEmit` (with `@ts-nocheck` stripped so TS checks the file body too!).
    fs.writeFileSync(genTreePath, blood.code.replace("// @ts-nocheck", "// strict-checked by routes-parity"));
    const tscBin = path.join(viteCacheDir, "node_modules/.bin/tsc");
    execFileSync(tscBin, ["--noEmit", "-p", path.join(workDir, "tsconfig.json")], {
      cwd: workDir,
      stdio: "inherit",
    });

    console.log(
      `Route-tree parity: PASS (${blood.routes.length} routes matched @tanstack/router-generator 100% on id/path/fullPath/to/parentId/variableName/importPath/lazy/virtual/children + FileRoutesByFullPath/To/Id/RootRouteChildren/FileRoutesByPath + strict tsc --noEmit clean!)`,
    );
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

await main();
