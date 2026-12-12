import type { Plugin } from "@opencode/plugin"
import type { FallbackPluginConfig } from "./types"
import { DEFAULT_CONFIG, RECONNECT_AGENT } from "./constants"
import { readFallbackModels } from "./config-reader"
import { isRetryableError } from "./error-classifier"
import { logError, logInfo } from "./logger"

type Context = Plugin.Context
type Session = Awaited<ReturnType<Context["session"]["get"]>>
type Model = NonNullable<Session["model"]>
type SessionID = Session["id"]
type PromptEvent = Parameters<Parameters<Context["session"]["hook"]>[1]>[0] & { messageID: string }
type Event = ReturnType<Context["event"]["subscribe"]> extends AsyncIterable<infer T> ? T : never
type Resume = (sessionID: SessionID, model: Model, agent: string, signal: AbortSignal, dispatched: () => void) => Promise<void>
export type ReconnectStatus = {
	sessionID: string
	state: "waiting" | "attempting" | "recovered" | "stopped"
	model?: string
	round?: number
	delayMs?: number
	nextRetryAt?: number
	reason?: string
}

const SESSION_TTL_MS = 30 * 60 * 1000
const MAX_TIMER_MS = 2_147_483_647
const modelKey = (model: Model) => `${model.providerID}/${model.id}`

interface Turn {
	sessionID: SessionID
	owner: symbol
	messageID: string
	controller: AbortController
	lastAccess: number
	phase: "running" | "waiting" | "dispatching" | "stopped"
	primary?: Model
	backups: Model[]
	index: number
	round: number
	firstToken: boolean
	reconnecting: boolean
	timer?: ReturnType<typeof setTimeout>
	selfInterrupt: boolean
	sequence?: number
}

// Multiple plugin instances can subscribe to the same session in one process.
const turns = new Map<string, Turn>()
const pendingPrompts = new Map<string, { owner: symbol; messageID: string }>()

