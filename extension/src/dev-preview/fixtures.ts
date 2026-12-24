// Sample content for the dev preview: an article in three host palettes,
// deterministic pseudo-translations, manager states and a generated PDF.

export const ARTICLE_HTML = `
<header class="site">
  <strong class="logo">Field Notes</strong>
  <nav><a href="#">Essays</a><a href="#">Archive</a><a href="#">About</a></nav>
</header>
<article>
  <p class="kicker">Engineering</p>
  <h1>Designing calm interfaces for tools people use every day</h1>
  <p class="lead">Good tools disappear. When an interface is calm, people stop noticing it and start noticing their work instead.</p>
  <p>Most of the noise in software does not come from bad intentions. It comes from many small decisions that each made sense on their own: one more badge, one more banner, one more color to mark a state.</p>
  <h2>Start from the reading experience</h2>
  <p>A translated paragraph should sit next to the original like a quiet margin note. It inherits the typeface, the size and the color of the page, and only a thin rule tells you which line is which.</p>
  <p>Meanwhile, paragraphs that are still on their way should not jump around. A faint placeholder at the end of the line is enough to say that something is coming.</p>
  <blockquote>Unfortunately, the network is not always on our side, and some requests will fail no matter how careful we are.</blockquote>
  <p>When that happens, the page should stay readable. A small mark is enough; the reason and a way to try again can wait until the reader asks for them. Read more in <a href="#">the error handling guide</a> or the <a href="#">release notes</a>.</p>
  <ul>
    <li>Keep one accent color and use it sparingly.</li>
    <li>Prefer a dot and a word over a colored box.</li>
    <li>Show details on hover, not by default.</li>
  </ul>
  <p>Long passages deserve the same care. Line length, rhythm and contrast matter more than decoration: a comfortable measure of sixty to seventy-five characters, generous line height and a translation that does not shout over the source text make the difference between a page you skim and a page you actually read from beginning to end, even when the subject is dense and technical and the reader is tired at the end of a long day.</p>
  <pre><code>const calm = interfaces.filter((ui) =&gt; ui.noise === 0);</code></pre>
  <p>Finally, everything that is not text should stay out of the way. Progress lives in a corner, settings live behind a single click, and the article remains the main character.</p>
</article>
`;

const DICT: Record<string, string> = {
  "Field Notes": "田野笔记",
  Essays: "随笔",
  Archive: "归档",
  About: "关于",
  Engineering: "工程",
  "Designing calm interfaces for tools people use every day":
    "为人们每天使用的工具设计安静的界面",
  "Good tools disappear. When an interface is calm, people stop noticing it and start noticing their work instead.":
    "好的工具会隐身。界面足够安静时，人们不再留意它，而是专注于手头的工作。",
  "Most of the noise in software does not come from bad intentions. It comes from many small decisions that each made sense on their own: one more badge, one more banner, one more color to mark a state.":
    "软件里的大部分噪音并非出于恶意，而是来自许多各自看来都合理的小决定：多一个徽标、多一条横幅、多一种标记状态的颜色。",
  "Start from the reading experience": "从阅读体验出发",
  "A translated paragraph should sit next to the original like a quiet margin note. It inherits the typeface, the size and the color of the page, and only a thin rule tells you which line is which.":
    "译文应当像一条安静的旁注那样紧挨原文。它沿用页面的字体、字号和颜色，只靠一道细线区分哪行是哪行。",
  "Meanwhile, paragraphs that are still on their way should not jump around. A faint placeholder at the end of the line is enough to say that something is coming.":
    "与此同时，还在路上的段落不应四处跳动。行尾一个淡淡的占位，就足以表示内容即将到来。",
  "When that happens, the page should stay readable. A small mark is enough; the reason and a way to try again can wait until the reader asks for them. Read more in":
    "出现这种情况时，页面仍应保持可读。一个小标记就够了；原因和重试入口可以等读者主动查看时再出现。更多内容见",
  "the error handling guide": "错误处理指南",
  or: "或",
  "the release notes": "发布说明",
  "Keep one accent color and use it sparingly.":
    "只保留一种强调色，并且克制地使用。",
  "Prefer a dot and a word over a colored box.":
    "用一个圆点加一个词，代替一整块彩色底。",
  "Show details on hover, not by default.":
    "细节在悬停时出现，而不是默认铺开。",
  "Long passages deserve the same care. Line length, rhythm and contrast matter more than decoration: a comfortable measure of sixty to seventy-five characters, generous line height and a translation that does not shout over the source text make the difference between a page you skim and a page you actually read from beginning to end, even when the subject is dense and technical and the reader is tired at the end of a long day.":
    "长段落同样值得用心。行长、节奏与对比比装饰更重要：每行六十到七十五个字符的舒适宽度、宽松的行高，以及不会盖过原文的译文，决定了一页内容是被匆匆扫过，还是被从头读到尾——哪怕主题密集而专业，读者也已在漫长的一天后疲惫不堪。",
  "Finally, everything that is not text should stay out of the way. Progress lives in a corner, settings live behind a single click, and the article remains the main character.":
    "最后，一切非文字的东西都应该让路。进度待在角落，设置只需一次点击，文章始终是主角。",
};

