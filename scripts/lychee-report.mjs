/** Require a real summary before either fallback can turn failures green. */
export function validateLycheeReport(
  content,
  entries,
  exit = process.env.LYCHEE_EXIT_CODE
) {
  const counts = new Map();
  for (const [, key, value] of content.matchAll(
    /^\|[^|\r\n]*\b(Total|Errors|Timeouts|Unknown)[ \t]*\|[ \t]*(\d+)[ \t]*\|[ \t]*\r?$/gm
  )) {
    if (counts.has(key)) {
      throw new Error('Duplicate Lychee count');
    }
    counts.set(key, Number(value));
  }
  const failures =
    counts.get('Errors') +
    (counts.get('Timeouts') ?? 0) +
    (counts.get('Unknown') ?? 0);
  const total = counts.get('Total');
  if (
    !/^# (?:Link Checker Report|Summary)[ \t]*\r?$/m.test(content) ||
    !Number.isSafeInteger(total) ||
    total <= 0 ||
    failures > total ||
    entries !== failures ||
    (exit !== undefined && exit !== (failures ? '2' : '0'))
  ) {
    throw new Error(
      'Lychee report is empty, malformed, or contains no evidence for the failed checker'
    );
  }
}

export function extractErrorsSection(content, kind = 'Errors') {
  const lines = content.split('\n');
  const start = lines.findIndex(
    (line) =>
      /^#+\s+(Errors|Timeouts|Unknown) per input\s*$/.exec(line)?.[1] === kind
  );
  if (start === -1) {
    return kind === 'Errors' && !/^#+\s+[^\r\n]+ per input\s*$/m.test(content)
      ? content
      : '';
  }
  const heading = /^(#+)\s/.exec(lines[start])[1].length;
  const section = [];
  for (const line of lines.slice(start + 1)) {
    const next = /^(#+)\s/.exec(line);
    if (next && next[1].length <= heading) {
      break; // a sibling or parent heading ends the errors section
    }
    section.push(line);
  }
  return section.join('\n');
}

// Angle brackets delimit Lychee autolinks. Bare URLs are supported for old reports.
export const REPORT_LINK = String.raw`(?:<([^>\r\n]+)>|([^\s<>|)]+))`;

export function reportLink(autolink, bare) {
  return autolink ?? bare.replace(/[.,;!?]+$/, '');
}
