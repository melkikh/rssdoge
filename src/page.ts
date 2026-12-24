import { readCapped, USER_AGENT } from "./feed";

export type PageResult =
  | { ok: true; text: string }
  /** permanent: another attempt cannot help. `reason` is public (journal). */
  | { ok: false; reason: string; permanent: boolean };

const MAX_HTML_BYTES = 2_000_000;
const MAX_PDF_BYTES = 8_000_000;
const UNREADABLE_HOSTS = /(?:^|\.)(?:youtube\.com|youtu\.be|vimeo\.com|x\.com|twitter\.com|linkedin\.com|reddit\.com)$/i;

const BLOCKED_PAGE = /just a moment|checking your browser|verify(?:ing)? (?:that )?you are (?:a )?human|enable javascript|javascript is (?:disabled|required)|access denied|attention required|are you a robot|captcha|unusual traffic|403 forbidden/i;

/** Anti-bot stubs are short; a long article may legitimately mention a captcha. */
export function isBlockedPage(text: string): boolean {
  return text.length < 1500 && BLOCKED_PAGE.test(text);
}

/** Drops images, link targets and structured data, so that the model limits are spent on the article. */
export function compactMarkdown(markdown: string): string {
  return markdown
    .replace(/```(?:json)?\s*[\[{](?:(?!```)[\s\S])*?"@context"(?:(?!```)[\s\S])*```/g, "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/data:[a-z]+\/[^\s)"']+/gi, "")
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export async function readPage(
  link: string,
  ai: Ai,
  opts: { timeoutMs: number; minChars: number },
): Promise<PageResult> {
  const fail = (reason: string, permanent = false): PageResult => ({ ok: false, reason, permanent });
  let hostname: string;
  try {
    hostname = new URL(link).hostname;
  } catch {
    return fail("некорректная ссылка", true);
  }
  if (UNREADABLE_HOSTS.test(hostname)) return fail("видео и соцсети не читаем", true);

  try {
    const response = await fetch(link, {
      signal: AbortSignal.timeout(opts.timeoutMs),
      headers: { "User-Agent": USER_AGENT, Accept: "text/html,application/pdf,text/plain;q=0.9,*/*;q=0.8" },
    });
    if (!response.ok) {
      await response.body?.cancel();
      return fail(`HTTP ${response.status}`, response.status === 404 || response.status === 410);
    }
    const type = (response.headers.get("content-type") ?? "text/html").split(";")[0].trim().toLowerCase();
    const pdf = type === "application/pdf";
    const plain = type === "text/plain" || type === "text/markdown";
    if (!pdf && !plain && type !== "text/html" && type !== "application/xhtml+xml") {
      await response.body?.cancel();
      return fail(`формат ${type.slice(0, 60)}`, true);
    }
    const { bytes, truncated } = await readCapped(response, pdf ? MAX_PDF_BYTES : MAX_HTML_BYTES);
    if (pdf && truncated) return fail("PDF больше 8 МБ", true);

    let text: string;
    if (plain) text = new TextDecoder().decode(bytes);
    else {
      const converted: any = await ai.toMarkdown({
        name: pdf ? "document.pdf" : "page.html",
        blob: new Blob([bytes as Uint8Array<ArrayBuffer>], { type: pdf ? "application/pdf" : "text/html" }),
      });
      const result = Array.isArray(converted) ? converted[0] : converted;
      if (!result || result.format === "error") return fail("не удалось преобразовать страницу в текст");
      text = compactMarkdown(result.data ?? "");
    }
    if (isBlockedPage(text)) return fail("вместо статьи защита от ботов");
    if (text.length < opts.minChars) return fail(`на странице мало текста: ${text.length} символов`, true);
    return { ok: true, text };
  } catch (err) {
    return fail(err instanceof Error && err.name === "TimeoutError" ? "таймаут" : "ошибка загрузки");
  }
}
