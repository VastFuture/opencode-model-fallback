import { expect, test } from "bun:test"
import { reconnectToast } from "./tui-status"

test("TUI reconnect toast text mirrors ACP-visible status", () => {
	expect(reconnectToast({ sessionID: "ses_1", state: "waiting", model: "test/primary", round: 2, delayMs: 60_000 })).toEqual({
		title: "自动重连",
		message: "⟳ 模型暂不可用，60 秒后重连。第 2 轮。",
		variant: "warning",
		duration: 5_000,
		sessionID: "ses_1",
	})
	expect(reconnectToast({ sessionID: "ses_1", state: "attempting", model: "test/primary" })).toMatchObject({
		message: "⟳ 正在尝试连接：test/primary。",
		variant: "info",
	})
	expect(reconnectToast({ sessionID: "ses_1", state: "recovered" })).toMatchObject({
		message: "✓ 模型已响应，继续回答。",
		variant: "success",
	})
	expect(reconnectToast({ sessionID: "ses_1", state: "stopped", reason: "user" })).toMatchObject({
		message: "停止自动重连。",
		variant: "info",
	})
})