const FILLER =
  "这是一段用于预览的示例译文内容它会根据原文长度自动截取以便检查排版效果与换行表现";

const TOKEN = /__QY\d+__/g;

export function pseudoTranslate(source: string): string {
  const tokens = source.match(TOKEN) || [];
  const chunks = source.split(TOKEN);
  return chunks
    .map((chunk, i) => {
      const trimmed = chunk.trim();
      let out = chunk;
      if (trimmed) {
        const hit = DICT[trimmed];
        const lead = chunk.match(/^\s*/)?.[0] || "";
        const tail = chunk.match(/\s*$/)?.[0] || "";
        out =
          lead +
          (hit ??
            FILLER.repeat(4).slice(
              0,
              Math.max(2, Math.round(trimmed.length * 0.5)),
            )) +
          tail;
      }
      return out + (tokens[i] ?? "");
    })
    .join("");
}

export type SegmentPlan =
  | { kind: "cache"; sourceKind: "cache" | "cache_fallback" | "revision" }
  | {
      kind: "stream";
      delay: number;
      channel: "local" | "cloud";
      route: string;
      routeLabel: string;
      model: string;
    }
  | { kind: "error"; delay: number; code: string }
  | { kind: "slow"; delay: number };

export function planFor(source: string, stage: string): SegmentPlan {
  const s = source.replace(TOKEN, "");
  if (/^Good tools|^Designing calm|^Engineering$/.test(s))
    return { kind: "cache", sourceKind: "cache" };
  if (/^Most of the noise/.test(s))
    return { kind: "cache", sourceKind: "cache_fallback" };
  if (/^Unfortunately/.test(s))
    return { kind: "error", delay: 500, code: "TIMEOUT" };
  if (/^Meanwhile|^Finally/.test(s) || stage === "loading")
    return { kind: "slow", delay: stage === "loading" ? 600_000 : 3500 };
  const cloud = /^A translated|^Long passages|^Keep one/.test(s);
  return cloud
    ? {
        kind: "stream",
        delay: 700,
        channel: "cloud",
        route: "ch_sub2api1",
        routeLabel: "Sub2API",
        model: "claude-haiku-5-5",
      }
    : {
        kind: "stream",
        delay: 400,
        channel: "local",
        route: "local",
        routeLabel: "本地模型",
        model: "Hunyuan-MT-7B",
      };
}

export const HOST_CSS: Record<string, string> = {
  light: `
    body{margin:0;background:#fbfaf7;color:#1f2328;font:17px/1.7 Georgia,"Times New Roman",serif}
    .site{display:flex;justify-content:space-between;align-items:center;padding:16px 48px;border-bottom:1px solid #e7e3da;font-family:system-ui,sans-serif;font-size:14px}
    .site nav a{margin-left:20px;color:#57606a;text-decoration:none}
    article{max-width:680px;margin:40px auto 120px;padding:0 24px}
    .kicker{font-family:system-ui,sans-serif;font-size:13px;letter-spacing:.08em;text-transform:uppercase;color:#9a6700}
    h1{font-size:38px;line-height:1.2;margin:8px 0 16px}
    h2{font-size:24px;margin-top:40px}
    .lead{font-size:20px;color:#424a53}
    a{color:#0b5cad}
    blockquote{margin:24px 0;padding-left:20px;border-left:3px solid #d0c8b6;color:#57606a;font-style:italic}
    pre{background:#f1eee6;padding:12px 16px;border-radius:6px;font-size:14px}
  `,
  dark: `
    body{margin:0;background:#0f1115;color:#d6d9de;font:16px/1.75 -apple-system,"Segoe UI",sans-serif}
    .site{display:flex;justify-content:space-between;align-items:center;padding:16px 48px;border-bottom:1px solid #22262e;font-size:14px}
    .site nav a{margin-left:20px;color:#8b949e;text-decoration:none}
    article{max-width:700px;margin:40px auto 120px;padding:0 24px}
    .kicker{font-size:12px;letter-spacing:.1em;text-transform:uppercase;color:#7ee787}
    h1{font-size:34px;line-height:1.25;margin:8px 0 16px;color:#f0f3f6}
    h2{font-size:22px;margin-top:40px;color:#f0f3f6}
    .lead{font-size:19px;color:#b1b8c0}
    a{color:#58a6ff}
    blockquote{margin:24px 0;padding-left:20px;border-left:3px solid #30363d;color:#8b949e}
    pre{background:#161b22;padding:12px 16px;border-radius:6px;font-size:14px}
  `,
  sepia: `
    body{margin:0;background:#f4ecd8;color:#5b4636;font:18px/1.7 "Iowan Old Style",Georgia,serif}
    .site{display:flex;justify-content:space-between;align-items:center;padding:16px 48px;border-bottom:1px solid #e2d6b8;font-size:14px}
    .site nav a{margin-left:20px;color:#7a6650;text-decoration:none}
    article{max-width:660px;margin:40px auto 120px;padding:0 24px}
    .kicker{font-size:13px;letter-spacing:.08em;text-transform:uppercase;color:#a0522d}
    h1{font-size:36px;line-height:1.2;margin:8px 0 16px}
    h2{font-size:24px;margin-top:40px}
    .lead{font-size:20px}
    a{color:#8b4513}
    blockquote{margin:24px 0;padding-left:20px;border-left:3px solid #d8c59a;font-style:italic}
    pre{background:#ebe0c4;padding:12px 16px;border-radius:6px;font-size:14px}
  `,
};

