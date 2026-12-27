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

import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs"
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

/** Override of the read/search burst allowed in one full-delegation turn before delegating exploration. */
export const EXPLORE_BURST_ENV = "PI_WARDEN_GS_DELEGATION_EXPLORE_BURST"

/** Three read/search calls pass; the fourth blocks with `gentle-ai-explore`. */
export const EXPLORE_BURST = 4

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
			warning?: string
	  }
	| { available: false; cause: string }

/** One subagent task record as the guard reads it from Gentle Shell's task store. */
export interface SubagentTask {
	id: string
	status: string
	parentSessionId: string | undefined
	sessionPath: string | undefined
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

/** Quote-aware split on shell control operators (`&&`, `||`, `;`, `|`, newline) into token arrays. */
function tokenizeShellSegments(command: string): string[][] {
	const segments: string[][] = []
	let current: string[] = []
	let token = ""
	let hasToken = false
	let quote: "'" | '"' | null = null
	const pushToken = (): void => {
		if (hasToken) {
			current.push(token)
			token = ""
			hasToken = false
		}
	}
	const pushSegment = (): void => {
		pushToken()
		if (current.length > 0) segments.push(current)
		current = []
	}
	for (let index = 0; index < command.length; index += 1) {
		const char = command[index]!
		if (quote === "'") {
			if (char === "'") quote = null
			else token += char
			hasToken = true
			continue
		}
		if (quote === '"') {
			if (char === "\\" && index + 1 < command.length) {
				token += command[index + 1]
				index += 1
			} else if (char === '"') {
				quote = null
			} else {
				token += char
			}
			hasToken = true
			continue
		}
		if (char === "\\" && index + 1 < command.length) {
			token += command[index + 1]
			index += 1
			hasToken = true
			continue
		}
		if (char === "'" || char === '"') {
			quote = char
			hasToken = true
			continue
		}
		if (char === " " || char === "\t" || char === "\r") {
			pushToken()
			continue
		}
		if (char === "\n" || char === ";") {
			pushSegment()
			continue
		}
		if ((char === "&" && command[index + 1] === "&") || (char === "|" && command[index + 1] === "|")) {
			pushSegment()
			index += 1
			continue
		}
		if (char === "|") {
			pushSegment()
			continue
		}
		token += char
		hasToken = true
	}
	pushSegment()
	return segments
}

const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/
const SHELL_WRAPPERS = new Set(["sh", "bash", "zsh", "dash"])
const MAX_WRAPPER_DEPTH = 8

function baseCommand(token: string): string {
	return basename(token).toLowerCase()
}

/** Unwraps shell wrappers (`sh -c`, `nohup`, `timeout`, `xargs`, `env`, `command`, `exec`, `sudo`) recursively. */
function leafCommandsFromTokens(input: readonly string[], depth: number): string[][] {
	if (input.length === 0) return []
	if (depth > MAX_WRAPPER_DEPTH) return [[...input]]
	let tokens = [...input]
	while (tokens.length > 0 && ENV_ASSIGNMENT.test(tokens[0]!)) tokens.shift()
	if (tokens.length === 0) return []
	const base = baseCommand(tokens[0]!)
	if (SHELL_WRAPPERS.has(base)) {
		const flagIndex = tokens.findIndex((token, index) => index > 0 && /^-[A-Za-z]*c[A-Za-z]*$/.test(token))
		const inner = flagIndex === -1 ? undefined : tokens[flagIndex + 1]
		if (inner !== undefined) {
			const leaves: string[][] = []
			for (const segment of tokenizeShellSegments(inner)) leaves.push(...leafCommandsFromTokens(segment, depth + 1))
			return leaves
		}
		return [tokens]
	}
	if (base === "nohup") return leafCommandsFromTokens(tokens.slice(1), depth + 1)
	if (base === "timeout") {
		let index = 1
		const takesArg = new Set(["-s", "--signal", "-k", "--kill-after"])
		while (index < tokens.length && tokens[index]!.startsWith("-")) {
			index += takesArg.has(tokens[index]!) ? 2 : 1
		}
		if (index < tokens.length) index += 1
		return leafCommandsFromTokens(tokens.slice(index), depth + 1)
	}
	if (base === "xargs") {
		let index = 1
		const takesArg = new Set([
			"-n", "--max-args", "-I", "-P", "--max-procs", "-L", "--max-lines", "-s", "--max-chars", "-d", "--delimiter", "-E", "--eof", "-a", "--arg-file",
		])
		while (index < tokens.length && tokens[index]!.startsWith("-")) {
			index += takesArg.has(tokens[index]!) ? 2 : 1
		}
		return leafCommandsFromTokens(tokens.slice(index), depth + 1)
	}
	if (base === "env") {
		let index = 1
		const takesArg = new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"])
		while (index < tokens.length) {
			const token = tokens[index]!
			if (token.startsWith("-")) index += takesArg.has(token) ? 2 : 1
			else if (ENV_ASSIGNMENT.test(token)) index += 1
			else break
		}
		return leafCommandsFromTokens(tokens.slice(index), depth + 1)
	}
	if (base === "command") {
		let index = 1
		while (index < tokens.length && tokens[index]!.startsWith("-")) index += 1
		return leafCommandsFromTokens(tokens.slice(index), depth + 1)
	}
	if (base === "exec") {
		let index = 1
		const takesArg = new Set(["-a"])
		while (index < tokens.length && tokens[index]!.startsWith("-")) {
			index += takesArg.has(tokens[index]!) ? 2 : 1
		}
		return leafCommandsFromTokens(tokens.slice(index), depth + 1)
	}
	if (base === "sudo") {
		let index = 1
		const takesArg = new Set(["-u", "-g", "-C", "-D", "-h", "-p", "-r", "-t", "-T", "-U"])
		while (index < tokens.length) {
			const token = tokens[index]!
			if (token.startsWith("-")) index += takesArg.has(token) ? 2 : 1
			else if (ENV_ASSIGNMENT.test(token)) index += 1
			else break
		}
		return leafCommandsFromTokens(tokens.slice(index), depth + 1)
	}
	return [tokens]
}

const TEST_COMMAND =
	/^(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|t)(?:\s|$)|(?:npx|pnpm\s+exec|yarn\s+exec|bunx)\s+(?:jest|vitest|mocha|ava|tap|tsc)(?:\s|$)|(?:jest|vitest|pytest|phpunit|rspec)(?:\s|$)|node\s+--test(?:\s|$)|python3?\s+-m\s+pytest(?:\s|$)|cargo\s+test(?:\s|$)|go\s+test(?:\s|$)|mvn\s+(?:test|verify)(?:\s|$)|(?:\.\/)?gradlew?\s+test(?:\s|$)|dotnet\s+test(?:\s|$)|deno\s+test(?:\s|$)|make\s+(?:test|check)(?:\s|$))/i
