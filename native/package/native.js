// The native program: where it is, whether it runs here, and putting it in the place of the command.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url)).slice(0, -1);
const command = path.join(root, "bin/blood-vite");
const answer = path.join(root, "blood/runs-here");
const lockFile = path.join(root, "blood/settle.lock");
const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
const sleepMs = (ms) => { try { Atomics.wait(sleepBuf, 0, 0, ms); } catch {} };

/** The program in the package for this system, or null when it is not installed or cannot be run from there. */
export function find() {
  // Yarn's Plug'n'Play: the native server does not have it, and a program in a zip cannot be run.
  if (process.versions.pnp) return null;
  try {
    const manifest = createRequire(import.meta.url).resolve(`blood-vite-${process.platform}-${process.arch}/package.json`);
    const file = path.join(path.dirname(manifest), "bin/blood-vite");
    return read(manifest).version === read(path.join(root, "package.json")).version && fs.existsSync(file) ? file : null;
  } catch {
    return null;
  }
}

function readAnswer() {
  try {
    const value = fs.readFileSync(answer, "utf8").trim();
    if (value === "yes" || value === "no") return value;
  } catch {}
  return "";
}

function writeAnswer(runs) {
  const tmp = `${answer}.tmp-${process.pid}`;
  try {
    fs.writeFileSync(tmp, runs ? "yes" : "no");
    fs.renameSync(tmp, answer);
  } catch {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    try { fs.writeFileSync(answer, runs ? "yes" : "no"); } catch {}
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function acquireLock() {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockFile, "wx");
      try { fs.writeSync(fd, `${process.pid}\n`); } finally { fs.closeSync(fd); }
      return true;
    } catch (err) {
      if (err?.code !== "EEXIST") return false;
      try {
        const stat = fs.statSync(lockFile);
        const owner = Number(fs.readFileSync(lockFile, "utf8").trim());
        const stale = Date.now() - stat.mtimeMs > 30_000 || (owner > 0 && !pidAlive(owner));
        if (stale) {
          fs.rmSync(lockFile, { force: true });
          continue;
        }
      } catch {
        continue;
      }
      return false;
    }
  }
  return false;
}

function releaseLock() {
  try { fs.rmSync(lockFile, { force: true }); } catch {}
}

function probe(program) {
  const { error, signal, status, stderr } = spawnSync(program, ["--native-version"], { encoding: "utf8", timeout: 60_000 });
  const runs = !error && status === 0;
  if (!runs) console.warn(`[blood-vite] The native program does not run here, so Node serves every project: ${error?.message ?? (stderr.trim() || signal || `exit status ${status}`)}`);
  return runs;
}

/**
 * Tries the program, once, because it may not run here, as with a C library that is too old. When it
 * does, it gets the place of the command. All of this is only to be faster, so nothing here may fail.
 */
export function settle(program) {
  let runs = readAnswer();
  if (runs) return runs === "yes";

  if (acquireLock()) {
    try {
      runs = readAnswer();
      if (runs) return runs === "yes";
      const ok = probe(program);
      writeAnswer(ok);
      if (ok && isLinked()) replace(program);
      cleanOrphans();
      return ok;
    } finally {
      releaseLock();
    }
  }

  // Another process is settling right now: wait briefly for it to finish instead of racing on `bin/blood-vite`.
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    sleepMs(25);
    runs = readAnswer();
    if (runs) return runs === "yes";
    if (!fs.existsSync(lockFile)) break;
  }
  runs = readAnswer();
  if (runs) return runs === "yes";
  return probe(program);
}

/**
 * npm, Yarn and Bun make the command a link to the file, and then the file can be any program. pnpm
 * writes a shell script that gives the file to Node, and it has to stay one for Node.
 */
function isLinked() {
  try {
    const found = ["vite", "blood-vite"].map((name) => fs.lstatSync(path.join(path.dirname(root), ".bin", name), { throwIfNoEntry: false })).filter(Boolean);
    return found.length > 0 && found.every((f) => f.isSymbolicLink());
  } catch {
    return false;
  }
}

function isAlreadyBinary(program) {
  try {
    const a = fs.statSync(command);
    const b = fs.statSync(program);
    if (a.dev === b.dev && a.ino === b.ino) return true;
    const head = Buffer.alloc(4);
    const fd = fs.openSync(command, "r");
    try {
      const n = fs.readSync(fd, head, 0, 4, 0);
      if (n < 2) return false;
      // Not a `#!` script: already replaced with native ELF/Mach-O executable.
      return !(head[0] === 0x23 && head[1] === 0x21);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

function cleanOrphans() {
  try {
    const binDir = path.join(root, "bin");
    for (const name of fs.readdirSync(binDir)) {
      const m = /^\.new-(\d+)$/.exec(name);
      if (!m) continue;
      const pid = Number(m[1]);
      if (pid !== process.pid && !pidAlive(pid)) {
        try { fs.rmSync(path.join(binDir, name), { force: true }); } catch {}
      }
    }
  } catch {}
}

function replace(program) {
  if (isAlreadyBinary(program)) return;
  const beside = path.join(root, `bin/.new-${process.pid}`);
  try {
    try {
      fs.linkSync(program, beside);
    } catch {
      fs.copyFileSync(program, beside);
      fs.chmodSync(beside, 0o755);
    }
    // In one step, so that there is a command at any moment.
    fs.renameSync(beside, command);
  } catch {
    // Never fail startup over a best-effort launcher swap.
  } finally {
    try { fs.rmSync(beside, { force: true }); } catch {}
  }
}
