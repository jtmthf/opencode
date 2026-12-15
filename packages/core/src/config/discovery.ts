export * as ConfigDiscovery from "./discovery.js"

import path from "path"
import { Effect } from "effect"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { Environment } from "../environment/index.js"
import { Location } from "../location.js"
import { Project } from "../project.js"
import { AbsolutePath } from "../schema.js"
import type { Options } from "../config.js"
import { ConfigHost } from "#config-host"

export const names = ["opencode.json", "opencode.jsonc"]

/** Eligible sources in priority order, including paths that may appear later. */
export interface Sources {
  readonly system?: { readonly path: AbsolutePath; readonly present: boolean }
  /** macOS MDM managed preferences plist (`ai.opencode.managed`), when one is deployed. */
  readonly preferences?: AbsolutePath
  /** Read the Windows Group Policy registry key (`HKLM\SOFTWARE\Policies\opencode`). */
  readonly registry?: boolean
  readonly global?: AbsolutePath
  readonly explicit?: AbsolutePath
  readonly direct: readonly AbsolutePath[]
  readonly project: readonly { readonly path: AbsolutePath; readonly present: boolean }[]
  readonly claude: readonly AbsolutePath[]
  readonly agents: readonly AbsolutePath[]
}

/** Platform system configuration directory (`/Library/Application Support/opencode`, `/etc/opencode`, `C:\ProgramData\opencode`). */
export function systemDirectory(
  platform: NodeJS.Platform = process.platform,
  windowsDirectory = ConfigHost.windowsDirectory,
) {
  if (platform === "darwin") return AbsolutePath.make("/Library/Application Support/opencode")
  // ProgramData on the drive Windows runs from, never `%ProgramData%`: whoever launches OpenCode sets its environment,
  // and managed policy must not follow it.
  if (platform === "win32")
    return AbsolutePath.make(path.win32.join(path.win32.parse(windowsDirectory()).root, "ProgramData", "opencode"))
  return AbsolutePath.make("/etc/opencode")
}

/** macOS MDM managed preferences plists, most specific first; the first one present wins. */
export function preferencePaths(user: string) {
  const machine = AbsolutePath.make("/Library/Managed Preferences/ai.opencode.managed.plist")
  // Anything but one path segment could point the per-user plist outside Managed Preferences.
  if (!user || user === "." || user === ".." || /[/\0]/.test(user)) return [machine]
  return [AbsolutePath.make(path.posix.join("/Library/Managed Preferences", user, "ai.opencode.managed.plist")), machine]
}

// Keys macOS and MDM profiles inject into managed preferences that are not OpenCode config.
const preferenceMetadata = new Set([
  "PayloadDisplayName",
  "PayloadIdentifier",
  "PayloadType",
  "PayloadUUID",
  "PayloadVersion",
  "_manualProfile",
])

/** Removes MDM payload metadata from `plutil -convert json` output. */
export function stripPreferenceMetadata(json: string) {
  const parsed: unknown = JSON.parse(json)
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return json
  return JSON.stringify(Object.fromEntries(Object.entries(parsed).filter(([key]) => !preferenceMetadata.has(key))))
}

/** Windows Group Policy key whose `Config` string value holds managed config; only administrators can write HKLM. */
export const registryKey = "HKLM\\SOFTWARE\\Policies\\opencode"

/** What project discovery reads: a file's text, a directory's entries and a path's type, following symlinks. */
export interface Files {
  readonly resolve: (target: string) => Effect.Effect<string>
  readonly type: (target: string) => Effect.Effect<Environment.FileType | undefined>
  readonly isDir: (target: string) => Effect.Effect<boolean>
  readonly isFile: (target: string) => Effect.Effect<boolean>
  /** The canonical path of an existing file or directory, or undefined when there is none. */
  readonly realPath: (target: string) => Effect.Effect<string | undefined>
  readonly list: (target: string) => Effect.Effect<readonly Environment.DirEntry[] | undefined>
  readonly readDirectory: (target: string) => Effect.Effect<readonly string[] | undefined>
  readonly readText: (target: string) => Effect.Effect<string | undefined>
  readonly up: (options: { readonly targets: readonly string[]; readonly start: string }) => Effect.Effect<string[]>
}

const fileTypes = { File: "file", Directory: "directory", SymbolicLink: "symlink" } as const

