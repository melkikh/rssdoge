export type CandidateKind = "story" | "paper" | "analysis";
export type SourceTier = "core" | "scout" | "discovery";

export type EditorialVerdict = {
  decision: "keep" | "drop";
  interest: number;
  novelty: number;
  practical: number;
  evidence: number;
  topic: string;
  reason: string;
};

export type Candidate = {
  id: string;
  title: string;
  link: string;
  displayLink?: string;
  source: string;
  kind: CandidateKind;
  tier: SourceTier;
  publishedAt: string;
  discoveredAt: string;
  body: string;
  verdict: EditorialVerdict;
  summaryAttempts: number;
};

export type PublishedCandidate = {
  id: string;
  source: string;
  topic: string;
  kind: CandidateKind;
  publishedAt: string;
};

export type SourceCurationStats = {
  fetched: number;
  evaluated: number;
  kept: number;
  dropped: number;
  invalid: number;
  published: number;
};

export type CurationState = {
  version: 1;
  candidates: Candidate[];
  published: PublishedCandidate[];
  sourceStats: Record<string, SourceCurationStats>;
  editions: {
    slot?: string;
    daily?: string;
    research?: string;
  };
};

export function emptyCurationState(): CurationState {
  return { version: 1, candidates: [], published: [], sourceStats: {}, editions: {} };
}

export function addSourceStats(
  state: CurationState,
  updates: Record<string, Partial<SourceCurationStats>>,
): CurationState {
  const sourceStats = { ...state.sourceStats };
  for (const [source, update] of Object.entries(updates)) {
    const current = sourceStats[source] ?? {
      fetched: 0,
      evaluated: 0,
      kept: 0,
      dropped: 0,
      invalid: 0,
      published: 0,
    };
    sourceStats[source] = {
      fetched: current.fetched + (update.fetched ?? 0),
      evaluated: current.evaluated + (update.evaluated ?? 0),
      kept: current.kept + (update.kept ?? 0),
      dropped: current.dropped + (update.dropped ?? 0),
      invalid: current.invalid + (update.invalid ?? 0),
      published: current.published + (update.published ?? 0),
    };
  }
  return { ...state, sourceStats };
}

export type OutputIssue = { code: string; message: string };
type Parsed<T> = { value: T; issue?: undefined } | { value: null; issue: OutputIssue };

function invalid(code: string, message: string): { value: null; issue: OutputIssue } {
  return { value: null, issue: { code, message } };
}

function parseJsonObject(raw: string): Parsed<Record<string, unknown>> {
  if (!raw.trim()) return invalid("empty", "Модель вернула пустой ответ.");
  const trimmed = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try {
    const value = JSON.parse(trimmed);
    return value && typeof value === "object" && !Array.isArray(value)
      ? { value: value as Record<string, unknown> }
      : invalid("object_required", "Ожидался JSON-объект.");
  } catch {
    // Accept one wrapped object, but never salvage a fragment of malformed output.
    const objects: Record<string, unknown>[] = [];
    let start = -1;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = 0; i < trimmed.length; i++) {
      const char = trimmed[i];
      if (start < 0) {
        if (char === "{") {
          start = i;
          depth = 1;
        }
        continue;
      }
      if (inString) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === '"') inString = false;
        continue;
      }
      if (char === '"') inString = true;
      else if (char === "{") depth++;
      else if (char === "}" && --depth === 0) {
        try {
          const value = JSON.parse(trimmed.slice(start, i + 1));
          if (value && typeof value === "object" && !Array.isArray(value)) {
            objects.push(value as Record<string, unknown>);
          }
        } catch { return invalid("json_syntax", "Некорректный синтаксис JSON."); }
        start = -1;
      }
    }
    if (start >= 0 || objects.length === 0) return invalid("json_syntax", "JSON отсутствует или не завершён.");
    return objects.length === 1
      ? { value: objects[0] }
      : invalid("ambiguous", "Ответ содержит несколько JSON-объектов.");
  }
}

