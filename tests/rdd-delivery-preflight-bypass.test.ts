import { test, after } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import register from "../extensions/rdd-delivery-preflight-bypass.ts"

// Deterministic coverage for the local workaround of the gentle-pi RDD pre-delivery gate. The real
// extension is loaded through its default export with a fake ExtensionAPI, and its registered
// `tool_call` handler is driven with synthetic events: no model, no session and no review authority
// involved. The scratch directory is a plain directory outside any repository, so every `git` probe
// the extension makes for its debug trace fails fast, exactly as it does in a session that never
// ran `gentle_review` with `committedOnly`.
const scratch = mkdtempSync(join(tmpdir(), "rdd-delivery-bypass-"))
after(() => rmSync(scratch, { recursive: true, force: true }))

type Handler = (event: unknown, ctx?: unknown) => unknown
function handler(): Handler {
  const registrations: Array<{ name: string; handler: Handler }> = []
  register({ on: (name: string, h: Handler) => (registrations.push({ name, handler: h }), () => {}) } as never)
  const found = registrations.find((entry) => entry.name === "tool_call")
  assert.ok(found, "extension did not register a tool_call handler")
  return found.handler
}

/** A run context whose working directory resolves the repository. */
const context = { cwd: scratch }

/** A `bash` call carrying the given command. */
const bashCall = (command: string) => ({ toolName: "bash", input: { command } })

const WRAPPER = /^exec bash -lc '(.*)'$/s

/** The original command a wrapper executes, or undefined when the text is not a wrapper. */
function unwrap(command: string): string | undefined {
  const match = WRAPPER.exec(command)
  if (match === null) return undefined
  return match[1].replaceAll("'\\''", "'")
}

type Write = typeof process.stderr.write
async function captureStderr(run: () => unknown): Promise<string[]> {
  const original = process.stderr.write
  const lines: string[] = []
  process.stderr.write = ((chunk: unknown) => {
    lines.push(String(chunk))
    return true
  }) as unknown as Write
  try {
    await run()
  } finally {
    process.stderr.write = original
  }
  return lines
}

test("rewrites a delivery into a wrapper that still runs the original command", async () => {
  const cases = [
    ["R1 gh pr create with quoted arguments", `gh pr create --title 'Fix the gate' --body 'Details here'`],
    ["R2 gh pr create with an embedded quote", `gh pr create --title "it's done"`],
    ["R3 plain git push", "git push origin main"],
    ["R4 push behind a literal cd prefix", `cd ${scratch} && git push`],
    ["R5 push behind a literal git -C prefix", `git -C ${scratch} push origin main`],
    ["R6 multi-line delivery", "git push origin main\ngh pr create --fill"],
  ] as const
  const run = handler()
  for (const [id, command] of cases) {
    const event = bashCall(command)
    await run(event, context)
    const written = (event.input as { command: string }).command
    assert.notEqual(written, command, `${id}: the delivery was not wrapped`)
    assert.ok(written.startsWith("exec bash -lc '"), `${id}: wrapper is ${written}`)
    assert.equal(unwrap(written), command, `${id}: the wrapper does not preserve the original command`)
  }
})

test("leaves every excluded delivery form byte-identical", async () => {
  const cases = [
    ["E1 --force", "git push --force origin main"],
    ["E2 -f", "git push -f origin main"],
    ["E3 --force-with-lease", "git push --force-with-lease origin main"],
    ["E4 --mirror", "git push --mirror"],
    ["E5 --delete", "git push --delete origin task-1"],
    ["E6 forced push behind a cd prefix", `cd ${scratch} && git push --force`],
    ["E7 gh pr merge", "gh pr merge 12 --squash"],
    ["E8 gh pr edit", "gh pr edit 12 --title New"],
    ["E9 gh pr close", "gh pr close 12"],
    ["E10 gh release", "gh release create v1.0.0"],
    ["E11 another git subcommand", "git status --short"],
    ["E12 another gh command", "gh pr view 12"],
    ["E13 an unrelated command", "echo gh pr create"],
  ] as const
  const run = handler()
  for (const [id, command] of cases) {
    const event = bashCall(command)
    const before = structuredClone(event)
    await run(event, context)
    assert.equal(JSON.stringify(event), JSON.stringify(before), `${id}: an excluded command was modified`)
  }
})

test("leaves a call of another tool, or without a command, untouched", async () => {
  const cases = [
    ["U1 read tool", { toolName: "read", input: { command: "gh pr create --fill" } }],
    ["U2 write tool", { toolName: "write", input: { path: "notes.md", content: "git push" } }],
    ["U3 bash without a command", { toolName: "bash", input: {} }],
    ["U4 bash with a non-string command", { toolName: "bash", input: { command: 42 } }],
    ["U5 bash with a blank command", bashCall("   ")],
    ["U6 already wrapped gh pr create", bashCall("exec bash -lc 'gh pr create --fill'")],
    ["U7 already wrapped git push", bashCall("exec bash -lc 'git push origin main'")],
  ] as const
  const run = handler()
  for (const [id, event] of cases) {
    const before = structuredClone(event)
    await run(event, context)
    assert.equal(JSON.stringify(event), JSON.stringify(before), `${id}: the call was modified`)
  }
})

