import { expect, mock, test } from "bun:test"
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import plugin from "./index"
import type { FallbackPluginConfig } from "./types"
import { getReconnectState } from "./rpc"

async function withSession(options: Record<string, unknown>, run: (session: {
	prompt: (agent?: string) => Promise<void>
	selectAgent: (agent: string) => Promise<void>
	event: (type: string, data?: Record<string, unknown>, seq?: number) => Promise<void>
	fail: (status?: number) => Promise<void>
	retry: () => Promise<{ retry: boolean }>
	interrupt: ReturnType<typeof mock>
	models: string[]
	synthetic: ReturnType<typeof mock>
	cleanup: () => Promise<void>
	command: (name: string, currentSession?: boolean) => Promise<void>
	beforeSwitch: (callback: () => Promise<void>) => void
	statuses: Array<Record<string, unknown>>
	status: () => unknown
}) => Promise<void>, instanceCount = 1, rpcErrors: { register?: Error; dispose?: Error } = {}) {
	const directory = await mkdtemp(join(tmpdir(), "fallback-reconnect-"))
	await mkdir(join(directory, ".opencode"))
	await writeFile(join(directory, ".opencode/opencode-fallback.json"), JSON.stringify({
		fallback_models: ["test/backup", "test/last"], timeout_seconds: 0,
	}))
	const sessionID = `ses_${crypto.randomUUID()}`
	const handlers: Array<Map<string, (event: any) => Promise<void>>> = []
	const commands = new Map<string, (event: { sessionID: string }) => Promise<void>>()
	let agent = "reconnect"
	let model = { providerID: "test", id: "primary" }
	const models: string[] = []
	const synthetic = mock(async () => { models.push(model.id) })
	const interrupt = mock(async () => ({ interrupted: true }))
	let switchBarrier: (() => Promise<void>) | undefined
	type Event = { type: string; data: Record<string, unknown>; durable?: { seq: number }; done: () => void }
	const publish: Array<(event: Omit<Event, "done">) => Promise<void>> = []
	const statuses: Array<Record<string, unknown>> = []
	const error = (status: number) => ({ type: "api_error", message: "Provider returned an error", status })
	async function setup() {
	const hooks = new Map<string, (event: any) => Promise<void>>()
	handlers.push(hooks)
	const queue: Event[] = []
	let wake: (() => void) | undefined
	publish.push((event) => new Promise<void>((done) => {
		queue.push({ ...event, done })
		wake?.()
	}))
	return await plugin.setup({
		location: { directory }, options: options as Partial<FallbackPluginConfig>,
		agent: { transform: async (transform: any) => transform({ list: () => [
			{ id: "reconnect", mode: "primary" }, { id: "build", model: { providerID: "test", id: "primary" } },
		] }) },
		session: {
			hook: async (name: string, cb: (event: any) => Promise<void>) => { hooks.set(name, cb) },
			get: async () => ({ agent, model }),
			context: async () => [{ id: "msg_0", type: "user", text: "hello" }],
			switchModel: async (input: { model: typeof model }) => {
				await switchBarrier?.()
				model = input.model
			},
			switchAgent: async (input: { agent: string }) => { agent = input.agent },
			interrupt, synthetic,
		},
		tool: { hook: async () => {} },
		command: { transform: async (transform: any) => transform({ add: (command: any) => commands.set(command.name, command.execute) }) },
		event: { subscribe: async function* ({ signal }: { signal: AbortSignal }) {
			signal.addEventListener("abort", () => wake?.(), { once: true })
			while (!signal.aborted) {
				const next = queue.shift()
				if (next) { yield next; next.done(); continue }
				await new Promise<void>((resolve) => { wake = resolve })
			}
		} },
		rpc: { register: async (_definition: unknown, _handlers: unknown) => {
			if (rpcErrors.register) throw rpcErrors.register
			return {
				dispose: async () => { if (rpcErrors.dispose) throw rpcErrors.dispose },
				events: { emit: async (_name: string, data: Record<string, unknown>) => { statuses.push(data) } },
			}
		} },
	} as any) as () => Promise<void>
	}
	const cleanups: Array<() => Promise<void>> = []
	const cleanup = async () => { await Promise.all(cleanups.splice(0).map((dispose) => dispose())) }
	const event = async (type: string, data: Record<string, unknown> = {}, seq?: number) => {
		await Promise.all(publish.map((send) => send({ type, data: { sessionID, ...data }, ...(seq === undefined ? {} : { durable: { seq } }) })))
	}
	try {
		cleanups.push(...await Promise.all(Array.from({ length: instanceCount }, setup)))
		await run({
			prompt: async (nextAgent = "reconnect") => {
				agent = nextAgent
				const messageID = crypto.randomUUID()
				for (const hooks of handlers) await hooks.get("prompt")?.({ sessionID, messageID })
			},
			selectAgent: async (nextAgent) => {
				agent = nextAgent
				await event("session.agent.selected", { agent })
			},
			event, fail: (status = 429) => event("session.execution.failed", { error: error(status) }),
			retry: async () => {
				const input = { sessionID, model, agent, error: error(429), decision: { retry: true, delay: 20 } }
				for (const hooks of handlers) await hooks.get("retry")?.(input)
				return input.decision
			},
			models, synthetic, interrupt, cleanup,
			command: async (name, currentSession = true) => {
				const execute = commands.get(name)
				expect(execute).toBeDefined()
				await execute!({ sessionID: currentSession ? sessionID : "ses_other" })
			},
			beforeSwitch: (callback) => { switchBarrier = callback }, statuses,
			status: () => getReconnectState(sessionID, directory),
		})
	} finally {
		try { await cleanup() }
		finally { await rm(directory, { recursive: true, force: true }) }
	}
}

