import { randomUUID } from "node:crypto";
import {
  getCurrentSystemPrompt, getCurrentTools, type ToolCall, type TranscriptContext,
} from "@earendil-works/pi-ai";

// agy 1.6.1 clips the wrapped user request at 192,000 UTF-8 bytes.
const maxRequestBytes = 184_000;
const omittedOutput = "[Earlier tool output omitted to fit the agy input limit. Request it again if needed.]";

export function encodeRequest(payload: unknown): string {
  const content = JSON.stringify(payload);
  if (Buffer.byteLength(content) > maxRequestBytes) {
    throw new Error(`agy request_too_large: input exceeds ${maxRequestBytes} UTF-8 bytes. Compact the session or reduce the current input.`);
  }
  return content;
}

export function requestFor(context: TranscriptContext, allowTools: boolean) {
  const tools = allowTools ? getCurrentTools(context.messages) : [];
  const marker = tools.length ? `PI_CALL_${randomUUID().slice(0, 8)}` : undefined;
  const system = getCurrentSystemPrompt(context.messages);

  const messages = [];
  for (const message of context.messages) {
    if (message.role === "system") continue;
    if (message.role === "assistant") {
      const content = message.content.filter(block => block.type !== "thinking").map(block =>
        block.type === "text" ? { type: "text", text: block.text } :
          { type: "toolCall", id: block.id, name: block.name, arguments: block.arguments });
      if (content.length) messages.push({ role: message.role, content });
      continue;
    }
    const content = typeof message.content === "string" ? message.content : message.content.map(block => {
      if (block.type === "image") throw new Error("agy stream-json only supports text input");
      return block.text;
    }).join("\n");
    messages.push(message.role === "user" ? { role: message.role, content } : {
      role: message.role, toolCallId: message.toolCallId, toolName: message.toolName,
      isError: message.isError, content,
    });
  }

  function parseCall(text: string): ToolCall {
    let call;
    try { call = JSON.parse(text); }
    catch { throw new Error("Invalid tool call JSON from agy"); }
    if (!tools.some(tool => tool.name === call?.name) || !call.arguments ||
        typeof call.arguments !== "object" || Array.isArray(call.arguments)) {
      throw new Error("Invalid or unavailable Pi tool in agy response");
    }
    return { type: "toolCall", id: randomUUID(), name: call.name, arguments: call.arguments };
  }

  // Keep the wire format next to the latest turn even after long tool histories.
  const replyFormat = marker ? `Plain text only. For a Pi tool request write ${marker}{"name":"NAME","arguments":{}}. Never call a native function.` : undefined;
  const payload = { system, tools, marker, messages, replyFormat };
  let excess = Buffer.byteLength(JSON.stringify(payload)) - maxRequestBytes;
  if (excess > 0) {
    // Keep the entire outstanding tool batch. Only copies of historical results
    // are shortened, so Pi retains the original transcript and call IDs.
    const lastRequest = messages.findLastIndex(message => message.role !== "toolResult");
    const replacementBytes = Buffer.byteLength(JSON.stringify(omittedOutput));
    for (let i = 0; i < lastRequest && excess > 0; i++) {
      const message = messages[i];
      if (message.role !== "toolResult") continue;
      const saved = Buffer.byteLength(JSON.stringify(message.content)) - replacementBytes;
      if (saved <= 0) continue;
      message.content = omittedOutput;
      excess -= saved;
    }
  }
  return { payload, marker, parseCall };
}
