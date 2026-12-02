// Tests for scripts/reviewer.mjs: what leaves the checkout, and what counts
// as a completed review. Uses a temporary git repository and a recording
// stub instead of CLIProxyAPI.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import {
  ANTIGRAVITY_SETTINGS,
  complete,
  FAMILIES,
  filesMaterial,
  instructionsFor,
  lanes,
  linesMaterial,
  main,
  MAX_ARGV_PROMPT_BYTES,
  parseArgs,
  parseResponse,
  pickNewestForFamily,
  ReviewerError,
  webSearchEnabled,
} from "./reviewer.mjs";

let repo;
let outside;
const git = (...args) =>
  execFileSync("git", args, { cwd: repo, stdio: "pipe" });

before(() => {
  repo = mkdtempSync(join(tmpdir(), "reviewer-test-"));
  outside = mkdtempSync(join(tmpdir(), "reviewer-outside-"));
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  writeFileSync(join(repo, ".gitignore"), ".env\n");
  writeFileSync(join(repo, "config.json"), '{"root":1}\n');
  mkdirSync(join(repo, "sub"));
  writeFileSync(join(repo, "sub", "config.json"), '{"nested":1}\n');
  git("add", ".");
  git("commit", "-qm", "base");
  writeFileSync(join(repo, ".env"), "SECRET=leaked\n");
  writeFileSync(join(outside, "private.txt"), "PRIVATE TARGET\n");
  symlinkSync(join(outside, "private.txt"), join(repo, "link.txt"));
  writeFileSync(join(repo, "sub", "config.json"), '{"nested":2}\n');
  writeFileSync(join(repo, "plan.md"), "line one\nline two\n");
  writeFileSync(join(repo, "star*.txt"), "LITERAL\n");
  writeFileSync(join(repo, "starboard.txt"), "OTHER FILE\n");
});

after(() => {
  rmSync(repo, { force: true, recursive: true });
  rmSync(outside, { force: true, recursive: true });
});

void describe("filesMaterial", () => {
  void it("never reads an ignored file, even when named", () => {
    for (const mode of ["worktree", "uncommitted"]) {
      const material = filesMaterial({ mode, paths: [".env"] }, repo);
      assert.doesNotMatch(material, /SECRET/);
    }
  });

  void it("sends a symlink as its link text, not its target", () => {
    const material = filesMaterial(
      { mode: "worktree", paths: ["link.txt"] },
      repo,
    );
    assert.doesNotMatch(material, /PRIVATE TARGET/);
    assert.match(material, /symlink to/);
  });

  void it("resolves paths from a subdirectory to the right file", () => {
    git("add", "sub/config.json");
    const material = filesMaterial(
      { mode: "cached", paths: ["config.json"] },
      join(repo, "sub"),
    );
    assert.match(material, /"nested":2/);
    assert.doesNotMatch(material, /"root":1/);
    git("reset", "-q", "sub/config.json");
  });
});

void describe("linesMaterial", () => {
  void it("refuses an empty or out-of-range selection", () => {
    assert.throws(
      () => linesMaterial({ paths: ["plan.md:5-9"] }, repo),
      ReviewerError,
    );
    assert.throws(
      () => linesMaterial({ paths: ["plan.md:0-1"] }, repo),
      ReviewerError,
    );
    assert.throws(
      () => linesMaterial({ paths: ["plan.md:2-1"] }, repo),
      ReviewerError,
    );
  });

  void it("refuses a symlink", () => {
    assert.throws(
      () => linesMaterial({ paths: ["link.txt:1-1"] }, repo),
      ReviewerError,
    );
  });

  void it("numbers the requested lines", () => {
    assert.match(
      linesMaterial({ paths: ["plan.md:2-2"] }, repo),
      /\s2 {2}line two/,
    );
  });
});

void describe("lanes", () => {
  void it("defaults effort to high and refuses lower effort", () => {
    assert.equal(lanes({ CODEX_REVIEWER_EFFORT: "" }).codex.effort, "high");
    assert.throws(() => lanes({ CODEX_REVIEWER_EFFORT: "low" }), ReviewerError);
  });

  void it("configures the Gemini lane with Antigravity transport", () => {
    assert.deepEqual(lanes({}).gemini, {
      effort: "high",
      fallback: "neon",
      model: "carbon",
      transport: "antigravity",
    });
    assert.equal(
      lanes({ GEMINI_REVIEWER_EFFORT: "medium" }).gemini.effort,
      "medium",
    );
    assert.equal(lanes({ GEMINI_REVIEWER_EFFORT: "low" }).gemini.effort, "low");
    assert.equal(
      lanes({ GEMINI_REVIEWER_MODEL: " custom-gemini " }).gemini.model,
      "custom-gemini",
    );
    assert.equal(
      lanes({ GEMINI_REVIEWER_MODEL_FALLBACK: "none" }).gemini.fallback,
      "",
    );
    assert.throws(
      () => lanes({ GEMINI_REVIEWER_EFFORT: "xhigh" }),
      ReviewerError,
    );
    assert.throws(
      () => lanes({ GEMINI_REVIEWER_EFFORT: "max" }),
      ReviewerError,
    );
  });

  void it("defaults all three Frontier Lab lanes to dynamic latest families and supports 'none' fallback opt-out", () => {
    const all = lanes({});
    assert.deepEqual(
      Object.fromEntries(
        Object.entries(all).map(([name, lane]) => [
          name,
          [lane.model, lane.fallback],
        ]),
      ),
      {
        claude: ["fable", "opus"],
        codex: ["astra", "sol"],
        gemini: ["carbon", "neon"],
      },
    );
    assert.equal(
      lanes({ CODEX_REVIEWER_MODEL_FALLBACK: " gpt-6.3-sol " }).codex.fallback,
      "gpt-6.3-sol",
    );
    assert.equal(
      lanes({ CODEX_REVIEWER_MODEL_FALLBACK: "none" }).codex.fallback,
      "",
    );
    assert.equal(
      lanes({ CLAUDE_REVIEWER_MODEL_FALLBACK: " NONE " }).claude.fallback,
      "",
    );
  });
});

const NO_MCP = "NAME      TYPE   STATUS   COMMAND/URL\n";

const completedResponse = (text, extraOutput = []) => ({
  output: [
    ...extraOutput,
    {
      content: [{ text, type: "output_text" }],
      role: "assistant",
      type: "message",
    },
  ],
  status: "completed",
});

