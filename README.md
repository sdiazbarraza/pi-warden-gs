# pi-warden-gs

A [Pi](https://github.com/gentleman-programming/pi) package with the author's harness guards, gates
and workarounds for Gentle AI workflows: it blocks destructive commands, keeps delivery and heavy
work in the right subagent, blocks a full-delegation turn that worked without delegating, protects
environment files, keeps the orchestrator's replies short, and
repairs a `gentle_review` START whose arguments arrived mangled.

Version 3.0.0 retires the brief-review gate: a task is now specified by its GitHub issue, and the
protocol that validates an issue lives in its own package, `pi-issue-spec-gs`.

Opinionated by design: this is one author's working configuration, published as-is so it can be
read, copied and adapted. Read the code before installing it — packages can execute code in your
session.

- Author: Sebastián Díaz ([@sdiazbarraza](https://github.com/sdiazbarraza))
- License: [MIT](LICENSE)

## Requirements

- Pi (`pi` CLI). Most extensions assume [gentle-pi](https://www.npmjs.com/package/gentle-pi) and its
  `gentle-ai-*` subagents; `safety-guard.ts` and `delegation-guard.ts` are the pieces that depend on them.
- Claude Code, for the Claude Code side of the package (see [Claude Code](#claude-code)). That side
  needs Node >= 22 in `PATH` to run the hooks and `jq` for the installer; it does not need Pi or
  gentle-pi.
- `bash`, `jq` and `git` for `install.sh`.
- Node >= 22 only to run the tests.
- `install.sh` and `bin/pi-perfil` read the target home from `gentle-shell home`: `link` uses
  `~/.pi/agent` and `~/.pi/gentle-ai`, `isolated` uses `~/.gentle-shell/agent` and
  `~/.gentle-shell/gentle-ai`; `PI_CODING_AGENT_DIR` and `GENTLE_PI_CONFIG_HOME` override both.

## Install

### Option 1 — install the package (extensions only)

```bash
pi install git:github.com/sdiazbarraza/pi-warden-gs
pi list                        # must show ../../... or the git source you just added
```

Personal installs are written to `~/.pi/agent/settings.json`; add `-l` to write
`.pi/settings.json` for one project instead. To try it for a single run without touching settings:

```bash
pi -e git:github.com/sdiazbarraza/pi-warden-gs
```

This option loads the `extensions/` listed in `package.json` and nothing else. Use it if you only
want the guards and workarounds.

### Option 2 — clone and run the installer (full setup)

```bash
git clone https://github.com/sdiazbarraza/pi-warden-gs
cd pi-warden-gs
./install.sh
```

`install.sh` is idempotent and deploys the parts Pi does not load from a package:

1. Copies `pi/APPEND_SYSTEM.md` and the `pi/agents/*.md` definitions into `<agent-dir>`. Every
   definition ships `model: provider/model` as a placeholder, so an install never inherits the
   author's routing: a `model:` line you edited yourself is preserved, while `thinking:` always comes
   from the package.
2. Copies `bin/pi-perfil` to `~/bin/pi-perfil` and the routing profiles to
   `~/.pi/gentle-ai/profiles/`.
3. Installs the Claude Code side: the three hooks in `~/.claude/hooks/`, the four subagents in
   `~/.claude/agents/`, the global prompt in `~/.claude/APPEND_SYSTEM.md` included from
   `~/.claude/CLAUDE.md`, and the hook registrations in `~/.claude/settings.json`.
5. Moves previously loose `safety-guard.ts`, `rtk.ts` and `minimax-review-binding.ts` out of
   `<agent-dir>/extensions` into `extensions-backup-<stamp>/`, so a stale copy cannot load twice.
6. Never disables a built-in extension: `<agent-dir>/settings.json` is not rewritten, and every
   `-builtin:<name>` entry it still holds is reported so you can remove it yourself. A file that is
   not valid JSON is reported on stderr and left untouched, because the check cannot run on it.
7. Registers this directory as a Pi package (`gentle-shell install <dir>`, or `pi install <dir>`
   without gentle-shell).
8. Backs up every file it would overwrite to `*.bak-<stamp>` and keeps the originals otherwise.

Keep the cloned directory in place: Pi loads the extensions from it, and `/reload` (or a new
session) activates changes in an open session.

The definitions ship the placeholder `model: provider/model`, so each install picks its own. Edit
the `model:` line in `<agent-dir>/agents/*.md`, or set one model for every bundled agent at once:

```bash
PI_WARDEN_GS_MODEL=deepseek/deepseek-v4-pro ~/pi-warden-gs/install.sh
```

The value must be `provider/model`. Re-running the installer keeps a `model:` line you already edited
and restores `thinking:` from the package; the placeholder is written again only when a definition is
new or still carries it. The installer never changes Pi's default (orchestrator) model.
`PI_OVERRIDES_MODEL` is still accepted as a legacy alias.

### Option 3 — hooks and agents only

Copy `pi/APPEND_SYSTEM.md` and `pi/agents/*.md` into your agent directory by hand and register
`claude/hooks/safety-guard.mjs` in your Claude Code settings. Nothing else is required: the
`extensions/` files are plain Pi extensions if you prefer to load them with `-e`.

### Verify the installation

```bash
pi list                                  # the package appears
node --experimental-strip-types --test tests/*.test.ts    # every test passes
```

In an open Pi session, run `/reload` after installing or updating the package.

## Claude Code

The same guard layer, the same five subagents and the same global prompt are available for Claude
Code. The Pi extensions and the Claude Code hooks are two implementations of one contract, kept in
step by a differential test that runs the same command corpus through both and requires identical
labels.

| Pi | Claude Code |
| --- | --- |
| `extensions/safety-guard.ts` (`tool_call`) | `claude/hooks/safety-guard.mjs` (`PreToolUse` on `Bash` and `Agent`) |
| `extensions/reply-length.ts` (`before_agent_start`) | `claude/hooks/reply-length.mjs` (`UserPromptSubmit`) |
| `extensions/rtk.ts` (`tool_call`) | `claude/hooks/rtk.mjs` (`PreToolUse` on `Bash`) |
| `pi/APPEND_SYSTEM.md` | `claude/APPEND_SYSTEM.md`, included from `~/.claude/CLAUDE.md` |
| `pi/agents/*.md` | `claude/agents/*.md` → `~/.claude/agents/` |

### What the Claude Code hooks do

| Hook | Event | What it does |
| --- | --- | --- |
| `safety-guard.mjs` | `PreToolUse` (`Bash`) | Blocks destructive commands — force publication, the delete and mirror flags, the refspec that deletes a remote ref — and heavy builds or container runs outside a subagent |
| `reply-length.mjs` | `UserPromptSubmit` | Adds the reply-length reminder, in the main session only |
| `rtk.mjs` | `PreToolUse` (`Bash`) | Rewrites the command through `rtk rewrite` |

### How the Claude Code side detects a subagent

Pi recognizes a child agent through `GENTLE_PI_AGENTS_CHILD`. Claude Code writes a subagent's
transcript next to a `.meta.json` sibling that names the agent:

```
~/.claude/projects/<slug>/subagents/agent-<id>.jsonl
~/.claude/projects/<slug>/subagents/agent-<id>.meta.json   -> {"agentType":"gentle-ai-publisher",...}
```

The main session has no such sibling. The hooks read `agentType` from it, and the heavy-build gate
applies only in the main session. Delivery is not gated: a non-force `git push` and
`gh pr create|merge|edit` are allowed in the main session and in every subagent alike.

### The global prompt

`claude/APPEND_SYSTEM.md` is installed as `~/.claude/APPEND_SYSTEM.md` and included from
`~/.claude/CLAUDE.md`:

```markdown
<!-- pi-warden-gs:append-system -->
@/home/<user>/.claude/APPEND_SYSTEM.md
<!-- /pi-warden-gs:append-system -->
```

The prompt lives in its own file so a harness that composes `CLAUDE.md` never rewrites it, and the
installer re-adds the inclusion if the file is replaced. Re-running `install.sh` is always safe.

### Installing the Claude Code side

`install.sh` deploys it together with the Pi side. The Claude subagents ship `model: inherit`; a
`model:` you edited yourself is kept. To set one model for all of them:

```bash
CLAUDE_WARDEN_MODEL=sonnet ./install.sh
```

### Verify the Claude Code installation

```bash
ls ~/.claude/hooks/                       # safety-guard.mjs, reply-length.mjs, rtk.mjs
ls ~/.claude/agents/gentle-ai-*.md        # the five subagents
grep -c "pi-warden-gs:append-system" ~/.claude/CLAUDE.md
jq '.hooks.PreToolUse' ~/.claude/settings.json
```

Restart Claude Code after installing: the hooks of a session are read when it starts.

## How the package works

### Pi packages and what actually loads

A Pi package is an ordinary directory or npm source declared in `settings.json`. Pi shows the ones
it configured with `pi list`, installs or removes them with `pi install` / `pi remove`, and can load
one package for a single invocation with `pi -e`.

`package.json` carries the manifest:

```json
"keywords": ["pi-package"],
"pi": { "extensions": ["./extensions/safety-guard.ts", "..."] }
```

That list, not the contents of `extensions/`, decides what loads. A file present in `extensions/`
but absent from `pi.extensions` loads nothing — which is why every extension is registered here and
why `install.sh` removes loose copies from `<agent-dir>/extensions/`: the same file in two places
would register its handler twice.

Without a `pi` manifest, Pi falls back to discovering `extensions/`, `skills/`, `prompts/` and
`themes/` by convention. This package uses the explicit list.

### Extension lifecycle

Each file in `extensions/` is a self-contained Pi extension. Pi calls its default export once per
session with the `ExtensionAPI`; the extension registers handlers and returns:

```ts
export default function (pi: ExtensionAPI) {
  pi.on("tool_call", async (event) => { /* runs before every tool */ })
}
```

| Extension | Hooks | What it does | Failure mode |
| --- | --- | --- | --- |
| `safety-guard.ts` | `tool_call` | Blocks destructive bash commands, allows a non-force `git push` and the `gh pr` subcommands in any session, blocks heavy builds in the orchestrator, and blocks a command that names an environment file | Fail-**closed** on the heavy-work and environment-file checks, fail-open on the bash destructive check |
| `reply-length.ts` | `before_agent_start` | Adds one hidden reminder per user-started run of the main session: at most 5 lines of at most 25 words, outcome first, long content in a file | Cannot fail: it only appends a message |
| `delegation-guard.ts` | `tool_call`, `tool_execution_start`, `turn_start`, `turn_end` | In a `full-delegation` profile, blocks delegable `tool_call` work (write/edit, tests, builds, containers, including wrapped shell commands) before execution until `subagent_run`/`subagent_continue` launches in that turn, caps read/search bursts with `gentle-ai-explore`, and keeps `turn_end` as the final backstop when the turn did delegable work itself (after wrapper unwrapping and read-only container/`make` narrowing) without a launch; nested `parentToolCallId` events are ignored; re-injects one hidden message with the concrete call and JSON-quoted observed evidence; finished children need a non-empty `sessionPath` to order `subagent_continue` | Fail-open outside `full-delegation`, in child sessions and with no delegable work; an unreadable mode, malformed store or missing task directory (ENOENT) degrades to one deduped `no disponible` line and lets the turn or tool call pass |
| `rtk.ts` | `tool_call` | Rewrites bash commands to use `rtk` for token savings | Leaves commands alone when it cannot rewrite them |

A `tool_call` handler runs before the tool and may mutate `event.input`; Pi performs no validation
afterwards. A handler that throws blocks the tool, so every mutating path here is wrapped: mutations
are deliberate and exceptions are swallowed into a pass-through.

### 3.0.0 retires the brief gate

Earlier versions required an approved brief before any writer subagent started: a reviewer agent
(`gentle-ai-brief-review`), a structural script (`hooks/brief-guard.sh`), an approvals library and a
three-round budget in both runtimes.

All of it is gone. A task is specified by its GitHub issue: the parent issue carries the specs and
the task list, and each task is one subissue with its acceptance criteria as checkboxes. What the
script used to check is now content the issue must carry, and
[`pi-issue-spec-gs`](https://github.com/sdiazbarraza/pi-issue-spec-gs) ships the protocol, the issue
templates and a linter you run by hand.

Installing 3.0.0 removes the retired files and their hook registrations from a previous install and
reports each removal:

```bash
./install.sh    # prints "removed ... (retired in 3.0.0: the brief-review gate)" for every stale asset
```

What stays is the rest of the guard layer: the destructive-command blocker, the environment-file
rule, the heavy-work delegation and the reply-length reminder.


### What `install.sh` puts where

| From | To | Notes |
| --- | --- | --- |
| `pi/APPEND_SYSTEM.md` | `<agent-dir>/APPEND_SYSTEM.md` | Persistent global override appended to Pi's system prompt |
| `pi/agents/*.md` | `<agent-dir>/agents/` | `gentle-ai-runner`, `-worker-infra`, `-publisher`, `-prompt-refine`; `model:` ships as the placeholder `provider/model`, and a `model:` you edited is kept |
| `pi/profiles/*.json` | `~/.pi/gentle-ai/profiles/` | Model routing per agent |
| `pi/models-minimax.jq` | — | Used only to add a missing model to `models.json` |
| `bin/pi-perfil` | `~/bin/pi-perfil` | Profile switcher, needs `jq` |
| `claude/hooks/*.mjs` | `~/.claude/hooks/` | The Claude Code guards, registered in `~/.claude/settings.json` |
| `claude/hooks/lib/*.mjs` | `~/.claude/hooks/lib/` | The subagent detection |
| `claude/agents/*.md` | `~/.claude/agents/` | The same four subagents, `model:` ships as `inherit`, and a `model:` you edited is kept |
| `claude/APPEND_SYSTEM.md` | `~/.claude/APPEND_SYSTEM.md` | Included from `~/.claude/CLAUDE.md` |
| `extensions/*.ts` | *(nobody)* | Loaded in place from this package |

Anything already installed with different content is backed up as `*.bak-<stamp>` before it is
replaced, and the script can run repeatedly.

## Contents

### Extensions

- `extensions/safety-guard.ts`: destructive-command blocker and environment-file rule. Delivery is
  not gated: any session may run a non-force `git push` and `gh pr create|merge|edit`, the
  orchestrator included. `b20ed00` removed the publisher-only delivery gate and `bb0b93f` closed the
  refspec-delete hole, while the destructive table still blocks the blind force push, the delete
  flag, the mirror flag, the refspec that deletes a remote ref (including its forced form) and
  every other entry it names. `git push --force-with-lease` is allowed, with or without a value,
  because the lease re-checks the remote before overwriting and refuses when it moved: it cannot
  destroy a commit the operator has not seen, unlike the blind force.
  Builds, test runs and container runs (`dotnet-in-docker.sh`,
  `docker run|build|exec`, `docker compose up|run|build|exec`) are blocked in the orchestrator and
  allowed in subagents, and read-only docker queries stay allowed. Checks cover `bash`,
  `bash_background` and `monitor`. A command that names an environment file (`.env` or `.env.*`,
  except the exact `.env.example`) is blocked everywhere, publisher included: that rule matches a
  literal path in the command line, removes the quotes inside a token before comparing the name
  (`cat .e''nv` names `.env`), and does not evaluate shell expansion, so a path assembled at
  runtime (`$FILE`, `$(...)`) is a known limit.
- `extensions/reply-length.ts`: adds one hidden reminder before every user-started run of the main
  session (never in subagents) to answer in at most 5 lines of at most 25 words each, one sentence
  per line, outcome first and long content in a file. The reminder is the single home of that
  policy; no `AGENTS.md` or `APPEND_SYSTEM.md` restates it.
- `extensions/rtk.ts`: rtk integration for bash command rewriting.
- `extensions/delegation-guard.ts`: the full-delegation guard, owned by this package and independent of
  gs-monitor. On Pi's `tool_call` event (before execution) it blocks delegable work in a `full-delegation`
  turn — writes/edits (`gentle-ai-worker`), tests, builds and container commands (`gentle-ai-runner`),
  including shell wrappers such as `sh -c` — whenever `subagent_run`/`subagent_continue` has not launched
  yet in that turn, with a reason naming the observed tool call (`herramienta observada: ...`) and the
  concrete `subagent_run(...)` call (agent, task and `allowed_edit_surfaces` for writes); the block resets
  at `turn_start`, a launch observed on either `tool_call` or `tool_execution_start` lets later delegable
  tools and reads pass for the rest of the turn, `subagent_send_message` never counts, and a call blocked
  on `tool_call` records no observation that could re-block `turn_end`. Reads and searches (`grep`/`read`/
  `find`/`ls`) stay allowed until an exploration burst threshold (default 4: three calls pass and the fourth
  blocks with `subagent_run({ agent: "gentle-ai-explore", ... })`); `PI_WARDEN_GS_DELEGATION_EXPLORE_BURST`
  sets a positive integer threshold, absent or invalid values fall back to 4, the count resets at
  `turn_start`, and reads pass after a delegation launch. It also observes Pi's real
  `tool_execution_start` events (ignoring nested events carrying a non-empty `parentToolCallId`) and keeps
  `turn_end` as the final backstop whenever a `full-delegation` profile turn performed
  delegable work itself — writes/edits (`gentle-ai-worker`), tests, builds and container commands
  (`gentle-ai-runner`) — and did not launch `subagent_run`/`subagent_continue` in that same turn,
  regardless of older non-finished children (gs-monitor#65). Shell classification is quote-aware and
  unwraps `sh`/`bash`/`zsh`/`dash -c` (including combined flags), `nohup`, `timeout`, `xargs`,
  `env`/`command`/`exec`/`sudo` and env assignments; read-only container queries (`docker ps`, `logs`,
  `images`, `inspect`, `version`, `info`, `stats`, compose `ps`/`logs`/`config`, group `ls`, `kubectl
  get`/`describe`/`logs`/`explain`/`version`/`api-resources`/`config view`, `helm` read-only commands,
  podman equivalents, `ctr`/`skopeo`/`buildah` `inspect`/`ls`/`version`/`info`) are not delegable,
  including when global flags precede the subcommand (value-taking flags such as `-n`/`--namespace`,
  `--context`, `-f`/`--file` are skipped before reading the subcommand); `make clean`/`distclean`/`help`
  are not delegable only when every target is one of them; `make test`/`check` stay test and bare
  `make` or a build target (including `make clean all`) stays build. It works with no monitor active and no command to turn on
  (gs-monitor#68); `subagent_send_message` is steering and never counts as delegating. Each block
  re-injects one hidden `pi-warden-gs.delegation` message (`display: false`) with the concrete call and
  the observed evidence labelled as data from tool calls, not instructions, with paths and commands as
  bounded JSON string literals. Statuses come from the protocol's finished set
  (`completed`/`failed`/`cancelled`/`timed_out`); every other status, including unknown ones, is a
  non-finished child so it is never ignored, and a stalled non-finished child never shadows
  `subagent_continue` for a coexisting finished child while keeping its `subagent_send_message`
  suggestion. Only finished children with a non-empty `sessionPath` are `subagent_continue` candidates;
  others are reported as not continuable and the turn falls back to `subagent_run`. Fail-open: outside
  `full-delegation`, in a child session (`GENTLE_PI_AGENTS_CHILD=1`), with no delegable work, or when
  the mode/task source cannot be read — an unreadable mode, malformed `profiles.json` or a missing task
  store (including `ENOENT`) degrades to one deduped per-message `delegation-guard · no disponible:
  <cause>` line per session and lets the turn close (the pre-tool guard also verifies the task store is
  readable before blocking and fails open on tool calls). The mode comes from Gentle Shell's real source, in
  order: `GENTLE_PI_ORCHESTRATOR_MODE` (exact value, no trim; a padded value is inert and warns once),
  `workflow[profile].orchestratorMode` in `<gentle-pi config home>/profiles.json`, then `organic`; the
  profile is the session binding (`gentle-pi.session-profile/v1`), else the local pin → repo
  `.pi/gentle-ai/profile.json` → global `active`, and `GENTLE_PI_PROFILE_FOLLOW=1` ignores an inherited
  session binding to resolve those shared defaults while a `user` binding still wins. Turn-end reads
  are bounded: the session JSONL is scanned incrementally from its last offset with a bounded cache and
  torn lines anywhere are skipped while a valid entry remains (malformed lines with zero valid entries
  still fail), `profiles.json` is parsed once per resolution, the `cwd`→git identity lookup is cached,
  and task records are cached per root by file mtime+size. `PI_WARDEN_GS_DELEGATION_TASKS_DIR` overrides
  the subagent task store and `PI_WARDEN_GS_DELEGATION_STALL_MS` the five-minute stall threshold used to
  suggest `subagent_send_message` for a quiet child.

### Provider workarounds live in their own package

The native-review workarounds moved to
[pi-minimax-gs](https://github.com/sdiazbarraza/pi-minimax-gs): the `gentle_review` START repair
(relocated envelope, mangled `lenses`/`lensesReason`/`committedOnly`) and the capture-binding
tripwire both exist because of provider-side argument serialization observed with the MiniMax model
family. They are local workarounds for
[gentle-shell#2280](https://github.com/Gentleman-Programming/gentle-shell/issues/2280), not part of
the general harness, so this package no longer ships them: install `pi-minimax-gs` alongside it if
you review with that family, and drop it once the upstream defects land.

### Hooks, agents and configuration

- `pi/APPEND_SYSTEM.md`: the global override — subagent roles, verification rules, prompt refinement,
  the issue-as-spec contract, memory, and the reply-length policy.
- `pi/agents/*.md`: the subagent definitions used by these rules (`gentle-ai-runner`,
  `gentle-ai-worker-infra`, `gentle-ai-publisher`, `gentle-ai-prompt-refine`). Each ships `model: provider/model` as a placeholder that the installer
  must replace, plus the `thinking:` level the author picked for that role.
- `pi/profiles/*.json`: model-routing profiles for the gentle-ai and review agents.
  `deepseek`: DeepSeek only (v4-pro for writers, verify and reviewers; flash for runner and
  publisher). `deepseek-minimax`: writers on DeepSeek, reviewers on MiniMax M3. `gpt`: GPT only
  (`openai-codex`). `opencode-go`: DeepSeek through OpenCode Go (v4-pro for workers, verify,
  refuter and validator; v4.1-flash for the rest). `go-minimax`: like `opencode-go`, but explore,
  runner, publisher and the four review lenses on MiniMax M3, so code written by DeepSeek is
  reviewed by another model; refuter and validator stay on DeepSeek. `plan-minimax-m3`: MiniMax
  only; its writers and refuter use `minimax/MiniMax-M3.1-Flash-Preview`, which Pi's catalog lacks,
  so `install.sh` adds it to the `minimax` provider in `models.json` with `pi/models-minimax.jq`
  (only when missing; other providers, keys and entries are kept).
- `bin/pi-perfil`: activates any routing profile saved in `~/.pi/gentle-ai/profiles/` (`pi-perfil
  <name>`, `pi-perfil list`), reading the connected providers from Pi's `auth.json` and warning, without
  blocking, about a profile whose provider Pi has no credentials for. `pi-perfil suggest --model
  provider/model [profile]` writes `<profile>-suggested.json` with the models of unconnected providers
  replaced by the one you pass, and writes nothing when everything is already reachable. Activation
  validates `~/.pi/gentle-ai/profiles/<name>.json`, adds or replaces it in `~/.pi/gentle-ai/profiles.json`
  (backing that file up first) and marks it active, which gentle-pi uses to route subagents.
  gentle-pi freezes the profile when a session starts: new sessions pick it up, open sessions need
  `/gentle:profiles` → `<name>` → Enter, and `/reload` does not switch it. The profile is also
  copied to `models.export.json` for `/gentle:models` → `r`.

### Tests

`tests/*.test.ts` run with Node's test runner; no dependencies beyond Node >= 22:

```bash
node --experimental-strip-types --test tests/*.test.ts
```

They cover the destructive-command matcher, the delivery commands now allowed in any session, the
environment-file rule, the heavy-work delegation, the removal of the brief gate, the migration of a
previous install, the reply-length reminder, the full-delegation guard, the profile switcher and the
installer. Node's
TypeScript stripping is experimental, so the flag is required on Node 22.

## Uninstall

```bash
pi remove git:github.com/sdiazbarraza/pi-warden-gs   # or the source you installed
rm -f <agent-dir>/APPEND_SYSTEM.md <agent-dir>/agents/gentle-ai-*.md ~/bin/pi-perfil
rm -f ~/.claude/hooks/*.mjs
rm -rf ~/.claude/hooks/lib
rm -f ~/.claude/agents/gentle-ai-*.md ~/.claude/APPEND_SYSTEM.md
```

Remove the hook entries from `~/.claude/settings.json` and the `pi-warden-gs:append-system` block
from `~/.claude/CLAUDE.md`, and restore any `*.bak-<stamp>` or `extensions-backup-<stamp>/` files you
want back.

## Excluded

`herdr-agent-state.ts` (managed by herdr) and the model assignments of agents that this package does
not define.
