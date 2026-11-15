import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import guard, {
  destructiveMatch,
  envPathMatch,
  heavyMatch,
} from "../extensions/safety-guard.ts"


test("destructiveMatch", () => {
  assert.equal(destructiveMatch("git reset --hard HEAD"), "git reset --hard")
  assert.equal(destructiveMatch("git status"), null)
})

type Handler = (event: any, ctx: any) => any
function setup(child = false) {
  const handlers = new Map<string, Handler[]>()
  const entries: Array<{ type: "custom"; customType: string; data: any }> = []
  const pi = {
    on: (name: string, h: Handler) => {
      handlers.set(name, [...(handlers.get(name) ?? []), h])
    },
    appendEntry: (customType: string, data: any) => {
      entries.push({ type: "custom", customType, data })
    },
  }
  const cwd = mkdtempSync(join(tmpdir(), "pi-warden-gs-"))
  const ctx = { cwd, sessionManager: { getBranch: () => entries } }
  guard(pi as any, child)
  const fire = async (name: string, event: any) => {
    let out: any
    for (const h of handlers.get(name) ?? []) out = (await h(event, ctx)) ?? out
    return out
  }
  return { fire, entries }
}

const call = (id: string, input: any) => ({ type: "tool_call", toolName: "subagent_run", toolCallId: id, input })
const result = (id: string, input: any, text: string, details?: any) => ({
  type: "tool_result",
  toolName: "subagent_run",
  toolCallId: id,
  input,
  isError: false,
  content: [{ type: "text", text }],
  details,
})

test("destructiveMatch ignores heredoc bodies fed to read-only text tools", () => {
  assert.equal(destructiveMatch("wc -c <<'BRIEF'\nNever run docker compose down -v here\nBRIEF"), null)
  assert.equal(destructiveMatch("grep -c x <<-EOF\n\tgit reset --hard origin/main\n\tEOF"), null)
})

test("destructiveMatch keeps checking heredocs that can run or persist text", () => {
  assert.equal(destructiveMatch("bash <<'EOF'\ndocker rm web\nEOF"), "docker rm")
  assert.equal(destructiveMatch("cat > run.sh <<EOF\ndocker volume rm data\nEOF"), "docker volume rm")
  assert.equal(destructiveMatch("ssh host <<EOF\nsudo reboot\nEOF"), "sudo")
})

test("destructiveMatch still checks commands after a read-only heredoc", () => {
  assert.equal(destructiveMatch("wc -c <<'B'\ntext\nB\ndocker rm web"), "docker rm")
  assert.equal(destructiveMatch("wc -c <<'B'\nunterminated docker rm web"), "docker rm")
})

const shell = (tool: string, command: string) => ({ type: "tool_call", toolName: tool, toolCallId: "s", input: { command } })

// Delivery is not gated: any session runs a non-force push and the PR commands itself.
test("integration: a session may run a non-force push and the PR commands", async () => {
  const { fire } = setup()
  for (const command of [
    "git push origin issue/5-a",
    "git push -u origin issue/5-a issue/5-b",
    "gh pr create --base master --head issue/5-a --title t",
    "gh pr merge 59 --merge",
    "gh pr edit 60 --body-file b.md",
  ]) {
    assert.equal((await fire("tool_call", shell("bash", command)))?.block, undefined, command)
  }
  assert.equal((await fire("tool_call", shell("bash_background", "gh pr create --base master --head x")))?.block, undefined)
})