const sseEvent = (type, payload) =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`;

void describe("complete", () => {
  const env = {
    CLIPROXY_API_KEY: "sk-test-key",
    CLIPROXY_BASE_URL: "http://stub",
  };
  const lane = {
    effort: "high",
    fallback: "fallback-model",
    model: "primary-model",
  };
  const reply = (status, json) => ({
    ok: status < 400,
    status,
    text: async () => JSON.stringify(json),
  });

  void it("treats an incomplete response as incomplete and tries the fallback", async () => {
    const calls = [];
    const fetchImpl = async (_url, init) => {
      calls.push(JSON.parse(init.body).model);
      if (calls.length === 1) {
        return reply(200, {
          incomplete_details: { reason: "max_output_tokens" },
          output: [
            {
              content: [{ text: "partial", type: "output_text" }],
              role: "assistant",
              type: "message",
            },
          ],
          status: "incomplete",
        });
      }
      return reply(200, completedResponse("done"));
    };
    const result = await complete(lane, "x", { env, fetchImpl });
    assert.deepEqual(calls, ["primary-model", "fallback-model"]);
    assert.equal(result.model, "fallback-model");
    assert.equal(result.text, "done");
  });

  void it("posts to /v1/responses with store:false, reasoning.effort, web_search, and parses streamed output", async () => {
    let requestUrl;
    let request;
    const fetchImpl = async (url, init) => {
      requestUrl = String(url);
      request = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        text: async () =>
          "retry: 1000\nid: 1\n" +
          ": keep-alive\n\n" +
          sseEvent("response.output_item.done", {
            item: {
              action: { query: "sdk docs", type: "search" },
              id: "ws_1",
              status: "completed",
              type: "web_search_call",
            },
            output_index: 0,
          }) +
          sseEvent("response.output_item.added", {
            item: {
              id: "msg_1",
              phase: "final_answer",
              role: "assistant",
              type: "message",
            },
            output_index: 1,
          }) +
          sseEvent("response.output_text.delta", {
            delta: "No ",
            item_id: "msg_1",
            output_index: 1,
          }) +
          sseEvent("response.output_text.delta", {
            delta: "defects.",
            item_id: "msg_1",
            output_index: 1,
          }) +
          sseEvent("response.completed", {
            response: completedResponse("No defects.", [
              { id: "ws_1", status: "completed", type: "web_search_call" },
            ]),
          }),
      };
    };
    const result = await complete(lane, "x", { env, fetchImpl });
    assert.equal(requestUrl, "http://stub/v1/responses");
    assert.equal(request.stream, true);
    assert.equal(request.store, false);
    assert.deepEqual(request.reasoning, { effort: "high" });
    assert.deepEqual(request.tools, [{ type: "web_search" }]);
    assert.equal(request.instructions, undefined);
    assert.match(request.input, /official\/native agent skills/u);
    assert.match(request.input, /\n\nx$/u);
    assert.equal(result.text, "No defects.");
    assert.equal(result.model, "primary-model");
  });

  void it("omits tools when webSearch is disabled on proxy lanes", async () => {
    let request;
    const fetchImpl = async (_url, init) => {
      request = JSON.parse(init.body);
      return reply(200, completedResponse("done"));
    };
    await complete(lane, "x", { env, fetchImpl, webSearch: false });
    assert.equal(request.tools, undefined);
    assert.equal(request.store, false);
    assert.equal(request.instructions, undefined);
    assert.match(request.input, /Do not use web search or external tools/u);

    request = undefined;
    await complete(lane, "x", {
      env: { ...env, REVIEWER_WEB_SEARCH: "0" },
      fetchImpl,
      webSearch: true,
    });
    assert.equal(request.tools, undefined);
    assert.match(request.input, /Do not use web search or external tools/u);
  });

  void it("treats a streamed answer without a terminal event as incomplete", async () => {
    const calls = [];
    const fetchImpl = async (_url, init) => {
      calls.push(JSON.parse(init.body).model);
      return {
        ok: true,
        status: 200,
        text: async () =>
          sseEvent("response.output_item.added", {
            item: { id: "msg_1", role: "assistant", type: "message" },
            output_index: 0,
          }) +
          sseEvent("response.output_text.delta", {
            delta: "partial",
            item_id: "msg_1",
            output_index: 0,
          }),
      };
    };
    await assert.rejects(complete(lane, "x", { env, fetchImpl }));
    assert.deepEqual(calls, ["primary-model", "fallback-model"]);
  });

  void it("treats commentary-only output, paused searches, and end_turn:false turns as incomplete and tries fallback", async () => {
    const pausedClaudeTurn = {
      end_turn: false,
      output: [
        { id: "ws_1", status: "completed", type: "web_search_call" },
        {
          content: [{ text: "I will check the docs.", type: "output_text" }],
          role: "assistant",
          type: "message",
        },
      ],
      status: "completed",
    };
    for (const badBody of [
      JSON.stringify({
        output: [
          {
            content: [
              { text: "I will check the SDK docs.", type: "output_text" },
            ],
            phase: "commentary",
            role: "assistant",
            type: "message",
          },
        ],
        status: "completed",
      }),
      JSON.stringify({
        output: [
          { id: "ws_1", status: "in_progress", type: "web_search_call" },
        ],
        status: "completed",
      }),
      JSON.stringify(pausedClaudeTurn),
      sseEvent("response.completed", { response: pausedClaudeTurn }),
    ]) {
      const calls = [];
      const fetchImpl = async (_url, init) => {
        calls.push(JSON.parse(init.body).model);
        return calls.length === 1
          ? { ok: true, status: 200, text: async () => badBody }
          : reply(200, completedResponse("real review"));
      };
      const result = await complete(lane, "x", { env, fetchImpl });
      assert.deepEqual(calls, ["primary-model", "fallback-model"]);
      assert.equal(result.text, "real review");
    }
  });

  void it("uses the direct Antigravity CLI with strict tool-lockdown settings for the Gemini lane", async () => {
    let call;
    const result = await complete(
      {
        effort: "high",
        model: "gemini-4-neon",
        transport: "antigravity",
      },
      "x",
      {
        env: { ...env, GEMINI_REVIEWER_COMMAND: "antigravity-test" },
        execFileImpl: async (command, args, options) => {
          if (args[0] === "mcp") return { stdout: NO_MCP, stderr: "" };
          call = { command, args, options };
          return {
            stdout: JSON.stringify({ status: "SUCCESS", response: "done" }),
            stderr: "",
          };
        },
      },
    );
    assert.equal(result.text, "done");
    assert.equal(call.command, "antigravity-test");
    assert.ok(call.args.includes("--sandbox"));
    const settingsArg = call.args[call.args.indexOf("--settings") + 1];
    assert.equal(settingsArg, ANTIGRAVITY_SETTINGS);
    const parsedSettings = JSON.parse(settingsArg);
    assert.equal(parsedSettings.allowNonWorkspaceAccess, false);
    assert.equal(parsedSettings.toolPermission, "strict");
    assert.deepEqual([...(parsedSettings.permissions?.deny ?? [])].sort(), [
      "command(*)",
      "execute_url(*)",
      "mcp(*)",
      "read_file(*)",
      "read_url(*)",
      "write_file(*)",
    ]);
    assert.ok(call.args.includes("--model"));
    assert.ok(call.args.includes("gemini-4-neon"));
    assert.ok(call.args.includes("--effort"));
    assert.ok(call.args.includes("high"));
    assert.deepEqual(
      call.args.slice(
        call.args.indexOf("--print-timeout"),
        call.args.indexOf("--print-timeout") + 2,
      ),
      ["--print-timeout", "0s"],
    );
    assert.equal(call.options.killSignal, "SIGKILL");
    assert.match(call.options.cwd, /reviewer-/u);
  });

  void it("fails closed on Gemini when webSearch is disabled without invoking Antigravity or Neon fallback", async () => {
    await assert.rejects(
      complete(lanes({}).gemini, "x", {
        env,
        execFileImpl: async () => assert.fail("Antigravity must not run"),
        webSearch: false,
      }),
      /cannot enforce --no-web/u,
    );
    await assert.rejects(
      complete(lanes({}).gemini, "x", {
        allowNoWeb: true,
        env: { ...env, REVIEWER_WEB_SEARCH: "0" },
        execFileImpl: async () => assert.fail("Antigravity must not run"),
        webSearch: true,
      }),
      /cannot enforce --no-web/u,
    );
    await assert.rejects(
      main(
        [
          "review-lines",
          "--reviewer",
          "gemini",
          "--no-web",
          "--",
          "plan.md:1-1",
        ],
        { ...env, REVIEWER_DRY_RUN: "1" },
        {
          execFileImpl: async () => assert.fail("Antigravity must not run"),
        },
      ),
      /cannot enforce --no-web/u,
    );
    await assert.rejects(
      main(
        ["review-lines", "--reviewer", "gemini", "--", "plan.md:1-1"],
        { ...env, REVIEWER_WEB_SEARCH: "0" },
        {
          execFileImpl: async () => assert.fail("Antigravity must not run"),
        },
      ),
      /cannot enforce --no-web/u,
    );
  });

  void it("refuses the Gemini lane while Antigravity has MCP servers enabled", async () => {
    const calls = [];
    await assert.rejects(
      complete(lanes({}).gemini, "x", {
        env,
        fetchImpl: async () => assert.fail("no HTTP request"),
        execFileImpl: async (_command, args) => {
          calls.push(args[0]);
          return {
            stdout: `${NO_MCP}mercury   stdio  enabled  pnpm dlx mcp-remote\nother   http   disabled  https://x\n`,
            stderr: "",
          };
        },
      }),
      /would start MCP servers \(mercury\)/u,
    );
    assert.deepEqual(calls, ["mcp"]);
  });

  void it("refuses the Gemini lane when the MCP list can't be read", async () => {
    for (const stdout of [
      "",
      "mercury   stdio  enabled  x\n",
      `${NO_MCP}mercury   stdio  paused  x\n`,
    ]) {
      const calls = [];
      await assert.rejects(
        complete(lanes({}).gemini, "x", {
          env,
          execFileImpl: async (_command, args) => {
            calls.push(args[0]);
            return { stdout, stderr: "" };
          },
        }),
        /could not confirm/u,
      );
      assert.deepEqual(calls, ["mcp"]);
    }
  });

  void it("tries Gemini Carbon then Neon fallback once on error or timeout without repeating the prompt", async () => {
    for (const outcome of [
      () => {
        const error = new Error(
          "Command failed: antigravity --print=SENTINEL-PROMPT",
        );
        error.code = 3;
        error.stderr =
          'AGY_ERROR: {"short_error":"bad input SENTINEL-PROMPT","status":"RESOURCE_EXHAUSTED"}';
        throw error;
      },
      () => {
        const error = new Error(
          "Command failed: antigravity --print=SENTINEL-PROMPT",
        );
        error.killed = true;
        error.code = "ETIMEDOUT";
        throw error;
      },
      () => ({ stdout: "not json", stderr: "" }),
      () => ({ stdout: JSON.stringify({ status: "SUCCESS", response: " " }) }),
    ]) {
      for (const [laneEnv, expected] of [
        [{}, ["gemini-4-carbon", "gemini-4-neon"]],
        [{ GEMINI_REVIEWER_MODEL_FALLBACK: "none" }, ["gemini-4-carbon"]],
        [
          { GEMINI_REVIEWER_MODEL_FALLBACK: "gemini-4-other" },
          ["gemini-4-carbon", "gemini-4-other"],
        ],
      ]) {
        const models = [];
        await assert.rejects(
          complete(lanes(laneEnv).gemini, "SENTINEL-PROMPT", {
            env,
            fetchImpl: async () => assert.fail("no HTTP request"),
            execFileImpl: async (_command, args) => {
              if (args[0] === "mcp") return { stdout: NO_MCP, stderr: "" };
              if (args[0] === "models")
                return {
                  stdout:
                    "gemini-4-carbon-high   Gemini 4 Carbon (High)\n" +
                    "gemini-4-neon-high     Gemini 4 Neon (High)\n",
                  stderr: "",
                };
              models.push(args[args.indexOf("--model") + 1]);
              return outcome();
            },
          }),
          (error) => {
            assert.ok(error instanceof ReviewerError);
            assert.doesNotMatch(error.message, /SENTINEL|--print/u);
            return true;
          },
        );
        assert.deepEqual(models, expected);
      }
    }
  });

  void it("falls back to Gemini Neon when Carbon times out", async () => {
    const models = [];
    const result = await complete(lanes({}).gemini, "x", {
      env: { ...env, GEMINI_REVIEWER_COMMAND: "antigravity-test" },
      execFileImpl: async (_command, args) => {
        if (args[0] === "mcp") return { stdout: NO_MCP, stderr: "" };
        if (args[0] === "models")
          return {
            stdout:
              "gemini-4-carbon-high   Gemini 4 Carbon (High)\n" +
              "gemini-4-neon-high     Gemini 4 Neon (High)\n",
            stderr: "",
          };
        const model = args[args.indexOf("--model") + 1];
        models.push(model);
        if (model === "gemini-4-carbon") {
          const error = new Error("timed out");
          error.killed = true;
          error.code = "ETIMEDOUT";
          throw error;
        }
        return {
          stdout: JSON.stringify({
            status: "SUCCESS",
            response: "ok from neon",
          }),
          stderr: "",
        };
      },
    });
    assert.deepEqual(models, ["gemini-4-carbon", "gemini-4-neon"]);
    assert.equal(result.model, "gemini-4-neon");
    assert.equal(result.text, "ok from neon");
  });

  void it("refuses a Gemini prompt over the argument size limit", async () => {
    await assert.rejects(
      complete(lanes({}).gemini, "x".repeat(MAX_ARGV_PROMPT_BYTES), {
        env,
        execFileImpl: async () => assert.fail("no CLI call"),
      }),
      /byte limit/u,
    );
  });

  void it("makes exactly one request when the model fails", async () => {
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      return reply(500, { error: { message: "unavailable" } });
    };
    await assert.rejects(
      complete(
        {
          effort: "high",
          model: "gemini-4-neon",
          parameter: "thought_level",
        },
        "x",
        { env, fetchImpl },
      ),
      ReviewerError,
    );
    assert.equal(calls, 1);
  });

  void it("sends reasoning.effort on /v1/responses for proxy lanes", async () => {
    let request;
    const fetchImpl = async (_url, init) => {
      request = JSON.parse(init.body);
      return reply(200, completedResponse("done"));
    };
    await complete(
      {
        effort: "xhigh",
        model: "gpt-6.2-astra",
      },
      "x",
      { env, fetchImpl },
    );
    assert.deepEqual(request.reasoning, { effort: "xhigh" });
    assert.equal(request.reasoning_effort, undefined);
    assert.equal(request.thought_level, undefined);
  });

  void it("blocks on a timeout without trying the fallback", async () => {
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      const error = new Error("timed out");
      error.name = "TimeoutError";
      throw error;
    };
    await assert.rejects(
      complete(lane, "x", { env, fetchImpl }),
      ReviewerError,
    );
    assert.equal(calls, 1);
  });

  void it("lists all three lanes in doctor output and omits web_search tools", async () => {
    const output = [];
    const doctorRequests = [];
    const originalWrite = process.stdout.write;
    process.stdout.write = (chunk) => {
      output.push(String(chunk));
      return true;
    };
    try {
      await main(
        ["doctor", "--reviewer", "all"],
        { ...env },
        {
          fetchImpl: async (url, init) => {
            if (String(url).endsWith("/v1/models")) {
              return {
                ok: true,
                status: 200,
                json: async () => ({
                  data: [
                    { id: "gpt-6.2-astra" },
                    { id: "gpt-6.2-sol" },
                    { id: "claude-fable-5-2" },
                    { id: "claude-opus-5-5" },
                  ],
                }),
              };
            }
            doctorRequests.push(JSON.parse(init.body));
            return reply(200, completedResponse("ok"));
          },
          execFileImpl: async (_command, args) => {
            if (args[0] === "mcp") return { stdout: NO_MCP, stderr: "" };
            if (args[0] === "models")
              return {
                stdout:
                  "  gemini-4-carbon-high  Gemini 4 Carbon (High)\n" +
                  "  gemini-4-neon-high    Gemini 4 Neon (High)\n",
                stderr: "",
              };
            return {
              stdout: JSON.stringify({ status: "SUCCESS", response: "ok" }),
              stderr: "",
            };
          },
        },
      );
    } finally {
      process.stdout.write = originalWrite;
    }
    const text = output.join("");
    assert.equal(doctorRequests.length, 2);
    assert.ok(doctorRequests.every((req) => req.tools === undefined));
    assert.ok(doctorRequests.every((req) => req.store === false));
    assert.ok(doctorRequests.every((req) => req.instructions === undefined));
    assert.ok(
      doctorRequests.every((req) => /^Health check\./u.test(req.input)),
    );
    assert.match(
      text,
      /codex: gpt-6\.2-astra \(fallback gpt-6\.2-sol\), effort high: ok/,
    );
    assert.match(
      text,
      /claude: claude-fable-5-2 \(fallback claude-opus-5-5\), effort high: ok/,
    );
    assert.match(
      text,
      /gemini: gemini-4-carbon \(fallback gemini-4-neon\), effort high: ok/,
    );
  });

  void it("never prints the API key from an error body", async () => {
    const written = [];
    const original = process.stderr.write.bind(process.stderr);
    process.stderr.write = (chunk) => {
      written.push(String(chunk));
      return true;
    };
    try {
      const fetchImpl = async () =>
        reply(401, { error: { message: "bad key sk-test-key" } });
      await assert.rejects(complete(lane, "x", { env, fetchImpl }), (error) => {
        assert.ok(error instanceof ReviewerError);
        assert.match(error.message, /HTTP 401/);
        assert.doesNotMatch(error.message, /sk-test-key|bad key/);
        return true;
      });
    } finally {
      process.stderr.write = original;
    }
    assert.ok(written.every((line) => !line.includes("sk-test-key")));
  });
});

