import type { Query, QueryClient, QueryKey, QueryObserverOptions } from "@tanstack/react-query";
import { getPageVisibility, subscribePageVisibility } from "./page-visibility";

const SLOW_READ_MS = 5000;
const MAX_DELAY_MS = 60_000;

export function nextPollDelay(base: number, previous: number, started: number, failed: boolean) {
  if (!failed && Date.now() - started < SLOW_READ_MS) return base;
  return Math.max(base, Math.min(MAX_DELAY_MS, 2 * Math.max(previous, base)));
}

const listViews = new Set([
  "compact", "visible-row-details", "coordinator-table", "coordinator-attention-index", "row-context",
  "list-index", "summaries", "mine-by-me", "assigned-to-me", "touched-by-me", "unread-touched-by-me",
  "blocked-attention", "project", "participated-by-agent", "parent", "created-from", "descendants",
  "execution-workspace", "mention-pool", "search", "onboarding-first-task", "star-prompt-done",
]);

export function isBoardRead(key: QueryKey, companyId?: string) {
  if (key[0] === "attention") return true;
  if (key[0] === "skill-studio") return key[1] === "interactions";
  return key[0] === "issues" && (key.length === 2 || (companyId && key[1] === companyId) || key[1] === "interactions" ||
    key[1] === "cost-summary" || listViews.has(String(key[2])));
}

// Keep each observer's dynamic interval, but schedule only the shortest active
// one per cache entry. A second observer must not start its own retry clock.
type PollRetry = (failureCount: number, error: unknown) => boolean;
type Interval = QueryObserverOptions["refetchInterval"];

export function manageBoardInterval(options: {
  queryKey: QueryKey;
  refetchIntervalInBackground?: boolean;
  refetchInterval?: unknown;
  refetchOnWindowFocus?: unknown;
}, retry: PollRetry) {
  if (!isBoardRead(options.queryKey) || options.refetchIntervalInBackground || !options.refetchInterval) return;
  const focusPolicy = options.refetchOnWindowFocus;
  Object.assign(options, {
    boardPollInterval: options.refetchInterval,
    refetchInterval: false,
    // A conditional interval may need a successful load before it exists.
    // Keep normal request recovery then. Timer reads set their own policy.
    ...(typeof options.refetchInterval === "function" ? {} : { retry }),
    refetchOnWindowFocus(query: Query) {
      if (intervalFor(query)) return false;
      return typeof focusPolicy === "function" ? focusPolicy(query) : focusPolicy;
    },
  });
}

function intervalFor(query: Query) {
  let base = 0;
  for (const observer of query.observers) {
    const enabled = observer.options.enabled;
    if ((typeof enabled === "function" ? enabled(query) : enabled) === false) continue;
    const options = observer.options as { boardPollInterval?: Interval };
    const interval = options.boardPollInterval;
    const delay = typeof interval === "function" ? interval(query) : interval;
    if (delay && delay > 0 && (!base || delay < base)) base = delay;
  }
  return base;
}

// These observers already catch up on focus, including when the socket
// reopens after a tab switch. Ordinary reconnects and live events still reconcile.
export function hasBoardInterval(query: Query) {
  return isBoardRead(query.queryKey) && intervalFor(query) > 0;
}

interface Schedule {
  pausedInterval?: number;
  timer?: ReturnType<typeof setTimeout>;
  started?: number;
  delay: number;
  settled: number;
  backedOff?: boolean;
}

const polling = new WeakSet<Query>();
const trailing = new WeakMap<Query, Promise<void>>();

// Default invalidation cancels and restarts a refetch with cached data. A live
// event during a poll needs a newer snapshot, but only one after the poll.
// Failed polls already have a retry deadline, so never restart those here.
export function afterBoardPoll(client: QueryClient, query: Query): Promise<void> | undefined {
  if (!polling.has(query) || !query.promise || query.state.fetchStatus !== "fetching") return;
  const pending = trailing.get(query);
  if (pending) return pending;
  const refresh = query.promise.then(() => {
    trailing.delete(query);
    if (!query.isActive() || client.getQueryCache().get(query.queryHash) !== query) return;
    return client.refetchQueries({ queryKey: query.queryKey, exact: true }, { cancelRefetch: false });
  }, () => { trailing.delete(query); });
  trailing.set(query, refresh);
  return refresh;
}

