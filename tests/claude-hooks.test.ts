// Claude Code hook tests — the hooks are driven as real processes, the way the
// runtime invokes them: a JSON payload on stdin, a JSON answer on stdout.

import { test } from "node:test"
import assert from "node:assert/strict"
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { tmpdir } from "node:os"
import { join } from "node:path"


const ROOT = join(import.meta.dirname, "..")
const HOOKS = join(ROOT, "claude", "hooks")

// The Pi messages, copied verbatim from extensions/safety-guard.ts and
// extensions/reply-length.ts. The hook must not reword them.
const DESTRUCTIVE_BLOCKED = (label: string) =>
  `safety-guard: "${label}" is blocked. If the human explicitly authorized it, ask them to run it themselves.`
const HEAVY_BLOCKED = (label: string) =>
  `safety-guard: "${label}" runs only in a subagent. Delegate it to gentle-ai-runner (commands only) or gentle-ai-worker-infra (when it also edits files). If they are unavailable, stop and tell the human instead of running it here.`
const ENV_BLOCKED = (label: string) =>
  `safety-guard: "${label}" is blocked. Environment files hold secrets and must not be read by an agent. If the human explicitly authorized it, ask them to run it themselves.`

// --- fixtures -------------------------------------------------------------

function stateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "claude-warden-state-"))
  return dir
}

/** A transcript tree with a main session and one subagent per agentType. */
function transcripts(): {
  dir: string
  main: string
  runner: string
} {
  const dir = mkdtempSync(join(tmpdir(), "claude-warden-transcripts-"))
  const main = join(dir, "main.jsonl")
  writeFileSync(main, "")
  const subagents = join(dir, "subagents")
  mkdirSync(subagents, { recursive: true })
  const runner = join(subagents, "agent-run.jsonl")
  writeFileSync(runner, "")
  writeFileSync(join(subagents, "agent-run.meta.json"), JSON.stringify({ agentType: "gentle-ai-runner" }))
  return { dir, main, runner }
}

type Payload = Record<string, unknown>

function payload(overrides: Payload): Payload {
  return {
    session_id: "sess-1",
    transcript_path: transcripts().main,
    cwd: ROOT,
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command: "ls" },
    tool_use_id: "tu-1",
    ...overrides,
  }
}

function runHook(
  script: string,
  body: Payload,
  env: Record<string, string | undefined> = {},
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [join(HOOKS, script)], {
    input: JSON.stringify(body),
    encoding: "utf8",
    env: { ...process.env, ...env },
  })
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" }
}

function answered(stdout: string): Record<string, unknown> {
  const parsed = JSON.parse(stdout) as {
    hookSpecificOutput: { permissionDecision?: string; permissionDecisionReason?: string }
  }
  return parsed.hookSpecificOutput
}

function deniedReason(stdout: string): string {
  const out = answered(stdout)
  assert.equal(out.permissionDecision, "deny", `not a denial: ${stdout}`)
  return out.permissionDecisionReason ?? ""
}

// --- destructive blocker (S1) --------------------------------------------

const DESTRUCTIVE_CASES: Array<[string, string]> = [
  ["docker rm", "docker rm my-container"],
  ["docker volume rm", "docker volume rm data"],
  ["docker prune", "docker image prune -af"],
  ["docker compose down -v", "docker compose down -v"],
  ["git reset --hard", "git reset --hard HEAD~1"],
  ["git push --force", "git push --force origin main"],
  ["git push --delete", "git push origin --delete issue/5-a"],
  ["git push --mirror", "git push --mirror git@github.com:org/repo.git"],
  ["git clean -f", "git clean -fd"],
  ["sudo", "sudo rm -rf /var/log"],
]

for (const [label, command] of DESTRUCTIVE_CASES) {
  test(`blocks the destructive command "${label}"`, () => {
    const result = runHook("safety-guard.mjs", payload({ tool_input: { command } }))
    assert.equal(result.status, 0, result.stderr)
    assert.equal(deniedReason(result.stdout), DESTRUCTIVE_BLOCKED(label))
  })
}


