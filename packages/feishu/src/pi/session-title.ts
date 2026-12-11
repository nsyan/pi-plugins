/**
 * 会话自动命名（pi-web「生成标题」同款移植，行为逐字对齐）：
 * 把会话压成一段纯文本 transcript（每轮 user 全文 + assistant 开头，工具流量全部丢弃，
 * 总量有预算上限），用会话当前模型发一次独立请求（不复用会话前缀、不写缓存、关思考）
 * 起一个标题，再走 setSessionName 落盘。
 *
 * 依赖说明：pi-ai 是宿主（pi-coding-agent）的依赖，与宿主同属 host-provided 包——
 * 只声明在 devDependencies（供 typecheck/单测），运行时经 loadPiAi() 从宿主树解析，
 * 绝不自带一份（与 loadHostSdk 同一条硬规则）。
 */
import { randomUUID } from "node:crypto";
import type { Agent, AgentMessage, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type {
  Api,
  AssistantMessage,
  Context,
  Model,
  SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { loadPiAi } from "./host-sdk.js";

const TITLE_TIMEOUT_MS = 90_000;
const TITLE_MAX_TOKENS = 256;
const MAX_TITLE_LENGTH = 80;

// 每条消息的字数上限。起标题需要：用户要过什么（每一轮 user，包括中途转向），
// 以及最后答出了什么；中间的回复只要第一行。工具调用与结果直接丢掉：
// 它们占 token 大头，却说明不了意图。
const USER_CHARS = 800;
const ASSISTANT_CHARS = 300;
const LAST_ASSISTANT_CHARS = 600;
const SUMMARY_CHARS = 600;
// 全文预算。没有它 transcript 会随会话变长无限增长，
// 长会话起一次标题比重放缓存前缀还贵。
const TRANSCRIPT_CHARS = 6000;
// 预算里留给开头轮次的份额。会话往往开头说目标、后面全是例行跟屁虫，
// 把预算全给最新轮次，会给「刚做完杂活的会话」起出一个杂活标题。
const TRANSCRIPT_HEAD_CHARS = Math.round(TRANSCRIPT_CHARS * 0.4);

const TITLE_SYSTEM_PROMPT =
  "You name chat sessions from a transcript. Reply with the title only.";

const ELISION = "[…]";
const IMAGE_PLACEHOLDER = "[image]";

const TITLE_PROMPT = `Create a concise title for this session based on the conversation above.

Requirements:
- Match the primary language used by the user.
- Describe the user's concrete goal or the outcome, not the act of chatting.
- Use 4-12 words for space-separated languages, or 8-24 characters for CJK text when practical.
- Do not call any tools.
- Return only the title as plain text, with no quotes, label, markdown, or explanation.`;

export interface GeneratedSessionTitle {
  title: string;
  usage?: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
  };
}

export interface TitleRequest {
  model: Model<Api>;
  context: Context;
  options: SimpleStreamOptions;
}

/**
 * 起标题是个短分类任务，思考只会添延迟和 token：用模型实际支持的最低档。
 * Gemini 拒绝 "minimal"（SDK 在关思考时就发这个档），所以跳到下一个支持档。
 */
export async function resolveTitleThinkingLevel(model: Model<Api>): Promise<ThinkingLevel> {
  if (!model.reasoning) return "off";
  const { getSupportedThinkingLevels } = await loadPiAi();
  // getSupportedThinkingLevels 按成本升序给出支持档位。
  const supported = getSupportedThinkingLevels(model);
  const rejectsMinimal = model.api === "google-generative-ai" || /gemini/i.test(model.id);
  const usable = rejectsMinimal ? supported.filter((level) => level !== "off" && level !== "minimal") : supported;
  return usable[0] ?? supported[0] ?? "off";
}

/**
 * 起标题的一次性流选项。与 compact 的摘要同思路：短 system prompt、单条 user、
 * 不带工具、全新 sessionId、cacheRetention "none"。请求又小又独特，
 * 复用活会话前缀没收益，写一份没人读的缓存也是浪费。
 */
export async function buildTitleRequest(source: Agent, transcript: string): Promise<TitleRequest> {
  const model = source.state.model;
  const thinkingLevel = await resolveTitleThinkingLevel(model);
  return {
    model,
    context: {
      systemPrompt: TITLE_SYSTEM_PROMPT,
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: `${transcript}\n\n${TITLE_PROMPT}` }],
          timestamp: Date.now(),
        },
      ],
    },
    options: {
      maxTokens: TITLE_MAX_TOKENS,
      cacheRetention: "none",
      sessionId: randomUUID(),
      transport: source.transport,
      thinkingBudgets: source.thinkingBudgets,
      maxRetryDelayMs: source.maxRetryDelayMs,
      ...(thinkingLevel !== "off" ? { reasoning: thinkingLevel } : {}),
    },
  };
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  let images = 0;
  for (const block of content) {
    if (typeof block !== "object" || block === null) continue;
    const type = (block as { type?: string }).type;
    if (type === "text" && typeof (block as { text?: unknown }).text === "string") {
      parts.push((block as { text: string }).text);
    } else if (type === "image") {
      images += 1;
    }
  }
  const text = parts.join("\n").trim();
  if (images === 0) return text;
  const marker = images === 1 ? IMAGE_PLACEHOLDER : `${IMAGE_PLACEHOLDER} ×${images}`;
  return text ? `${text}\n${marker}` : marker;
}

