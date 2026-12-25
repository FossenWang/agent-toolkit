import { Effect } from "effect"

const PLUGIN = "warm-sessions"

export const logInfo = (event: string, fields: Record<string, unknown> = {}) =>
  Effect.logInfo(event, fields).pipe(Effect.annotateLogs({ plugin: PLUGIN }))

export const logDebug = (event: string, fields: Record<string, unknown> = {}) =>
  Effect.logDebug(event, fields).pipe(Effect.annotateLogs({ plugin: PLUGIN }))
