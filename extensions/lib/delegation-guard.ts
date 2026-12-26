/**
 * Full-delegation guard core, moved out of gs-monitor so it never depends on that package or on its monitor
 * being active (gs-monitor#68).
 *
 * Gentle Shell's real orchestrator mode comes from `lib/orchestrator-mode-policy.ts`: the
 * `GENTLE_PI_ORCHESTRATOR_MODE` environment override first, then the active session profile's
 * `workflow[profile].orchestratorMode` stored in `<gentle-pi config home>/profiles.json`, then the default
 * `organic`. The profile itself is resolved the way Gentle Shell resolves it: an explicit session binding recorded
 * as a `gentle-pi.session-profile/v1` custom entry on the active branch, else the shared defaults local pin → repo
 * declaration → global `active` in `profiles.json`. This module reads those files directly, read-only, and never
 * imports the gentle-pi package.
 *
 * Tool observations come from Pi's real `tool_execution_start` event (`ToolExecutionStartEvent` in
 * `dist/core/extensions/types.d.ts`: `toolName`, `args`, `toolCallId`, optional `parentToolCallId`), never from the
 * assistant's prose. The classification and the work-to-profile table below are explicit and tested.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"

/** Injectable environment so tests never touch `process.env`. */
export type DelegationEnv = Record<string, string | undefined>

/** Gentle Shell's real environment override for the orchestrator workflow mode. */
export const ORCHESTRATOR_MODE_ENV = "GENTLE_PI_ORCHESTRATOR_MODE"
/** Gentle Shell's follow mode: ignore a recorded inherited profile and resolve the live defaults. */
export const PROFILE_FOLLOW_ENV = "GENTLE_PI_PROFILE_FOLLOW"
/** Gentle Shell's child-session marker: a subagent child doing its own work is never guarded. */
export const CHILD_SESSION_ENV = "GENTLE_PI_AGENTS_CHILD"
/** Override of the subagent task store, for tests and unusual installations. */
export const TASKS_DIR_ENV = "PI_WARDEN_GS_DELEGATION_TASKS_DIR"
/** Override of the stall threshold used to suggest `subagent_send_message` for a quiet child. */
export const STALL_MS_ENV = "PI_WARDEN_GS_DELEGATION_STALL_MS"

/** Five minutes without an observable change: the default stall threshold. */
export const STALL_MS = 5 * 60_000

export const ORCHESTRATOR_MODES = ["organic", "full-delegation"] as const
export type OrchestratorMode = (typeof ORCHESTRATOR_MODES)[number]

export type WorkKind = "write" | "test" | "build" | "container" | "read" | "other"
export type DelegableKind = Exclude<WorkKind, "read" | "other">

/** Explicit work→profile table for the subagent_run the guard orders (gs-monitor#46). */
export const WORK_PROFILES: Record<Exclude<WorkKind, "other">, string> = {
	write: "gentle-ai-worker",
	read: "gentle-ai-explore",
	test: "gentle-ai-runner",
	build: "gentle-ai-runner",
	container: "gentle-ai-runner",
}

export interface ToolClassification {
	kind: WorkKind
	delegable: boolean
	path?: string
	command?: string
}

export interface DelegationObservation {
	tool: string
	kind: DelegableKind
	toolCallId?: string
	path?: string
	command?: string
}

export type OrchestratorModeResolution =
	| {
			available: true
			mode: OrchestratorMode
			source: "environment" | "session_profile" | "default"
			profileName?: string
	  }
	| { available: false; cause: string }

/** One subagent task record as the guard reads it from Gentle Shell's task store. */
export interface SubagentTask {
	id: string
	status: string
	parentSessionId: string | undefined
	lastActivityMs: number
	fileMtimeMs: number
}

// ---------------------------------------------------------------- small helpers

/** First non-empty line of a message: everything shown to the human stays on one line. */
export function firstLine(text: string): string {
	return (
		text
			.split("\n")
			.map((line) => line.trim())
			.find((line) => line.length > 0) ?? ""
	)
}

export function causeOf(error: unknown): string {
	return firstLine(error instanceof Error ? error.message : String(error)) || "causa desconocida"
}

/** `<key> · no disponible: <cause>`, the one line every failure degrades to. */
export function degradedLine(key: string, cause: string): string {
	return `${key} · no disponible: ${firstLine(cause) || "causa desconocida"}`
}

export function isMissing(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException | undefined)?.code
	if (code === "ENOENT") return true
	return causeOf(error).includes("ENOENT")
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

function parseArgs(value: unknown): Record<string, unknown> {
	if (typeof value === "string") {
		try {
			const parsed = JSON.parse(value) as unknown
			return isRecord(parsed) ? parsed : {}
		} catch {
			return {}
		}
	}
	return isRecord(value) ? value : {}
}

function textOf(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined
	const trimmed = value.trim()
	return trimmed.length > 0 ? trimmed : undefined
}

// ---------------------------------------------------------------- tool classification

/** Repository-relative edit surface when the observed path is under `cwd`; otherwise the observed path itself. */
function editSurfaceOf(raw: string | undefined, cwd?: string): string | undefined {
	const path = textOf(raw)
	if (path === undefined) return undefined
	if (!isAbsolute(path) || cwd === undefined || cwd.length === 0) return path
	const rel = relative(cwd, path)
	if (rel.length > 0 && !rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel)) return rel
	return path
}