const hostFiles = (fs: FSUtil.Interface): Files => {
  const type = (target: string) =>
    fs.stat(target).pipe(
      Effect.map(
        (info): Environment.FileType =>
          info.type in fileTypes ? fileTypes[info.type as keyof typeof fileTypes] : "other",
      ),
      Effect.orElseSucceed(() => undefined),
    )
  return {
    resolve: fs.resolve,
    type,
    isDir: fs.isDir,
    isFile: fs.isFile,
    realPath: (target) => fs.realPath(target).pipe(Effect.orElseSucceed(() => undefined)),
    list: (target) =>
      fs.readDirectoryEntries(target).pipe(
        Effect.map((entries) =>
          entries.map(
            (entry): Environment.DirEntry => ({
              name: entry.name,
              type: entry.type in fileTypes ? fileTypes[entry.type as keyof typeof fileTypes] : "other",
            }),
          ),
        ),
        Effect.orElseSucceed(() => undefined),
      ),
    readDirectory: (target) => fs.readDirectory(target).pipe(Effect.orElseSucceed(() => undefined)),
    readText: (target) => fs.readFileStringSafe(target).pipe(Effect.orElseSucceed(() => undefined)),
    up: (options) =>
      fs.up({ targets: [...options.targets], start: options.start }).pipe(Effect.orElseSucceed(() => [])),
  }
}

const environmentFiles = (environment: Environment.Interface): Files => {
  const rules = environment.path
  const type = (target: string) =>
    Environment.typeFollowing(environment.files, target).pipe(Effect.orElseSucceed(() => undefined))
  const up = Effect.fn("ConfigDiscovery.up")(function* (options: {
    readonly targets: readonly string[]
    readonly start: string
  }) {
    const found: string[] = []
    let current = rules.resolve(options.start)
    while (true) {
      for (const target of options.targets) {
        const candidate = rules.join(current, target)
        if ((yield* type(candidate)) !== undefined) found.push(candidate)
      }
      const parent = rules.dirname(current)
      if (parent === current) return found
      current = parent
    }
  })
  return {
    resolve: (target) => Effect.succeed(rules.resolve(target)),
    type,
    isDir: (target) => type(target).pipe(Effect.map((found) => found === "directory")),
    isFile: (target) => type(target).pipe(Effect.map((found) => found === "file")),
    realPath: (target) =>
      type(target).pipe(Effect.map((found) => (found === undefined ? undefined : rules.resolve(target)))),
    list: (target) => environment.files.list(target).pipe(Effect.orElseSucceed(() => undefined)),
    readDirectory: (target) =>
      environment.files.list(target).pipe(
        Effect.map((entries) => entries.map((entry) => entry.name)),
        Effect.orElseSucceed(() => undefined),
      ),
    readText: (target) =>
      environment.files.read(target).pipe(
        Effect.map((file) => new TextDecoder().decode(file.bytes)),
        Effect.orElseSucceed(() => undefined),
      ),
    up,
  }
}

/**
 * The files project discovery reads. On a local Location they are the host's. On a remote one, the project lives
 * in the Location's environment, while the server's own directories (global config, data, cache and state,
 * `~/.claude`, `~/.agents` and the system config) stay on the host, so each path is read where it lives.
 */
export const files = Effect.gen(function* () {
  const fs = yield* FSUtil.Service
  const environment = yield* Environment.Service
  const host = hostFiles(fs)
  if (environment.local || !environment.available) return host
  const global = yield* Global.Service
  const roots = [
    global.config,
    global.data,
    global.cache,
    global.state,
    path.join(global.home, ".claude"),
    path.join(global.home, ".agents"),
    systemDirectory(),
  ]
  const hostRoots = [...roots, ...(yield* Effect.forEach(roots, fs.resolve))]
  const remote = environmentFiles(environment)
  const onHost = (target: string) => hostRoots.some((root) => FSUtil.contains(root, path.resolve(target)))
  const pick =
    <A>(read: (files: Files) => (target: string) => A) =>
    (target: string) =>
      read(onHost(target) ? host : remote)(target)
  return {
    resolve: pick((files) => files.resolve),
    type: pick((files) => files.type),
    isDir: pick((files) => files.isDir),
    isFile: pick((files) => files.isFile),
    realPath: pick((files) => files.realPath),
    list: pick((files) => files.list),
    readDirectory: pick((files) => files.readDirectory),
    readText: pick((files) => files.readText),
    up: (options) => (onHost(options.start) ? host : remote).up(options),
  } satisfies Files
})

/** The project's personal config dir under the global config dir, layered above the repo's own `.opencode` dirs. */
export const overlay = Effect.fn("ConfigDiscovery.overlay")(function* (options?: Options) {
  const fs = yield* FSUtil.Service
  const global = yield* Global.Service
  const location = yield* Location.Service
  if (options?.global === false || options?.project === false || location.project.id === Project.ID.global) return
  const directory = AbsolutePath.make(path.join(global.config, "project", location.project.id))
  return { path: directory, present: yield* fs.isDir(directory) }
})

