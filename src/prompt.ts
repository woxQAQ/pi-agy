import { randomUUID } from "node:crypto";
import {
  getCurrentSystemPrompt, getCurrentTools, type ToolCall, type TranscriptContext,
} from "@earendil-works/pi-ai";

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
  return { payload: { system, tools, messages, marker, replyFormat }, marker, parseCall };
}
