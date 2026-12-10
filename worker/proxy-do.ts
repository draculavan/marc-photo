import { DurableObject } from "cloudflare:workers";
import type {
  ApiErrorResponse,
  AspectRatio,
  AssetUploadResponse,
  Carrier,
  PlanMode,
  PlanRequest,
  PlanResponse,
  RenderDeliveryMode,
  RenderRequest,
  RenderTier,
} from "../shared/contracts.ts";
import {
  buildFlashPlanRequest,
  extractFlashJsonText,
  finalizePlanProposals,
  sanitizeCompiledPrompt,
} from "./director/prompt-compiler.ts";
import { sampleSeeds, type SampledSeed } from "./director/style-dice.ts";
import {
  createPlanSseResponse,
  createRenderSseResponse,
  readUpstreamErrorText,
  wantsSseStream,
  type BinaryResultStorePayload,
  type StoredBinaryResultHandle,
} from "./sse-stream.ts";
import { decodeBase64Chunks, decodeBase64Range } from "./stream-extract.ts";

export interface WorkerEnv {
  ASSETS: Fetcher;
  GEMINI_PROXY: DurableObjectNamespace;
  RECIPES_KV: KVNamespace;
  IMAGES?: ImagesBinding;
  GEMINI_API_KEY: string;
  DARKROOM_PASSCODE?: string;
  GEMINI_BASE_URL?: string;
}

interface CachedAsset {
  base64: string;
  mimeType: "image/jpeg" | "image/png";
  bytes: number;
  expiresAt: number;
}

type CachedResult =
  | {
      kind: "binary";
      bytes: Uint8Array;
      mimeType: string;
      totalBytes: number;
      memBytes: number;
      expiresAt: number;
    }
  | {
      kind: "base64";
      chunks: Uint8Array[];
      mimeType: string;
      totalBytes: number;
      memBytes: number;
      expiresAt: number;
    };

const GEMINI_BASE_URL =
  "https://generativelanguage.googleapis.com/v1beta/models";
const FLASH_PLAN_MODEL = "gemini-3.5-flash";
const PRIMARY_RENDER_MODEL = "gemini-nano-banana-3";
const FALLBACK_1K_MODEL = "gemini-nano-banana-2.1";
const FALLBACK_MASTER_MODEL = "gemini-3-pro-image";

const ASSET_TTL_MS = 15 * 60 * 1000;
const MAX_ASSET_CACHE_BYTES = 18 * 1024 * 1024;
const MAX_SINGLE_ASSET_B64_LEN = 6 * 1024 * 1024;

const RESULT_TTL_MS = 10 * 60 * 1000;
const MAX_RESULT_CACHE_BYTES = 36 * 1024 * 1024;

const SQL_CHUNK_BYTES = 512 * 1024;
const MAX_SQL_ASSETS = 8;
const MAX_SQL_RESULTS = 6;

const PROOF_1K_MAX_EDGE = 960;
const PROOF_1K_QUALITY = 78;
const IMAGES_TRANSFORM_TIMEOUT_MS = 10_000;

interface SqlResultMeta {
  kind: "binary" | "base64";
  mimeType: string;
  totalBytes: number;
  b64Len: number;
}

const VALID_ASPECT_RATIOS: ReadonlySet<AspectRatio> = new Set([
  "1:1",
  "2:3",
  "3:2",
  "3:4",
  "4:3",
  "9:16",
  "16:9",
]);
const VALID_MODES: ReadonlySet<PlanMode> = new Set([
  "balanced",
  "wild",
  "refine",
  "surgical",
  "recipe",
]);
const VALID_TIERS: ReadonlySet<RenderTier> = new Set(["1K", "2K", "4K"]);
const VALID_CARRIERS: ReadonlySet<Carrier> = new Set([
  "film",
  "digital",
  "print",
]);
const REQUIRED_CORE_AXES = [
  "tone_skeleton",
  "color_topology",
  "light_physics",
  "optic_depth",
  "substrate_medium",
] as const;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isValidPlanRecipe(recipe: unknown): boolean {
  if (!isPlainRecord(recipe)) {
    return false;
  }
  if (!isNonEmptyString(recipe.compiledPrompt)) {
    return false;
  }
  if (recipe.name !== undefined && typeof recipe.name !== "string") {
    return false;
  }
  if (recipe.label !== undefined && typeof recipe.label !== "string") {
    return false;
  }
  if (
    recipe.carrier !== undefined &&
    !VALID_CARRIERS.has(recipe.carrier as Carrier)
  ) {
    return false;
  }
  if (!isPlainRecord(recipe.genes)) {
    return false;
  }
  for (const axis of REQUIRED_CORE_AXES) {
    const entry = recipe.genes[axis];
    if (!isPlainRecord(entry)) {
      return false;
    }
    if (
      !isNonEmptyString(entry.id) ||
      !isNonEmptyString(entry.label) ||
      !isNonEmptyString(entry.cue)
    ) {
      return false;
    }
  }
  const catalyst = recipe.genes.aesthetic_catalyst;
  if (!isPlainRecord(catalyst)) {
    return false;
  }
  if (!isNonEmptyString(catalyst.id) || !isNonEmptyString(catalyst.label)) {
    return false;
  }
  if (catalyst.cue !== undefined && typeof catalyst.cue !== "string") {
    return false;
  }
  return true;
}

function stripDataUrlPrefix(b64: string): string {
  return b64.replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, "").trim();
}

