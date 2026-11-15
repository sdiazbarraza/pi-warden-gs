#!/usr/bin/env node
// Safety guard — the Claude Code PreToolUse hook.
//
// It carries the guard layer Pi has in extensions/safety-guard.ts:
//
// 1. Bash: destructive commands (container/volume deletion, the prunes that remove
//    volumes, compose down -v, git reset --hard, the blind force push (`--force`, `-f`), the
//    `--delete`, `--mirror` and refspec-deleting (`:branch`, `+branch`, `+sha:branch`) push
//    forms, git clean -f, sudo) are blocked. Two rows are relaxed by an explicit form: a
//    `docker volume rm` whose command line carries the literal token `GUARD_ALLOW=volume-rm`,
//    and `docker system prune` / `docker builder prune` without `-v` or `--volumes`. The
//    check is fail-open: an internal error lets the command through.
// 2. Bash: builds, test runs and container runs (docker run|build|exec, docker compose
//    up|run|build|exec, the dotnet-in-docker.sh wrapper) run only in a subagent.
//    Read-only docker queries stay allowed, and three forms are allowed with a proof:
//    `docker exec` with a read-only inner command (psql `-c` SELECT/WITH, redis-cli
//    GET/INFO, cat, ls, head, tail, wc) and a `docker compose run` carrying both `--rm`
//    and `--no-deps`. Fail-closed.
//
// Known limits of the two read-only allowances, recorded as follow-ups rather than fixed
// here: the `psql -c` proof does not vet extra flags, so a command that also passes a
// script file through `-f` would be allowed, and `WITH` can carry a data-modifying CTE.
// Closing either one needs its own row and its own cases.
// 3. Bash: a command that names an environment file (".env" or ".env.*", except the
//    exact ".env.example") is blocked everywhere: environment files hold secrets.
//    Fail-closed.
//
// Delivery is not gated: a non-force `git push` and `gh pr create|merge|edit` are allowed
// in any session. The destructive table above still blocks the command forms it names:
// the blind force, `--delete`, `--mirror` and refspec-deleting (`:branch`, `+branch`,
// `+sha:branch`) pushes stay blocked. `--force-with-lease` is allowed: the lease re-checks
// the remote before overwriting and refuses when it moved, so it cannot destroy a commit the
// operator has not seen, unlike the blind force.
//
// The matching logic is a port of the Pi extension, not a rewrite: the labels and the
// patterns are identical, and tests/claude-differential.test.ts runs the same corpus through
// both implementations.

import { readFileSync } from "node:fs"
import { pathToFileURL } from "node:url"

import { agentTypeOf } from "./lib/agent-context.mjs"

