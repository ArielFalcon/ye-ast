import { joinLines, lineOf, type ReplyText } from "./presentation/reply-text.ts";
import { renderSourceContext } from "./presentation-context.ts";
import type { EvidenceSelection, EvidenceSelectionResult } from "./select-evidence.ts";

export type EvidencePage = { limit: number; offset: number; returned: number; total: number; nextCursor?: string };

export function renderEvidenceSelection(input: {
  select: EvidenceSelection;
  records: EvidenceSelectionResult;
  page?: EvidencePage;
}): ReplyText {
  const { select, records, page } = input;
  const lines = [
    `Selection: ${JSON.stringify(select)}`,
    ...renderSourceContext(records.source),
    `Availability: ${records.availability}`,
  ];
  if (records.availability === "unavailable") {
    lines.push(`Reason: ${records.reason}`, `Evidence: ${JSON.stringify(records.evidence)}`);
  } else {
    lines.push(`Context: ${JSON.stringify(records.context)}`);
    if (page) lines.push(`Page: ${JSON.stringify(page)}`);
    lines.push(`Records: ${JSON.stringify(records.items)}`);
  }
  return joinLines(lines.map(lineOf));
}
