/**
 * Claude Sonnet LLM Implementation
 * 
 * Drop-in replacement for openaiLLM.ts that calls the Anthropic API.
 * Uses claude-sonnet-4-20250514 for all extraction calls (fast, cheap, great at structured output).
 * Maintains the same InvokeParams/InvokeResult interface so all existing code works unchanged.
 * 
 * Falls back to OpenAI if ANTHROPIC_API_KEY is not set.
 */

import { type InvokeParams, type InvokeResult, type Message, type Role } from "./llm";
import { ENV } from "./env";

const CLAUDE_MODEL = "claude-sonnet-4-20250514";

// Cost tracking (Sonnet: $3/M input, $15/M output)
let totalCalls = 0;
let totalCost = 0;
let totalErrors = 0;
let totalInputTokens = 0;
let totalOutputTokens = 0;

/**
 * Convert OpenAI-style messages to Anthropic format
 * Anthropic uses a separate system parameter and different content structure
 */
function convertMessages(messages: Message[]): {
  system: string | undefined;
  anthropicMessages: Array<{ role: "user" | "assistant"; content: string | Array<any> }>;
} {
  let system: string | undefined;
  const anthropicMessages: Array<{ role: "user" | "assistant"; content: string | Array<any> }> = [];

  for (const msg of messages) {
    if (msg.role === "system") {
      // Anthropic uses a top-level system parameter
      const content = typeof msg.content === "string"
        ? msg.content
        : Array.isArray(msg.content)
          ? msg.content.map(c => typeof c === "string" ? c : ("text" in c ? c.text : "")).join("\n")
          : String(msg.content);
      system = system ? `${system}\n\n${content}` : content;
      continue;
    }

    // Map role: tool/function → user in Anthropic's format
    const role = (msg.role === "user" || msg.role === "tool" || msg.role === "function")
      ? "user" as const
      : "assistant" as const;

    let content: string | Array<any>;

    if (typeof msg.content === "string") {
      content = msg.content;
    } else if (Array.isArray(msg.content)) {
      content = msg.content.map(part => {
        if (typeof part === "string") return { type: "text", text: part };
        if (part.type === "text") return { type: "text", text: part.text };
        if (part.type === "image_url") {
          return {
            type: "image",
            source: {
              type: "url",
              url: part.image_url.url,
            },
          };
        }
        return { type: "text", text: JSON.stringify(part) };
      });
    } else {
      content = String(msg.content);
    }

    // Anthropic requires alternating user/assistant. Merge consecutive same-role messages.
    const lastMsg = anthropicMessages[anthropicMessages.length - 1];
    if (lastMsg && lastMsg.role === role) {
      if (typeof lastMsg.content === "string" && typeof content === "string") {
        lastMsg.content = `${lastMsg.content}\n\n${content}`;
      } else {
        const prev = typeof lastMsg.content === "string"
          ? [{ type: "text", text: lastMsg.content }]
          : lastMsg.content;
        const next = typeof content === "string"
          ? [{ type: "text", text: content }]
          : content;
        lastMsg.content = [...prev, ...next];
      }
    } else {
      anthropicMessages.push({ role, content });
    }
  }

  // Anthropic requires first message to be user
  if (anthropicMessages.length > 0 && anthropicMessages[0].role !== "user") {
    anthropicMessages.unshift({ role: "user", content: "Begin." });
  }

  return { system, anthropicMessages };
}

/**
 * Convert Anthropic response_format to Claude's prefill approach
 * Claude doesn't support response_format natively — we enforce JSON via system prompt
 */
function buildJsonInstructions(params: InvokeParams): string {
  const format = params.response_format || params.responseFormat;
  if (!format) return "";

  if (format.type === "json_object") {
    return "\n\nYou MUST respond with valid JSON only. No markdown, no explanation, no code fences. Just the raw JSON object.";
  }

  if (format.type === "json_schema" && format.json_schema) {
    const schema = format.json_schema;
    return `\n\nYou MUST respond with valid JSON matching this exact schema. No markdown, no explanation, no code fences, no preamble. Just the raw JSON object.\n\nSchema name: ${schema.name}\nSchema:\n${JSON.stringify(schema.schema, null, 2)}`;
  }

  return "";
}

/**
 * Convert Anthropic response back to OpenAI-compatible InvokeResult format
 */
