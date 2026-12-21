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
    env, encoding: "utf8", timeout: 10000,
  });
  if (run.error) throw run.error;
  expect(readdirSync(dir).filter(name => name.startsWith("pi-agy-"))).toEqual([]);
  return run;
}

function turn(prompt: string, tools = false) {
  const run = pi("--mode", "json", "--model", "agy/test-low", "--system-prompt", "test-system",
    ...(tools ? ["--tools", "read"] : ["--no-tools"]), "-p", prompt);
  const events = run.stdout.trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
  const messages = events.filter(e => e.type === "message_end" && e.message.role === "assistant")
    .map(e => e.message);
  if (!messages.length) throw new Error(run.stderr || run.stdout);
  return { messages, events };
}

test("Pi discovers the CLI catalog and reuses it offline", () => {
  expect(pi("--list-models", "agy").stdout).toContain("test-low");
  expect(pi("--offline", "--list-models", "agy").stdout).toContain("test-high");
});

test("Pi executes read and returns the result to the next agy turn", () => {
  const { messages, events } = turn("tool", true);
  expect(messages.map(m => m.stopReason)).toEqual(["toolUse", "stop"]);
  expect(events.filter(e => e.type === "tool_execution_start").map(e => e.toolName)).toEqual(["read"]);
  expect(messages[1].content[0].text).toBe("pi-agy");
});

test("streaming preserves Unicode, final-only and empty replies and accounts for cached tokens", () => {
  for (const prompt of ["text", "final-only", "empty"]) {
    const { messages } = turn(prompt);
    expect(messages[0].stopReason).toBe("stop");
    expect(messages[0].content.map((c: {text: string}) => c.text).join("")).toBe(prompt === "empty" ? "" : "你好🌍");
    expect(messages[0].usage).toMatchObject({ input: 80, cacheRead: 10, output: 7, reasoning: 3, totalTokens: 97 });
  }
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
  const child = spawn("pi", [...flags, "--mode", "rpc", "--model", "agy/test-low",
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
