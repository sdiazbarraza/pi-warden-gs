// Differential test — the Claude Code hook duplicates the Pi matching logic, and this
// test is what keeps the duplication honest: the same corpus runs through both
// implementations and both must return the same label.

import { test } from "node:test"
import assert from "node:assert/strict"

import {
  destructiveMatch as piDestructiveMatch,
  heavyMatch as piHeavyMatch,
  envPathMatch as piEnvPathMatch,
} from "../extensions/safety-guard.ts"

import {
  destructiveMatch as claudeDestructiveMatch,
  heavyMatch as claudeHeavyMatch,
  envPathMatch as claudeEnvPathMatch,
} from "../claude/hooks/safety-guard.mjs"

const CORPUS: string[] = [
  // every destructive label
  "docker rm my-container",
  "docker rm -f my-container",
  "docker container rm my-container",
  "docker volume rm data",
  "docker volume rm koru-x_dev_db_data",
  // the literal confirmation token on the same command line allows the volume removal
  "GUARD_ALLOW=volume-rm docker volume rm koru-x_dev_db_data",
  "GUARD_ALLOW=volume-rm docker volume rm data",
  "docker volume rm data GUARD_ALLOW=volume-rm",
  // the token is matched literally, never as part of a longer word
  "MY_GUARD_ALLOW=volume-rm docker volume rm data",
  "GUARD_ALLOW=volume-rm-all docker volume rm data",
  "GUARD_ALLOW=volume-rmx docker volume rm data",
  // the token relaxes no other row
  "GUARD_ALLOW=volume-rm sudo rm -rf /var/log",
  "GUARD_ALLOW=volume-rm docker container rm web",
  "GUARD_ALLOW=volume-rm docker volume prune -f",
  "docker system prune -af",
  "docker image prune -f",
  "docker builder prune -f",
  // a prune that keeps every volume no longer blocks
  "docker system prune -f",
  "docker builder prune -f --filter until=24h",
  // a prune that removes volumes keeps blocking
  "docker system prune -f --volumes",
  "docker system prune -af -v",
  "docker builder prune -v",
  "docker builder prune --volumes",
  "docker volume prune -f",
  "docker container prune -f",
  "docker image prune -af",
  "docker network prune",
  "docker compose down -v",
  "docker compose -f compose.yml down --volumes",
  "git reset --hard HEAD~1",
  "git reset --hard",
  "git push --force origin main",
  "git push --force-with-lease origin main",
  "git push --force-with-lease=main:0f1e2d3c origin main",
  "git push --force-with-lease --dry-run origin main",
  "git push --force=x origin main",
  "git push -f origin main",
  "git -C /tmp push --force",
  "git push origin --delete issue/5-a",
  "git push --mirror git@github.com:org/repo.git",
  "git -C /tmp push --delete issue/5-a",
  "git -C /tmp push --mirror",
  // a refspec destroys a remote ref without a flag
  "git push origin :issue/5-a",
  "git push origin :refs/heads/issue/5-a",
  "git push origin +0123abc:issue/5-a",
  "git push origin +main",
  "git push origin +sha:main",
  "git -C /tmp push origin :issue/5-a",
  // a normal branch push names a non-empty source side and no force prefix
  "git push origin main",
  "git push origin feature/x",
  "git push -u origin feat/29-port-and-scripts",
  "git push --follow-tags origin main",
  "git push --dry-run origin main",
  "git -C /tmp push origin main",
  "git clean -f",
  "git clean -fd",
  "sudo rm -rf /var/log",
  "sudo",
  "ls -la",
  "echo hello",
  // heavy
  "docker run --rm alpine echo hi",
  "docker build -t app .",
  "docker exec app ls",
  // a docker exec whose inner command only reads no longer blocks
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
  // every other docker exec keeps blocking
  'docker exec koru-api psql -c "DROP TABLE users"',
  "docker exec koru-api psql",
  "docker exec koru-api psql -U koru -d koru",
  'docker exec koru-api sh -c "rm -rf /data"',
  "docker exec koru-api bash",
  "docker exec koru-api npm run lint",
  "docker exec koru-redis redis-cli SET k v",
  "docker exec koru-redis redis-cli",
  "docker exec koru-api sed -i s/a/b/ /app/config.js",
  'docker exec koru-api cat /app/package.json && docker exec koru-api sh -c "rm -rf /data"',
  "docker exec koru-api cat /app/package.json && docker build -t app .",
  "docker compose up -d",
  "docker compose run app",
  // only the ephemeral compose run no longer blocks
  "docker compose -f docker-compose.yml run --rm --no-deps api npm test",
  "docker compose run --rm --no-deps api npm test",
  "docker compose run api npm test",
  "docker compose run --rm api sh",
  "docker compose run --no-deps api npm test",
  "docker compose run --rm --no-deps api true && docker compose up -d",
  "docker compose build",
  "docker compose exec app bash",
  "docker-compose up -d",
  "docker ps",
  "docker ps -a",
  "docker images",
  "./scripts/dotnet-in-docker.sh test",
  "bash scripts/dotnet-in-docker.sh build",
  "timeout 120 ./scripts/dotnet-in-docker.sh publish",
  "grep dotnet-in-docker.sh README.md",
  "cat scripts/dotnet-in-docker.sh",
  // heredocs
  "wc -l <<'EOF'\nsudo rm -rf /\nEOF",
  "grep -n docker <<'EOF'\ndocker rm -f x\nEOF",
  "bash <<'EOF'\nsudo rm -rf /\nEOF",
  "cat <<'EOF' | bash\nsudo rm -rf /\nEOF",
  // environment files
  "cat .env",
  "cat config/.env",
  "busybox cat .env",
  "git show HEAD:.env",
  "git diff -- .env",
  "cat .env.local",
  "cat .env.example.local",
  "cp .env.example .env",
  "cat .env.example",
  "cat backup.env.example",
  // quoted paths name the same file
  'cat ".env"',
  "cat '.env'",
  'cat "config/.env"',
  'cat ".env.example"',
  'cat "backup.env.example"',
  // a punctuated path names the same file
  "cat .env;",
  "(cat .env)",
  "cat .env)",
  "cat .env,",
  "('.env')",
  // the dot of a backup name is part of the name
  "cat .env.bak",
  // names that only look like an environment file
  "cat my.env",
  "cat .envrc",
  // a shell operator or a trailing slash still names the file
  "cat .env|tee",
  "cat .env&&echo",
  "cat .env>",
  "ls .env/",
  // the quotes inside a token are removed before the name is compared
  "cat .e''nv",
  'cat .e""nv',
]