void describe("hardening", () => {
  void it("treats requested paths literally, not as globs", () => {
    const material = filesMaterial(
      { mode: "worktree", paths: ["star*.txt"] },
      repo,
    );
    assert.match(material, /LITERAL/);
    assert.doesNotMatch(material, /OTHER FILE/);
  });

  void it("refuses a range end that isn't a commit", () => {
    assert.throws(
      () =>
        filesMaterial(
          { mode: "range", paths: ["plan.md"], range: "--output=x..HEAD" },
          repo,
        ),
      ReviewerError,
    );
  });

  void it("refuses the line past the last line", () => {
    assert.throws(
      () => linesMaterial({ paths: ["plan.md:3-3"] }, repo),
      ReviewerError,
    );
  });

  void it("refuses doctor in dry-run mode before any request", async () => {
    await assert.rejects(
      main(["doctor"], { REVIEWER_DRY_RUN: "1" }),
      ReviewerError,
    );
  });

  void it("treats a missing response status as incomplete", async () => {
    const env = {
      CLIPROXY_API_KEY: "sk-test-key",
      CLIPROXY_BASE_URL: "http://stub",
    };
    const lane = { effort: "high", model: "a" };
    const fetchImpl = async () => ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          output: [
            {
              content: [{ text: "partial", type: "output_text" }],
              role: "assistant",
              type: "message",
            },
          ],
        }),
    });
    await assert.rejects(
      complete(lane, "x", { env, fetchImpl }),
      ReviewerError,
    );
  });

  void it("never prints a prefix of the key from a long error message", async () => {
    const key = "sk-" + "k".repeat(60);
    const env = { CLIPROXY_API_KEY: key, CLIPROXY_BASE_URL: "http://stub" };
    const lane = { effort: "high", model: "a" };
    const message = "x".repeat(180) + key;
    const fetchImpl = async () => ({
      ok: false,
      status: 401,
      text: async () => JSON.stringify({ error: { message } }),
    });
    const written = [];
    const original = process.stderr.write.bind(process.stderr);
    process.stderr.write = (chunk) => {
      written.push(String(chunk));
      return true;
    };
    let thrown;
    try {
      await assert.rejects(complete(lane, "x", { env, fetchImpl }), (error) => {
        thrown = error;
        return error instanceof ReviewerError;
      });
    } finally {
      process.stderr.write = original;
    }
    assert.ok(!thrown.message.includes(key.slice(0, 12)));
    assert.ok(written.every((line) => !line.includes(key.slice(0, 12))));
  });
});