function clip(text: string, max: number): string {
  const characters = Array.from(text);
  return characters.length <= max ? text : `${characters.slice(0, max).join("")}…`;
}

/**
 * 标题需要的是「会话开头立的目标」和「最后到达的结果」。中间部分才是让长会话
 * 变贵的元凶，所以掐头去尾留两端：成本和延迟不再随会话长度增长。
 */
function boundTranscript(lines: string[]): string {
  const joined = lines.join("\n\n");
  if (joined.length <= TRANSCRIPT_CHARS || lines.length < 2) return joined;

  const head: string[] = [];
  let used = ELISION.length + 4;
  let next = 0;
  // 第一行无论多长都保留（会话的目标通常在这）。
  for (; next < lines.length; next++) {
    const size = used + lines[next].length + 2;
    if (head.length > 0 && size > TRANSCRIPT_HEAD_CHARS) break;
    head.push(lines[next]);
    used = size;
  }

  const tail: string[] = [];
  for (let i = lines.length - 1; i >= next; i--) {
    const size = used + lines[i].length + 2;
    if (size > TRANSCRIPT_CHARS) break;
    tail.unshift(lines[i]);
    used = size;
  }

  // 其实全装下了：预算只是被拼接吓到了。
  if (next + tail.length >= lines.length) return joined;
  return [...head, ELISION, ...tail].join("\n\n");
}

