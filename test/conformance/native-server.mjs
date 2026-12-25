// createServer() for the specs that starts what a user starts: the command, in the folder of the
// project, with its config file. The native program then decides by itself who serves. Used by
// run.mjs --native in the place of the function of the package.
//
// What the suite adds to a config (polling, fs.strict "extended", no output) does not reach the
// native program: it runs with what the project has. When it says that the project is for Node, the
// spec gets the createServer() of the package as in a run without --native, because most of these
// specs look into the server object.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { withoutCode } from "../../native/fixtures/json-config-server.mjs";
import { differences, startCommand, valuesOf } from "../native.mjs";
import { command, environment, note, program, sleep } from "./native-command.mjs";

const viteDir = fs.realpathSync(process.env.CONFORMANCE_VITE_DIR);
// The query gets past hooks.mjs, which would hand out the module that calls this one.
const load = () => import(`${pathToFileURL(path.join(viteDir, "dist/node/index.js")).href}?own`);

/** The config file that vitestSetupUtils.ts has loaded, as an argument. */
function configOf(root) {
  const variant = path.basename(path.dirname(globalThis.__vitest_worker__.filepath));
  const file = path.join(root, `vite.config-${variant}.js`);
  return variant !== "__tests__" && fs.existsSync(file) ? ["--config", file] : [];
}

/** With --reduced: the config of the project without its plugins and functions, in a file of its own. */
async function reduced(vite, root, [, from]) {
  const { config = {} } = await vite.loadConfigFromFile({ command: "serve", mode: "development" }, from, root, "silent") ?? {};
  const { plugins, ...rest } = config;
  const source = (v) => v instanceof RegExp ? String(v) : Array.isArray(v) ? `[${v.map(source).join(", ")}]`
    : v && typeof v === "object" ? `{ ${Object.entries(v).filter(([, x]) => x !== undefined).map(([k, x]) => `${JSON.stringify(k)}: ${source(x)}`).join(", ")} }` : String(JSON.stringify(v));
  const file = path.join(root, "vite.config.reduced.mjs");
  fs.writeFileSync(file, `export default ${source(withoutCode(rest, "", []))};\n`);
  return ["--config", file];
}

export async function createServer(inline = {}) {
  const vite = await load();
  // The suite's own start has this logger and no file. Anything else is a spec that is a Node program,
  // and so is one that calls the server object, which only a program has.
  const spec = globalThis.__vitest_worker__?.filepath;
  const plainServe = inline.root && inline.configFile === undefined && Object.keys(inline).every((k) => k === "root" || k === "logLevel");
  const isVitestSetup = inline.customLogger && inline.configFile === false && inline.root;
  if (!spec || /\bviteServer\.(?!config\b|resolvedUrls\b|close\b)/.test(fs.readFileSync(spec, "utf8")) || (!isVitestSetup && !plainServe) || inline.server?.middlewareMode) {
    note({ event: "side", side: "program" });
    return vite.createServer(inline);
  }
  const { root, customLogger: logger } = inline;
  const args = process.env.CONFORMANCE_REDUCED ? await reduced(vite, root, configOf(root)) : configOf(root);
  const said = JSON.parse(execFileSync(command, args, { cwd: root, env: { ...environment(), BLOOD_VITE_ENGINE: "print" }, encoding: "utf8" }));
  if (said.engine !== "native") {
    note({ event: "side", side: "fallback", reason: said.reason });
    return vite.createServer(inline);
  }
  const wrong = differences(said.config, await valuesOf(vite, { root, ...(args.length && { configFile: args[1] }) }));

  let started;
  const start = async () => {
    started = await startCommand(command, root, {
      args, env: environment(), native: program,
      onOutput(text, stream) {
        // A message has many lines, and each begins with the time.
        for (const message of text.replace(/\n$/, "").split(/\n(?=\d+:\d\d:\d\d [AP]M \[)/)) logger?.[stream === "stdout" ? "info" : "error"]?.(message.replace(/^\d+:\d\d:\d\d [AP]M \[\w+\] /, ""));
      },
    });
    const { port, config } = started.events().find((e) => e.event === "listen");
    server.resolvedUrls = { local: [started.url], network: [] };
    const page = await (await fetch(new URL("@vite/client", started.url))).text();
    server.config = { base: config.base, root, logger, server: { port }, webSocketToken: page.match(/wsToken = "([\w-]+)"/)?.[1] };
  };
  const close = async () => {
    if (!started) return;
    const { port, stop } = started;
    note({ event: "side", side: "native", differences: wrong, events: started.events().map(({ config, ...e }) => e), wrong: started.who({ allowPluginWorker: true }).wrong });
    started = undefined;
    await stop();
    // The next spec may get the same port.
    for (let i = 0; i < 100 && await answers(port); i++) await sleep(20);
  };
  const server = { async listen() { await start(); return proxy; }, close };
  const proxy = new Proxy(server, {
    get(target, key) {
      if (key in target || typeof key !== "string" || key === "then") return target[key];
      throw new Error(`a server in another process has no \`${key}\``);
    },
  });
  return proxy;
}

const answers = (port) => new Promise((ok) => {
  const socket = net.connect({ port, host: "localhost" }).once("connect", () => { socket.destroy(); ok(true); }).once("error", () => ok(false));
});
