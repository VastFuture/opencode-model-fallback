import type {
	PluginContext,
	ChatMessageInput,
	ChatMessageOutput,
} from "./types"
import { Plugin } from "@opencode/plugin"
import type { FallbackPluginConfig } from "./types"
import { createFallbackRuntime } from "./v1"
import { createReconnect } from "./reconnect"
import { logError, logInfo } from "./logger"
import { getReconnectState, publishReconnectStatus, Reconnect } from "./rpc"

function normalizeV2Event(event: { type: string; data?: unknown }) {
	const data = event.data as Record<string, unknown> | undefined
	switch (event.type) {
		case "session.text.delta":
		case "session.text.ended":
		case "session.reasoning.delta":
		case "session.reasoning.ended":
		case "session.tool.called":
		case "session.tool.progress":
		case "session.tool.success":
			return { type: "message.part.delta", properties: data }
		case "session.execution.succeeded":
			return { type: "session.idle", properties: data }
	}
	if (event.type === "session.execution.failed") {
		return { type: "session.error", properties: data }
	}
	if (event.type === "session.retry.scheduled") {
		const error = data?.error as Record<string, unknown> | undefined
		return {
			type: "session.status",
			properties: {
				sessionID: data?.sessionID,
				status: {
					type: "retry",
					attempt: data?.attempt,
					next: data?.at,
					message: error?.message,
				},
			},
		}
	}
	if (event.type === "session.message.content.updated") {
		return {
			type: "message.updated",
			properties: {
				info: { sessionID: data?.sessionID, id: data?.messageID, role: "assistant" },
				parts: data?.content,
			},
		}
	}
	if (event.type === "session.compaction.ended") {
		return { type: "session.compacted", properties: data }
	}
	if (event.type === "session.deleted" && data?.sessionID) {
		return { type: event.type, properties: { info: { id: data.sessionID } } }
	}
	return { type: event.type, properties: data }
}

function toLegacyMessage(message: Record<string, any>) {
	if (message.info) return message
	const model = message.model
	return {
		info: {
			id: message.id,
			sessionID: message.sessionID,
			role: message.type,
			agent: message.agent,
			model: model ? `${model.providerID}/${model.id}` : undefined,
			providerID: model?.providerID,
			modelID: model?.id,
			error: message.error,
			parts: message.content,
		},
		parts: message.type === "assistant"
			? (message.content ?? [])
			: [{ type: "text", text: message.text ?? "" }],
	}
}

// Process-wide resume claims. One provider failure can reach several plugin
// instances (re-setup / several locations); each used to enqueue its own empty
// steering message, which providers reject with HTTP 400. A resume is keyed by
// session + target model, so a genuine next hop in the chain is never blocked.
const RESUME_CLAIM_TTL_MS = 5_000
const resumeClaims = new Map<string, number>()

function claimResume(sessionID: string, model: string): boolean {
	const now = Date.now()
	for (const [key, at] of resumeClaims) {
		if (now - at >= RESUME_CLAIM_TTL_MS) resumeClaims.delete(key)
	}
	const key = `${sessionID}\u0000${model}`
	if (resumeClaims.has(key)) return false
	resumeClaims.set(key, now)
	return true
}

function createResume(ctx: Plugin.Context) {
	return async (
		sessionID: Parameters<Plugin.Context["session"]["get"]>[0]["sessionID"],
		model?: Parameters<Plugin.Context["session"]["switchModel"]>[0]["model"],
		agent?: string,
		signal?: AbortSignal,
		dispatched?: () => void,
	) => {
		const options = signal ? { signal } : undefined
		if (model) await ctx.session.switchModel({ sessionID, model }, options)
		signal?.throwIfAborted()
		if (agent) await ctx.session.switchAgent({ sessionID, agent }, options)
		signal?.throwIfAborted()
		dispatched?.()
		// Resume existing context; queued input may be newer than its last user message.
		await ctx.session.synthetic({ sessionID, text: "", delivery: "steer" }, options)
	}
}

function createV2Adapter(ctx: Plugin.Context, resume: ReturnType<typeof createResume>): PluginContext {
	const directory = ctx.location.directory
	const session = {
		get: async ({ path }: any) => ({ data: await ctx.session.get({ sessionID: path.id }) }),
		messages: async ({ path }: any) => ({
			data: (await ctx.session.context({ sessionID: path.id })).map((message: any) => toLegacyMessage(message)),
		}),
		abort: async ({ path }: any) => ctx.session.interrupt({ sessionID: path.id }),
		promptAsync: async ({ path, body }: any) => {
			const target = body.model ? `${body.model.providerID}/${body.model.modelID}` : ""
			if (!claimResume(path.id, target)) {
				logInfo("Skipping duplicate resume for session", { sessionID: path.id, model: target })
				return
			}
			await resume(path.id, body.model && { providerID: body.model.providerID, id: body.model.modelID }, body.agent)
		},
		summarize: async ({ path, body }: any) => {
			if (body?.providerID && body?.modelID) {
				await ctx.session.switchModel({
					sessionID: path.id,
					model: { providerID: body.providerID, id: body.modelID },
				})
			}
			return ctx.session.compact({ sessionID: path.id, delivery: "queue" })
		},
	}

	return {
		directory,
		client: {
			session,
			tui: { showToast: async () => undefined },
		} as any,
	} as PluginContext
}