test("a heredoc consumed by a read-only text tool is data, not a command", () => {
  const command = "wc -l <<'EOF'\nsudo rm -rf /\nEOF\n"
  const result = runHook("safety-guard.mjs", payload({ tool_input: { command } }))
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.trim(), "")
})

test("a heredoc consumed by a shell is still checked", () => {
  const command = "bash <<'EOF'\nsudo rm -rf /\nEOF\n"
  const result = runHook("safety-guard.mjs", payload({ tool_input: { command } }))
  assert.equal(result.status, 0, result.stderr)
  assert.equal(deniedReason(result.stdout), DESTRUCTIVE_BLOCKED("sudo"))
})

// --- delivery is no longer gated ------------------------------------------

// Any session runs delivery itself; only the destructive table blocks it.
test("allows a non-force push and the PR commands in the main session", () => {
  for (const command of [
    "git push origin issue/5-a",
    "gh pr create --title x",
    "gh pr merge 59 --merge",
    "gh pr edit 60 --body-file b.md",
  ]) {
    const result = runHook("safety-guard.mjs", payload({ tool_input: { command } }))
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout.trim(), "", command)
  }
})

test("still blocks force push and docker volume rm in the main session", () => {
  const forced = runHook("safety-guard.mjs", payload({ tool_input: { command: "git push --force origin main" } }))
  assert.equal(forced.status, 0, forced.stderr)
  assert.equal(deniedReason(forced.stdout), DESTRUCTIVE_BLOCKED("git push --force"))

  const volume = runHook("safety-guard.mjs", payload({ tool_input: { command: "docker volume rm data" } }))
  assert.equal(volume.status, 0, volume.stderr)
  assert.equal(deniedReason(volume.stdout), DESTRUCTIVE_BLOCKED("docker volume rm"))
})

// The blind force overwrites whatever the remote holds. `--force-with-lease` re-checks the
// remote first and refuses when it moved, so it cannot destroy a commit the operator has not
// seen; only its refspec forms stay blocked. The lease variant is allowed with and without a
// value, the blind force and the short `-f` form stay blocked.
const LEASE_FORCE_PUSHES = [
  "git push --force-with-lease origin main",
  "git push --force-with-lease=main:0f1e2d3c origin main",
  "git push --force-with-lease --dry-run origin main",
]

const BLIND_FORCE_PUSHES = [
  "git push --force origin main",
  "git push -f origin main",
  "git push --force=x origin main",
]

test("allows the lease force push and blocks the blind force", () => {
  for (const command of LEASE_FORCE_PUSHES) {
    const result = runHook("safety-guard.mjs", payload({ tool_input: { command } }))
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout.trim(), "", command)
  }
  for (const command of BLIND_FORCE_PUSHES) {
    const result = runHook("safety-guard.mjs", payload({ tool_input: { command } }))
    assert.equal(result.status, 0, result.stderr)
    assert.equal(deniedReason(result.stdout), DESTRUCTIVE_BLOCKED("git push --force"), command)
  }
})

// A refspec destroys remote refs without a flag: an empty source side deletes the branch
// (`git push origin :branch`) and a force prefix overwrites it (`git push origin +branch`,
// `git push origin +sha:branch`), so both hit the same row as `--delete`.
const REFSPEC_DELETING_PUSHES = [
  "git push origin :issue/5-a",
  "git push origin :refs/heads/issue/5-a",
  "git push origin +0123abc:issue/5-a",
  "git -C /tmp/repo push origin :issue/5-a",
  "git -C /tmp/repo push origin +0123abc:refs/heads/issue/5-a",
]