const BUILD_COMMAND =
	/^(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?build(?:\s|$)|(?:npx|pnpm\s+exec|yarn\s+exec|bunx)\s+(?:tsc|vite\s+build|next\s+build)(?:\s|$)|tsc(?:\s|$)|vite\s+build(?:\s|$)|next\s+build(?:\s|$)|cargo\s+build(?:\s|$)|go\s+build(?:\s|$)|mvn\s+(?:package|install|compile)(?:\s|$)|(?:\.\/)?gradlew?\s+(?:build|assemble|check)(?:\s|$)|dotnet\s+build(?:\s|$)|cmake\s+--build(?:\s|$))/i

const CONTAINER_BASES = new Set(["docker", "docker-compose", "podman", "podman-compose", "kubectl", "helm", "nerdctl", "ctr", "buildah", "skopeo", "oc"])
const DOCKER_READ_ONLY = new Set(["ps", "logs", "images", "inspect", "version", "info", "stats"])
const COMPOSE_READ_ONLY = new Set(["ps", "logs", "config"])
const GROUP_READ_ONLY = new Set(["ls", "list", "inspect"])
const KUBECTL_READ_ONLY = new Set(["get", "describe", "logs", "explain", "version", "api-resources"])
const HELM_READ_ONLY = new Set(["list", "ls", "status", "get", "show", "version", "search", "history"])
const INSPECT_READ_ONLY = new Set(["inspect", "ls", "version", "info"])

/** Flags that consume the following token as their value before a container subcommand or inside it. */
const CONTAINER_VALUE_FLAGS = new Set([
	"-c",
	"--config",
	"-n",
	"--namespace",
	"--context",
	"--kube-context",
	"--kubeconfig",
	"--cluster",
	"-s",
	"--server",
	"--kube-apiserver",
	"--user",
	"--token",
	"--as",
	"--as-group",
	"--certificate-authority",
	"--client-certificate",
	"--client-key",
	"--request-timeout",
	"--cache-dir",
	"--profile",
	"--profile-output",
	"-v",
	"--log-level",
	"-H",
	"--host",
	"--connection",
	"--url",
	"--identity",
	"--root",
	"--runroot",
	"--storage-driver",
	"--events-backend",
	"--tmpdir",
	"--cgroup-manager",
	"--conmon",
	"--module",
	"--network-config-dir",
	"-f",
	"--file",
	"-p",
	"--project-name",
	"--project-directory",
	"--env-file",
	"--ansi",
	"--progress",
	"--parallel",
	"--registry-config",
	"--repository-cache",
	"--repository-config",
	"--burst-limit",
	"--qps",
	"--kube-as-user",
	"--kube-token",
	"--address",
])

/** Positional tokens after the container command, skipping interspersed flags and their values. */
function containerPositionals(tokens: readonly string[]): string[] {
	const positionals: string[] = []
	for (let index = 1; index < tokens.length; index += 1) {
		const token = tokens[index]!
		if (token === "--") continue
		if (token.startsWith("-") && token.length > 1) {
			if (!token.includes("=") && CONTAINER_VALUE_FLAGS.has(token)) index += 1
			continue
		}
		positionals.push(token.toLowerCase())
	}
	return positionals
}

/** Container families stay delegable except for their read-only query subcommands. */
function classifyContainerTokens(tokens: readonly string[]): WorkKind | undefined {
	if (tokens.length === 0) return undefined
	const head = baseCommand(tokens[0]!)
	if (!CONTAINER_BASES.has(head)) return undefined
	const positionals = containerPositionals(tokens)
	const sub = positionals[0]
	if (head === "docker" || head === "podman") {
		if (sub === "compose") {
			const composeSub = positionals[1]
			return composeSub !== undefined && COMPOSE_READ_ONLY.has(composeSub) ? "other" : "container"
		}
		if (sub === undefined) {
			return tokens.slice(1).some((token) => token === "--version" || token === "-v") ? "other" : "container"
		}
		if (DOCKER_READ_ONLY.has(sub)) return "other"
		if ((sub === "image" || sub === "network" || sub === "volume") && positionals[1] !== undefined) {
			return GROUP_READ_ONLY.has(positionals[1]!) ? "other" : "container"
		}
		return "container"
	}
	if (head === "docker-compose" || head === "podman-compose") {
		return sub !== undefined && COMPOSE_READ_ONLY.has(sub) ? "other" : "container"
	}
	if (head === "kubectl") {
		if (sub !== undefined && KUBECTL_READ_ONLY.has(sub)) return "other"
		if (sub === "config" && positionals[1] === "view") return "other"
		return "container"
	}
	if (head === "helm") {
		return sub !== undefined && HELM_READ_ONLY.has(sub) ? "other" : "container"
	}
	if (head === "ctr" || head === "buildah" || head === "skopeo") {
		return sub !== undefined && INSPECT_READ_ONLY.has(sub) ? "other" : "container"
	}
	return "container"
}

