import {
  calculateCost, createAssistantMessageEventStream,
  type AssistantMessage, type SimpleStreamOptions, type StreamFunction, type Api, type TextContent,
} from "@earendil-works/pi-ai";
import { runAgy } from "./cli.ts";
import { encodeRequest, requestFor } from "./prompt.ts";

export const streamAgy: StreamFunction<Api, SimpleStreamOptions> = (model, context, options = {}) => {
  const stream = createAssistantMessageEventStream();
  const partial: AssistantMessage = {
    role: "assistant", api: model.api, provider: model.provider, model: model.id,
    timestamp: Date.now(), stopReason: "pending", content: [],
    usage: {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
  const block = { contentIndex: 0, partial };
  let text: TextContent | undefined;
  function emitText(delta: string) {
    if (!delta) return;
    if (!text) {
      text = { type: "text", text: "" };
      partial.content.push(text);
      stream.push({ type: "text_start", ...block });
    }
    text.text += delta;
    stream.push({ type: "text_delta", delta, ...block });
  }

  async function run() {
    const { payload, marker, parseCall } = requestFor(context, options.toolChoice !== "none");
    const replacement = await options.onPayload?.(payload, model);
    const request = encodeRequest(replacement === undefined ? payload : replacement);
    let pending = "";
    const result = await runAgy(model, request, options, () => stream.push({ type: "start", partial }), delta => {
      if (!marker || text) return emitText(delta);
      // Hold only a possible tool request. A marker inside ordinary prose is inert.
      pending += delta;
      const prefix = pending.trimStart();
      if (marker.startsWith(prefix) || prefix.startsWith(marker)) return;
      emitText(pending);
      pending = "";
    }, new Set(payload.tools.map(tool => tool.name)));

    const usage = result.usage;
    if (usage) {
      const cacheRead = usage.cache_read_tokens ?? 0;
      partial.usage = {
        ...partial.usage, cacheRead, input: Math.max(0, usage.input_tokens - cacheRead),
        output: usage.output_tokens, reasoning: usage.thinking_tokens, totalTokens: usage.total_tokens,
      };
      calculateCost(model, partial.usage);
    }

    const response = result.response;
    const received = text?.text ?? pending;
    if (response.startsWith(received)) {
      if (text) emitText(response.slice(received.length));
      else pending = response;
    } else if (response.trim() !== received.trim()) {
      throw new Error("agy result does not match the streamed response");
    }

    if (marker && pending.trimStart().startsWith(marker)) {
      const toolCall = parseCall(pending.trimStart().slice(marker.length));
      partial.content.push(toolCall);
      stream.push({ type: "toolcall_start", ...block });
      stream.push({ type: "toolcall_delta", delta: JSON.stringify(toolCall.arguments), ...block });
      stream.push({ type: "toolcall_end", toolCall, ...block });
      partial.stopReason = "toolUse";
    } else {
      emitText(pending);
      partial.stopReason = "stop";
    }
  }

  void run().catch(error => {
    partial.stopReason = options.signal?.aborted ? "aborted" : "error";
    partial.errorMessage = error instanceof Error ? error.message : String(error);
  }).finally(() => {
    if (text) stream.push({ type: "text_end", content: text.text, ...block });
    const reason = partial.stopReason;
    if (reason === "stop" || reason === "toolUse") {
      stream.push({ type: "done", reason, message: partial });
    } else {
      stream.push({ type: "error", reason: reason === "aborted" ? "aborted" : "error", error: partial });
    }
    stream.end();
  });
  return stream;
};
