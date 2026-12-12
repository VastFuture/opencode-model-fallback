import { Rpc } from "@opencode/plugin"

export const Reconnect = Rpc.define({
	id: "opencode-model-fallback.reconnect",
	methods: {
		status: {
			input: {
				type: "object",
				properties: { sessionID: { type: "string" } },
				required: ["sessionID"],
				additionalProperties: false,
			},
			output: {
				type: "object",
				properties: {
					active: { type: "boolean" },
					state: { type: "string", enum: ["waiting", "attempting"] },
					model: { type: "string" },
					round: { type: "number" },
					delayMs: { type: "number" },
					nextRetryAt: { type: "number" },
				},
				required: ["active"],
				additionalProperties: false,
			},
		},
	},
	events: {
		status: {
			schema: {
				type: "object",
				properties: {
					sessionID: { type: "string" },
					state: { type: "string", enum: ["waiting", "attempting", "recovered", "stopped"] },
					model: { type: "string" },
					round: { type: "number" },
					delayMs: { type: "number" },
					nextRetryAt: { type: "number" },
					reason: { type: "string" },
				},
				required: ["sessionID", "state"],
				additionalProperties: false,
			},
		},
	},
})

export type ReconnectState = {
	state: "waiting" | "attempting"
	model: string
	round: number
	delayMs: number
	nextRetryAt: number
}
const states = new Map<string, ReconnectState>()
const stateKey = (locationDirectory: string, sessionID: string) => JSON.stringify([locationDirectory, sessionID])

export function getReconnectState(sessionID: string, locationDirectory = "") {
	return states.get(stateKey(locationDirectory, sessionID))
}

export function publishReconnectStatus(status: {
	sessionID: string
	state: "waiting" | "attempting" | "recovered" | "stopped"
	model?: string
	round?: number
	delayMs?: number
	nextRetryAt?: number
	reason?: string
}, emit: (name: "status", data: typeof status) => void, locationDirectory = "") {
	const event = Object.fromEntries(Object.entries(status).filter(([, value]) => value !== undefined)) as typeof status
	if (status.state === "waiting" || status.state === "attempting") {
		const previous = states.get(stateKey(locationDirectory, status.sessionID))
		const model = status.model ?? previous?.model
		const round = status.round ?? previous?.round
		const delayMs = status.delayMs ?? previous?.delayMs
		const nextRetryAt = status.nextRetryAt ?? previous?.nextRetryAt
		if (!model || round === undefined || delayMs === undefined || nextRetryAt === undefined) return
		states.set(stateKey(locationDirectory, status.sessionID), {
			state: status.state,
			model,
			round,
			delayMs,
			nextRetryAt,
		})
	} else {
		states.delete(stateKey(locationDirectory, status.sessionID))
	}
	emit("status", event)
}