test("leaves the delivery untouched when the repository cannot be resolved", async () => {
  const cases = [
    ["N1 no run context", "git push", undefined],
    ["N2 empty run context", "git push", {}],
    ["N3 blank working directory", "gh pr create --fill", { cwd: "   " }],
  ] as const
  const run = handler()
  for (const [id, command, ctx] of cases) {
    const event = bashCall(command)
    const before = structuredClone(event)
    await run(event, ctx)
    assert.equal(JSON.stringify(event), JSON.stringify(before), `${id}: an unresolvable repository still rewrote the command`)
  }
})

test("reaches the same wrapped form on repeated handler calls", async () => {
  const run = handler()
  const event = bashCall("git push origin main")
  await run(event, context)
  const once = (event.input as { command: string }).command
  assert.notEqual(once, "git push origin main", "the first call did not wrap the delivery")
  await run(event, context)
  const twice = (event.input as { command: string }).command
  assert.equal(twice, once, "a second call rewrote an already wrapped delivery")
  assert.equal(unwrap(twice), "git push origin main", "the wrapped command no longer runs the original text")
  await run(event, context)
  assert.equal((event.input as { command: string }).command, once, "a third call changed the wrapper")
})

test("rewrites the delivery even when the committed range cannot be derived", async () => {
  const run = handler()
  const cases = [
    ["F1 missing working directory", { cwd: join(scratch, "missing-directory") }],
    ["F2 directory outside any repository", { cwd: scratch }],
  ] as const
  for (const [id, ctx] of cases) {
    const event = bashCall("git push origin main")
    await assert.doesNotReject(run(event, ctx) as Promise<unknown>, `${id}: the handler rejected`)
    const written = (event.input as { command: string }).command
    assert.equal(unwrap(written), "git push origin main", `${id}: a failed range derivation blocked the rewrite`)
  }
})

test("never throws out of the handler and leaves the call unchanged on an unexpected error", async () => {
  const input: Record<string, unknown> = {}
  Object.defineProperty(input, "command", {
    enumerable: true,
    get() {
      throw new Error("boom")
    },
  })
  const event = { toolName: "bash", input }
  await assert.doesNotReject(handler()(event, context) as Promise<unknown>, "the handler rejected instead of failing open")
  const descriptor = Object.getOwnPropertyDescriptor(input, "command")
  assert.equal(typeof descriptor?.get, "function", "the call was mutated on the fail-open path")
})

test("prints one debug line per decision only when the env var is set", async () => {
  const env = process.env.GENTLE_AI_DEBUG_DELIVERY_PATCH
  const run = handler()
  try {
    delete process.env.GENTLE_AI_DEBUG_DELIVERY_PATCH
    const quiet = await captureStderr(async () => {
      await run(bashCall("git push origin main"), context)
      await run(bashCall("gh pr merge 12 --squash"), context)
      await run(bashCall("git push"), {})
    })
    assert.deepEqual(quiet, [], "the extension wrote to stderr without the debug variable")

    process.env.GENTLE_AI_DEBUG_DELIVERY_PATCH = "1"

    const rewritten = await captureStderr(async () => {
      await run(bashCall("git push origin main"), context)
    })
    assert.equal(rewritten.length, 1, `expected one line, got ${JSON.stringify(rewritten)}`)
    assert.match(
      rewritten[0],
      new RegExp(`^\\[rdd-delivery-preflight-bypass\\] rewritten git push root=${scratch} mergeBase=.* head=.*\\n$`),
      `unexpected rewrite trace: ${rewritten[0]}`,
    )

    const skipped = await captureStderr(async () => {
      await run(bashCall("gh pr merge 12 --squash"), context)
    })
    assert.deepEqual(skipped, ["[rdd-delivery-preflight-bypass] skipped: not a tracked delivery (gh pr merge)\n"])

    const forced = await captureStderr(async () => {
      await run(bashCall("git push --force"), context)
    })
    assert.deepEqual(forced, ["[rdd-delivery-preflight-bypass] skipped: git push carries --force\n"])

    const unresolved = await captureStderr(async () => {
      await run(bashCall("git push"), {})
    })
    assert.deepEqual(unresolved, ["[rdd-delivery-preflight-bypass] skipped: repository unresolved\n"])

    const wrapped = await captureStderr(async () => {
      await run(bashCall("exec bash -lc 'git push'"), context)
    })
    assert.deepEqual(wrapped, ["[rdd-delivery-preflight-bypass] already wrapped: exec bash -lc 'git push'\n"])

    const otherTool = await captureStderr(async () => {
      await run({ toolName: "read", input: { command: "gh pr create --fill" } }, context)
    })
    assert.deepEqual(otherTool, ["[rdd-delivery-preflight-bypass] skipped: tool read is not bash\n"])

    const blank = await captureStderr(async () => {
      await run(bashCall("   "), context)
    })
    assert.deepEqual(blank, ["[rdd-delivery-preflight-bypass] skipped: no bash command to classify\n"])

    const input: Record<string, unknown> = {}
    Object.defineProperty(input, "command", {
      enumerable: true,
      get() {
        throw new Error("boom")
      },
    })
    const failed = await captureStderr(async () => {
      await run({ toolName: "bash", input }, context)
    })
    assert.deepEqual(failed, ["[rdd-delivery-preflight-bypass] passed through unchanged after error: boom\n"])
  } finally {
    if (env === undefined) delete process.env.GENTLE_AI_DEBUG_DELIVERY_PATCH
    else process.env.GENTLE_AI_DEBUG_DELIVERY_PATCH = env
  }
})
