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
  filesMaterial,
  lanes,
  linesMaterial,
  main,
  MAX_ARGV_PROMPT_BYTES,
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
      fallback: "",
      model: "gemini-4-neon",
      parameter: "thought_level",
      transport: "antigravity",
    });
    assert.equal(
      lanes({ GEMINI_REVIEWER_EFFORT: "medium" }).gemini.effort,
      "medium",
    );
    assert.equal(lanes({ GEMINI_REVIEWER_EFFORT: "low" }).gemini.effort, "low");
    assert.equal(
      lanes({ GEMINI_REVIEWER_MODEL: "custom-gemini" }).gemini.model,
      "custom-gemini",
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

  void it("falls back to the newest Sol and the newest Opus; Gemini Neon has none", () => {
    const all = lanes({});
    assert.deepEqual(
      Object.fromEntries(
        Object.entries(all).map(([name, lane]) => [
          name,
          [lane.model, lane.fallback],
        ]),
      ),
      {
        claude: ["claude-fable-5-2", "opus"],
        codex: ["gpt-6.2-astra", "sol"],
        gemini: ["gemini-4-neon", ""],
      },
    );
    assert.equal(
      lanes({ CODEX_REVIEWER_MODEL_FALLBACK: "gpt-x" }).codex.fallback,
      "gpt-x",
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

  void it("blocks after one Gemini Neon failure, or tries a configured fallback once, without repeating the prompt", async () => {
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
      () => ({ stdout: "not json", stderr: "" }),
      () => ({ stdout: JSON.stringify({ status: "SUCCESS", response: " " }) }),
    ]) {
      for (const [laneEnv, expected] of [
        [{}, ["gemini-4-neon"]],
        [
          { GEMINI_REVIEWER_MODEL_FALLBACK: "gemini-4-other" },
          ["gemini-4-neon", "gemini-4-other"],
        ],
      ]) {
        const models = [];
        await assert.rejects(
          complete(lanes(laneEnv).gemini, "SENTINEL-PROMPT", {
            env,
            fetchImpl: async () => assert.fail("no HTTP request"),
            execFileImpl: async (_command, args) => {
              if (args[0] === "mcp") return { stdout: NO_MCP, stderr: "" };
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
          fetchImpl: async () =>
            reply(200, {
              choices: [{ finish_reason: "stop", message: { content: "ok" } }],
            }),
          execFileImpl: async (_command, args) =>
            args[0] === "mcp"
              ? { stdout: NO_MCP, stderr: "" }
              : {
                  stdout: JSON.stringify({ status: "SUCCESS", response: "ok" }),
                  stderr: "",
                },
        },
      );
    } finally {
      process.stdout.write = originalWrite;
    }
    const text = output.join("");
    assert.match(text, /codex: .*effort high: ok/);
    assert.match(text, /claude: .*effort high: ok/);
    assert.match(text, /gemini: gemini-4-neon, effort high: ok/);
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

void describe("fallback families", () => {
  const env = {
    CLIPROXY_API_KEY: "sk-test-key",
    CLIPROXY_BASE_URL: "http://stub",
  };
  const resolve = async (fallback, ids) => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      if (String(url).endsWith("/v1/models"))
        return {
          ok: true,
          status: 200,
          json: async () => ({ data: ids.map((id) => ({ id })) }),
        };
      calls.push(JSON.parse(init.body).model);
      const finish = calls.length === 1 ? "length" : "stop";
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            choices: [{ finish_reason: finish, message: { content: "done" } }],
          }),
      };
    };
    const lane = { effort: "high", fallback, model: "primary-model" };
    const result = await complete(lane, "x", { env, fetchImpl });
    assert.deepEqual(calls, ["primary-model", result.model]);
    return result.model;
  };

  void it("resolves opus to the newest Opus, ranking snapshots by version", async () => {
    assert.equal(
      await resolve("opus", [
        "claude-opus-4-20250514",
        "claude-opus-5-5",
        "claude-opus-5",
        "bright/claude-opus-9",
      ]),
      "claude-opus-5-5",
    );
    assert.equal(
      await resolve("opus", ["claude-opus-5-1", "claude-opus-5-2-20250514"]),
      "claude-opus-5-2-20250514",
    );
    assert.equal(
      await resolve("opus", ["claude-opus-5-1001-20250514", "claude-opus-6"]),
      "claude-opus-6",
    );
  });

  void it("prefers the latest snapshot and the undated alias whatever the order", async () => {
    for (const ids of [
      ["claude-opus-5-2-20250514", "claude-opus-5-2-20251001"],
      ["claude-opus-5-2-20251001", "claude-opus-5-2-20250514"],
    ])
      assert.equal(await resolve("opus", ids), "claude-opus-5-2-20251001");
    assert.equal(
      await resolve("opus", ["claude-opus-5-5-20260922", "claude-opus-5-5"]),
      "claude-opus-5-5",
    );
  });

  void it("never sends the prompt twice to the same resolved model", async () => {
    const posts = [];
    const fetchImpl = async (url, init) => {
      if (String(url).endsWith("/v1/models"))
        return {
          ok: true,
          status: 200,
          json: async () => ({ data: [{ id: "gpt-6.2-sol" }] }),
        };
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

  void it("refuses a redirected model list and reports the lookup", async () => {
    let listing;
    const fetchImpl = async (url, init) => {
      if (String(url).endsWith("/v1/models")) {
        listing = init;
        throw new TypeError("redirect mode is set to error");
      }
      return { ok: false, status: 500, text: async () => "{}" };
    };
    await assert.rejects(
      complete({ effort: "high", fallback: "sol", model: "a" }, "x", {
        env,
        fetchImpl,
      }),
      /could not list models to resolve "sol"/u,
    );
    assert.equal(listing.redirect, "error");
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

  void it("treats a stalled model list as a lookup failure, not a review timeout", async () => {
    const fetchImpl = async (url) => {
      if (String(url).endsWith("/v1/models"))
        return {
          ok: true,
          status: 200,
          json: async () => {
            const error = new Error("aborted");
            error.name = "TimeoutError";
            throw error;
          },
        };
      return { ok: false, status: 500, text: async () => "{}" };
    };
    await assert.rejects(
      complete({ effort: "high", fallback: "sol", model: "a" }, "x", {
        env,
        fetchImpl,
      }),
      /no reviewer model answered.*timed out after 30000 ms/u,
    );
  });

  void it("treats only sol and opus as families", async () => {
    let posted;
    const fetchImpl = async (url, init) => {
      if (String(url).endsWith("/v1/models")) assert.fail("no lookup");
      posted = JSON.parse(init.body).model;
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            choices: [{ finish_reason: "stop", message: { content: "ok" } }],
          }),
      };
    };
    await complete({ effort: "high", model: "constructor" }, "x", {
      env,
      fetchImpl,
    });
    assert.equal(posted, "constructor");
  });

  void it("resolves sol to the newest Sol", async () => {
    assert.equal(
      await resolve("sol", [
        "gpt-5.6-sol",
        "gpt-6.2-sol",
        "gpt-6.1-sol",
        "gpt-6.2-astra",
        "developer/gpt-7-sol",
      ]),
      "gpt-6.2-sol",
    );
    assert.equal(
      await resolve("sol", ["gpt-6.10-sol", "gpt-6.9-sol"]),
      "gpt-6.10-sol",
    );
  });
});