function jsonResponse<T>(payload: T, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function errorResponse(
  error: string,
  status: number,
  upstreamStatus?: number,
): Response {
  const body: ApiErrorResponse =
    upstreamStatus !== undefined
      ? { ok: false, error, upstreamStatus }
      : { ok: false, error };
  return jsonResponse(body, status);
}

function parseSingleByteRange(
  rangeHeader: string,
  totalBytes: number,
): { start: number; end: number } | "invalid" {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match || totalBytes <= 0) {
    return "invalid";
  }
  const [, startStr, endStr] = match;
  if (!startStr && !endStr) {
    return "invalid";
  }

  if (!startStr) {
    const suffixLen = Number.parseInt(endStr, 10);
    if (!Number.isFinite(suffixLen) || suffixLen <= 0) {
      return "invalid";
    }
    const start = Math.max(0, totalBytes - suffixLen);
    return { start, end: totalBytes - 1 };
  }

  const start = Number.parseInt(startStr, 10);
  if (!Number.isFinite(start) || start < 0 || start >= totalBytes) {
    return "invalid";
  }

  if (!endStr) {
    return { start, end: totalBytes - 1 };
  }

  const end = Math.min(totalBytes - 1, Number.parseInt(endStr, 10));
  if (!Number.isFinite(end) || end < start) {
    return "invalid";
  }

  return { start, end };
}

function bytesToReadableStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

/**
 * Re-chunks arbitrary Uint8Array chunks into uniform `chunkSize` blocks
 * so SQLite BLOB rows stay well below 2 MB and support O(1) indexed range reads.
 */
function rechunkUniform(
  chunks: readonly Uint8Array[],
  chunkSize: number,
): Uint8Array[] {
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  if (total === 0) return [];

  const out: Uint8Array[] = [];
  let srcIdx = 0;
  let srcOff = 0;
  let remaining = total;

  while (remaining > 0) {
    const blockLen = Math.min(chunkSize, remaining);
    const block = new Uint8Array(blockLen);
    let dstOff = 0;
    while (dstOff < blockLen && srcIdx < chunks.length) {
      const src = chunks[srcIdx];
      const avail = src.byteLength - srcOff;
      const take = Math.min(avail, blockLen - dstOff);
      block.set(src.subarray(srcOff, srcOff + take), dstOff);
      dstOff += take;
      srcOff += take;
      if (srcOff >= src.byteLength) {
        srcIdx++;
        srcOff = 0;
      }
    }
    out.push(block);
    remaining -= blockLen;
  }

  return out;
}

export class GeminiProxyDO extends DurableObject<WorkerEnv> {
  private readonly assetCache = new Map<string, CachedAsset>();
  private assetCacheBytes = 0;

  private readonly resultCache = new Map<string, CachedResult>();
  private resultCacheBytes = 0;

  private schemaReady = false;

  private getBaseUrl(): string {
    return (this.env.GEMINI_BASE_URL?.trim() || GEMINI_BASE_URL).replace(
      /\/+$/,
      "",
    );
  }

  private getSql(): SqlStorage | null {
    try {
      return this.ctx?.storage?.sql ?? null;
    } catch {
      return null;
    }
  }

  private ensureSchema(): SqlStorage | null {
    const sql = this.getSql();
    if (!sql) return null;
    if (this.schemaReady) return sql;
    sql.exec(`
      CREATE TABLE IF NOT EXISTS asset_meta (
        id TEXT PRIMARY KEY,
        mime_type TEXT NOT NULL,
        b64_len INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS asset_chunks (
        id TEXT NOT NULL,
        idx INTEGER NOT NULL,
        data TEXT NOT NULL,
        PRIMARY KEY (id, idx)
      );
      CREATE TABLE IF NOT EXISTS result_meta (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        total_bytes INTEGER NOT NULL,
        b64_len INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS result_chunks (
        id TEXT NOT NULL,
        idx INTEGER NOT NULL,
        data BLOB NOT NULL,
        PRIMARY KEY (id, idx)
      );
    `);
    this.schemaReady = true;
    return sql;
  }

  private pruneSqlAssets(sql: SqlStorage, now: number): void {
    try {
      sql.exec(
        "DELETE FROM asset_chunks WHERE id IN (SELECT id FROM asset_meta WHERE expires_at <= ?)",
        now,
      );
      sql.exec("DELETE FROM asset_meta WHERE expires_at <= ?", now);
      sql.exec(
        `DELETE FROM asset_chunks WHERE id IN (
          SELECT id FROM asset_meta ORDER BY expires_at DESC LIMIT -1 OFFSET ?
        )`,
        MAX_SQL_ASSETS,
      );
      sql.exec(
        `DELETE FROM asset_meta WHERE id IN (
          SELECT id FROM asset_meta ORDER BY expires_at DESC LIMIT -1 OFFSET ?
        )`,
        MAX_SQL_ASSETS,
      );
    } catch {
      // ignore non-critical prune error
    }
  }

  private saveAssetSql(
    assetId: string,
    mimeType: "image/jpeg" | "image/png",
    base64: string,
    expiresAt: number,
  ): void {
    const sql = this.ensureSchema();
    if (!sql) return;
    try {
      // Write chunks BEFORE meta so an interrupted write never leaves an orphaned meta row
      let idx = 0;
      for (let off = 0; off < base64.length; off += SQL_CHUNK_BYTES) {
        sql.exec(
          "INSERT OR REPLACE INTO asset_chunks (id, idx, data) VALUES (?, ?, ?)",
          assetId,
          idx++,
          base64.slice(off, off + SQL_CHUNK_BYTES),
        );
      }
      sql.exec(
        "INSERT OR REPLACE INTO asset_meta (id, mime_type, b64_len, expires_at) VALUES (?, ?, ?, ?)",
        assetId,
        mimeType,
        base64.length,
        expiresAt,
      );
      this.pruneSqlAssets(sql, Date.now());
    } catch {
      try {
        sql.exec("DELETE FROM asset_chunks WHERE id = ?", assetId);
        sql.exec("DELETE FROM asset_meta WHERE id = ?", assetId);
      } catch {
        // ignore cleanup failure
      }
      // RAM L1 still holds the asset
    }
  }