function convertResponse(data: any): InvokeResult {
  const textContent = data.content
    ?.filter((block: any) => block.type === "text")
    ?.map((block: any) => block.text)
    ?.join("") || "";

  // Track usage
  const inputTokens = data.usage?.input_tokens || 0;
  const outputTokens = data.usage?.output_tokens || 0;
  totalInputTokens += inputTokens;
  totalOutputTokens += outputTokens;
  // Sonnet pricing: $3/M input, $15/M output
  const cost = (inputTokens * 3 + outputTokens * 15) / 1_000_000;
  totalCost += cost;

  return {
    id: data.id || `claude-${Date.now()}`,
    created: Math.floor(Date.now() / 1000),
    model: data.model || CLAUDE_MODEL,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant" as Role,
          content: textContent,
          tool_calls: undefined,
        },
        finish_reason: data.stop_reason === "end_turn" ? "stop" : (data.stop_reason || "stop"),
      },
    ],
    usage: {
      prompt_tokens: inputTokens,
      completion_tokens: outputTokens,
      total_tokens: inputTokens + outputTokens,
    },
  };
}

/**
 * Invoke Claude Sonnet API
 * Compatible with the existing InvokeParams/InvokeResult interface
 */
export async function invokeLLM(params: InvokeParams, retries = 3): Promise<InvokeResult> {
  // If no Anthropic key, fall back to OpenAI
  if (!ENV.anthropicApiKey) {
    const { invokeLLM: invokeOpenAI } = await import("./openaiLLM");
    return invokeOpenAI(params, retries);
  }

  const { messages, tools } = params;
  const maxTokens = params.maxTokens || params.max_tokens || 8192;

  // Convert messages to Anthropic format
  const { system: baseSystem, anthropicMessages } = convertMessages(messages);
  
  // Add JSON instructions to system prompt if response_format is specified
  const jsonInstructions = buildJsonInstructions(params);
  const system = baseSystem
    ? `${baseSystem}${jsonInstructions}`
    : jsonInstructions || undefined;

  // Build Anthropic request payload
  const payload: Record<string, unknown> = {
    model: CLAUDE_MODEL,
    max_tokens: maxTokens,
    messages: anthropicMessages,
  };

  if (system) {
    payload.system = system;
  }

  // Convert OpenAI tools to Anthropic format if provided
  if (tools && tools.length > 0) {
    payload.tools = tools.map(tool => ({
      name: tool.function.name,
      description: tool.function.description || "",
      input_schema: tool.function.parameters || { type: "object", properties: {} },
    }));
  }

  // Retry loop with exponential backoff
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      totalCalls++;

      const response = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": ENV.anthropicApiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify(payload),
      });

      if (!response.ok) {
        const errorText = await response.text();
        const error = new Error(
          `Claude API error (${response.status}): ${errorText}`
        );

        const isRetryable = response.status === 429 || response.status === 529 || response.status >= 500;

        if (isRetryable && attempt < retries) {
          const delay = response.status === 429
            ? 15000 * attempt  // Rate limit: 15s, 30s, 45s
            : Math.pow(2, attempt) * 1000; // Server error: 2s, 4s, 8s
          console.log(`[Claude] ${response.status} error, retrying in ${delay}ms (attempt ${attempt}/${retries})`);
          await new Promise(resolve => setTimeout(resolve, delay));
          continue;
        }

        totalErrors++;
        throw error;
      }

      const data = await response.json();
      return convertResponse(data);

    } catch (error) {
      if (attempt < retries && !(error instanceof Error && error.message.includes("Claude API error"))) {
        const delay = Math.pow(2, attempt) * 1000;
        console.log(`[Claude] Network error, retrying in ${delay}ms (attempt ${attempt}/${retries}):`, error);
        await new Promise(resolve => setTimeout(resolve, delay));
        continue;
      }
      totalErrors++;
      throw error;
    }
  }

  throw new Error("Claude invocation failed after all retries");
}

/**
 * Get Claude LLM statistics
 */
export function getClaudeStats() {
  return {
    totalCalls,
    totalCost: `$${totalCost.toFixed(4)}`,
    totalErrors,
    totalInputTokens,
    totalOutputTokens,
    errorRate: totalCalls > 0 ? (totalErrors / totalCalls * 100).toFixed(2) + "%" : "0%",
    avgCostPerCall: totalCalls > 0 ? `$${(totalCost / totalCalls).toFixed(4)}` : "$0",
  };
}

/**
 * Reset statistics
 */
export function resetClaudeStats() {
  totalCalls = 0;
  totalCost = 0;
  totalErrors = 0;
  totalInputTokens = 0;
  totalOutputTokens = 0;
}

// Re-export types for consumers
export type { InvokeParams, InvokeResult };
