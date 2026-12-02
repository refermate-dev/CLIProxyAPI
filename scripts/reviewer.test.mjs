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
  complete,
  FAMILIES,
  filesMaterial,
  lanes,
  linesMaterial,
  main,
  MAX_ARGV_PROMPT_BYTES,
  pickNewestForFamily,
  ReviewerError,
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

  void it("configures the Gemini lane with Antigravity's thought level", () => {
    assert.deepEqual(lanes({}).gemini, {
      effort: "high",
      fallback: "neon",
      model: "carbon",
      parameter: "thought_level",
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

  void it("treats a truncated answer as incomplete and tries the fallback", async () => {
    const calls = [];
    const fetchImpl = async (_url, init) => {
      calls.push(JSON.parse(init.body).model);
      const finish = calls.length === 1 ? "length" : "stop";
      return reply(200, {
        choices: [{ finish_reason: finish, message: { content: "done" } }],
      });
    };
    const result = await complete(lane, "x", { env, fetchImpl });
    assert.deepEqual(calls, ["primary-model", "fallback-model"]);
    assert.equal(result.model, "fallback-model");
  });

  void it("streams the request and assembles a streamed answer", async () => {
    let request;
    const chunk = (choice) =>
      `data: ${JSON.stringify({ choices: [choice] })}\n\n`;
    const fetchImpl = async (_url, init) => {
      request = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        text: async () =>
          "retry: 1000\nid: 1\n" +
          ": keep-alive\n\n" +
          chunk({ delta: { reasoning_content: "thinking" } }) +
          chunk({ delta: { content: "No " } }) +
          chunk({ delta: { content: "defects." } }) +
          chunk({ delta: {}, finish_reason: "stop" }) +
          "data: [DONE]\n\n",
      };
    };
    const result = await complete(lane, "x", { env, fetchImpl });
    assert.equal(request.stream, true);
    assert.equal(result.text, "No defects.");
    assert.equal(result.model, "primary-model");
  });

  void it("treats a streamed answer without a stop as incomplete", async () => {
    const calls = [];
    const fetchImpl = async (_url, init) => {
      calls.push(JSON.parse(init.body).model);
      return {
        ok: true,
        status: 200,
        text: async () =>
          `data: ${JSON.stringify({ choices: [{ delta: { content: "partial" } }] })}\n\n`,
      };
    };
    await assert.rejects(complete(lane, "x", { env, fetchImpl }));
    assert.deepEqual(calls, ["primary-model", "fallback-model"]);
  });

  void it("sends the lane-specific effort parameter", async () => {
    let request;
    const fetchImpl = async (_url, init) => {
      request = JSON.parse(init.body);
      return reply(200, {
        choices: [{ finish_reason: "stop", message: { content: "done" } }],
      });
    };
    await complete(
      {
        effort: "high",
        model: "gemini-4-neon",
        parameter: "thought_level",
      },
      "x",
      { env, fetchImpl },
    );
    assert.equal(request.thought_level, "high");
    assert.equal(request.reasoning_effort, undefined);
  });

  void it("uses the direct Antigravity CLI for the Gemini lane", async () => {
    let call;
    const result = await complete(
      {
        effort: "high",
        model: "gemini-4-neon",
        parameter: "thought_level",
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

  void it("preserves reasoning_effort for the Codex lane", async () => {
    let request;
    const fetchImpl = async (_url, init) => {
      request = JSON.parse(init.body);
      return reply(200, {
        choices: [{ finish_reason: "stop", message: { content: "done" } }],
      });
    };
    await complete(
      {
        effort: "high",
        model: "gpt-6.2-astra",
        parameter: "reasoning_effort",
      },
      "x",
      { env, fetchImpl },
    );
    assert.equal(request.reasoning_effort, "high");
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

  void it("lists all three lanes in doctor output", async () => {
    const output = [];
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
          fetchImpl: async (url) =>
            String(url).endsWith("/v1/models")
              ? {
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
                }
              : reply(200, {
                  choices: [
                    { finish_reason: "stop", message: { content: "ok" } },
                  ],
                }),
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

  void it("treats a missing finish_reason as incomplete", async () => {
    const env = {
      CLIPROXY_API_KEY: "sk-test-key",
      CLIPROXY_BASE_URL: "http://stub",
    };
    const lane = { effort: "high", model: "a" };
    const fetchImpl = async () => ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({ choices: [{ message: { content: "partial" } }] }),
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
        text: async () =>
          JSON.stringify({
            choices: [{ finish_reason: "stop", message: { content: "ok" } }],
          }),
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
        text: async () =>
          JSON.stringify({
            choices: [{ finish_reason: "stop", message: { content: "ok" } }],
          }),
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
                text: async () =>
                  JSON.stringify({
                    choices: [
                      { finish_reason: "stop", message: { content: "ok" } },
                    ],
                  }),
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
                  text: async () =>
                    JSON.stringify({
                      choices: [
                        { finish_reason: "stop", message: { content: "ok" } },
                      ],
                    }),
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
            ? JSON.stringify({
                choices: [
                  { finish_reason: "stop", message: { content: "ok" } },
                ],
              })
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
        text: async () =>
          JSON.stringify({
            choices: [{ finish_reason: "stop", message: { content: "ok" } }],
          }),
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