function lineForMessage(message: AgentMessage, lastAssistant?: AgentMessage): string | undefined {
  if (message.role === "compactionSummary" || message.role === "branchSummary") {
    const summary = message.summary.trim();
    if (!summary) return undefined;
    return `[Earlier summary] ${clip(summary, SUMMARY_CHARS)}`;
  }
  if (message.role === "custom") {
    const text = textOf(message.content).trim();
    return text ? `User: ${clip(text, USER_CHARS)}` : undefined;
  }
  if (message.role === "bashExecution") {
    const command = message.command.trim();
    return command ? `User: ${clip(`Ran \`${command}\``, USER_CHARS)}` : undefined;
  }
  if (message.role !== "user" && message.role !== "assistant") return undefined;
  const text = textOf(message.content).trim();
  if (!text) return undefined;
  if (message.role === "user") return `User: ${clip(text, USER_CHARS)}`;
  return `Assistant: ${clip(text, message === lastAssistant ? LAST_ASSISTANT_CHARS : ASSISTANT_CHARS)}`;
}

/** 把会话压成给标题模型读的纯文本 transcript。 */
export function buildTitleTranscript(messages: AgentMessage[]): string {
  let lastAssistant: AgentMessage | undefined;
  for (const message of messages) {
    if (message.role === "assistant" && textOf(message.content).trim()) lastAssistant = message;
  }

  const lines: string[] = [];
  for (const message of messages) {
    const line = lineForMessage(message, lastAssistant);
    if (line) lines.push(line);
  }
  return boundTranscript(lines);
}

function stripWrappingQuotes(value: string): string {
  const pairs: Array<[string, string]> = [
    ['"', '"'],
    ["'", "'"],
    ["`", "`"],
    ["\u201c", "\u201d"],
    ["\u300c", "\u300d"],
    ["\u300e", "\u300f"],
  ];
  for (const [start, end] of pairs) {
    if (value.startsWith(start) && value.endsWith(end) && value.length > start.length + end.length) {
      return value.slice(start.length, -end.length).trim();
    }
  }
  return value;
}

export function parseGeneratedSessionTitle(raw: string): string {
  let value = raw.trim();
  const fenced = value.match(/^```(?:json|text)?\s*([\s\S]*?)\s*```$/i);
  if (fenced) value = fenced[1].trim();

  if (value.startsWith("{")) {
    try {
      const parsed = JSON.parse(value) as { title?: unknown };
      if (typeof parsed.title === "string") value = parsed.title.trim();
    } catch {
      // 落到下面的纯文本清洗。
    }
  }

  value = value.split(/\r?\n/, 1)[0] ?? "";
  value = value.replace(/^(?:session\s+title|title|标题)\s*[:：-]\s*/i, "");
  value = stripWrappingQuotes(value).replace(/\s+/g, " ").trim();
  value = value.replace(/[。.!]+$/u, "").trim();

  if (!/[\p{L}\p{N}]/u.test(value)) {
    throw new Error("The model did not return a usable session title");
  }

  const characters = Array.from(value);
  if (characters.length > MAX_TITLE_LENGTH) {
    value = characters.slice(0, MAX_TITLE_LENGTH).join("").trim();
  }
  return value;
}

function titleFromAssistant(message: AssistantMessage): GeneratedSessionTitle {
  if (message.stopReason === "error") {
    throw new Error(message.errorMessage || "The title model request failed");
  }
  if (message.stopReason === "aborted") {
    throw new Error("Session title generation timed out");
  }
  const text = message.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n")
    .trim();
  if (!text) throw new Error("The model did not return a session title");
  return {
    title: parseGeneratedSessionTitle(text),
    ...(message.usage
      ? {
          usage: {
            input: message.usage.input,
            output: message.usage.output,
            cacheRead: message.usage.cacheRead,
            cacheWrite: message.usage.cacheWrite,
            total: message.usage.totalTokens,
          },
        }
      : {}),
  };
}

export async function generateSessionTitle(source: AgentSession): Promise<GeneratedSessionTitle> {
  const sourceAgent = source.agent;
  // 就用此刻会话里已有的内容。transcript 是给模型读一次的纯文本，
  // 某一轮还在跑只意味着最新回复不在里面——没什么可等的。
  const transcript = buildTitleTranscript([...sourceAgent.state.messages]);
  if (!transcript.trim()) {
    throw new Error("The session has no usable text to name");
  }

  const { model, context, options } = await buildTitleRequest(sourceAgent, transcript);
  const apiKey = await sourceAgent.getApiKey?.(model.provider);
  const controller = new AbortController();
  const requestOptions: SimpleStreamOptions = {
    ...options,
    signal: controller.signal,
    ...(apiKey ? { apiKey } : {}),
  };

  const timeout = setTimeout(() => controller.abort(), TITLE_TIMEOUT_MS);

  try {
    // provider 从 transcript 开头的 system 消息里读 prompt。
    const piAi = await loadPiAi();
    const stream = await sourceAgent.streamFunction(model, piAi.normalizeContext(context), requestOptions);
    return titleFromAssistant(await stream.result());
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error("Session title generation timed out");
    }
    throw error;
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}