export const ROUTES = [
  {
    id: "local",
    label: "本地模型",
    kind: "local",
    model: "Hunyuan-MT-7B",
    state: "ok",
  },
  {
    id: "ch_sub2api1",
    label: "Sub2API",
    kind: "llm",
    model: "claude-haiku-5-5",
    state: "ok",
  },
  {
    id: "ch_gemini01",
    label: "Gemini",
    kind: "llm",
    model: "gemini-2.5-flash",
    state: "half_open",
    last_error: "TIMEOUT",
  },
  {
    id: "ch_openai01",
    label: "OpenAI",
    kind: "llm",
    model: "gpt-4.1-mini",
    state: "cooldown",
    until: new Date(Date.now() + 28_000).toISOString(),
    last_error: "cloud_rate_limited",
  },
  {
    id: "ch_deepl001",
    label: "DeepL",
    kind: "deepl",
    model: "",
    state: "disabled",
    last_error: "deepl_key_required",
  },
];

export function managerStatusFor(state: string) {
  const base = { managerVersion: "0.3.0", apiVersion: 1, compatible: true };
  switch (state) {
    case "offline":
      return { reachable: false, updating: false, paired: false };
    case "updating":
      return {
        reachable: true,
        updating: true,
        paired: true,
        managerVersion: "0.3.0",
      };
    case "unpaired":
    case "pairing":
    case "rejected":
    case "expired":
      return { ...base, reachable: true, updating: false, paired: false };
    case "connection-error":
      return {
        ...base,
        reachable: true,
        updating: false,
        paired: true,
        connectionError: "LOCAL_HTTP_500",
      };
    case "incompatible":
      return {
        reachable: true,
        updating: false,
        paired: true,
        managerVersion: "0.2.0",
        apiVersion: 0,
        compatible: false,
        incompatibleReason: "manager_too_old",
      };
    case "empty-routes":
      return {
        ...base,
        reachable: true,
        updating: false,
        paired: true,
        routes: [],
      };
    default:
      return {
        ...base,
        reachable: true,
        updating: false,
        paired: true,
        routes: ROUTES,
      };
  }
}

export function traceEvents() {
  const now = Date.now();
  const mk = (
    i: number,
    event: string,
    outcome: string,
    extra: object = {},
  ) => ({
    traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
    operationId: "00f067aa0ba902b7",
    spanId: (1000 + i).toString(16).padStart(16, "0"),
    time: now - i * 4100,
    event,
    phase: event.split(".")[0],
    outcome,
    ...extra,
  });
  return [
    mk(0, "batch.complete", "success", { items: 18, durationMs: 1840 }),
    mk(1, "cache.end", "success", { items: 32, hits: 14, durationMs: 22 }),
    mk(2, "batch.complete", "failed", {
      items: 4,
      reason: "TIMEOUT",
      durationMs: 60000,
    }),
    mk(3, "operation.start", "started"),
    mk(4, "ui.end", "success", {
      resourceId: "manager-status",
      durationMs: 31,
    }),
  ];
}

// Builds a small two-page PDF with a real text layer so pdf.js has something to extract.
export function buildSamplePdf(): Uint8Array<ArrayBuffer> {
  const pages = [
    [
      "Calm Interfaces",
      "Good tools disappear. When an interface is calm, people stop",
      "noticing it and start noticing their work instead.",
      "",
      "Most of the noise in software comes from many small decisions",
      "that each made sense on their own.",
    ],
    [
      "Reading first",
      "A translated paragraph should sit next to the original like a",
      "quiet margin note, inheriting the typeface of the page.",
    ],
  ];
  const objects: string[] = [];
  objects.push("<< /Type /Catalog /Pages 2 0 R >>");
  const kids = pages.map((_, i) => `${3 + i * 2} 0 R`).join(" ");
  objects.push(`<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`);
  const fontId = 3 + pages.length * 2;
  pages.forEach((lines, i) => {
    const contentId = 4 + i * 2;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 420 300] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentId} 0 R >>`,
    );
    const body = lines
      .map((line, j) =>
        line
          ? `BT /F1 ${j === 0 ? 16 : 11} Tf 32 ${j === 0 ? 260 : 236 - j * 14} Td (${line.replace(/[()\\]/g, "\\$&")}) Tj ET`
          : "",
      )
      .filter(Boolean)
      .join("\n");
    objects.push(`<< /Length ${body.length} >>\nstream\n${body}\nendstream`);
  });
  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((obj, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${obj}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets)
    out += `${String(off).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  const bytes = new TextEncoder().encode(out);
  return new Uint8Array(bytes.buffer.slice(0) as ArrayBuffer);
}
