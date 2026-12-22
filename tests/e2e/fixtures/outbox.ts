import type { Page } from '@playwright/test';

export type OutboxSeed = { observations?: Record<string, unknown>[]; mediaBlobs?: Record<string, unknown>[] };

/**
 * Write rows into the device outbox (IndexedDB `rastrum-v1`). The page
 * creates the stores (Dexie) when it first needs them; opening the database
 * before that finds it empty, so wait for the stores instead of failing in
 * the transaction. Each media blob gets a small JPEG-typed body.
 */
export async function seedOutbox(page: Page, rows: OutboxSeed): Promise<void> {
  await page.evaluate((s) => new Promise<void>((resolve, reject) => {
    const attempt = (left: number) => {
      const open = indexedDB.open('rastrum-v1');
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const idb = open.result;
        if (!idb.objectStoreNames.contains('observations') || !idb.objectStoreNames.contains('mediaBlobs')) {
          idb.close();
          if (left === 0) { reject(new Error('stores never created')); return; }
          setTimeout(() => attempt(left - 1), 100);
          return;
        }
        try {
          const tx = idb.transaction(['observations', 'mediaBlobs'], 'readwrite');
          for (const r of s.observations ?? []) tx.objectStore('observations').put(r);
          for (const b of s.mediaBlobs ?? []) {
            tx.objectStore('mediaBlobs').put({ ...b, blob: new Blob(['jpeg bytes'], { type: 'image/jpeg' }) });
          }
          tx.oncomplete = () => { idb.close(); resolve(); };
          tx.onerror = () => reject(tx.error);
        } catch (err) { idb.close(); reject(err); }
      };
    };
    attempt(50);
  }), rows);
}