function score(value: unknown): number | null {
  return Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 5
    ? value as number
    : null;
}

export function parseEditorialVerdict(raw: string): EditorialVerdict | null {
  return inspectEditorialVerdict(raw).value;
}

export function inspectEditorialVerdict(raw: string): Parsed<EditorialVerdict> {
  const parsed = parseJsonObject(raw);
  if (!parsed.value) return parsed;
  const value = parsed.value;
  if (value.decision !== "keep" && value.decision !== "drop") {
    return invalid("schema_decision", "Поле decision должно быть keep или drop.");
  }
  for (const key of ["interest", "novelty", "practical", "evidence"]) {
    if (score(value[key]) === null) return invalid(`schema_${key}`, `Поле ${key} должно быть целым числом 1–5.`);
  }
  const interest = score(value.interest);
  const novelty = score(value.novelty);
  const practical = score(value.practical);
  const evidence = score(value.evidence);
  const topic = typeof value.topic === "string" ? value.topic.trim() : "";
  const reason = typeof value.reason === "string" ? value.reason.trim() : "";
  if (!topic) return invalid("schema_topic", "Поле topic должно быть непустой строкой.");
  if (!reason) return invalid("schema_reason", "Поле reason должно быть непустой строкой.");
  return { value: { decision: value.decision, interest: interest!, novelty: novelty!, practical: practical!, evidence: evidence!, topic, reason } };
}

export function passesQualityFloor(kind: CandidateKind, verdict: EditorialVerdict): boolean {
  return qualityRejection(kind, verdict) === null;
}

export function qualityRejection(kind: CandidateKind, v: EditorialVerdict): string | null {
  if (v.decision === "drop") return `Отказ gate: ${v.reason}`;
  const below: string[] = [];
  if (v.interest < 4) below.push(`интерес ${v.interest}/5 < 4`);
  if (v.evidence < 3) below.push(`доказательность ${v.evidence}/5 < 3`);
  if (kind === "story") {
    if (v.novelty < 4 && v.practical < 4) below.push(`новизна ${v.novelty}/5 и практичность ${v.practical}/5 < 4`);
  } else {
    if (v.novelty < 4) below.push(`новизна ${v.novelty}/5 < 4`);
    const floor = kind === "paper" ? 4 : 3;
    if (v.practical < floor) below.push(`практичность ${v.practical}/5 < ${floor}`);
  }
  return below.length ? `Ниже порога: ${below.join("; ")}.` : null;
}

export function canonicalCandidateId(link: string): string {
  try {
    const url = new URL(link);
    url.hash = "";
    for (const key of [...url.searchParams.keys()]) {
      if (/^(utm_|ref$|source$|campaign$)/i.test(key)) url.searchParams.delete(key);
    }
    url.hostname = url.hostname.toLowerCase();
    if (url.pathname !== "/") url.pathname = url.pathname.replace(/\/+$/, "");
    return url.toString();
  } catch {
    return link.trim();
  }
}

export function addCandidates(state: CurationState, incoming: Candidate[]): CurationState {
  const published = new Set(state.published.map((item) => item.id));
  const byId = new Map(state.candidates.map((item) => [item.id, item]));
  for (const candidate of incoming) {
    if (!published.has(candidate.id) && !byId.has(candidate.id)) byId.set(candidate.id, candidate);
  }
  return { ...state, candidates: [...byId.values()] };
}

const DAY_MS = 86_400_000;

export function prepareBodyExcerpt(body: string, max: number, tailSize: number): string {
  if (body.length <= max) return body;
  const tail = Math.min(tailSize, Math.floor(max / 2));
  return `${body.slice(0, max - tail)}\n...\n${body.slice(-tail)}`;
}

