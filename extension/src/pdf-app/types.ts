import type { TranslationOrigin } from "../inpage/origin";

export type PdfViewMode = "bilingual" | "chinese" | "original";

export interface PdfParagraph {
  id: string;
  page: number;
  source: string;
  verbatim?: boolean;
  translation?: string;
  origin?: TranslationOrigin;
  pending?: boolean;
  error?: string;
}

export interface PdfPageData {
  pageNumber: number;
  paragraphs: PdfParagraph[];
}
