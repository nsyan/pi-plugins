import assert from "node:assert/strict";
import test from "node:test";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { convertToLlm } from "@earendil-works/pi-coding-agent";
import {
  buildTitleRequest,
  buildTitleTranscript,
  generateSessionTitle,
  parseGeneratedSessionTitle,
  resolveTitleThinkingLevel,
} from "../src/pi/session-title";

/**
 * 自动命名（pi-web「生成标题」同款移植）的行为回归。
 * 全部用假 agent（不触网络）：streamFunction 直接回填一条 assistant 消息。
 * 行为必须与 pi-web 的 lib/session-title.test.mjs 保持一致——两边同源。
 */

function assistantMessage(text: string) {
  return {
    role: "assistant" as const,
    content: [{ type: "text" as const, text }],
    api: "test",
    provider: "test",
    model: "test-model",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop" as const,
    timestamp: Date.now(),
  };
}

function replyWith(title: string, capture?: (value: any) => void) {
  return (_model: unknown, context: any, options: any) => {
    capture?.({ model: _model, ...context, options, messages: [...context.messages] });
    const stream = createAssistantMessageEventStream();
    queueMicrotask(() => {
      stream.push({ type: "done", reason: "stop", message: assistantMessage(title) } as never);
    });
    return stream;
  };
}

test("清洗模型返回里常见的标题包装", () => {
  assert.equal(parseGeneratedSessionTitle("标题：修复 SSE 重连。"), "修复 SSE 重连");
  assert.equal(parseGeneratedSessionTitle('```json\n{"title":"整理 Session 文件夹"}\n```'), "整理 Session 文件夹");
  assert.equal(parseGeneratedSessionTitle('"Improve worktree session grouping"'), "Improve worktree session grouping");
});

test("没有可用标题的回复要拒绝", () => {
  assert.throws(() => parseGeneratedSessionTitle("```\n---\n```"), /usable session title/);
});

test("一轮还在跑也能命名（读当下已有的内容，不等空闲）", async () => {
  let seen: any;
  let waited = false;
  const sourceAgent = {
    state: {
      systemPrompt: "system",
      model: { provider: "test", id: "test-model" },
      thinkingLevel: "off",
      tools: [],
      messages: [{ role: "user", content: "Implement auto name", timestamp: 1 }],
      isStreaming: true,
    },
    waitForIdle: async () => {
      waited = true;
      await new Promise(() => {});
    },
    convertToLlm: (messages: unknown) => messages,
    streamFunction: replyWith("Name Mid Turn", (value) => (seen = value)),
    sessionId: "source-session-id",
  };

  const result = await generateSessionTitle({ agent: sourceAgent } as never);

  assert.equal(result.title, "Name Mid Turn");
  assert.equal(waited, false, "绝不等待会话空闲");
  // provider 从 transcript 开头的 system 消息读 prompt
  assert.deepEqual(seen.messages.map((m: any) => m.role), ["system", "user"]);
  assert.match(JSON.stringify(seen.messages[0].content), /name chat sessions/);
  assert.match(JSON.stringify(seen.messages[1].content), /Implement auto name/);
});

test("压缩摘要顶掉了所有 user 字面消息时也能命名", async () => {
  let seen: any;
  const sourceAgent = {
    state: {
      systemPrompt: "system",
      model: { provider: "test", id: "test-model" },
      thinkingLevel: "off",
      tools: [],
      messages: [
        { role: "compactionSummary", summary: "The user asked to fix title generation after compaction.", tokensBefore: 100_000, timestamp: 1 },
        assistantMessage("The implementation is complete"),
      ],
    },
    waitForIdle: async () => {},
    convertToLlm,
    streamFunction: replyWith("Title Generation After Compaction", (value) => (seen = value)),
    sessionId: "source-session-id",
  };

  const result = await generateSessionTitle({ agent: sourceAgent } as never);

  assert.equal(result.title, "Title Generation After Compaction");
  assert.match((seen.messages[1].content[0] as { text: string }).text, /fix title generation after compaction/);
});

