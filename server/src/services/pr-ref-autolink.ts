type TextRange = {
  start: number;
  end: number;
};

const PR_REF_REPO_PATTERN = String.raw`(?:ren-[\w.-]+|paperclip|open[-_]wearables[\w.-]*)`;
const PR_REF_PATTERN = new RegExp(
  String.raw`(^|[^\w[/])((?:frontbacklabs\/)?${PR_REF_REPO_PATTERN}#(\d+))(?!(?:frontbacklabs\/)?${PR_REF_REPO_PATTERN}#\d)`,
  "gi",
);

function pullRequestLink(visibleRef: string) {
  const match = /^(?:(?:frontbacklabs)\/)?(.+)#(\d+)$/i.exec(visibleRef);
  if (!match) return visibleRef;
  const [, repo, number] = match;
  return `[${visibleRef}](https://github.com/frontbacklabs/${repo.toLowerCase()}/pull/${number})`;
}

function rewriteBarePrRefs(text: string) {
  return text.replace(
    PR_REF_PATTERN,
    (_match, boundary: string, visibleRef: string) =>
      `${boundary}${pullRequestLink(visibleRef)}`,
  );
}

function lineEnd(text: string, start: number) {
  const newline = text.indexOf("\n", start);
  return newline === -1 ? text.length : newline + 1;
}

function lineWithoutTerminator(text: string, start: number, end: number) {
  let line = text.slice(start, end);
  if (line.endsWith("\n")) line = line.slice(0, -1);
  if (line.endsWith("\r")) line = line.slice(0, -1);
  return line;
}

function fencedCodeRanges(text: string): TextRange[] {
  const ranges: TextRange[] = [];
  let position = 0;
  let fence: {
    marker: "`" | "~";
    length: number;
    start: number;
    closePattern: RegExp;
  } | null = null;

  while (position < text.length) {
    const end = lineEnd(text, position);
    const line = lineWithoutTerminator(text, position, end);

    if (!fence) {
      const opening = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (opening) {
        const marker = opening[1]![0] as "`" | "~";
        const info = opening[2] ?? "";
        if (marker === "~" || !info.includes("`")) {
          const closePattern = marker === "`"
            ? new RegExp(`^ {0,3}\`{${opening[1]!.length},}\\s*$`)
            : new RegExp(`^ {0,3}~{${opening[1]!.length},}\\s*$`);
          fence = {
            marker,
            length: opening[1]!.length,
            start: position,
            closePattern,
          };
        }
      }
    } else {
      if (fence.closePattern.test(line)) {
        ranges.push({ start: fence.start, end });
        fence = null;
      }
    }

    position = end;
  }

  if (fence) ranges.push({ start: fence.start, end: text.length });
  return ranges;
}

function rangesOverlap(range: TextRange, start: number, end: number) {
  return range.start < end && start < range.end;
}

function normalizeReferenceLabel(label: string) {
  return label.trim().replace(/\s+/g, " ").toLowerCase();
}

function collectReferenceLabels(text: string, fences: TextRange[]) {
  const labels = new Set<string>();
  let position = 0;
  let fenceIndex = 0;
  while (position < text.length) {
    const end = lineEnd(text, position);
    while (fenceIndex < fences.length && fences[fenceIndex]!.end <= position) fenceIndex += 1;
    const overlappingFence = fences[fenceIndex];
    if (!overlappingFence || !rangesOverlap(overlappingFence, position, end)) {
      const line = lineWithoutTerminator(text, position, end);
      const definition = /^ {0,3}\[([^\]]+)\]:/.exec(line);
      if (definition) labels.add(normalizeReferenceLabel(definition[1]!));
    }
    position = end;
  }
  return labels;
}

function countRun(text: string, start: number, end: number, character: string) {
  let count = 0;
  while (start + count < end && text[start + count] === character) count += 1;
  return count;
}

type InlineDelimiterIndex = {
  backtickPositionsByLength: ReadonlyMap<number, readonly number[]>;
  closingBracket: ReadonlyMap<number, number>;
  closingParen: ReadonlyMap<number, number>;
};

function firstPositionAfter(positions: readonly number[], position: number) {
  let low = 0;
  let high = positions.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (positions[middle]! > position) high = middle;
    else low = middle + 1;
  }
  return low < positions.length ? positions[low]! : -1;
}

function findClosingBacktickRun(
  backtickPositionsByLength: ReadonlyMap<number, readonly number[]>,
  position: number,
  length: number,
) {
  const positions = backtickPositionsByLength.get(length);
  return positions ? firstPositionAfter(positions, position) : -1;
}

