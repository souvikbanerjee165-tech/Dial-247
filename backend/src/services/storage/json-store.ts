import fs from 'node:fs';
import path from 'node:path';

const DATA_DIR = path.resolve(process.cwd(), 'data');

export interface JsonCollectionOptions<T> {
  maxItems?: number;
  /** Optional transform before writing item to disk (e.g. AES-256-GCM PHI encryption) */
  beforePersist?: (item: T) => T;
  /** Optional transform after loading item from disk (e.g. AES-256-GCM PHI decryption) */
  afterLoad?: (item: T) => T;
}

/**
 * Durable key/value collection persisted to `data/<name>.json`.
 * - Survives server restarts
 * - Non-blocking async atomic writes (temp file + rename) serialized via a write queue
 * - Optional field-level encryption hooks (`beforePersist` / `afterLoad`)
 */
export class JsonCollection<T extends { id: string }> {
  private items = new Map<string, T>();
  private filePath: string;
  private flushTimer: NodeJS.Timeout | null = null;
  private writeQueue: Promise<void> = Promise.resolve();
  private maxItems: number;
  private beforePersist?: (item: T) => T;
  private afterLoad?: (item: T) => T;

  constructor(name: string, optionsOrMaxItems: number | JsonCollectionOptions<T> = 5000) {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    this.filePath = path.join(DATA_DIR, `${name}.json`);
    if (typeof optionsOrMaxItems === 'number') {
      this.maxItems = optionsOrMaxItems;
    } else {
      this.maxItems = optionsOrMaxItems.maxItems ?? 5000;
      this.beforePersist = optionsOrMaxItems.beforePersist;
      this.afterLoad = optionsOrMaxItems.afterLoad;
    }
    this.load();
  }

  private load(): void {
    try {
      if (fs.existsSync(this.filePath)) {
        const arr = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as T[];
        for (const rawItem of arr) {
          const item = this.afterLoad ? this.afterLoad(rawItem) : rawItem;
          this.items.set(item.id, item);
        }
      }
    } catch (err) {
      console.error(`[JsonCollection] Could not read ${this.filePath}, starting empty:`, err);
    }
  }

  private scheduleFlush(): void {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flushAsync();
    }, 150);
    this.flushTimer.unref?.();
  }

  private prepareSerializedPayload(): string {
    let arr = Array.from(this.items.values());
    if (arr.length > this.maxItems) {
      arr = arr.slice(arr.length - this.maxItems);
      this.items = new Map(arr.map((i) => [i.id, i]));
    }
    const persisted = this.beforePersist ? arr.map((i) => this.beforePersist!(i)) : arr;
    return JSON.stringify(persisted, null, 2);
  }

  public flushAsync(): Promise<void> {
    this.writeQueue = this.writeQueue
      .then(async () => {
        const payload = this.prepareSerializedPayload();
        const tmp = `${this.filePath}.tmp`;
        await fs.promises.writeFile(tmp, payload, { encoding: 'utf8', mode: 0o600 });
        await fs.promises.rename(tmp, this.filePath);
      })
      .catch((err) => {
        console.error(`[JsonCollection] Async write failed for ${this.filePath}:`, err);
      });
    return this.writeQueue;
  }

  public flushNowStrict(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    const payload = this.prepareSerializedPayload();
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, this.filePath);
  }

  public flushNow(): void {
    try {
      this.flushNowStrict();
    } catch (err) {
      console.error(`[JsonCollection] Failed to write ${this.filePath}:`, err);
    }
  }

  get(id: string): T | undefined {
    return this.items.get(id);
  }

  set(item: T): T {
    this.items.set(item.id, item);
    this.scheduleFlush();
    return item;
  }

  update(id: string, patch: Partial<T>): T | undefined {
    const existing = this.items.get(id);
    if (!existing) return undefined;
    const next = { ...existing, ...patch } as T;
    this.items.set(id, next);
    this.scheduleFlush();
    return next;
  }

  delete(id: string): boolean {
    const ok = this.items.delete(id);
    if (ok) this.scheduleFlush();
    return ok;
  }

  all(): T[] {
    return Array.from(this.items.values());
  }

  filter(fn: (item: T) => boolean): T[] {
    return this.all().filter(fn);
  }

  cancelPendingFlush(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }

  reload(): void {
    this.cancelPendingFlush();
    this.items.clear();
    this.load();
  }
}
