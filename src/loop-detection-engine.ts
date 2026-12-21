import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  buildDetectionDedupeKey,
  type DetectedLoopEvent,
  type DetectionClassification,
  type LoopKind,
  type ModelDescriptor,
  toSessionId,
} from "./recovery-domain.ts";

export const LOOP_RECOVERY_DETECTION_CHANNEL = "loop-recovery:detect";

const LOOP_CLASSIFICATIONS = {
  thinking_repeat: "recoverable-stream",
  thinking_cycle: "recoverable-stream",
  output_repeat: "recoverable-stream",
  output_cycle: "recoverable-stream",
  tool_argument_loop: "recoverable-stream",
  truncated_write_loop: "recoverable-tool-churn",
  write_churn_loop: "recoverable-tool-churn",
  tool_sequence_loop: "recoverable-tool-churn",
  reasoning_stagnation: "recoverable-post-turn",
  excessive_reread: "in-place-tool-guard",
} as const satisfies Record<LoopKind, DetectionClassification>;

const TRIVIAL_SYNTAX_CHARS = new Set(["{", "}", "[", "]", "(", ")", ";", ",", "`", " "]);
const NUMBER_PREFIX_DELIMITERS = new Set(["│", "|", ":", ".", ")"]);
const MAX_LINE_CYCLE_PERIOD = 24;
const SHINGLE_MIN_OCCURRENCES = 5;
const SHINGLE_MAX_NOVEL_BODY_RATIO = 0.2;
const SHINGLE_MIN_CLONED_BODY_RATIO = 0.75;
const SHINGLE_TAIL_WINDOW_LINES = 40;
const SHINGLE_MAX_TAIL_UNIQUE_RATIO = 0.55;
const ANCHOR_MIN_PAIR_JACCARD = 0.6;
const ANCHOR_TAIL_BLOCK_COUNT = 2;
const TOOL_EXACT_THREE_COPY_MAX_PERIOD = 256;
const MIN_DUPLICATE_EDIT_HUNK_CHARS = 32;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isLoopKind(value: string): value is LoopKind {
  return Object.hasOwn(LOOP_CLASSIFICATIONS, value);
}

function isDetectionClassification(value: string): value is DetectionClassification {
  return (
    value === "recoverable-stream" ||
    value === "recoverable-tool-churn" ||
    value === "recoverable-post-turn" ||
    value === "in-place-tool-guard"
  );
}

function hashFnv1a(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16);
}

function canonicalSerialize(value: unknown, depth = 0): string {
  if (depth > 8) return '"[depth]"';
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalSerialize(item, depth + 1)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${canonicalSerialize(record[key], depth + 1)}`)
    .join(",")}}`;
}

function countDistinctChars(slice: string): number {
  const seen = new Set<string>();
  for (let i = 0; i < slice.length; i += 1) {
    seen.add(slice[i] ?? "");
    if (seen.size >= 6) return seen.size;
  }
  return seen.size;
}

function collapseAsciiWhitespace(text: string): string {
  let result = "";
  let prevSpace = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? "";
    const isSpace = ch === " " || ch === "\t" || ch === "\r" || ch === "\n";
    if (isSpace) {
      if (!prevSpace && result.length > 0) {
        result += " ";
        prevSpace = true;
      }
    } else {
      result += ch;
      prevSpace = false;
    }
  }
  return result.trim();
}

function stripLeadingNumberDelimiter(text: string): string {
  let index = 0;
  while (index < text.length && index < 6) {
    const code = text.charCodeAt(index);
    if (code >= 48 && code <= 57) {
      index += 1;
    } else {
      break;
    }
  }
  if (index === 0) return text;
  while (index < text.length && (text[index] === " " || text[index] === "\t")) {
    index += 1;
  }
  const delimiter = text[index] ?? "";
  if (!NUMBER_PREFIX_DELIMITERS.has(delimiter)) return text;
  index += 1;
  if (index >= text.length || (text[index] !== " " && text[index] !== "\t")) return text;
  while (index < text.length && (text[index] === " " || text[index] === "\t")) {
    index += 1;
  }
  return text.slice(index);
}

export function unescapeJsonStreamPreview(raw: string): string {
  let output = "";
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i] ?? "";
    if (ch === "\\" && i + 1 < raw.length) {
      const next = raw[i + 1] ?? "";
      if (next === "n") {
        output += "\n";
        i += 1;
        continue;
      }
      if (next === "r") {
        output += "\r";
        i += 1;
        continue;
      }
      if (next === "t") {
        output += "\t";
        i += 1;
        continue;
      }
      if (next === '"' || next === "\\" || next === "/") {
        output += next;
        i += 1;
        continue;
      }
    }
    output += ch;
  }
  return output;
}

export function normalizeCodeOrProseLine(line: string): string {
  const trimmed = line.trim();
  if (trimmed.length === 0) return "";
  const stripped = stripLeadingNumberDelimiter(trimmed).trim();
  return collapseAsciiWhitespace(stripped);
}

export function isTrivialSyntaxLine(normalized: string): boolean {
  if (normalized.length < 4) return true;
  for (let i = 0; i < normalized.length; i += 1) {
    if (!TRIVIAL_SYNTAX_CHARS.has(normalized[i] ?? "")) {
      return false;
    }
  }
  return true;
}

