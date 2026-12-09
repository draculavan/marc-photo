import type {
  AspectRatio,
  DirectorProposal,
  RenderTier,
} from "../../shared/contracts";
import type { ExifMetadata } from "./exif";

export const MAX_ROLLS = 20;

const DB_NAME = "marcphoto_darkroom";
const DB_VERSION = 1;
const STORE_NAME = "rolls";
const CREATED_AT_INDEX = "createdAt";

export interface FilmRollRecord {
  id: string;
  createdAt: string;
  label: string;
  tier: RenderTier;
  aspectRatio: AspectRatio;
  masterBlob: Blob;
  image1Blob: Blob;
  exif: ExifMetadata;
  proposal: DirectorProposal;
}

function openHistoryDb(): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("当前环境不支持 IndexedDB 本地胶卷存储"));
      return;
    }

    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;
      let store: IDBObjectStore;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        store = db.createObjectStore(STORE_NAME, { keyPath: "id" });
      } else if (request.transaction) {
        store = request.transaction.objectStore(STORE_NAME);
      } else {
        return;
      }

      if (!store.indexNames.contains(CREATED_AT_INDEX)) {
        store.createIndex(CREATED_AT_INDEX, "createdAt", { unique: false });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new Error("打开本地胶卷记录库失败"));
  });
}

function compareRollsNewestFirst(a: FilmRollRecord, b: FilmRollRecord): number {
  const timeA = Date.parse(a.createdAt);
  const timeB = Date.parse(b.createdAt);
  if (Number.isFinite(timeA) && Number.isFinite(timeB) && timeA !== timeB) {
    return timeB - timeA;
  }
  if (a.createdAt !== b.createdAt) {
    return a.createdAt < b.createdAt ? 1 : -1;
  }
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

export async function saveFilmRoll(record: FilmRollRecord): Promise<void> {
  const db = await openHistoryDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);

      tx.oncomplete = () => resolve();
      tx.onerror = () =>
        reject(tx.error ?? new Error("保存本地胶卷记录失败"));
      tx.onabort = () =>
        reject(tx.error ?? new Error("保存本地胶卷记录已中止"));

      const putReq = store.put(record);
      putReq.onsuccess = () => {
        const allReq = store.getAll();
        allReq.onsuccess = () => {
          const all = (allReq.result as FilmRollRecord[] | undefined) ?? [];
          if (all.length <= MAX_ROLLS) {
            return;
          }
          const sorted = [...all].sort((a, b) => {
            const cmp = compareRollsNewestFirst(a, b);
            if (cmp !== 0) return cmp;
            // Tie-breaker: keep the newly saved record ahead of older equal-timestamp items
            if (a.id === record.id) return -1;
            if (b.id === record.id) return 1;
            return 0;
          });
          for (let i = MAX_ROLLS; i < sorted.length; i++) {
            store.delete(sorted[i].id);
          }
        };
      };
    });
  } finally {
    db.close();
  }
}

export async function listFilmRolls(): Promise<FilmRollRecord[]> {
  const db = await openHistoryDb();
  try {
    return await new Promise<FilmRollRecord[]>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const store = tx.objectStore(STORE_NAME);

      tx.onerror = () =>
        reject(tx.error ?? new Error("读取本地胶卷记录失败"));

      const index = store.indexNames.contains(CREATED_AT_INDEX)
        ? store.index(CREATED_AT_INDEX)
        : null;

      if (index) {
        const rolls: FilmRollRecord[] = [];
        const cursorReq = index.openCursor(null, "prev");
        cursorReq.onsuccess = () => {
          const cursor = cursorReq.result;
          if (cursor && rolls.length < MAX_ROLLS) {
            rolls.push(cursor.value as FilmRollRecord);
            cursor.continue();
            return;
          }
          resolve(rolls.sort(compareRollsNewestFirst).slice(0, MAX_ROLLS));
        };
        cursorReq.onerror = () =>
          reject(cursorReq.error ?? new Error("读取本地胶卷索引失败"));
        return;
      }

      const getAllReq = store.getAll();
      getAllReq.onsuccess = () => {
        const all = (getAllReq.result as FilmRollRecord[] | undefined) ?? [];
        resolve([...all].sort(compareRollsNewestFirst).slice(0, MAX_ROLLS));
      };
      getAllReq.onerror = () =>
        reject(getAllReq.error ?? new Error("读取本地胶卷列表失败"));
    });
  } finally {
    db.close();
  }
}

export async function deleteFilmRoll(id: string): Promise<void> {
  const db = await openHistoryDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);

      tx.oncomplete = () => resolve();
      tx.onerror = () =>
        reject(tx.error ?? new Error("删除本地胶卷记录失败"));
      tx.onabort = () =>
        reject(tx.error ?? new Error("删除本地胶卷记录已中止"));

      store.delete(id);
    });
  } finally {
    db.close();
  }
}