async function setupV2(ctx: Plugin.Context) {
	const resume = createResume(ctx)
	const adapter = createV2Adapter(ctx, resume)
	const { hooks, getConfig, dispose } = createFallbackRuntime(adapter, ctx.options as Partial<FallbackPluginConfig>)
	let agents: Record<string, unknown> = {}
	const rpcRegistration = ctx.rpc?.register ? await ctx.rpc.register(Reconnect, {
		status: async (input) => {
			const { sessionID } = input as { sessionID: string }
			const state = getReconnectState(sessionID, ctx.location.directory)
			return state ? { active: true, ...state } : { active: false }
		},
	}).catch((error) => {
		logError("Reconnect status notifications unavailable: RPC registration failed", { error: String(error) })
		return undefined
	}) : undefined
	if (!ctx.rpc?.register) logError("Reconnect status notifications unavailable: RPC registration is not supported")
	const reconnect = createReconnect(ctx, getConfig(), () => agents, resume, (status) => {
		publishReconnectStatus(status, (name, data) => {
			if (!rpcRegistration) return
			void rpcRegistration.events.emit(name, data as any).catch((error) => logInfo("Reconnect status event failed", { error: String(error) }))
		}, ctx.location.directory)
	})

	await ctx.agent.transform((editor) => {
		agents = {}
		for (const agent of editor.list()) {
			agents[String(agent.id)] = {
				...agent,
				// OpenCode's config transform may assign the model after this callback.
				get model() {
					return agent.model ? `${agent.model.providerID}/${agent.model.id}` : undefined
				},
			}
		}
		void hooks.config?.({ agent: agents })
	})

	await ctx.session.hook("prompt", async (event) => {
		const finishPrompt = reconnect.beginPrompt(event)
		const session = await ctx.session.get({ sessionID: event.sessionID }).catch(() => undefined)
		if (finishPrompt(session)) return
		const model = session?.model
		const output: ChatMessageOutput = {
			message: {
				model: model ? { providerID: model.providerID, modelID: model.id } : undefined,
			} as any,
			parts: [] as any,
		}
		await hooks["chat.message"]?.(
			{
				sessionID: event.sessionID,
				agent: session?.agent,
				model: model ? { providerID: model.providerID, modelID: model.id } : undefined,
			} as ChatMessageInput,
			output,
		)
		const override = output.message?.model
		if (override && (!model || override.providerID !== model.providerID || override.modelID !== model.id)) {
			await ctx.session.switchModel({
				sessionID: event.sessionID,
				model: { providerID: override.providerID, id: override.modelID },
			})
		}
	})
	await ctx.session.hook("retry", reconnect.onRetry)
	await ctx.command?.transform((editor) => {
		editor.add({
			name: "reconnect-stop",
			description: "Stop automatic reconnect for this session",
			execute: async ({ sessionID }) => reconnect.cancel(sessionID),
		})
	})

	await ctx.tool.hook("execute.after", async (event: any) => {
		if (event.status !== "completed") return
		const originalResult = event.result
		const originalContent = typeof originalResult?.content === "string"
			? originalResult.content
			: JSON.stringify(originalResult?.content ?? "")
		const output = { title: "", output: originalContent, metadata: originalResult?.metadata }
		await hooks["tool.execute.after"]?.(
			{ tool: event.tool, sessionID: event.sessionID, callID: event.id, args: event.input },
			output,
		)
		if (output.output !== originalContent) {
			event.result = { ...originalResult, content: output.output }
		}
	})

	const controller = new AbortController()
	void (async () => {
		try {
			for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
				if (controller.signal.aborted) break
				if (reconnect.handleEvent(event)) continue
				await hooks.event?.({ event: normalizeV2Event(event as any) })
			}
		} catch (error) {
			if (!controller.signal.aborted) logInfo("V2 event subscription failed", { error: String(error) })
		}
	})()

	return async () => {
		controller.abort()
		try {
			reconnect.dispose()
			await rpcRegistration?.dispose()
		} finally {
			dispose()
		}
	}
}

export default Plugin.define({
	id: "opencode-model-fallback",
	setup: setupV2,
})