// [pattern, label] — a match blocks the command.
const DESTRUCTIVE = [
  [/\bdocker\s+(container\s+)?rm\b/, "docker rm"],
  // Allowed only with the literal `GUARD_ALLOW=volume-rm` token on the same command line.
  [/\bdocker\s+volume\s+rm\b/, "docker volume rm"],
  // Only the prunes that remove volumes block: the volume, container, image and network
  // prunes always, and the system and builder prunes when they carry `-v`/`--volumes`.
  [/\bdocker\s+(volume|container|image|network)\s+prune\b/, "docker prune"],
  [/\bdocker\s+(system|builder)\s+prune\b[^;&|]*\s(-v|--volumes)\b/, "docker prune"],
  [/\bdocker\s+compose\b[^;&|]*\bdown\b[^;&|]*\s(-v|--volumes)\b/, "docker compose down -v"],
  [/\bgit\b[^;&|]*\breset\s+--hard\b/, "git reset --hard"],
  // Only the blind force blocks: the lease re-checks the remote, so it cannot destroy
  // a commit the operator has not seen.
  [/\bgit\b[^;&|]*\bpush\b[^;&|]*\s(--force(?!-with-lease)\b|-f\b)/, "git push --force"],
  [/\bgit\b[^;&|]*\bpush\b[^;&|]*\s--delete\b/, "git push --delete"],
  [/\bgit\b[^;&|]*\bpush\b[^;&|]*\s--mirror\b/, "git push --mirror"],
  [/\bgit\b[^;&|]*\bpush\b[^;&|]*\s(:\S|\+\S+)/, "git push :refspec"],
  [/\bgit\b[^;&|]*\bclean\s+-\w*f/, "git clean -f"],
  [/(^|[;&|(]|\s)sudo\s/, "sudo"],
]

// An explicit confirmation lets one row pass: the literal token `GUARD_ALLOW=volume-rm`
// on the same command line is the human's confirmation for removing a volume. It is
// matched as a whole word, so a longer assignment (`GUARD_ALLOW=volume-rm-all`) or a
// prefixed one (`MY_GUARD_ALLOW=volume-rm`) confirms nothing, and it relaxes no other row.
const CONFIRMATION = /(?<![\w.-])GUARD_ALLOW=volume-rm(?![\w.-])/

// The rows an explicit confirmation relaxes, keyed by label.
const CONFIRMATIONS = new Map([["docker volume rm", CONFIRMATION]])

// Heredoc bodies fed to these read-only text tools are data, not commands.
// Shells, interpreters, cat and tee keep their bodies checked: they can run or persist the text.
const TEXT_ONLY_CONSUMERS = new Set(["wc", "grep", "egrep", "fgrep", "head", "tail", "jq", "diff", "cmp", "sort", "uniq"])
const HEREDOC = /<<(-?)\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2/g

function heredocConsumer(line, at) {
  const segment = line.slice(0, at).split(/[;&|(]|\$\(/).pop() ?? ""
  const words = segment.trim().split(/\s+/).filter((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w))
  return (words[0] ?? "").split("/").pop() ?? ""
}

/** Removes heredoc bodies whose consumer only reads text; everything else stays checkable. */
export function stripReadOnlyHeredocs(command) {
  const lines = command.split("\n")
  const kept = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    kept.push(line)
    for (const match of line.matchAll(HEREDOC)) {
      const [, dash, , delimiter] = match
      let end = i + 1
      while (end < lines.length && (dash ? lines[end].replace(/^\t+/, "") : lines[end]) !== delimiter) end++
      if (TEXT_ONLY_CONSUMERS.has(heredocConsumer(line, match.index ?? 0)) && end < lines.length) {
        kept.push(lines[end])
        i = end
        break
      }
    }
  }
  return kept.join("\n")
}

/** The label of the first destructive pattern the command hits, or null. */
export function destructiveMatch(command) {
  const checked = stripReadOnlyHeredocs(command)
  for (const [pattern, label] of DESTRUCTIVE) {
    if (!pattern.test(checked)) continue
    if (CONFIRMATIONS.get(label)?.test(checked)) continue
    return label
  }
  return null
}

// Builds, test runs and container runs belong to subagents; read-only docker queries stay allowed.
// The run and build rows come first so that a later build on the same line keeps its own label.
const HEAVY = [
  [/\bdocker\s+(run|build)\b/, "docker"],
  [/\bdocker\s+(exec)\b/, "docker"],
  [/\bdocker(?:\s+compose|-compose)\b[^;&|\n]*\s(up|run|build|exec)\b/, "docker compose"],
]

// A `docker exec` runs only a read-only inner command when its subcommand provably reads:
// psql with every `-c`/`--command` payload starting with SELECT or WITH, redis-cli whose
// command is GET or INFO, and cat, ls, head, tail or wc. Anything else (a shell, a write
// verb, psql without -c) stays delegated.
const DOCKER_EXEC = /\bdocker\s+exec\b([^;&|\n]*)/g
const READ_ONLY_COMMANDS = new Set(["cat", "ls", "head", "tail", "wc"])
const READ_ONLY_SQL = /^(?:SELECT|WITH)\b/i
const PSQL_COMMAND_FLAGS = new Set(["-c", "--command"])
// The docker exec options that take the next word as their value.
const EXEC_VALUE_OPTIONS = new Set(["-e", "--env", "-u", "--user", "-w", "--workdir", "--env-file", "--detach-keys"])

// `docker compose run` passes only when it is ephemeral: `--rm` and `--no-deps` together
// create no container that outlives the run. Every other compose verb keeps the gate.
const COMPOSE_HEAVY = /\bdocker(?:\s+compose|-compose)\b[^;&|\n]*\s(up|run|build|exec)\b/g

/** Splits the arguments of a docker exec into shell words: the quotes are syntax, not data. */
function execWords(args) {
  const words = []
  let current = ""
  let quote = ""
  for (const char of args) {
    if (quote) {
      if (char === quote) quote = ""
      else current += char
    } else if (char === '"' || char === "'") {
      quote = char
    } else if (/\s/.test(char)) {
      if (current) words.push(current)
      current = ""
    } else {
      current += char
    }
  }
  if (current) words.push(current)
  return words
}

/**
 * The inner command of one `docker exec`: the container name follows the exec options and
 * everything after it is the command. null when the call names no inner command.
 */
function execInnerCommand(args) {
  const words = execWords(args)
  let at = 0
  while (at < words.length && words[at].startsWith("-")) {
    at += EXEC_VALUE_OPTIONS.has(words[at]) && !words[at].includes("=") ? 2 : 1
  }
  return at + 1 < words.length ? words.slice(at + 1) : null
}

/** True when the inner command provably only reads. */
function readOnlyInner(words) {
  const [command, ...rest] = words
  if (READ_ONLY_COMMANDS.has(command)) return true
  if (command === "redis-cli") {
    const verb = rest.find((word) => !word.startsWith("-"))
    return verb !== undefined && /^(?:GET|INFO)$/i.test(verb)
  }
  if (command === "psql") {
    const payloads = []
    for (let at = 0; at < rest.length; at++) {
      if (!PSQL_COMMAND_FLAGS.has(rest[at])) continue
      const payload = rest[at + 1]
      if (payload === undefined || payload.startsWith("-")) return false
      payloads.push(payload)
      at++
    }
    return payloads.length > 0 && payloads.every((payload) => READ_ONLY_SQL.test(payload))
  }
  return false
}

/** True when the command has at least one `docker exec` and every one of them only reads. */
function readOnlyExecs(command) {
  let seen = false
  for (const match of command.matchAll(DOCKER_EXEC)) {
    seen = true
    const inner = execInnerCommand(match[1])
    if (!inner || !readOnlyInner(inner)) return false
  }
  return seen
}

/**
 * True when every compose invocation in the command is a `run` with both `--rm` and
 * `--no-deps`: the container is ephemeral, so nothing outlives the run.
 */
function ephemeralComposeRun(command) {
  let seen = false
  for (const match of command.matchAll(COMPOSE_HEAVY)) {
    seen = true
    if (match[1] !== "run") return false
    const words = command.slice((match.index ?? 0) + match[0].length).split(/[;&|\n]/)[0].trim().split(/\s+/)
    const flag = (name) => words.some((word) => word === name || word.startsWith(`${name}=`))
    if (!flag("--rm") || !flag("--no-deps")) return false
  }
  return seen
}

// The heavy rows a provable form relaxes, keyed by "<label> <verb>".
const RELAXATIONS = new Map([
  ["docker exec", readOnlyExecs],
  ["docker compose run", ephemeralComposeRun],
])

const WRAPPERS = new Set(["timeout", "time", "exec", "nohup", "env", "bash", "sh", "zsh"])

/** True when a shell segment executes the build wrapper; reading or diffing it does not count. */
function runsBuildWrapper(command) {
  for (const segment of command.split(/&&|\|\||[;|(\n]/)) {
    const words = segment.trim().split(/\s+/).filter(Boolean)
    let i = 0
    while (
      i < words.length &&
      (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]) || WRAPPERS.has(words[i]) || /^-/.test(words[i]) || /^\d+[smh]?$/.test(words[i]))
    ) {
      i++
    }
    if (i < words.length && /(^|\/)dotnet-in-docker\.sh$/.test(words[i])) return true
  }
  return false
}

/** The label of the first heavy pattern the command hits, or null. */
export function heavyMatch(command) {
  const checked = stripReadOnlyHeredocs(command)
  if (runsBuildWrapper(checked)) return "dotnet-in-docker.sh"
  for (const [pattern, label] of HEAVY) {
    const match = pattern.exec(checked)
    if (!match) continue
    if (RELAXATIONS.get(`${label} ${match[1]}`)?.(checked)) continue
    return `${label} ${match[1]}`
  }
  return null
}

/** The basename of a token: the last component after the "/" and ":" separators. */
function baseName(token) {
  return token.split(/[/:]/).pop() ?? ""
}

/** Shell punctuation is syntax, not part of the path: "('.env')" names .env. */
const SHELL_PUNCTUATION = new Set(['"', "'", "`", ";", ",", "(", ")", "[", "]", "{", "}"])

/** Shell operators are token separators, not part of a path: "cat .env|tee" names .env. */
const ENV_TOKEN_SEPARATORS = /[\s|;&<>]+/

/** A trailing slash belongs to the path syntax, not to the name: "ls .env/" names .env. */
function trimTrailingSlash(token) {
  return token.replace(/\/+$/, "")
}

/** Removes the leading and trailing shell punctuation of a name; its own dots stay. */
function trimShellPunctuation(token) {
  let out = token
  for (;;) {
    const first = out.length > 0 && SHELL_PUNCTUATION.has(out[0]) ? 1 : 0
    const last = out.length > 0 && SHELL_PUNCTUATION.has(out[out.length - 1]) ? out.length - 1 : out.length
    if (first === 0 && last === out.length) return out
    out = out.slice(first, last)
  }
}

/** Quotes are shell syntax, not part of the path: "cat .e''nv" names .env. */
function removeQuotes(token) {
  return token.replace(/["']/g, "")
}

/**
 * The name of the environment file the command reads, or null.
 * A token ending in ".env" or ".env.*" names one; the exact ".env.example"
 * is the template, not a secret, and stays allowed.
 * The rule matches a literal path: the quotes inside a token are removed before
 * the name is compared, and a path assembled by shell expansion is not detected.
 */
export function envPathMatch(command) {
  for (const token of String(command ?? "").split(ENV_TOKEN_SEPARATORS)) {
    if (!token) continue
    const base = trimShellPunctuation(baseName(trimTrailingSlash(trimShellPunctuation(removeQuotes(token)))))
    if (base === ".env.example") continue
    if (base === ".env" || base.startsWith(".env.")) return base
  }
  return null
}

// --- messages (the Pi wording, kept verbatim) ------------------------------

export const destructiveBlocked = (label) =>
  `safety-guard: "${label}" is blocked. If the human explicitly authorized it, ask them to run it themselves.`
export const heavyBlocked = (label) =>
  `safety-guard: "${label}" runs only in a subagent. Delegate it to gentle-ai-runner (commands only) or gentle-ai-worker-infra (when it also edits files). If they are unavailable, stop and tell the human instead of running it here.`
export const envBlocked = (label) =>
  `safety-guard: "${label}" is blocked. Environment files hold secrets and must not be read by an agent. If the human explicitly authorized it, ask them to run it themselves.`

// --- hook plumbing ---------------------------------------------------------

function errMessage(err) {
  return err instanceof Error ? err.message : String(err)
}

function readPayload() {
  try {
    const raw = readFileSync(0, "utf8")
    if (!raw.trim()) return null
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === "object" ? parsed : null
  } catch {
    return null
  }
}

function deny(reason) {
  process.stdout.write(
    `${JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: reason,
      },
    })}\n`,
  )
}

function text(value) {
  return typeof value === "string" ? value : ""
}

function handleBash(payload) {
  const command = text(payload?.tool_input?.command)

  try {
    const label = destructiveMatch(command)
    if (label) {
      deny(destructiveBlocked(label))
      return
    }
  } catch (err) {
    // Fail-open: an internal error lets the command through.
    process.stderr.write(`[safety-guard] unexpected error; passing the command through: ${errMessage(err)}\n`)
  }

  const agentType = agentTypeOf(payload?.transcript_path)
  if (agentType === null) {
    // Builds, test runs and container runs belong to a subagent.
    try {
      const label = heavyMatch(command)
      if (label) {
        deny(heavyBlocked(label))
        return
      }
    } catch (err) {
      deny(`safety-guard: internal error (${errMessage(err)}); command check blocked (fail-closed).`)
      return
    }
  }

  // Environment files hold secrets: blocked everywhere.
  try {
    const label = envPathMatch(command)
    if (label) {
      deny(envBlocked(label))
      return
    }
  } catch (err) {
    deny(`safety-guard: internal error (${errMessage(err)}); command check blocked (fail-closed).`)
    return
  }
}

export function main() {
  const payload = readPayload()
  if (!payload) return

  const toolName = text(payload.tool_name)
  if (toolName === "Bash") {
    handleBash(payload)
  }
}

const invokedDirectly =
  process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url
if (invokedDirectly) main()
