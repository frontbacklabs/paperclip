import type { Query, QueryCache, QueryClient } from "@tanstack/react-query";
import { ISSUE_SUMMARIES_MAX_IDS, type IssueSummary } from "@paperclipai/shared";
import { issuesApi } from "@/api/issues";
import { getPageVisibility } from "./page-visibility";
import { AMBIENT_INVALIDATION_SPACING_MS } from "./query-invalidation-batcher";
import { queryKeys } from "./queryKeys";

// The dashboard and sidebar can observe overlapping batches. Share one read
// per viewer and serialize follow-ups so slow responses cannot undo new ones.
type Pending = Map<Query, Set<string>>;
const queues = new WeakMap<QueryCache, Map<string, Pending>>();

async function refreshBatches(client: QueryClient, companyId: string, pending: Pending) {
  const cache = client.getQueryCache();
  const targets = [...pending];
  pending.clear();
  // A partial response cannot stand in for an initial or reconnect read.
  await Promise.allSettled(targets.map(([batch]) => batch.state.fetchStatus === "fetching" ? batch.promise : undefined));
  const active = targets.filter(([batch]) => {
    if (cache.get(batch.queryHash) === batch && batch.isActive() && getPageVisibility().visible
      && batch.state.status === "success" && Array.isArray(batch.state.data) && batch.state.fetchStatus === "idle") return true;
    batch.invalidate();
    return false;
  });
  const requested = new Set(active.flatMap(([, ids]) => [...ids]));
  const revisions = active.map(([batch]) => batch.state.dataUpdateCount);
  let nextReadAt = 0;
  while (requested.size) {
    if (!getPageVisibility().visible) {
      for (const [batch] of active) batch.invalidate();
      break;
    }
    const ids = [...requested].slice(0, ISSUE_SUMMARIES_MAX_IDS);
    for (const id of ids) requested.delete(id);
    let rows: IssueSummary[];
    try {
      nextReadAt = Date.now() + AMBIENT_INVALIDATION_SPACING_MS;
      rows = await issuesApi.summaries(companyId, ids, { navigation: true });
    } catch {
      // Keep confirmed rows on transient errors and retry on focus.
      for (const [batch] of active) batch.invalidate();
      break;
    }
    active.forEach(([batch, matches], index) => {
      // A full fetch, permission reset or sign-out supersedes this patch.
      if (cache.get(batch.queryHash) !== batch || batch.state.fetchStatus !== "idle"
        || batch.state.dataUpdateCount !== revisions[index]) return;
      if (!batch.isActive() || batch.state.status !== "success") {
        batch.invalidate();
        return;
      }
      const changed = new Set(ids.filter(id => matches.has(id)));
      if (!changed.size) return;
      const fresh = rows.filter(row => row.companyId === companyId && changed.has(row.id));
      // Drop successful omissions. Keep the freshness of unrelated rows.
      const { dataUpdatedAt, isInvalidated } = batch.state;
      client.setQueryData<IssueSummary[]>(
        batch.queryKey,
        previous => previous && [...previous.filter(row => !changed.has(row.id)), ...fresh],
        { updatedAt: dataUpdatedAt },
      );
      revisions[index] = batch.state.dataUpdateCount;
      if (isInvalidated) batch.invalidate();
    });
  }
  return nextReadAt;
}

export function refreshRecentTaskSummaries(
  client: QueryClient, companyId: string, issueId: string | null,
  parentIds: readonly string[] | undefined,
) {
  if (!issueId && !parentIds?.length) return;
  const affected = new Set(parentIds);
  if (issueId) affected.add(issueId);
  const cache = client.getQueryCache();
  const batches = cache.findAll({ queryKey: queryKeys.issues.summaries(companyId) });
  // Reparenting can also change the previous parent's navigation state.
  if (parentIds && issueId) {
    for (const batch of batches) {
      const rows = batch.state.data;
      if (!Array.isArray(rows)) continue;
      const previous = rows.find(row => row.companyId === companyId && row.id === issueId);
      if (typeof previous?.parentId === "string") affected.add(previous.parentId);
    }
  }
  const scopes = queues.get(cache) ?? new Map<string, Pending>();
  queues.set(cache, scopes);
  for (const batch of batches) {
    const ids = batch.queryKey[4];
    if (!Array.isArray(ids)) continue;
    const matches = ids.filter(id => affected.has(id));
    if (!matches.length) continue;
    if (!batch.isActive() || !getPageVisibility().visible) {
      batch.invalidate();
      continue;
    }
    if (!parentIds) {
      // Old servers cannot identify parents. Only reload matching batches.
      void client.invalidateQueries({ queryKey: batch.queryKey, exact: true });
      continue;
    }
    const scope = JSON.stringify([companyId, batch.queryKey[3]]);
    const pending = scopes.get(scope) ?? new Map<Query, Set<string>>();
    if (!scopes.has(scope)) {
      scopes.set(scope, pending);
      // Collect all matching batches before starting the request.
      queueMicrotask(async () => {
        try {
          do {
            // Direct reads bypass the live invalidation batcher. Keep its
            // spacing while the queue collects further IDs for this viewer.
            const nextReadAt = await refreshBatches(client, companyId, pending);
            const delay = nextReadAt - Date.now();
            if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
          } while (pending.size);
        } finally {
          scopes.delete(scope);
        }
      });
    }
    const queued = pending.get(batch) ?? new Set<string>();
    for (const id of matches) queued.add(id);
    pending.set(batch, queued);
  }
}
