import { invoke } from "@tauri-apps/api/core";
import type { SyncedHistory } from "./manifest";

export interface BaselineHistoryRow {
  provider: string;
  id: string;
  title: string;
  updatedAt: number;
  positionMs: number | null;
  durationMs: number | null;
  progressOnly: number;
}

export type HistoryCursor = Pick<BaselineHistoryRow, "provider" | "id" | "updatedAt">;

function milliseconds(seconds?: number): number | null {
  const value = Math.round((seconds ?? NaN) * 1000);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function projectHistoryBaseline(
  entries: Iterable<SyncedHistory>,
  clearedAt: number,
): BaselineHistoryRow[] {
  const rows: BaselineHistoryRow[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry.id !== "string" || !entry.id ||
        typeof entry.title !== "string" || !entry.title.trim() ||
        !Number.isSafeInteger(entry.updatedAt) || entry.updatedAt < 0) {
      continue;
    }
    const progressCleared = clearedAt > 0 && entry.updatedAt <= clearedAt;
    const progressOnly = entry.duration === 1;
    if (progressOnly && progressCleared) continue;
    rows.push({
      provider: typeof entry.provider === "string" ? entry.provider : "",
      id: entry.id,
      title: entry.title,
      updatedAt: entry.updatedAt,
      positionMs: progressCleared ? null : milliseconds(entry.progress ?? entry.currentTime),
      durationMs: progressCleared ? null : milliseconds(entry.duration),
      progressOnly: Number(progressOnly),
    });
  }
  return rows;
}

export const replaceHistoryBaseline = (rows: BaselineHistoryRow[]): Promise<number> =>
  invoke("replace_sync_history_baseline", { rows });

export const readHistoryBaselinePage = (after?: HistoryCursor): Promise<BaselineHistoryRow[]> =>
  invoke("read_sync_history_baseline_page", { after });