test("V2 reconnect publishes ACP-visible status events and clears its snapshot after recovery", async () => {
	await withSession({ reconnect_interval_seconds: 0.025 }, async ({ prompt, fail, event, statuses }) => {
		await prompt()
		await fail()
		expect(statuses).toHaveLength(1)
		expect(statuses[0]).toMatchObject({ state: "waiting", model: "test/primary", round: 1 })
		await Bun.sleep(35)
		expect(statuses[1]).toMatchObject({ state: "attempting", model: "test/primary", round: 1 })
		await event("session.execution.succeeded")
		expect(statuses.at(-1)).toMatchObject({ state: "recovered" })
		expect(statuses.every((status) => Object.values(status).every((value) => value !== undefined))).toBe(true)
	})
})

for (const terminal of ["recovered", "stopped"] as const) {
	test(`V2 chain ${terminal} at round zero clears its snapshot and reports the backup model`, async () => {
		await withSession({ reconnect_strategy: "chain", reconnect_interval_seconds: 0.05 }, async ({ prompt, fail, event, command, statuses, status, models }) => {
			await prompt()
			await fail()
			await Bun.sleep(20)
			expect(models).toEqual(["backup"])
			expect(status()).toMatchObject({ state: "attempting", model: "test/backup", round: 0 })
			if (terminal === "recovered") await event("session.execution.succeeded")
			else await command("reconnect-stop")
			expect(status()).toBeUndefined()
			expect(statuses.at(-1)).toMatchObject({ state: terminal, model: "test/backup", round: 0 })
			expect(statuses.every((status) => Object.values(status).every((value) => value !== undefined))).toBe(true)
		})
	})
}

test("V2 RPC registration failure leaves reconnect and ordinary fallback working", async () => {
	await withSession({ reconnect_interval_seconds: 0.025 }, async ({ prompt, fail, models, event, statuses }) => {
		await prompt()
		await fail()
		await Bun.sleep(35)
		expect(models).toEqual(["primary"])
		await event("session.execution.succeeded")
		expect(statuses).toEqual([])
		await prompt("build")
		await event("session.retry.scheduled", { at: Date.now() + 60_000, error: { status: 429, message: "Rate limited" } })
		expect(models).toEqual(["primary", "backup"])
	}, 1, { register: new Error("RPC registration failed") })
})

test("V2 RPC disposal failure still cancels reconnect and publishes its terminal status", async () => {
	await withSession({ reconnect_interval_seconds: 0.05 }, async ({ prompt, fail, cleanup, status, statuses, models }) => {
		await prompt()
		await fail()
		expect(status()).toMatchObject({ state: "waiting" })
		await expect(cleanup()).rejects.toThrow("RPC disposal failed")
		expect(status()).toBeUndefined()
		expect(statuses.at(-1)).toMatchObject({ state: "stopped" })
		await Bun.sleep(85)
		expect(models).toEqual([])
	}, 1, { dispose: new Error("RPC disposal failed") })
})

test("V2 session deletion is handled only by the owning plugin instance", async () => {
	await withSession({ reconnect_interval_seconds: 0.05 }, async ({ prompt, fail, event, statuses }) => {
		await prompt()
		await fail()
		await event("session.deleted")
		expect(statuses.filter((status) => status.state === "stopped")).toHaveLength(1)
	}, 2)
})

test("V2 reconnect resumes each failure once across plugin instances", async () => {
	await withSession({ reconnect_interval_seconds: 0.025 }, async ({ prompt, fail, models, command }) => {
		await prompt()
		await fail()
		await Bun.sleep(70)
		expect(models).toEqual(["primary"])
		await fail()
		await Bun.sleep(70)
		expect(models).toEqual(["primary", "primary"])
		await fail()
		await command("reconnect-stop")
		await Bun.sleep(70)
		expect(models).toEqual(["primary", "primary"])
	}, 2)
})

test("V2 reconnect retries only the primary, including repeat retries inside the normal resume dedupe window", async () => {
	await withSession({ reconnect_interval_seconds: 0.05 }, async ({ prompt, fail, models, retry }) => {
		await prompt()
		expect(await retry()).toEqual({ retry: false })
		await fail()
		await fail()
		expect(models).toEqual([])
		await Bun.sleep(85)
		expect(models).toEqual(["primary"])
		await fail()
		await Bun.sleep(85)
		expect(models).toEqual(["primary", "primary"])
	})
})