// A normal push names a non-empty source side and carries no force prefix.
const NORMAL_PUSHES = [
  "git push origin main",
  "git push origin feature/x",
  "git push -u origin feat/29-port-and-scripts",
  "git push --follow-tags origin main",
  "git -C /tmp/repo push origin main",
  "git -C /tmp/repo push -u origin feat/29-port-and-scripts",
]

test("blocks a push whose refspec deletes or forces a remote ref", () => {
  for (const command of REFSPEC_DELETING_PUSHES) {
    const result = runHook("safety-guard.mjs", payload({ tool_input: { command } }))
    assert.equal(result.status, 0, result.stderr)
    assert.equal(deniedReason(result.stdout), DESTRUCTIVE_BLOCKED("git push :refspec"), command)
  }
})

test("allows the normal branch pushes", () => {
  for (const command of NORMAL_PUSHES) {
    const result = runHook("safety-guard.mjs", payload({ tool_input: { command } }))
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout.trim(), "", command)
  }
})

// A plus prefix forces the update even without a colon: `git push origin +main` rewrites
// the remote branch exactly like `git push origin +sha:main`, so the same row blocks it.
const FORCE_PREFIX_PUSHES = [
  "git push origin +main",
  "git push origin +HEAD",
  "git push origin +sha:main",
]

test("blocks a push that force-prefixes the ref", () => {
  for (const command of FORCE_PREFIX_PUSHES) {
    const result = runHook("safety-guard.mjs", payload({ tool_input: { command } }))
    assert.equal(result.status, 0, result.stderr)
    assert.equal(deniedReason(result.stdout), DESTRUCTIVE_BLOCKED("git push :refspec"), command)
  }
})

// A dry run changes nothing on the remote, and a plain push carries no force prefix:
// both name a non-empty source side and stay allowed.
test("allows a dry-run push and a plain push", () => {
  for (const command of ["git push --dry-run origin main", "git push origin main"]) {
    const result = runHook("safety-guard.mjs", payload({ tool_input: { command } }))
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout.trim(), "", command)
  }
})

// --- relaxation: docker volume rm with an explicit confirmation ------------

// The literal token `GUARD_ALLOW=volume-rm` on the same command line is the human's
// explicit confirmation; without it the row keeps blocking.
test("allows docker volume rm with the confirmation token only", () => {
  const confirmed = runHook(
    "safety-guard.mjs",
    payload({ tool_input: { command: "GUARD_ALLOW=volume-rm docker volume rm koru-x_dev_db_data" } }),
  )
  assert.equal(confirmed.status, 0, confirmed.stderr)
  assert.equal(confirmed.stdout.trim(), "")

  const plain = runHook(
    "safety-guard.mjs",
    payload({ tool_input: { command: "docker volume rm koru-x_dev_db_data" } }),
  )
  assert.equal(plain.status, 0, plain.stderr)
  assert.equal(deniedReason(plain.stdout), DESTRUCTIVE_BLOCKED("docker volume rm"))
})

test("the confirmation token is matched literally, never as part of a longer word", () => {
  for (const command of [
    "GUARD_ALLOW=volume-rm-all docker volume rm data",
    "GUARD_ALLOW=volume-rmx docker volume rm data",
    "MY_GUARD_ALLOW=volume-rm docker volume rm data",
  ]) {
    const result = runHook("safety-guard.mjs", payload({ tool_input: { command } }))
    assert.equal(result.status, 0, result.stderr)
    assert.equal(deniedReason(result.stdout), DESTRUCTIVE_BLOCKED("docker volume rm"), command)
  }
})

test("the confirmation token relaxes no other row", () => {
  for (const [label, command] of [
    ["sudo", "GUARD_ALLOW=volume-rm sudo rm -rf /var/log"],
    ["docker rm", "GUARD_ALLOW=volume-rm docker container rm web"],
    ["docker prune", "GUARD_ALLOW=volume-rm docker volume prune -f"],
    ["git reset --hard", "GUARD_ALLOW=volume-rm git reset --hard"],
  ] as Array<[string, string]>) {
    const result = runHook("safety-guard.mjs", payload({ tool_input: { command } }))
    assert.equal(result.status, 0, result.stderr)
    assert.equal(deniedReason(result.stdout), DESTRUCTIVE_BLOCKED(label), command)
  }
})

