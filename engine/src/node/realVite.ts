// A package that depends on Vite itself, as many frameworks do, may get the real one beside
// blood-vite, and then runs that one without a word. This looks for it and says so.
import fsp from 'node:fs/promises'
import path from 'node:path'
import colors from 'picocolors'
import { VITE_PACKAGE_DIR } from './constants'

type Manifest = Partial<Record<(typeof dependencyFields)[number], object>> & {
  name?: string
  version?: string
  devDependencies?: object
}
const dependencyFields = [
  'dependencies',
  'optionalDependencies',
  'peerDependencies',
] as const

const readManifest = async (dir: string): Promise<Manifest | undefined> => {
  try {
    return JSON.parse(await fsp.readFile(path.join(dir, 'package.json'), 'utf8'))
  } catch {}
}
const list = (dir: string) => fsp.readdir(dir).catch(() => [])

/** `dir` and the folders it is in. */
function* upwards(dir: string) {
  for (let last; dir !== last; last = dir, dir = path.dirname(dir)) yield dir
}

/** A quick look at whether real Vite is installed at all, which most of the time it is not. */
async function isInstalled(project: string): Promise<boolean> {
  for (const dir of upwards(project)) {
    const modules = path.join(dir, 'node_modules')
    const names = await list(modules)
    for (const store of ['.pnpm', '.bun']) {
      if (!names.includes(store)) continue
      const stored = await list(path.join(modules, store))
      if (stored.some((name) => name.startsWith('vite@'))) return true
    }
    const packages = await Promise.all(
      names.map(async (name) =>
        name[0] === '@'
          ? (await list(path.join(modules, name))).map((n) => `${name}/${n}`)
          : name,
      ),
    )
    const nested = packages.flat().map((name) => `${name}/node_modules/vite`)
    const found = await Promise.all(
      ['vite', ...nested].map((name) => readManifest(path.join(modules, name))),
    )
    if (found.some((manifest) => manifest?.name === 'vite')) return true
  }
  return false
}

/** Which packages the project depends on, directly or not, get the real Vite, and its versions. */
export async function findRealVite(
  cwd: string,
): Promise<{ user: string; version: string }[]> {
  let project: string | undefined
  let manifest: Manifest | undefined
  for (const dir of upwards(cwd)) {
    if ((manifest = await readManifest(dir))) {
      project = dir
      break
    }
  }
  if (!project || !manifest || !(await isInstalled(project))) return []

  const found: { user: string; version: string }[] = []
  const seen = new Set([project])
  const queue = [{ dir: project, manifest, user: 'this project' }]
  for (const { dir, manifest, user } of queue) {
    const fields = [
      ...dependencyFields.map((field) => manifest[field]),
      dir === project ? manifest.devDependencies : undefined,
    ]
    const names = new Set(fields.flatMap((field) => Object.keys(field ?? {})))
    for (const name of names) {
      for (const parent of upwards(dir)) {
        const at = path.join(parent, 'node_modules', name)
        const dependency = await readManifest(at)
        if (!dependency) continue
        const real = await fsp.realpath(at)
        if (real === VITE_PACKAGE_DIR) break
        if (name === 'vite' && dependency.name === 'vite') {
          found.push({ user, version: `${dependency.version}` })
        } else if (!seen.has(real)) {
          seen.add(real)
          queue.push({ dir: real, manifest: dependency, user: name })
        }
        break
      }
    }
  }
  return found
}

/** Looks once, after the start and in no hurry. Processes started from here do not look again. */
export function warnAboutRealVite(): void {
  if (process.env.BLOOD_VITE_LOOKED) return
  process.env.BLOOD_VITE_LOOKED = '1'
  setTimeout(async () => {
    const found = await findRealVite(process.cwd()).catch(() => [])
    if (!found.length) return
    const users = found.map(({ user, version }) => `${user} (${version})`)
    console.warn(
      colors.yellow(
        `blood-vite is installed, but these get the real Vite: ${users.join(', ')}.\n` +
          `How to have only blood-vite: https://github.com/bona-sh/blood-vite#install`,
      ),
    )
  }, 1000).unref()
}
