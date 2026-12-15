export * as SkillScan from "./skill-scan.js"

import { FSUtil } from "@opencode/util/fs-util"
import path from "path"
import { Effect } from "effect"
import { ConfigDiscovery } from "../discovery.js"

const MAX_DEPTH = 6

export const ignore = [...FSUtil.ignoreGlobs, "**/.*", "**/.*/**"]

export const scan = Effect.fn("SkillScan.scan")(function* (root: string) {
  const files = yield* ConfigDiscovery.files
  const found: string[] = []
  const queue = [{ directory: root, depth: 0 }]
  for (const item of queue) {
    const entries = (yield* files.list(item.directory)) ?? []
    const children = yield* Effect.forEach(
      entries.filter((entry) => !entry.name.startsWith(".") && !FSUtil.ignoredDirectories.includes(entry.name)),
      (entry) => {
        const target = path.join(item.directory, entry.name)
        if (entry.type !== "symlink") return Effect.succeed({ name: entry.name, path: target, type: entry.type })
        return files
          .type(target)
          .pipe(Effect.map((type) => ({ name: entry.name, path: target, type: type ?? ("other" as const) })))
      },
    )
    const skill = children.find((child) => child.type === "file" && child.name === "SKILL.md")
    if (skill) {
      found.push(skill.path)
      continue
    }
    if (item.depth === 0)
      found.push(
        ...children.filter((child) => child.type === "file" && child.name.endsWith(".md")).map((child) => child.path),
      )
    if (item.depth < MAX_DEPTH)
      queue.push(
        ...children
          .filter((child) => child.type === "directory")
          .map((child) => ({ directory: child.path, depth: item.depth + 1 })),
      )
  }
  return found.toSorted()
})
