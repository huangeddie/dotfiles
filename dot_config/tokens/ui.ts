import {
  BoxRenderable,
  ScrollBoxRenderable,
  StyledText,
  TextRenderable,
  bg,
  bold,
  fg,
  stringToStyledText,
  type CliRenderer,
  type KeyEvent,
  type TextChunk,
} from "@opentui/core";
import { formatModel } from "../agent-launcher/select";
import { linearPaceSignal, type BucketPace, type PaceSignal } from "./history";
import {
  buildBulletRailCells,
  formatAge,
  formatCountdown,
  formatPaceCompact,
  formatPaceDetail,
  formatTokenCount,
  sanitizeTerminalText,
  updateDashboard,
  type DashboardAction,
  type DashboardState,
  type HarnessSnapshot,
  type QuotaBucket,
} from "./model";

export interface DashboardController {
  dispatch(action: DashboardAction): void;
  getState(): DashboardState;
  cleanup(): void;
}

const PALETTE = {
  hi: "#f8fafc",
  mid: "#8c96aa",
  dim: "#5b6476",
  ok: "#34d399",
  neu: "#7dd3fc",
  warn: "#fbbf24",
  hot: "#fb7185",
  iqr: "#475569",
  track: "#2a3140",
  selectedBg: "#1a1f2b",
} as const;

const NEWLINE_CHUNKS = stringToStyledText("\n").chunks;

function chunk(
  text: string,
  opts?: { color?: string; background?: string; isBold?: boolean },
): TextChunk {
  let result: string | TextChunk = text;
  if (opts?.color) {
    result = fg(opts.color)(result);
  }
  if (opts?.background) {
    result = bg(opts.background)(result);
  }
  if (opts?.isBold) {
    result = bold(result);
  }
  return typeof result === "string" ? stringToStyledText(result).chunks[0]! : result;
}

function joinStyledLines(lines: readonly TextChunk[][]): StyledText {
  const flat: TextChunk[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (i > 0) {
      flat.push(...NEWLINE_CHUNKS);
    }
    flat.push(...lines[i]!);
  }
  return new StyledText(flat);
}

function lineText(chunks: readonly TextChunk[]): string {
  return chunks.map(c => c.text).join("");
}

function statusGlyph(harness: HarnessSnapshot): { glyph: string; color: string } {
  if (harness.refreshing && harness.status === "loading") {
    return { glyph: "◌", color: PALETTE.neu };
  }
  switch (harness.status) {
    case "live":
      return harness.inactive
        ? { glyph: "○", color: PALETTE.dim }
        : { glyph: "●", color: PALETTE.ok };
    case "cached":
    case "stale":
      return { glyph: "◐", color: PALETTE.warn };
    case "loading":
      return { glyph: "◌", color: PALETTE.dim };
    case "error":
    case "missing":
      return { glyph: "✕", color: PALETTE.hot };
    case "unsupported":
      return { glyph: "?", color: PALETTE.dim };
  }
}

function signalColor(signal: PaceSignal | undefined): string {
  if (signal === "under") return PALETTE.ok;
  if (signal === "over") return PALETTE.hot;
  return PALETTE.neu;
}

function formatResetLabel(resetAt: string | null, nowMs: number): string {
  const countdown = formatCountdown(resetAt, nowMs);
  if (countdown === "now") {
    return "↻ now";
  }
  if (countdown === "—") {
    return "↻ —";
  }
  return `↻ in ${countdown}`;
}

export function buildRailChunks(
  usedPercent: number,
  pace: BucketPace | undefined,
  barWidth: number,
): TextChunk[] {
  return buildBulletRailCells(usedPercent, pace, barWidth).map(cell => {
    const marker = cell.kind === "median" || cell.kind === "pace" || cell.kind === "both";
    const background = cell.inIqr ? PALETTE.iqr : undefined;
    // The band runs behind the entire line. A covered marker carries the fill color.
    let color: string = background ?? PALETTE.track;
    if (marker) color = PALETTE.hi;
    if (cell.used) color = PALETTE.ok;
    return chunk(cell.char, { color, background, isBold: marker });
  });
}

