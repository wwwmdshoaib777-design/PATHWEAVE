import { SyncQueueItem } from '../../types/domain';
import { createUniqueId, storageService } from '../storage/storageService';

export const SYNC_BATCH_SIZE = 50;
const SYNC_REQUEST_TIMEOUT_MS = 12000;

export interface SyncAttemptSummary {
  attempted: boolean;
  syncedCount: number;
  retainedCount: number;
  rejectedCount?: number;
  requiresAuth?: boolean;
  message: string;
  attemptedAt: string;
}

export interface SyncAttemptOptions {
  pendingOnly?: boolean;
}

interface ServerRejectedEvent {
  id?: unknown;
  reason?: unknown;
}

interface ServerSyncResponse {
  acknowledgedIds?: unknown;
  rejected?: unknown;
  error?: unknown;
}

function getSafeErrorReason(raw: unknown, fallback: string): string {
  if (typeof raw === 'string' && raw.trim().length > 0) {
    return raw.trim().slice(0, 240);
  }
  return fallback;
}

function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

class SyncService {
  private syncInFlight: Promise<SyncAttemptSummary> | null = null;

  async enqueueLocalMutation(
    item: Omit<SyncQueueItem, 'id' | 'createdAt' | 'status' | 'retryCount' | 'lastAttemptAt' | 'lastError'>
  ): Promise<SyncQueueItem> {
    const adapter = await storageService.getAdapter();
    const record: SyncQueueItem = {
      ...item,
      id: createUniqueId('evt'),
      createdAt: new Date().toISOString(),
      status: 'pending',
      retryCount: 0,
      lastAttemptAt: null,
      lastError: null,
    };
    await adapter.put('syncQueue', record.id, record);
    return record;
  }

  async getQueuedItems(): Promise<SyncQueueItem[]> {
    const adapter = await storageService.getAdapter();
    const items = await adapter.getAll<SyncQueueItem>('syncQueue');
    return items
      .map((item) => ({
        ...item,
        status:
          item.status === 'failed_retained' ? ('failed_retained' as const) : ('pending' as const),
        retryCount: item.retryCount ?? 0,
      }))
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  }

  /**
   * Stage 5.3.2C Offline-to-Online Synchronization:
   * - Sends queued events chronologically (oldest-first) in bounded batches (max 50) to POST /api/sync.
   * - Includes HttpOnly session cookies via credentials: 'include'.
   * - Removes an event from IndexedDB ONLY when its exact ID appears in server acknowledgedIds.
   * - Never deletes local quizAttempts, progress, or unacknowledged/rejected syncQueue items.
   * - Serializes overlapping requests with an in-flight lock.
   */
  async attemptSync(
    isOnline: boolean,
    options?: SyncAttemptOptions
  ): Promise<SyncAttemptSummary> {
    if (this.syncInFlight) {
      return this.syncInFlight;
    }

    const run = this.executeSync(isOnline, options).finally(() => {
      this.syncInFlight = null;
    });
    this.syncInFlight = run;
    return run;
  }

  private async markBatchRetained(
    items: SyncQueueItem[],
    attemptedAt: string,
    reasonById: Map<string, string>,
    defaultReason: string
  ): Promise<void> {
    const adapter = await storageService.getAdapter();
    await Promise.all(
      items.map((evt) =>
        adapter.put('syncQueue', evt.id, {
          ...evt,
          status: 'failed_retained',
          retryCount: evt.retryCount + 1,
          lastAttemptAt: attemptedAt,
          lastError: reasonById.get(evt.id) ?? defaultReason,
        } satisfies SyncQueueItem)
      )
    );
  }