type Matcher = (command: string) => string | null

function compare(label: string, pi: Matcher, claude: Matcher): void {
  const mismatches: string[] = []
  for (const command of CORPUS) {
    const expected = pi(command)
    const actual = claude(command)
    if (expected !== actual) {
      mismatches.push(`${JSON.stringify(command)}: pi=${JSON.stringify(expected)} claude=${JSON.stringify(actual)}`)
    }
  }
  assert.deepEqual(mismatches, [], `${label} differs between the Pi extension and the Claude Code hook`)
}

test("destructive commands match identically in both implementations", () => {
  compare("destructiveMatch", piDestructiveMatch, claudeDestructiveMatch)
})

test("heavy commands match identically in both implementations", () => {
  compare("heavyMatch", piHeavyMatch, claudeHeavyMatch)
})

test("environment file commands match identically in both implementations", () => {
  compare("envPathMatch", piEnvPathMatch, claudeEnvPathMatch)
})

test("the corpus covers the quoted environment file commands", () => {
  for (const command of ['cat ".env"', "cat '.env'", 'cat "config/.env"']) {
    assert.equal(piEnvPathMatch(command), ".env", command)
    assert.equal(claudeEnvPathMatch(command), ".env", command)
  }
  for (const command of ['cat ".env.example"', 'cat "backup.env.example"']) {
    assert.equal(piEnvPathMatch(command), null, command)
    assert.equal(claudeEnvPathMatch(command), null, command)
  }
})

test("both hosts name the same file behind a punctuated path", () => {
  for (const command of ["cat .env;", "(cat .env)", "cat .env)", "cat .env,", "('.env')"]) {
    assert.equal(piEnvPathMatch(command), ".env", command)
    assert.equal(claudeEnvPathMatch(command), ".env", command)
  }
  assert.equal(piEnvPathMatch("cat .env.bak"), ".env.bak")
  assert.equal(claudeEnvPathMatch("cat .env.bak"), ".env.bak")
  for (const command of ["cat my.env", "cat .envrc"]) {
    assert.equal(piEnvPathMatch(command), null, command)
    assert.equal(claudeEnvPathMatch(command), null, command)
  }
})

