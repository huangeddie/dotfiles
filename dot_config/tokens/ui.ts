import {
  BoxRenderable,
  ScrollBoxRenderable,
  TextRenderable,
  type CliRenderer,
  type KeyEvent,
} from "@opentui/core";
import { formatModel } from "../agent-launcher/select";
import type { BucketPace } from "./history";
import {
  formatAge,
  formatCountdown,
  formatPaceCompact,
  formatPaceDetail,
  formatTokenCount,
  renderProgressBar,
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

function statusGlyph(harness: HarnessSnapshot): string {
  if (harness.refreshing && harness.status === "loading") {
    return "◌";
  }
  switch (harness.status) {
    case "live":
      return "●";
    case "cached":
    case "stale":
      return "◐";
    case "loading":
      return "◌";
    case "error":
    case "missing":
      return "✕";
    case "unsupported":
      return "?";
  }
}

function formatBucketLine(
  bucket: QuotaBucket,
  pace: BucketPace | undefined,
  barWidth: number,
  nowMs: number,
  labelWidth: number,
  narrow: boolean,
): string {
  const label = sanitizeTerminalText(bucket.label, labelWidth).padEnd(labelWidth);
  const pct = `${String(bucket.remainingPercent).padStart(3)}%`;
  const reset = `↻ ${formatCountdown(bucket.resetAt, nowMs)}`;
  const paceSuffix = pace ? `  ${formatPaceCompact(pace, narrow)}` : "";
  if (barWidth <= 0) {
    return `    ${label}  ${pct}  ${reset}${paceSuffix}`;
  }
  return `    ${label}  ${renderProgressBar(bucket.remainingPercent, barWidth)}  ${pct}  ${reset}${paceSuffix}`;
}

export function formatHarnessLines(
  harness: HarnessSnapshot,
  selected: boolean,
  expanded: boolean,
  width: number,
  nowMs: number,
): string[] {
  const narrow = width < 80;
  const marker = selected ? "▸" : " ";
  const glyph = statusGlyph(harness);
  const modelsText = harness.models.map(formatModel).join(", ");
  const metaParts: string[] = [];
  if (harness.plan) {
    metaParts.push(harness.plan);
  }
  if (harness.status === "stale") {
    metaParts.push(`stale ${formatAge(harness.lastSuccessAtMs, nowMs)}`);
  } else if (harness.status === "cached") {
    metaParts.push(
      harness.lastSuccessAtMs === null ? "local only" : `cached ${formatAge(harness.lastSuccessAtMs, nowMs)}`,
    );
  } else if (harness.status === "missing") {
    metaParts.push("missing");
  } else if (harness.status === "unsupported") {
    metaParts.push("unsupported");
  } else if (harness.status === "error") {
    metaParts.push("error");
  } else if (harness.refreshing && harness.status === "loading") {
    metaParts.push("…");
  }
  const suffix = metaParts.length > 0 ? `  [${metaParts.join(" · ")}]` : "";
  const expandHint = expanded ? "▾" : "";
  const headerLine = `${marker} ${glyph} ${harness.name}  ${modelsText}${suffix}${expandHint ? ` ${expandHint}` : ""}`;

  const lines: string[] = [headerLine];
  const primaryBuckets = harness.buckets.filter(b => b.primary !== false);
  const shownBuckets = primaryBuckets.length > 0 ? primaryBuckets : harness.buckets.slice(0, 2);

  const labelWidth = Math.max(4, ...shownBuckets.map(b => Math.min(10, b.label.length)));
  const paces = harness.paces ?? {};
  const hasPace = shownBuckets.some(b => paces[b.id] !== undefined);
  const paceCols = hasPace ? (narrow ? 10 : 14) : 0;
  const fixedCols = 4 + labelWidth + 2 + 2 + 4 + 2 + 10 + paceCols;
  const barWidth = narrow
    ? Math.max(6, Math.min(18, width - fixedCols))
    : Math.max(10, Math.min(28, width - fixedCols));

  for (const bucket of shownBuckets) {
    lines.push(formatBucketLine(bucket, paces[bucket.id], barWidth, nowMs, labelWidth, narrow));
  }

  if (harness.localTokens !== null) {
    const t = harness.localTokens.today;
    const tokenLine = narrow
      ? `    today ${formatTokenCount(t.totalTokens)} (${formatTokenCount(t.outputTokens)} out)`
      : `    today ${formatTokenCount(t.totalTokens)}  in ${formatTokenCount(t.inputTokens)} · cache ${formatTokenCount(t.cachedInputTokens)} · out ${formatTokenCount(t.outputTokens)}`;
    lines.push(tokenLine);
  }

  if (
    !expanded &&
    harness.error &&
    (harness.status === "error" ||
      harness.status === "stale" ||
      harness.status === "cached" ||
      harness.status === "missing")
  ) {
    lines.push(`    ! ${sanitizeTerminalText(harness.error, Math.max(24, width - 8))}`);
  }

  if (expanded) {
    const secondaryBuckets = harness.buckets.filter(b => b.primary === false);
    if (secondaryBuckets.length > 0) {
      let currentGroup: string | null = null;
      const detailLabelWidth = Math.max(
        labelWidth,
        ...secondaryBuckets.map(b => Math.min(14, b.label.length)),
      );
      const detailBarWidth = Math.max(6, Math.min(20, width - (4 + detailLabelWidth + 18 + paceCols)));
      for (const bucket of secondaryBuckets) {
        if (bucket.group !== currentGroup) {
          currentGroup = bucket.group;
          lines.push(`    · ${sanitizeTerminalText(bucket.group, Math.max(20, width - 8))}`);
        }
        lines.push(formatBucketLine(bucket, paces[bucket.id], detailBarWidth, nowMs, detailLabelWidth, narrow));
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
      lines.push(`    ${formatPaceDetail(detailLabel, pace)}`);
    }

    if (harness.credits) {
      lines.push(`    credits ${sanitizeTerminalText(harness.credits, 40)}`);
    }

    if (harness.localTokens && harness.localTokens.byModel.length > 0) {
      for (const item of harness.localTokens.byModel.slice(0, 5)) {
        lines.push(
          `    · ${sanitizeTerminalText(item.model, 32)}  ${formatTokenCount(item.totalTokens)} (${formatTokenCount(item.outputTokens)} out)`,
        );
      }
    }

    const updatedAge = formatAge(harness.lastSuccessAtMs, nowMs);
    lines.push(`    src ${harness.source} · updated ${updatedAge}`);
    if (harness.error) {
      lines.push(`    ! ${sanitizeTerminalText(harness.error, Math.max(24, width - 8))}`);
    }
  }

  return lines;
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
    wrapMode: "word",
    flexShrink: 0,
  });
  body.add(header);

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
    const latestSuccess = state.harnesses.reduce<number | null>(
      (max, h) => (h.lastSuccessAtMs !== null && (max === null || h.lastSuccessAtMs > max) ? h.lastSuccessAtMs : max),
      null,
    );
    const headerGlyph = anyRefreshing ? "◌" : "●";
    const ageLabel = latestSuccess === null ? "—" : formatAge(latestSuccess, state.nowMs);
    const keys = width < 70 ? "r · ↑↓ · ⏎ · q" : "r refresh · ↑↓ select · ⏎ detail · q quit";
    const headerLines = [`${headerGlyph} tokens  ${ageLabel}    ${keys}`];
    if (state.configWarning) {
      headerLines.push(`! config: ${state.configWarning}`);
    }
    if (state.historyWarning) {
      headerLines.push(`! history: ${state.historyWarning}`);
    }
    header.content = `${headerLines.join("\n")}\n`;

    if (state.harnesses.length === 0) {
      content.content = "No harnesses configured.";
      return;
    }

    const blocks = state.harnesses.map((harness, idx) =>
      formatHarnessLines(
        harness,
        idx === state.selectedIndex,
        Boolean(state.expanded[harness.name]),
        width,
        state.nowMs,
      ).join("\n"),
    );
    content.content = blocks.join("\n\n");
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
