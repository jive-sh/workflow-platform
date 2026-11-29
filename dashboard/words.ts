// Every figure and name the workflow views show, in words with its unit. Alex reads the views without telling colours
// apart, so each badge, slice and panel line says what it means in words.
import type { GraphStep } from "../src/graph"

const number = (value: number): string => value.toLocaleString("en-US")

/** "1.2 million", or the number itself below a million. */
export const millions = (value: number): string => (value >= 1_000_000 ? `${(value / 1_000_000).toFixed(1)} million` : number(value))

/** "1.2 M tokens", "35 k tokens", "812 tokens". */
export const tokenWords = (tokens: number): string =>
  tokens >= 1_000_000 ? `${(tokens / 1_000_000).toFixed(1)} M tokens` : tokens >= 1_000 ? `${Math.round(tokens / 1_000)} k tokens` : `${tokens} tokens`

/** "$12.40", "$0.83", "under $0.01". */
export const dollars = (usd: number): string => (usd > 0 && usd < 0.01 ? "under $0.01" : `$${usd.toFixed(2)}`)

/** "2 days 1 h", "23 min", "4 min 12 s". */
export const duration = (ms: number): string => {
  const seconds = Math.round(ms / 1000)
  const days = Math.floor(seconds / 86_400)
  const hours = Math.floor((seconds % 86_400) / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  const rest = seconds % 60
  if (days > 0) return hours > 0 ? `${days} day${days === 1 ? "" : "s"} ${hours} h` : `${days} day${days === 1 ? "" : "s"}`
  if (hours > 0) return minutes > 0 ? `${hours} h ${minutes} min` : `${hours} h`
  if (minutes > 0) return rest > 0 && minutes < 10 ? `${minutes} min ${rest} s` : `${minutes} min`
  return `${rest} s`
}

export { number }

/** A workflow's name in words: "matchAFunction" is "Match a function". */
export const workflowWords = (workflow: string): string => {
  const words = workflow
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
  return words.charAt(0).toUpperCase() + words.slice(1)
}

/** The platform's own worker services in words. An organization adds its own (`serviceWords`); any other is shown by its key. */
export const PLATFORM_SERVICE_WORDS: Readonly<Record<string, string>> = {
  AgentRunner: "agents",
  FileStore: "files",
  ProgramBuild: "program builds",
  Tasks: "tasks",
}

/** A step's declared access in words: what its code can use, and whose tasks it can read and change. */
export const accessWords = (step: GraphStep, serviceWords: Readonly<Record<string, string>> = {}): ReadonlyArray<string> => {
  if (step.workflow !== undefined)
    return [`Access: this step's code runs inside the ${workflowWords(step.workflow.name)} workflow, and each of its steps declares its own.`]
  const access = step.access
  if (access === undefined) return ["Access: not declared."]
  const list = (items: ReadonlyArray<string>) => (items.length === 0 ? "nothing" : items.join(", "))
  return [
    `Can use: ${list(access.services.map((service) => serviceWords[service] ?? PLATFORM_SERVICE_WORDS[service] ?? service))}.`,
    `Can read tasks of: ${list((access.tasks?.read ?? []).map(workflowWords))}.`,
    `Can change tasks of: ${list((access.tasks?.write ?? []).map(workflowWords))}.`,
  ]
}
