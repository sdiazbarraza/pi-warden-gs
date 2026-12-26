import { test } from "node:test"
import assert from "node:assert/strict"
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import delegationGuard, { DELEGATION_MESSAGE_TYPE } from "../extensions/delegation-guard.ts"
import * as guardCore from "../extensions/lib/delegation-guard.ts"

const NOW = new Date(2026, 11, 12, 15, 0, 0).getTime()
const ORCHESTRATOR = "01a27171-0000-7000-8000-0000000000aa"
const CWD = "/repo/proyecto"

type Handler = (event: any, ctx: any) => any

interface TaskFixture {
  id: string
  status?: string
  lastActivityAt?: number
}

interface HarnessOptions {
  profiles?: Record<string, unknown> | string | undefined
  sessionBinding?: { profile: string; origin?: string }
  extraEnv?: Record<string, string | undefined>
  tasks?: TaskFixture[]
  writeTasksDir?: (tasksDir: string) => void
  appendSession?: string
  cwd?: string
  repoPin?: string
}

interface TurnEndResult {
  continue?: boolean
  entries?: { type?: string; customType?: string; content?: string; display?: boolean; details?: unknown }[]
}

interface Harness {
  ctx: Record<string, unknown>
  cwd: string
  notices: { message: string; level?: string }[]
  registeredCommands: string[]
  registeredTools: string[]
  emitTool(toolName: string, args: Record<string, unknown>, toolCallId?: string): Promise<void>
  turnStart(): Promise<void>
  turnEnd(): Promise<TurnEndResult | undefined>
  dispose(): void
}

function makePi() {
  const commands = new Map<string, unknown>()
  const tools = new Map<string, unknown>()
  const handlers = new Map<string, Handler[]>()
  const api = {
    registerCommand(name: string, options: unknown) {
      commands.set(name, options)
    },
    registerTool(tool: { name: string }) {
      tools.set(tool.name, tool)
    },
    on(event: string, handler: Handler) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler])
    },
    sendMessage() {
      throw new Error("the guard must never send messages")
    },
  }
  return {
    api,
    commands,
    tools,
    async emit(event: string, payload: unknown, ctx: unknown): Promise<unknown[]> {
      const results: unknown[] = []
      for (const handler of handlers.get(event) ?? []) results.push(await handler(payload, ctx))
      for (let index = 0; index < 8; index += 1) await Promise.resolve()
      return results
    },
  }
}

