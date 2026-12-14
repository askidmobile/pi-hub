<p align="center">
  <img src="docs/assets/hero.png" alt="pi-hub: the senior agent plans, cheap agents write the code" width="100%">
</p>

<p align="center">
  <b>English</b> · <a href="README.ru.md">Русский</a>
</p>

<p align="center">
  <a href="https://t.me/ArchTeamAI">Telegram channel</a> · <a href="https://x.com/askid_mobile">X (Twitter)</a>
</p>

# pi-hub

**Your senior AI agent plans. Cheap agents write the code.**

pi-hub is a daemon that lets a senior agent — Claude Code, Codex, Antigravity, ZCode or any MCP client — hand coding work to junior [Pi](https://github.com/earendil-works/pi) agents running on cheap models (DeepSeek, GLM, Kimi, local models). The senior plans and accepts the result. The juniors write code in isolated git worktrees. The senior gets back a short summary with the cost instead of the whole work log, so expensive tokens go only to design and review.

> **Status:** early, actively developed (stage 4 of 5: multi-session and remote hub). It works end to end on the author's projects; expect rough edges and breaking changes.

## Contents

- [Why: subscription limits run out on execution](#why-subscription-limits-run-out-on-execution)
- [What it gives you on a project](#what-it-gives-you-on-a-project)
- [How it works](#how-it-works)
- [Install](#install)
- [First run](#first-run)
- [Daily use](#daily-use)
- [A hub on a build-box](#a-hub-on-a-build-box)
- [Commands](#commands)
- [Configuration](#configuration)
- [Security](#security)
- [Benchmarks](#benchmarks)
- [Repository layout](#repository-layout)
- [Development](#development)
- [Documents](#documents)
- [Support the project](#support-the-project)
- [License](#license)

## Why: subscription limits run out on execution

<p align="center">
  <img src="docs/assets/economics.png" alt="Without pi-hub the premium model burns its limit on everything; with pi-hub it only plans and reviews" width="90%">
</p>

If you work in Claude Code or Codex on a subscription (Claude Pro/Max, ChatGPT Plus/Pro), you pay with a usage limit: a window of a few hours plus a weekly cap. Most of that limit is not spent on thinking. It goes on execution: reading files, making edits, running tests, reading long logs, retrying. All of it passes through the context of the most expensive model you have.

Cheap models handle execution well when someone gives them a clear task and checks the result. pi-hub splits the work that way:

| Who | Does what | Pays with |
| --- | --- | --- |
| Senior agent (your subscription) | Plans, writes the task, answers worker questions, reviews the summary and the diff, merges | Your subscription limit: a few thousand tokens per task |
| Pi worker (cheap model, pay per token) | Reads code, edits, runs tests and linters, commits to its own branch | Cents per task from an API key on the hub machine |

What this means in practice:

- **The limit lasts longer.** The senior reads a short result envelope (summary, changed files, quality verdict, cost) instead of hundreds of lines of test output. The same subscription covers more work per window and per week, and you hit "limit reached" less often.
- **You may not need the next tier.** If you upgraded only because the limit kept running out, moving execution off the subscription can let you stay on the cheaper plan or pay for one subscription instead of two.
- **Execution costs real, visible money — and little of it.** On the author's benchmark ([results](benchmarks/results/2026-11-27.md)) an average task with DeepSeek V4.1 Flash took about 38k input and 1k output tokens. At the Pi catalogue price of $0.30 / $1.20 per 1M tokens that is roughly **$0.013 per task**. The same tokens at a premium-model price of $4 / $20 per 1M ([prices](docs/research/prices.md)) would be about $0.17 — around 13× more, and on a subscription they would come out of your limit.
- **Every cent is counted.** The hub records tokens and cost for every worker step; `usage_report` shows spending by model and role for a session, project or everything, per day, week or month.

> The numbers above are an illustration from one benchmark run, not a promise. Real savings depend on your tasks, how well they are written, prompt caching and the models you choose. Prices change; pi-hub takes them from the pinned Pi catalogue and marks unknown prices instead of counting them as zero.

## What it gives you on a project

- **The senior's context stays clean.** No test logs or file dumps in the main session: longer sessions, fewer compactions, sharper planning.
- **Parallel work without conflicts.** Each task gets its own worktree and branch `pi/<task_id>`. Several workers run side by side; you merge what passed.
- **A quality gate before you look.** After a task the hub runs your tests, linter and type checker from `.pi-hub.toml` and returns PASS / FAIL / SKIPPED. Errors that already failed on the base commit are marked as such. New errors get one automatic fix round.
- **Escalation instead of manual retries.** If a model still fails after the fix round, the hub passes the task to the next model in the role's `escalate` chain.
- **Workers ask instead of guessing.** A worker can call `ask`; the question reaches the senior right away (through `wait`, a footer on any tool reply, or the Stop hook), and the answer goes back to the same worker process. Optional `clarify` mode makes the worker propose a plan first.
- **The right model for the job.** Roles (`code`, `docs`, …) map to models. An optional smart router picks the role when the senior did not.
- **Several sessions and clients on one project.** Claude Code, Codex, Antigravity and ZCode can work in the same repository at once: a shared task board, a fair queue across sessions, and `adopt` for tasks of a closed session.
- **Heavy work on another machine.** Workers, keys and builds can live on a build-box next to caches and test databases; the senior stays on your laptop and talks to it over SSH.
- **Delegation is off by default.** You turn it on per session with `/architect on`. When it is off, the hub itself rejects calls — the ban is held by the hub, not by a prompt.

## How it works

<p align="center">
  <img src="docs/assets/workflow.png" alt="Plan, delegate, isolate, check, accept" width="90%">
</p>

```mermaid
flowchart LR
  subgraph Laptop["Your machine"]
    S["Senior agent<br/>Claude Code / Codex / Antigravity / ZCode / MCP client"]
    SH["pi-hub-shim<br/>(stdio MCP pipe)"]
    S <--> SH
  end
  subgraph Hub["Hub machine (same or build-box)"]
    D["pi-hub daemon<br/>MCP facade · sessions · router<br/>quality gate · accounting · SQLite"]
    W1["Pi worker<br/>worktree pi/t_0141"]
    W2["Pi worker<br/>worktree pi/t_0142"]
    D --> W1
    D --> W2
  end
  SH <-- "unix socket 0600<br/>or ssh" --> D
  W1 -. "ask / result" .-> D
  W2 -. "ask / result" .-> D
```

1. **Plan.** In architect mode the senior breaks work into tasks and calls `start` with the task text, repository and base branch (optionally a role or model).
2. **Delegate.** The hub picks a model by role, creates a worktree and branch `pi/<task_id>`, and starts `pi --mode rpc` there with keys from the hub's `.env`.
3. **Isolate.** The worker reads, edits, runs commands and commits in its own branch. Questions come back to the senior; the worker waits without spending tokens.
4. **Check.** The hub runs tests, lint and type checks, runs one fix round on new errors and escalates if needed.
5. **Accept.** `wait` / `result` return an envelope: summary, assumptions, branch, changed files, quality verdict, tokens and cost, warnings. The senior reviews the diff and merges — or sends the task back with `send`.

The senior sees nine short MCP tools: `architect_mode`, `start`, `wait`, `status`, `result`, `cancel`, `send`, `usage_report`, `adopt`. When delegation is off, only `architect_mode` is shown.

## Install

You need Node.js ≥ 24, pnpm, git and [Pi](https://github.com/earendil-works/pi) 1.x (`pi --version`). The hub is tested with 1.6.1; with another 1.x it works and `pi-hub doctor` shows a warning.

```bash
git clone https://github.com/askidmobile/pi-hub.git && cd pi-hub
pnpm install
pnpm build
pnpm run link:bins   # pi-hub and pi-hub-shim wrappers in ~/.local/bin (or: npm run link:bins)
```

## First run

```bash
pi-hub init
```

`init` asks for a provider, a default model (`<provider>/<model id>`, as in the Pi catalogue), the provider key and the allowed repositories, then:

- creates `~/.pi-hub/`: `config.yaml`, `.env` with mode 0600, and `pi-agent/` — a separate Pi configuration for workers (your personal `~/.pi/agent` is not touched);
- never overwrites anything: a second run keeps the config and `.env`, only adding a missing key;
- installs the Claude Code plugin from this repository (`claude plugin marketplace add …`, `claude plugin install pi-hub@pi-hub-local --scope user`); if `claude` is not in PATH it prints these commands;
- asks about the smart router. System One picks a task role when the senior did not; the default preset is 9router, and you put `NINEROUTER_API_KEY` into `~/.pi-hub/.env` yourself. Details: [ADR-0008](docs/adr/0008-smart-router-setup.md);
- if Codex is installed, sets up the `~/.codex/pi-hub.config.toml` profile and the architect skill. Only the block between `# >>> pi-hub` / `# <<< pi-hub` is changed, with a `.bak` copy first. Skip with `--no-codex`;
- if ZCode (`zcode` or ZCode.app) is installed, builds the plugin into `~/.pi-hub/plugins/zcode` with absolute paths to `node` and the shim, installs it from a local marketplace and turns it on for the app (`~/.zcode/cli/config.json`, `.bak` first). Skip with `--no-zcode`;
- if Antigravity (`agy`) is installed, builds the plugin into `~/.pi-hub/plugins/antigravity`, installs it with `agy plugin install` and allows the pi-hub tools (`mcp(pi-hub_pi-hub/*)` in `~/.gemini/antigravity-cli/settings.json`, `.bak` first). Skip with `--no-antigravity`;
- finishes with `pi-hub doctor`.

Non-interactive, for example on a build server:

```bash
DEEPSEEK_API_KEY=… pi-hub init --yes --model deepseek/deepseek-flash --repo ~/Projects/app
```

The key is read from the provider's environment variable, not from arguments, so it does not end up in shell history.

## Daily use

**Connect a project** — run `pi-hub repo add` in its folder, or ask the agent "connect this project to pi-hub" (`/connect`): the agent runs the same command and the client asks for your permission.

**Claude Code** — open it in an allowed repository and turn on architect mode with `/architect on`. You do not start the daemon yourself: the shim starts it and leaves it running after Claude Code closes.

**Codex** — run `codex --profile pi-hub` in an allowed repository. On the first start, trust the pi-hub hook (`/hooks`); `pi-hub doctor` shows whether it is trusted. Architect mode is off on connect; turn it on with `/architect on` or by asking "turn on architect mode". Details: [plugins/codex/README.md](plugins/codex/README.md).

**ZCode** — `zcode` or ZCode.app in an allowed repository, then `/architect on`. Tool calls need no confirmation. Details: [plugins/zcode/README.md](plugins/zcode/README.md).

**Antigravity** — `agy`, Antigravity.app or Antigravity IDE, then `/architect on`. The server starts outside the project, so the senior passes `repo` to `start` and `status` (the rule of the plugin tells it to). Details: [plugins/antigravity/README.md](plugins/antigravity/README.md).

Then talk to the senior as usual — "add pagination to the orders API and cover it with tests". In architect mode it plans, delegates to workers, reviews what comes back and merges.

Useful in every client: `/workers` (this session's workers and their questions), `/workers adopt <id>` (take over a task of a closed session), `/workers doctor`, and the `usage_report` tool for spending.

## A hub on a build-box

Workers, keys and checks can live on another machine while the senior stays on your laptop.

1. On the build-box: install as above, run `pi-hub init` with the provider key and clones of your repositories in `allowed_repos`. The clones need the same `origin` as on the laptop and permission to `git push`.
2. On the laptop: SSH key login without a password (`ssh host true` passes without prompts), then:

```bash
pi-hub init --remote user@build-box
```

If Node on the build-box comes from nvm, a non-interactive ssh does not see `pi-hub-shim`; pass the full path (`which pi-hub-shim` on the build-box):

```bash
pi-hub init --remote user@build-box --remote-command /home/user/.nvm/versions/node/v24.11.0/bin/pi-hub-shim
```

Quote a path with spaces in single quotes inside the value. `init --remote` writes `~/.pi-hub/shim.json`, installs the plugins and checks ssh, the protocol version and `pi-hub doctor` on the build-box with the same command the shim uses.

How it works: the shim runs `ssh host pi-hub-shim --relay`, and the hub finds the clone by the project's `origin`. A task starts from a commit that already exists in `origin` — an unpushed branch is refused with "push the branch". The finished branch `pi/<id>` is pushed to `origin`, the result gets `pushed_to`, and the senior picks it up with `git fetch`. `pi-hub doctor` and `pi-hub status` on the laptop talk to the build-box. Details: [ADR-0014](docs/adr/0014-multisession-remote-hub.md).

## Commands

| Command | What it does |
| --- | --- |
| `pi-hub init` | First-time setup of `~/.pi-hub` and the plugins; `--remote host` for a hub on a build-box |
| `pi-hub repo add [path]` | Connects a project (current folder by default): adds the git root to `allowed_repos`. The daemon picks it up without a restart; `pi-hub repo` lists them |
| `pi-hub doctor` | Checks config, key, Pi version, worker extension, role and escalation models, prices, smart router, Codex, ZCode, Antigravity, Stop hook, git, shim, daemon (on the build-box after `init --remote`) |
| `pi-hub status` | Tasks of all sessions (read only); "↑" next to a model means escalation; queued tasks show why they wait |
| `pi-hub router status\|test\|off` | Smart router: settings, a test question, turning it off |
| `pi-hub serve` | The daemon in the foreground (normally the shim starts it) |

In every client: `/architect on|off`, `/workers`, `/workers adopt <id>`, `/workers doctor`, `/connect`.

## Configuration

Roles, escalation chains, limits and transport live in `~/.pi-hub/config.yaml`; see [config/hub.example.yaml](config/hub.example.yaml). A short example:

```yaml
roles:
  code:
    model: deepseek/deepseek-flash
    description: writing or changing code and its tests
    escalate: [deepseek/deepseek-v4-pro]
  docs:
    model: deepseek/deepseek-flash
    description: "documentation only: README and docs, no code"
default_role: code
limits:
  max_workers_hub: 4
  max_workers_project: 2
  max_workers_session: 2
```

Quality commands for a project go into `.pi-hub.toml` in its root ([example](config/pi-hub.project.example.toml)):

```toml
setup = "pnpm install --frozen-lockfile"   # runs in a fresh worktree before the worker starts

[quality]
test = "pnpm test"
lint = "pnpm lint"
typecheck = "pnpm typecheck"
timeout_minutes = 15
```

Task worktrees live in the project itself, in `.pi-hub/worktrees/<task_id>`. The hub adds `/.pi-hub/` to `.git/info/exclude` (a local ignore file, nothing to commit), so `git status` stays clean; if `.gitignore` already ignores `.pi-hub/`, nothing is written. To clean up, run `git worktree remove <path>`, or delete `.pi-hub/worktrees` and run `git worktree prune`. Tools that do not read git ignores (biome without `vcs.useIgnoreFile`, vitest with default globs) will see these copies: exclude `.pi-hub` in their config. Details: [ADR-0016](docs/adr/0016-worktrees-in-repo.md).

The daemon reads the hub config at start: after a change restart it (`pkill -f 'pi-hub serve'`, the shim will start a new one).

## Security

- **Delegation is off by default** and turned on per session; when it is off, the hub rejects calls.
- **Provider keys live only in the hub machine's `.env`** (mode 0600) — never in the database, plugins, logs or git.
- **The hub does not listen on the open internet.** Locally it uses a unix socket with mode 0600; remotely, an SSH tunnel or VPN.
- **Plugins, shim and hooks are thin** (no keys, no business logic). Hooks answer in under 100 ms and never block the senior on failure.
- **pi-hub is not an OS sandbox.** Workers run real commands in their worktree. Isolate the hub with an OS user, container or VM if you need stronger guarantees.

## Benchmarks

Reference tasks in [benchmarks/tasks](benchmarks/tasks/README.md) compare models on the same work (bugfix, tests, refactor, a question, docs, types). Run them with `npm run bench`; results go to `benchmarks/results/`. In the [2026-11-27 run](benchmarks/results/2026-11-27.md) three cheap models passed 12 of 12 runs on the first try.

## Repository layout

```
packages/
  protocol/      shared types: protocol version, statuses, envelope, tool schemas
  hub/           daemon: facade, sessions, pi-rpc, workspaces, quality, router, accounting, storage
  shim/          stdio MCP ↔ hub
  pi-extension/  Pi worker extension: ask, report_assumption
  fake-worker/   fake worker with scenarios for tests without model spend
plugins/
  claude-code/   plugin: MCP server, hooks, /architect, /workers, skill
  codex/         architect profile, hooks, prompts, skill
apps/panel/      web panel (later stage)
config/          example configs: hub, roles, prices, project
benchmarks/      reference tasks and run results
docs/            spec, brief, architecture, ADRs, specs/, plans/
```

## Development

```bash
pnpm install
pnpm build       # tsc -b across packages
pnpm test        # vitest
pnpm lint        # biome check
pnpm typecheck
```

Agent instructions: [AGENTS.md](AGENTS.md). Stack: TypeScript (ESM, strict), Node.js ≥ 24, pnpm workspaces, `@modelcontextprotocol/sdk`, SQLite (`node:sqlite`, WAL), zod, vitest, biome. Project documentation is in Russian; code and comments are in English.

## Documents

- [Specification](docs/spec/pi-hub-spec.md)
- [Brief](docs/brief/PROJECT-BRIEF.md) · [decisions](docs/brief/decisions.md) · [open questions](docs/brief/open-questions.md)
- [Architecture](docs/architecture/overview.md) · [stack](docs/architecture/stack.md) · [task lifecycle](docs/architecture/task-lifecycle.md) · [ADRs](docs/adr/)

## Support the project

If pi-hub saves you time or subscription money, you can support its development with a donation in USDT (TON network) or Bitcoin. Scan the QR code in your wallet or copy the address.

A donation is a voluntary gift to the project, not an investment: it gives no share and no other rights.

<table>
  <tr>
    <th>USDT · TON</th>
    <th>Bitcoin</th>
  </tr>
  <tr>
    <td align="center"><img src="docs/assets/donate-ton-usdt-qr.svg" alt="QR code of the USDT wallet address on the TON network" width="180"></td>
    <td align="center"><img src="docs/assets/donate-btc-qr.svg" alt="QR code of the Bitcoin wallet address" width="180"></td>
  </tr>
  <tr>
    <td><code>UQB6bPPGX-1SKNzYlnYt1eif5TEZo_sM1WzBfaOh6tf8rxC_</code></td>
    <td><code>bc1qf0ln30007v4em5dufhpjaftatskeuz33drt0nt</code></td>
  </tr>
</table>

> **USDT on TON only**, from 0.005 USDT. TON coins, other tokens and transfers from other networks (TRC-20, ERC-20 and so on) sent to this address will not be credited. The Bitcoin address takes BTC on the Bitcoin network only.

Stars, issues and a word to a colleague help too.

## License

[Apache License 2.0](LICENSE). You may use, change and distribute pi-hub, including in commercial products, as long as you keep the license and the [NOTICE](NOTICE) file with the author's copyright.
