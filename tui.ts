import { Plugin } from "@opencode/plugin/tui"
import { createComputed, createRoot } from "solid-js"
import { Reconnect } from "./rpc"
import type { ReconnectStatus } from "./reconnect"
import { reconnectToast } from "./tui-status"

export default Plugin.define({
	id: "opencode-model-fallback.tui",
	setup(context) {
		const reconnect = context.client.rpc(Reconnect)
		let disposed = false
		let revision = 0
		let request: AbortController | undefined
		const location = () => context.location ?? context.data.location.default()
		const activeSessionID = () => {
			const route = context.ui.router.current()
			return route.type === "session" ? route.sessionID : undefined
		}
		const show = (status: ReconnectStatus) => {
			try {
				context.ui.toast.show(reconnectToast(status))
			} catch (error) {
				console.warn("Reconnect toast failed", error)
			}
		}
		const stop = reconnect.events.on("status", (event) => {
			if (disposed || event.location?.directory !== location().directory || event.data.sessionID !== activeSessionID()) return
			revision++
			show(event.data as ReconnectStatus)
		})
		const refresh = () => {
			request?.abort()
			const sessionID = activeSessionID()
			const currentLocation = location()
			if (!sessionID || disposed) return
			const controller = new AbortController()
			request = controller
			const before = revision
			void reconnect.status({ sessionID }, { location: currentLocation, signal: controller.signal }).then((state) => {
				if (disposed || controller.signal.aborted || before !== revision) return
				const snapshot = state as { active: boolean } & Partial<ReconnectStatus>
				if (snapshot.active && snapshot.state) {
					show({ sessionID, ...snapshot } as ReconnectStatus)
				}
			}).catch((error) => {
				if (!controller.signal.aborted) console.warn("Reconnect status unavailable", error)
			})
		}
		const dispose = createRoot((dispose) => {
			createComputed(refresh)
			return dispose
		})
		const stopConnected = context.data.on("server.connected", refresh)
		return () => {
			disposed = true
			request?.abort()
			stop()
			stopConnected()
			dispose()
		}
	},
})
