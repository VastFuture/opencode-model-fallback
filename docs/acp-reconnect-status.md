# ACP 重连状态消费

`opencode-model-fallback` 不把状态写进会话，也不调用 `session.synthetic` 伪造模型消息。它注册了一个 OpenCode RPC 契约：

- RPC：`opencode-model-fallback.reconnect.status`
- 事件：`opencode-model-fallback.reconnect.status`
- 状态：`waiting`、`attempting`、`recovered`、`stopped`

ACP 适配器或自定义页面需要订阅事件，并在自己的 ACP 输出层将状态转换成一行用户可见文本。示例：

```ts
import { OpenCode } from "@opencode/client"
import { Reconnect } from "opencode-runtime-fallback/rpc"

const client = OpenCode.make({ baseUrl: opencodeBaseUrl })
const reconnect = client.rpc(Reconnect)
let eventSeen = false
let closed = false

type Status = {
  sessionID: string
  state: "waiting" | "attempting" | "recovered" | "stopped"
  delayMs?: number
  nextRetryAt?: number
  round?: number
  model?: string
}
function display(status: Status) {
  const remaining = status.nextRetryAt === undefined
    ? status.delayMs ?? 0 : Math.max(0, status.nextRetryAt - Date.now())
  const text = status.state === "waiting"
    ? `⟳ 模型暂不可用，${Math.ceil(remaining / 1000)} 秒后重连。第 ${status.round ?? "?"} 轮。`
    : status.state === "attempting"
      ? `⟳ 正在尝试连接：${status.model ?? "当前模型"}。`
      : status.state === "recovered"
        ? "✓ 模型已响应，继续回答。"
        : "停止自动重连。"

  // 由 ACP 适配器发送到客户端，不调用 OpenCode session.synthetic。
  sendAgentMessageChunk({ sessionId: acpSessionId, text })
}
const stop = reconnect.events.on("status", (event) => {
  if (closed || event.data.sessionID !== sessionID) return
  if (event.location?.directory !== location.directory) return
  eventSeen = true
  display(event.data as Status)
})

const snapshot = await reconnect.status({ sessionID }, { location }) as { active: boolean } & Partial<Status>
if (!closed && !eventSeen && snapshot.active && snapshot.state) {
  display({ ...snapshot, sessionID } as Status)
}

// 页面关闭、ACP 会话结束或适配器重载时调用。
function close() {
  closed = true
  stop()
}
```

`location` 是当前 OpenCode 项目位置，格式为 `{ directory: "/absolute/project" }`。订阅先建立，快照后查询。查询期间收到实时事件时丢弃快照，防止旧状态覆盖新状态。页面切换会话、重连或插件重载需要重建订阅并查询快照。RPC 事件是实时事件，断线期间的事件不会补发。`delayMs` 和 `nextRetryAt` 只用于 `waiting` 倒计时。

`sendAgentMessageChunk` 是 ACP 适配器自己的发送函数，不属于本插件。该仓库没有第三方 ACP 页面代码，因此本示例完成的是稳定契约，不代表任意 ACP 客户端已经自动接通。

## 原生终端提示

OpenCode TUI 加载包的 `./tui` 导出，使用原生 toast 显示四种状态。提示仅属于当前路由会话和项目；切换会话与传输重连触发快照查询。插件卸载取消订阅和未完成的快照请求。

Toast 不属于聊天消息，不保存在历史里。等待提示显示 5 秒，尝试、恢复、停止提示显示 3 秒；不是常驻倒计时条。状态文字不会写入会话上下文。安装必须保留整个包的 `package.json` 和 `dist/`，只复制服务端 `index.js` 不会加载 TUI。