  private async executeSync(
    isOnline: boolean,
    options?: SyncAttemptOptions
  ): Promise<SyncAttemptSummary> {
    const attemptedAt = new Date().toISOString();
    const allQueued = await this.getQueuedItems();

    if (allQueued.length === 0) {
      return {
        attempted: false,
        syncedCount: 0,
        retainedCount: 0,
        rejectedCount: 0,
        message: 'No pending synchronization events in local queue.',
        attemptedAt,
      };
    }

    const candidateItems = options?.pendingOnly
      ? allQueued.filter((item) => item.status === 'pending')
      : allQueued;

    if (candidateItems.length === 0) {
      return {
        attempted: false,
        syncedCount: 0,
        retainedCount: allQueued.length,
        rejectedCount: 0,
        message: 'No new pending events ready for automatic synchronization.',
        attemptedAt,
      };
    }

    if (!isOnline) {
      return {
        attempted: false,
        syncedCount: 0,
        retainedCount: allQueued.length,
        rejectedCount: 0,
        message:
          'Device is offline or unreachable. All pending events remain safely queued in IndexedDB.',
        attemptedAt,
      };
    }

    // Send oldest-first so state transitions replay in chronological order.
    const chronological = [...candidateItems].sort(
      (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
    );
    const batches = chunkArray(chronological, SYNC_BATCH_SIZE);
    const adapter = await storageService.getAdapter();

    let totalSynced = 0;
    let totalRejected = 0;

    for (const batch of batches) {
      const controller = new AbortController();
      const timeout = window.setTimeout(() => controller.abort(), SYNC_REQUEST_TIMEOUT_MS);

      try {
        const response = await fetch('/api/sync', {
          method: 'POST',
          credentials: 'include',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({ events: batch }),
          signal: controller.signal,
        });

        const contentType = response.headers.get('content-type') ?? '';
        const isJson = contentType.includes('application/json');
        const parsedBody = isJson
          ? ((await response.json().catch(() => null)) as ServerSyncResponse | null)
          : null;

        if (!response.ok) {
          let reason: string;
          let requiresAuth = false;

          if (response.status === 401) {
            requiresAuth = true;
            reason =
              'Sign in with a student account to synchronize learning events. Events retained locally.';
          } else if (response.status === 403) {
            reason = getSafeErrorReason(
              parsedBody?.error,
              'This account cannot submit learning events. Events retained locally.'
            );
          } else if (response.status === 404 || response.status === 405) {
            reason = 'Cloud synchronization endpoint is unavailable on this server. Events retained locally.';
          } else {
            reason = getSafeErrorReason(
              parsedBody?.error,
              `Server returned HTTP ${response.status}. Events retained locally for retry.`
            );
          }

          await this.markBatchRetained(batch, attemptedAt, new Map(), reason);

          const remaining = allQueued.length - totalSynced;
          return {
            attempted: true,
            syncedCount: totalSynced,
            retainedCount: remaining,
            rejectedCount: totalRejected,
            requiresAuth,
            message:
              totalSynced > 0
                ? `Synchronized ${totalSynced} event(s). ${reason}`
                : reason,
            attemptedAt,
          };
        }

        if (!isJson || !parsedBody || !Array.isArray(parsedBody.acknowledgedIds)) {
          const reason = isJson
            ? 'Server did not return acknowledged event IDs. Events retained locally.'
            : 'Cloud synchronization endpoint did not return JSON. Events retained locally.';
          await this.markBatchRetained(batch, attemptedAt, new Map(), reason);

          return {
            attempted: true,
            syncedCount: totalSynced,
            retainedCount: allQueued.length - totalSynced,
            rejectedCount: totalRejected,
            message:
              totalSynced > 0
                ? `Synchronized ${totalSynced} event(s). ${reason}`
                : reason,
            attemptedAt,
          };
        }

        const sentIds = new Set(batch.map((evt) => evt.id));
        const ackSet = new Set<string>();
        for (const rawId of parsedBody.acknowledgedIds) {
          if (typeof rawId === 'string' && sentIds.has(rawId)) {
            ackSet.add(rawId);
          }
        }

        const reasonById = new Map<string, string>();
        if (Array.isArray(parsedBody.rejected)) {
          for (const rawEntry of parsedBody.rejected) {
            if (rawEntry && typeof rawEntry === 'object') {
              const entry = rawEntry as ServerRejectedEvent;
              if (typeof entry.id === 'string' && sentIds.has(entry.id)) {
                reasonById.set(
                  entry.id,
                  getSafeErrorReason(
                    entry.reason,
                    'Event was rejected by the server and retained locally.'
                  )
                );
              }
            }
          }
        }

        const unacknowledged: SyncQueueItem[] = [];
        for (const evt of batch) {
          if (ackSet.has(evt.id)) {
            await adapter.delete('syncQueue', evt.id);
            totalSynced += 1;
          } else {
            unacknowledged.push(evt);
          }
        }

        if (unacknowledged.length > 0) {
          totalRejected += unacknowledged.length;
          await this.markBatchRetained(
            unacknowledged,
            attemptedAt,
            reasonById,
            'Event was not acknowledged by server. Retained locally for retry.'
          );
        }
      } catch (error) {
        const isAbort = error instanceof DOMException && error.name === 'AbortError';
        const reason = isAbort
          ? 'Synchronization request timed out before server confirmation. Events retained locally.'
          : 'Network request failed before server confirmation. Events retained locally.';

        await this.markBatchRetained(batch, attemptedAt, new Map(), reason);

        return {
          attempted: true,
          syncedCount: totalSynced,
          retainedCount: allQueued.length - totalSynced,
          rejectedCount: totalRejected,
          message:
            totalSynced > 0
              ? `Synchronized ${totalSynced} event(s). ${reason}`
              : reason,
          attemptedAt,
        };
      } finally {
        window.clearTimeout(timeout);
      }
    }

    const retainedCount = allQueued.length - totalSynced;
    let message: string;
    if (totalSynced > 0 && retainedCount === 0) {
      message = `Synchronized ${totalSynced} event(s) with the cloud database.`;
    } else if (totalSynced > 0 && retainedCount > 0) {
      message = `Synchronized ${totalSynced} event(s). ${retainedCount} event(s) retained locally.`;
    } else {
      message = `No events were acknowledged. ${retainedCount} event(s) retained locally for review or retry.`;
    }

    return {
      attempted: true,
      syncedCount: totalSynced,
      retainedCount,
      rejectedCount: totalRejected,
      message,
      attemptedAt,
    };
  }

  async fetchTeacherSynchronizedData(): Promise<{
    quizAttempts: any[];
    lessonProgress: any[];
    topicProgress: any[];
    adaptiveRecommendations: any[];
  } | null> {
    try {
      const response = await fetch('/api/sync', {
        method: 'GET',
        credentials: 'include',
        headers: { Accept: 'application/json' },
      });
      if (!response.ok) {
        return null;
      }
      const data = await response.json();
      return data;
    } catch {
      return null;
    }
  }
}

export const syncService = new SyncService();