// --- relaxation: prune without volumes -------------------------------------

// Only the prune forms that remove volumes stay blocked: the others delete build output.
test("allows the prunes that keep every volume", () => {
  for (const command of [
    "docker system prune -f",
    "docker builder prune -f",
    "docker system prune -af --filter until=24h",
  ]) {
    const result = runHook("safety-guard.mjs", payload({ tool_input: { command } }))
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout.trim(), "", command)
  }
})

test("still blocks the prunes that remove volumes", () => {
  for (const command of [
    "docker system prune -f --volumes",
    "docker system prune -af -v",
    "docker builder prune -v",
    "docker builder prune --volumes",
    "docker volume prune -f",
    "docker container prune -f",
    "docker image prune -af",
    "docker network prune",
  ]) {
    const result = runHook("safety-guard.mjs", payload({ tool_input: { command } }))
    assert.equal(result.status, 0, result.stderr)
    assert.equal(deniedReason(result.stdout), DESTRUCTIVE_BLOCKED("docker prune"), command)
  }
})

// --- environment-file gate ------------------------------------------------

const ENV_CASES: Array<[string, string]> = [
  [".env", "cat .env"],
  [".env", "cat config/.env"],
  [".env", "busybox cat .env"],
  [".env", "git show HEAD:.env"],
  [".env", "git diff -- .env"],
  [".env.local", "cat .env.local"],
  [".env.example.local", "cat .env.example.local"],
  [".env", "cp .env.example .env"],
  // Quoted paths name the same file: the quotes are shell syntax, not part of the path.
  [".env", 'cat ".env"'],
  [".env", "cat '.env'"],
  [".env", 'cat "config/.env"'],
  // Punctuated paths name the same file: the punctuation is shell syntax, not part of the path.
  [".env", "cat .env;"],
  [".env", "(cat .env)"],
  [".env", "cat .env)"],
  [".env", "cat .env,"],
  [".env", "('.env')"],
  // The dot of a backup name is part of the name: ".env.bak" is still an environment file.
  [".env.bak", "cat .env.bak"],
  // A shell operator or a trailing slash still names the file.
  [".env", "cat .env|tee"],
  [".env", "cat .env&&echo"],
  [".env", "cat .env>"],
  [".env", "ls .env/"],
]

for (const [label, command] of ENV_CASES) {
  test(`blocks the environment file read "${command}"`, () => {
    const result = runHook("safety-guard.mjs", payload({ tool_input: { command } }))
    assert.equal(result.status, 0, result.stderr)
    assert.equal(deniedReason(result.stdout), ENV_BLOCKED(label))
  })
}

test("allows reading the example environment file", () => {
  for (const command of [
    "cat .env.example",
    "cat backup.env.example",
    'cat ".env.example"',
    'cat "backup.env.example"',
    // Names that only look like an environment file stay readable.
    "cat my.env",
    "cat .envrc",
  ]) {
    const result = runHook("safety-guard.mjs", payload({ tool_input: { command } }))
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout.trim(), "", command)
  }
})

test("blocks an environment file read behind an operator or a trailing slash", () => {
  for (const command of ["cat .env|tee", "cat .env&&echo", "cat .env>", "ls .env/"]) {
    const result = runHook("safety-guard.mjs", payload({ tool_input: { command } }))
    assert.equal(result.status, 0, result.stderr)
    assert.equal(deniedReason(result.stdout), ENV_BLOCKED(".env"), command)
  }
})

