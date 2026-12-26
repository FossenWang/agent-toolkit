import { Rpc } from "@opencode/plugin/effect"
import { Schema } from "effect"

const Model = Schema.Struct({
  providerID: Schema.String,
  id: Schema.String,
  variant: Schema.optional(Schema.String),
})

const HitRate = Schema.Struct({
  latest: Schema.optional(Schema.Number),
  cumulative: Schema.optional(Schema.Number),
})

const LastPing = Schema.Struct({
  at: Schema.Number,
  result: Schema.Literals(["warm", "no_request", "cache_miss", "failed"]),
  hitRate: Schema.optional(Schema.Number),
  durationMs: Schema.Number,
  missStreak: Schema.optional(Schema.Number),
  error: Schema.optional(Schema.String),
})

/** 当前 context 中一条有效 assistant 请求（面板趋势与明细用）。 */
const RequestSummary = Schema.Struct({
  /** 在 `session.context` 的 messages 数组里的下标（对应上下文面板的 messages[n]）。 */
  index: Schema.Number,
  id: Schema.optional(Schema.String),
  at: Schema.Number,
  input: Schema.Number,
  cacheRead: Schema.Number,
  cacheWrite: Schema.Number,
  output: Schema.Number,
  total: Schema.Number,
  hitRate: Schema.Number,
})

export const Snapshot = Schema.Struct({
  sessionID: Schema.String,
  enabled: Schema.Boolean,
  phase: Schema.Literals(["off", "scheduled", "stopped"]),
  stopReason: Schema.optional(Schema.String),
  model: Schema.optional(Model),
  intervalMs: Schema.Number,
  durationMs: Schema.Number,
  intervalSource: Schema.Literals(["model", "global"]),
  minHitRate: Schema.Number,
  requestAnchorAt: Schema.optional(Schema.Number),
  pingAnchorAt: Schema.optional(Schema.Number),
  nextPingAt: Schema.optional(Schema.Number),
  expiresAt: Schema.optional(Schema.Number),
  missStreak: Schema.Number,
  hitRate: Schema.optional(HitRate),
  lastPing: Schema.optional(LastPing),
  requests: Schema.Array(RequestSummary),
})

export type Snapshot = typeof Snapshot.Type

export const ButtonState = Schema.Struct({
  sessionID: Schema.String,
  phase: Schema.Literals(["off", "scheduled", "stopped"]),
  hitRate: Schema.optional(HitRate),
})

export type ButtonState = typeof ButtonState.Type

const SessionInput = Schema.Struct({ sessionID: Schema.String })
const EmptyOutput = Schema.Struct({})
const Failed = Schema.Struct({ message: Schema.String })

export const WarmRpc = Rpc.define({
  id: "warm-sessions",
  methods: {
    status: {
      input: SessionInput,
      output: ButtonState,
      errors: { failed: Failed },
    },
    snapshot: {
      input: SessionInput,
      output: Snapshot,
      errors: { failed: Failed },
    },
    enable: {
      input: SessionInput,
      output: EmptyOutput,
      errors: { failed: Failed },
    },
    disable: {
      input: SessionInput,
      output: EmptyOutput,
      errors: { failed: Failed },
    },
  },
  events: {
    changed: {
      schema: ButtonState,
    },
  },
})
