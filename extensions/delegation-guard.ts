// Full-delegation guard — owned by this package and independent of gs-monitor.
//
// A session whose real Gentle Shell profile is `full-delegation` must delegate the delegable work it would
// otherwise do itself. This extension observes Pi's real `tool_execution_start` events at all times — no
// monitor has to be turned on (gs-monitor#68) — and at `turn_end`, when the turn performed delegable work
// itself and did not launch `subagent_run`/`subagent_continue` in that same turn, blocks the close and
// re-injects one hidden `custom_message` (`display: false`) with the concrete delegation call and the observed
// evidence. The guard never launches delegation by itself.
//
// Fail-open everywhere it cannot prove the mode or the work: outside full-delegation, in a child session
// (`GENTLE_PI_AGENTS_CHILD=1`), with no delegable work, or when the profile/session source or the subagent task
// store cannot be read — that last case degrades to one `delegation-guard · no disponible: <cause>` line and
// lets the turn close. `subagent_send_message` is steering, never delegation.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import {
	CHILD_SESSION_ENV,
	causeOf,
	classifyToolCallEvent,
	degradedLine,
	delegationGuardDecision,
	isDelegationLaunchEvent,
	observeToolEvent,
	preToolGuardDecision,
	readSubagentTasks,
	resolveExploreBurstThreshold,
	resolveOrchestratorMode,
	resolveStallThresholdMs,
	resolveSubagentTasksRoot,
	type DelegationEnv,
	type DelegationObservation,
	type SubagentTask,
} from "./lib/delegation-guard.ts"

export const DELEGATION_MESSAGE_TYPE = "pi-warden-gs.delegation"
export const COMMAND = "delegation-guard"

export interface DelegationGuardOptions {
	/** Injectable environment; defaults to `process.env`. */
	env?: DelegationEnv
	/** Injectable clock; defaults to `Date.now`. */
	now?: () => number
	/** Override of the home used for the profile store and the task store. */
	homeDir?: string
}

interface GuardContext {
	cwd?: string
	ui?: { notify?: (message: string, level?: string) => void }
	sessionManager?: { getSessionId?: () => string | undefined; getSessionFile?: () => string | undefined }
}

function notify(ctx: GuardContext | undefined, message: string, level: "info" | "warning"): void {
	try {
		ctx?.ui?.notify?.(message, level)
	} catch {
		// A UI that refuses the notice never turns a degradation into a broken turn.
	}
}

function ownSessionId(ctx: GuardContext | undefined): string | undefined {
	const id = ctx?.sessionManager?.getSessionId?.()
	return id === undefined || id.length === 0 ? undefined : id
}