async function activate(options: HarnessOptions = {}): Promise<Harness> {
  const base = mkdtempSync(join(tmpdir(), "pi-warden-gs-delegation-"))
  const tasks = join(base, "tasks")
  const configHome = join(base, "config", "gentle-ai")
  const cwd = options.cwd ?? join(base, "repo")
  mkdirSync(tasks, { recursive: true })
  mkdirSync(configHome, { recursive: true })
  mkdirSync(cwd, { recursive: true })

  if (typeof options.profiles === "string") {
    writeFileSync(join(configHome, "profiles.json"), options.profiles)
  } else if (options.profiles !== undefined) {
    writeFileSync(join(configHome, "profiles.json"), `${JSON.stringify(options.profiles, null, 2)}\n`)
  } else {
    writeFileSync(
      join(configHome, "profiles.json"),
      `${JSON.stringify(
        {
          kind: "gentle-pi.agent_model_profiles",
          version: 1,
          active: "current",
          profiles: {
            current: { orchestrator: { model: "provider/model" } },
            organic: { orchestrator: { model: "provider/model" } },
            full: { orchestrator: { model: "provider/model" } },
          },
          workflow: {
            current: { orchestratorMode: "full-delegation" },
            full: { orchestratorMode: "full-delegation" },
            organic: { orchestratorMode: "organic" },
          },
        },
        null,
        2,
      )}\n`,
    )
  }

  if (options.repoPin !== undefined) {
    mkdirSync(join(cwd, ".pi", "gentle-ai"), { recursive: true })
    writeFileSync(
      join(cwd, ".pi", "gentle-ai", "profile.json"),
      `${JSON.stringify({ kind: "gentle-pi.agent_model_profile_pin", version: 1, profile: options.repoPin })}\n`,
    )
  }

  let sessionFile: string | undefined
  if (options.sessionBinding !== undefined) {
    sessionFile = join(base, "session.jsonl")
    const entries: Record<string, unknown>[] = [
      { type: "session", version: 3, id: ORCHESTRATOR, timestamp: new Date(NOW).toISOString(), cwd: CWD },
      {
        type: "custom",
        id: "e1",
        parentId: null,
        timestamp: new Date(NOW).toISOString(),
        customType: "gentle-pi.session-profile/v1",
        data: {
          kind: "bind",
          origin: options.sessionBinding.origin ?? "user",
          name: options.sessionBinding.profile,
          modelProfiles: {},
        },
      },
    ]
    writeFileSync(sessionFile, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`)
    if (options.appendSession !== undefined) appendFileSync(sessionFile, options.appendSession)
  }

  for (const fixture of options.tasks ?? []) {
    const lastActivityAt = fixture.lastActivityAt ?? NOW
    const record = {
      task: {
        id: fixture.id,
        agent: "gentle-ai-worker",
        label: fixture.id,
        cwd: CWD,
        parentSessionId: ORCHESTRATOR,
        status: fixture.status ?? "running",
        createdAt: lastActivityAt - 1000,
        startedAt: lastActivityAt - 1000,
        endedAt: null,
        model: "m",
        sessionPath: null,
        error: null,
        result: null,
        lastStep: "starting",
        lastActivityAt,
        turns: 0,
        toolCalls: 0,
      },
      thread: { items: [] },
    }
    const file = join(tasks, `${fixture.id}.json`)
    writeFileSync(file, JSON.stringify(record))
    const date = new Date(lastActivityAt)
    utimesSync(file, date, date)
  }
  options.writeTasksDir?.(tasks)

  const notices: { message: string; level?: string }[] = []
  const pi = makePi()
  const env = {
    HOME: base,
    GENTLE_PI_CONFIG_HOME: configHome,
    PI_WARDEN_GS_DELEGATION_TASKS_DIR: tasks,
    ...options.extraEnv,
  }
  delegationGuard(pi.api as never, { env, now: () => NOW })
  const ctx = {
    cwd,
    ui: {
      notify(message: string, level?: string) {
        notices.push({ message, level })
      },
      setStatus() {},
      setWidget() {},
    },
    sessionManager: {
      getCwd: () => cwd,
      getSessionId: () => ORCHESTRATOR,
      getSessionFile: () => sessionFile,
    },
  }

  return {
    ctx,
    cwd,
    notices,
    registeredCommands: [...pi.commands.keys()],
    registeredTools: [...pi.tools.keys()],
    async emitTool(toolName, args, toolCallId = `call_${toolName}`) {
      await pi.emit("tool_execution_start", { type: "tool_execution_start", toolCallId, toolName, args }, ctx)
    },
    async turnStart() {
      await pi.emit("turn_start", { type: "turn_start" }, ctx)
    },
    async turnEnd() {
      return (await pi.emit(
        "turn_end",
        {
          type: "turn_end",
          turnIndex: 0,
          message: {},
          toolResults: [],
          outcome: "completed",
          entries: [],
          continue: false,
        },
        ctx,
      ))[0] as TurnEndResult | undefined
    },
    dispose() {
      rmSync(base, { recursive: true, force: true })
    },
  }
}

function degradations(harness: Harness): { message: string; level?: string }[] {
  return harness.notices.filter((notice) => notice.message.startsWith("delegation-guard · no disponible:"))
}

function injected(result: unknown): { customType?: string; content: string; display?: boolean; details?: unknown } {
  const typed = result as TurnEndResult | undefined
  assert.equal(typed?.continue, true, `expected turn_end to continue, got ${JSON.stringify(result)}`)
  const entry = typed?.entries?.at(-1)
  assert.equal(entry?.type, "custom_message")
  assert.equal(entry?.customType, DELEGATION_MESSAGE_TYPE)
  assert.equal(entry?.display, false, "the obligation must be hidden context (display: false)")
  return { customType: entry?.customType, content: String(entry?.content ?? ""), display: entry?.display, details: entry?.details }
}

async function withHarness(options: HarnessOptions, run: (harness: Harness) => Promise<void>): Promise<void> {
  const harness = await activate(options)
  try {
    await run(harness)
  } finally {
    harness.dispose()
  }
}

// ---------------------------------------------------------------- S1/S2/S3: block and hidden re-injection

test("S1/S3: full-delegation blocks turn_end after own writes and edits and re-injects the concrete worker subagent_run", async () => {
  await withHarness({}, async (harness) => {
    await harness.emitTool("write", { path: `${harness.cwd}/src/a.ts`, content: "export const a = 1\n" }, "call_w")
    await harness.emitTool("edit", { path: "src/b.ts", edits: [{ oldText: "a", newText: "b" }] }, "call_e")

    const entry = injected(await harness.turnEnd())
    assert.equal(entry.customType, "pi-warden-gs.delegation")
    assert.equal(entry.display, false)
    assert.match(entry.content, /full-delegation/)
    assert.match(entry.content, /subagent_run/)
    assert.match(entry.content, /gentle-ai-worker/)
    assert.match(entry.content, /allowed_edit_surfaces/)
    assert.match(entry.content, /src\/a\.ts/)
    assert.match(entry.content, /src\/b\.ts/)
    assert.match(entry.content, /task:/)
    assert.match(entry.content, /write/)
    assert.match(entry.content, /edit/)
    assert.doesNotMatch(entry.content, /subagent_continue/)

    // One block per offending turn: a clean continuation closes the turn instead of looping forever.
    assert.equal(await harness.turnEnd(), undefined)
    assert.deepEqual(harness.registeredTools, [], "the guard never registers or launches delegation by itself")
    assert.deepEqual(harness.registeredCommands, [])
  })
})

test("S2: the guard observes and blocks with no monitor command ever activated", async () => {
  await withHarness({}, async (harness) => {
    assert.deepEqual(harness.registeredCommands, [], "the extension registers no monitor command to turn on")
    await harness.emitTool("write", { path: "src/a.ts", content: "x" })
    await harness.emitTool("bash", { command: "npm test" })
    const entry = injected(await harness.turnEnd())
    assert.match(entry.content, /subagent_run/)
    assert.match(entry.content, /src\/a\.ts/)
    assert.match(entry.content, /npm test/)
    assert.equal(degradations(harness).length, 0)
  })
})

test("S3: tests, builds and container commands are delegable and name the runner profile and observed commands", async () => {
  for (const [command, kind] of [
    ["npm test", /test/],
    ["pnpm run build", /build/],
    ["docker compose up -d", /container/],
  ] as const) {
    await withHarness({}, async (harness) => {
      await harness.emitTool("bash", { command }, "call_bash")
      const entry = injected(await harness.turnEnd())
      assert.match(entry.content, /gentle-ai-runner/)
      assert.match(entry.content, /subagent_run/)
      assert.match(entry.content, kind)
      assert.ok(entry.content.includes(command), `observed command missing from reminder: ${entry.content}`)
    })
  }
})

test("S3: reads, searches and non-delegable shell commands never block, even in full-delegation", async () => {
  for (const [toolName, args] of [
    ["read", { path: "src/a.ts" }],
    ["grep", { pattern: "x" }],
    ["find", { pattern: "*.ts" }],
    ["ls", { path: "." }],
    ["bash", { command: "git status --short && cat README.md" }],
  ] as const) {
    await withHarness({}, async (harness) => {
      await harness.emitTool(toolName, args, `call_${toolName}`)
      assert.equal(await harness.turnEnd(), undefined, `${toolName} must not block`)
      assert.equal(degradations(harness).length, 0)
    })
  }
})