  private loadAssetSql(assetId: string): CachedAsset | null {
    const sql = this.ensureSchema();
    if (!sql) return null;
    try {
      const metaRows = sql
        .exec<{
          mime_type: string;
          b64_len: number;
          expires_at: number;
        }>(
          "SELECT mime_type, b64_len, expires_at FROM asset_meta WHERE id = ?",
          assetId,
        )
        .toArray();
      if (metaRows.length === 0) return null;
      const meta = metaRows[0];
      const now = Date.now();
      if (meta.expires_at <= now) {
        sql.exec("DELETE FROM asset_chunks WHERE id = ?", assetId);
        sql.exec("DELETE FROM asset_meta WHERE id = ?", assetId);
        return null;
      }

      const chunkRows = sql
        .exec<{ data: string }>(
          "SELECT data FROM asset_chunks WHERE id = ? ORDER BY idx ASC",
          assetId,
        )
        .toArray();
      if (chunkRows.length === 0) return null;

      const base64 = chunkRows.map((r) => r.data).join("");
      if (base64.length !== meta.b64_len) {
        return null;
      }
      const mimeType: "image/jpeg" | "image/png" =
        meta.mime_type === "image/png" ? "image/png" : "image/jpeg";
      const nextExpiry = now + ASSET_TTL_MS;
      sql.exec(
        "UPDATE asset_meta SET expires_at = ? WHERE id = ?",
        nextExpiry,
        assetId,
      );
      return {
        base64,
        mimeType,
        bytes: base64.length,
        expiresAt: nextExpiry,
      };
    } catch {
      return null;
    }
  }

  private pruneSqlResults(sql: SqlStorage, now: number): void {
    try {
      sql.exec(
        "DELETE FROM result_chunks WHERE id IN (SELECT id FROM result_meta WHERE expires_at <= ?)",
        now,
      );
      sql.exec("DELETE FROM result_meta WHERE expires_at <= ?", now);
      sql.exec(
        `DELETE FROM result_chunks WHERE id IN (
          SELECT id FROM result_meta ORDER BY expires_at DESC LIMIT -1 OFFSET ?
        )`,
        MAX_SQL_RESULTS,
      );
      sql.exec(
        `DELETE FROM result_meta WHERE id IN (
          SELECT id FROM result_meta ORDER BY expires_at DESC LIMIT -1 OFFSET ?
        )`,
        MAX_SQL_RESULTS,
      );
    } catch {
      // ignore non-critical prune error
    }
  }

  private saveResultSql(
    resultId: string,
    entry: CachedResult,
    uniformBlocks: Uint8Array[],
  ): void {
    const sql = this.ensureSchema();
    if (!sql) return;
    try {
      // Write all chunk rows BEFORE inserting result_meta so a partial failure never
      // exposes truncated/orphaned results to a cold DO reader.
      for (let i = 0; i < uniformBlocks.length; i++) {
        const block = uniformBlocks[i];
        const ab =
          block.byteOffset === 0 && block.byteLength === block.buffer.byteLength
            ? block.buffer
            : block.slice().buffer;
        sql.exec(
          "INSERT OR REPLACE INTO result_chunks (id, idx, data) VALUES (?, ?, ?)",
          resultId,
          i,
          ab,
        );
      }
      sql.exec(
        "INSERT OR REPLACE INTO result_meta (id, kind, mime_type, total_bytes, b64_len, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
        resultId,
        entry.kind,
        entry.mimeType,
        entry.totalBytes,
        entry.kind === "base64" ? entry.memBytes : entry.totalBytes,
        entry.expiresAt,
      );
      this.pruneSqlResults(sql, Date.now());
    } catch {
      try {
        sql.exec("DELETE FROM result_chunks WHERE id = ?", resultId);
        sql.exec("DELETE FROM result_meta WHERE id = ?", resultId);
      } catch {
        // ignore cleanup failure
      }
      // RAM L1 still holds the result
    }
  }

  private readResultMetaFromSql(resultId: string): SqlResultMeta | null {
    const sql = this.ensureSchema();
    if (!sql) return null;
    try {
      const metaRows = sql
        .exec<{
          kind: string;
          mime_type: string;
          total_bytes: number;
          b64_len: number;
          expires_at: number;
        }>(
          "SELECT kind, mime_type, total_bytes, b64_len, expires_at FROM result_meta WHERE id = ?",
          resultId,
        )
        .toArray();
      if (metaRows.length === 0) return null;
      const meta = metaRows[0];
      const now = Date.now();
      if (meta.expires_at <= now) {
        sql.exec("DELETE FROM result_chunks WHERE id = ?", resultId);
        sql.exec("DELETE FROM result_meta WHERE id = ?", resultId);
        return null;
      }

      sql.exec(
        "UPDATE result_meta SET expires_at = ? WHERE id = ?",
        now + RESULT_TTL_MS,
        resultId,
      );

      return {
        kind: meta.kind === "binary" ? "binary" : "base64",
        mimeType: meta.mime_type,
        totalBytes: meta.total_bytes,
        b64Len: meta.b64_len,
      };
    } catch {
      return null;
    }
  }

