#!/usr/bin/env node
// `vite` and `blood-vite`, until they have run once. This starts the native program, or Vite's own
// command line where there is no native program. It also puts the native program in its own place, so
// that the next start needs no Node.
//
// Not a script that runs at install: pnpm lets an install fail when a package has one that nobody has
// allowed, and Bun and Yarn leave it out.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { find, settle } from "../blood/native.js";

const program = process.env.BLOOD_VITE_ENGINE === "node" ? null : find();
if (!program || !settle(program)) await import("./vite.js");
else {
  // The native server gives a project that it cannot serve to this Node.
  const env = { ...process.env, BLOOD_VITE_PACKAGE: fileURLToPath(new URL("..", import.meta.url)).slice(0, -1), BLOOD_VITE_NODE: process.execPath };
  const args = process.argv.slice(2);
  // Node 22.15 and later: the native program takes this process, and no Node is left.
  if (process.execve) process.execve(program, [program, ...args], env);
  const child = spawn(program, args, { env, stdio: "inherit" });
  child.on("error", (error) => {
    console.error(`[blood-vite] The native program could not be started: ${error.message}. Set BLOOD_VITE_ENGINE=node to do without it.`);
    process.exit(1);
  });
  // Ctrl-C reaches it from the terminal.
  process.on("SIGINT", () => {});
  for (const signal of ["SIGTERM", "SIGHUP"]) process.on(signal, () => child.kill(signal));
  child.on("exit", (code, signal) => {
    if (!signal) process.exit(code);
    process.removeAllListeners(signal);
    process.kill(process.pid, signal);
  });
}