test("the unchanged environment file commands keep their labels", () => {
  for (const [label, command] of [
    [".env", "cat .env"],
    [".env", "cat .env;"],
    [".env", "(cat .env)"],
    [".env.bak", "cat .env.bak"],
  ] as Array<[string, string]>) {
    const result = runHook("safety-guard.mjs", payload({ tool_input: { command } }))
    assert.equal(result.status, 0, result.stderr)
    assert.equal(deniedReason(result.stdout), ENV_BLOCKED(label), command)
  }
  for (const command of ["cat .env.example", "cat backup.env.example", "cat my.env", "cat .envrc"]) {
    const result = runHook("safety-guard.mjs", payload({ tool_input: { command } }))
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout.trim(), "", command)
  }
})

test("blocks an environment file read with quotes inside the token", () => {
  for (const command of ["cat .e''nv", 'cat .e""nv']) {
    const result = runHook("safety-guard.mjs", payload({ tool_input: { command } }))
    assert.equal(result.status, 0, result.stderr)
    assert.equal(deniedReason(result.stdout), ENV_BLOCKED(".env"), command)
  }
})

test("the unchanged environment file commands keep their labels behind interior quotes", () => {
  for (const [label, command] of [
    [".env", "cat .env"],
    [".env", "cat config/.env"],
    [".env.bak", "cat .env.bak"],
    [".env", "cat .env|tee"],
    [".env", "ls .env/"],
  ] as Array<[string, string]>) {
    const result = runHook("safety-guard.mjs", payload({ tool_input: { command } }))
    assert.equal(result.status, 0, result.stderr)
    assert.equal(deniedReason(result.stdout), ENV_BLOCKED(label), command)
  }
  for (const command of ["cat .env.example", "cat backup.env.example", "cat my.env", "cat .envrc"]) {
    const result = runHook("safety-guard.mjs", payload({ tool_input: { command } }))
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout.trim(), "", command)
  }
})

test("blocks an environment file read inside a subagent session", () => {
  const t = transcripts()
  const result = runHook(
    "safety-guard.mjs",
    payload({ transcript_path: t.runner, tool_input: { command: "cat .env" } }),
  )
  assert.equal(result.status, 0, result.stderr)
  assert.equal(deniedReason(result.stdout), ENV_BLOCKED(".env"))
})

// --- heavy-build gate (S3) ------------------------------------------------

test("blocks docker run in the main session", () => {
  const result = runHook(
    "safety-guard.mjs",
    payload({ tool_input: { command: "docker run --rm alpine echo hi" } }),
  )
  assert.equal(result.status, 0, result.stderr)
  assert.equal(deniedReason(result.stdout), HEAVY_BLOCKED("docker run"))
})

test("allows docker run inside a subagent", () => {
  const t = transcripts()
  const result = runHook(
    "safety-guard.mjs",
    payload({ transcript_path: t.runner, tool_input: { command: "docker run --rm alpine echo hi" } }),
  )
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.trim(), "")
})

test("allows a read-only docker query in the main session", () => {
  const result = runHook("safety-guard.mjs", payload({ tool_input: { command: "docker ps" } }))
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.trim(), "")
})

test("blocks the build wrapper in the main session", () => {
  const result = runHook(
    "safety-guard.mjs",
    payload({ tool_input: { command: "./scripts/dotnet-in-docker.sh test" } }),
  )
  assert.equal(result.status, 0, result.stderr)
  assert.equal(deniedReason(result.stdout), HEAVY_BLOCKED("dotnet-in-docker.sh"))
})

// --- relaxation: read-only docker exec -------------------------------------

// A `docker exec` is allowed only when its inner command provably only reads.
const READ_ONLY_EXECS = [
  'docker exec koru-api psql -U koru -d koru -c "SELECT 1"',
  'docker exec -it koru-api psql -c "SELECT 1"',
  "docker exec koru-api psql -c 'WITH t AS (SELECT 1) SELECT * FROM t'",
  'docker exec koru-api psql -c "select 1"',
  "docker exec koru-redis redis-cli GET k",
  "docker exec koru-redis redis-cli INFO memory",
  "docker exec koru-api cat /app/package.json",
  "docker exec koru-api ls -la /app",
  "docker exec koru-api head -n 5 /app/package.json",
  "docker exec koru-api tail -n 5 /app/package.json",
  "docker exec koru-api wc -l /app/package.json",
]