  private readResultDataFromSql(
    resultId: string,
    meta: SqlResultMeta,
    range: { start: number; end: number } | null,
  ): { slice?: Uint8Array; allChunks?: Uint8Array[] } | null {
    const sql = this.ensureSchema();
    if (!sql) return null;
    try {
      if (!range) {
        const rows = sql
          .exec<{ data: ArrayBuffer }>(
            "SELECT data FROM result_chunks WHERE id = ? ORDER BY idx ASC",
            resultId,
          )
          .toArray();
        const allChunks = rows.map((r) => new Uint8Array(r.data));
        let storedBytes = 0;
        for (const c of allChunks) storedBytes += c.byteLength;
        const expectedStored =
          meta.kind === "binary" ? meta.totalBytes : meta.b64Len;
        if (storedBytes !== expectedStored) {
          return null;
        }
        return { allChunks };
      }

      const expectedOutLen = range.end - range.start + 1;

      if (meta.kind === "binary") {
        const firstIdx = Math.floor(range.start / SQL_CHUNK_BYTES);
        const lastIdx = Math.floor(range.end / SQL_CHUNK_BYTES);
        const rows = sql
          .exec<{ idx: number; data: ArrayBuffer }>(
            "SELECT idx, data FROM result_chunks WHERE id = ? AND idx BETWEEN ? AND ? ORDER BY idx ASC",
            resultId,
            firstIdx,
            lastIdx,
          )
          .toArray();
        if (rows.length !== lastIdx - firstIdx + 1) return null;

        const out = new Uint8Array(expectedOutLen);
        let dstOff = 0;
        for (const r of rows) {
          const chunk = new Uint8Array(r.data);
          const chunkBase = r.idx * SQL_CHUNK_BYTES;
          const from = Math.max(0, range.start - chunkBase);
          const to = Math.min(chunk.byteLength, range.end - chunkBase + 1);
          if (to > from) {
            out.set(chunk.subarray(from, to), dstOff);
            dstOff += to - from;
          }
        }
        if (dstOff !== expectedOutLen) return null;
        return { slice: out };
      }

      // kind === "base64": fetch ONLY the 1-2 SQLite rows covering the requested Base64 quartets!
      const qStart = Math.floor(range.start / 3);
      const qEnd = Math.floor(range.end / 3);
      const b64Start = qStart * 4;
      const b64EndExcl = Math.min(meta.b64Len, (qEnd + 1) * 4);
      const firstIdx = Math.floor(b64Start / SQL_CHUNK_BYTES);
      const lastIdx = Math.floor(Math.max(0, b64EndExcl - 1) / SQL_CHUNK_BYTES);

      const rows = sql
        .exec<{ idx: number; data: ArrayBuffer }>(
          "SELECT idx, data FROM result_chunks WHERE id = ? AND idx BETWEEN ? AND ? ORDER BY idx ASC",
          resultId,
          firstIdx,
          lastIdx,
        )
        .toArray();
      if (rows.length !== lastIdx - firstIdx + 1) return null;

      // Extract exact contiguous Base64 slice [b64Start, b64EndExcl)
      const sliceLen = b64EndExcl - b64Start;
      const b64Slice = new Uint8Array(sliceLen);
      let dstOff = 0;
      for (const r of rows) {
        const chunk = new Uint8Array(r.data);
        const chunkBase = r.idx * SQL_CHUNK_BYTES;
        const from = Math.max(0, b64Start - chunkBase);
        const to = Math.min(chunk.byteLength, b64EndExcl - chunkBase);
        if (to > from) {
          b64Slice.set(chunk.subarray(from, to), dstOff);
          dstOff += to - from;
        }
      }
      if (dstOff !== sliceLen) return null;

      const localStart = range.start - qStart * 3;
      const localEnd = localStart + (range.end - range.start);
      const decoded = decodeBase64Range([b64Slice], localStart, localEnd);
      if (decoded.byteLength !== expectedOutLen) return null;
      return { slice: decoded };
    } catch {
      return null;
    }
  }

  private pruneAssets(now = Date.now()): void {
    for (const [id, entry] of this.assetCache) {
      if (entry.expiresAt <= now) {
        this.assetCache.delete(id);
        this.assetCacheBytes = Math.max(0, this.assetCacheBytes - entry.bytes);
      }
    }
    while (
      this.assetCacheBytes > MAX_ASSET_CACHE_BYTES &&
      this.assetCache.size > 1
    ) {
      const oldest = this.assetCache.keys().next().value;
      if (!oldest) break;
      const entry = this.assetCache.get(oldest);
      this.assetCache.delete(oldest);
      if (entry) {
        this.assetCacheBytes = Math.max(0, this.assetCacheBytes - entry.bytes);
      }
    }
  }

  private getCachedAsset(assetId: string): CachedAsset | null {
    const entry = this.assetCache.get(assetId);
    if (entry) {
      if (entry.expiresAt <= Date.now()) {
        this.assetCache.delete(assetId);
        this.assetCacheBytes = Math.max(0, this.assetCacheBytes - entry.bytes);
      } else {
        entry.expiresAt = Date.now() + ASSET_TTL_MS;
        this.assetCache.delete(assetId);
        this.assetCache.set(assetId, entry);
        return entry;
      }
    }

    // L2 persistent DO SQLite fallback (survives DO evictions/hibernations!)
    const fromSql = this.loadAssetSql(assetId);
    if (fromSql) {
      this.assetCache.set(assetId, fromSql);
      this.assetCacheBytes += fromSql.bytes;
      this.pruneAssets();
    }
    return fromSql;
  }