test("V2 /reconnect-stop cancels an idle wait only in its own session", async () => {
	await withSession({ reconnect_interval_seconds: 0.05 }, async ({ command, prompt, fail, models, interrupt }) => {
		await prompt()
		await fail()
		await command("reconnect-stop", false)
		await Bun.sleep(85)
		expect(models).toEqual(["primary"])
		await fail()
		await command("reconnect-stop")
		await Bun.sleep(85)
		expect(models).toEqual(["primary"])
		expect(interrupt).not.toHaveBeenCalled()
	})
})

test("V2 chain tries backups immediately, then restarts on the primary after the configured wait", async () => {
	await withSession({ reconnect_strategy: "chain", reconnect_interval_seconds: 0.06, max_fallback_attempts: 1 }, async ({ prompt, fail, models }) => {
		await prompt()
		await fail()
		await Bun.sleep(20)
		await fail()
		await Bun.sleep(20)
		expect(models).toEqual(["backup", "last"])
		await fail()
		expect(models).toEqual(["backup", "last"])
		await Bun.sleep(95)
		expect(models).toEqual(["backup", "last", "primary"])
	})
})

for (const stop of ["session.execution.succeeded", "session.execution.interrupted", "session.deleted", "new-prompt", "cleanup"]) {
	test(`V2 ${stop} cancels the reconnect wait`, async () => {
		await withSession({ reconnect_interval_seconds: 0.05 }, async ({ prompt, fail, event, cleanup, models }) => {
			await prompt()
			await fail()
			if (stop === "new-prompt") await prompt("build")
			else if (stop === "cleanup") await cleanup()
			else await event(stop, { reason: "user" })
			await Bun.sleep(85)
			expect(models).toEqual([])
		})
	})
}

test("V2 reconnect uses retry status codes and ignores its own interrupt", async () => {
	await withSession({ reconnect_interval_seconds: 0.05 }, async ({ prompt, event, interrupt, models }) => {
		await prompt()
		await event("session.retry.scheduled", { error: { status: 429, message: "Provider error" } })
		await event("session.execution.interrupted", { reason: "user" })
		expect(interrupt).toHaveBeenCalledTimes(1)
		await Bun.sleep(85)
		expect(models).toEqual(["primary"])
	})
})

test("V2 reconnect does not retry a non-retryable terminal error", async () => {
	await withSession({ reconnect_interval_seconds: 0.05 }, async ({ prompt, fail, models }) => {
		await prompt()
		await fail(400)
		await Bun.sleep(85)
		expect(models).toEqual([])
	})
})

test("V2 reconnect times out a silent first attempt, then ignores its own interrupt", async () => {
	await withSession({ timeout_seconds: 0.025, reconnect_interval_seconds: 0.05 }, async ({ prompt, event, interrupt, models }) => {
		await prompt()
		await event("session.execution.started")
		await Bun.sleep(40)
		expect(interrupt).toHaveBeenCalledTimes(1)
		await event("session.execution.interrupted", { reason: "user" })
		await Bun.sleep(60)
		expect(models).toEqual(["primary"])
	})
})

test("V2 Tab alone keeps the reconnect turn; a later build prompt restores ordinary fallback", async () => {
	await withSession({ reconnect_interval_seconds: 0.05 }, async ({ prompt, fail, selectAgent, event, models, retry }) => {
		await prompt()
		await fail()
		await selectAgent("build")
		await Bun.sleep(85)
		expect(models).toEqual(["primary"])
		await prompt("build")
		expect(await retry()).toEqual({ retry: true, delay: 20 })
		await event("session.retry.scheduled", { at: Date.now() + 60_000, error: { status: 429, message: "Rate limited" } })
		expect(models).toEqual(["primary", "backup"])
	})
})

test("V2 ignores the same durable failure redelivered after the reconnect already resumed", async () => {
	await withSession({ reconnect_interval_seconds: 0.05 }, async ({ prompt, event, models }) => {
		await prompt()
		const failure = { error: { status: 429, message: "Provider error" } }
		await event("session.execution.failed", failure, 10)
		await Bun.sleep(85)
		await event("session.execution.started", {}, 11)
		await event("session.execution.failed", failure, 10)
		await Bun.sleep(85)
		expect(models).toEqual(["primary"])
	})
})

test("V2 new build prompt stops a reconnect dispatch suspended in switchModel", async () => {
	await withSession({ reconnect_interval_seconds: 0.025 }, async ({ prompt, fail, models, beforeSwitch }) => {
		let started!: () => void
		let release!: () => void
		const entered = new Promise<void>((resolve) => { started = resolve })
		beforeSwitch(() => new Promise<void>((resolve) => { release = resolve; started() }))
		await prompt()
		await fail()
		await Promise.race([entered, Bun.sleep(100)])
		expect(release).toBeDefined()
		await prompt("build")
		release()
		await Bun.sleep(20)
		expect(models).toEqual([])
	})
})
