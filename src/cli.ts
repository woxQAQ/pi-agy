import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { clampThinkingLevel, type Api, type Model, type SimpleStreamOptions } from "@earendil-works/pi-ai";

const agent = `---
name: pi-agy
description: Respond to a Pi conversation.
excludeDefaultComponents: true
inheritCustomizations: false
tools: []
---
`;

interface Result {
  status: string;
  response: string;
  error?: string;
  usage?: {
    input_tokens: number;
    output_tokens: number;
    thinking_tokens?: number;
    cache_read_tokens?: number;
    total_tokens: number;
  };
}

export async function runAgy(
  model: Model<Api>,
  payload: { system: string; messages: unknown[] },
  options: SimpleStreamOptions,
  onStart: () => void,
  onText: (delta: string) => void,
): Promise<Result> {
  // The CLI may keep retrying even after its print timeout has fired.
  const deadline = AbortSignal.timeout(options.timeoutMs || 300_000);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  signal.throwIfAborted();
  const cwd = await mkdtemp(join(tmpdir(), "pi-agy-"));
  try {
    const agents = join(cwd, ".agents", "agents");
    await mkdir(agents, { recursive: true });
    await writeFile(join(agents, "pi-agy.md"), agent + payload.system, { mode: 0o600 });
    const input = JSON.stringify({ event: "user", message: { content: JSON.stringify(payload.messages) } });
    const level = clampThinkingLevel(model, options.reasoning ?? "off");
    const cliModel = model.thinkingLevelMap?.[level] ?? model.id;
    const args = [
      "--agent", "pi-agy", "--model", cliModel, "--disable-slash-commands",
      "--settings", '{"toolPermission":"strict"}',
      "--input-format", "stream-json", "--output-format", "stream-json",
    ];
    signal.throwIfAborted();
    const child = spawn("agy", args, { cwd, env: { ...process.env, ...options.env } });
    let stderr = "";
    let failure: Error | undefined;
    const closed = new Promise<number | null>(resolve => {
      child.on("error", error => { failure = error; });
      child.stdin.on("error", error => { failure = error; });
      child.stderr.setEncoding("utf8").on("data", chunk => { stderr = (stderr + chunk).slice(-2048); });
      child.once("close", resolve);
    });
    const cancel = () => child.kill("SIGKILL");
    signal.addEventListener("abort", cancel, { once: true });
    try {
      const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
      let result: Result | undefined;
      let initialized = false;
      for await (const line of lines) {
        signal.throwIfAborted();
        if (!line.trim()) continue;
        if (!initialized) {
          await options.onResponse?.({ status: 200, headers: {} }, model);
        }
        let event;
        try { event = JSON.parse(line); }
        catch { throw new Error("Invalid JSON in agy stream"); }
        await options.onProviderStreamEvent?.(event, model);
        if (result) throw new Error("Unexpected data after agy result");
        if (event.event === "result") {
          result = event.result;
        } else if (!initialized) {
          const init = event.init;
          if (event.event !== "init" || init?.agent !== "pi-agy" ||
              init.model !== cliModel || init.permission_mode !== "strict") {
            throw new Error("agy did not confirm the requested agent, model and strict permissions");
          }
          signal.throwIfAborted();
          initialized = true;
          onStart();
          child.stdin.end(input + "\n");
        } else if (event.event === "step_update") {
          const step = event.step_update;
          if (step.step_type === "tool") throw new Error("Unexpected native agy tool call");
          if (step.step_type === "agent_response" && step.text_delta) {
            if (typeof step.text_delta !== "string") throw new Error("Invalid agy text delta");
            onText(step.text_delta);
          }
        }
      }
      const code = await closed;
      signal.throwIfAborted();
      if (result?.error) throw new Error(result.error);
      if (failure) throw failure;
      if (code !== 0) throw new Error(stderr.trim() || `agy exited with code ${code}`);
      if (!result) throw new Error("agy stream ended without a result");
      if (result.status !== "SUCCESS") throw new Error(`agy status: ${result.status}`);
      if (!initialized || typeof result.response !== "string") throw new Error("Incomplete agy response");
      return result;
    } finally {
      signal.removeEventListener("abort", cancel);
      if (child.exitCode === null && child.signalCode === null) cancel();
      await closed;
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
