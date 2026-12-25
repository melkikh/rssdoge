import { describe, expect, it, vi } from "vitest";
import {
  editorialGateDetailed,
  mixedScriptTokens,
  rankCandidatesDetailed,
  sanitizeBullets,
} from "../src/ai";
import type { Candidate } from "../src/curation";

describe("sanitizeBullets", () => {
  it.each([
    ["empty string", "", { bullets: "", rejectedReason: "empty" }],
    ["whitespace only", "   \n  ", { bullets: "", rejectedReason: "empty" }],
    ["CJK hallucination", "- 全球攻击向量", { bullets: "", rejectedReason: "cjk" }],
    ["single CJK char ok", "- CVE в PyTorch", { bullets: "- CVE в PyTorch" }],
    ["strips markdown", "- **bold** and `code`", { bullets: "- bold and code" }],
    ["normalizes bullets", "first point\n- second point", { bullets: "- first point\n- second point" }],
    [
      "valid summary",
      "- France invests in post-quantum migration\n- NIST-aligned timelines",
      { bullets: "- France invests in post-quantum migration\n- NIST-aligned timelines" },
    ],
  ] as const)("handles %s", (_label, input, expected) => {
    expect(sanitizeBullets(input)).toEqual(expected);
  });
});

describe("replies without content", () => {
  it.each([
    "- Извините, но вы предоставили только метаданные (заголовок, тип контента и ссылку), но не сам текст статьи. Пожалуйста, пришлите текст материала, чтобы я мог составить дайджест согласно вашим инструкциям.",
    "- Поскольку входной текст содержит только заголовок, тип контента и метаданные без самого содержания статьи, я не могу составить дайджест, соответствующий вашим строгим инструкциям по работе с источником.\n- Пожалуйста, предоставьте текст статьи или её подробное описание.",
    "NO_CONTENT",
    "- NO_CONTENT",
    "I cannot summarize this article because the text is missing.",
  ])("never become bullets: %s", (raw) => {
    expect(sanitizeBullets(raw)).toEqual({ bullets: "", rejectedReason: "no_content" });
  });

  it.each([
    "- Для обхода проверки достаточно изменить только заголовок Host: прокси доверяет ему без сверки.",
    "- Утекают только метаданные писем, сами тексты зашифрованы.",
    "- Входные данные содержат сериализованный объект, который парсер разворачивает без проверки типа.",
    "- Модель не может отличить инструкции пользователя от текста страницы.",
    "- Авторы пришли к материалам утечки через открытый бакет.",
  ])("do not swallow normal bullets: %s", (raw) => {
    expect(sanitizeBullets(raw)).toEqual({ bullets: raw });
  });
});

describe("mixedScriptTokens", () => {
  it("flags a stray Latin letter inside a Cyrillic word", () => {
    expect(mixedScriptTokens("- состtированные возмущения")).toEqual(["состtированные"]);
  });

  it("flags a Cyrillic letter inside a Latin word", () => {
    expect(mixedScriptTokens("- Кubernetes кластер")).toEqual(["Кubernetes"]);
  });

  it.each([
    ["apostrophe boundary", "- два patch'а через MCP"],
    ["hyphen boundary", "- MCP-сервер и Docker-образ"],
    ["digit boundary", "- IPv6 и L2TP, лог Log4j"],
    ["pure Cyrillic", "- уязвимость позволяет повысить привилегии"],
    ["pure Latin term", "- supply chain и RCE"],
  ])("does not flag legit mixing: %s", (_label, input) => {
    expect(mixedScriptTokens(input)).toEqual([]);
  });
});