function collectInlineDelimiterIndex(text: string, start: number, end: number): InlineDelimiterIndex {
  const backtickRunLengths: Array<{ start: number; length: number }> = [];
  let scan = start;
  while (scan < end) {
    if (text[scan] === "`") {
      const length = countRun(text, scan, end, "`");
      backtickRunLengths.push({ start: scan, length });
      scan += length;
      continue;
    }
    scan += 1;
  }

  const mutableBacktickPositions = new Map<number, number[]>();
  for (const run of backtickRunLengths) {
    const positions = mutableBacktickPositions.get(run.length) ?? [];
    positions.push(run.start);
    mutableBacktickPositions.set(run.length, positions);
  }
  const backtickPositionsByLength = new Map<number, readonly number[]>(mutableBacktickPositions);

  const closingBracket = new Map<number, number>();
  const closingParen = new Map<number, number>();
  const bracketStack: number[] = [];
  const parenStack: number[] = [];
  let position = start;
  while (position < end) {
    const character = text[position];
    if (character === "\\") {
      position = Math.min(end, position + 2);
      continue;
    }
    if (character === "`") {
      const length = countRun(text, position, end, "`");
      const closing = findClosingBacktickRun(backtickPositionsByLength, position, length);
      position = closing === -1 ? position + length : closing + length;
      continue;
    }
    if (character === "[") {
      bracketStack.push(position);
    } else if (character === "]") {
      const opening = bracketStack.pop();
      if (opening !== undefined) closingBracket.set(opening, position);
    } else if (character === "(") {
      parenStack.push(position);
    } else if (character === ")") {
      const opening = parenStack.pop();
      if (opening !== undefined) closingParen.set(opening, position);
    }
    position += 1;
  }

  return { backtickPositionsByLength, closingBracket, closingParen };
}

function markdownLinkEnd(
  text: string,
  start: number,
  referenceLabels: ReadonlySet<string>,
  delimiters: InlineDelimiterIndex,
) {
  const closeBracket = delimiters.closingBracket.get(start);
  if (closeBracket === undefined) return -1;
  const label = text.slice(start + 1, closeBracket);
  const afterBracket = closeBracket + 1;

  if (text[afterBracket] === "(") {
    const closeParen = delimiters.closingParen.get(afterBracket);
    if (closeParen !== undefined) return closeParen + 1;
  }

  if (text[afterBracket] === "[") {
    const referenceClose = delimiters.closingBracket.get(afterBracket);
    if (referenceClose !== undefined) {
      const explicitLabel = text.slice(afterBracket + 1, referenceClose);
      const effectiveLabel = explicitLabel.trim() ? explicitLabel : label;
      if (referenceLabels.has(normalizeReferenceLabel(effectiveLabel))) {
        return referenceClose + 1;
      }
    }
  }

  if (referenceLabels.has(normalizeReferenceLabel(label))) return closeBracket + 1;
  return -1;
}

function pushRange(ranges: TextRange[], start: number, end: number) {
  if (end > start) ranges.push({ start, end });
}

function isAsciiLetter(character: string | undefined) {
  return character !== undefined && /[A-Za-z]/.test(character);
}

function isSchemeCharacter(character: string | undefined) {
  return character !== undefined && /[A-Za-z0-9+.-]/.test(character);
}

function schemeLengthAt(text: string, start: number, end: number) {
  if (!isAsciiLetter(text[start])) return 0;
  let position = start + 1;
  while (position < end && isSchemeCharacter(text[position])) position += 1;
  return text[position] === ":" ? position - start + 1 : 0;
}

function bareUrlLengthAt(text: string, start: number, end: number) {
  const schemeLength = schemeLengthAt(text, start, end);
  if (schemeLength === 0) return 0;
  let position = start + schemeLength;
  const firstUrlCharacter = position;
  while (
    position < end &&
    !/\s/.test(text[position]!) &&
    text[position] !== "<" &&
    text[position] !== ">" &&
    text[position] !== "`"
  ) {
    position += 1;
  }
  return position > firstUrlCharacter ? position - start : 0;
}

function autolinkLengthAt(text: string, start: number, end: number) {
  if (text[start] !== "<") return 0;
  const schemeLength = schemeLengthAt(text, start + 1, end);
  if (schemeLength === 0) return 0;
  let position = start + 1 + schemeLength;
  while (position < end && text[position] !== ">") {
    if (text[position] === "<" || /\s/.test(text[position]!)) return 0;
    position += 1;
  }
  return text[position] === ">" ? position + 1 - start : 0;
}

