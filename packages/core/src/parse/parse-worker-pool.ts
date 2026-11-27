import { Worker } from 'node:worker_threads';
import type { parseDetailPage, ParsedDetailPage } from './detail-parser.ts';
import type { ParsedListPage, ParseListPageInput } from './list-parser.ts';
import type { ParseRequest, ParseResponse, ParseResult, ParseTask } from './parse-worker.ts';

export interface ParseWorkerPoolOptions {
  readonly maxWorkers?: number;
  readonly maxQueuedTasks?: number;
  readonly taskTimeoutMs?: number;
  readonly workerUrl?: URL;
}

export interface ParseWorkerPool {
  parseList(input: ParseListPageInput, signal?: AbortSignal): Promise<ParsedListPage>;
  parseDetail(input: Parameters<typeof parseDetailPage>[0], signal?: AbortSignal): Promise<ParsedDetailPage>;
  hasCapacity(): boolean;
  onCapacityAvailable(listener: () => void): () => void;
  waitForCapacity(signal?: AbortSignal): Promise<void>;
  close(): Promise<void>;
}

export class ParseQueueFullError extends Error {
  constructor() {
    super('The parse worker queue is full.');
    this.name = 'ParseQueueFullError';
  }
}

interface Task {
  readonly request: ParseRequest;
  readonly resolve: (value: ParseResult) => void;
  readonly reject: (error: unknown) => void;
  readonly removeAbortListener: () => void;
}

interface Slot {
  readonly worker: Worker;
  running?: { task: Task; timeout: NodeJS.Timeout };
  retiring?: Promise<void>;
}

function integerOption(value: number, minimum: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > 2_147_483_647) {
    throw new RangeError(`${label} must be an integer from ${minimum} to 2147483647.`);
  }
  return value;
}

/** Creates a reusable worker pool. A full queue rejects immediately so callers can apply their scan budget. */
export function createParseWorkerPool(options: ParseWorkerPoolOptions = {}): ParseWorkerPool {
  const maxWorkers = integerOption(options.maxWorkers ?? 2, 1, 'maxWorkers');
  const maxQueuedTasks = integerOption(options.maxQueuedTasks ?? 16, 0, 'maxQueuedTasks');
  const taskTimeoutMs = integerOption(options.taskTimeoutMs ?? 5_000, 1, 'taskTimeoutMs');
  const workerUrl = options.workerUrl ?? new URL('./parse-worker.js', import.meta.url);
  const execArgv = workerUrl.protocol === 'file:' && workerUrl.pathname.endsWith('.ts')
    ? ['--experimental-strip-types'] : [];
  const slots = new Set<Slot>();
  const waiting: Task[] = [];
  const capacityListeners = new Set<() => void>();
  let nextId = 0;
  let closing: Promise<void> | undefined;
  const closedError = new Error('The parse worker pool is closed.');

  function idleSlot(): Slot | undefined {
    for (const slot of slots) {
      if (!slot.running && !slot.retiring) return slot;
    }
  }

  function hasCapacity(): boolean {
    if (closing) return false;
    return Boolean(idleSlot()) || slots.size < maxWorkers || waiting.length < maxQueuedTasks;
  }

  function notifyCapacity(): void {
    if (!hasCapacity() || capacityListeners.size === 0) return;
    for (const listener of [...capacityListeners]) {
      listener();
    }
  }

  function takeRunningTask(slot: Slot): Task | undefined {
    const running = slot.running;
    if (!running) return;
    slot.running = undefined;
    clearTimeout(running.timeout);
    running.task.removeAbortListener();
    return running.task;
  }

  function retire(slot: Slot, error: unknown): Promise<void> {
    if (slot.retiring) return slot.retiring;
    takeRunningTask(slot)?.reject(error);
    slot.retiring = slot.worker.terminate().then(() => {
      slots.delete(slot);
      drain();
      notifyCapacity();
    });
    return slot.retiring;
  }

  function createSlot(): Slot {
    const worker = new Worker(workerUrl, { execArgv });
    const slot: Slot = { worker };
    slots.add(slot);
    worker.on('message', (response: ParseResponse) => {
      if (slot.retiring || response.id !== slot.running?.task.request.id) return;
      const task = takeRunningTask(slot);
      if (!task) return;
      worker.unref();
      if ('error' in response) task.reject(new Error(response.error));
      else task.resolve(response.value);
      drain();
      notifyCapacity();
    });
    worker.on('error', (error) => { void retire(slot, error); });
    worker.on('messageerror', (error) => { void retire(slot, error); });
    worker.on('exit', (code) => { void retire(slot, new Error(`The parse worker exited with code ${code}.`)); });
    return slot;
  }

  function drain(): void {
    while (!closing && waiting.length) {
      let slot = idleSlot();
      if (!slot && slots.size === maxWorkers) return;
      const task = waiting.shift()!;
      try {
        slot ??= createSlot();
      } catch (error) {
        task.removeAbortListener();
        task.reject(error);
        continue;
      }
      const assigned = slot;
      assigned.worker.ref();
      assigned.running = { task, timeout: setTimeout(() => {
        void retire(assigned, new Error('The parse worker task timed out.'));
      }, taskTimeoutMs) };
      try {
        assigned.worker.postMessage(task.request);
      } catch (error) {
        void retire(assigned, error);
      }
    }
  }

  function submit(task: Extract<ParseTask, { kind: 'list' }>, signal?: AbortSignal): Promise<ParsedListPage>;
  function submit(task: Extract<ParseTask, { kind: 'detail' }>, signal?: AbortSignal): Promise<ParsedDetailPage>;
  async function submit(input: ParseTask, signal?: AbortSignal): Promise<ParseResult> {
    signal?.throwIfAborted();
    if (closing) throw closedError;
    if (!idleSlot() && slots.size === maxWorkers && waiting.length >= maxQueuedTasks) {
      throw new ParseQueueFullError();
    }

    return new Promise((resolve, reject) => {
      const task: Task = {
        request: { ...input, id: nextId++ }, resolve, reject,
        removeAbortListener: () => signal?.removeEventListener('abort', cancel),
      };
      const cancel = () => {
        const index = waiting.indexOf(task);
        if (index >= 0) {
          waiting.splice(index, 1);
          task.removeAbortListener();
          reject(signal?.reason);
          notifyCapacity();
          return;
        }
        for (const slot of slots) {
          if (slot.running?.task === task) {
            void retire(slot, signal?.reason);
            return;
          }
        }
      };
      signal?.addEventListener('abort', cancel, { once: true });
      waiting.push(task);
      drain();
    });
  }

  return {
    parseList: (input, signal) => submit({ kind: 'list', input }, signal),
    parseDetail: (input, signal) => submit({ kind: 'detail', input }, signal),
    hasCapacity,
    onCapacityAvailable(listener) {
      capacityListeners.add(listener);
      return () => { capacityListeners.delete(listener); };
    },
    waitForCapacity(signal) {
      if (signal?.aborted) return Promise.reject(signal.reason);
      if (hasCapacity()) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          unsubscribe();
          reject(signal?.reason);
        };
        const unsubscribe = () => {
          capacityListeners.delete(check);
          signal?.removeEventListener('abort', onAbort);
        };
        const check = () => {
          if (!hasCapacity()) return;
          unsubscribe();
          resolve();
        };
        capacityListeners.add(check);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    },
    close() {
      if (closing) return closing;
      capacityListeners.clear();
      for (const task of waiting.splice(0)) {
        task.removeAbortListener();
        task.reject(closedError);
      }
      closing = Promise.all([...slots].map((slot) => retire(slot, closedError))).then(() => {});
      return closing;
    },
  };
}
