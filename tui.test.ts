import { expect, mock, test } from "bun:test"
import plugin from "./tui"
import { createSignal } from "solid-js"

function fixture() {
	let resolve!: (value: unknown) => void
	const [route, setRoute] = createSignal<any>({ type: "session", sessionID: "ses_test" })
	let status: (event: any) => void = () => {}
	let connected = () => {}
	const pending = new Promise((done) => { resolve = done })
	const unsubscribe = mock(() => {})
	const disconnect = mock(() => {})
	const show = mock(() => {})
	const query = mock(() => pending)
	const context: any = {
		location: { directory: "/synthetic/project" },
		client: { rpc: () => ({ status: query, events: { on: (_: string, handler: any) => { status = handler; return unsubscribe } } }) },
		data: { on: (_: string, handler: any) => { connected = handler; return disconnect } },
		ui: { router: { current: route }, tabs: { list: () => [] }, toast: { show } },
	}
	const cleanup = plugin.setup(context) as () => void
	return {
		show, query, cleanup, unsubscribe, disconnect, resolve,
		switchTo: (sessionID: string) => { setRoute({ type: "session", sessionID }); connected() },
		navigate: (sessionID: string) => setRoute({ type: "session", sessionID }),
		emit: (data: any, directory = "/synthetic/project") => status({ data, location: { directory } }),
	}
}

test("TUI handles native session route without tabs and isolates session/location", async () => {
	const f = fixture()
	try {
		expect(f.query.mock.calls[0]).toMatchObject([{ sessionID: "ses_test" }, { location: { directory: "/synthetic/project" } }])
		f.emit({ sessionID: "ses_other", state: "waiting" })
		f.emit({ sessionID: "ses_test", state: "waiting" }, "/synthetic/other")
		expect(f.show).not.toHaveBeenCalled()
		f.emit({ sessionID: "ses_test", state: "attempting", model: "test/primary" })
		f.resolve({ active: true, state: "waiting" })
		await Bun.sleep(0)
		expect(f.show).toHaveBeenCalledTimes(1)
		expect(f.show.mock.calls[0][0]).toMatchObject({ message: "⟳ 正在尝试连接：test/primary。" })
	} finally { f.cleanup() }
})

test("TUI snapshot restores waiting and uses remaining delay", async () => {
	const f = fixture()
	try {
		f.resolve({ active: true, state: "waiting", round: 2, delayMs: 60_000, nextRetryAt: Date.now() + 5_000 })
		await Bun.sleep(0)
		expect(f.show.mock.calls[0][0]).toMatchObject({ message: "⟳ 模型暂不可用，5 秒后重连。第 2 轮。" })
	} finally { f.cleanup() }
})

test("TUI ignores old snapshot after session switch and unregisters everything", async () => {
	const f = fixture()
	f.switchTo("ses_other")
	f.resolve({ active: true, state: "waiting" })
	f.cleanup()
	await Bun.sleep(0)
	f.emit({ sessionID: "ses_other", state: "recovered" })
	expect(f.show).not.toHaveBeenCalled()
	expect(f.unsubscribe).toHaveBeenCalledTimes(1)
	expect(f.disconnect).toHaveBeenCalledTimes(1)
	expect(f.query.mock.calls[0][1].signal.aborted).toBe(true)
})

test("TUI session navigation and transport reconnect refresh the snapshot", async () => {
	const f = fixture()
	try {
		f.switchTo("ses_other")
		f.resolve({ active: true, state: "attempting", model: "test/backup" })
		await Bun.sleep(0)
		expect(f.query).toHaveBeenCalledTimes(2)
		expect(f.show.mock.calls[0][0]).toMatchObject({ sessionID: "ses_other" })
	} finally { f.cleanup() }
})