test("both hosts name the same file behind an operator or a trailing slash", () => {
  for (const command of ["cat .env|tee", "cat .env&&echo", "cat .env>", "ls .env/"]) {
    assert.equal(piEnvPathMatch(command), ".env", command)
    assert.equal(claudeEnvPathMatch(command), ".env", command)
  }
})

test("both hosts name the same file behind quotes inside a token", () => {
  for (const command of ["cat .e''nv", 'cat .e""nv']) {
    assert.equal(piEnvPathMatch(command), ".env", command)
    assert.equal(claudeEnvPathMatch(command), ".env", command)
  }
  for (const command of ["cat .env.example", "cat backup.env.example", "cat my.env", "cat .envrc"]) {
    assert.equal(piEnvPathMatch(command), null, command)
    assert.equal(claudeEnvPathMatch(command), null, command)
  }
})

// The four relaxations, asserted against both implementations: each allowed form passes
// and its blocked counterpart keeps its label.
test("both hosts relax the four allowed forms and block their counterparts", () => {
  // [command, destructive label, heavy label]
  const cases: Array<[string, string | null, string | null]> = [
    // docker volume rm with the literal confirmation token
    ["GUARD_ALLOW=volume-rm docker volume rm koru-x_dev_db_data", null, null],
    ["docker volume rm koru-x_dev_db_data", "docker volume rm", null],
    ["MY_GUARD_ALLOW=volume-rm docker volume rm data", "docker volume rm", null],
    ["GUARD_ALLOW=volume-rm-all docker volume rm data", "docker volume rm", null],
    // prune without volumes
    ["docker system prune -f", null, null],
    ["docker system prune -f --volumes", "docker prune", null],
    ["docker builder prune -f", null, null],
    ["docker volume prune -f", "docker prune", null],
    // read-only docker exec
    ['docker exec koru-api psql -c "SELECT 1"', null, null],
    ['docker exec koru-api psql -c "DROP TABLE users"', null, "docker exec"],
    ['docker exec koru-api sh -c "rm -rf /data"', null, "docker exec"],
    ["docker exec koru-redis redis-cli GET k", null, null],
    ["docker exec koru-api cat /app/package.json", null, null],
    // ephemeral compose run
    ["docker compose -f docker-compose.yml run --rm --no-deps api npm test", null, null],
    ["docker compose run api npm test", null, "docker compose run"],
    ["docker compose run --rm api sh", null, "docker compose run"],
    ["docker compose up -d", null, "docker compose up"],
  ]
  for (const [command, destructive, heavy] of cases) {
    assert.equal(piDestructiveMatch(command), destructive, `pi destructive: ${command}`)
    assert.equal(claudeDestructiveMatch(command), destructive, `claude destructive: ${command}`)
    assert.equal(piHeavyMatch(command), heavy, `pi heavy: ${command}`)
    assert.equal(claudeHeavyMatch(command), heavy, `claude heavy: ${command}`)
  }
})

// The lease force is allowed and the blind force stays blocked, in both implementations: the
// lease re-checks the remote before overwriting, the blind force does not.
test("both hosts allow the lease force and block the blind force", () => {
  const cases: Array<[string, string | null]> = [
    ["git push --force-with-lease origin main", null],
    ["git push --force-with-lease=main:0f1e2d3c origin main", null],
    ["git push --force-with-lease --dry-run origin main", null],
    ["git push --force origin main", "git push --force"],
    ["git push -f origin main", "git push --force"],
    ["git push --force=x origin main", "git push --force"],
  ]
  for (const [command, label] of cases) {
    assert.equal(piDestructiveMatch(command), label, `pi destructive: ${command}`)
    assert.equal(claudeDestructiveMatch(command), label, `claude destructive: ${command}`)
  }
})

test("the corpus keeps covering every destructive label", () => {
  const labels = new Set(CORPUS.map((command) => piDestructiveMatch(command)).filter(Boolean))
  for (const label of [
    "docker rm",
    "docker volume rm",
    "docker prune",
    "docker compose down -v",
    "git reset --hard",
    "git push --force",
    "git push --delete",
    "git push --mirror",
    "git push :refspec",
    "git clean -f",
    "sudo",
  ]) {
    assert.equal(labels.has(label), true, `the corpus no longer covers ${label}`)
  }
})