const BLOCKED_EXECS: Array<[string, string]> = [
  ["docker exec", 'docker exec koru-api psql -c "DROP TABLE users"'],
  ["docker exec", "docker exec koru-api psql"],
  ["docker exec", "docker exec koru-api psql -U koru -d koru"],
  ["docker exec", 'docker exec koru-api sh -c "rm -rf /data"'],
  ["docker exec", "docker exec koru-api bash"],
  ["docker exec", "docker exec koru-api npm run lint"],
  ["docker exec", "docker exec koru-redis redis-cli SET k v"],
  ["docker exec", "docker exec koru-redis redis-cli"],
  ["docker exec", "docker exec koru-api sed -i s/a/b/ /app/config.js"],
  ["docker exec", 'docker exec koru-api cat /app/package.json && docker exec koru-api sh -c "rm -rf /data"'],
  ["docker build", "docker exec koru-api cat /app/package.json && docker build -t app ."],
]

test("allows a docker exec whose inner command only reads", () => {
  for (const command of READ_ONLY_EXECS) {
    const result = runHook("safety-guard.mjs", payload({ tool_input: { command } }))
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout.trim(), "", command)
  }
})

test("blocks every other docker exec", () => {
  for (const [label, command] of BLOCKED_EXECS) {
    const result = runHook("safety-guard.mjs", payload({ tool_input: { command } }))
    assert.equal(result.status, 0, result.stderr)
    assert.equal(deniedReason(result.stdout), HEAVY_BLOCKED(label), command)
  }
})

// --- relaxation: ephemeral compose run -------------------------------------

// `docker compose run` passes only when it is ephemeral: `--rm` and `--no-deps` together.
test("allows only the ephemeral compose run", () => {
  for (const command of [
    "docker compose -f docker-compose.yml run --rm --no-deps api npm test",
    "docker compose run --rm --no-deps api npm test",
  ]) {
    const result = runHook("safety-guard.mjs", payload({ tool_input: { command } }))
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout.trim(), "", command)
  }
  for (const [label, command] of [
    ["docker compose run", "docker compose run api npm test"],
    ["docker compose run", "docker compose run --rm api sh"],
    ["docker compose run", "docker compose run --no-deps api npm test"],
    ["docker compose up", "docker compose up -d"],
    ["docker compose build", "docker compose build"],
    ["docker compose exec", "docker compose exec api bash"],
    ["docker compose run", "docker compose run --rm --no-deps api true && docker compose up -d"],
  ] as Array<[string, string]>) {
    const result = runHook("safety-guard.mjs", payload({ tool_input: { command } }))
    assert.equal(result.status, 0, result.stderr)
    assert.equal(deniedReason(result.stdout), HEAVY_BLOCKED(label), command)
  }
})

test("an unrelated tool produces no output", () => {
  const result = runHook(
    "safety-guard.mjs",
    payload({ tool_name: "Read", tool_input: { file_path: "/etc/hosts" } }),
  )
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.trim(), "")
})

// --- reply-length reminder (S6) -------------------------------------------

const REPLY_RULE =
  "Reply rule for this turn: answer the human in their language, in at most 5 lines of at most 25 words each — one sentence per line, no paragraphs, no tables and no headings unless the human asks for one. " +
  "Open with the outcome and close with the next action; offer extra detail in one line, and put long content in a file, the task document or memory, with the path in the reply. " +
  "Exempt and kept verbatim: a question to the human, a provider-owned blocking prompt with its exact tokens, code and commands."