function collectInlineProtectedRangesInSegment(
  text: string,
  start: number,
  end: number,
  referenceLabels: ReadonlySet<string>,
  ranges: TextRange[],
) {
  const delimiters = collectInlineDelimiterIndex(text, start, end);
  let position = start;
  while (position < end) {
    const character = text[position];

    if (character === "\\") {
      position = Math.min(end, position + 2);
      continue;
    }

    if (character === "`") {
      const length = countRun(text, position, end, "`");
      const closing = findClosingBacktickRun(
        delimiters.backtickPositionsByLength,
        position,
        length,
      );
      if (closing !== -1) {
        const spanEnd = closing + length;
        pushRange(ranges, position, spanEnd);
        position = spanEnd;
      } else {
        position += length;
      }
      continue;
    }

    if (character === "<") {
      const autolinkLength = autolinkLengthAt(text, position, end);
      if (autolinkLength > 0) {
        pushRange(ranges, position, position + autolinkLength);
        position += autolinkLength;
        continue;
      }
    }

    if (character === "[") {
      const linkEnd = markdownLinkEnd(text, position, referenceLabels, delimiters);
      if (linkEnd !== -1) {
        pushRange(ranges, position, linkEnd);
        position = linkEnd;
        continue;
      }
    }

    if (isAsciiLetter(character)) {
      const urlLength = bareUrlLengthAt(text, position, end);
      if (urlLength > 0) {
        pushRange(ranges, position, position + urlLength);
        position += urlLength;
        continue;
      }
      while (position < end && isSchemeCharacter(text[position])) position += 1;
      continue;
    }

    position += 1;
  }
}

function complementRanges(length: number, ranges: TextRange[]) {
  const segments: TextRange[] = [];
  let cursor = 0;
  for (const range of ranges) {
    if (cursor < range.start) segments.push({ start: cursor, end: range.start });
    cursor = Math.max(cursor, range.end);
  }
  if (cursor < length) segments.push({ start: cursor, end: length });
  return segments;
}

function mergeRanges(ranges: TextRange[]) {
  const sorted = ranges
    .filter((range) => range.end > range.start)
    .sort((left, right) => left.start - right.start || left.end - right.end);
  const merged: TextRange[] = [];
  for (const range of sorted) {
    const previous = merged[merged.length - 1];
    if (previous && range.start <= previous.end) {
      previous.end = Math.max(previous.end, range.end);
    } else {
      merged.push({ ...range });
    }
  }
  return merged;
}

function protectedMarkdownRanges(text: string) {
  const fences = fencedCodeRanges(text);
  const referenceLabels = collectReferenceLabels(text, fences);
  const inlineRanges: TextRange[] = [];
  for (const segment of complementRanges(text.length, fences)) {
    collectInlineProtectedRangesInSegment(
      text,
      segment.start,
      segment.end,
      referenceLabels,
      inlineRanges,
    );
  }
  return mergeRanges([...fences, ...inlineRanges]);
}

export function autolinkPrRefs(text: string): string {
  if (!text) return text;
  const ranges = protectedMarkdownRanges(text);
  if (ranges.length === 0) return rewriteBarePrRefs(text);

  let rewritten = "";
  let cursor = 0;
  for (const range of ranges) {
    rewritten += rewriteBarePrRefs(text.slice(cursor, range.start));
    rewritten += text.slice(range.start, range.end);
    cursor = range.end;
  }
  rewritten += rewriteBarePrRefs(text.slice(cursor));
  return rewritten;
}

function unicodeCodePointLength(text: string) {
  let length = 0;
  for (const _character of text) length += 1;
  return length;
}

export function autolinkPrRefsWithinLimit(
  text: string,
  maxLength: number,
  lengthMode: "unicode-code-points" | "utf16" = "unicode-code-points",
): string {
  const rewritten = autolinkPrRefs(text);
  const rewrittenLength = lengthMode === "utf16"
    ? rewritten.length
    : unicodeCodePointLength(rewritten);
  return rewrittenLength > maxLength ? text : rewritten;
}

export function hasAgentOnlyAuthorship(
  authorAgentId: unknown,
  authorUserId?: unknown,
): boolean {
  return (
    typeof authorAgentId === "string" &&
    authorAgentId.length > 0 &&
    (authorUserId === null || authorUserId === undefined || authorUserId === "")
  );
}

export function autolinkPrRefsForAgent<T>(
  text: T,
  authorAgentId: unknown,
  authorUserId?: unknown,
  maxLength?: number,
): T {
  if (typeof text !== "string" || !hasAgentOnlyAuthorship(authorAgentId, authorUserId)) {
    return text;
  }
  const rewritten = maxLength === undefined
    ? autolinkPrRefs(text)
    : autolinkPrRefsWithinLimit(text, maxLength);
  return rewritten as T;
}
