import type { SyncRecord } from './types';

// A resume points at the current episode. Only its checkpoint carries playback time.
export function joinProgress(records: SyncRecord[]): SyncRecord[] {
  const checkpoints = new Map(records.filter(r => r.kind === 'checkpoint' && !r.deleted)
    .map(r => [r.recordId, r]));
  const result: SyncRecord[] = [];
  for (const resume of records) {
    if (resume.kind !== 'resume' || resume.deleted || !resume.payload || resume.payload.dismissed) continue;
    const checkpoint = checkpoints.get(String(resume.payload.checkpointId));
    if (!checkpoint?.payload || checkpoint.titleId !== resume.titleId) continue;
    result.push({
      ...checkpoint,
      episodeId: resume.episodeId ?? checkpoint.episodeId,
      payload: { ...checkpoint.payload, card: resume.payload.card, updatedAtMs: checkpoint.payload.updatedAtMs ?? resume.payload.updatedAtMs },
    });
  }
  return result;
}
