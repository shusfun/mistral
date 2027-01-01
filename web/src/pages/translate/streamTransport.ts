import { ApiError, childTrace } from "../../api";
import { parseNdjsonChunk, type StreamEvent } from "../../translate-stream";

export async function readTranslateStream(
  body: Record<string, unknown>,
  trace: string,
  signal: AbortSignal,
  onEvent: (event: StreamEvent) => void,
  onAuthExpired: () => void,
): Promise<void> {
  const span = childTrace(trace);
  let response: Response;
  try {
    response = await fetch("/api/v1/translate/stream", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Mistral-UI": "1",
        traceparent: span,
      },
      body: JSON.stringify(body),
      signal,
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : undefined;
    const name = err instanceof Error ? err.name : undefined;
    if (name === "AbortError" || signal.aborted) {
      throw new ApiError("cancelled", 0);
    }
    throw new ApiError("networkError", 0, message);
  }

  if (!response.ok) {
    const text = await response.text().catch(() => "");
    let code = response.status === 401 ? "invalid_token" : `HTTP_${response.status}`;
    let detail: string | undefined;
    if (text) {
      try {
        const parsed = JSON.parse(text) as {
          error?: string | { code?: string; detail?: string };
        };
        code =
          (typeof parsed?.error === "string"
            ? parsed.error
            : parsed?.error?.code) || code;
        detail =
          typeof parsed?.error === "object" ? parsed.error?.detail : undefined;
      } catch {
        // keep fallback HTTP error code
      }
    }
    if (response.status === 401) {
      onAuthExpired();
    }
    throw new ApiError(code, response.status, detail);
  }

  if (!response.body) {
    throw new ApiError("invalid_response", response.status);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const handleLine = (line: string) => {
    let ev: StreamEvent;
    try {
      ev = JSON.parse(line) as StreamEvent;
    } catch {
      return;
    }
    if (ev && typeof ev === "object" && "type" in ev) {
      onEvent(ev);
    }
  };

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      const decoded = decoder.decode(value, { stream: true });
      const parsed = parseNdjsonChunk(buffer, decoded);
      buffer = parsed.rest;
      for (const line of parsed.lines) handleLine(line);
    }
    const tail = buffer + decoder.decode();
    if (tail.trim()) handleLine(tail.trim());
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // reader may already be released after abort
    }
  }
}