function buildPaceReadoutChunks(
  usedPercent: number,
  pace: BucketPace | undefined,
  narrow: boolean,
): TextChunk[] {
  if (!pace) {
    const pct = `${String(usedPercent).padStart(3)}%`;
    return narrow
      ? [chunk(pct, { color: PALETTE.hi, isBold: true })]
      : [chunk(pct, { color: PALETTE.hi, isBold: true }), chunk(" used", { color: PALETTE.dim })];
  }

  const text = formatPaceCompact(pace, narrow);
  const sigColor = signalColor(linearPaceSignal(pace.currentUsedPercent, pace.elapsedPercent));
  const glyph = text.slice(0, 1);
  const rest = text.slice(1);
  const slashIdx = rest.indexOf("/");
  if (slashIdx < 0) {
    return [chunk(text, { color: sigColor, isBold: true })];
  }
  const usedPart = rest.slice(0, slashIdx);
  const baselinePart = rest.slice(slashIdx);
  return [
    chunk(glyph, { color: sigColor, isBold: true }),
    chunk(usedPart, { color: PALETTE.hi, isBold: true }),
    chunk(baselinePart, { color: PALETTE.dim }),
  ];
}

function buildBucketChunks(
  bucket: QuotaBucket,
  pace: BucketPace | undefined,
  barWidth: number,
  nowMs: number,
  labelWidth: number,
  narrow: boolean,
): TextChunk[] {
  const usedPercent = Math.max(0, Math.min(100, Math.round(100 - bucket.remainingPercent)));
  const label = sanitizeTerminalText(bucket.label, labelWidth).padEnd(labelWidth);
  const reset = formatResetLabel(bucket.resetAt, nowMs);

  const chunks: TextChunk[] = [
    chunk("    ", { color: PALETTE.dim }),
    chunk(label, { color: PALETTE.mid }),
    chunk("  ", { color: PALETTE.dim }),
  ];
  if (barWidth > 0) {
    chunks.push(...buildRailChunks(usedPercent, pace, barWidth));
    chunks.push(chunk("  ", { color: PALETTE.dim }));
  }
  const readoutChunks = buildPaceReadoutChunks(usedPercent, pace, narrow);
  chunks.push(...readoutChunks);
  const readoutLen = readoutChunks.reduce((sum, c) => sum + c.text.length, 0);
  const targetReadoutWidth = narrow ? 10 : 18;
  const pad = Math.max(2, targetReadoutWidth - readoutLen + 2);
  chunks.push(chunk(" ".repeat(pad), { color: PALETTE.dim }));
  chunks.push(chunk(reset, { color: PALETTE.dim }));
  return chunks;
}

function wrapDetailSegments(text: string, indent: string, width: number): string[] {
  const full = `${indent}${text}`;
  if (full.length <= width) {
    return [full];
  }
  const segments = text.split(" · ");
  const out: string[] = [];
  let current = `${indent}${segments[0] ?? ""}`;
  const contIndent = `${indent}  `;
  for (let i = 1; i < segments.length; i++) {
    const seg = segments[i]!;
    const candidate = `${current} · ${seg}`;
    if (candidate.length <= width) {
      current = candidate;
    } else {
      out.push(current);
      current = `${contIndent}${seg}`;
    }
  }
  out.push(current);
  return out;
}