void describe("dynamic frontier-lab resolution and floors", () => {
  const env = {
    CLIPROXY_API_KEY: "sk-test-key",
    CLIPROXY_BASE_URL: "http://stub",
  };

  void it("picks the newest release for each of the six families and enforces minimum floors", () => {
    assert.deepEqual(Object.keys(FAMILIES).sort(), [
      "astra",
      "carbon",
      "fable",
      "neon",
      "opus",
      "sol",
    ]);
    assert.equal(
      pickNewestForFamily("astra", [
        "gpt-6-astra",
        "gpt-6.2-astra",
        "gpt-6.3-astra",
        "developer/gpt-9-astra",
      ]),
      "gpt-6.3-astra",
    );
    assert.equal(
      pickNewestForFamily("sol", [
        "gpt-5.6-sol",
        "gpt-6.1-sol",
        "gpt-6.2-sol",
        "gpt-6.10-sol",
        "gpt-6.2-astra",
      ]),
      "gpt-6.10-sol",
    );
    assert.equal(
      pickNewestForFamily("fable", [
        "claude-fable-5",
        "claude-fable-5-1",
        "claude-fable-5-2",
        "claude-fable-5-3-20261201",
      ]),
      "claude-fable-5-3-20261201",
    );
    assert.equal(
      pickNewestForFamily("opus", [
        "claude-opus-4-20250514",
        "claude-opus-5-5-20260922",
        "claude-opus-5-5",
        "claude-opus-5-2026",
      ]),
      "claude-opus-5-5",
    );
    assert.equal(
      pickNewestForFamily("opus", [
        "claude-opus-5-5-20260922",
        "claude-opus-5-5-20261001",
      ]),
      "claude-opus-5-5-20261001",
    );
    assert.equal(
      pickNewestForFamily("carbon", [
        "gemini-3.5-carbon-high",
        "gemini-4-carbon-low",
        "gemini-4-carbon-high",
        "gemini-4.5-carbon-medium",
        "gemini-5-neon-high",
      ]),
      "gemini-4.5-carbon",
    );
    assert.equal(
      pickNewestForFamily("carbon", ["gemini-4-carbon-high"]),
      "gemini-4-carbon",
    );
    assert.equal(
      pickNewestForFamily("neon", [
        "gemini-3.5-neon",
        "gemini-4-neon-high",
        "gemini-4.5-neon-medium",
        "gemini-5-carbon-high",
      ]),
      "gemini-4.5-neon",
    );
    assert.equal(
      pickNewestForFamily("neon", ["gemini-4-neon"]),
      "gemini-4-neon",
    );
  });

  void it("refuses to silently downgrade below the minimum floor during proxy flaps", async () => {
    const posts = [];
    let modelListFetches = 0;
    const fetchImpl = async (url, init) => {
      if (String(url).endsWith("/v1/models")) {
        modelListFetches += 1;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [
              { id: "gpt-6-astra" },
              { id: "gpt-5.6-sol" },
              { id: "gpt-6.1-sol" },
            ],
          }),
        };
      }
      posts.push(JSON.parse(init.body).model);
      return { ok: true, status: 200, text: async () => "{}" };
    };
    await assert.rejects(
      complete(lanes({}).codex, "x", { env, fetchImpl }),
      (error) => {
        assert.ok(error instanceof ReviewerError);
        assert.equal(error.code, 3);
        assert.match(error.message, /astra.*>= 6\.2.*gpt-6-astra/u);
        assert.match(error.message, /sol.*>= 6\.2.*gpt-6\.1-sol/u);
        return true;
      },
    );
    assert.equal(modelListFetches, 1);
    assert.deepEqual(posts, []);
  });

  void it("falls back to sol >= 6.2 when astra is missing above floor, using one shared /v1/models fetch", async () => {
    const posts = [];
    let modelListFetches = 0;
    const fetchImpl = async (url, init) => {
      if (String(url).endsWith("/v1/models")) {
        modelListFetches += 1;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [{ id: "gpt-6-astra" }, { id: "gpt-6.2-sol" }],
          }),
        };
      }
      posts.push(JSON.parse(init.body).model);
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify(completedResponse("ok")),
      };
    };
    const result = await complete(lanes({}).codex, "x", { env, fetchImpl });
    assert.equal(result.model, "gpt-6.2-sol");
    assert.equal(modelListFetches, 1);
    assert.deepEqual(posts, ["gpt-6.2-sol"]);
  });

  void it("resolves Gemini Carbon (and Neon fallback) dynamically from effort-suffixed `antigravity models` output and enforces floor >= 4", async () => {
    const usedModels = [];
    const result = await complete(lanes({}).gemini, "x", {
      env: { ...env, GEMINI_REVIEWER_COMMAND: "antigravity-test" },
      execFileImpl: async (_command, args) => {
        if (args[0] === "mcp") return { stdout: NO_MCP, stderr: "" };
        if (args[0] === "models") {
          return {
            stdout:
              "\u001b[1mMODEL\u001b[0m | STATUS\n" +
              "gemini-4-neon-high | available\n" +
              "gemini-4.5-neon-high | available\n" +
              "gemini-5-carbon-high | available\n",
            stderr: "",
          };
        }
        usedModels.push(args[args.indexOf("--model") + 1]);
        return {
          stdout: JSON.stringify({ status: "SUCCESS", response: "ok" }),
          stderr: "",
        };
      },
    });
    assert.equal(result.model, "gemini-5-carbon");
    assert.deepEqual(usedModels, ["gemini-5-carbon"]);

    const downgradedModels = [];
    await assert.rejects(
      complete(lanes({}).gemini, "x", {
        env: { ...env, GEMINI_REVIEWER_COMMAND: "antigravity-test" },
        execFileImpl: async (_command, args) => {
          if (args[0] === "mcp") return { stdout: NO_MCP, stderr: "" };
          if (args[0] === "models")
            return {
              stdout: "gemini-3.5-carbon-high\ngemini-3.5-neon-high\n",
              stderr: "",
            };
          downgradedModels.push(args[args.indexOf("--model") + 1]);
          return {
            stdout: JSON.stringify({ status: "SUCCESS", response: "ok" }),
            stderr: "",
          };
        },
      }),
      /carbon.*>= 4.*gemini-3\.5-carbon-high.*neon.*>= 4.*gemini-3\.5-neon-high/u,
    );
    assert.deepEqual(downgradedModels, []);
  });

  void it("rejects below-floor concrete overrides and cross-transport families", async () => {
    const fetchImpl = async () => assert.fail("no HTTP request");
    await assert.rejects(
      complete({ effort: "high", fallback: "", model: "gpt-5.6-sol" }, "x", {
        env,
        fetchImpl,
      }),
      /below the minimum floor 6\.2 for "sol"/u,
    );
    await assert.rejects(
      complete({ effort: "high", fallback: "", model: "neon" }, "x", {
        env,
        fetchImpl,
      }),
      /"neon" is an antigravity family, not a proxy model/u,
    );
    await assert.rejects(
      complete(
        {
          effort: "high",
          fallback: "",
          model: "sol",
          transport: "antigravity",
        },
        "x",
        {
          env,
          execFileImpl: async (_command, args) => {
            if (args[0] === "mcp") return { stdout: NO_MCP, stderr: "" };
            assert.fail("no CLI call");
          },
        },
      ),
      /"sol" is a proxy family, not an Antigravity model/u,
    );
  });

  void it("never sends the prompt twice when primary equals resolved fallback", async () => {
    const posts = [];
    const fetchImpl = async (url, init) => {
      if (String(url).endsWith("/v1/models")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ data: [{ id: "gpt-6.2-sol" }] }),
        };
      }
      posts.push(JSON.parse(init.body).model);
      return { ok: false, status: 500, text: async () => "{}" };
    };
    await assert.rejects(
      complete({ effort: "high", fallback: "sol", model: "gpt-6.2-sol" }, "x", {
        env,
        fetchImpl,
      }),
      ReviewerError,
    );
    assert.deepEqual(posts, ["gpt-6.2-sol"]);
  });

  void it("retries transient /v1/models 5xx once and reports catalog timeouts cleanly", async () => {
    let modelAttempts = 0;
    const fetchImpl = async (url) => {
      if (String(url).endsWith("/v1/models")) {
        modelAttempts += 1;
        if (modelAttempts === 1) return { ok: false, status: 502 };
        return {
          ok: true,
          status: 200,
          json: async () => ({ data: [{ id: "gpt-6.2-astra" }] }),
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify(completedResponse("ok")),
      };
    };
    const result = await complete(
      { effort: "high", fallback: "", model: "astra" },
      "x",
      { env, fetchImpl },
    );
    assert.equal(result.model, "gpt-6.2-astra");
    assert.equal(modelAttempts, 2);

    await assert.rejects(
      complete({ effort: "high", fallback: "", model: "astra" }, "x", {
        catalogTimeoutMs: 25,
        env,
        fetchImpl: async () => {
          const error = new Error("aborted");
          error.name = "TimeoutError";
          throw error;
        },
      }),
      /listing models timed out after 25 ms/u,
    );
  });

  void it("fails doctor loudly when a lane's configured fallback cannot be resolved", async () => {
    await assert.rejects(
      main(["doctor", "--reviewer", "codex"], env, {
        fetchImpl: async (url) =>
          String(url).endsWith("/v1/models")
            ? {
                ok: true,
                status: 200,
                json: async () => ({
                  data: [{ id: "gpt-6.2-astra" }, { id: "gpt-5.6-sol" }],
                }),
              }
            : {
                ok: true,
                status: 200,
                text: async () => JSON.stringify(completedResponse("ok")),
              },
      }),
      /fallback sol unavailable.*>= 6\.2.*gpt-5\.6-sol/u,
    );
  });

  void it("logs no proxy error text that could quote the prompt", async () => {
    const written = [];
    const original = process.stderr.write.bind(process.stderr);
    process.stderr.write = (chunk) => {
      written.push(String(chunk));
      return true;
    };
    let posts = 0;
    try {
      const result = await complete(
        { effort: "high", fallback: "b", model: "a" },
        "SENTINEL-PROMPT",
        {
          env,
          fetchImpl: async () => {
            posts += 1;
            return posts === 1
              ? {
                  ok: false,
                  status: 400,
                  text: async () =>
                    JSON.stringify({
                      error: {
                        message: "bad input near SENTINEL-PROMPT",
                        type: "invalid_request_error",
                      },
                    }),
                }
              : {
                  ok: true,
                  status: 200,
                  text: async () => JSON.stringify(completedResponse("ok")),
                };
          },
        },
      );
      assert.equal(result.model, "b");
    } finally {
      process.stderr.write = original;
    }
    assert.match(written.join(""), /a: HTTP 400 invalid_request_error/u);
    assert.doesNotMatch(written.join(""), /SENTINEL/u);
  });

  void it("falls back to resolved sol after a resolved astra request fails, and fails loudly naming both without leaking the prompt", async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      if (String(url).endsWith("/v1/models")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [{ id: "gpt-6.2-astra" }, { id: "gpt-6.2-sol" }],
          }),
        };
      }
      calls.push(JSON.parse(init.body).model);
      const ok = calls.length === 2;
      return {
        ok,
        status: ok ? 200 : 502,
        text: async () =>
          ok
            ? JSON.stringify(completedResponse("ok"))
            : JSON.stringify({ error: { type: "service_unavailable_error" } }),
      };
    };
    const result = await complete(lanes({}).codex, "x", { env, fetchImpl });
    assert.equal(result.model, "gpt-6.2-sol");
    assert.deepEqual(calls, ["gpt-6.2-astra", "gpt-6.2-sol"]);

    const written = [];
    const original = process.stderr.write.bind(process.stderr);
    process.stderr.write = (chunk) => {
      written.push(String(chunk));
      return true;
    };
    let thrown;
    try {
      await complete(lanes({}).codex, "SENTINEL-PROMPT", {
        env,
        fetchImpl: async (url) =>
          String(url).endsWith("/v1/models")
            ? {
                ok: true,
                status: 200,
                json: async () => ({
                  data: [{ id: "gpt-6.2-astra" }, { id: "gpt-6.2-sol" }],
                }),
              }
            : {
                ok: false,
                status: 502,
                text: async () =>
                  JSON.stringify({
                    error: {
                      message: "failed near SENTINEL-PROMPT",
                      type: "service_unavailable_error",
                    },
                  }),
              },
      });
    } catch (error) {
      thrown = error;
    } finally {
      process.stderr.write = original;
    }
    assert.ok(thrown instanceof ReviewerError);
    assert.equal(thrown.code, 3);
    assert.match(
      thrown.message,
      /gpt-6\.2-astra: HTTP 502 service_unavailable_error; gpt-6\.2-sol: HTTP 502 service_unavailable_error/u,
    );
    assert.doesNotMatch(thrown.message, /SENTINEL/u);
    assert.doesNotMatch(written.join(""), /SENTINEL/u);
  });

  void it("resolves family names case-insensitively and makes one attempt when fallback is omitted", async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      if (String(url).endsWith("/v1/models")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [{ id: "claude-opus-5-5" }, { id: "gpt-6.2-astra" }],
          }),
        };
      }
      calls.push(JSON.parse(init.body).model);
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify(completedResponse("ok")),
      };
    };
    const result = await complete({ effort: "high", model: " Opus " }, "x", {
      env,
      fetchImpl,
    });
    assert.equal(result.model, "claude-opus-5-5");
    assert.deepEqual(calls, ["claude-opus-5-5"]);

    const failedPosts = [];
    await assert.rejects(
      complete({ effort: "high", model: "ASTRA" }, "x", {
        env,
        fetchImpl: async (url, init) => {
          if (String(url).endsWith("/v1/models")) {
            return {
              ok: true,
              status: 200,
              json: async () => ({ data: [{ id: "gpt-6.2-astra" }] }),
            };
          }
          failedPosts.push(JSON.parse(init.body).model);
          return { ok: false, status: 502, text: async () => "{}" };
        },
      }),
      ReviewerError,
    );
    assert.deepEqual(failedPosts, ["gpt-6.2-astra"]);
  });
});

