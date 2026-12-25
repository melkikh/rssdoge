import type { Candidate, CandidateKind, EditorialVerdict, OutputIssue } from "./curation";
import { inspectEditorialVerdict, inspectRankedIds } from "./curation";

export type SummaryRejection = "cjk" | "empty" | "no_content";

export type SummaryResult = {
  bullets: string;
  finishReason: string | undefined;
  rejectedReason?: SummaryRejection;
  mixedScript?: string[];
};

// Neurons per million input / output tokens:
// https://developers.cloudflare.com/workers-ai/platform/pricing/ (2026-12-24).
const NEURON_RATES: Record<string, [number, number]> = {
  "@cf/zai-org/glm-4.7-flash": [5_500, 36_400],
  "@cf/qwen/qwen3.8-27b": [40_909, 290_909],
  "@cf/google/gemma-4-26b-a4b-it": [9_091, 27_273],
};

/** Cost of one call by its token usage; `fallback` when the model or the usage is unknown. */
function callNeurons(model: string, result: any, fallback: number): number {
  const rates = NEURON_RATES[model];
  const input = result?.usage?.prompt_tokens;
  const output = result?.usage?.completion_tokens;
  if (!rates || !Number.isFinite(input) || !Number.isFinite(output)) return fallback;
  return (input * rates[0] + output * rates[1]) / 1_000_000;
}

const GATE_SCORE_SCHEMA = { type: "integer", minimum: 1, maximum: 5 };
const GATE_RESPONSE_FORMAT = {
  type: "json_schema",
  json_schema: {
    name: "editorial_verdict",
    strict: true,
    schema: {
      type: "object",
      properties: {
        decision: { type: "string", enum: ["keep", "drop"] },
        interest: GATE_SCORE_SCHEMA,
        novelty: GATE_SCORE_SCHEMA,
        practical: GATE_SCORE_SCHEMA,
        evidence: GATE_SCORE_SCHEMA,
        topic: { type: "string", minLength: 1 },
        reason: { type: "string", minLength: 1 },
      },
      required: ["decision", "interest", "novelty", "practical", "evidence", "topic", "reason"],
      additionalProperties: false,
    },
  },
} satisfies ResponseFormatJSONSchema;

function extractContent(result: any): string {
  const content = result?.choices?.[0]?.message?.content ?? result?.response;
  return typeof content === "string" ? content.trim() : "";
}

function completionIssue(result: any): OutputIssue | undefined {
  if (result?.choices?.[0]?.finish_reason === "length") {
    return { code: "truncated", message: "Ответ модели обрезан лимитом токенов (finish_reason=length)." };
  }
  const content = result?.choices?.[0]?.message?.content ?? result?.response;
  if (content != null && typeof content !== "string") {
    return { code: "response_shape", message: "API модели вернул content в неожиданном формате: ожидалась строка." };
  }
}

function clippedBody(body: string, max: number): string {
  if (body.length <= max) return body;
  const tail = Math.min(800, Math.floor(max / 4));
  return `${body.slice(0, max - tail)}\n...\n${body.slice(-tail)}`;
}

export async function editorialGateDetailed(
  post: { title: string | undefined; body: string; source: string; kind: CandidateKind },
  opts: { ai: Ai; model: string; prompt: string; maxBodyChars: number; now: Date },
): Promise<{ verdict: EditorialVerdict | null; rawOutput: string; neurons: number; issue?: OutputIssue; finishReason?: string }> {
  const text = [
    // Without the date the model takes fresh articles for fiction from the future.
    `Today: ${opts.now.toISOString().slice(0, 10)}`,
    `Kind: ${post.kind}`,
    `Source: ${post.source}`,
    `Title: ${post.title ?? ""}`,
    // Without this line the model takes our clipping for a defect of the article.
    post.body.length > opts.maxBodyChars ? "Text: excerpt (the beginning and the end), shortened by the digest; the article itself is complete" : "Text: full",
    "",
    clippedBody(post.body, opts.maxBodyChars),
  ].join("\n");
  const result: any = await opts.ai.run(opts.model, {
    messages: [
      { role: "system", content: opts.prompt },
      { role: "user", content: text },
    ],
    response_format: GATE_RESPONSE_FORMAT,
    max_completion_tokens: 300,
    chat_template_kwargs: { enable_thinking: false },
  });
  const rawOutput = extractContent(result);
  const parsed = inspectEditorialVerdict(rawOutput);
  const issue = completionIssue(result) ?? parsed.issue;
  return { verdict: issue ? null : parsed.value, rawOutput, neurons: callNeurons(opts.model, result, 20), issue, finishReason: result?.choices?.[0]?.finish_reason };
}