export function createReconnect(
	ctx: Context,
	config: Required<FallbackPluginConfig>,
	getAgents: () => Record<string, unknown>,
	resume: Resume,
	onStatus?: (status: ReconnectStatus) => void,
) {
	const intervalMs = config.reconnect_interval_seconds === 0 ? 0
		: Number.isFinite(config.reconnect_interval_seconds) && config.reconnect_interval_seconds > 0
			? Math.min(config.reconnect_interval_seconds * 1000, MAX_TIMER_MS)
			: DEFAULT_CONFIG.reconnect_interval_seconds * 1000
	const enabled = config.enabled && intervalMs > 0
	const owner = Symbol()
	let disposed = false
	const locationDirectory = ctx.location.directory
	const key = (sessionID: SessionID) => JSON.stringify([locationDirectory, sessionID])

	function clearTimer(turn: Turn) {
		clearTimeout(turn.timer)
		turn.timer = undefined
	}

	function stop(sessionID: SessionID, turn: Turn, state: "recovered" | "stopped" = "stopped", reason?: string) {
		const active = turn.phase !== "stopped"
		clearTimer(turn)
		turn.phase = "stopped"
		turn.controller.abort()
		if (active && sessionID && turn.reconnecting) {
			const model = turn.index >= 0 ? turn.backups[turn.index] : turn.primary
			onStatus?.({ sessionID, state, ...(model ? { model: modelKey(model) } : {}), round: turn.round, ...(reason === undefined ? {} : { reason }) })
		}
	}

	function beginPrompt({ sessionID, messageID }: Pick<PromptEvent, "sessionID" | "messageID">) {
		if (!enabled || disposed) return () => false
		const sessionKey = key(sessionID)
		const old = turns.get(sessionKey)
		if (old?.messageID === messageID || pendingPrompts.get(sessionKey)?.messageID === messageID) {
			return () => true
		}
		if (old) stop(sessionID, old)
		const admission = { owner, messageID }
		pendingPrompts.set(sessionKey, admission)
		return (session?: Session): boolean => {
			// A newer prompt, deletion or cleanup may have occurred during session.get.
			if (pendingPrompts.get(sessionKey) !== admission) return true
			pendingPrompts.delete(sessionKey)
			turns.delete(sessionKey)
			if (session?.agent !== RECONNECT_AGENT) return false
			const turn: Turn = {
				sessionID, owner, messageID,
				controller: new AbortController(), lastAccess: Date.now(), phase: "running",
				backups: [], index: -1, round: 0, firstToken: false, reconnecting: false, selfInterrupt: false,
			}
			if (session.model) setPrimary(turn, session.model)
			turns.set(sessionKey, turn)
			return true
		}
	}

	function setPrimary(turn: Turn, model: Model) {
		if (turn.primary) return
		turn.primary = model
		if (config.reconnect_strategy !== "chain") return
		const local = readFallbackModels(RECONNECT_AGENT, getAgents())
		const models = local.length ? local : typeof config.fallback_models === "string"
			? [config.fallback_models] : config.fallback_models
		const seen = new Set([modelKey(model)])
		for (const candidate of models) {
			if (typeof candidate !== "string" || seen.has(candidate)) continue
			const separator = candidate.indexOf("/")
			if (separator <= 0 || separator === candidate.length - 1) continue
			seen.add(candidate)
			turn.backups.push({ providerID: candidate.slice(0, separator), id: candidate.slice(separator + 1) } as Model)
		}
	}

	function retryable(error: unknown) {
		return isRetryableError(error, config.retry_on_errors, config.retryable_error_patterns)
	}

	async function interrupt(sessionID: SessionID, turn: Turn) {
		turn.selfInterrupt = true
		try {
			const result = await ctx.session.interrupt({ sessionID, resume: false }, { signal: turn.controller.signal })
			if (!result.interrupted) turn.selfInterrupt = false
		} catch (error) {
			turn.selfInterrupt = false
			if (!turn.controller.signal.aborted) logError("Reconnect could not interrupt execution", { sessionID, error: String(error) })
			return false
		}
		return true
	}

	function onFailure(sessionID: SessionID, turn: Turn, source: string, shouldInterrupt = false) {
		if (turn.phase !== "running") return
		clearTimer(turn)
		if (!turn.primary) {
			stop(sessionID, turn)
			logError("Reconnect has no primary model", { sessionID, source })
			return
		}
		turn.phase = "waiting"
		turn.reconnecting = true
		const next = turn.index + 1
		const isBackup = next < turn.backups.length
		turn.index = isBackup ? next : -1
		const model = isBackup ? turn.backups[next] : turn.primary
		const delayMs = isBackup ? 0 : intervalMs
		if (!isBackup) turn.round++
		onStatus?.({ sessionID, state: "waiting", model: modelKey(model), round: turn.round, delayMs, nextRetryAt: Date.now() + delayMs })
		logInfo("Reconnect retry scheduled", { sessionID, source, model: modelKey(model), delayMs, round: turn.round })
		const interrupted = shouldInterrupt ? interrupt(sessionID, turn) : undefined
		turn.timer = setTimeout(async () => {
			turn.timer = undefined
			const canResume = await interrupted
			if (turn.controller.signal.aborted) return
			if (canResume === false) { stop(sessionID, turn); return }
			turn.phase = "dispatching"
			turn.lastAccess = Date.now()
			onStatus?.({ sessionID, state: "attempting", model: modelKey(model), round: turn.round })
			try {
				await resume(sessionID, model, RECONNECT_AGENT, turn.controller.signal, () => {
					turn.phase = "running"
					turn.firstToken = false
				})
			} catch (error) {
				if (turn.controller.signal.aborted) return
				logError("Reconnect resume failed", { sessionID, error: String(error) })
				if (turn.timer) return
				if (!retryable(error)) { stop(sessionID, turn); return }
				turn.phase = "running"
				onFailure(sessionID, turn, "resume")
			}
		}, delayMs)
	}

	function armFirstTokenTimeout(sessionID: SessionID, turn: Turn) {
		if (turn.phase !== "running" || turn.firstToken || turn.timer || !(config.timeout_seconds > 0)) return
		turn.timer = setTimeout(() => {
			onFailure(sessionID, turn, "first-token timeout", true)
		}, Math.min(config.timeout_seconds * 1000, MAX_TIMER_MS))
	}

	function handleEvent(event: Event): boolean {
		const data = event.data
		if (!data || !("sessionID" in data) || typeof data.sessionID !== "string") return false
		const sessionID = data.sessionID as SessionID
		const sessionKey = key(sessionID)
		const turn = turns.get(sessionKey)
		if (event.type === "session.deleted") {
			const pending = pendingPrompts.get(sessionKey)
			if (pending?.owner === owner) pendingPrompts.delete(sessionKey)
			if (!turn || turn.owner !== owner) return true
			stop(sessionID, turn)
			turns.delete(sessionKey)
			return false
		}
		if (!turn) return false
		if (turn.owner !== owner) return true
		if ("durable" in event) {
			const sequence = Number(event.durable.seq)
			if (sequence <= (turn.sequence ?? -1)) return true
			turn.sequence = sequence
		}
		turn.lastAccess = Date.now()
		switch (event.type) {
			case "session.execution.interrupted":
				if (event.data.reason === "user" && turn.selfInterrupt) turn.selfInterrupt = false
				else stop(sessionID, turn)
				break
			case "session.execution.succeeded":
				stop(sessionID, turn, turn.reconnecting ? "recovered" : "stopped")
				break
			case "session.execution.started":
				turn.selfInterrupt = false
				armFirstTokenTimeout(sessionID, turn)
				break
			case "session.step.started":
				setPrimary(turn, event.data.model)
				armFirstTokenTimeout(sessionID, turn)
				break
			case "session.execution.failed":
			case "session.retry.scheduled":
				if (turn.phase !== "running") break
				if (retryable(event.data.error)) onFailure(sessionID, turn, event.type, event.type === "session.retry.scheduled")
				else if (event.type === "session.execution.failed") stop(sessionID, turn)
				break
			case "session.text.delta":
			case "session.text.ended":
			case "session.reasoning.delta":
			case "session.reasoning.ended":
			case "session.tool.called":
			case "session.tool.progress":
			case "session.tool.success":
				if (turn.phase !== "running") break
				turn.firstToken = true
				clearTimer(turn)
				break
		}
		return true
	}

	function dispose() {
		disposed = true
		clearInterval(cleanup)
		for (const [sessionKey, turn] of turns) {
			if (turn.owner !== owner) continue
			stop(turn.sessionID, turn)
			turns.delete(sessionKey)
		}
		for (const [sessionKey, admission] of pendingPrompts) {
			if (admission.owner === owner) pendingPrompts.delete(sessionKey)
		}
	}

	const cleanup = setInterval(() => {
		const cutoff = Date.now() - SESSION_TTL_MS
		for (const [sessionKey, turn] of turns) {
			if (turn.owner !== owner || turn.lastAccess >= cutoff) continue
			stop(turn.sessionID, turn)
			turns.delete(sessionKey)
		}
	}, 5 * 60 * 1000)
	cleanup.unref()

	return {
		beginPrompt,
		handleEvent,
		dispose,
		cancel: (sessionID: SessionID) => {
			const sessionKey = key(sessionID)
			const pending = pendingPrompts.get(sessionKey)
			if (pending?.owner === owner) pendingPrompts.delete(sessionKey)
			const turn = turns.get(sessionKey)
			if (!turn || turn.phase === "stopped") return
			stop(sessionID, turn)
			logInfo("Reconnect stopped by user", { sessionID })
		},
		onRetry: (event: Parameters<Parameters<Context["session"]["hook"]>[1]>[0]) => {
			if (!("decision" in event)) return
			const turn = turns.get(key(event.sessionID))
			if (turn?.owner !== owner || turn.phase !== "running" || !retryable(event.error)) return
			setPrimary(turn, event.model)
			event.decision = { retry: false }
		},
	}
}