function commandSegments(command: string): string[] {
	return command
		.split(/(?:&&|\|\||[;|\n])/)
		.map((segment) => segment.trim())
		.map((segment) => segment.replace(/^(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S*)\s+)+/, ""))
		.map((segment) => segment.replace(/^sudo\s+/, ""))
		.filter((segment) => segment.length > 0)
}

const CONTAINER_COMMAND =
	/^(?:docker(?:\s+compose)?|docker-compose|podman(?:\s+compose)?|podman-compose|kubectl|helm|nerdctl|ctr|buildah|skopeo|oc)(?:\s|$)/i
const TEST_COMMAND =
	/^(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|t)(?:\s|$)|(?:npx|pnpm\s+exec|yarn\s+exec|bunx)\s+(?:jest|vitest|mocha|ava|tap|tsc)(?:\s|$)|(?:jest|vitest|pytest|phpunit|rspec)(?:\s|$)|node\s+--test(?:\s|$)|python3?\s+-m\s+pytest(?:\s|$)|cargo\s+test(?:\s|$)|go\s+test(?:\s|$)|mvn\s+(?:test|verify)(?:\s|$)|(?:\.\/)?gradlew?\s+test(?:\s|$)|dotnet\s+test(?:\s|$)|deno\s+test(?:\s|$)|make\s+(?:test|check)(?:\s|$))/i
const BUILD_COMMAND =
	/^(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?build(?:\s|$)|(?:npx|pnpm\s+exec|yarn\s+exec|bunx)\s+(?:tsc|vite\s+build|next\s+build)(?:\s|$)|tsc(?:\s|$)|vite\s+build(?:\s|$)|next\s+build(?:\s|$)|cargo\s+build(?:\s|$)|go\s+build(?:\s|$)|mvn\s+(?:package|install|compile)(?:\s|$)|(?:\.\/)?gradlew?\s+(?:build|assemble|check)(?:\s|$)|dotnet\s+build(?:\s|$)|make(?:\s|$)|cmake\s+--build(?:\s|$))/i

function classifyShell(command: string): ToolClassification {
	for (const segment of commandSegments(command)) {
		if (CONTAINER_COMMAND.test(segment)) return { kind: "container", delegable: true, command }
		if (TEST_COMMAND.test(segment)) return { kind: "test", delegable: true, command }
		if (BUILD_COMMAND.test(segment)) return { kind: "build", delegable: true, command }
	}
	return { kind: "other", delegable: false, command }
}

/**
 * Classifies one real Pi tool event. Writes/edits are delegable to gentle-ai-worker; shell tests, builds and
 * container commands to gentle-ai-runner; reads/searches are classified as read and never delegable (gs-monitor#46).
 */
export function classifyToolEvent(
	event: { toolName?: unknown; args?: unknown },
	cwd?: string,
): ToolClassification | undefined {
	const toolName = textOf(event.toolName)
	if (toolName === undefined) return undefined
	const args = parseArgs(event.args)
	if (toolName === "write" || toolName === "edit" || toolName === "multi_edit") {
		const rawPath = textOf(args.path) ?? textOf(args.file_path)
		const classification: ToolClassification = { kind: "write", delegable: true }
		const surface = editSurfaceOf(rawPath, cwd)
		if (surface !== undefined) classification.path = surface
		return classification
	}
	if (toolName === "read" || toolName === "grep" || toolName === "find" || toolName === "ls") {
		const rawPath = textOf(args.path)
		const surface = editSurfaceOf(rawPath, cwd)
		return surface === undefined ? { kind: "read", delegable: false } : { kind: "read", delegable: false, path: surface }
	}
	if (toolName === "bash" || toolName === "powershell") {
		const command = textOf(args.command)
		if (command === undefined) return undefined
		return classifyShell(command)
	}
	return { kind: "other", delegable: false }
}

/** Turns one `tool_execution_start` payload into a delegable observation, or undefined for reads/other tools. */
export function observeToolEvent(
	event: { toolName?: unknown; args?: unknown; toolCallId?: unknown },
	cwd?: string,
): DelegationObservation | undefined {
	const classification = classifyToolEvent(event, cwd)
	if (classification?.delegable !== true) return undefined
	const observation: DelegationObservation = {
		tool: textOf(event.toolName) ?? "tool",
		kind: classification.kind as DelegableKind,
	}
	const callId = textOf(event.toolCallId)
	if (callId !== undefined) observation.toolCallId = callId
	if (classification.path !== undefined) observation.path = classification.path
	if (classification.command !== undefined) observation.command = classification.command
	return observation
}

/** Tools whose `tool_execution_start` counts as launching delegation in the current turn (gs-monitor#65). */
const DELEGATION_LAUNCH_TOOLS = new Set(["subagent_run", "subagent_continue"])

/** Whether one real Pi `tool_execution_start` event launched delegation in the current turn. */
export function isDelegationLaunchEvent(event: { toolName?: unknown }): boolean {
	const toolName = textOf(event.toolName)
	return toolName !== undefined && DELEGATION_LAUNCH_TOOLS.has(toolName)
}