export const discover = Effect.fn("ConfigDiscovery.discover")(function* (options?: Options) {
  const fs = yield* FSUtil.Service
  const project = yield* files
  const global = yield* Global.Service
  const location = yield* Location.Service
  const system = (() => {
    if (options?.system === false) return
    if (typeof options?.system === "string") return AbsolutePath.make(path.resolve(options.system))
    return systemDirectory()
  })()
  const globalDirectory = AbsolutePath.make(global.config)
  const globalAgentsDirectory = AbsolutePath.make(path.join(global.home, ".agents"))
  const globalClaudeDirectory = AbsolutePath.make(path.join(global.home, ".claude"))
  const configDirectories = [...(system ? [system] : []), globalDirectory]
  const globalRoots = yield* Effect.forEach(
    [...configDirectories, globalClaudeDirectory, globalAgentsDirectory],
    (item) => fs.resolve(item),
    { concurrency: "unbounded" },
  )
  const current = yield* project.resolve(location.directory)
  // The global config dir is also the server's base configuration location, so it reads its own nested
  // project entries but never its ancestors'.
  const directories =
    options?.project === false
      ? []
      : globalRoots.slice(0, configDirectories.length).includes(current)
        ? [location.directory]
        : yield* project.up({ targets: ["."], start: location.directory })
  const candidates = [".claude", ".agents", ".opencode", ...names.toReversed()]
  const discovered = yield* Effect.forEach(
    directories,
    (directory) =>
      Effect.gen(function* () {
        // Resolve the parent too: missing children must honor symlinked global roots.
        const parent = directory === location.directory ? current : yield* project.resolve(directory)
        // One directory listing skips realpath and stat on absent candidates; sandboxes that deny
        // listing an ancestor fall back to probing each candidate directly.
        const entries = yield* project
          .readDirectory(parent)
          .pipe(Effect.map((list) => list && new Set(list.map((entry) => entry.toLowerCase()))))
        return yield* Effect.forEach(
          candidates,
          (name) => {
            const item = AbsolutePath.make(path.join(directory, name))
            if (entries && !entries.has(name.toLowerCase())) {
              return Effect.succeed({ item, resolved: path.resolve(parent, name), missing: true })
            }
            return project
              .resolve(path.join(parent, name))
              .pipe(Effect.map((resolved) => ({ item, resolved, missing: false })))
          },
          { concurrency: "unbounded" },
        )
      }),
    { concurrency: "unbounded" },
  ).pipe(
    Effect.map((items) => items.flat()),
    Effect.orDie,
  )

  const globalEnabled = options?.global !== false
  const globalFiles = yield* Effect.forEach(
    configDirectories.flatMap((directory) => names.map((name) => path.join(directory, name))),
    (file) => fs.resolve(file),
    { concurrency: "unbounded" },
  )
  // Global sources must not re-enter through the project walk.
  const visibleEntries = discovered.filter((entry) =>
    globalEnabled
      ? !globalRoots.includes(entry.resolved) && !globalFiles.includes(entry.resolved)
      : !globalRoots.some((root) => entry.resolved === root || entry.resolved.startsWith(root + path.sep)),
  )
  const visible = visibleEntries.map((entry) => entry.item)

  // A custom system directory replaces platform discovery, so it also skips host MDM preferences and Group Policy.
  const platformManaged = globalEnabled && (options?.system ?? true) === true
  const preferences =
    platformManaged && process.platform === "darwin"
      ? (yield* Effect.filter(preferencePaths(ConfigHost.userName()), fs.isFile)).at(0)
      : undefined

  return {
    system: globalEnabled && system ? { path: system, present: yield* fs.isDir(system) } : undefined,
    preferences,
    registry: platformManaged && process.platform === "win32",
    global: globalEnabled ? globalDirectory : undefined,
    explicit: options?.file ? AbsolutePath.make(path.resolve(options.file)) : undefined,
    direct: visible.filter((item) => ![".agents", ".claude", ".opencode"].includes(path.basename(item))).toReversed(),
    project: yield* Effect.forEach(
      visibleEntries.filter((entry) => path.basename(entry.item) === ".opencode").toReversed(),
      (entry) =>
        entry.missing
          ? Effect.succeed({ path: entry.item, present: false })
          : project.isDir(entry.item).pipe(Effect.map((present) => ({ path: entry.item, present }))),
      { concurrency: "unbounded" },
    ),
    claude:
      options?.claude === false
        ? []
        : [
            ...new Set([
              ...(globalEnabled ? [globalClaudeDirectory] : []),
              ...visible.filter((item) => path.basename(item) === ".claude").toReversed(),
            ]),
          ],
    agents: [
      ...new Set([
        ...(globalEnabled ? [globalAgentsDirectory] : []),
        ...visible.filter((item) => path.basename(item) === ".agents").toReversed(),
      ]),
    ],
  } satisfies Sources
})
