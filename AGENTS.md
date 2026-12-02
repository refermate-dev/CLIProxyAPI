# AGENTS.md

Go 1.26+ proxy server providing OpenAI/Gemini/Claude/Codex compatible APIs with OAuth and round-robin load balancing.

## Repository
- GitHub: https://github.com/router-for-me/CLIProxyAPI

## Commands
```bash
gofmt -w . # Format (required after Go changes)
go build -o cli-proxy-api ./cmd/server # Build
go run ./cmd/server # Run dev server
go test ./... # Run all tests
go test -v -run TestName ./path/to/pkg # Run single test
go build -o test-output ./cmd/server && rm test-output # Verify compile (REQUIRED after changes)
```
- Common flags: `--config <path>`, `--tui`, `--standalone`, `--local-model`, `--no-browser`, `--oauth-callback-port <port>`

## Config
- Default config: `config.yaml` (template: `config.example.yaml`)
- `.env` is auto-loaded from the working directory
- Auth material defaults under `auths/`
- Storage backends: file-based default; optional Postgres/git/object store (`PGSTORE_*`, `GITSTORE_*`, `OBJECTSTORE_*`)

## Architecture
- `cmd/server/` — Server entrypoint
- `internal/api/` — Gin HTTP API (routes, middleware, modules)
- `internal/api/modules/amp/` — Amp integration (Amp-style routes + reverse proxy)
- `internal/thinking/` — Main thinking/reasoning pipeline. `ApplyThinking()` (apply.go) parses suffixes (`suffix.go`, suffix overrides body), normalizes config to canonical `ThinkingConfig` (`types.go`), normalizes and validates centrally (`validate.go`/`convert.go`), then applies provider-specific output via `ProviderApplier`. Do not break this "canonical representation → per-provider translation" architecture.
- `internal/runtime/executor/` — Per-provider runtime executors (incl. Codex WebSocket)
- `internal/translator/` — Provider protocol translators (and shared `common`)
- `internal/registry/` — Model registry + remote updater (`StartModelsUpdater`); `--local-model` disables remote updates
- `internal/store/` — Storage implementations and secret resolution
- `internal/managementasset/` — Config snapshots and management assets
- `internal/cache/` — Request signature caching
- `internal/watcher/` — Config hot-reload and watchers
- `internal/wsrelay/` — WebSocket relay sessions
- `internal/usage/` — Usage and token accounting
- `internal/home/` — CLIProxyAPIHome control plane integration (bootstrap, RESP communication, dispatch coordination)
- `internal/tui/` — Bubbletea terminal UI (`--tui`, `--standalone`)
- `sdk/cliproxy/` — Embeddable SDK entry (service/builder/watchers/pipeline)
- `test/` — Cross-module integration tests

## Code Conventions
- Keep changes small and simple (KISS)
- Comments in English only
- If editing code that already contains non-English comments, translate them to English (don’t add new non-English comments)
- For user-visible strings, keep the existing language used in that file/area
- New Markdown docs should be in English unless the file is explicitly language-specific (e.g. `README_CN.md`)
- As a rule, do not make standalone changes to `internal/translator/`. You may modify it only as part of broader changes elsewhere.
- If a task requires changing only `internal/translator/`, run `gh repo view --json viewerPermission -q .viewerPermission` to confirm you have `WRITE`, `MAINTAIN`, or `ADMIN`. If you do, you may proceed; otherwise, file a GitHub issue including the goal, rationale, and the intended implementation code, then stop further work.
- `internal/runtime/executor/` should contain executors and their unit tests only. Place any helper/supporting files under `internal/runtime/executor/helps/`.
- Do not use `github.com/tidwall/gjson`, `github.com/tidwall/sjson`, Go's standard `encoding/json`, Go's standard `encoding/base64`, or Go's standard `regexp`. Always use `github.com/MoeForge/moego/json`, `github.com/MoeForge/moego/ojson`, `github.com/MoeForge/moego/base64`, and `github.com/MoeForge/moego/regexp` for all JSON, Base64, and regular expression operations. All JSON write operations (`Set`, `SetRaw`, `Delete`, etc.) MUST be performed on `*ojson.Doc` (`ojson.NewDoc` / `ojson.NewDocString`), passing `*ojson.Doc` across mutation stages and serializing only once at the final exit (`doc.Bytes()` / `doc.String()`), rather than mutating raw `[]byte` or `string` payloads directly.
- Payload configuration MUST be the final semantic barrier before sending requests in every executor, including streaming, WebSocket, continuation, retry/fallback, image, and token-count paths where applicable. Complete all built-in payload translation, normalization, injection, and cleanup first, then evaluate and apply user payload rules exactly once to the final business payload. No subsequent logic may overwrite configured values or restore filtered fields. Only necessary transport framing, serialization, signature calculation, and read-only validation may follow without changing business payload semantics. Add regression tests when introducing or changing request-building paths to enforce this ordering.
- Follow `gofmt`; keep imports goimports-style; wrap errors with context where helpful
- Do not use `log.Fatal`/`log.Fatalf` (terminates the process); prefer returning errors and logging via logrus
- Shadowed variables: use method suffix (`errStart := server.Start()`)
- Wrap defer errors: `defer func() { if err := f.Close(); err != nil { log.Errorf(...) } }()`
- Use logrus structured logging; avoid leaking secrets/tokens in logs
- Avoid panics in HTTP handlers; prefer logged errors and meaningful HTTP status codes
- Timeouts are allowed only during credential acquisition; after an upstream connection is established, do not set timeouts for any subsequent network behavior. Intentional exceptions that must remain allowed are the Codex websocket liveness deadlines in `internal/runtime/executor/codex_websockets_executor.go`, the wsrelay session deadlines in `internal/wsrelay/session.go`, the management APICall timeout in `internal/api/handlers/management/api_tools.go`, and the `cmd/fetch_antigravity_models` utility timeouts
- Avoid wall-clock `time.Sleep` in TTL, expiration, ordering, or cache-eviction unit tests due to platform timer granularity (e.g. Windows default timer resolution of ~15.6ms) and CI jitter under load; prefer controllable clocks (`nowFunc` / mock clock), explicit timestamp manipulation, or deterministic synchronization primitives.
- Note: if modifying features that involve CLIProxyAPIHome, check if corresponding updates are needed in the CLIProxyAPIHome repository.
- Endpoints under the `/v0/management` base URL are deprecated and no longer maintained. For any feature changes, do not modify endpoints under `/v0/management` unless necessary to fix compilation errors.