export function detectExactTailPeriod(
  text: string,
  options?: { minPeriod?: number; maxPeriod?: number; requireThreeCopiesBelowPeriod?: number },
): { cleanPrefixLength: number; period: number; copies: number } | null {
  const minPeriod = options?.minPeriod ?? 36;
  const maxPeriod = options?.maxPeriod ?? 1200;
  const threeCopyThreshold = options?.requireThreeCopiesBelowPeriod ?? 72;
  const end = text.length;
  const upperBound = Math.min(maxPeriod, Math.floor(end / 2));
  if (end < minPeriod * 2 || upperBound < minPeriod) return null;

  for (let period = minPeriod; period <= upperBound; period += 1) {
    const mid = Math.floor(period / 2);
    if (
      text.charCodeAt(end - 1) !== text.charCodeAt(end - 1 - period) ||
      text.charCodeAt(end - 2) !== text.charCodeAt(end - 2 - period) ||
      text.charCodeAt(end - mid) !== text.charCodeAt(end - mid - period)
    ) {
      continue;
    }

    let matched = 0;
    let cursor = end;
    while (
      cursor > period &&
      text.charCodeAt(cursor - 1) === text.charCodeAt(cursor - 1 - period)
    ) {
      matched += 1;
      cursor -= 1;
    }
    const copies = Math.floor(matched / period) + 1;
    const minCopies = period < threeCopyThreshold ? 3 : 2;
    if (copies < minCopies) continue;
    const unit = text.slice(end - period, end);
    if (countDistinctChars(unit) < 6) continue;
    const cleanPrefixLength = Math.max(0, end - matched - period);
    return { cleanPrefixLength, period, copies };
  }
  return null;
}

interface IndexedLine {
  norm: string;
  hash: string;
  startOffset: number;
}

function isShingleEpisodeLoop(
  lines: readonly IndexedLine[],
  positions: readonly number[],
): boolean {
  if (positions.length < SHINGLE_MIN_OCCURRENCES) return false;
  const recent = positions.slice(-SHINGLE_MIN_OCCURRENCES);
  const firstPos = recent[0];
  const lastPos = recent[SHINGLE_MIN_OCCURRENCES - 1];
  if (firstPos === undefined || lastPos === undefined) return false;

  const spanEnd = Math.min(lines.length, lastPos + 3);
  const lineFreq = new Map<string, number>();
  for (let idx = firstPos; idx < spanEnd; idx += 1) {
    const line = lines[idx];
    if (line !== undefined) {
      lineFreq.set(line.hash, (lineFreq.get(line.hash) ?? 0) + 1);
    }
  }

  let totalBodyLines = 0;
  let novelBodyLines = 0;
  let clonedBodyLines = 0;
  let intervalsWithTwoUniqueLines = 0;

  for (let m = 0; m + 1 < recent.length; m += 1) {
    const startOccurrence = recent[m];
    const nextOccurrence = recent[m + 1];
    if (startOccurrence === undefined || nextOccurrence === undefined) continue;
    const bodyStart = startOccurrence + 3;
    const bodyEnd = nextOccurrence;
    const bodyLen = Math.max(0, bodyEnd - bodyStart);
    totalBodyLines += bodyLen;

    let intervalUnique = 0;
    for (let idx = bodyStart; idx < bodyEnd; idx += 1) {
      const freq = lineFreq.get(lines[idx]?.hash ?? "") ?? 0;
      if (freq <= 1) {
        intervalUnique += 1;
        novelBodyLines += 1;
      } else if (freq >= 4) {
        clonedBodyLines += 1;
      }
    }
    if (intervalUnique >= 2) {
      intervalsWithTwoUniqueLines += 1;
    }
  }

  if (totalBodyLines === 0) return true;
  return (
    intervalsWithTwoUniqueLines < recent.length - 1 &&
    novelBodyLines / totalBodyLines <= SHINGLE_MAX_NOVEL_BODY_RATIO &&
    clonedBodyLines / totalBodyLines >= SHINGLE_MIN_CLONED_BODY_RATIO
  );
}

function computeTailUniqueLineRatio(lines: readonly IndexedLine[]): number {
  const window = lines.slice(-SHINGLE_TAIL_WINDOW_LINES);
  if (window.length === 0) return 0;
  const unique = new Set<string>();
  for (const line of window) {
    unique.add(line.hash);
  }
  return unique.size / window.length;
}