export default function delegationGuard(pi: ExtensionAPI, options: DelegationGuardOptions = {}): void {
	const envAt = (): DelegationEnv => options.env ?? process.env
	const now = (): number => (options.now ?? Date.now)()
	/** Real Pi tool events of the current turn that count as delegable work. */
	const observations: DelegationObservation[] = []
	/** Whether the current turn launched `subagent_run`/`subagent_continue`. */
	let delegatedInTurn = false
	/** Read/search tool calls observed in the current turn (exploration burst counter). */
	let explorationCount = 0
	/** Tool call ids already blocked before execution, so a later execution event cannot re-observe them. */
	const blockedToolCallIds = new Set<string>()
	/** Warnings/degradations already reported in this session, so a persistent fault warns once. */
	const notified = new Set<string>()
	const notifyOnce = (ctx: GuardContext | undefined, message: string): void => {
		if (notified.has(message)) return
		notified.add(message)
		notify(ctx, message, "warning")
	}

	pi.on("turn_start", () => {
		observations.length = 0
		delegatedInTurn = false
		explorationCount = 0
		blockedToolCallIds.clear()
	})

	// Blocks delegable work before execution and caps read/search bursts in full-delegation turns. Fail-open
	// on every source it cannot prove, never throwing into Pi's tool call path.
	pi.on(
		"tool_call",
		(
			event: { toolName?: unknown; input?: unknown; toolCallId?: unknown; parentToolCallId?: unknown } | undefined,
			ctx: GuardContext,
		) => {
			try {
				const parentToolCallId = event?.parentToolCallId
				if (typeof parentToolCallId === "string" && parentToolCallId.trim().length > 0) return undefined
				const env = envAt()
				if (env[CHILD_SESSION_ENV] === "1") return undefined
				if (isDelegationLaunchEvent(event ?? {})) {
					delegatedInTurn = true
					return undefined
				}
				const classification = classifyToolCallEvent(event ?? {}, ctx?.cwd)
				if (classification === undefined) return undefined
				if (!classification.delegable && classification.kind !== "read") return undefined
				if (delegatedInTurn) return undefined
				const own = ownSessionId(ctx)
				if (own === undefined) return undefined
				const mode = resolveOrchestratorMode({
					env,
					...(ctx?.cwd === undefined ? {} : { cwd: ctx.cwd }),
					...(options.homeDir === undefined ? {} : { homeDir: options.homeDir }),
					...(ctx?.sessionManager?.getSessionFile?.() === undefined
						? {}
						: { sessionFile: ctx.sessionManager.getSessionFile() }),
				})
				if (!mode.available) {
					notifyOnce(ctx, degradedLine(COMMAND, `modo del perfil: ${mode.cause}`))
					return undefined
				}
				if (mode.warning !== undefined) notifyOnce(ctx, mode.warning)
				if (mode.mode !== "full-delegation") return undefined
				try {
					const root = resolveSubagentTasksRoot({ env, ...(options.homeDir === undefined ? {} : { homeDir: options.homeDir }) })
					readSubagentTasks(root).filter((task) => task.parentSessionId === own)
				} catch (error) {
					notifyOnce(ctx, degradedLine(COMMAND, `store de subagentes: ${causeOf(error)}`))
					return undefined
				}
				if (classification.kind === "read") explorationCount += 1
				const decision = preToolGuardDecision({
					toolName: typeof event?.toolName === "string" ? event.toolName : "tool",
					classification,
					mode,
					delegatedInTurn: false,
					explorationCount,
					exploreBurstThreshold: resolveExploreBurstThreshold(env),
					command: COMMAND,
				})
				if (decision === undefined) return undefined
				const callId = typeof event?.toolCallId === "string" ? event.toolCallId : undefined
				if (callId !== undefined && callId.length > 0) blockedToolCallIds.add(callId)
				return { block: true, reason: decision.reason }
			} catch (error) {
				notifyOnce(ctx, degradedLine(COMMAND, causeOf(error)))
				return undefined
			}
		},
	)

	// Observed always, regardless of any monitor being active (gs-monitor#68); reading Pi's real tool events,
	// never the assistant's prose (gs-monitor#46).
	pi.on(
		"tool_execution_start",
		(event: { toolName?: unknown; args?: unknown; toolCallId?: unknown; parentToolCallId?: unknown }, ctx: GuardContext) => {
			try {
				const parentToolCallId = event.parentToolCallId
				if (typeof parentToolCallId === "string" && parentToolCallId.trim().length > 0) return
				const callId = typeof event.toolCallId === "string" ? event.toolCallId : undefined
				if (callId !== undefined && blockedToolCallIds.has(callId)) return
				if (isDelegationLaunchEvent(event)) delegatedInTurn = true
				const observation = observeToolEvent(event, ctx?.cwd)
				if (observation !== undefined) observations.push(observation)
			} catch {
				// Observing a tool never breaks the tool call itself.
			}
		},
	)

	pi.on("turn_end", async (event: { entries?: unknown[] } | undefined, ctx: GuardContext) => {
		const observed = observations.splice(0, observations.length)
		const delegatedThisTurn = delegatedInTurn
		delegatedInTurn = false
		try {
			const env = envAt()
			// Only an orchestrating session is guarded; a subagent child doing its own work is normal.
			if (env[CHILD_SESSION_ENV] === "1") return undefined
			if (observed.length === 0 || delegatedThisTurn) return undefined
			const own = ownSessionId(ctx)
			if (own === undefined) return undefined
			const mode = resolveOrchestratorMode({
				env,
				...(ctx?.cwd === undefined ? {} : { cwd: ctx.cwd }),
				...(options.homeDir === undefined ? {} : { homeDir: options.homeDir }),
				...(ctx?.sessionManager?.getSessionFile?.() === undefined ? {} : { sessionFile: ctx.sessionManager.getSessionFile() }),
			})
			if (!mode.available) {
				notifyOnce(ctx, degradedLine(COMMAND, `modo del perfil: ${mode.cause}`))
				return undefined
			}
			if (mode.warning !== undefined) notifyOnce(ctx, mode.warning)
			if (mode.mode !== "full-delegation") return undefined
			let tasks: SubagentTask[] = []
			try {
				const root = resolveSubagentTasksRoot({ env, ...(options.homeDir === undefined ? {} : { homeDir: options.homeDir }) })
				tasks = readSubagentTasks(root).filter((task) => task.parentSessionId === own)
			} catch (error) {
				notifyOnce(ctx, degradedLine(COMMAND, `store de subagentes: ${causeOf(error)}`))
				return undefined
			}
			const decision = delegationGuardDecision({
				observations: observed,
				mode,
				tasks,
				delegatedInTurn: delegatedThisTurn,
				nowMs: now(),
				thresholdMs: resolveStallThresholdMs(env),
				command: COMMAND,
			})
			if (decision === undefined) return undefined
			const entry = {
				type: "custom_message",
				customType: DELEGATION_MESSAGE_TYPE,
				content: decision.content,
				display: false,
				details: decision.details,
			}
			const entries = Array.isArray(event?.entries) ? [...event.entries, entry] : [entry]
			return decision.block ? { entries, continue: true } : { entries }
		} catch (error) {
			notifyOnce(ctx, degradedLine(COMMAND, causeOf(error)))
			return undefined
		}
	})
}
