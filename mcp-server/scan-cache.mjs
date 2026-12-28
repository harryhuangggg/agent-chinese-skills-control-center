import { createHash } from "node:crypto";

// Bound both filesystem concurrency and cache size. Result order follows input order
// so overlapping roots keep the same precedence as a sequential scan.
export async function mapLimited(items, fn, limit = 8) {
  const output = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      output[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(items.length, limit) }, worker));
  return output;
}

export function createScanCache(db, forceRefresh) {
  const stats = { reused: 0, rehashed: 0 };
  const changes = [];
  const lookup = db?.prepare("SELECT signature, content_hash FROM skill_scan_cache WHERE path_hash=?");
  return {
    stats,
    async resolve(key, signature, compute) {
      const pathHash = createHash("sha256").update(key).digest("hex");
      const previous = forceRefresh ? null : lookup?.get(pathHash);
      if (previous?.signature === signature && /^[a-f0-9]{64}$/.test(previous.content_hash)) {
        stats.reused++;
        return previous.content_hash;
      }
      const hash = await compute();
      stats.rehashed++;
      changes.push([pathHash, signature, hash]);
      return hash;
    },
    flush() {
      if (!db || !changes.length) return;
      // Never hold a database lock over filesystem I/O.
      try {
        db.exec("SAVEPOINT scan_write");
        const save = db.prepare(`INSERT OR REPLACE INTO skill_scan_cache
          (path_hash,signature,content_hash,updated) VALUES(?,?,?,?)`);
        const now = Date.now();
        for (const row of changes) save.run(...row, now);
        db.exec(`DELETE FROM skill_scan_cache WHERE rowid IN
          (SELECT rowid FROM skill_scan_cache ORDER BY updated DESC, rowid DESC LIMIT -1 OFFSET 4096)`);
        db.exec("RELEASE scan_write");
      } catch (error) {
        try { db.exec("ROLLBACK TO scan_write; RELEASE scan_write"); } catch { /* no savepoint */ }
        if (![5, 6, 8, 13].includes(error.errcode)) throw error;
        stats.persisted = false;
      }
    },
  };
}