export function detectNormalizedLineLoop(
  text: string,
): { cleanPrefixLength: number; summary: string } | null {
  const lastNewline = text.lastIndexOf("\n");
  if (lastNewline === -1) return null;

  const lines: IndexedLine[] = [];
  let lineStart = 0;
  while (lineStart <= lastNewline) {
    const lineEnd = text.indexOf("\n", lineStart);
    if (lineEnd === -1) break;
    const rawLine = text.slice(lineStart, lineEnd);
    const norm = normalizeCodeOrProseLine(rawLine);
    if (!isTrivialSyntaxLine(norm)) {
      lines.push({ norm, hash: hashFnv1a(norm), startOffset: lineStart });
      if (lines.length > 160) {
        lines.shift();
      }
    }
    lineStart = lineEnd + 1;
  }

  for (let k = 1; k <= MAX_LINE_CYCLE_PERIOD; k += 1) {
    const requiredRepeats = k <= 2 ? 4 : 3;
    const span = k * requiredRepeats;
    if (lines.length < span) continue;
    let matched = true;
    let startIdx = lines.length - span;
    for (let offset = k; offset < span; offset += 1) {
      const curr = lines[startIdx + offset];
      const prev = lines[startIdx + offset - k];
      if (!curr || !prev || curr.hash !== prev.hash || curr.norm !== prev.norm) {
        matched = false;
        break;
      }
    }
    if (!matched) continue;
    while (startIdx >= k) {
      let prevCycleMatches = true;
      for (let i = 0; i < k; i += 1) {
        const earlier = lines[startIdx - k + i];
        const current = lines[startIdx + i];
        if (
          !earlier ||
          !current ||
          earlier.hash !== current.hash ||
          earlier.norm !== current.norm
        ) {
          prevCycleMatches = false;
          break;
        }
      }
      if (!prevCycleMatches) break;
      startIdx -= k;
    }
    let unitChars = 0;
    for (let i = 0; i < k; i += 1) {
      unitChars += lines[startIdx + i]?.norm.length ?? 0;
    }
    if (unitChars < 44) continue;
    return {
      cleanPrefixLength: lines[startIdx]?.startOffset ?? 0,
      summary: `line-cycle-${k}`,
    };
  }

  const shinglePositions = new Map<string, { positions: number[]; secondOffset: number }>();
  for (let i = 0; i + 2 < lines.length; i += 1) {
    const l0 = lines[i];
    const l1 = lines[i + 1];
    const l2 = lines[i + 2];
    if (!l0 || !l1 || !l2) continue;
    const combinedLen = l0.norm.length + l1.norm.length + l2.norm.length;
    if (combinedLen < 75) continue;
    const key = `${l0.hash}|${l1.hash}|${l2.hash}`;
    const existing = shinglePositions.get(key);
    if (existing === undefined) {
      shinglePositions.set(key, { positions: [i], secondOffset: l0.startOffset });
      continue;
    }
    const lastPos = existing.positions.at(-1);
    if (lastPos !== undefined && i < lastPos + 3) continue;
    existing.positions.push(i);
    if (existing.positions.length === 2) {
      existing.secondOffset = l0.startOffset;
    }
    if (
      existing.positions.length >= SHINGLE_MIN_OCCURRENCES &&
      isShingleEpisodeLoop(lines, existing.positions) &&
      computeTailUniqueLineRatio(lines) <= SHINGLE_MAX_TAIL_UNIQUE_RATIO
    ) {
      return {
        cleanPrefixLength: existing.secondOffset,
        summary: "line-shingle-3",
      };
    }
  }
  return null;
}

interface ConceptBlock {
  startOffset: number;
  normalized: string;
  tokens: Set<string>;
}

function extractTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  let current = "";
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    const isWord =
      (code >= 48 && code <= 57) ||
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) ||
      code === 95 ||
      code === 45 ||
      code > 127;
    if (isWord) {
      current += text[i] ?? "";
    } else if (current.length > 0) {
      if (current.length >= 4) tokens.add(current);
      current = "";
    }
  }
  if (current.length >= 4) tokens.add(current);
  return tokens;
}

function tokenJaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) {
    if (b.has(token)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function addConceptBlock(blocks: ConceptBlock[], startOffset: number, rawBlock: string): void {
  if (rawBlock.includes("```")) return;
  const trimmed = rawBlock.trim();
  if (trimmed.length < 48 || trimmed.startsWith("|")) return;

  const firstNewline = trimmed.indexOf("\n");
  const head =
    firstNewline === -1
      ? stripLeadingNumberDelimiter(trimmed)
      : `${stripLeadingNumberDelimiter(trimmed.slice(0, firstNewline))}\n${trimmed.slice(firstNewline + 1)}`;
  const normalized = collapseAsciiWhitespace(head).toLowerCase();
  if (normalized.length < 42) return;

  blocks.push({
    startOffset,
    normalized,
    tokens: extractTokens(normalized),
  });
}

function splitParagraphBlocks(text: string): ConceptBlock[] {
  const blocks: ConceptBlock[] = [];
  const len = text.length;
  let fenceOpen = false;
  let blockStart = 0;
  let blockLines: string[] = [];

  const flushBlock = (endOffset: number) => {
    if (blockLines.length > 0) {
      addConceptBlock(blocks, blockStart, blockLines.join("\n"));
      blockLines = [];
    }
    blockStart = endOffset;
  };

  let cursor = 0;
  while (cursor <= len) {
    const newlineIndex = text.indexOf("\n", cursor);
    const lineEnd = newlineIndex === -1 ? len : newlineIndex;
    const line = text.slice(cursor, lineEnd);
    const trimmedLine = line.trim();
    const isFenceLine = trimmedLine.startsWith("```");

    if (isFenceLine) {
      if (!fenceOpen) {
        flushBlock(cursor);
        fenceOpen = true;
      } else {
        fenceOpen = false;
        blockStart = newlineIndex === -1 ? len : lineEnd + 1;
      }
    } else if (fenceOpen) {
      // Skip lines inside a fenced code block so blank lines do not create paragraphs.
    } else if (trimmedLine.length === 0) {
      flushBlock(cursor);
      blockStart = newlineIndex === -1 ? len : lineEnd + 1;
    } else {
      if (blockLines.length === 0) blockStart = cursor;
      blockLines.push(line);
    }

    if (newlineIndex === -1) break;
    cursor = lineEnd + 1;
  }
  flushBlock(len);

  return blocks;
}

export function detectConceptBlockCycle(
  text: string,
): { cleanPrefixLength: number; summary: string } | null {
  const blocks = splitParagraphBlocks(text);
  if (blocks.length < 3) return null;

  const anchorGroups = new Map<string, { blocks: ConceptBlock[]; secondOffset: number }>();
  const tailStartIndex = Math.max(0, blocks.length - ANCHOR_TAIL_BLOCK_COUNT);
  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index];
    if (block === undefined) continue;
    const anchor = block.normalized.slice(0, 42);
    const prev = anchorGroups.get(anchor);
    if (prev === undefined) {
      anchorGroups.set(anchor, { blocks: [block], secondOffset: block.startOffset });
      continue;
    }
    prev.blocks.push(block);
    if (prev.blocks.length === 2) {
      prev.secondOffset = block.startOffset;
    }
    if (prev.blocks.length >= 3) {
      const b0 = prev.blocks.at(-3);
      const b1 = prev.blocks.at(-2);
      const b2 = prev.blocks.at(-1);
      if (b0 !== undefined && b1 !== undefined && b2 !== undefined) {
        const minPairSim = Math.min(
          tokenJaccard(b0.tokens, b1.tokens),
          tokenJaccard(b1.tokens, b2.tokens),
          tokenJaccard(b0.tokens, b2.tokens),
        );
        if (minPairSim >= ANCHOR_MIN_PAIR_JACCARD && index >= tailStartIndex) {
          return { cleanPrefixLength: prev.secondOffset, summary: "paragraph-anchor-cycle" };
        }
      }
    }
  }

  if (blocks.length >= 4) {
    for (let i = 0; i < blocks.length; i += 1) {
      const base = blocks[i];
      if (!base) continue;
      let matches = 1;
      let secondOffset = base.startOffset;
      for (let j = i + 1; j < blocks.length; j += 1) {
        const candidate = blocks[j];
        if (!candidate) continue;
        if (tokenJaccard(base.tokens, candidate.tokens) >= 0.78) {
          matches += 1;
          if (matches === 2) secondOffset = candidate.startOffset;
          if (matches >= 4) {
            return { cleanPrefixLength: secondOffset, summary: "paragraph-token-cycle" };
          }
        }
      }
    }
  }
  return null;
}

function buildLineSet(text: string): Set<string> {
  const out = new Set<string>();
  const lines = text.split("\n");
  for (const line of lines) {
    const norm = normalizeCodeOrProseLine(line);
    if (!isTrivialSyntaxLine(norm)) out.add(norm);
  }
  return out;
}

function extractPathArg(args: Record<string, unknown>): string | null {
  for (const key of ["path", "file_path", "filename", "file"]) {
    const candidate = args[key];
    if (typeof candidate === "string" && candidate.length > 0) return candidate;
  }
  return null;
}

function isJsonWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\r" || ch === "\n";
}

export function extractJsonStringPropertyValues(rawJson: string, propertyName: string): string[] {
  const values: string[] = [];
  const len = rawJson.length;
  let i = 0;

  const readJsonString = (): { value: string; closed: boolean } => {
    let out = "";
    i += 1;
    while (i < len) {
      const ch = rawJson[i] ?? "";
      if (ch === '"') {
        i += 1;
        return { value: out, closed: true };
      }
      if (ch === "\\") {
        if (i + 1 >= len) {
          i += 1;
          return { value: out, closed: false };
        }
        const next = rawJson[i + 1] ?? "";
        if (next === "n") out += "\n";
        else if (next === "r") out += "\r";
        else if (next === "t") out += "\t";
        else if (next === '"' || next === "\\" || next === "/") out += next;
        else if (next === "u" && i + 5 < len) {
          const hex = rawJson.slice(i + 2, i + 6);
          const code = Number.parseInt(hex, 16);
          if (!Number.isNaN(code)) {
            out += String.fromCharCode(code);
            i += 6;
            continue;
          }
          out += next;
        } else {
          out += ch + next;
        }
        i += 2;
        continue;
      }
      out += ch;
      i += 1;
    }
    return { value: out, closed: false };
  };

  while (i < len) {
    if (rawJson[i] !== '"') {
      i += 1;
      continue;
    }
    const keyToken = readJsonString();
    if (!keyToken.closed) break;
    while (i < len && isJsonWhitespace(rawJson[i] ?? "")) {
      i += 1;
    }
    if (rawJson[i] !== ":") continue;
    i += 1;
    while (i < len && isJsonWhitespace(rawJson[i] ?? "")) {
      i += 1;
    }
    if (rawJson[i] === '"') {
      const valueToken = readJsonString();
      if (keyToken.value === propertyName) {
        values.push(valueToken.value);
      }
      if (!valueToken.closed) break;
    }
  }
  return values;
}

function sumChunkLengths(chunks: readonly string[]): number {
  let total = 0;
  for (const chunk of chunks) {
    total += chunk.length;
  }
  return total;
}

