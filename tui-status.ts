import type { ReconnectStatus } from "./reconnect"

export type ReconnectToast = {
	title: string
	message: string
	variant: "info" | "success" | "warning" | "error"
	duration: number
	sessionID: string
}

export function reconnectToast(status: ReconnectStatus): ReconnectToast {
	const delayMs = status.nextRetryAt === undefined ? status.delayMs ?? 0 : Math.max(0, status.nextRetryAt - Date.now())
	const message = status.state === "waiting"
		? `⟳ 模型暂不可用，${Math.ceil(delayMs / 1000)} 秒后重连。第 ${status.round ?? "?"} 轮。`
		: status.state === "attempting"
			? `⟳ 正在尝试连接：${status.model ?? "当前模型"}。`
			: status.state === "recovered"
				? "✓ 模型已响应，继续回答。"
				: "停止自动重连。"
	return {
		title: "自动重连",
		message,
		variant: status.state === "waiting" ? "warning" : status.state === "recovered" ? "success" : "info",
		duration: status.state === "waiting" ? 5_000 : 3_000,
		sessionID: status.sessionID,
	}
}