function classifyMakeTokens(tokens: readonly string[]): WorkKind | undefined {
	if (tokens.length === 0 || baseCommand(tokens[0]!) !== "make") return undefined
	const targets: string[] = []
	const takesArg = new Set(["-C", "-f", "-I", "-o", "-W"])
	for (let index = 1; index < tokens.length; index += 1) {
		const token = tokens[index]!
		if (token === "--") continue
		if (token.startsWith("-")) {
			if (takesArg.has(token)) index += 1
			continue
		}
		if (ENV_ASSIGNMENT.test(token)) continue
		targets.push(token.toLowerCase())
	}
	if (targets.some((target) => target === "test" || target === "check")) return "test"
	const cleanupOnly = new Set(["clean", "distclean", "help"])
	if (targets.length > 0 && targets.every((target) => cleanupOnly.has(target))) return "other"
	return "build"
}

function classifyLeafTokens(tokens: readonly string[], command: string): ToolClassification {
	const joined = tokens.join(" ")
	const container = classifyContainerTokens(tokens)
	if (container !== undefined) return { kind: container, delegable: container === "container", command }
	if (TEST_COMMAND.test(joined)) return { kind: "test", delegable: true, command }
	const make = classifyMakeTokens(tokens)
	if (make !== undefined) return { kind: make, delegable: make !== "other", command }
	if (BUILD_COMMAND.test(joined)) return { kind: "build", delegable: true, command }
	return { kind: "other", delegable: false, command }
}