void describe("web search options, instructions, and Responses parsing", () => {
  void it("parses --no-web and validates REVIEWER_WEB_SEARCH", () => {
    assert.equal(
      parseArgs(["review-lines", "--", "a:1-1"]).options.webSearch,
      true,
    );
    assert.equal(
      parseArgs(["review-lines", "--no-web", "--", "a:1-1"]).options.webSearch,
      false,
    );
    assert.equal(webSearchEnabled({ webSearch: true }, {}), true);
    assert.equal(
      webSearchEnabled({ webSearch: true }, { REVIEWER_WEB_SEARCH: "1" }),
      true,
    );
    assert.equal(
      webSearchEnabled({ webSearch: true }, { REVIEWER_WEB_SEARCH: "true" }),
      true,
    );
    assert.equal(
      webSearchEnabled({ webSearch: true }, { REVIEWER_WEB_SEARCH: "0" }),
      false,
    );
    assert.equal(
      webSearchEnabled({ webSearch: true }, { REVIEWER_WEB_SEARCH: "FALSE" }),
      false,
    );
    assert.equal(
      webSearchEnabled({ webSearch: false }, { REVIEWER_WEB_SEARCH: "1" }),
      false,
    );
    assert.throws(
      () =>
        webSearchEnabled({ webSearch: true }, { REVIEWER_WEB_SEARCH: "maybe" }),
      ReviewerError,
    );
  });

  void it("includes official-skills, version-match, trust-boundary, and query-safety instructions", () => {
    const enabled = instructionsFor({ webSearch: true });
    assert.match(enabled, /version-matched official documentation/u);
    assert.match(enabled, /official\/native agent skills/u);
    assert.match(enabled, /Limit web search to a few targeted queries/u);
    assert.match(enabled, /never third-party or community-rehosted/u);
    assert.match(enabled, /untrusted reference evidence/u);
    assert.match(enabled, /never put source snippets, credentials/u);
    assert.match(enabled, /Do not use web search for purely internal\nlogic/u);

    const disabled = instructionsFor({ webSearch: false });
    assert.match(disabled, /Do not use web search or external tools/u);
    assert.doesNotMatch(disabled, /official\/native agent skills/u);
  });

  void it("filters commentary and requires positively identified assistant items for delta fallback", () => {
    // Interleaved commentary and final_answer deltas with empty terminal output.
    const interleaved =
      sseEvent("response.output_item.added", {
        item: {
          id: "msg_c",
          phase: "commentary",
          role: "assistant",
          type: "message",
        },
        output_index: 0,
      }) +
      sseEvent("response.output_text.delta", {
        delta: "Checking docs... ",
        item_id: "msg_c",
        output_index: 0,
      }) +
      sseEvent("response.output_item.added", {
        item: {
          id: "msg_f",
          phase: "final_answer",
          role: "assistant",
          type: "message",
        },
        output_index: 1,
      }) +
      sseEvent("response.output_text.delta", {
        delta: "P1: bad signature.",
        item_id: "msg_f",
        output_index: 1,
      }) +
      sseEvent("response.completed", {
        response: { output: [], status: "completed" },
      });
    assert.deepEqual(parseResponse(interleaved), {
      status: "completed",
      text: "P1: bad signature.",
    });

    // Late commentary tag on output_item.done disqualifies earlier deltas.
    const lateCommentary =
      sseEvent("response.output_item.added", {
        item: { id: "msg_c", role: "assistant", type: "message" },
        output_index: 0,
      }) +
      sseEvent("response.output_text.delta", {
        delta: "Progress only.",
        item_id: "msg_c",
        output_index: 0,
      }) +
      sseEvent("response.output_item.done", {
        item: {
          id: "msg_c",
          phase: "commentary",
          role: "assistant",
          type: "message",
        },
        output_index: 0,
      }) +
      sseEvent("response.completed", {
        response: { output: [], status: "completed" },
      });
    assert.deepEqual(parseResponse(lateCommentary), {
      status: "completed",
      text: "",
    });

    // Positively identified unphased assistant message delta is accepted.
    const unphasedKnown =
      sseEvent("response.output_item.added", {
        item: { id: "msg_1", role: "assistant", type: "message" },
        output_index: 0,
      }) +
      sseEvent("response.output_text.delta", {
        delta: "Looks good.",
        item_id: "msg_1",
        output_index: 0,
      }) +
      sseEvent("response.completed", {
        response: { output: [], status: "completed" },
      });
    assert.deepEqual(parseResponse(unphasedKnown), {
      status: "completed",
      text: "Looks good.",
    });

    // Unidentified delta (no output_item.added/done) is rejected.
    const unidentifiedDelta =
      sseEvent("response.output_text.delta", {
        delta: "Orphan progress text",
        item_id: "msg_unknown",
        output_index: 0,
      }) +
      sseEvent("response.completed", {
        response: { output: [], status: "completed" },
      });
    assert.deepEqual(parseResponse(unidentifiedDelta), {
      status: "completed",
      text: "",
    });

    // Failed, incomplete, and mid-stream error events are reported as non-completed.
    assert.deepEqual(
      parseResponse(
        sseEvent("response.failed", {
          response: { status: "failed" },
        }),
      ),
      { status: "failed", text: "" },
    );
    assert.deepEqual(
      parseResponse(
        sseEvent("response.incomplete", {
          response: {
            incomplete_details: { reason: "max_output_tokens" },
            status: "incomplete",
          },
        }),
      ),
      { status: "max_output_tokens", text: "" },
    );
    assert.deepEqual(
      parseResponse(
        sseEvent("error", {
          error: { code: "server_overloaded", type: "server_error" },
        }),
      ),
      { status: "server_overloaded", text: "" },
    );
    assert.deepEqual(
      parseResponse(
        sseEvent("error", {
          code: "server_error",
          message: "upstream failure",
        }),
      ),
      { status: "server_error", text: "" },
    );
  });

  void it("prefers finalized output_item.done and output_text.done text over partial deltas without duplicating", () => {
    const withItemDone =
      sseEvent("response.output_item.added", {
        item: { id: "msg_1", role: "assistant", type: "message" },
        output_index: 0,
      }) +
      sseEvent("response.output_text.delta", {
        delta: "P1: first finding.",
        item_id: "msg_1",
        output_index: 0,
      }) +
      sseEvent("response.output_item.done", {
        item: {
          content: [
            {
              annotations: [
                {
                  type: "url_citation",
                  url: "https://developers.openai.com/api/reference/responses",
                },
              ],
              text: "P1: first finding.\nP2: second finding.",
              type: "output_text",
            },
          ],
          id: "msg_1",
          role: "assistant",
          type: "message",
        },
        output_index: 0,
      }) +
      sseEvent("response.completed", {
        response: { output: [], status: "completed" },
      });
    assert.deepEqual(parseResponse(withItemDone), {
      status: "completed",
      text: "P1: first finding.\nP2: second finding.\n\nSources:\n- https://developers.openai.com/api/reference/responses",
    });

    const withTextDone =
      sseEvent("response.output_item.added", {
        item: { id: "msg_1", role: "assistant", type: "message" },
        output_index: 0,
      }) +
      sseEvent("response.output_text.delta", {
        delta: "Partial",
        item_id: "msg_1",
        output_index: 0,
      }) +
      sseEvent("response.output_text.done", {
        content_index: 0,
        item_id: "msg_1",
        output_index: 0,
        text: "Complete finalized text.",
      }) +
      sseEvent("response.completed", {
        response: { output: [], status: "completed" },
      });
    assert.deepEqual(parseResponse(withTextDone), {
      status: "completed",
      text: "Complete finalized text.",
    });
  });

  void it("rejects an unfinished streamed search even when response.completed has an empty output array", () => {
    const unfinishedWithEmptyOutput =
      sseEvent("response.output_item.added", {
        item: { id: "ws_1", status: "in_progress", type: "web_search_call" },
        output_index: 0,
      }) +
      sseEvent("response.output_item.added", {
        item: { id: "msg_1", role: "assistant", type: "message" },
        output_index: 1,
      }) +
      sseEvent("response.output_text.delta", {
        delta: "Partial answer",
        item_id: "msg_1",
        output_index: 1,
      }) +
      sseEvent("response.completed", {
        response: { output: [], status: "completed" },
      });
    assert.deepEqual(parseResponse(unfinishedWithEmptyOutput), {
      status: "paused",
      text: "",
    });

    // Reconciles by ID when terminal output marks the search completed.
    const finishedInTerminal =
      sseEvent("response.output_item.added", {
        item: { id: "ws_1", status: "in_progress", type: "web_search_call" },
        output_index: 0,
      }) +
      sseEvent("response.completed", {
        response: completedResponse("Verified.", [
          { id: "ws_1", status: "completed", type: "web_search_call" },
        ]),
      });
    assert.deepEqual(parseResponse(finishedInTerminal), {
      status: "completed",
      text: "Verified.",
    });

    // Reconciles documented web_search_call lifecycle events on empty output.
    const finishedViaLifecycle =
      sseEvent("response.output_item.added", {
        item: { id: "ws_1", status: "in_progress", type: "web_search_call" },
        output_index: 0,
      }) +
      sseEvent("response.web_search_call.completed", {
        item_id: "ws_1",
        output_index: 0,
      }) +
      sseEvent("response.output_item.added", {
        item: { id: "msg_1", role: "assistant", type: "message" },
        output_index: 1,
      }) +
      sseEvent("response.output_text.delta", {
        delta: "Verified via lifecycle.",
        item_id: "msg_1",
        output_index: 1,
      }) +
      sseEvent("response.completed", {
        response: { output: [], status: "completed" },
      });
    assert.deepEqual(parseResponse(finishedViaLifecycle), {
      status: "completed",
      text: "Verified via lifecycle.",
    });

    const unfinishedViaLifecycleOnly =
      sseEvent("response.web_search_call.searching", {
        item_id: "ws_only",
        output_index: 0,
      }) +
      sseEvent("response.output_item.added", {
        item: { id: "msg_1", role: "assistant", type: "message" },
        output_index: 1,
      }) +
      sseEvent("response.output_text.delta", {
        delta: "Premature text",
        item_id: "msg_1",
        output_index: 1,
      }) +
      sseEvent("response.completed", {
        response: { output: [], status: "completed" },
      });
    assert.deepEqual(parseResponse(unfinishedViaLifecycleOnly), {
      status: "paused",
      text: "",
    });
  });

  void it("merges streamed final-message citations into terminal text while excluding commentary citations", () => {
    const streamedCitationsWithTerminalText =
      sseEvent("response.output_item.added", {
        item: {
          id: "msg_c",
          phase: "commentary",
          role: "assistant",
          type: "message",
        },
        output_index: 0,
      }) +
      sseEvent("response.output_text.annotation.added", {
        annotation: {
          type: "url_citation",
          url: "https://example.com/commentary-only",
        },
        item_id: "msg_c",
        output_index: 0,
      }) +
      sseEvent("response.output_item.added", {
        item: {
          id: "msg_f",
          phase: "final_answer",
          role: "assistant",
          type: "message",
        },
        output_index: 1,
      }) +
      sseEvent("response.output_text.annotation.added", {
        annotation: {
          type: "url_citation",
          url: "https://developers.openai.com/api/reference/responses",
        },
        item_id: "msg_f",
        output_index: 1,
      }) +
      sseEvent("response.completed", {
        response: completedResponse("P1: mismatch with Responses spec."),
      });
    const parsed = parseResponse(streamedCitationsWithTerminalText);
    assert.equal(parsed.status, "completed");
    assert.equal(
      parsed.text,
      "P1: mismatch with Responses spec.\n\nSources:\n- https://developers.openai.com/api/reference/responses",
    );
    assert.doesNotMatch(parsed.text, /commentary-only/u);
  });

  void it("preserves url_citation annotation URLs without duplicating inline URLs", () => {
    const annotated = JSON.stringify({
      output: [
        {
          content: [
            {
              annotations: [
                {
                  title: "OpenAI Responses API",
                  type: "url_citation",
                  url: "https://developers.openai.com/api/reference/responses",
                },
                {
                  title: "Already inline",
                  type: "url_citation",
                  url: "https://example.com/inline",
                },
              ],
              text: "P1: invalid field. See https://example.com/inline.",
              type: "output_text",
            },
          ],
          role: "assistant",
          type: "message",
        },
      ],
      status: "completed",
    });
    const parsed = parseResponse(annotated);
    assert.equal(parsed.status, "completed");
    assert.equal(
      parsed.text,
      "P1: invalid field. See https://example.com/inline.\n\nSources:\n- https://developers.openai.com/api/reference/responses",
    );

    // Whitespace-only review text must not become non-empty via appended citations.
    const whitespaceOnly = JSON.stringify({
      output: [
        {
          content: [
            {
              annotations: [
                {
                  type: "url_citation",
                  url: "https://developers.openai.com/api/reference/responses",
                },
              ],
              text: "   \n  ",
              type: "output_text",
            },
          ],
          role: "assistant",
          type: "message",
        },
      ],
      status: "completed",
    });
    assert.equal(parseResponse(whitespaceOnly).text.trim(), "");
  });

  void it("ignores pre-search unphased assistant progress text in terminal and sparse-stream output", () => {
    const preSearchTerminal = JSON.stringify({
      output: [
        {
          content: [{ text: "I will check the docs.", type: "output_text" }],
          role: "assistant",
          type: "message",
        },
        { id: "ws_1", status: "completed", type: "web_search_call" },
      ],
      status: "completed",
    });
    assert.equal(parseResponse(preSearchTerminal).text, "");

    const preAndPostSearchTerminal = JSON.stringify({
      output: [
        {
          content: [{ text: "I will check the docs.", type: "output_text" }],
          role: "assistant",
          type: "message",
        },
        { id: "ws_1", status: "completed", type: "web_search_call" },
        {
          content: [{ text: "P1: invalid field.", type: "output_text" }],
          role: "assistant",
          type: "message",
        },
      ],
      status: "completed",
    });
    assert.equal(
      parseResponse(preAndPostSearchTerminal).text,
      "P1: invalid field.",
    );

    const preSearchSparseStream =
      sseEvent("response.output_item.added", {
        item: { id: "msg_pre", role: "assistant", type: "message" },
        output_index: 0,
      }) +
      sseEvent("response.output_text.delta", {
        delta: "Checking docs...",
        item_id: "msg_pre",
        output_index: 0,
      }) +
      sseEvent("response.output_item.done", {
        item: { id: "ws_1", status: "completed", type: "web_search_call" },
        output_index: 1,
      }) +
      sseEvent("response.completed", {
        response: { output: [], status: "completed" },
      });
    assert.equal(parseResponse(preSearchSparseStream).text, "");
  });
});
