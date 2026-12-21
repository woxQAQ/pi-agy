import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { createProvider, type Model } from "@earendil-works/pi-ai";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { streamAgy } from "./stream.ts";

const cacheLifetime = 60 * 60 * 1000;

function parseModels(output: string): Model<"agy-cli">[] {
  const models = new Map<string, Model<"agy-cli">>();
  for (const line of output.split(/\r?\n/)) {
    const [id, name] = line.trim().split("\t");
    if (!id || !name || /\s/.test(id)) continue;
    models.set(id, {
      id, name, provider: "agy", api: "agy-cli", baseUrl: "cli://agy",
      input: ["text"],
      // Effort is part of the model ID. The CLI reports neither limits nor prices.
      reasoning: false, contextWindow: 128000, maxTokens: 16384,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    });
  }
  if (!models.size) throw new Error("agy models returned no models. Check agy login.");
  return [...models.values()];
}

export default async function (pi: ExtensionAPI) {
  const cache = join(getAgentDir(), "cache", "pi-agy.json");

  function register(models: Model<"agy-cli">[]) {
    pi.registerProvider(createProvider({
      id: "agy",
      name: "Antigravity CLI",
      auth: { apiKey: {
        name: "agy login",
        async resolve() { return { auth: {}, source: "agy login" }; },
      } },
      models,
      api: { stream: streamAgy, streamSimple: streamAgy },
    }));
  }

  async function refresh(signal?: AbortSignal) {
    const { stdout } = await promisify(execFile)("agy", ["models"], {
      encoding: "utf8", timeout: 15000, signal,
    });
    const models = parseModels(stdout);
    register(models);
    // A read-only Pi configuration should still support live discovery.
    try {
      await mkdir(dirname(cache), { recursive: true });
      await writeFile(cache, JSON.stringify({ time: Date.now(), stdout }), { mode: 0o600 });
    } catch { /* caching is optional */ }
    return models.length;
  }

  pi.registerCommand("agy-refresh", {
    description: "Reload available Antigravity models from agy models",
    async handler(_, ctx) {
      const count = await refresh(ctx.signal);
      ctx.ui.notify(`agy: ${count} models`, "info");
    },
  });

  let cached: Model<"agy-cli">[] | undefined;
  try {
    const { time, stdout } = JSON.parse(await readFile(cache, "utf8"));
    cached = parseModels(stdout);
    if (Date.now() - time < cacheLifetime || process.env.PI_OFFLINE) return register(cached);
  } catch { /* cold or invalid cache */ }
  if (process.env.PI_OFFLINE) return;
  try {
    await refresh();
  } catch (error) {
    if (cached) register(cached);
    console.warn(`[pi-agy] ${error instanceof Error ? error.message : error}. Check agy login, then /agy-refresh.`);
  }
}
