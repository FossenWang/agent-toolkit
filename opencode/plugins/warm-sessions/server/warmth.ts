import type { WarmWindow } from "./config.ts"
import type { ContextMessage, TokenUsageInfo } from "./session/api.ts"

export const MISS_TOLERANCE = 1

export type ModelRef = { providerID: string; id: string; variant?: string }

export type PingEvidence = { at: number; model: ModelRef }

export type StopReason =
  | "no_request"
  | "expired"
  | "idle"
  | "compacted"
  | "cache_miss"
  | "ping_failed"
  | "model_changed"
  | "model_disallowed"

type PingMissLog = { read: number; total: number; hit: number; minHitRate: number }

type PingResult = { kind: "warm" } | { kind: "stop"; reason: "no_request" | "cache_miss"; log?: PingMissLog }

type WarmthResult = { kind: "warm"; at: number } | { kind: "stop"; reason: "no_request" | "idle" | "expired" }

export type PingSummary = {
  at: number
  result: "warm" | "no_request" | "cache_miss" | "failed"
  hitRate?: number
  durationMs: number
  missStreak?: number
  error?: string
}

export type HitRate = {
  latest?: number
  cumulative?: number
}

export const isModelRef = (value: unknown): value is ModelRef => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return (
    typeof record.providerID === "string" &&
    typeof record.id === "string" &&
    (record.variant === undefined || typeof record.variant === "string")
  )
}

export const pingEvidenceOf = (state: { pingAnchorAt?: number; pingModel?: ModelRef }): PingEvidence | undefined =>
  state.pingAnchorAt !== undefined && state.pingModel !== undefined
    ? { at: state.pingAnchorAt, model: state.pingModel }
    : undefined

export const usageTotal = (usage: TokenUsageInfo): number =>
  usage.input + usage.cache.read + usage.cache.write

/** 当前 context 的命中率摘要：最近一条有效 assistant 消息 + 全部有效 assistant 消息累计。 */
export function computeHitRate(messages: readonly ContextMessage[]): {
  hitRate?: HitRate
  readSum: number
  totalSum: number
} {
  let latest: number | undefined
  let readSum = 0
  let totalSum = 0
  for (const message of messages) {
    if (message.type !== "assistant" || message.tokens == null) continue
    const total = usageTotal(message.tokens)
    if (total <= 0) continue
    latest = message.tokens.cache.read / total
    readSum += message.tokens.cache.read
    totalSum += total
  }
  const hitRate: HitRate = {
    ...(latest === undefined ? {} : { latest }),
    ...(totalSum === 0 ? {} : { cumulative: readSum / totalSum }),
  }
  return {
    ...(latest === undefined && totalSum === 0 ? {} : { hitRate }),
    readSum,
    totalSum,
  }
}

const modelVariant = (model: ModelRef) => model.variant ?? "default"

export const sameModel = (left: ModelRef | undefined, right: ModelRef | undefined): boolean =>
  left !== undefined &&
  right !== undefined &&
  left.providerID === right.providerID &&
  left.id === right.id &&
  modelVariant(left) === modelVariant(right)

export const sameOptionalModel = (left: ModelRef | undefined, right: ModelRef | undefined): boolean =>
  left === undefined ? right === undefined : right !== undefined && sameModel(left, right)

/** ping 证据只有模型匹配才有效；缺模型等价于没有锚点。 */
export function validPingEvidence(
  ping: PingEvidence | undefined,
  model: ModelRef | undefined,
): PingEvidence | undefined {
  return ping !== undefined && sameModel(ping.model, model) ? ping : undefined
}

export function modelFieldsOf(model: ModelRef | undefined) {
  return model === undefined ? {} : { providerID: model.providerID, modelID: model.id }
}

export function pingLogFields(usage: TokenUsageInfo, minHitRate: number) {
  const total = usageTotal(usage)
  return {
    input: usage.input,
    output: usage.output,
    reasoning: usage.reasoning,
    cacheRead: usage.cache.read,
    cacheWrite: usage.cache.write,
    total,
    hitRate: total === 0 ? 0 : usage.cache.read / total,
    minHitRate,
  }
}

/** 只用 ping 自己的 usage 判断命中；分母就是这次 ping 的完整 prompt。 */
export const evaluatePing = (usage: TokenUsageInfo, minHitRate: number): PingResult => {
  const total = usageTotal(usage)
  if (total <= 0) return { kind: "stop", reason: "no_request" }

  const hit = usage.cache.read / total
  if (hit < minHitRate) {
    return {
      kind: "stop",
      reason: "cache_miss",
      log: { read: usage.cache.read, total, hit, minHitRate },
    }
  }

  return { kind: "warm" }
}

type WarmthState = { requestAnchorAt?: number; lastRequestAt?: number; pingAnchorAt?: number }

export const evaluateWarmth = (
  state: WarmthState,
  now: number,
  window: WarmWindow,
  grace: number,
): WarmthResult => {
  const requestAt = state.lastRequestAt ?? state.requestAnchorAt
  if (requestAt === undefined) {
    return { kind: "stop", reason: "no_request" }
  }
  if (now >= requestAt + window.durationMs) return { kind: "stop", reason: "idle" }

  const cacheAt = Math.max(requestAt, state.pingAnchorAt ?? requestAt)
  if (now >= cacheAt + window.intervalMs + grace) {
    return { kind: "stop", reason: "expired" }
  }
  return { kind: "warm", at: cacheAt }
}
