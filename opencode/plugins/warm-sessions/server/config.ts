import { Schema } from "effect"

const DEFAULTS = {
  prompt: "This is a keep-alive request. Do not perform any work or use tools. Reply with exactly: OK",
  allow: false,
  warmOnFirstOutput: false,
  intervalMs: 8 * 60_000,
  durationMs: 180 * 60_000,
  /** 部分 miss 比例阈值；日志 ping 样本呈双峰（命中 ≥0.91、miss ≤0.03），保留 0.8，两侧余量都足够。 */
  minHitRate: 0.8,
} as const

export type WarmWindow = { durationMs: number; intervalMs: number }

type WarmModelConfig = Partial<WarmWindow> & { allow?: boolean; warmOnFirstOutput?: boolean }

export type WarmConfig = WarmWindow & {
  allow: boolean
  warmOnFirstOutput: boolean
  prompt: string
  minHitRate: number
  /** `providerID/modelID` -> 覆盖全局策略。 */
  models: Record<string, WarmModelConfig>
}

export type IntervalSource = "model" | "global"

export type WarmSettings = WarmWindow & {
  allow: boolean
  warmOnFirstOutput: boolean
  intervalSource: IntervalSource
}

function parseDuration(value: unknown, fallback?: number): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value
  if (typeof value !== "string") return fallback
  const match = /^(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|seconds?|m|minutes?|h|hours?|d|days?)$/i.exec(value.trim())
  if (!match) return fallback
  const amount = Number(match[1])
  const unit = (match[2] ?? "").toLowerCase()
  const ms = unit.startsWith("ms")
    ? 1
    : unit.startsWith("s")
      ? 1000
      : unit.startsWith("m")
        ? 60_000
        : unit.startsWith("h")
          ? 3_600_000
          : 86_400_000
  return amount * ms
}

const DurationOption = Schema.Union([
  Schema.Number.check(Schema.isFinite(), Schema.isGreaterThan(0)),
  Schema.String.check(
    Schema.isPattern(/^(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|seconds?|m|minutes?|h|hours?|d|days?)$/i),
  ),
])

const ModelOptions = Schema.Struct({
  allow: Schema.optional(Schema.Boolean),
  warmOnFirstOutput: Schema.optional(Schema.Boolean),
  interval: Schema.optional(DurationOption),
  duration: Schema.optional(DurationOption),
})

const Options = Schema.Struct({
  prompt: Schema.optional(Schema.String.check(Schema.isNonEmpty())),
  allow: Schema.optional(Schema.Boolean),
  warmOnFirstOutput: Schema.optional(Schema.Boolean),
  interval: Schema.optional(DurationOption),
  duration: Schema.optional(DurationOption),
  minHitRate: Schema.optional(Schema.Number.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(1))),
  models: Schema.optional(
    Schema.Record(Schema.String.check(Schema.isPattern(/^[^/]+\/.+$/)), ModelOptions),
  ),
})

const decodeOptions = Schema.decodeUnknownSync(Options)

export function readConfig(options: Readonly<Record<string, unknown>> | undefined): WarmConfig {
  const raw = decodeOptions(options ?? {}, { onExcessProperty: "error" })
  const toMs = (value: string | number | undefined): number | undefined =>
    value === undefined ? undefined : typeof value === "number" ? value : parseDuration(value)!

  const models: Record<string, WarmModelConfig> = {}
  for (const [key, value] of Object.entries(raw.models ?? {})) {
    const intervalMs = toMs(value.interval)
    const durationMs = toMs(value.duration)
    models[key] = {
      ...(value.allow === undefined ? {} : { allow: value.allow }),
      ...(value.warmOnFirstOutput === undefined ? {} : { warmOnFirstOutput: value.warmOnFirstOutput }),
      ...(intervalMs === undefined ? {} : { intervalMs }),
      ...(durationMs === undefined ? {} : { durationMs }),
    }
  }

  return {
    prompt: raw.prompt ?? DEFAULTS.prompt,
    allow: raw.allow ?? DEFAULTS.allow,
    warmOnFirstOutput: raw.warmOnFirstOutput ?? DEFAULTS.warmOnFirstOutput,
    intervalMs: toMs(raw.interval) ?? DEFAULTS.intervalMs,
    durationMs: toMs(raw.duration) ?? DEFAULTS.durationMs,
    minHitRate: raw.minHitRate ?? DEFAULTS.minHitRate,
    models,
  }
}