## Cross-Agent Review

- Use `scripts/reviewer.sh review-files --worktree -- <paths...>` for explicit
  task-scoped diffs and `review-lines -- <file:start-end>` for exact snippets.
  Never invoke a reviewer over the whole dirty checkout.
- `scripts/reviewer.sh` runs `scripts/reviewer.mjs`, which sends only the
  requested files or line ranges to the local CLIProxyAPI (`/v1/responses` with
  `store: false`; the Gemini lane uses the Antigravity CLI with strict
  tool-denial `--settings` and blocks if `antigravity mcp list` shows any
  enabled MCP server). No lane starts MCP servers or accesses the checkout.
  Built-in provider web search is enabled by default so reviewers can verify
  version-matched official docs and official/native agent skills for external
  libraries or APIs (never third-party skills, skipped for purely internal
  logic, with search queries restricted to public package, version, API, and
  doc terms). Pass `--no-web` or `REVIEWER_WEB_SEARCH=0` when reviewing
  material that must not risk entering search queries (Codex and Claude omit
  the search tool; Gemini fails closed because Antigravity cannot disable
  built-in `search_web`). Model pins, fallbacks and overrides are in its
  header; `scripts/reviewer.sh doctor --reviewer all` checks every lane.
- For non-trivial changes, review the completed plan once before implementation
  and the complete task diff once after focused verification. In a dirty
  checkout, pass only exact task paths.
- Treat reviewer output as an isolated second opinion, not authority. Reviewers
  see only the files or lines you send (plus public web docs), not `AGENTS.md`,
  `CONTEXT.md`, `docs/adr/`, surrounding code, or user decisions from the
  current conversation. Cross-check every finding against conversation context
  and repo rules before applying it; reject and document findings that
  contradict explicit user intent or local constraints.
- Reviewer tests: `node --test scripts/reviewer.test.mjs`. Use
  `REVIEWER_DRY_RUN=1` to print what would be sent without sending it.
- `CLAUDE.md` includes this file through `@AGENTS.md`; keep that import intact.

## Agent skills

### Issue tracker

Issues are tracked in the `Refermate` Linear workspace under team `RFM`. See `docs/agents/issue-tracker.md`.

### Domain docs

This repo uses a single-context domain-doc layout. See `docs/agents/domain.md`.

## Local deployment on this Mac (branch `main`)

`~/.local/bin/cli-proxy-api` is built from this branch and run by the
LaunchAgent `com.refermate.cliproxyapi`. **Never `cp` a new build over that path.**
launchd pins the adhoc-signed binary's content hash at load; a replaced file
gets SIGKILLed on every relaunch (`OS_REASON_CODESIGNING`, exit -9) and the
whole Codex/T3 chain fails.

Deploy with `scripts/deploy-local.sh`, which signs with the Apple Development
identity, boots the agent out and back in, verifies 8317, and rolls back on
failure:

    go build -o ~/cli-proxy-api/build/cli-proxy-api-<tag> ./cmd/server
    scripts/deploy-local.sh ~/cli-proxy-api/build/cli-proxy-api-<tag>

If it ever happens anyway, rerun `scripts/deploy-local.sh` with the same build.