function buildHarnessStyledLines(
  harness: HarnessSnapshot,
  selected: boolean,
  expanded: boolean,
  width: number,
  nowMs: number,
): TextChunk[][] {
  const narrow = width < 80;
  const rowBg = selected ? PALETTE.selectedBg : undefined;
  const { glyph, color: glyphColor } = statusGlyph(harness);

  const statusTags: Array<{ text: string; color: string }> = [];
  if (harness.plan) {
    statusTags.push({ text: sanitizeTerminalText(harness.plan, 24), color: PALETTE.dim });
  }
  if (harness.status === "live" && harness.lastSuccessAtMs !== null) {
    statusTags.push({ text: formatAge(harness.lastSuccessAtMs, nowMs), color: PALETTE.dim });
  } else if (harness.status === "stale") {
    statusTags.push({ text: `stale ${formatAge(harness.lastSuccessAtMs, nowMs)}`, color: PALETTE.warn });
  } else if (harness.status === "cached") {
    statusTags.push({
      text:
        harness.lastSuccessAtMs === null
          ? "local only"
          : `cached ${formatAge(harness.lastSuccessAtMs, nowMs)}`,
      color: PALETTE.warn,
    });
  } else if (harness.status === "missing") {
    statusTags.push({ text: "missing", color: PALETTE.hot });
  } else if (harness.status === "unsupported") {
    statusTags.push({ text: "unsupported", color: PALETTE.dim });
  } else if (harness.status === "error") {
    statusTags.push({ text: "error", color: PALETTE.hot });
  } else if (harness.refreshing && harness.status === "loading") {
    statusTags.push({ text: "…", color: PALETTE.dim });
  }

  const headerLeft: TextChunk[] = [
    chunk(selected ? "▸ " : "  ", { color: PALETTE.neu, background: rowBg }),
    chunk(`${glyph} `, { color: glyphColor, background: rowBg }),
    chunk(sanitizeTerminalText(harness.name, 24), { color: PALETTE.hi, background: rowBg, isBold: true }),
    chunk("  ", { background: rowBg }),
  ];

  // Leave room for the quota age and expansion marker on narrow terminals.
  const tagWidth = statusTags.reduce((sum, tag) => sum + 3 + tag.text.length, 0);
  const modelWidth = width - lineText(headerLeft).length - tagWidth - (expanded ? 2 : 0);
  const modelsText = sanitizeTerminalText(harness.models.map(formatModel).join(", "), Math.max(1, Math.min(48, modelWidth)));
  headerLeft.push(chunk(modelsText, { color: PALETTE.mid, background: rowBg }));
  for (const tag of statusTags) {
    headerLeft.push(chunk(" · ", { color: PALETTE.dim, background: rowBg }));
    headerLeft.push(chunk(tag.text, { color: tag.color, background: rowBg }));
  }
  if (expanded) {
    headerLeft.push(chunk(" ▾", { color: PALETTE.dim, background: rowBg }));
  }

  const todaySummary =
    harness.localTokens !== null
      ? `today ${formatTokenCount(harness.localTokens.today.totalTokens)} (${formatTokenCount(harness.localTokens.today.outputTokens)} out)`
      : null;

  const leftLen = headerLeft.reduce((sum, c) => sum + c.text.length, 0);
  const inlineRight = todaySummary !== null && !narrow && leftLen + 2 + todaySummary.length <= width;

  if (inlineRight && todaySummary !== null) {
    const gap = Math.max(2, width - leftLen - todaySummary.length);
    headerLeft.push(chunk(" ".repeat(gap), { background: rowBg }));
    const totalTokenText = formatTokenCount(harness.localTokens!.today.totalTokens);
    const outTokenText = formatTokenCount(harness.localTokens!.today.outputTokens);
    headerLeft.push(chunk("today ", { color: PALETTE.dim, background: rowBg }));
    headerLeft.push(chunk(totalTokenText, { color: PALETTE.mid, background: rowBg }));
    headerLeft.push(chunk(` (${outTokenText} out)`, { color: PALETTE.dim, background: rowBg }));
  } else if (rowBg) {
    const padRight = Math.max(0, width - leftLen);
    if (padRight > 0) {
      headerLeft.push(chunk(" ".repeat(padRight), { background: rowBg }));
    }
  }

  const lines: TextChunk[][] = [headerLeft];

  const primaryBuckets = harness.buckets.filter(b => b.primary !== false);
  const shownBuckets = primaryBuckets.length > 0 ? primaryBuckets : harness.buckets.slice(0, 2);
  const paces = harness.paces ?? {};
  const labelWidth = Math.max(4, ...shownBuckets.map(b => Math.min(10, b.label.length)));

  const fixedCols = 4 + labelWidth + 2 + 2 + (narrow ? 12 : 20) + 12;
  const barWidth = narrow
    ? Math.max(8, Math.min(16, width - fixedCols))
    : Math.max(16, Math.min(50, width - fixedCols));

  for (const bucket of shownBuckets) {
    lines.push(buildBucketChunks(bucket, paces[bucket.id], barWidth, nowMs, labelWidth, narrow));
  }

  if (harness.credits) {
    lines.push([
      chunk("    credits  ", { color: PALETTE.dim }),
      chunk(sanitizeTerminalText(harness.credits, 40), { color: PALETTE.mid }),
    ]);
  }

  if (todaySummary !== null && !inlineRight) {
    const totalTokenText = formatTokenCount(harness.localTokens!.today.totalTokens);
    const outTokenText = formatTokenCount(harness.localTokens!.today.outputTokens);
    lines.push([
      chunk("    today ", { color: PALETTE.dim }),
      chunk(totalTokenText, { color: PALETTE.mid }),
      chunk(` (${outTokenText} out)`, { color: PALETTE.dim }),
    ]);
  }

  let error = harness.error;
  if (error && harness.retryAtMs !== undefined && harness.retryAtMs > nowMs) {
    error += ` · paused for ${formatCountdown(harness.retryAtMs, nowMs)}`;
  }
  if (
    !expanded &&
    error &&
    (harness.status === "error" ||
      harness.status === "stale" ||
      harness.status === "cached" ||
      harness.status === "missing")
  ) {
    const errColor = harness.status === "cached" || harness.status === "stale" ? PALETTE.warn : PALETTE.hot;
    lines.push([
      chunk(`    ! ${sanitizeTerminalText(error, Math.max(24, width - 8))}`, { color: errColor }),
    ]);
  }

  if (expanded) {
    const secondaryBuckets = harness.buckets.filter(b => b.primary === false);
    if (secondaryBuckets.length > 0) {
      let currentGroup: string | null = null;
      const detailLabelWidth = Math.max(
        labelWidth,
        ...secondaryBuckets.map(b => Math.min(14, b.label.length)),
      );
      const detailFixed = 4 + detailLabelWidth + 2 + 2 + (narrow ? 12 : 20) + 12;
      const detailBarWidth = narrow
        ? Math.max(6, Math.min(14, width - detailFixed))
        : Math.max(12, Math.min(50, width - detailFixed));
      for (const bucket of secondaryBuckets) {
        if (bucket.group !== currentGroup) {
          currentGroup = bucket.group;
          lines.push([
            chunk(`    · ${sanitizeTerminalText(bucket.group, Math.max(20, width - 8))}`, {
              color: PALETTE.dim,
            }),
          ]);
        }
        lines.push(buildBucketChunks(bucket, paces[bucket.id], detailBarWidth, nowMs, detailLabelWidth, narrow));
      }
    }

    const labelGroups = new Map<string, Set<string>>();
    for (const bucket of harness.buckets) {
      if (!paces[bucket.id]) continue;
      let groups = labelGroups.get(bucket.label);
      if (!groups) {
        groups = new Set<string>();
        labelGroups.set(bucket.label, groups);
      }
      groups.add(bucket.group);
    }

    for (const bucket of harness.buckets) {
      const pace = paces[bucket.id];
      if (!pace) continue;
      const collides = (labelGroups.get(bucket.label)?.size ?? 0) > 1;
      const detailLabel = collides ? `${bucket.group} ${bucket.label}` : bucket.label;
      for (const wrappedLine of wrapDetailSegments(formatPaceDetail(detailLabel, pace), "    ", width)) {
        lines.push([chunk(wrappedLine, { color: PALETTE.dim })]);
      }
    }

    if (harness.localTokens && harness.localTokens.byModel.length > 0) {
      for (const item of harness.localTokens.byModel.slice(0, 5)) {
        lines.push([
          chunk(
            `        · ${sanitizeTerminalText(item.model, 32)}  ${formatTokenCount(item.totalTokens)} (${formatTokenCount(item.outputTokens)} out)`,
            { color: PALETTE.dim },
          ),
        ]);
      }
    }

    const metaParts: string[] = [];
    if (harness.creditsDetail) {
      metaParts.push(`credits ${sanitizeTerminalText(harness.creditsDetail, 40)}`);
    }
    metaParts.push(`src ${harness.source}`);
    lines.push([chunk(`        ${metaParts.join(" · ")}`, { color: PALETTE.dim })]);

    if (error) {
      const errColor = harness.status === "cached" || harness.status === "stale" ? PALETTE.warn : PALETTE.hot;
      lines.push([
        chunk(`        ! ${sanitizeTerminalText(error, Math.max(24, width - 10))}`, {
          color: errColor,
        }),
      ]);
    }
  }

  return lines;
}