function extractToolCandidatePayloads(
  toolName: string,
  args: Record<string, unknown>,
  rawDelta: string,
): string[] {
  const normalizedName = toolName.toLowerCase();
  if (normalizedName === "write") {
    const parsed =
      typeof args["content"] === "string" && args["content"].length > 0 ? [args["content"]] : [];
    const streamed = extractJsonStringPropertyValues(rawDelta, "content");
    return sumChunkLengths(streamed) > sumChunkLengths(parsed) ? streamed : parsed;
  }
  if (normalizedName === "edit") {
    const parsed: string[] = [];
    if (typeof args["newText"] === "string" && args["newText"].length > 0) {
      parsed.push(args["newText"]);
    }
    const edits = args["edits"];
    if (Array.isArray(edits)) {
      for (const item of edits) {
        if (
          isPlainRecord(item) &&
          typeof item["newText"] === "string" &&
          item["newText"].length > 0
        ) {
          parsed.push(item["newText"]);
        }
      }
    }
    const streamed = extractJsonStringPropertyValues(rawDelta, "newText");
    return sumChunkLengths(streamed) > sumChunkLengths(parsed) ? streamed : parsed;
  }
  return [];
}

function hasRepeatedIdenticalEditHunks(args: Record<string, unknown>): boolean {
  const edits = args["edits"];
  if (!Array.isArray(edits) || edits.length < 3) return false;
  const counts = new Map<string, number>();
  for (const item of edits) {
    if (!isPlainRecord(item)) continue;
    const oldText = item["oldText"];
    const newText = item["newText"];
    if (typeof oldText !== "string" || typeof newText !== "string") continue;
    if (newText.trim().length < MIN_DUPLICATE_EDIT_HUNK_CHARS) continue;
    const key = canonicalSerialize({ oldText, newText });
    const next = (counts.get(key) ?? 0) + 1;
    if (next >= 3) return true;
    counts.set(key, next);
  }
  return false;
}

function detectRepeatingToolSequence(history: readonly string[]): number {
  const len = history.length;
  for (let window = 1; window <= 4; window += 1) {
    if (len < window * 2) continue;
    let identical = true;
    for (let i = 0; i < window; i += 1) {
      if (history[len - window + i] !== history[len - window * 2 + i]) {
        identical = false;
        break;
      }
    }
    if (identical) return window;
  }
  return 0;
}

function extractTrailingThinkingText(message: AssistantMessage): string {
  for (let i = message.content.length - 1; i >= 0; i -= 1) {
    const block = message.content[i];
    if (block?.type === "thinking") return block.thinking;
  }
  return "";
}

function extractModelDescriptor(raw: unknown): ModelDescriptor | null {
  if (!isPlainRecord(raw)) return null;
  const id = raw["id"];
  const name = raw["name"];
  const provider = raw["provider"];
  if (typeof id !== "string" || typeof name !== "string" || typeof provider !== "string") {
    return null;
  }
  return { id, name, provider };
}

export function parseExternalDetectionPayload(raw: unknown): DetectedLoopEvent | null {
  if (!isPlainRecord(raw)) return null;
  const kindRaw = raw["kind"];
  const timestamp = raw["timestamp"];
  const sessionIdRaw = raw["sessionId"];
  const turnIndex = raw["turnIndex"];
  const consecutiveLoops = raw["consecutiveLoops"];
  if (
    typeof kindRaw !== "string" ||
    !isLoopKind(kindRaw) ||
    typeof timestamp !== "string" ||
    timestamp.length === 0 ||
    typeof sessionIdRaw !== "string" ||
    sessionIdRaw.length === 0 ||
    typeof turnIndex !== "number" ||
    !Number.isInteger(turnIndex) ||
    turnIndex < 0 ||
    typeof consecutiveLoops !== "number" ||
    !Number.isInteger(consecutiveLoops) ||
    consecutiveLoops < 0
  ) {
    return null;
  }
  const classRaw = raw["classification"];
  const classification =
    typeof classRaw === "string" && isDetectionClassification(classRaw)
      ? classRaw
      : LOOP_CLASSIFICATIONS[kindRaw];
  const sessionId = toSessionId(sessionIdRaw);
  const cleanPrefixRaw = raw["cleanPrefixLength"];
  const targetIndexRaw = raw["targetContentIndex"];
  return {
    kind: kindRaw,
    classification,
    timestamp,
    model: extractModelDescriptor(raw["model"]),
    sessionId,
    turnIndex,
    consecutiveLoops,
    cleanPrefixLength:
      typeof cleanPrefixRaw === "number" && Number.isFinite(cleanPrefixRaw) && cleanPrefixRaw >= 0
        ? cleanPrefixRaw
        : null,
    targetContentIndex:
      typeof targetIndexRaw === "number" && Number.isInteger(targetIndexRaw) && targetIndexRaw >= 0
        ? targetIndexRaw
        : null,
    toolName: typeof raw["toolName"] === "string" ? raw["toolName"] : null,
    targetPath: typeof raw["targetPath"] === "string" ? raw["targetPath"] : null,
    summary: typeof raw["summary"] === "string" ? raw["summary"] : kindRaw,
    dedupeKey: buildDetectionDedupeKey({
      sessionId,
      turnIndex,
      kind: kindRaw,
      timestamp,
    }),
  };
}

export interface StreamDetectionHit {
  kind: LoopKind;
  classification: DetectionClassification;
  cleanPrefixLength: number | null;
  targetContentIndex: number | null;
  toolName: string | null;
  targetPath: string | null;
  summary: string;
}

export type PreToolCallDecision =
  | { block: false }
  | {
      block: true;
      reason: string;
      kind: LoopKind;
      classification: DetectionClassification;
      shouldAbortRun: boolean;
      targetPath: string | null;
      summary: string;
    };