export function pruneCurationState(state: CurationState, now: Date): CurationState {
  const time = now.getTime();
  return {
    ...state,
    candidates: state.candidates.filter((candidate) => {
      const age = time - new Date(candidate.discoveredAt).getTime();
      return Number.isFinite(age) && age <= (candidate.kind === "paper" ? 9 : 3) * DAY_MS;
    }),
    published: state.published.filter((item) => {
      const age = time - new Date(item.publishedAt).getTime();
      return Number.isFinite(age) && age <= 14 * DAY_MS;
    }),
  };
}

function candidateScore(candidate: Candidate): number {
  const v = candidate.verdict;
  return v.interest * 3 + v.novelty * 3 + v.practical * 2 + v.evidence;
}

export function buildShortlist(
  state: CurationState,
  limit: number,
): Candidate[] {
  const eligible = [...state.candidates]
    .sort((a, b) => candidateScore(b) - candidateScore(a)
      || new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime()
      || a.id.localeCompare(b.id));

  const sourceCount = new Map<string, number>();
  const topicCount = new Map<string, number>();
  const result: Candidate[] = [];
  for (const candidate of eligible) {
    const topic = candidate.verdict.topic.toLocaleLowerCase();
    if ((sourceCount.get(candidate.source) ?? 0) >= 2) continue;
    if ((topicCount.get(topic) ?? 0) >= 2) continue;
    result.push(candidate);
    sourceCount.set(candidate.source, (sourceCount.get(candidate.source) ?? 0) + 1);
    topicCount.set(topic, (topicCount.get(topic) ?? 0) + 1);
    if (result.length >= limit) break;
  }
  return result;
}

export function parseRankedIds(raw: string, allowed: Set<string>, max: number): string[] | null {
  return inspectRankedIds(raw, allowed, max).value;
}

export function inspectRankedIds(raw: string, allowed: Set<string>, max: number): Parsed<string[]> {
  const parsed = parseJsonObject(raw);
  if (!parsed.value) return parsed;
  const value = parsed.value;
  if (!Array.isArray(value.ids)) return invalid("schema_ids", "Поле ids должно быть массивом.");
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const id of value.ids) {
    if (typeof id !== "string" || !allowed.has(id)) return invalid("unknown_id", "В ids есть неизвестный ID.");
    if (seen.has(id)) return invalid("duplicate_id", "В ids есть повторяющийся ID.");
    ids.push(id);
    seen.add(id);
  }
  return ids.length <= max ? { value: ids } : invalid("too_many_ids", "Выбрано больше статей, чем допускает лимит.");
}

export function removePublished(
  state: CurationState,
  candidates: Candidate[],
  now: Date,
): CurationState {
  const ids = new Set(candidates.map((candidate) => candidate.id));
  const publishedAt = now.toISOString();
  const next = {
    ...state,
    candidates: state.candidates.filter((candidate) => !ids.has(candidate.id)),
    published: [
      ...state.published,
      ...candidates.map((candidate) => ({
        id: candidate.id,
        source: candidate.source,
        topic: candidate.verdict.topic,
        kind: candidate.kind,
        publishedAt,
      })),
    ],
    editions: {
      ...state.editions,
      slot: now.toISOString(),
    },
  };
  const publishedBySource: Record<string, Partial<SourceCurationStats>> = {};
  for (const candidate of candidates) {
    publishedBySource[candidate.source] = {
      published: (publishedBySource[candidate.source]?.published ?? 0) + 1,
    };
  }
  return addSourceStats(next, publishedBySource);
}

export function recordSummaryFailures(
  state: CurationState,
  ids: string[],
  maxAttempts = 2,
): CurationState {
  const failed = new Set(ids);
  return {
    ...state,
    candidates: state.candidates
      .map((candidate) => failed.has(candidate.id)
        ? { ...candidate, summaryAttempts: (candidate.summaryAttempts ?? 0) + 1 }
        : candidate)
      .filter((candidate) => (candidate.summaryAttempts ?? 0) < maxAttempts),
  };
}
