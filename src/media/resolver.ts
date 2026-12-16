import { findMediaOwnerNodeId } from "../db/comments";
import { registerLocalMediaAsset } from "../db/mutations";
import type { DatabasePort } from "../db/port";
import { getMediaAssetByFilename } from "../db/queries";
import type { MediaAssetRecord } from "../domain/item";
import type { GitHubGateway } from "../github/types";
import { OPFS_MEDIA_DIR, type MediaStore } from "./opfs-store";

const MIME_TO_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/svg+xml": "svg",
};

const EXT_TO_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  svg: "image/svg+xml",
};

export const extensionFromMime = (mimeType: string): string => MIME_TO_EXT[mimeType.toLowerCase().split(";")[0].trim()] || "png";
export const mimeFromFilename = (filename: string): string => EXT_TO_MIME[filename.split(".").pop()?.toLowerCase() || "png"] || "image/png";

export async function computeSha256Prefix(bytes: Uint8Array, length = 12): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", copy);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, length);
}

export function encodeUint8ToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

export async function saveLocalMedia(
  db: DatabasePort,
  store: MediaStore,
  bytes: Uint8Array,
  mimeType: string,
  now = new Date(),
  opts?: { deferUpload?: boolean },
): Promise<MediaAssetRecord> {
  const ext = extensionFromMime(mimeType);
  const assetId = await computeSha256Prefix(bytes, 12);
  const filename = `${assetId}.${ext}`;
  const repoPath = `assets/${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, "0")}/${filename}`;
  await store.write(filename, bytes);
  return registerLocalMediaAsset(
    db,
    {
      assetId,
      filename,
      repoPath,
      mimeType: mimeType || mimeFromFilename(filename),
      byteSize: bytes.byteLength,
      opfsPath: `/${OPFS_MEDIA_DIR}/${filename}`,
    },
    { enqueueUpload: !opts?.deferUpload },
  );
}

export interface MediaUrlResolver {
  resolve(src: string): Promise<string | null>;
  revokeAll(): void;
}

const GITHUB_ASSET_PATH_RE = /github\.com\/[^/]+\/[^/]+\/blob\/[^/]+\/(assets\/[^?#]+)/;
const GITHUB_USER_ATTACHMENT_RE = /^https:\/\/github\.com\/user-attachments\/assets\/([0-9a-f-]{8,})/i;

export function createMediaUrlResolver(db: DatabasePort, store: MediaStore, getClient: () => GitHubGateway | null): MediaUrlResolver {
  const cache = new Map<string, string>();
  const signedCache = new Map<string, { url: string; exp: number }>();
  const inflight = new Map<string, Promise<string | null>>();

  function cacheBlob(src: string, bytes: Uint8Array, mimeType: string): string {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const url = URL.createObjectURL(new Blob([copy], { type: mimeType }));
    cache.set(src, url);
    return url;
  }

  async function resolveInner(src: string): Promise<string | null> {
    if (cache.has(src)) return cache.get(src)!;

    if (src.startsWith("opfs://")) {
      const filename = src.slice("opfs://".length);
      const bytes = await store.read(filename);
      if (!bytes) return null;
      const asset = await getMediaAssetByFilename(db, filename);
      return cacheBlob(src, bytes, asset?.mimeType || mimeFromFilename(filename));
    }

    const ghMatch = src.match(GITHUB_ASSET_PATH_RE);
    if (ghMatch) {
      const repoPath = ghMatch[1];
      const filename = repoPath.split("/").pop() || "";
      const cached = filename ? await store.read(filename) : null;
      if (cached) return cacheBlob(src, cached, mimeFromFilename(filename));

      const client = getClient();
      if (!client) return src;
      try {
        const bytes = await client.downloadRawMediaAsset(repoPath);
        if (filename) await store.write(filename, bytes);
        return cacheBlob(src, bytes, mimeFromFilename(filename));
      } catch {
        return src;
      }
    }

    const uaMatch = src.match(GITHUB_USER_ATTACHMENT_RE);
    if (uaMatch) {
      const uuid = uaMatch[1].toLowerCase();
      const hit = signedCache.get(uuid);
      if (hit && hit.exp > Date.now()) return hit.url;

      const client = getClient();
      if (!client?.fetchNodeBodyHtml) return src;
      try {
        const nodeId = await findMediaOwnerNodeId(db, uuid);
        if (!nodeId) return src;
        const bodyHtml = await client.fetchNodeBodyHtml(nodeId);
        const urlMatch = bodyHtml?.match(new RegExp(`https://private-user-images\\.githubusercontent\\.com/[^"'\\s<>]*${uuid}[^"'\\s<>]*`, "i"));
        if (urlMatch) {
          const signedUrl = urlMatch[0].replace(/&amp;/g, "&");
          signedCache.set(uuid, { url: signedUrl, exp: Date.now() + 240_000 });
          return signedUrl;
        }
      } catch {
        // Fall back to original URL
      }
      return src;
    }

    return src;
  }

  return {
    resolve(src: string): Promise<string | null> {
      const existing = inflight.get(src);
      if (existing) return existing;
      const promise = resolveInner(src).finally(() => inflight.delete(src));
      inflight.set(src, promise);
      return promise;
    },
    revokeAll(): void {
      for (const url of cache.values()) {
        if (url.startsWith("blob:")) URL.revokeObjectURL(url);
      }
      cache.clear();
      signedCache.clear();
    },
  };
}
