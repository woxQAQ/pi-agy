import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";

const dir = mkdtempSync(join(tmpdir(), "test-pi-agy-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const env = {
  ...process.env,
  PI_CODING_AGENT_DIR: join(dir, "agent"),
  PI_OFFLINE: undefined,
  TMPDIR: dir,
  PATH: resolve("test/fixtures") + ":" + process.env.PATH,
};

mkdirSync(env.PI_CODING_AGENT_DIR);
writeFileSync(join(env.PI_CODING_AGENT_DIR, "settings.json"), JSON.stringify({ retry: { enabled: false } }));
const flags = ["-ne", "-e", ".", "--no-mcp", "--no-skills", "--no-session"];

function pi(...args: string[]) {
  const run = spawnSync("pi", [...flags, ...args], {
    env, encoding: "utf8", timeout: 10000, maxBuffer: 8 * 1024 * 1024,
  });
  if (run.error) throw run.error;
  expect(readdirSync(dir).filter(name => name.startsWith("pi-agy-"))).toEqual([]);
  return run;
}

function turn(prompt: string, tools = false, model = "agy/test") {
  const run = pi("--mode", "json", "--model", model, "--system-prompt", "test-system",
    ...(tools ? ["--tools", "read"] : ["--no-tools"]), "-p", prompt);
  const events = run.stdout.trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
  const messages = events.filter(e => e.type === "message_end" && e.message.role === "assistant")
    .map(e => e.message);
  if (!messages.length) throw new Error(run.stderr || run.stdout);
  return { messages, events };
}

test("Pi discovers the CLI catalog and reuses it offline", () => {
  for (const flags of [[], ["--offline"]]) {
    const output = pi(...flags, "--list-models", "agy").stdout;
    const models = output.split("\n").filter(line => line.startsWith("agy ")).map(line => line.split(/\s+/)[1]);
    expect(models).toEqual(["orchestrator", "orchestrator-neon", "test"]);
  }
});

test("Pi routes thinking levels to discovered CLI variants and preserves standalone models", () => {
  for (const [selection, expected] of [
    ["test:low", "test-low"], ["test:high", "test-high"], ["test:xhigh", "test-xhigh"],
    ["test:medium", "test-high"], ["orchestrator-neon", "orchestrator-neon"],
  ]) {
    const { messages } = turn("which-model", false, "agy/" + selection);
    expect(messages[0].model).toBe(selection.split(":")[0]);
    expect(messages[0].content[0].text).toBe(expected);
  }
});

test("Pi executes read and returns the result to the next agy turn", () => {
  const { messages, events } = turn("tool", true);
  expect(messages.map(m => m.stopReason)).toEqual(["toolUse", "stop"]);
  expect(events.filter(e => e.type === "tool_execution_start").map(e => e.toolName)).toEqual(["read"]);
  expect(messages[1].content[0].text).toBe("pi-agy");
});

test("long transcripts retain the latest results and tool protocol within the CLI byte limit", () => {
  for (let i = 1; i <= 5; i++) {
    writeFileSync(join(dir, "output-" + i), '测"'.repeat(8200) + "最新结果-" + i);
  }
  const { messages, events } = turn("long-session", true);
  expect(events.filter(e => e.type === "tool_execution_start")).toHaveLength(5);
  expect(messages.at(-1).content[0].text).toBe("complete");
}, 15000);

test("oversized user input fails explicitly and bare JSON stays inert", () => {
  const overflow = turn('"'.repeat(98000));
  expect(overflow.messages[0].errorMessage).toContain("request_too_large");
  const bare = turn("bare-json", true);
  expect(bare.messages[0].stopReason).toBe("stop");
  expect(JSON.parse(bare.messages[0].content[0].text).name).toBe("read");
  expect(bare.events.some(e => e.type === "tool_execution_start")).toBe(false);
}, 15000);

test("Pi executes only the corrected request after agy rejects an unknown Pi tool", () => {
  for (const prompt of ["native-rejected", "native-done-only"]) {
    const { messages, events } = turn(prompt, true);
    const calls = events.filter(e => e.type === "tool_execution_start");
    expect(calls.map(e => [e.toolName, e.args])).toEqual([["read", { path: "package.json" }]]);
    expect(messages[1].content[0].text).toBe("pi-agy");
  }
});

test("other native calls cannot trigger a second execution through Pi", () => {
  for (const status of ["denied", "completed", "unavailable", "incomplete", "repeat", "empty", "mismatch"]) {
    const { messages, events } = turn("native-" + status, true);
    expect(messages[0].stopReason).toBe("error");
    expect(messages[0].errorMessage).toContain("native agy tool call");
    expect(events.some(e => e.type === "tool_execution_start")).toBe(false);
  }
}, 15000);

test("streaming preserves Unicode, final-only and empty replies and accounts for cached tokens", () => {
  for (const prompt of ["text", "final-only", "empty"]) {
    const { messages } = turn(prompt);
    expect(messages[0].stopReason).toBe("stop");
    expect(messages[0].content.map((c: {text: string}) => c.text).join("")).toBe(prompt === "empty" ? "" : "你好🌍");
    expect(messages[0].usage).toMatchObject({ input: 80, cacheRead: 10, output: 7, reasoning: 3, totalTokens: 97 });
  }
});

test("resource exhaustion keeps the upstream error and identifies the selected CLI variant", () => {
  const { messages } = turn("limited", false, "agy/test:high");
  expect(messages[0].stopReason).toBe("error");
  expect(messages[0].errorMessage).toContain("RESOURCE_EXHAUSTED (code 429)");
  expect(messages[0].errorMessage).toContain("test-high");
  expect(messages[0].errorMessage).toContain("agy usage");
  expect(messages[0].errorMessage).not.toContain("agy login");
});

test("bad streams, failed results and unavailable tools cannot complete as successful turns", () => {
  for (const [prompt, reason] of [
    ["broken", "Invalid JSON"], ["truncated", "without a result"],
    ["failure", "context_length_exceeded"], ["forbidden", "unavailable Pi tool"],
  ]) {
    const { messages, events } = turn(prompt, prompt === "forbidden");
    expect(messages[0].stopReason).toBe("error");
    expect(messages[0].errorMessage).toContain(reason);
    expect(events.some(e => e.type === "tool_execution_start")).toBe(false);
  }
}, 20000);

test("aborting in Pi stops the CLI and removes its temporary workspace", async () => {
  const child = spawn("pi", [...flags, "--mode", "rpc", "--model", "agy/test",
    "--system-prompt", "test-system", "--no-tools"], { env, timeout: 8000 });
  try {
    const lines = createInterface({ input: child.stdout });
    child.stdin.write('{"type":"prompt","message":"abort"}\n');
    for await (const line of lines) {
      const event = JSON.parse(line);
      if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
        child.stdin.write('{"type":"abort"}\n');
      }
      if (event.type === "message_end" && event.message.role === "assistant") {
        expect(event.message.stopReason).toBe("aborted");
        expect(readdirSync(dir).some(name => name.startsWith("pi-agy-"))).toBe(false);
        return;
      }
    }
    throw new Error("No aborted message");
  } finally {
    child.kill();
  }
}, 10000);
