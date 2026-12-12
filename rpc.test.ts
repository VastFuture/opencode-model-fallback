import { expect, test } from "bun:test"
import { getReconnectState, publishReconnectStatus } from "./rpc"

test("reconnect RPC state is a snapshot that survives event loss and clears on terminal state", () => {
	const sessionID = `ses_rpc_${crypto.randomUUID()}`
	const events: Array<Record<string, unknown>> = []
	const emit = (_name: "status", data: Record<string, unknown>) => events.push(data)

	publishReconnectStatus({
		sessionID, state: "waiting", model: "test/primary", round: 2, delayMs: 60_000, nextRetryAt: Date.now() + 60_000,
	}, emit)

	expect(getReconnectState(sessionID)).toMatchObject({ state: "waiting", model: "test/primary", round: 2 })

	publishReconnectStatus({ sessionID, state: "attempting", model: "test/primary", round: 2 }, emit)
	expect(getReconnectState(sessionID)).toMatchObject({ state: "attempting", model: "test/primary", round: 2 })

	publishReconnectStatus({ sessionID, state: "recovered" }, emit)
	expect(getReconnectState(sessionID)).toBeUndefined()
	expect(events.map((event) => event.state)).toEqual(["waiting", "attempting", "recovered"])
})

test("reconnect RPC events omit undefined optional fields", () => {
	const events: Array<Record<string, unknown>> = []
	publishReconnectStatus({ sessionID: "ses_rpc_clean", state: "stopped", model: undefined, reason: undefined }, (_name, data) => events.push(data))

	expect(events).toEqual([{ sessionID: "ses_rpc_clean", state: "stopped" }])
})

test("reconnect RPC snapshots are isolated by location", () => {
	const emit = () => {}
	publishReconnectStatus({ sessionID: "ses_rpc_shared", state: "waiting", model: "test/primary", round: 1, delayMs: 1000, nextRetryAt: Date.now() + 1000 }, emit, "/project/a")

	expect(getReconnectState("ses_rpc_shared", "/project/a")).toBeDefined()
	expect(getReconnectState("ses_rpc_shared", "/project/b")).toBeUndefined()

	publishReconnectStatus({ sessionID: "ses_rpc_shared", state: "stopped" }, emit, "/project/a")
	expect(getReconnectState("ses_rpc_shared", "/project/a")).toBeUndefined()
})