export interface LoopDetectionEngine {
  resetStream: () => void;
  resetTask: () => void;
  inspectStreamingUpdate: (input: {
    message: AssistantMessage;
    assistantEventType: string;
    contentIndex: number | null;
    delta?: string | undefined;
    intervalChars: number;
  }) => StreamDetectionHit | null;
  inspectPreToolCall: (input: {
    toolName: string;
    args: Record<string, unknown>;
    maxWriteSamePathConsecutive: number;
    maxSameFileReads: number;
  }) => PreToolCallDecision;
  recordCompletedToolCall: (toolName: string, args: Record<string, unknown>) => void;
  inspectFinishedAssistantMessage: (input: {
    message: AssistantMessage;
    includePostTurnLoops: boolean;
  }) => StreamDetectionHit | null;
  nextConsecutiveLoopCount: () => number;
  resetConsecutiveLoopCount: () => void;
}

export function createLoopDetectionEngine(): LoopDetectionEngine {
  let thinkingCheckpoints = new Map<number, number>();
  let textCheckpoints = new Map<number, number>();
  let toolCheckpoints = new Map<number, number>();
  let rawToolDeltasByIndex = new Map<number, string>();
  let toolHistory: string[] = [];
  let consecutiveBlockedSequenceCount = 0;
  let readsByPath = new Map<string, number>();
  let unverifiedWritesByPath = new Map<string, { hashes: string[]; lineSets: Set<string>[] }>();
  let recentThinkingTokenSets: Set<string>[] = [];
  let consecutiveLoops = 0;

  const resetStream = () => {
    thinkingCheckpoints = new Map();
    textCheckpoints = new Map();
    toolCheckpoints = new Map();
    rawToolDeltasByIndex = new Map();
  };

  const resetTask = () => {
    resetStream();
    toolHistory = [];
    consecutiveBlockedSequenceCount = 0;
    readsByPath = new Map();
    unverifiedWritesByPath = new Map();
    recentThinkingTokenSets = [];
    consecutiveLoops = 0;
  };

  const shouldCheck = (
    checkpoints: Map<number, number>,
    index: number,
    length: number,
    intervalChars: number,
    force: boolean,
  ): boolean => {
    const prev = checkpoints.get(index) ?? 0;
    if (length < prev) {
      checkpoints.set(index, 0);
      return force || length >= intervalChars;
    }
    if (!force && length < prev + intervalChars) return false;
    checkpoints.set(index, length);
    return true;
  };

  return {
    resetStream,
    resetTask,
    nextConsecutiveLoopCount: () => {
      consecutiveLoops += 1;
      return consecutiveLoops;
    },
    resetConsecutiveLoopCount: () => {
      consecutiveLoops = 0;
    },
    inspectStreamingUpdate: (input) => {
      const idx = input.contentIndex;
      if (idx === null) return null;
      const interval = Math.max(128, input.intervalChars);
      const block = input.message.content[idx];
      const eventType = input.assistantEventType;

      if (
        eventType === "thinking_start" ||
        eventType === "thinking_delta" ||
        eventType === "thinking_end"
      ) {
        if (block?.type !== "thinking") return null;
        const text = block.thinking;
        if (
          !shouldCheck(
            thinkingCheckpoints,
            idx,
            text.length,
            interval,
            eventType === "thinking_end",
          )
        ) {
          return null;
        }
        const tailHit = detectExactTailPeriod(text);
        if (tailHit !== null) {
          return {
            kind: "thinking_repeat",
            classification: "recoverable-stream",
            cleanPrefixLength: tailHit.cleanPrefixLength,
            targetContentIndex: idx,
            toolName: null,
            targetPath: null,
            summary: `exact-period-${tailHit.period}x${tailHit.copies}`,
          };
        }
        const lineHit = detectNormalizedLineLoop(text);
        if (lineHit !== null) {
          return {
            kind: "thinking_repeat",
            classification: "recoverable-stream",
            cleanPrefixLength: lineHit.cleanPrefixLength,
            targetContentIndex: idx,
            toolName: null,
            targetPath: null,
            summary: lineHit.summary,
          };
        }
        const conceptHit = detectConceptBlockCycle(text);
        if (conceptHit !== null) {
          return {
            kind: "thinking_cycle",
            classification: "recoverable-stream",
            cleanPrefixLength: conceptHit.cleanPrefixLength,
            targetContentIndex: idx,
            toolName: null,
            targetPath: null,
            summary: conceptHit.summary,
          };
        }
        return null;
      }

      if (eventType === "text_start" || eventType === "text_delta" || eventType === "text_end") {
        if (block?.type !== "text") return null;
        const text = block.text;
        if (!shouldCheck(textCheckpoints, idx, text.length, interval, eventType === "text_end")) {
          return null;
        }
        const tailHit = detectExactTailPeriod(text);
        if (tailHit !== null) {
          return {
            kind: "output_repeat",
            classification: "recoverable-stream",
            cleanPrefixLength: tailHit.cleanPrefixLength,
            targetContentIndex: idx,
            toolName: null,
            targetPath: null,
            summary: `exact-period-${tailHit.period}x${tailHit.copies}`,
          };
        }
        const lineHit = detectNormalizedLineLoop(text);
        if (lineHit !== null) {
          return {
            kind: "output_repeat",
            classification: "recoverable-stream",
            cleanPrefixLength: lineHit.cleanPrefixLength,
            targetContentIndex: idx,
            toolName: null,
            targetPath: null,
            summary: lineHit.summary,
          };
        }
        const conceptHit = detectConceptBlockCycle(text);
        if (conceptHit !== null) {
          return {
            kind: "output_cycle",
            classification: "recoverable-stream",
            cleanPrefixLength: conceptHit.cleanPrefixLength,
            targetContentIndex: idx,
            toolName: null,
            targetPath: null,
            summary: conceptHit.summary,
          };
        }
        return null;
      }

      if (
        eventType === "toolcall_start" ||
        eventType === "toolcall_delta" ||
        eventType === "toolcall_end"
      ) {
        if (block?.type !== "toolCall") return null;
        const toolNameLower = block.name.toLowerCase();
        if (eventType === "toolcall_start") {
          rawToolDeltasByIndex.set(idx, "");
          toolCheckpoints.set(idx, 0);
          return null;
        }
        const prevRaw = rawToolDeltasByIndex.get(idx) ?? "";
        const nextRaw = input.delta ? prevRaw + input.delta : prevRaw;
        rawToolDeltasByIndex.set(idx, nextRaw);
        if (toolNameLower !== "write" && toolNameLower !== "edit") {
          return null;
        }
        const argsRecord = isPlainRecord(block.arguments) ? block.arguments : {};
        const candidates = extractToolCandidatePayloads(block.name, argsRecord, nextRaw);
        const totalCandidateLength = sumChunkLengths(candidates);
        const hasDuplicateHunks =
          toolNameLower === "edit" && hasRepeatedIdenticalEditHunks(argsRecord);
        if (
          (!hasDuplicateHunks && totalCandidateLength < 256) ||
          !shouldCheck(
            toolCheckpoints,
            idx,
            totalCandidateLength,
            interval,
            eventType === "toolcall_end" || hasDuplicateHunks,
          )
        ) {
          return null;
        }
        const targetPath = extractPathArg(argsRecord);
        if (hasDuplicateHunks) {
          return {
            kind: "tool_argument_loop",
            classification: "recoverable-stream",
            cleanPrefixLength: null,
            targetContentIndex: idx,
            toolName: block.name,
            targetPath,
            summary: "tool-arg-duplicate-edit-hunk",
          };
        }
        for (const chunk of candidates) {
          if (chunk.length < 256) continue;
          const tailHit = detectExactTailPeriod(chunk, {
            minPeriod: 64,
            requireThreeCopiesBelowPeriod: TOOL_EXACT_THREE_COPY_MAX_PERIOD,
          });
          if (tailHit !== null) {
            return {
              kind: "tool_argument_loop",
              classification: "recoverable-stream",
              cleanPrefixLength: null,
              targetContentIndex: idx,
              toolName: block.name,
              targetPath,
              summary: `tool-arg-period-${tailHit.period}x${tailHit.copies}`,
            };
          }
          const lineHit = detectNormalizedLineLoop(chunk);
          if (lineHit !== null) {
            return {
              kind: "tool_argument_loop",
              classification: "recoverable-stream",
              cleanPrefixLength: null,
              targetContentIndex: idx,
              toolName: block.name,
              targetPath,
              summary: `tool-arg-${lineHit.summary}`,
            };
          }
        }
      }

      return null;
    },
    inspectPreToolCall: (input) => {
      const toolKey = input.toolName.toLowerCase();
      const targetPath = extractPathArg(input.args);

      if (toolKey === "write" && typeof input.args["content"] === "string") {
        const content = input.args["content"];
        const tailHit = detectExactTailPeriod(content, {
          minPeriod: 64,
          requireThreeCopiesBelowPeriod: TOOL_EXACT_THREE_COPY_MAX_PERIOD,
        });
        const lineHit = tailHit === null ? detectNormalizedLineLoop(content) : null;
        if (tailHit !== null || lineHit !== null) {
          return {
            block: true,
            reason:
              "Blocked write call because its content contains a repeating loop. Use small targeted edit calls instead of writing a large repeating file.",
            kind: "truncated_write_loop",
            classification: "recoverable-tool-churn",
            shouldAbortRun: true,
            targetPath,
            summary:
              tailHit !== null
                ? `write-period-${tailHit.period}x${tailHit.copies}`
                : `write-${lineHit?.summary ?? "loop"}`,
          };
        }

        if (targetPath !== null) {
          const contentHash = hashFnv1a(content);
          const lineSet = buildLineSet(content);
          const state = unverifiedWritesByPath.get(targetPath) ?? { hashes: [], lineSets: [] };
          const prevHash = state.hashes.at(-1);
          const prevLines = state.lineSets.at(-1);
          const similarRewrite =
            prevLines !== undefined &&
            lineSet.size >= 8 &&
            prevLines.size >= 8 &&
            tokenJaccard(prevLines, lineSet) >= 0.9;
          const exceededCount = state.hashes.length + 1 >= input.maxWriteSamePathConsecutive;
          if (prevHash === contentHash || exceededCount || similarRewrite) {
            return {
              block: true,
              reason:
                "Blocked repeated write to the same file without intermediate verification. Switch to targeted edit calls or verify existing changes first.",
              kind: "write_churn_loop",
              classification: "recoverable-tool-churn",
              shouldAbortRun: true,
              targetPath,
              summary:
                prevHash === contentHash
                  ? "identical-write-repeat"
                  : similarRewrite
                    ? "similar-rewrite-churn"
                    : "consecutive-write-limit",
            };
          }
        }
      }

      const callHash = `${toolKey}:${hashFnv1a(canonicalSerialize(input.args))}`;
      const windowSize = detectRepeatingToolSequence([...toolHistory, callHash]);
      if (windowSize > 0) {
        consecutiveBlockedSequenceCount += 1;
        const shouldAbortRun = consecutiveBlockedSequenceCount >= 2;
        return {
          block: true,
          reason: `Blocked repeating ${windowSize}-step tool call sequence for ${input.toolName}. Choose a different action or inspect updated state first.`,
          kind: "tool_sequence_loop",
          classification: shouldAbortRun ? "recoverable-tool-churn" : "in-place-tool-guard",
          shouldAbortRun,
          targetPath,
          summary: `sequence-repeat-${windowSize}`,
        };
      }

      if (toolKey === "read" && targetPath !== null) {
        const count = readsByPath.get(targetPath) ?? 0;
        if (count >= input.maxSameFileReads) {
          return {
            block: true,
            reason: `Blocked read on ${targetPath} after ${count} reads without edits. Use search or move directly to the next edit step.`,
            kind: "excessive_reread",
            classification: "in-place-tool-guard",
            shouldAbortRun: false,
            targetPath,
            summary: `read-ceiling-${count}`,
          };
        }
      }

      return { block: false };
    },
    recordCompletedToolCall: (toolName, args) => {
      const toolKey = toolName.toLowerCase();
      const targetPath = extractPathArg(args);
      const callHash = `${toolKey}:${hashFnv1a(canonicalSerialize(args))}`;
      toolHistory.push(callHash);
      if (toolHistory.length > 32) toolHistory.shift();
      consecutiveBlockedSequenceCount = 0;

      if (toolKey === "read" && targetPath !== null) {
        readsByPath.set(targetPath, (readsByPath.get(targetPath) ?? 0) + 1);
      } else if (toolKey === "write" && targetPath !== null) {
        readsByPath.delete(targetPath);
        const content = typeof args["content"] === "string" ? args["content"] : "";
        const entry = unverifiedWritesByPath.get(targetPath) ?? { hashes: [], lineSets: [] };
        entry.hashes.push(hashFnv1a(content));
        entry.lineSets.push(buildLineSet(content));
        if (entry.hashes.length > 6) entry.hashes.shift();
        if (entry.lineSets.length > 6) entry.lineSets.shift();
        unverifiedWritesByPath.set(targetPath, entry);
      } else if (toolKey === "edit" && targetPath !== null) {
        readsByPath.delete(targetPath);
      } else if (toolKey === "bash" || toolKey === "powershell") {
        unverifiedWritesByPath.clear();
      }
    },
    inspectFinishedAssistantMessage: (input) => {
      const message = input.message;
      if (message.stopReason === "length") {
        const hasWriteOrEditCall = message.content.some(
          (block) =>
            block.type === "toolCall" &&
            (block.name.toLowerCase() === "write" || block.name.toLowerCase() === "edit"),
        );
        if (hasWriteOrEditCall) {
          return {
            kind: "truncated_write_loop",
            classification: "recoverable-tool-churn",
            cleanPrefixLength: null,
            targetContentIndex: null,
            toolName: "write",
            targetPath: null,
            summary: "length-truncated-write",
          };
        }
        for (let i = 0; i < message.content.length; i += 1) {
          const block = message.content[i];
          if (block?.type === "thinking") {
            const hit =
              detectExactTailPeriod(block.thinking) ??
              detectNormalizedLineLoop(block.thinking) ??
              detectConceptBlockCycle(block.thinking);
            if (hit !== null) {
              return {
                kind: "truncated_write_loop",
                classification: "recoverable-tool-churn",
                cleanPrefixLength: null,
                targetContentIndex: i,
                toolName: null,
                targetPath: null,
                summary: "length-truncated-loop",
              };
            }
          }
        }
        return null;
      }

      if (
        !input.includePostTurnLoops ||
        message.stopReason === "aborted" ||
        message.stopReason === "error"
      ) {
        return null;
      }

      const thinking = extractTrailingThinkingText(message);
      if (thinking.length < 48) return null;
      const tokens = extractTokens(thinking.toLowerCase());
      if (tokens.size < 6) return null;
      recentThinkingTokenSets.push(tokens);
      if (recentThinkingTokenSets.length > 3) recentThinkingTokenSets.shift();
      if (recentThinkingTokenSets.length === 3) {
        const t0 = recentThinkingTokenSets[0];
        const t1 = recentThinkingTokenSets[1];
        const t2 = recentThinkingTokenSets[2];
        if (t0 && t1 && t2 && tokenJaccard(t0, t1) >= 0.82 && tokenJaccard(t1, t2) >= 0.82) {
          recentThinkingTokenSets = [];
          return {
            kind: "reasoning_stagnation",
            classification: "recoverable-post-turn",
            cleanPrefixLength: null,
            targetContentIndex: null,
            toolName: null,
            targetPath: null,
            summary: "reasoning-stagnation-3",
          };
        }
      }
      return null;
    },
  };
}