/** Which of the titles may belong to the subject of the channel; quality is not judged here. */
export async function selectTopicsDetailed(
  posts: Array<{ title: string; link: string }>,
  opts: { ai: Ai; model: string; prompt: string },
): Promise<{ selected: Set<number> | null; rawOutput: string; neurons: number; finishReason?: string }> {
  const host = (link: string) => link.match(/^https?:\/\/(?:www\.)?([^/?#]+)/i)?.[1] ?? "";
  const text = posts.map(({ title, link }, index) => `${index + 1}. ${title} (${host(link)})`).join("\n");
  const result: any = await opts.ai.run(opts.model, {
    messages: [
      { role: "system", content: opts.prompt },
      { role: "user", content: text },
    ],
    response_format: {
      type: "json_schema",
      json_schema: {
        name: "topic_filter",
        strict: true,
        schema: {
          type: "object",
          properties: { numbers: { type: "array", items: { type: "integer", minimum: 1, maximum: posts.length } } },
          required: ["numbers"],
          additionalProperties: false,
        },
      },
    } satisfies ResponseFormatJSONSchema,
    max_completion_tokens: 400,
    chat_template_kwargs: { enable_thinking: false },
  });
  const rawOutput = extractContent(result);
  let selected: Set<number> | null = null;
  try {
    const { numbers } = JSON.parse(rawOutput);
    if (!completionIssue(result) && Array.isArray(numbers) && numbers.every((n) => Number.isInteger(n) && n >= 1 && n <= posts.length)) {
      selected = new Set(numbers.map((n) => n - 1));
    }
  } catch {}
  return { selected, rawOutput, neurons: callNeurons(opts.model, result, 15), finishReason: result?.choices?.[0]?.finish_reason };
}

export async function rankCandidatesDetailed(
  candidates: Candidate[],
  opts: { ai: Ai; model: string; prompt: string; maxItems: number; recent?: Array<{ title?: string; topic: string }> },
): Promise<{ ids: string[] | null; rawOutput: string; neurons: number; issue?: OutputIssue; finishReason?: string }> {
  if (candidates.length === 0) return { ids: [], rawOutput: '{"ids":[]}', neurons: 0 };
  const aliases = new Map(candidates.map((candidate, index) => [`c${index + 1}`, candidate.id]));
  const compact = candidates.map((candidate, index) => ({
    id: `c${index + 1}`,
    kind: candidate.kind,
    source: candidate.source,
    title: candidate.title,
    topic: candidate.verdict.topic,
    reason: candidate.verdict.reason,
    scores: {
      interest: candidate.verdict.interest,
      novelty: candidate.verdict.novelty,
      practical: candidate.verdict.practical,
      evidence: candidate.verdict.evidence,
    },
    excerpt: candidate.body.slice(0, 700),
  }));
  const text = [
    `Maximum: ${opts.maxItems}`,
    `Recently published: ${JSON.stringify((opts.recent ?? []).map(({ title, topic }) => title ? `${title} (${topic})` : topic))}`,
    `Candidates: ${JSON.stringify(compact)}`,
  ].join("\n");
  const result: any = await opts.ai.run(opts.model, {
    messages: [
      { role: "system", content: opts.prompt },
      { role: "user", content: text },
    ],
    response_format: {
      type: "json_schema",
      json_schema: {
        name: "editorial_ranking",
        strict: true,
        schema: {
          type: "object",
          properties: {
            ids: {
              type: "array",
              items: { type: "string", enum: [...aliases.keys()] },
              maxItems: opts.maxItems,
              // uniqueItems is not sent (Nemotron rejected it); inspectRankedIds enforces uniqueness locally.
            },
          },
          required: ["ids"],
          additionalProperties: false,
        },
      },
    } satisfies ResponseFormatJSONSchema,
    max_completion_tokens: 400,
    chat_template_kwargs: { enable_thinking: false },
  });
  const rawOutput = extractContent(result);
  const parsed = inspectRankedIds(rawOutput, new Set(aliases.keys()), opts.maxItems);
  const issue = completionIssue(result) ?? parsed.issue;
  const rankedAliases = issue ? null : parsed.value;
  const ids = rankedAliases?.map((alias) => aliases.get(alias)!) ?? rankedAliases;
  return { ids, rawOutput, neurons: callNeurons(opts.model, result, 250), issue, finishReason: result?.choices?.[0]?.finish_reason };
}

function hasTooManyCJK(text: string, threshold = 2): boolean {
  let count = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    const isCJK =
      (cp >= 0x3400 && cp <= 0x9FFF) ||
      (cp >= 0x3040 && cp <= 0x30FF) ||
      (cp >= 0xAC00 && cp <= 0xD7AF) ||
      (cp >= 0xF900 && cp <= 0xFAFF);
    if (isCJK && ++count >= threshold) return true;
  }
  return false;
}

// Stray Latin inside an otherwise-Cyrillic word (e.g. "состtированные") — a model glitch
// the CJK check can't see. Signal = one pure-letter run (\p{L}+, so apostrophes/hyphens/
// digits are separators) mixing both scripts. Legit mixes are split by those separators
// ("patch'а", "MCP-сервер", "IPv6"), so they don't trip it. Log-only, never drops. See CLAUDE.md.
const CYRILLIC_RE = /\p{Script=Cyrillic}/u;
const LATIN_RE = /\p{Script=Latin}/u;
export function mixedScriptTokens(text: string): string[] {
  const hits: string[] = [];
  for (const tok of text.match(/\p{L}+/gu) ?? []) {
    if (CYRILLIC_RE.test(tok) && LATIN_RE.test(tok)) hits.push(tok);
  }
  return hits;
}

function stripMarkdown(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, "")
    .replace(/`+/g, "")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/(?<!\w)\*(.+?)\*(?!\w)/g, "$1")
    .replace(/^#+\s+/gm, "");
}

function normalizeBullets(text: string): string {
  const lines = text.split("\n").map(l => l.trim()).filter(l => l.length > 0);
  if (lines.length === 0) return "";
  return lines.map(l => {
    const m = l.match(/^[-•*]\s+(.*)$/);
    return "- " + (m ? m[1] : l);
  }).join("\n");
}

/** Marker the summary prompt asks for when the input has no article text. */
export const NO_CONTENT = "NO_CONTENT";

// The model talking to the editor instead of describing the article.
const NO_CONTENT_REPLY = [
  /\bNO_CONTENT\b/,
  /(?:предоставь(?:те)?|пришлите)\s+(?:\S+\s+){0,3}(?:текст|содержани|содержимо|материал|стать)/i,
  /(?:^|[^\p{L}])(?:вы|ты)\s+предоставил/iu,
  /входн\S+\s+(?:текст|материал)\S*\s+(?:не\s+)?(?:содерж|включа|состо)/i,
  /не\s+(?:могу|смогу)\s+(?:составить|подготовить|написать|сделать|сформировать|создать)/i,
  /(?:вашим|твоим|вашими|твоими)\s+(?:\S+\s+)?инструкци/i,
  /\b(?:please provide the|you(?: have)? provided only|I (?:cannot|can't|am unable to) (?:create|write|summari[sz]e))\b/i,
];

export function isNoContentReply(text: string): boolean {
  return NO_CONTENT_REPLY.some((pattern) => pattern.test(text));
}

export function sanitizeBullets(
  raw: string,
  opts: { cjkThreshold?: number } = {},
): { bullets: string; rejectedReason?: SummaryRejection } {
  const trimmed = raw.trim();
  if (!trimmed) return { bullets: "", rejectedReason: "empty" };
  if (hasTooManyCJK(trimmed, opts.cjkThreshold ?? 2)) {
    return { bullets: "", rejectedReason: "cjk" };
  }
  if (isNoContentReply(trimmed)) return { bullets: "", rejectedReason: "no_content" };
  const cleaned = normalizeBullets(stripMarkdown(trimmed));
  if (!cleaned) return { bullets: "", rejectedReason: "empty" };
  return { bullets: cleaned };
}

export async function summarizePostDetailed(
  post: { title: string | undefined; body: string },
  opts: {
    ai: Ai;
    model: string;
    prompt: string;
    maxBodyTotal: number;
    tailSize: number;
    cjkThreshold?: number;
  },
): Promise<SummaryResult & { rawOutput: string; neurons: number }> {
  const { ai, model, prompt, maxBodyTotal, tailSize, cjkThreshold } = opts;
  if (!ai) return { bullets: "", finishReason: undefined, rawOutput: "", neurons: 0 };
  if (!post.body) throw new Error(`Post '${post.title}' has no body`);

  let bodyText: string;
  if (post.body.length <= maxBodyTotal) {
    bodyText = post.body;
  } else {
    const headEnd = maxBodyTotal - tailSize;
    bodyText = post.body.slice(0, headEnd) + "\n...\n" + post.body.slice(-tailSize);
  }

  const text = `Title: ${post.title}\n\n${bodyText}`;

  const result: any = await ai.run(model, {
    messages: [
      { role: "system", content: prompt },
      { role: "user", content: text },
    ],
    max_completion_tokens: 2000,
    chat_template_kwargs: { enable_thinking: false },
  });
  const choice = result?.choices?.[0];
  const rawOutput = extractContent(result);
  const { bullets, rejectedReason } = sanitizeBullets(rawOutput, { cjkThreshold });
  const mixed = bullets ? mixedScriptTokens(bullets) : [];
  return {
    bullets,
    finishReason: choice?.finish_reason,
    rejectedReason,
    mixedScript: mixed.length ? mixed : undefined,
    rawOutput,
    neurons: callNeurons(model, result, 40),
  };
}
