import {
  isModelRef,
  pingEvidenceOf,
  type HitRate,
  type ModelRef,
  type PingSummary,
  type StopReason,
} from "../warmth.ts"
import type { WarmSettings } from "../config.ts"

export type TitleMark = "🌞" | "💤"

export type SessionState = {
  enabled: boolean
  /** 最后一次成功 ping 的时间锚点；持久化。 */
  pingAnchorAt?: number
  /** ping 锚点所属模型；与 pingAnchorAt 成对，持久化。 */
  pingModel?: ModelRef
  /** 最近一次确认的请求锚点（Step.Streamed / 成功或带 usage 的 assistant）；乐观锚点失败时回退到这里。仅内存，不持久化。 */
  requestAnchorAt?: number
  /** 确认请求锚点所属模型；仅内存。 */
  requestAnchorModel?: ModelRef
  /** 最近一次真实模型请求的 dispatch 时刻；Step.Started 写入。 */
  lastRequestAt?: number
  /** 最近请求的模型；仅内存。 */
  lastRequestModel?: ModelRef
  /** 响应体是否正在流式返回（Step.Started → Step.Streamed）；tool 相位不单独建模。 */
  requestStreaming: boolean
  /** 连续 ping 缓存未命中次数；仅内存，不持久化。 */
  missStreak: number
  /** 已停止保温（原因只进日志）；仅用于推导标题标记。 */
  stopped: boolean
  /** 最近一次停止原因；仅内存，不持久化。 */
  stopReason?: StopReason
  /** 最近一次 ping 结果摘要；仅内存，不持久化。 */
  lastPing?: PingSummary
  /** 当前 context 的命中率摘要；仅内存，不持久化。 */
  hitRate?: HitRate
  /** 当前 context 命中率累计分子/分母；仅内存，用于增量更新。 */
  hitRateReadSum: number
  hitRateTotalSum: number
}

/** 会话状态的持久化子集。 */
export type StoredState = Pick<SessionState, "enabled" | "pingAnchorAt" | "pingModel">

export type WarmSession = {
  id: string
  state: SessionState
  settings: WarmSettings
  /** 上次成功写入的标题标记；仅内存，不持久化。 */
  appliedMark?: TitleMark
}

export type RequestAnchors = Pick<
  SessionState,
  "requestAnchorAt" | "requestAnchorModel" | "lastRequestAt" | "lastRequestModel" | "requestStreaming"
> & {
  hitRate?: HitRate
  hitRateReadSum?: number
  hitRateTotalSum?: number
}

export function stateOf(stored: StoredState, anchors: RequestAnchors): SessionState {
  return {
    enabled: stored.enabled,
    pingAnchorAt: stored.pingAnchorAt,
    pingModel: stored.pingModel,
    requestAnchorAt: anchors.requestAnchorAt,
    requestAnchorModel: anchors.requestAnchorModel,
    lastRequestAt: anchors.lastRequestAt,
    lastRequestModel: anchors.lastRequestModel,
    requestStreaming: anchors.requestStreaming,
    missStreak: 0,
    stopped: false,
    stopReason: undefined,
    lastPing: undefined,
    hitRate: anchors.hitRate,
    hitRateReadSum: anchors.hitRateReadSum ?? 0,
    hitRateTotalSum: anchors.hitRateTotalSum ?? 0,
  }
}

export const isStoredState = (value: unknown): value is StoredState => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (typeof record.enabled !== "boolean") return false
  if (
    record.pingAnchorAt !== undefined &&
    !(typeof record.pingAnchorAt === "number" && Number.isFinite(record.pingAnchorAt))
  ) {
    return false
  }
  if (record.pingModel !== undefined && !isModelRef(record.pingModel)) return false
  if (record.pingModel !== undefined && record.pingAnchorAt === undefined) return false
  return true
}

export const snapshotOf = (state: SessionState): StoredState => {
  const ping = pingEvidenceOf(state)
  return {
    enabled: state.enabled,
    ...(ping === undefined ? {} : { pingAnchorAt: ping.at, pingModel: ping.model }),
  }
}

export function dropEvidence(session: WarmSession): void {
  const { state } = session
  state.requestAnchorAt = undefined
  state.requestAnchorModel = undefined
  state.pingAnchorAt = undefined
  state.pingModel = undefined
  state.lastRequestAt = undefined
  state.lastRequestModel = undefined
  state.requestStreaming = false
  state.missStreak = 0
}
