import { schedulerSchema, type LarkWatcherConfig } from "../config.js";

interface Job {
  bot: string;
  file: string;
  run: () => Promise<void>;
  onSkip: (reason: string) => void;
  done: () => void;
  timer?: NodeJS.Timeout;
}

/** 保持同文档 FIFO，跳过被占用的文档，避免阻塞空闲角色。 */
export class TaskScheduler {
  private readonly limits;
  private queue: Job[] = [];
  private active = new Map<string, string>();
  private running = new Set<Promise<void>>();
  readonly controller = new AbortController();
  constructor(config: LarkWatcherConfig["scheduler"]) {
    this.limits = schedulerSchema.parse(config ?? {});
  }
  status() {
    return { running: this.active.size, queued: this.queue.length };
  }
  submit(bot: string, file: string, run: Job["run"], onSkip: Job["onSkip"]) {
    return new Promise<void>((done) => {
      if (
        this.controller.signal.aborted ||
        this.queue.length >= this.limits.maxQueueSize
      ) {
        onSkip(this.controller.signal.aborted ? "stopped" : "queue_full");
        done();
        return;
      }
      const job: Job = { bot, file, run, onSkip, done };
      job.timer = setTimeout(() => {
        this.queue.splice(this.queue.indexOf(job), 1);
        onSkip("queue_timeout");
        done();
        this.pump();
      }, this.limits.queueTimeoutMs);
      this.queue.push(job);
      this.pump();
    });
  }
  private pump() {
    while (
      !this.controller.signal.aborted &&
      this.active.size < this.limits.maxConcurrency
    ) {
      const blocked = new Set(this.active.keys());
      const index = this.queue.findIndex(({ file, bot }) => {
        if (blocked.has(file)) return false;
        blocked.add(file);
        return (
          [...this.active.values()].filter((id) => id === bot).length <
          this.limits.maxConcurrencyPerBot
        );
      });
      if (index < 0) return;
      const job = this.queue.splice(index, 1)[0]!;
      clearTimeout(job.timer);
      this.active.set(job.file, job.bot);
      const p = Promise.resolve()
        .then(job.run)
        .catch((e) => console.error("[任务异常]", e))
        .finally(() => {
          this.active.delete(job.file);
          this.running.delete(p);
          job.done();
          this.pump();
        });
      this.running.add(p);
    }
  }
  async stop(graceMs: number) {
    this.controller.abort();
    for (const job of this.queue.splice(0)) {
      clearTimeout(job.timer);
      job.onSkip("stopped");
      job.done();
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        Promise.allSettled(this.running),
        new Promise((resolve) => {
          timer = setTimeout(resolve, graceMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}