// The destructive table keeps the blind force and volume removal blocked.
test("integration: force push and docker volume rm stay blocked", async () => {
  const { fire } = setup()
  const forced = await fire("tool_call", shell("bash", "git push --force origin main"))
  assert.equal(forced?.block, true)
  assert.match(forced?.reason ?? "", /git push --force/)
  const removed = await fire("tool_call", shell("bash", "docker volume rm data"))
  assert.equal(removed?.block, true)
  assert.match(removed?.reason ?? "", /docker volume rm/)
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

test("destructiveMatch allows the lease force and blocks the blind force", () => {
  for (const command of LEASE_FORCE_PUSHES) assert.equal(destructiveMatch(command), null, command)
  for (const command of BLIND_FORCE_PUSHES) assert.equal(destructiveMatch(command), "git push --force", command)
})

test("integration: the lease force push passes and the blind force stays blocked", async () => {
  const { fire } = setup()
  for (const command of LEASE_FORCE_PUSHES) {
    assert.equal((await fire("tool_call", shell("bash", command)))?.block, undefined, command)
  }
  for (const command of BLIND_FORCE_PUSHES) {
    const out = await fire("tool_call", shell("bash", command))
    assert.equal(out?.block, true, command)
    assert.equal(
      out?.reason,
      `safety-guard: "git push --force" is blocked. If the human explicitly authorized it, ask them to run it themselves.`,
      command,
    )
  }
})

// The ref-destroying push forms have their own rows in the destructive table: they
// delete or overwrite remote refs, so they stay blocked even though delivery is open.
const REF_DESTROYING_PUSHES: Array<[string, string]> = [
  ["git push --delete", "git push origin --delete issue/5-a"],
  ["git push --mirror", "git push --mirror git@github.com:org/repo.git"],
]

for (const [label, command] of REF_DESTROYING_PUSHES) {
  test(`integration: the ref-destroying push form "${label}" is blocked`, async () => {
    const { fire } = setup()
    const out = await fire("tool_call", shell("bash", command))
    assert.equal(out?.block, true)
    assert.equal(
      out?.reason,
      `safety-guard: "${label}" is blocked. If the human explicitly authorized it, ask them to run it themselves.`,
    )
  })
}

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

test("integration: a push whose refspec deletes or forces a remote ref is blocked", async () => {
  const { fire } = setup()
  for (const command of REFSPEC_DELETING_PUSHES) {
    const out = await fire("tool_call", shell("bash", command))
    assert.equal(out?.block, true, command)
    assert.equal(
      out?.reason,
      `safety-guard: "git push :refspec" is blocked. If the human explicitly authorized it, ask them to run it themselves.`,
      command,
    )
  }
})

test("integration: the normal branch pushes stay allowed", async () => {
  const { fire } = setup()
  for (const command of NORMAL_PUSHES) {
    assert.equal((await fire("tool_call", shell("bash", command)))?.block, undefined, command)
  }
})

// A plus prefix forces the update even without a colon: `git push origin +main` rewrites
// the remote branch exactly like `git push origin +sha:main`, so the same row blocks it.
const FORCE_PREFIX_PUSHES = [
  "git push origin +main",
  "git push origin +HEAD",
  "git push origin +sha:main",
]

test("integration: a push that force-prefixes the ref is blocked", async () => {
  const { fire } = setup()
  for (const command of FORCE_PREFIX_PUSHES) {
    const out = await fire("tool_call", shell("bash", command))
    assert.equal(out?.block, true, command)
    assert.equal(
      out?.reason,
      `safety-guard: "git push :refspec" is blocked. If the human explicitly authorized it, ask them to run it themselves.`,
      command,
    )
  }
})

// A dry run changes nothing on the remote, and a plain push carries no force prefix:
// both name a non-empty source side and stay allowed.
test("integration: a dry-run push and a plain push stay allowed", async () => {
  const { fire } = setup()
  for (const command of ["git push --dry-run origin main", "git push origin main"]) {
    assert.equal((await fire("tool_call", shell("bash", command)))?.block, undefined, command)
  }
})

// --- relaxation: docker volume rm with an explicit confirmation ------------

// The literal token `GUARD_ALLOW=volume-rm` on the same command line is the human's
// explicit confirmation; without it the row keeps blocking.
const VOLUME_RM_CONFIRMED = "GUARD_ALLOW=volume-rm docker volume rm koru-x_dev_db_data"
const VOLUME_RM_PLAIN = "docker volume rm koru-x_dev_db_data"

test("destructiveMatch relaxes docker volume rm only with the confirmation token", () => {
  assert.equal(destructiveMatch(VOLUME_RM_CONFIRMED), null)
  assert.equal(destructiveMatch(VOLUME_RM_PLAIN), "docker volume rm")
})

test("the confirmation token is matched literally, never as part of a longer word", () => {
  for (const command of [
    "GUARD_ALLOW=volume-rm-all docker volume rm data",
    "GUARD_ALLOW=volume-rmx docker volume rm data",
    "MY_GUARD_ALLOW=volume-rm docker volume rm data",
  ]) {
    assert.equal(destructiveMatch(command), "docker volume rm", command)
  }
})

test("the confirmation token relaxes no other row", () => {
  for (const [label, command] of [
    ["sudo", "GUARD_ALLOW=volume-rm sudo rm -rf /var/log"],
    ["docker rm", "GUARD_ALLOW=volume-rm docker container rm web"],
    ["docker prune", "GUARD_ALLOW=volume-rm docker volume prune -f"],
    ["git reset --hard", "GUARD_ALLOW=volume-rm git reset --hard"],
  ] as Array<[string, string]>) {
    assert.equal(destructiveMatch(command), label, command)
  }
})

test("integration: docker volume rm passes only with the confirmation token", async () => {
  const { fire } = setup()
  assert.equal((await fire("tool_call", shell("bash", VOLUME_RM_CONFIRMED)))?.block, undefined)
  const out = await fire("tool_call", shell("bash", VOLUME_RM_PLAIN))
  assert.equal(out?.block, true)
  assert.equal(
    out?.reason,
    `safety-guard: "docker volume rm" is blocked. If the human explicitly authorized it, ask them to run it themselves.`,
  )
})

// --- relaxation: prune without volumes -------------------------------------

// Only the prune forms that remove volumes stay blocked: the others delete build output.
const PRUNE_ALLOWED = [
  "docker system prune -f",
  "docker builder prune -f",
  "docker system prune -af --filter until=24h",
]

const PRUNE_BLOCKED: Array<[string, string]> = [
  ["docker prune", "docker system prune -f --volumes"],
  ["docker prune", "docker system prune -af -v"],
  ["docker prune", "docker builder prune -v"],
  ["docker prune", "docker builder prune --volumes"],
  ["docker prune", "docker volume prune -f"],
  ["docker prune", "docker container prune -f"],
  ["docker prune", "docker image prune -af"],
  ["docker prune", "docker network prune"],
]

test("destructiveMatch stops blocking the prunes that keep every volume", () => {
  for (const command of PRUNE_ALLOWED) assert.equal(destructiveMatch(command), null, command)
})

test("destructiveMatch keeps blocking the prunes that remove volumes", () => {
  for (const [label, command] of PRUNE_BLOCKED) assert.equal(destructiveMatch(command), label, command)
})

test("integration: the volume-free prunes pass and the volume prunes stay blocked", async () => {
  const { fire } = setup()
  for (const command of PRUNE_ALLOWED) {
    assert.equal((await fire("tool_call", shell("bash", command)))?.block, undefined, command)
  }
  for (const [label, command] of PRUNE_BLOCKED) {
    const out = await fire("tool_call", shell("bash", command))
    assert.equal(out?.block, true, command)
    assert.equal(
      out?.reason,
      `safety-guard: "${label}" is blocked. If the human explicitly authorized it, ask them to run it themselves.`,
      command,
    )
  }
})

// The execution-time environment-file rule: a command that names a .env file is blocked
// in every host, publisher included.
const ENV_BLOCKED_CASES: Array<[string, string]> = [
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
  // A shell operator or a trailing slash still names the file: the operators separate
  // tokens, so "cat .env|tee" names the same file as "cat .env".
  [".env", "cat .env|tee"],
  [".env", "cat .env&&echo"],
  [".env", "cat .env>"],
  [".env", "ls .env/"],
]

const ENV_ALLOWED_CASES = [
  "cat .env.example",
  "cat backup.env.example",
  'cat ".env.example"',
  'cat "backup.env.example"',
  // Names that only look like an environment file stay readable.
  "cat my.env",
  "cat .envrc",
]

test("envPathMatch names the environment file a command reads", () => {
  for (const [label, command] of ENV_BLOCKED_CASES) {
    assert.equal(envPathMatch(command), label, command)
  }
  for (const command of ENV_ALLOWED_CASES) {
    assert.equal(envPathMatch(command), null, command)
  }
})

// The acceptance cases of the environment-path rule: a punctuated path names the
// same file, and a name that only looks like one stays readable.
const ENV_PATH_CASES: Array<[string | null, string]> = [
  [".env", "cat .env"],
  [".env", "cat '.env'"],
  [".env.bak", "cat .env.bak"],
  [null, "cat .env.example"],
  [null, "cat backup.env.example"],
  [null, "cat my.env"],
  [null, "cat .envrc"],
  [".env", "cat .env;"],
  [".env", "(cat .env)"],
  [".env", "cat .env)"],
  [".env", "cat .env,"],
  [".env", "('.env')"],
]

test("envPathMatch names the environment file behind shell punctuation", () => {
  for (const [expected, command] of ENV_PATH_CASES) {
    assert.equal(envPathMatch(command), expected, command)
  }
})

// The acceptance cases of the operator rule: a shell operator or a trailing slash still
// names the environment file, and the commands without them keep their labels.
const ENV_OPERATOR_CASES: Array<[string | null, string]> = [
  [".env", "cat .env|tee"],
  [".env", "cat .env&&echo"],
  [".env", "cat .env>"],
  [".env", "ls .env/"],
  [".env", "cat .env"],
  [".env", "cat .env;"],
  [".env", "(cat .env)"],
  [".env.bak", "cat .env.bak"],
  [null, "cat .env.example"],
  [null, "cat backup.env.example"],
  [null, "cat my.env"],
  [null, "cat .envrc"],
]

test("envPathMatch names the environment file behind an operator or a trailing slash", () => {
  for (const [expected, command] of ENV_OPERATOR_CASES) {
    assert.equal(envPathMatch(command), expected, command)
  }
})

// The acceptance cases of the interior-quote rule: the quotes inside a token are
// removed before the name is compared, so "cat .e''nv" names .env, and the
// commands without interior quotes keep their labels.
const ENV_QUOTE_CASES: Array<[string | null, string]> = [
  [".env", "cat .e''nv"],
  [".env", 'cat .e""nv'],
  [".env", "cat .env"],
  [".env", "cat config/.env"],
  [".env.bak", "cat .env.bak"],
  [".env", "cat .env|tee"],
  [".env", "ls .env/"],
  [null, "cat .env.example"],
  [null, "cat backup.env.example"],
  [null, "cat my.env"],
  [null, "cat .envrc"],
]

test("envPathMatch names the environment file behind quotes inside a token", () => {
  for (const [expected, command] of ENV_QUOTE_CASES) {
    assert.equal(envPathMatch(command), expected, command)
  }
})

test("integration: an environment file read with quotes inside the token is blocked", async () => {
  const { fire } = setup()
  for (const command of ["cat .e''nv", 'cat .e""nv']) {
    const out = await fire("tool_call", shell("bash", command))
    assert.equal(out?.block, true, command)
    assert.match(out?.reason ?? "", /Environment files hold secrets/)
  }
  for (const command of ["cat .env.example", "cat backup.env.example", "cat my.env", "cat .envrc"]) {
    assert.equal((await fire("tool_call", shell("bash", command)))?.block, undefined, command)
  }
})

test("integration: commands that name an environment file are blocked", async () => {
  const { fire } = setup()
  for (const [label, command] of ENV_BLOCKED_CASES) {
    const out = await fire("tool_call", shell("bash", command))
    assert.equal(out?.block, true, command)
    assert.match(out?.reason ?? "", /Environment files hold secrets/)
  }
})

test("integration: the example environment file stays readable", async () => {
  const { fire } = setup()
  for (const command of ENV_ALLOWED_CASES) {
    assert.equal((await fire("tool_call", shell("bash", command)))?.block, undefined, command)
  }
})

test("integration: a delivery command that also names an environment file stays blocked", async () => {
  const { fire } = setup()
  assert.equal((await fire("tool_call", shell("bash", "git push origin issue/5-a")))?.block, undefined)
  const out = await fire("tool_call", shell("bash", "cp .env.example .env && git push origin issue/5-a"))
  assert.equal(out?.block, true)
  assert.match(out?.reason ?? "", /Environment files hold secrets/)
})

test("integration: destructive commands are also checked in bash_background", async () => {
  const { fire } = setup()
  assert.equal((await fire("tool_call", shell("bash_background", "docker volume rm data")))?.block, true)
})

test("heavyMatch finds builds, tests and container runs", () => {
  assert.equal(heavyMatch("bash backend/scripts/dotnet-in-docker.sh test backend/MoreauITSM.slnx --no-build"), "dotnet-in-docker.sh")
  assert.equal(heavyMatch("cd /w && ./backend/scripts/dotnet-in-docker.sh build x"), "dotnet-in-docker.sh")
  assert.equal(heavyMatch("set -e; sh backend/scripts/dotnet-in-docker.sh restore x"), "dotnet-in-docker.sh")
  assert.equal(heavyMatch("timeout 600 bash ./backend/scripts/dotnet-in-docker.sh test x"), "dotnet-in-docker.sh")
  assert.equal(heavyMatch("docker run --rm node:22 npm test"), "docker run")
  assert.equal(heavyMatch("docker build -t x ."), "docker build")
  assert.equal(heavyMatch("docker exec web npm run lint"), "docker exec")
  assert.equal(heavyMatch("docker compose -f compose.dev.yaml up -d"), "docker compose up")
  assert.equal(heavyMatch("docker-compose run --rm api"), "docker compose run")
})

test("heavyMatch allows read-only docker queries", () => {
  for (const command of ["docker ps -a", "docker inspect web", "docker logs --tail 20 web", "docker images", "docker volume ls",
    "docker compose -f compose.dev.yaml config --quiet", "docker compose ps", "git status --short",
    "wc -c <<'B'\nrun dotnet-in-docker.sh later\nB", "cat backend/scripts/dotnet-in-docker.sh",
    "sed -n '1,40p' backend/scripts/dotnet-in-docker.sh", "grep -n restore backend/scripts/dotnet-in-docker.sh", "git diff -- backend/scripts/dotnet-in-docker.sh"]) {
    assert.equal(heavyMatch(command), null, command)
  }
})

test("integration: the orchestrator must delegate builds and container runs", async () => {
  const { fire } = setup()
  for (const [tool, command] of [["bash", "bash backend/scripts/dotnet-in-docker.sh build backend/MoreauITSM.slnx"], ["bash_background", "docker compose up -d"]]) {
    const out = await fire("tool_call", shell(tool, command))
    assert.equal(out?.block, true, command)
    assert.match(out?.reason ?? "", /gentle-ai-runner/)
    assert.match(out?.reason ?? "", /tell the human/)
  }
  assert.equal((await fire("tool_call", shell("bash", "docker ps -a")))?.block, undefined)
})

test("integration: subagents may run builds and containers", async () => {
  const { fire } = setup(true)
  assert.equal((await fire("tool_call", shell("bash", "bash backend/scripts/dotnet-in-docker.sh test x")))?.block, undefined)
  assert.equal((await fire("tool_call", shell("bash", "docker run --rm alpine true")))?.block, undefined)
  assert.equal((await fire("tool_call", shell("bash", "docker volume rm data")))?.block, true)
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
  // One non-read-only exec in the same command line keeps the whole line blocked.
  ["docker exec", 'docker exec koru-api cat /app/package.json && docker exec koru-api sh -c "rm -rf /data"'],
  // A build elsewhere on the line keeps its own row.
  ["docker build", "docker exec koru-api cat /app/package.json && docker build -t app ."],
]

test("heavyMatch allows a docker exec whose inner command only reads", () => {
  for (const command of READ_ONLY_EXECS) assert.equal(heavyMatch(command), null, command)
})

test("heavyMatch keeps blocking every other docker exec", () => {
  for (const [label, command] of BLOCKED_EXECS) assert.equal(heavyMatch(command), label, command)
})

test("integration: the orchestrator runs a read-only docker exec itself", async () => {
  const { fire } = setup()
  for (const command of READ_ONLY_EXECS) {
    assert.equal((await fire("tool_call", shell("bash", command)))?.block, undefined, command)
  }
})

test("integration: the orchestrator delegates every other docker exec", async () => {
  const { fire } = setup()
  for (const [label, command] of BLOCKED_EXECS) {
    const out = await fire("tool_call", shell("bash", command))
    assert.equal(out?.block, true, command)
    assert.match(out?.reason ?? "", new RegExp(`"${label}" runs only in a subagent`), command)
  }
})

// --- relaxation: ephemeral compose run -------------------------------------

// `docker compose run` passes only when it is ephemeral: `--rm` and `--no-deps` together.
const EPHEMERAL_COMPOSE_RUNS = [
  "docker compose -f docker-compose.yml run --rm --no-deps api npm test",
  "docker compose run --rm --no-deps api npm test",
]

const BLOCKED_COMPOSE: Array<[string, string]> = [
  ["docker compose run", "docker compose run api npm test"],
  ["docker compose run", "docker compose run --rm api sh"],
  ["docker compose run", "docker compose run --no-deps api npm test"],
  ["docker compose up", "docker compose up -d"],
  ["docker compose build", "docker compose build"],
  ["docker compose exec", "docker compose exec api bash"],
  // An ephemeral run does not open the gate for the rest of the line.
  ["docker compose run", "docker compose run --rm --no-deps api true && docker compose up -d"],
]

test("heavyMatch allows only the ephemeral compose run", () => {
  for (const command of EPHEMERAL_COMPOSE_RUNS) assert.equal(heavyMatch(command), null, command)
  for (const [label, command] of BLOCKED_COMPOSE) assert.equal(heavyMatch(command), label, command)
})

test("integration: the orchestrator runs only the ephemeral compose run", async () => {
  const { fire } = setup()
  for (const command of EPHEMERAL_COMPOSE_RUNS) {
    assert.equal((await fire("tool_call", shell("bash", command)))?.block, undefined, command)
  }
  for (const [label, command] of BLOCKED_COMPOSE) {
    const out = await fire("tool_call", shell("bash", command))
    assert.equal(out?.block, true, command)
    assert.match(out?.reason ?? "", new RegExp(`"${label}" runs only in a subagent`), command)
  }
})