test("标题请求是独立流：不复用会话前缀、不写缓存、全新 sessionId", async () => {
  const model = { provider: "test", id: "session-model", reasoning: false } as never;
  const source = {
    state: {
      systemPrompt: "cached system prompt",
      model,
      thinkingLevel: "high",
      tools: [{ name: "read", label: "read", description: "Read a file", parameters: {}, execute: async () => ({}) }],
      messages: [{ role: "user", content: "Fix it" }],
    },
    convertToLlm: (value: unknown) => value,
    streamFunction: () => {
      throw new Error("not called");
    },
    sessionId: "source-session-id",
    transport: "sse",
    thinkingBudgets: undefined,
    maxRetryDelayMs: undefined,
  };

  const request = await buildTitleRequest(source as never, "User: Fix it");

  assert.equal(request.model, model);
  assert.equal(request.context.systemPrompt, "You name chat sessions from a transcript. Reply with the title only.");
  assert.notEqual(request.context.systemPrompt, (source.state as { systemPrompt: string }).systemPrompt);
  assert.deepEqual(request.context.messages.map((m) => m.role), ["user"]);
  assert.equal((request.options as Record<string, unknown>).cacheRetention, "none");
  assert.notEqual((request.options as Record<string, unknown>).sessionId, "source-session-id");
  assert.equal((request.options as Record<string, unknown>).transport, "sse");
  assert.equal((request.options as Record<string, unknown>).reasoning, undefined, "非推理模型不给 reasoning 参数");
});

test("用会话模型支持的最低思考档", async () => {
  const source = {
    state: { systemPrompt: "", model: { provider: "test", id: "session-model", reasoning: true, thinkingLevelMap: { off: null } }, thinkingLevel: "high", tools: [], messages: [] },
    streamFunction: () => {},
    sessionId: "source-session-id",
  };

  assert.equal((await buildTitleRequest(source as never, "User: Fix it")).options.reasoning, "minimal");
  assert.equal(await resolveTitleThinkingLevel({ reasoning: false, id: "any-model" } as never), "off");
  // 按 SDK 成本序取最低支持档，不是固定偏好表
  assert.equal(await resolveTitleThinkingLevel({ reasoning: true, id: "r", thinkingLevelMap: { off: null } } as never), "minimal");
  assert.equal(await resolveTitleThinkingLevel({ reasoning: true, id: "r", thinkingLevelMap: { off: null, minimal: null, low: null } } as never), "medium");
  // Gemini 拒绝 "minimal"
  assert.equal(await resolveTitleThinkingLevel({ reasoning: true, id: "gemini-2.5-flash", api: "google-generative-ai" } as never), "low");
});

test("发的是扁平 transcript：不带工具流量，用会话自己的模型", async () => {
  let seen: any;
  const sessionModel = { provider: "big", id: "expensive", reasoning: false };
  const sourceAgent = {
    state: {
      systemPrompt: "a very long cached system prompt",
      model: sessionModel,
      thinkingLevel: "high",
      tools: [{ name: "read", label: "read", description: "Read a file", parameters: {}, execute: async () => ({}) }],
      messages: [
        { role: "user", content: "why is naming so expensive", timestamp: 1 },
        {
          ...assistantMessage("Reading the file"),
          content: [
            { type: "text", text: "Reading the file" },
            { type: "toolCall", id: "call-read", name: "read", arguments: { path: "a.txt" } },
          ],
          stopReason: "toolUse",
        },
        { role: "toolResult", toolCallId: "call-read", toolName: "read", content: [{ type: "text", text: "ENORMOUS TOOL OUTPUT" }], isError: false, timestamp: 2 },
        { role: "user", content: "actually, only count user turns", timestamp: 3 },
        assistantMessage("The cache only helps the session model"),
      ],
    },
    waitForIdle: async () => {},
    convertToLlm,
    streamFunction: replyWith("Session Title Cost", (value) => (seen = value)),
    sessionId: "source-session-id",
  };
  const result = await generateSessionTitle({ agent: sourceAgent } as never);

  assert.equal(result.title, "Session Title Cost");
  assert.equal(seen.model, sessionModel);
  assert.deepEqual(seen.messages.map((m: any) => m.role), ["system", "user"]);
  assert.deepEqual(seen.messages[0].toolsAdded ?? [], []);
  assert.equal(seen.options.cacheRetention, "none");
  assert.notEqual(seen.options.sessionId, "source-session-id");
  const sent = JSON.stringify(seen.messages[1].content);
  assert.match(sent, /why is naming so expensive/);
  assert.match(sent, /only count user turns/);
  assert.match(sent, /The cache only helps the session model/);
  assert.doesNotMatch(sent, /ENORMOUS TOOL OUTPUT/, "工具结果必须丢弃");
  assert.match(sent, /Create a concise title/);
});

