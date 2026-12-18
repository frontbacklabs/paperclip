import { heartbeatsApi } from "../../api/heartbeats";
import { nextPollDelay } from "../../lib/foreground-polling";
import { getPageVisibility, subscribePageVisibility } from "../../lib/page-visibility";
import { readTranscriptRequest } from "./read-transcript-request";

const MAX_LOG_READS = 3;
type Page = Awaited<ReturnType<typeof heartbeatsApi.log>>;
type Consumer = { resolve: (page: Page) => void; reject: (error: unknown) => void };
interface Read {
  started?: number;
  controller: AbortController;
  consumers: Set<Consumer>;
  start: () => void;
  stopWaiting?: () => void;
  foregroundOnly: boolean;
}
const pages = new Map<string, Read>();
const reading = new Set<string>();
const waiting = new Set<() => void>();

// Queue by page, not component. Start the deadline after admission and give
// up the slot between pages so a long catch-up cannot monopolize the queue.
export function readLogPage(
  runId: string, offset: number, limit: number, signal: AbortSignal,
  { align = false, poll = false, clock }: { align?: boolean; poll?: boolean; clock?: RunLogPoll } = {},
): Promise<Page> {
  // A visibility effect may remount before the previous attempt's deadline.
  // Wait outside the queue so an idle tab cannot hold a network slot.
  if (clock && clock.retryAt > Date.now()) {
    return new Promise<Page>((resolve, reject) => {
      const abort = () => {
        window.clearTimeout(timer);
        reject(new DOMException("Log read cancelled", "AbortError"));
      };
      const timer = window.setTimeout(() => {
        signal.removeEventListener("abort", abort);
        resolve(readLogPage(runId, offset, limit, signal, { align, poll: true, clock }));
      }, clock.retryAt - Date.now());
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
    });
  }
  const key = JSON.stringify([runId, offset, limit, align]);
  const entry = pages.get(key) ?? createEntry();
  if (!poll) entry.foregroundOnly = false;
  return new Promise<Page>((resolve, reject) => {
    const settle = () => {
      signal.removeEventListener("abort", abort);
      if (clock && entry.started !== undefined) clock.started = entry.started;
    };
    const consumer = {
      resolve: (result: Page) => { settle(); resolve(result); },
      reject: (error: unknown) => { settle(); reject(error); },
    };
    const abort = () => {
      entry.consumers.delete(consumer);
      if (!entry.consumers.size) {
        pages.delete(key);
        waiting.delete(entry.start);
        entry.stopWaiting?.();
        entry.controller.abort();
      }
      reject(new DOMException("Log read cancelled", "AbortError"));
    };
    entry.consumers.add(consumer);
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    if (waiting.has(entry.start)) entry.start();
  });

  function createEntry(): Read {
    const read: Read = {
      controller: new AbortController(),
      consumers: new Set(),
      foregroundOnly: poll,
      start() {
        if (reading.size >= MAX_LOG_READS || reading.has(runId)) return;
        if (read.foregroundOnly && !getPageVisibility().focused) {
          read.stopWaiting ??= subscribePageVisibility(read.start);
          return;
        }
        read.stopWaiting?.();
        waiting.delete(read.start);
        reading.add(runId);
        read.started = Date.now();
        void fetchPage();
      },
    };
    pages.set(key, read);
    waiting.add(read.start);
    return read;

    async function fetchPage() {
      try {
        const result = await readTranscriptRequest(
          signal => heartbeatsApi.log(runId, offset, limit, { signal, ...(align && { alignStartToRecord: true }) }),
          read.controller.signal,
        );
        for (const consumer of read.consumers) consumer.resolve(result);
      } catch (error) {
        for (const consumer of read.consumers) consumer.reject(error);
      } finally {
        if (pages.get(key) === read) pages.delete(key);
        reading.delete(runId);
        for (const next of waiting) next();
      }
    }
  }
}

/** One pending fallback per live log. Explicit stream gap reads bypass the timer. */
export class RunLogPoll {
  started = Date.now();
  retryAt = 0;
  private delay = 0;
  private cancel?: () => void;

  clear() {
    this.cancel?.();
    this.cancel = undefined;
  }

  schedule(base: number, failed: boolean, read: () => void) {
    this.clear();
    this.delay = nextPollDelay(base, this.delay, this.started, failed);
    const due = Date.now() + this.delay;
    this.retryAt = this.delay > base ? due : 0;
    let timer: number | undefined;
    const fire = () => {
      if (!getPageVisibility().focused) return;
      this.clear();
      read();
    };
    const stop = subscribePageVisibility(() => {
      window.clearTimeout(timer);
      if (!getPageVisibility().focused) return;
      if (this.delay === base || Date.now() >= due) fire();
      else timer = window.setTimeout(fire, due - Date.now());
    });
    this.cancel = () => {
      stop();
      window.clearTimeout(timer);
    };
    if (getPageVisibility().focused) timer = window.setTimeout(fire, this.delay);
  }
}