interface Fallback {
  interval: number;
  companyId?: string;
  refresh?: () => void;
}

const fallbackByClient = new WeakMap<QueryClient, Fallback>();

export function setBoardFallback(client: QueryClient, interval: number, companyId?: string) {
  // A child effect can start the socket before QueryClientProvider mounts.
  const fallback: Fallback = fallbackByClient.get(client) ?? { interval: 0 };
  fallback.interval = interval;
  fallback.companyId = companyId;
  fallbackByClient.set(client, fallback);
  fallback.refresh?.();
}

export function bindBoardPolling(client: QueryClient, retry: PollRetry) {
  const cache = client.getQueryCache();
  const schedules = new Map<Query, Schedule>();
  const fallback: Fallback = fallbackByClient.get(client) ?? { interval: 0 };
  let focused = getPageVisibility().focused;

  function update(query: Query, resume = false) {
    if (!isBoardRead(query.queryKey, fallback.companyId) && !schedules.has(query)) return;
    const state = schedules.get(query) ?? { delay: 0, settled: Date.now() };
    clearTimeout(state.timer);
    if (!query.isActive() || !isBoardRead(query.queryKey, fallback.companyId)) {
      schedules.delete(query);
      return;
    }
    schedules.set(query, state);
    // A live update can remove the last observer interval during blur.
    // Keep one catch-up until a foreground read starts, even across backoff.
    const interval = intervalFor(query);
    if (!focused && interval) state.pausedInterval = interval;
    if (query.state.fetchStatus !== "idle") {
      if (focused) state.pausedInterval = undefined;
      state.started ??= Date.now();
      return;
    }
    const base = interval && fallback.interval
      ? Math.min(interval, fallback.interval)
      : interval || fallback.interval || state.pausedInterval || 0;
    if (state.started !== undefined) {
      state.settled = Date.now();
      state.backedOff = query.state.status === "error" || Date.now() - state.started >= SLOW_READ_MS;
      state.delay = state.backedOff ? nextPollDelay(base, state.delay, state.started, true) : 0;
      state.started = undefined;
    }
    if (!base || !focused) return;
    const delay = Math.max(base, state.delay);
    const due = resume && !state.backedOff ? Date.now() : state.settled + delay;
    const poll = () => {
      if (!getPageVisibility().focused || query.state.fetchStatus !== "idle") return;
      const observer = query.observers.find(item => item.getCurrentResult().isEnabled && typeof item.options.queryFn === "function");
      if (!observer) return;
      // The interval owns retries. Keep reconnect, live invalidations and
      // user-initiated reads on their normal path.
      const request = query.fetch({ ...observer.options, retry }, { cancelRefetch: false });
      polling.add(query);
      void request.catch(() => {}).finally(() => polling.delete(query));
    };
    if (resume && due <= Date.now()) poll();
    else state.timer = setTimeout(poll, Math.max(0, due - Date.now()));
  }

  const refresh = (resume = false) => {
    for (const query of cache.getAll()) update(query, resume);
  };
  fallback.refresh = refresh;
  fallbackByClient.set(client, fallback);
  const stopCache = cache.subscribe(event => {
    if (event.type === "removed") {
      clearTimeout(schedules.get(event.query)?.timer);
      schedules.delete(event.query);
    } else if (event.type !== "observerResultsUpdated" && event.type !== "added") {
      update(event.query);
    }
  });
  const stopFocus = subscribePageVisibility(() => {
    const next = getPageVisibility().focused;
    if (focused === next) return;
    focused = next;
    refresh(focused);
  });
  refresh();
  return () => {
    stopCache();
    stopFocus();
    fallback.refresh = undefined;
    for (const state of schedules.values()) clearTimeout(state.timer);
  };
}