  private pruneResults(now = Date.now()): void {
    for (const [id, entry] of this.resultCache) {
      if (entry.expiresAt <= now) {
        this.resultCache.delete(id);
        this.resultCacheBytes = Math.max(
          0,
          this.resultCacheBytes - entry.memBytes,
        );
      }
    }
    while (
      this.resultCacheBytes > MAX_RESULT_CACHE_BYTES &&
      this.resultCache.size > 1
    ) {
      const oldest = this.resultCache.keys().next().value;
      if (!oldest) break;
      const entry = this.resultCache.get(oldest);
      this.resultCache.delete(oldest);
      if (entry) {
        this.resultCacheBytes = Math.max(
          0,
          this.resultCacheBytes - entry.memBytes,
        );
      }
    }
  }

  private async storeBinaryResult(
    payload: BinaryResultStorePayload,
  ): Promise<StoredBinaryResultHandle> {
    const now = Date.now();
    this.pruneResults(now);

    if (payload.tier === "1K") {
      // 1K proof (~612 KB raw JPEG): decode (~1ms CPU) and optimize via Cloudflare Images RPC (0ms Worker CPU)
      // down to ~39-85 KB crisp mobile preview JPEG, returned Base64-encoded directly on the already-open SSE socket!
      // Eliminates the 2nd TCP connection / TLS handshake and DO-eviction risk completely for 1K proofs.
      const rawBinary = decodeBase64Chunks(payload.base64Chunks);

      if (this.env.IMAGES && rawBinary.byteLength > 0) {
        let imagesTimer: ReturnType<typeof setTimeout> | null = null;
        try {
          const imagesWork = (async () => {
            const transformed = await this.env.IMAGES!.input(
              bytesToReadableStream(rawBinary),
            )
              .transform({
                width: PROOF_1K_MAX_EDGE,
                height: PROOF_1K_MAX_EDGE,
                fit: "scale-down",
              })
              .output({
                format: "image/jpeg",
                quality: PROOF_1K_QUALITY,
              });
            return stripDataUrlPrefix(
              await new Response(
                transformed.image({ encoding: "base64" }),
              ).text(),
            );
          })();
          const timeoutWork = new Promise<null>((resolve) => {
            imagesTimer = setTimeout(
              () => resolve(null),
              IMAGES_TRANSFORM_TIMEOUT_MS,
            );
          });
          const b64Text = await Promise.race([imagesWork, timeoutWork]);
          if (b64Text && b64Text.length > 0) {
            const approxBytes = Math.floor((b64Text.length * 3) / 4);
            if (approxBytes < rawBinary.byteLength) {
              return {
                inlineBase64: b64Text,
                mimeType: "image/jpeg",
                bytes: approxBytes,
                optimized: true,
              };
            }
          }
        } catch {
          // Graceful fallback to persistent binary result download below
        } finally {
          if (imagesTimer !== null) {
            clearTimeout(imagesTimer);
          }
        }
      }

      const resultId = crypto.randomUUID();
      const entry: CachedResult = {
        kind: "binary",
        bytes: rawBinary,
        mimeType: payload.mimeType || "image/jpeg",
        totalBytes: rawBinary.byteLength,
        memBytes: rawBinary.byteLength,
        expiresAt: now + RESULT_TTL_MS,
      };
      this.resultCache.set(resultId, entry);
      this.resultCacheBytes += entry.memBytes;
      this.pruneResults(now);
      this.saveResultSql(
        resultId,
        entry,
        rechunkUniform([rawBinary], SQL_CHUNK_BYTES),
      );

      return {
        resultId,
        mimeType: entry.mimeType,
        bytes: rawBinary.byteLength,
        optimized: false,
      };
    }

    // 2K / 4K master prints: store stripped Base64 chunks with ZERO recompression & ZERO decode CPU here.
    // Persisted in both RAM L1 and DO SQLite L2 (uniform 512 KB blocks) so GET /result/:id Range requests
    // survive DO evictions and stay < 1.1 ms CPU per 512 KB chunk!
    const resultId = crypto.randomUUID();
    const uniformBlocks = rechunkUniform(payload.base64Chunks, SQL_CHUNK_BYTES);
    const entry: CachedResult = {
      kind: "base64",
      chunks: uniformBlocks,
      mimeType: payload.mimeType || "image/jpeg",
      totalBytes: payload.decodedBytes,
      memBytes: payload.base64Length,
      expiresAt: now + RESULT_TTL_MS,
    };
    this.resultCache.set(resultId, entry);
    this.resultCacheBytes += entry.memBytes;
    this.pruneResults(now);
    this.saveResultSql(resultId, entry, uniformBlocks);

    return {
      resultId,
      mimeType: entry.mimeType,
      bytes: entry.totalBytes,
      optimized: false,
    };
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname.startsWith("/result/")) {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return errorResponse("METHOD_NOT_ALLOWED", 405);
      }
      const resultId = decodeURIComponent(url.pathname.slice("/result/".length));
      return this.handleGetResult(request, resultId);
    }

    if (request.method !== "POST") {
      return errorResponse("METHOD_NOT_ALLOWED", 405);
    }

    if (url.pathname === "/asset") {
      return this.handleUploadAsset(request);
    }

    if (!this.env.GEMINI_API_KEY) {
      return errorResponse("MISSING_GEMINI_API_KEY", 500);
    }

    if (url.pathname === "/plan") {
      return this.handlePlan(request);
    }
    if (url.pathname === "/render") {
      return this.handleRender(request);
    }

    return errorResponse("NOT_FOUND", 404);
  }

  private async handleUploadAsset(request: Request): Promise<Response> {
    const contentType = (request.headers.get("Content-Type") || "").toLowerCase();
    let mimeType: "image/jpeg" | "image/png" = "image/jpeg";
    let base64 = "";

    if (contentType.includes("application/json")) {
      let body: { base64?: unknown; mimeType?: unknown };
      try {
        body = (await request.json()) as {
          base64?: unknown;
          mimeType?: unknown;
        };
      } catch {
        return errorResponse("INVALID_JSON", 400);
      }
      if (body.mimeType !== "image/jpeg" && body.mimeType !== "image/png") {
        return errorResponse("INVALID_ASSET_MIME", 400);
      }
      if (typeof body.base64 !== "string" || !body.base64.trim()) {
        return errorResponse("INVALID_ASSET_DATA", 400);
      }
      mimeType = body.mimeType;
      base64 = stripDataUrlPrefix(body.base64);
    } else {
      // Fast raw text/plain Base64 upload — zero JSON.parse CPU!
      const headerMime = (
        request.headers.get("X-Asset-Mime") || "image/jpeg"
      ).trim();
      if (headerMime !== "image/jpeg" && headerMime !== "image/png") {
        return errorResponse("INVALID_ASSET_MIME", 400);
      }
      mimeType = headerMime;
      const rawText = await request.text();
      base64 = stripDataUrlPrefix(rawText);
    }

    if (!base64 || base64.length > MAX_SINGLE_ASSET_B64_LEN) {
      return errorResponse("INVALID_ASSET_DATA", 400);
    }

    const now = Date.now();
    this.pruneAssets(now);

    const assetId = crypto.randomUUID();
    const bytes = base64.length;
    const expiresAt = now + ASSET_TTL_MS;
    this.assetCache.set(assetId, {
      base64,
      mimeType,
      bytes,
      expiresAt,
    });
    this.assetCacheBytes += bytes;
    this.pruneAssets(now);
    this.saveAssetSql(assetId, mimeType, base64, expiresAt);

    const res: AssetUploadResponse = {
      ok: true,
      assetId,
      mimeType,
      bytes: Math.floor((bytes * 3) / 4),
    };
    return jsonResponse(res, 200);
  }

  private handleGetResult(request: Request, resultId: string): Response {
    if (!resultId) {
      return errorResponse("RESULT_NOT_FOUND", 404);
    }
    const entry = this.resultCache.get(resultId);
    const rangeHeader = request.headers.get("Range");

    if (entry && entry.expiresAt > Date.now()) {
      entry.expiresAt = Date.now() + RESULT_TTL_MS;

      if (rangeHeader) {
        const parsed = parseSingleByteRange(rangeHeader, entry.totalBytes);
        if (parsed === "invalid") {
          return new Response(null, {
            status: 416,
            headers: {
              "Content-Range": `bytes */${entry.totalBytes}`,
              "Accept-Ranges": "bytes",
              "Cache-Control": "no-store",
            },
          });
        }

        const { start, end } = parsed;
        const chunkLen = end - start + 1;
        const headers = new Headers({
          "Content-Type": entry.mimeType,
          "Content-Length": String(chunkLen),
          "Content-Range": `bytes ${start}-${end}/${entry.totalBytes}`,
          "Accept-Ranges": "bytes",
          "Cache-Control": "private, max-age=180",
        });

        if (request.method === "HEAD") {
          return new Response(null, { status: 206, headers });
        }

        const slice =
          entry.kind === "binary"
            ? entry.bytes.subarray(start, end + 1)
            : decodeBase64Range(entry.chunks, start, end);

        return new Response(slice, { status: 206, headers });
      }

      const headers = new Headers({
        "Content-Type": entry.mimeType,
        "Content-Length": String(entry.totalBytes),
        "Accept-Ranges": "bytes",
        "Cache-Control": "private, max-age=180",
      });

      if (request.method === "HEAD") {
        return new Response(null, { status: 200, headers });
      }

      if (entry.kind === "binary") {
        return new Response(entry.bytes, { status: 200, headers });
      }

      if (entry.totalBytes <= 2_800_000) {
        const full = decodeBase64Range(entry.chunks, 0, entry.totalBytes - 1);
        return new Response(full, { status: 200, headers });
      }

      const CHUNK_STEP = 256 * 1024;
      let cursor = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (cursor >= entry.totalBytes) {
            controller.close();
            return;
          }
          const end = Math.min(entry.totalBytes - 1, cursor + CHUNK_STEP - 1);
          const part = decodeBase64Range(entry.chunks, cursor, end);
          cursor = end + 1;
          controller.enqueue(part);
        },
      });
      return new Response(stream, { status: 200, headers });
    }

    if (entry) {
      this.resultCache.delete(resultId);
      this.resultCacheBytes = Math.max(
        0,
        this.resultCacheBytes - entry.memBytes,
      );
    }

    // L2 persistent DO SQLite fallback (handles cold DO eviction with single meta + single chunk read!)
    const sqlMeta = this.readResultMetaFromSql(resultId);
    if (!sqlMeta) {
      return errorResponse("RESULT_NOT_FOUND", 404);
    }

    if (rangeHeader) {
      const parsed = parseSingleByteRange(rangeHeader, sqlMeta.totalBytes);
      if (parsed === "invalid") {
        return new Response(null, {
          status: 416,
          headers: {
            "Content-Range": `bytes */${sqlMeta.totalBytes}`,
            "Accept-Ranges": "bytes",
            "Cache-Control": "no-store",
          },
        });
      }
      const { start, end } = parsed;
      const chunkLen = end - start + 1;
      const headers = new Headers({
        "Content-Type": sqlMeta.mimeType,
        "Content-Length": String(chunkLen),
        "Content-Range": `bytes ${start}-${end}/${sqlMeta.totalBytes}`,
        "Accept-Ranges": "bytes",
        "Cache-Control": "private, max-age=180",
      });
      if (request.method === "HEAD") {
        return new Response(null, { status: 206, headers });
      }
      const sqlRange = this.readResultDataFromSql(resultId, sqlMeta, {
        start,
        end,
      });
      if (!sqlRange?.slice) {
        return errorResponse("RESULT_NOT_FOUND", 404);
      }
      return new Response(sqlRange.slice, { status: 206, headers });
    }

    const headers = new Headers({
      "Content-Type": sqlMeta.mimeType,
      "Content-Length": String(sqlMeta.totalBytes),
      "Accept-Ranges": "bytes",
      "Cache-Control": "private, max-age=180",
    });
    if (request.method === "HEAD") {
      return new Response(null, { status: 200, headers });
    }

    const sqlFull = this.readResultDataFromSql(resultId, sqlMeta, null);
    if (!sqlFull?.allChunks) {
      return errorResponse("RESULT_NOT_FOUND", 404);
    }
    const chunks = sqlFull.allChunks;
    if (sqlMeta.kind === "binary") {
      const merged = new Uint8Array(sqlMeta.totalBytes);
      let off = 0;
      for (const c of chunks) {
        merged.set(c, off);
        off += c.byteLength;
      }
      return new Response(merged, { status: 200, headers });
    }

    if (sqlMeta.totalBytes <= 2_800_000) {
      const full = decodeBase64Range(chunks, 0, sqlMeta.totalBytes - 1);
      return new Response(full, { status: 200, headers });
    }

    const CHUNK_STEP = 256 * 1024;
    let cursor = 0;
    const total = sqlMeta.totalBytes;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (cursor >= total) {
          controller.close();
          return;
        }
        const end = Math.min(total - 1, cursor + CHUNK_STEP - 1);
        const part = decodeBase64Range(chunks, cursor, end);
        cursor = end + 1;
        controller.enqueue(part);
      },
    });
    return new Response(stream, { status: 200, headers });
  }

  private async handlePlan(request: Request): Promise<Response> {
    let body: PlanRequest;
    try {
      body = (await request.json()) as PlanRequest;
    } catch {
      return errorResponse("INVALID_JSON", 400);
    }

    if (
      !body ||
      !VALID_MODES.has(body.mode) ||
      !VALID_ASPECT_RATIOS.has(body.aspectRatio) ||
      (body.image1MimeType !== "image/jpeg" &&
        body.image1MimeType !== "image/png")
    ) {
      return errorResponse("INVALID_PLAN_REQUEST", 400);
    }

    let image1Base64 =
      typeof body.image1PreviewBase64 === "string"
        ? body.image1PreviewBase64.trim()
        : "";
    if (!image1Base64 && typeof body.image1AssetId === "string") {
      const cached = this.getCachedAsset(body.image1AssetId);
      if (!cached) {
        return errorResponse("ASSET_NOT_FOUND", 404);
      }
      image1Base64 = cached.base64;
      body.image1MimeType = cached.mimeType;
    }
    if (!image1Base64) {
      return errorResponse("INVALID_PLAN_REQUEST", 400);
    }
    body.image1PreviewBase64 = image1Base64;

    if (!body.image2PreviewBase64 && typeof body.image2AssetId === "string") {
      const cached2 = this.getCachedAsset(body.image2AssetId);
      if (!cached2) {
        return errorResponse("ASSET_NOT_FOUND", 404);
      }
      body.image2PreviewBase64 = cached2.base64;
      body.image2MimeType = cached2.mimeType;
    }

    if (body.mode === "refine" && !body.baseProposal) {
      return errorResponse("MISSING_BASE_PROPOSAL", 400);
    }
    if (body.mode === "surgical" && !body.surgicalInstruction?.trim()) {
      return errorResponse("MISSING_SURGICAL_INSTRUCTION", 400);
    }
    if (body.mode === "recipe") {
      if (body.recipe === undefined || body.recipe === null) {
        return errorResponse("MISSING_RECIPE", 400);
      }
      if (!isValidPlanRecipe(body.recipe)) {
        return errorResponse("INVALID_RECIPE_DATA", 400);
      }
    }

    let seeds: SampledSeed[] = [];
    if (body.mode === "balanced" || body.mode === "wild") {
      const sampled = sampleSeeds({
        count: 3,
        mode: body.mode,
        scope: body.scope,
        exclude: body.excludedGeneIds,
      });
      seeds = sampled.seeds;
    }

    const flashPayload = buildFlashPlanRequest(body, seeds);
    const baseUrl = this.getBaseUrl();

    if (wantsSseStream(request)) {
      return createPlanSseResponse({
        body,
        seeds,
        flashPayload,
        baseUrl,
        apiKey: this.env.GEMINI_API_KEY,
        signal: request.signal,
      });
    }

    const upstreamUrl = `${baseUrl}/${FLASH_PLAN_MODEL}:generateContent`;

    let upstream: Response;
    try {
      upstream = await fetch(upstreamUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": this.env.GEMINI_API_KEY,
        },
        body: JSON.stringify(flashPayload),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Upstream fetch failed";
      return errorResponse(msg, 502);
    }

    if (!upstream.ok) {
      const errMsg = await readUpstreamErrorText(upstream);
      return errorResponse(
        errMsg,
        upstream.status === 401 ? 502 : upstream.status,
        upstream.status,
      );
    }

    let flashJson: unknown;
    try {
      flashJson = await upstream.json();
    } catch {
      return errorResponse("INVALID_UPSTREAM_JSON", 502);
    }
    const textPart = extractFlashJsonText(flashJson);
    const proposals = finalizePlanProposals(body, textPart, seeds);

    const response: PlanResponse = {
      ok: true,
      mode: body.mode,
      proposals,
    };
    return jsonResponse(response, 200);
  }

  private async handleRender(request: Request): Promise<Response> {
    let body: RenderRequest;
    try {
      body = (await request.json()) as RenderRequest;
    } catch {
      return errorResponse("INVALID_JSON", 400);
    }

    if (
      !body ||
      typeof body.compiledPrompt !== "string" ||
      !body.compiledPrompt.trim() ||
      !VALID_ASPECT_RATIOS.has(body.aspectRatio) ||
      !VALID_TIERS.has(body.tier) ||
      (body.image1MimeType !== "image/jpeg" &&
        body.image1MimeType !== "image/png")
    ) {
      return errorResponse("INVALID_RENDER_REQUEST", 400);
    }

    let image1Base64 =
      typeof body.image1Base64 === "string" ? body.image1Base64.trim() : "";
    let image1Mime = body.image1MimeType;
    if (!image1Base64 && typeof body.image1AssetId === "string") {
      const cached = this.getCachedAsset(body.image1AssetId);
      if (!cached) {
        return errorResponse("ASSET_NOT_FOUND", 404);
      }
      image1Base64 = cached.base64;
      image1Mime = cached.mimeType;
    }
    if (!image1Base64) {
      return errorResponse("INVALID_RENDER_REQUEST", 400);
    }

    let image2Base64 =
      typeof body.image2Base64 === "string" ? body.image2Base64.trim() : "";
    let image2Mime = body.image2MimeType ?? "image/jpeg";
    if (!image2Base64 && typeof body.image2AssetId === "string") {
      const cached2 = this.getCachedAsset(body.image2AssetId);
      if (!cached2) {
        return errorResponse("ASSET_NOT_FOUND", 404);
      }
      image2Base64 = cached2.base64;
      image2Mime = cached2.mimeType;
    }

    const primaryModel = PRIMARY_RENDER_MODEL;
    const fallbackModel =
      body.tier === "1K" ? FALLBACK_1K_MODEL : FALLBACK_MASTER_MODEL;
    const promptText = sanitizeCompiledPrompt(body.compiledPrompt);

    const parts: Array<Record<string, unknown>> = [
      { text: promptText },
      {
        inlineData: {
          mimeType: image1Mime,
          data: stripDataUrlPrefix(image1Base64),
        },
      },
    ];

    if (image2Base64) {
      parts.push({
        inlineData: {
          mimeType: image2Mime,
          data: stripDataUrlPrefix(image2Base64),
        },
      });
    }

    const geminiBody = {
      contents: [
        {
          role: "user",
          parts,
        },
      ],
      generationConfig: {
        responseModalities: ["IMAGE"],
        imageConfig: {
          aspectRatio: body.aspectRatio,
          imageSize: body.tier,
        },
      },
    };

    const attempt =
      typeof body.attempt === "number" &&
      Number.isFinite(body.attempt) &&
      body.attempt >= 1
        ? Math.round(body.attempt)
        : 1;

    const baseUrl = this.getBaseUrl();
    const url = new URL(request.url);
    const delivery: RenderDeliveryMode =
      body.delivery === "binary_result" ||
      url.searchParams.get("delivery") === "binary_result"
        ? "binary_result"
        : "inline_sse";

    if (wantsSseStream(request)) {
      return createRenderSseResponse({
        model: primaryModel,
        fallbackModel,
        tier: body.tier,
        aspectRatio: body.aspectRatio,
        geminiBody,
        attempt,
        baseUrl,
        apiKey: this.env.GEMINI_API_KEY,
        signal: request.signal,
        delivery,
        onStoreBinaryResult:
          delivery === "binary_result"
            ? (payload) => this.storeBinaryResult(payload)
            : undefined,
      });
    }

    const callUpstreamJson = (targetModel: string) =>
      fetch(`${baseUrl}/${targetModel}:generateContent`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": this.env.GEMINI_API_KEY,
        },
        body: JSON.stringify(geminiBody),
      });

    let activeModel = primaryModel;
    let fallbackFrom: string | undefined;
    let upstream: Response;
    try {
      upstream = await callUpstreamJson(activeModel);
      if (
        !upstream.ok &&
        (upstream.status === 503 || upstream.status === 429) &&
        fallbackModel !== activeModel
      ) {
        await upstream.body?.cancel().catch(() => {});
        fallbackFrom = activeModel;
        activeModel = fallbackModel;
        upstream = await callUpstreamJson(activeModel);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Upstream fetch failed";
      return errorResponse(msg, 502);
    }

    if (!upstream.ok) {
      const errMsg = await readUpstreamErrorText(upstream);
      return errorResponse(
        errMsg,
        upstream.status === 401 ? 502 : upstream.status,
        upstream.status,
      );
    }

    // Zero-copy ReadableStream passthrough — NEVER buffer/parse 15-25 MB 4K payloads in Worker/DO
    const headers = new Headers();
    headers.set(
      "Content-Type",
      upstream.headers.get("Content-Type") || "application/json; charset=utf-8",
    );
    headers.set("Cache-Control", "no-store");
    headers.set("X-Render-Model", activeModel);
    if (fallbackFrom) {
      headers.set("X-Render-Fallback-From", fallbackFrom);
    }
    headers.set("X-Render-Tier", body.tier);
    headers.set("X-Render-Aspect", body.aspectRatio);

    return new Response(upstream.body, {
      status: upstream.status,
      headers,
    });
  }
}