describe("editorial AI boundaries", () => {
  const verdict = {
    decision: "keep", interest: 5, novelty: 4, practical: 4, evidence: 4,
    topic: "browser isolation", reason: 'new "containment" technique',
  };
  const mockAI = (content: string) => ({
    run: vi.fn(async (_model: string, _input: any) => ({ choices: [{ message: { content } }] })),
  });

  it("requests a constrained gate verdict and preserves quoted text", async () => {
    const raw = JSON.stringify(verdict);
    const ai = mockAI(raw);
    const result = await editorialGateDetailed(
      { title: "Test", body: "x".repeat(200), source: "test", kind: "story" },
      { ai: ai as any, model: "m", prompt: "p", maxBodyChars: 1000, now: new Date("2026-12-25T08:00:00Z") },
    );
    expect(result.verdict).toEqual(verdict);
    const format = ai.run.mock.calls[0][1].response_format;
    expect(format.type).toBe("json_schema");
    expect(format.json_schema.strict).toBe(true);
    const schema = format.json_schema.schema;
    expect(schema.additionalProperties).toBe(false);
    expect(schema.required.toSorted()).toEqual(Object.keys(verdict).sort());
    expect(schema.properties.decision.enum).toEqual(["keep", "drop"]);
    for (const key of ["interest", "novelty", "practical", "evidence"]) {
      expect(schema.properties[key]).toEqual({ type: "integer", minimum: 1, maximum: 5 });
    }
  });

  it.each([
    ["", undefined, "empty"],
    ['{"decision":', "length", "truncated"],
    ['{"decision":', "stop", "json_syntax"],
    ['{"decision":"keep","interest":"5"}', "stop", "schema_interest"],
    [JSON.stringify({ ...verdict, decision: "drop", evidence: 0 }), "stop", "schema_evidence"],
    [JSON.stringify(verdict).replaceAll('\\"', '"'), "stop", "json_syntax"],
    [`${JSON.stringify(verdict)}\n${JSON.stringify(verdict)}`, "stop", "ambiguous"],
    [{ value: "not a string" }, "stop", "response_shape"],
  ])("reports the cause of an invalid gate response: %s", async (content, finish_reason, code) => {
    const result = await editorialGateDetailed(
      { title: "Test", body: "body", source: "test", kind: "story" },
      { ai: { run: async () => ({ choices: [{ message: { content }, finish_reason }] }) } as any, model: "gate", prompt: "p", maxBodyChars: 1000, now: new Date("2026-12-25T08:00:00Z") },
    );
    expect(result.verdict).toBeNull();
    expect(result.issue?.code).toBe(code);
  });

  it("tells the gate when the article was shortened by us", async () => {
    const run = vi.fn(async (_model: string, _input: any) => ({ response: "{}" }));
    const gate = (body: string) => editorialGateDetailed({ title: "T", body, source: "s", kind: "story" }, { ai: { run } as any, model: "m", prompt: "p", maxBodyChars: 1000, now: new Date("2026-12-25T08:00:00Z") });
    await gate("a".repeat(1000));
    await gate("a".repeat(1001));
    const texts = run.mock.calls.map(([, input]) => input.messages[1].content as string);
    expect(texts[0]).toContain("Text: full");
    expect(texts[1]).toContain("Text: excerpt");
    expect(texts[0]).toContain("Today: 2026-12-25");
  });

  it("maps short ranking aliases and fails closed on an invalid id", async () => {
    const candidate: Candidate = {
      id: "known", title: "Test", link: "https://e.test", source: "test", kind: "story",
      publishedAt: "2026-09-27T00:00:00.000Z",
      discoveredAt: "2026-09-27T00:00:00.000Z", body: "body",
      verdict: { decision: "keep", interest: 5, novelty: 4, practical: 4, evidence: 4, topic: "x", reason: "y" },
      summaryAttempts: 0,
    };
    const ai = mockAI('{"ids":["c1"]}');
    const valid = await rankCandidatesDetailed([candidate, { ...candidate, id: "other" }], {
      ai: ai as any,
      model: "m",
      prompt: "p",
      maxItems: 1,
    });
    expect(valid.ids).toEqual(["known"]);
    const format = ai.run.mock.calls[0][1].response_format;
    expect(format.type).toBe("json_schema");
    expect(format.json_schema.strict).toBe(true);
    expect(format.json_schema.schema.properties.ids).toEqual({
      type: "array", items: { type: "string", enum: ["c1", "c2"] }, maxItems: 1,
    });

    for (const [raw, code] of [
      ['{"ids":["unknown"]}', "unknown_id"],
      ['{"ids":["c1","c1"]}', "duplicate_id"],
    ]) {
      const invalid = await rankCandidatesDetailed([candidate], {
        ai: mockAI(raw) as any, model: "m", prompt: "p", maxItems: 2,
      });
      expect(invalid.ids).toBeNull();
      expect(invalid.issue?.code).toBe(code);
    }
  });

  it("skips ranking an empty shortlist instead of sending an empty enum schema", async () => {
    const ai = mockAI('{"ids":[]}');
    const result = await rankCandidatesDetailed([], { ai: ai as any, model: "m", prompt: "p", maxItems: 2 });
    expect(result.ids).toEqual([]);
    expect(ai.run).not.toHaveBeenCalled();
  });

  it("propagates JSON mode errors without retrying unconstrained generation", async () => {
    const error = new Error("JSON Mode couldn't be met");
    const ai = { run: vi.fn().mockRejectedValue(error) };
    await expect(editorialGateDetailed(
      { title: "Test", body: "body", source: "test", kind: "story" },
      { ai: ai as any, model: "gate", prompt: "p", maxBodyChars: 1000, now: new Date("2026-12-25T08:00:00Z") },
    )).rejects.toBe(error);
    expect(ai.run).toHaveBeenCalledTimes(1);
  });
});
