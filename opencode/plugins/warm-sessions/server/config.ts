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

const UNIT_MS: Record<string, number> = {
  ms: 1,
  millisecond: 1,
  milliseconds: 1,
  s: 1000,
  second: 1000,
  seconds: 1000,
  m: 60_000,
  minute: 60_000,
  minutes: 60_000,
  h: 3_600_000,
  hour: 3_600_000,
  hours: 3_600_000,
  d: 86_400_000,
  day: 86_400_000,
  days: 86_400_000,
}
const UNIT_PATTERN = Object.keys(UNIT_MS)
  .sort((left, right) => right.length - left.length)
  .join("|")
const DURATION_PATTERN = new RegExp(`^(\\d+(?:\\.\\d+)?)\\s*(${UNIT_PATTERN})$`, "i")

function parseDuration(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? value : undefined
  if (typeof value !== "string") return undefined
  const match = DURATION_PATTERN.exec(value.trim())
  if (!match) return undefined
  const amount = Number(match[1])
  const unit = (match[2] ?? "").toLowerCase()
  const multiplier = UNIT_MS[unit]
  if (multiplier === undefined) return undefined
  const ms = amount * multiplier
  return Number.isFinite(ms) && ms > 0 ? ms : undefined
}

const DurationOption = Schema.Union([
  Schema.Number.check(Schema.isFinite(), Schema.isGreaterThan(0)),
  Schema.String.check(Schema.isPattern(DURATION_PATTERN)),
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
  const toMs = (value: string | number | undefined, field: string): number | undefined => {
    if (value === undefined) return undefined
    const ms = parseDuration(value)
    if (ms === undefined) throw new Error(`无效的时长配置：${field}=${String(value)}`)
    return ms
  }

  const models: Record<string, WarmModelConfig> = {}
  for (const [key, value] of Object.entries(raw.models ?? {})) {
    const intervalMs = toMs(value.interval, `models.${key}.interval`)
    const durationMs = toMs(value.duration, `models.${key}.duration`)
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
    intervalMs: toMs(raw.interval, "interval") ?? DEFAULTS.intervalMs,
    durationMs: toMs(raw.duration, "duration") ?? DEFAULTS.durationMs,
    minHitRate: raw.minHitRate ?? DEFAULTS.minHitRate,
    models,
  }
}