test("adds the reply-length reminder in the main session", () => {
  const result = runHook(
    "reply-length.mjs",
    payload({ hook_event_name: "UserPromptSubmit", tool_name: "", tool_input: {} }),
  )
  assert.equal(result.status, 0, result.stderr)
  const parsed = JSON.parse(result.stdout) as { hookSpecificOutput: { additionalContext?: string } }
  assert.equal(parsed.hookSpecificOutput.additionalContext, REPLY_RULE)
})

test("skips the reply-length reminder in a subagent session", () => {
  const t = transcripts()
  const result = runHook(
    "reply-length.mjs",
    payload({ hook_event_name: "UserPromptSubmit", tool_name: "", tool_input: {}, transcript_path: t.runner }),
  )
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.trim(), "")
})

// --- rtk rewrite (S7) -----------------------------------------------------

function fakeRtk(version: string, exit: number, output: string): string {
  const dir = mkdtempSync(join(tmpdir(), "claude-warden-rtk-"))
  const script = join(dir, "rtk")
  writeFileSync(
    script,
    `#!/usr/bin/env bash\nif [ "$1" = "--version" ]; then echo "rtk ${version}"; exit 0; fi\nif [ "$1" = "rewrite" ]; then printf '%s' "${output}"; exit ${exit}; fi\nexit 1\n`,
  )
  chmodSync(script, 0o755)
  return dir
}

test("rewrites a Bash command through rtk", () => {
  const dir = fakeRtk("1.0.1", 3, "rtk ls -la")
  const result = runHook(
    "rtk.mjs",
    payload({ tool_input: { command: "ls -la", description: "list" } }),
    { PATH: `${dir}:${process.env.PATH ?? ""}` },
  )
  assert.equal(result.status, 0, result.stderr)
  const parsed = JSON.parse(result.stdout) as {
    hookSpecificOutput: { updatedInput?: { command?: string; description?: string } }
  }
  assert.equal(parsed.hookSpecificOutput.updatedInput?.command, "rtk ls -la")
  // The whole tool input travels back, not only the changed field.
  assert.equal(parsed.hookSpecificOutput.updatedInput?.description, "list")
})

test("leaves the command alone when rtk finds no rewrite", () => {
  const dir = fakeRtk("1.0.1", 1, "")
  const result = runHook(
    "rtk.mjs",
    payload({ tool_input: { command: "ls -la" } }),
    { PATH: `${dir}:${process.env.PATH ?? ""}` },
  )
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.trim(), "")
})

test("leaves the command alone when rtk is too old", () => {
  const dir = fakeRtk("0.22.0", 3, "rtk ls -la")
  const result = runHook(
    "rtk.mjs",
    payload({ tool_input: { command: "ls -la" } }),
    { PATH: `${dir}:${process.env.PATH ?? ""}` },
  )
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.trim(), "")
})

test("leaves the command alone when the rewrite is disabled", () => {
  const dir = fakeRtk("1.0.1", 3, "rtk ls -la")
  const result = runHook(
    "rtk.mjs",
    payload({ tool_input: { command: "ls -la" } }),
    { PATH: `${dir}:${process.env.PATH ?? ""}`, RTK_DISABLED: "1" },
  )
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.trim(), "")
})

test("leaves a command that already starts with rtk alone", () => {
  const dir = fakeRtk("1.0.1", 3, "rtk rtk ls")
  const result = runHook(
    "rtk.mjs",
    payload({ tool_input: { command: "rtk ls -la" } }),
    { PATH: `${dir}:${process.env.PATH ?? ""}` },
  )
  assert.equal(result.stdout.trim(), "")
})

test("the rtk hook ignores tools other than Bash", () => {
  const dir = fakeRtk("1.0.1", 3, "rtk ls -la")
  const result = runHook(
    "rtk.mjs",
    payload({ tool_name: "Read", tool_input: { file_path: "/etc/hosts" } }),
    { PATH: `${dir}:${process.env.PATH ?? ""}` },
  )
  assert.equal(result.stdout.trim(), "")
})