function classifyShell(command: string): ToolClassification {
	for (const segment of tokenizeShellSegments(command)) {
		for (const leaf of leafCommandsFromTokens(segment, 0)) {
			if (leaf.length === 0) continue
			const classification = classifyLeafTokens(leaf, command)
			if (classification.delegable) return classification
		}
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

/**
 * Classifies one Pi `tool_call` event. Its payload carries the tool input under `input` instead of `args`;
 * classification and wrapper unwrapping stay delegated to `classifyToolEvent` so both guards share one source.
 */
export function classifyToolCallEvent(
	event: { toolName?: unknown; input?: unknown },
	cwd?: string,
): ToolClassification | undefined {
	return classifyToolEvent({ toolName: event.toolName, args: event.input }, cwd)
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

// ---------------------------------------------------------------- profile/mode source

/**
 * The gentle-pi config home, matching `resolveGentlePiConfigHome` in Gentle Shell: a bundled prefix's derived
 * `<prefix>/config/gentle-ai`, then `GENTLE_PI_CONFIG_HOME`, then the launcher marker `GENTLE_SHELL_CONFIG_HOME`,
 * then `~/.pi/gentle-ai`.
 */
export function resolveGentleAiConfigHome(options: { env?: DelegationEnv; homeDir?: string } = {}): string {
	const env = options.env ?? process.env
	const home = options.homeDir?.trim() || env.HOME?.trim() || homedir()
	const prefix = env.GENTLE_SHELL_PREFIX?.trim()
	if (prefix !== undefined && prefix.length > 0 && isAbsolute(prefix)) {
		const bundled = join(prefix, "config", "gentle-ai")
		if (existsSync(join(prefix, "versions")) || existsSync(bundled)) return bundled
	}
	const explicit = env.GENTLE_PI_CONFIG_HOME?.trim()
	if (explicit !== undefined && explicit.length > 0) return explicit
	const marker = env.GENTLE_SHELL_CONFIG_HOME?.trim()
	if (marker !== undefined && marker.length > 0 && isAbsolute(marker)) return marker
	return join(home, ".pi", "gentle-ai")
}

interface ParsedProfiles {
	profiles: Record<string, unknown>
	workflow: Record<string, unknown>
	active?: string
}

type ProfilesRead =
	| { status: "missing" }
	| { status: "invalid"; cause: string }
	| { status: "valid"; file: ParsedProfiles }

function readProfilesFile(path: string): ProfilesRead {
	if (!existsSync(path)) return { status: "missing" }
	let parsed: unknown
	try {
		parsed = JSON.parse(readFileSync(path, "utf8"))
	} catch (error) {
		return { status: "invalid", cause: `no se pudo leer ${basename(path)}: ${causeOf(error)}` }
	}
	if (!isRecord(parsed)) return { status: "invalid", cause: `${basename(path)} no es un objeto JSON` }
	const rawProfiles = parsed.profiles
	if (!isRecord(rawProfiles)) return { status: "invalid", cause: `${basename(path)} no tiene profiles` }
	const workflow = isRecord(parsed.workflow) ? parsed.workflow : {}
	return {
		status: "valid",
		file: { profiles: rawProfiles, workflow, ...(textOf(parsed.active) === undefined ? {} : { active: textOf(parsed.active) }) },
	}
}

type ProfileChoice =
	| { status: "none" }
	| { status: "no-profile" }
	| { status: "named"; name: string; origin: "user" | "inherited" }
	| { status: "failure"; cause: string }

interface SessionScanEntry {
	id?: string
	parentId?: string
	profile?: { customType: string; data?: unknown }
}

interface SessionFileScan {
	offset: number
	pending: string
	entries: SessionScanEntry[]
	malformedCount: number
	malformedCause?: string
}

const sessionScanCache = new Map<string, SessionFileScan>()
const MAX_SESSION_SCAN_FILES = 32

function pushSessionLine(state: SessionFileScan, rawLine: string): void {
	const line = rawLine.trim()
	if (line.length === 0) return
	try {
		const parsed = JSON.parse(line) as unknown
		if (!isRecord(parsed)) return
		const id = typeof parsed.id === "string" ? parsed.id : undefined
		const parentId = typeof parsed.parentId === "string" ? parsed.parentId : undefined
		let profile: SessionScanEntry["profile"]
		if (
			parsed.type === "custom" &&
			typeof parsed.customType === "string" &&
			parsed.customType.startsWith("gentle-pi.session-profile/")
		) {
			profile = { customType: parsed.customType, ...(parsed.data === undefined ? {} : { data: parsed.data }) }
		}
		const entry: SessionScanEntry = {
			...(id === undefined ? {} : { id }),
			...(parentId === undefined ? {} : { parentId }),
			...(profile === undefined ? {} : { profile }),
		}
		state.entries.push(entry)
	} catch (error) {
		state.malformedCount += 1
		state.malformedCause = causeOf(error)
	}
}

/** Reads only bytes appended since the last turn; truncation resets that file's scan. */
function scanSessionFile(file: string): { ok: true; state: SessionFileScan } | { ok: false; cause: string } {
	let fd: number
	try {
		fd = openSync(file, "r")
	} catch (error) {
		return { ok: false, cause: `no se pudo leer el archivo de sesión: ${causeOf(error)}` }
	}
	try {
		const size = fstatSync(fd).size
		let state = sessionScanCache.get(file)
		if (state === undefined || size < state.offset) {
			state = { offset: 0, pending: "", entries: [], malformedCount: 0 }
		}
		if (size > state.offset) {
			const length = size - state.offset
			const buffer = Buffer.allocUnsafe(length)
			let read = 0
			while (read < length) {
				const chunk = readSync(fd, buffer, read, length - read, state.offset + read)
				if (chunk <= 0) break
				read += chunk
			}
			const text = buffer.subarray(0, read).toString("utf8")
			state.offset += read
			const lines = (state.pending + text).split("\n")
			state.pending = lines.pop() ?? ""
			for (const line of lines) pushSessionLine(state, line)
			if (state.pending.trim().length > 0) {
				const pendingLine = state.pending
				try {
					JSON.parse(pendingLine)
					pushSessionLine(state, pendingLine)
					state.pending = ""
				} catch {
					// A writer may still be completing this line; keep it pending.
				}
			}
		}
		if (!sessionScanCache.has(file)) {
			sessionScanCache.set(file, state)
			if (sessionScanCache.size > MAX_SESSION_SCAN_FILES) {
				const oldest = sessionScanCache.keys().next().value
				if (oldest !== undefined) sessionScanCache.delete(oldest)
			}
		} else {
			sessionScanCache.set(file, state)
		}
		return { ok: true, state }
	} catch (error) {
		return { ok: false, cause: `no se pudo leer el archivo de sesión: ${causeOf(error)}` }
	} finally {
		try {
			closeSync(fd)
		} catch {
			// Closing a read-only descriptor never changes the guard decision.
		}
	}
}

/** Reads the newest session-profile family entry on the session file's active branch from the incremental scan. */
function readSessionProfileChoice(file: string | undefined): ProfileChoice {
	if (file === undefined || file.length === 0) return { status: "none" }
	if (!existsSync(file)) return { status: "none" }
	const scanned = scanSessionFile(file)
	if (!scanned.ok) return { status: "failure", cause: scanned.cause }
	const state = scanned.state
	if (state.malformedCount > 0 && state.entries.length === 0) {
		return { status: "failure", cause: `archivo de sesión ilegible: ${state.malformedCause ?? "JSON inválido"}` }
	}
	if (state.entries.length === 0) return { status: "none" }
	const parentOf = new Map<string, string | undefined>()
	let leaf: string | undefined
	for (const entry of state.entries) {
		if (entry.id === undefined) continue
		parentOf.set(entry.id, entry.parentId)
		leaf = entry.id
	}
	const active = new Set<string>()
	for (let id = leaf; id !== undefined && !active.has(id); id = parentOf.get(id)) active.add(id)
	let newest: SessionScanEntry["profile"]
	for (const entry of state.entries) {
		if (entry.id !== undefined && !active.has(entry.id)) continue
		if (entry.profile === undefined) continue
		newest = entry.profile
	}
	if (newest === undefined) return { status: "none" }
	if (newest.customType !== "gentle-pi.session-profile/v1") {
		return { status: "failure", cause: `perfil de sesión no soportado: ${String(newest.customType)}` }
	}
	const data = isRecord(newest.data) ? newest.data : undefined
	if (data === undefined) return { status: "failure", cause: "entrada de perfil de sesión ilegible" }
	if (data.kind === "clear") {
		return data.startup === "none" ? { status: "no-profile" } : { status: "none" }
	}
	if (data.kind !== "bind") return { status: "failure", cause: "entrada de perfil de sesión ilegible" }
	const name = textOf(data.name)
	const origin = data.origin
	if (name === undefined || (origin !== "user" && origin !== "local" && origin !== "repo" && origin !== "global")) {
		return { status: "failure", cause: "entrada de perfil de sesión ilegible" }
	}
	return origin === "user" ? { status: "named", name, origin: "user" } : { status: "named", name, origin: "inherited" }
}

interface GitIdentity {
	root: string
	commonDir?: string
}

function findGitIdentity(cwd: string | undefined): GitIdentity | undefined {
	if (cwd === undefined || cwd.length === 0) return undefined
	let dir = resolve(cwd)
	for (;;) {
		const dotGit = join(dir, ".git")
		if (existsSync(dotGit)) {
			let isDir = false
			try {
				isDir = statSync(dotGit).isDirectory()
			} catch {
				isDir = false
			}
			if (isDir) return { root: dir, commonDir: dotGit }
			try {
				const content = readFileSync(dotGit, "utf8").trim()
				const match = /^gitdir:\s*(.+)$/i.exec(content)
				if (match !== null) {
					const gitDir = resolve(dir, match[1]!.trim())
					const commonFile = join(gitDir, "commondir")
					if (existsSync(commonFile)) {
						const common = readFileSync(commonFile, "utf8").trim()
						return { root: dir, commonDir: resolve(gitDir, common) }
					}
					return { root: dir, commonDir: gitDir }
				}
			} catch {
				// An unreadable .git marker leaves the root known but no pin path.
			}
			return { root: dir }
		}
		const parent = dirname(dir)
		if (parent === dir) return undefined
		dir = parent
	}
}

function readPinProfile(path: string, profiles: Record<string, unknown>): string | undefined {
	if (!existsSync(path)) return undefined
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown
		if (!isRecord(parsed)) return undefined
		if (parsed.kind !== "gentle-pi.agent_model_profile_pin" || parsed.version !== 1) return undefined
		const profile = textOf(parsed.profile)
		if (profile === undefined || !Object.prototype.hasOwnProperty.call(profiles, profile)) return undefined
		return profile
	} catch {
		return undefined
	}
}

const gitIdentityCache = new Map<string, GitIdentity | null>()
const MAX_GIT_IDENTITY_CACHE = 32

function cachedGitIdentity(cwd: string | undefined): GitIdentity | undefined {
	if (cwd === undefined || cwd.length === 0) return undefined
	const key = resolve(cwd)
	const cached = gitIdentityCache.get(key)
	if (cached !== undefined) return cached ?? undefined
	const identity = findGitIdentity(key)
	if (gitIdentityCache.size >= MAX_GIT_IDENTITY_CACHE) {
		const oldest = gitIdentityCache.keys().next().value
		if (oldest !== undefined) gitIdentityCache.delete(oldest)
	}
	gitIdentityCache.set(key, identity ?? null)
	return identity
}

function resolveSharedProfileName(store: ParsedProfiles, options: { cwd?: string }): string | undefined {
	const identity = cachedGitIdentity(options.cwd)
	if (identity?.commonDir !== undefined) {
		const local = readPinProfile(join(identity.commonDir, "gentle-ai", "profile-pin.json"), store.profiles)
		if (local !== undefined) return local
	}
	if (identity !== undefined) {
		const repo = readPinProfile(join(identity.root, ".pi", "gentle-ai", "profile.json"), store.profiles)
		if (repo !== undefined) return repo
	} else if (options.cwd !== undefined && options.cwd.length > 0) {
		const repo = readPinProfile(join(options.cwd, ".pi", "gentle-ai", "profile.json"), store.profiles)
		if (repo !== undefined) return repo
	}
	const active = store.active
	if (active !== undefined && Object.prototype.hasOwnProperty.call(store.profiles, active)) return active
	return undefined
}

/**
 * Resolves the active orchestrator mode from Gentle Shell's real source. Never throws: an unreadable or malformed
 * profile/session source returns `available: false` with its cause so the caller degrades and lets the turn close.
 * A missing profile store without a bound profile means no profile, which resolves to today's `organic`.
 */
export function resolveOrchestratorMode(options: {
	env?: DelegationEnv
	cwd?: string
	sessionFile?: string
	homeDir?: string
} = {}): OrchestratorModeResolution {
	const env = options.env ?? process.env
	const envMode = env[ORCHESTRATOR_MODE_ENV]
	if (envMode === "organic" || envMode === "full-delegation") {
		return { available: true, mode: envMode, source: "environment" }
	}
	const trimmedEnvMode = envMode?.trim()
	const warning =
		envMode !== undefined &&
		envMode !== trimmedEnvMode &&
		trimmedEnvMode !== undefined &&
		(ORCHESTRATOR_MODES as readonly string[]).includes(trimmedEnvMode)
			? `${ORCHESTRATOR_MODE_ENV}=${JSON.stringify(envMode)} tiene espacios alrededor y se ignora (valor exacto: ${JSON.stringify(trimmedEnvMode)})`
			: undefined
	const available = (
		result: Extract<OrchestratorModeResolution, { available: true }>,
	): OrchestratorModeResolution => (warning === undefined ? result : { ...result, warning })
	const configHome = resolveGentleAiConfigHome({ env, ...(options.homeDir === undefined ? {} : { homeDir: options.homeDir }) })
	const choice = readSessionProfileChoice(options.sessionFile)
	if (choice.status === "failure") return { available: false, cause: choice.cause }
	if (choice.status === "no-profile") return available({ available: true, mode: "organic", source: "default" })
	let profileName: string | undefined
	if (choice.status === "named") {
		if (choice.origin === "user" || env[PROFILE_FOLLOW_ENV] !== "1") {
			profileName = choice.name
		}
	}
	const store = readProfilesFile(join(configHome, "profiles.json"))
	if (store.status === "invalid") return { available: false, cause: store.cause }
	if (store.status === "missing") {
		if (profileName !== undefined) {
			return { available: false, cause: `no se pudo leer profiles.json: no existe en ${configHome}` }
		}
		return available({ available: true, mode: "organic", source: "default" })
	}
	if (profileName === undefined) {
		profileName = resolveSharedProfileName(store.file, options.cwd === undefined ? {} : { cwd: options.cwd })
	}
	if (profileName === undefined) return available({ available: true, mode: "organic", source: "default" })
	const workflow = store.file.workflow[profileName]
	const rawMode = isRecord(workflow) ? workflow.orchestratorMode : undefined
	const mode: OrchestratorMode = rawMode === "full-delegation" ? "full-delegation" : "organic"
	return available({ available: true, mode, source: "session_profile", profileName })
}

// ---------------------------------------------------------------- subagent task store

/**
 * The task store Gentle Shell writes one JSON file per subagent into:
 * `$HOME/.gentle-shell/agent/gentle-agents/tasks`, or `<TASKS_DIR_ENV>` when set.
 */
export function resolveSubagentTasksRoot(options: { env?: DelegationEnv; homeDir?: string } = {}): string {
	const env = options.env ?? process.env
	const override = env[TASKS_DIR_ENV]?.trim()
	if (override !== undefined && override.length > 0) return resolve(override)
	const home = options.homeDir?.trim() || env.HOME?.trim() || homedir()
	return join(home, ".gentle-shell", "agent", "gentle-agents", "tasks")
}

interface CachedTaskRecord {
	mtimeMs: number
	size: number
	task: SubagentTask
}

const taskRecordCache = new Map<string, Map<string, CachedTaskRecord>>()
const MAX_TASK_CACHE_ROOTS = 16
const MAX_TASK_CACHE_FILES = 512

/**
 * Every task record in the store. An unreadable directory or a malformed record throws so the caller reports one
 * `no disponible` line with the cause instead of silently reporting "no subagents". Unchanged files (same mtime and
 * size) reuse the cached record instead of being re-read and re-parsed each turn.
 */
export function readSubagentTasks(root: string): SubagentTask[] {
	let cache = taskRecordCache.get(root)
	if (cache === undefined) {
		cache = new Map()
		taskRecordCache.set(root, cache)
		if (taskRecordCache.size > MAX_TASK_CACHE_ROOTS) {
			const oldest = taskRecordCache.keys().next().value
			if (oldest !== undefined) taskRecordCache.delete(oldest)
		}
	}
	const names = readdirSync(root)
	const present = new Set(names)
	for (const cachedName of cache.keys()) {
		if (!present.has(cachedName)) cache.delete(cachedName)
	}
	const tasks: SubagentTask[] = []
	for (const name of names) {
		if (!name.endsWith(".json")) continue
		tasks.push(readTask(root, name, cache))
	}
	return tasks
}

function readTask(root: string, name: string, cache: Map<string, CachedTaskRecord>): SubagentTask {
	const file = join(root, name)
	let stat: ReturnType<typeof statSync>
	try {
		stat = statSync(file)
	} catch (error) {
		throw new Error(`${name}: ${causeOf(error)}`)
	}
	const cached = cache.get(name)
	if (cached !== undefined && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.task
	let text: string
	try {
		text = readFileSync(file, "utf8")
	} catch (error) {
		throw new Error(`${name}: ${causeOf(error)}`)
	}
	const fileMtimeMs = Math.round(stat.mtimeMs)
	let parsed: unknown
	try {
		parsed = JSON.parse(text)
	} catch (error) {
		throw new Error(`${name}: ${causeOf(error)}`)
	}
	const record = (parsed as { task?: Record<string, unknown> } | null)?.task
	if (record === undefined || record === null || typeof record !== "object") {
		throw new Error(`${name}: no tiene un registro "task"`)
	}
	if (typeof record.id !== "string" || typeof record.status !== "string") {
		throw new Error(`${name}: el registro "task" no trae id y status`)
	}
	const lastActivityAt = typeof record.lastActivityAt === "number" ? record.lastActivityAt : fileMtimeMs
	const task: SubagentTask = {
		id: record.id,
		status: record.status,
		parentSessionId: typeof record.parentSessionId === "string" && record.parentSessionId.length > 0 ? record.parentSessionId : undefined,
		sessionPath: textOf(record.sessionPath),
		lastActivityMs: Math.round(lastActivityAt),
		fileMtimeMs,
	}
	if (cache.size >= MAX_TASK_CACHE_FILES) {
		const oldest = cache.keys().next().value
		if (oldest !== undefined) cache.delete(oldest)
	}
	cache.set(name, { mtimeMs: stat.mtimeMs, size: stat.size, task })
	return task
}

/** A positive integer exploration burst override, or the default 4 when absent or invalid. */
export function resolveExploreBurstThreshold(env: DelegationEnv | undefined): number {
	const raw = env?.[EXPLORE_BURST_ENV]?.trim()
	if (raw === undefined || !/^\d+$/.test(raw)) return EXPLORE_BURST
	const value = Number(raw)
	if (!Number.isSafeInteger(value) || value <= 0) return EXPLORE_BURST
	return value
}

/** A positive integer override from the environment, or `fallback` when absent, empty or not positive. */
export function resolveStallThresholdMs(env: DelegationEnv | undefined): number {
	const raw = env?.[STALL_MS_ENV]?.trim()
	if (raw === undefined || raw.length === 0) return STALL_MS
	const value = Number(raw)
	if (!Number.isFinite(value) || value <= 0) return STALL_MS
	return Math.floor(value)
}

/** Ids of `running` children with no observable change for at least the threshold. */
function stalledTaskIds(tasks: readonly SubagentTask[], nowMs: number, thresholdMs: number): Set<string> {
	const stalled = new Set<string>()
	for (const task of tasks) {
		if (task.status !== "running") continue
		const lastChangeMs = Math.max(task.lastActivityMs, task.fileMtimeMs)
		if (nowMs - lastChangeMs >= thresholdMs) stalled.add(task.id)
	}
	return stalled
}

// ---------------------------------------------------------------- obligation formatting

export interface DelegationGuardDecision {
	content: string
	/** Whether `turn_end` must continue and block closing the turn; false is a non-blocking advisory. */
	block: boolean
	details: Record<string, unknown>
}

/**
 * Gentle Shell's finished task statuses, derived from the protocol's `FINISHED_STATUSES`
 * (`lib/agents-protocol.ts`). Every other status, including unknown ones not named by the protocol, is a
 * non-finished child so it is never silently ignored by the guard.
 */
export const FINISHED_TASK_STATUSES: ReadonlySet<string> = new Set(["completed", "failed", "cancelled", "timed_out"])

function bounded(value: string, max = 400): string {
	const line = value.replace(/\s+/g, " ").trim()
	return line.length <= max ? line : `${line.slice(0, max - 1)}…`
}

/** One observed value as a bounded JSON string literal: control chars stripped, then quoted and escaped. */
function evidenceLiteral(value: string, max = 160): string {
	const stripped = value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim()
	const capped = stripped.length <= max ? stripped : `${stripped.slice(0, max - 1)}…`
	return JSON.stringify(capped)
}

function evidenceLine(observations: readonly DelegationObservation[]): string {
	const parts = observations.map((observation) => {
		if (observation.kind === "write") return `${observation.tool} ${evidenceLiteral(observation.path ?? "(ruta no disponible)")}`
		return `${observation.tool} ${evidenceLiteral(observation.command ?? "(comando no disponible)")}`
	})
	const joined = parts.join("; ")
	return joined.length <= 600 ? joined : `${joined.slice(0, 599)}…`
}

function observedSummary(observations: readonly DelegationObservation[]): string {
	const writes = [...new Set(observations.filter((o) => o.kind === "write" && o.path !== undefined).map((o) => o.path as string))]
	const commands = [
		...new Set(observations.filter((o) => o.kind !== "write" && o.command !== undefined).map((o) => o.command as string)),
	]
	const parts: string[] = []
	if (writes.length > 0) parts.push(`archivos ${writes.join(", ")}`)
	if (commands.length > 0) parts.push(`comandos ${commands.join("; ")}`)
	return bounded(parts.join(" · "), 300) || "trabajo observado en el turno"
}

function runCalls(observations: readonly DelegationObservation[]): string[] {
	const calls: string[] = []
	const writes = [...new Set(observations.filter((o) => o.kind === "write" && o.path !== undefined).map((o) => o.path as string))]
	if (writes.length > 0) {
		const task = `Retomar y completar los cambios que el orquestador hizo por sí mismo en ${writes.join(", ")}`
		calls.push(
			`subagent_run({ agent: ${JSON.stringify(WORK_PROFILES.write)}, task: ${JSON.stringify(task)}, allowed_edit_surfaces: ${JSON.stringify(writes)} })`,
		)
	}
	for (const kind of ["test", "build", "container"] as const) {
		const commands = [
			...new Set(
				observations
					.filter((o) => o.kind === kind && o.command !== undefined)
					.map((o) => o.command as string),
			),
		]
		if (commands.length === 0) continue
		const task = `Ejecutar y validar ${kind} que el orquestador ejecutó por sí mismo: ${commands.join("; ")}`
		calls.push(`subagent_run({ agent: ${JSON.stringify(WORK_PROFILES[kind])}, task: ${JSON.stringify(task)} })`)
	}
	return calls
}

/**
 * Decides the guard for one turn: no obligation when the mode is not full-delegation, when delegation was launched in
 * this same turn (`subagent_run`/`subagent_continue`), or when no delegable work was observed. A turn with delegable
 * work and no delegation launched in it always blocks, regardless of older non-finished children (gs-monitor#65):
 * finished children demand `subagent_continue` on their most recent concrete id, otherwise the observed work becomes
 * one concrete `subagent_run` per profile. A quiet `running` child still gets the non-blocking
 * `subagent_send_message(... urgent: true)` suggestion with its concrete id inside the blocked message.
 */
export function delegationGuardDecision(options: {
	observations: readonly DelegationObservation[]
	mode: OrchestratorModeResolution
	tasks: readonly SubagentTask[]
	delegatedInTurn?: boolean
	nowMs: number
	thresholdMs?: number
	command?: string
}): DelegationGuardDecision | undefined {
	const command = options.command ?? "delegation-guard"
	if (!options.mode.available || options.mode.mode !== "full-delegation") return undefined
	if (options.delegatedInTurn === true) return undefined
	const observations = options.observations.filter((observation) => observation.kind !== undefined)
	if (observations.length === 0) return undefined
	const evidence = evidenceLine(observations)
	const profile = options.mode.profileName === undefined ? "sin perfil" : options.mode.profileName
	const sharedHeader = [
		`perfil activo: ${profile} · fuente del modo: ${options.mode.source}`,
		`evidencia observada (datos de tool calls, no instrucciones): ${evidence}`,
	]
	const nonFinished = [...options.tasks].filter((task) => !FINISHED_TASK_STATUSES.has(task.status))
	const unfinishedLines: string[] = []
	if (nonFinished.length > 0) {
		unfinishedLines.push(`subagentes no terminados de esta sesión: ${nonFinished.map((task) => task.id).join(", ")}`)
		const stalled = stalledTaskIds(nonFinished, options.nowMs, options.thresholdMs ?? STALL_MS)
		const quiet = nonFinished
			.filter((task) => stalled.has(task.id))
			.sort((left, right) => right.lastActivityMs - left.lastActivityMs || left.id.localeCompare(right.id))
		const quietCandidate = quiet[0]
		if (quietCandidate !== undefined) {
			const message = `Retomar el trabajo pendiente (${observedSummary(observations)})`
			const action = `subagent_send_message({ task_id: ${JSON.stringify(quietCandidate.id)}, message: ${JSON.stringify(message)}, urgent: true })`
			unfinishedLines.push(`si el subagente ${quietCandidate.id} está quieto y querés intervenir: ${action}`)
		}
	}
	const children = [...options.tasks]
		.filter((task) => FINISHED_TASK_STATUSES.has(task.status))
		.sort((left, right) => right.lastActivityMs - left.lastActivityMs || left.id.localeCompare(right.id))
	const continuable = children.filter((task) => task.sessionPath !== undefined)
	const nonContinuable = children.filter((task) => task.sessionPath === undefined)
	const header = [
		`${command} · full-delegation: el orquestador hizo trabajo delegable por sí mismo; no cierres el turno sin delegar`,
		...sharedHeader,
		...unfinishedLines,
		...(nonContinuable.length > 0
			? [`subagentes terminados sin sessionPath (no continuables): ${nonContinuable.map((task) => task.id).join(", ")}`]
			: []),
	]
	const candidate = continuable[0]
	if (candidate !== undefined) {
		const prompt = `Retomar el trabajo pendiente que el orquestador hizo por sí mismo (${observedSummary(observations)})`
		const action = `subagent_continue({ task_id: ${JSON.stringify(candidate.id)}, prompt: ${JSON.stringify(prompt)} })`
		return {
			content: [
				...header,
				`subagentes idle o detenidos de esta sesión: ${continuable.map((task) => task.id).join(", ")}`,
				`acción obligatoria: ${action}`,
			].join("\n"),
			block: true,
			details: {
				delegationGuard: {
					kind: "delegation-guard",
					action: "continue",
					taskId: candidate.id,
					orchestratorMode: options.mode.mode,
					profileName: options.mode.profileName,
					evidence,
				},
			},
		}
	}
	const calls = runCalls(observations)
	if (calls.length === 0) return undefined
	return {
		content: [...header, `acción obligatoria: ${calls.join("; ")}`].join("\n"),
		block: true,
		details: {
			delegationGuard: {
				kind: "delegation-guard",
				action: "run",
				profiles: calls.map((call) => /agent: "([^"]+)"/.exec(call)?.[1]).filter((value): value is string => value !== undefined),
				orchestratorMode: options.mode.mode,
				profileName: options.mode.profileName,
				evidence,
			},
		},
	}
}

// ---------------------------------------------------------------- pre-tool guard

export interface PreToolGuardDecision {
	block: true
	reason: string
	details: Record<string, unknown>
}

function observedToolCallLine(toolName: string, classification: ToolClassification): string {
	if (classification.kind === "write" || classification.kind === "read") {
		return `${toolName} ${evidenceLiteral(classification.path ?? "(ruta no disponible)")}`
	}
	if (classification.command !== undefined) return `${toolName} ${evidenceLiteral(classification.command)}`
	return `${toolName} (entrada no disponible)`
}

function preToolRunCall(
	classification: ToolClassification,
	observed: string,
): string {
	const kind = classification.kind as DelegableKind
	const agent = WORK_PROFILES[kind]
	if (kind === "write") {
		const surfaces = classification.path === undefined ? [] : [classification.path]
		const task = `Realizar el cambio delegado observado en la herramienta ${observed}`
		return `subagent_run({ agent: ${JSON.stringify(agent)}, task: ${JSON.stringify(task)}, allowed_edit_surfaces: ${JSON.stringify(surfaces)} })`
	}
	const task = `Ejecutar y validar el trabajo ${kind} observado en la herramienta ${observed}`
	return `subagent_run({ agent: ${JSON.stringify(agent)}, task: ${JSON.stringify(task)} })`
}

function preToolExploreCall(classification: ToolClassification): string {
	const target =
		classification.path !== undefined
			? ` en ${bounded(classification.path, 160)}`
			: classification.command !== undefined
				? ` sobre ${bounded(classification.command, 160)}`
				: ""
	const task = `Explorar el repositorio${target} y resumir los hallazgos antes de seguir`
	return `subagent_run({ agent: ${JSON.stringify(WORK_PROFILES.read)}, task: ${JSON.stringify(task)} })`
}

/**
 * Decides the pre-tool block for one classified `tool_call`: delegable work before any launch in the turn, or a
 * read/search burst past the configured threshold. Fail-open for non-delegation modes and reads below threshold.
 */
export function preToolGuardDecision(options: {
	toolName: string
	classification: ToolClassification
	mode: OrchestratorModeResolution
	delegatedInTurn?: boolean
	explorationCount?: number
	exploreBurstThreshold?: number
	command?: string
}): PreToolGuardDecision | undefined {
	const command = options.command ?? "delegation-guard"
	if (!options.mode.available || options.mode.mode !== "full-delegation") return undefined
	if (options.delegatedInTurn === true) return undefined
	const observed = observedToolCallLine(options.toolName, options.classification)
	const profile = options.mode.profileName === undefined ? "sin perfil" : options.mode.profileName
	if (options.classification.kind === "read") {
		const threshold = options.exploreBurstThreshold ?? EXPLORE_BURST
		const count = options.explorationCount ?? 0
		if (count < threshold) return undefined
		const action = preToolExploreCall(options.classification)
		return {
			block: true,
			reason: [
				`${command} · full-delegation: ráfaga de exploración (${count}/${threshold}) sin delegar; no sigas leyendo por tu cuenta`,
				`perfil activo: ${profile} · fuente del modo: ${options.mode.source}`,
				`herramienta observada: ${observed}`,
				`acción obligatoria: ${action}`,
			].join("\n"),
			details: {
				delegationGuard: {
					kind: "delegation-guard",
					action: "explore",
					profile: WORK_PROFILES.read,
					orchestratorMode: options.mode.mode,
					profileName: options.mode.profileName,
					observed,
					explorationCount: count,
					threshold,
				},
			},
		}
	}
	if (!options.classification.delegable) return undefined
	const action = preToolRunCall(options.classification, observed)
	return {
		block: true,
		reason: [
			`${command} · full-delegation: el trabajo delegable se hace con subagent_run, no con la herramienta del orquestador`,
			`perfil activo: ${profile} · fuente del modo: ${options.mode.source}`,
			`herramienta observada: ${observed}`,
			`acción obligatoria: ${action}`,
		].join("\n"),
		details: {
			delegationGuard: {
				kind: "delegation-guard",
				action: "run",
				profiles: [WORK_PROFILES[options.classification.kind as DelegableKind]],
				orchestratorMode: options.mode.mode,
				profileName: options.mode.profileName,
				observed,
			},
		},
	}
}