test("每轮 user 全文保留，回复只留开头", () => {
  const transcript = buildTitleTranscript([
    { role: "user", content: "GOAL", timestamp: 1 },
    assistantMessage(`${"a".repeat(300)}TAIL-OF-FIRST-REPLY`),
    { role: "user", content: `PIVOT ${"u".repeat(800)}`, timestamp: 2 },
    assistantMessage(`${"b".repeat(600)}TAIL-OF-LAST-REPLY`),
  ] as never);

  assert.match(transcript, /User: GOAL/);
  assert.match(transcript, /User: PIVOT/);
  // 首条回复留 300 字，最后一条留 600，多出的全砍
  assert.match(transcript, /Assistant: a{300}…/);
  assert.match(transcript, /Assistant: b{600}…/);
  assert.doesNotMatch(transcript, /TAIL-OF-FIRST-REPLY/);
  assert.doesNotMatch(transcript, /TAIL-OF-LAST-REPLY/);
  // 长 user 轮裁剪，不丢弃
  assert.match(transcript, /PIVOT u+…/);
});

test("transcript 有预算上限：长会话命名不比短会话贵", () => {
  const build = (turns: number) =>
    buildTitleTranscript(
      Array.from({ length: turns }, (_, i) => [
        { role: "user" as const, content: i === 0 ? "ORIGINAL GOAL" : `step ${i} ${"u".repeat(700)}`, timestamp: i },
        assistantMessage(i === turns - 1 ? "FINAL OUTCOME" : `reply ${i} ${"a".repeat(280)}`),
      ]).flat(),
    ) as string;

  const long = build(40);
  const longer = build(400);
  // 会话翻十倍，transcript 尺寸不变：只是装进了哪些轮次的差别
  assert.ok(Math.abs(long.length - longer.length) < 100, `transcript 尺寸不得随会话长度增长，got ${long.length} vs ${longer.length}`);
  for (const length of [long.length, longer.length]) {
    assert.ok(length <= 6000, `transcript 必须有界，got ${length}`);
  }

  // 目标与结果才是标题的素材，两头都必须活下来
  for (const transcript of [long, longer]) {
    assert.match(transcript, /User: ORIGINAL GOAL/);
    assert.match(transcript, /Assistant: FINAL OUTCOME/);
    assert.match(transcript, /\[…\]/);
  }

  // 预算全给最新轮次的话，标题会起在最后一个杂活上：开头轮次要保住保留份额
  const buried = buildTitleTranscript([
    { role: "user", content: "anything else worth tidying up?", timestamp: 0 },
    { role: "user", content: `KAFKA CONSUMER LAG ${"k".repeat(600)}`, timestamp: 1 },
    assistantMessage(`the poll loop exceeded max.poll.interval.ms ${"a".repeat(200)}`),
    ...Array.from({ length: 60 }, (_, i) => [
      { role: "user", content: `chore ${i} reformat the touched files ${"c".repeat(700)}`, timestamp: i + 2 },
      assistantMessage(`reformatted ${i} ${"r".repeat(280)}`),
    ]).flat(),
  ] as never);
  assert.match(buried, /KAFKA CONSUMER LAG/, "开头的重要工作必须活过又长又无聊的尾巴");
  // 短会话不动：没有预算压力，就没有省略号
  assert.doesNotMatch(build(2), /\[…\]/);
});

test("纯图片轮保留占位符", () => {
  const transcript = buildTitleTranscript([
    { role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "abc" } }], timestamp: 1 },
  ] as never);
  assert.match(transcript, /User: \[image\]/);
});

test("没有可用文本就拒绝命名（不白烧一次模型调用）", async () => {
  let called = false;
  await assert.rejects(
    () =>
      generateSessionTitle({
        agent: {
          state: {
            systemPrompt: "system",
            model: { provider: "test", id: "test-model" },
            thinkingLevel: "off",
            tools: [],
            messages: [
              {
                ...assistantMessage(""),
                content: [{ type: "toolCall", id: "call", name: "read", arguments: { path: "a.txt" } }],
                stopReason: "toolUse",
              },
            ],
          },
          streamFunction: () => {
            called = true;
            throw new Error("should not call the title model");
          },
        },
      } as never),
    /usable text/,
  );
  assert.equal(called, false);
});