export function formatHarnessLines(
  harness: HarnessSnapshot,
  selected: boolean,
  expanded: boolean,
  width: number,
  nowMs: number,
): string[] {
  return buildHarnessStyledLines(harness, selected, expanded, width, nowMs).map(lineText);
}

export function mountDashboard(
  renderer: CliRenderer,
  initialState: DashboardState,
  callbacks: { onRefresh: () => void; onQuit: () => void },
): DashboardController {
  let active = true;
  let state = initialState;

  const viewport = new ScrollBoxRenderable(renderer, {
    id: "tokens-viewport",
    width: "100%",
    height: "100%",
    scrollY: true,
  });
  renderer.root.add(viewport);

  const body = new BoxRenderable(renderer, {
    id: "tokens-body",
    width: "100%",
    flexDirection: "column",
  });
  viewport.add(body);

  const header = new TextRenderable(renderer, {
    id: "tokens-header",
    width: "100%",
    wrapMode: "none",
    flexShrink: 0,
  });
  body.add(header);

  const warnings = new TextRenderable(renderer, {
    id: "tokens-warnings",
    width: "100%",
    wrapMode: "word",
    flexShrink: 0,
  });
  body.add(warnings);

  const content = new TextRenderable(renderer, {
    id: "tokens-content",
    width: "100%",
    wrapMode: "none",
    flexShrink: 0,
  });
  body.add(content);

  const render = () => {
    if (!active) return;
    const width = Math.max(40, renderer.width - 2);
    const anyRefreshing = state.harnesses.some(h => h.refreshing);
    const headerGlyph = anyRefreshing ? "◌" : "●";
    const headerGlyphColor = anyRefreshing ? PALETTE.neu : PALETTE.ok;
    const keys = width < 64 ? "r ↑↓ ⏎ q" : "r  ↑↓  ⏎  q";

    const titleLeft = `${headerGlyph} tokens`;
    const headerGap = Math.max(2, width - titleLeft.length - keys.length);
    const warningLines: TextChunk[][] = [];
    if (state.configWarning) {
      warningLines.push([chunk(`! config: ${state.configWarning}`, { color: PALETTE.hot })]);
    }
    if (state.historyWarning) {
      warningLines.push([chunk(`! history: ${state.historyWarning}`, { color: PALETTE.warn })]);
    }
    if (state.syncWarning) {
      warningLines.push([chunk(`! sync: ${state.syncWarning}`, { color: PALETTE.warn })]);
    }

    const headerLines: TextChunk[][] = [
      [
        chunk(`${headerGlyph} `, { color: headerGlyphColor }),
        chunk("tokens", { color: PALETTE.hi, isBold: true }),
        chunk(" ".repeat(headerGap), { color: PALETTE.dim }),
        chunk(keys, { color: PALETTE.dim }),
      ],
    ];
    if (warningLines.length === 0) {
      headerLines.push([chunk("", { color: PALETTE.dim })]);
    }
    header.content = joinStyledLines(headerLines);

    warnings.visible = warningLines.length > 0;
    if (warningLines.length > 0) {
      warningLines.push([chunk("", { color: PALETTE.dim })]);
      warnings.content = joinStyledLines(warningLines);
    } else {
      warnings.content = "";
    }

    if (state.harnesses.length === 0) {
      content.content = joinStyledLines([[chunk("No harnesses configured.", { color: PALETTE.dim })]]);
      return;
    }

    const bodyLines: TextChunk[][] = [];
    for (let idx = 0; idx < state.harnesses.length; idx++) {
      if (idx > 0) {
        bodyLines.push([chunk("", { color: PALETTE.dim })]);
      }
      const harness = state.harnesses[idx]!;
      bodyLines.push(
        ...buildHarnessStyledLines(
          harness,
          idx === state.selectedIndex,
          Boolean(state.expanded[harness.name]),
          width,
          state.nowMs,
        ),
      );
    }

    if (width >= 50) {
      bodyLines.push([chunk("", { color: PALETTE.dim })]);
      bodyLines.push([
        chunk("  ━━", { color: PALETTE.ok }),
        chunk(" used   ", { color: PALETTE.dim }),
        chunk("▓▓", { color: PALETTE.iqr, background: PALETTE.iqr }),
        chunk(width >= 58
          ? " p25–p75   ◆ median   │ linear pace   ◈ both"
          : " p25–p75  ◆ med  │ pace  ◈ both", { color: PALETTE.dim }),
      ]);
    }

    content.content = joinStyledLines(bodyLines);
  };

  const dispatch = (action: DashboardAction) => {
    if (!active) return;
    state = updateDashboard(state, action);
    render();
  };

  const onKey = (key: KeyEvent) => {
    if (!active || key.eventType === "release") return;
    const consume = () => {
      key.preventDefault();
      key.stopPropagation();
    };
    if (key.ctrl && key.name === "c") {
      consume();
      callbacks.onQuit();
      return;
    }
    if (key.ctrl || key.meta || key.option) {
      consume();
      return;
    }
    switch (key.name) {
      case "q":
        consume();
        callbacks.onQuit();
        break;
      case "r":
        consume();
        callbacks.onRefresh();
        break;
      case "up":
      case "k":
        consume();
        dispatch({ type: "move", delta: -1 });
        break;
      case "down":
      case "j":
        consume();
        dispatch({ type: "move", delta: 1 });
        break;
      case "return":
      case "space":
        consume();
        dispatch({ type: "toggleExpand" });
        break;
      case "pageup":
      case "pagedown":
        consume();
        viewport.scrollBy((key.name === "pageup" ? -1 : 1) * Math.max(1, renderer.height - 1));
        break;
      default:
        consume();
    }
  };

  renderer.keyInput.on("keypress", onKey);
  renderer.on("resize", render);

  const cleanup = () => {
    if (!active) return;
    active = false;
    renderer.keyInput.off("keypress", onKey);
    renderer.off("resize", render);
    viewport.destroyRecursively();
  };

  try {
    render();
  } catch (error) {
    cleanup();
    throw error;
  }

  return {
    dispatch,
    getState: () => state,
    cleanup,
  };
}
