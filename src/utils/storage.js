import { Client } from "minio";
import { randomUUID } from "crypto";
import path from "path";
import fs from "fs";

// ---- config (all injected by docker-compose) ----
const INTERNAL_ENDPOINT = process.env.MINIO_ENDPOINT || "minio"; // app <-> minio over the docker network
const INTERNAL_PORT = parseInt(process.env.MINIO_PORT || "9000", 10);
const PUBLIC_ENDPOINT = process.env.MINIO_PUBLIC_ENDPOINT || "localhost"; // host the BROWSER can reach
const PUBLIC_PORT = parseInt(process.env.MINIO_PUBLIC_PORT || "9000", 10);
const USE_SSL = process.env.MINIO_USE_SSL === "true";
const ACCESS_KEY = process.env.MINIO_ACCESS_KEY || "minioadmin";
const SECRET_KEY = process.env.MINIO_SECRET_KEY || "minioadmin";

// Buckets with different policies:
//  - PUBLIC_BUCKET  ("videos")  -> public-read; served via the Nginx CDN cache as stable URLs
//  - PRIVATE_BUCKET ("members") -> private; HLS goes through membership-checked API routes
//  - STAGING_BUCKET ("video-uploads") -> private originals waiting for transcoding
export const PUBLIC_BUCKET = process.env.MINIO_BUCKET || "videos";
export const PRIVATE_BUCKET = process.env.MINIO_PRIVATE_BUCKET || "members";
export const STAGING_BUCKET = process.env.MINIO_STAGING_BUCKET || "video-uploads";

// base URL the browser uses for public media. Points at NGINX (not MinIO) so the
// files are cached at the edge. e.g. http://localhost:8080/media/<key>
const MEDIA_BASE = (process.env.MEDIA_BASE_URL || "http://localhost:8080").replace(/\/+$/, "");

// the client the APP uses to upload/delete (talks to "minio:9000" inside Docker)
export const minio = new Client({
  endPoint: INTERNAL_ENDPOINT,
  port: INTERNAL_PORT,
  useSSL: USE_SSL,
  accessKey: ACCESS_KEY,
  secretKey: SECRET_KEY,
});

// a SECOND client used ONLY to mint presigned URLs with a browser-reachable host
// (the browser is not inside the Docker network, so it can't resolve "minio").
// region is set so presignedGetObject signs locally instead of trying to reach the
// endpoint for a region lookup (which would ECONNREFUSED on localhost inside the container).
const minioPublic = new Client({
  endPoint: PUBLIC_ENDPOINT,
  port: PUBLIC_PORT,
  useSSL: USE_SSL,
  accessKey: ACCESS_KEY,
  secretKey: SECRET_KEY,
  region: "us-east-1",
});

const content_type_for = (ext) => {
  switch (ext.toLowerCase()) {
    case ".mp4": return "video/mp4";
    case ".webm": return "video/webm";
    case ".mov": return "video/quicktime";
    case ".jpg":
    case ".jpeg": return "image/jpeg";
    case ".png": return "image/png";
    case ".webp": return "image/webp";
    case ".gif": return "image/gif";
    default: return "application/octet-stream";
  }
};

// upload a local temp file to MinIO under "<prefix>/<uuid><ext>"; returns the object KEY.
// pass { bucket: PRIVATE_BUCKET } to store a members-only (private) object.
export const upload_to_minio = async (local_file_path, prefix = "misc", { bucket = PUBLIC_BUCKET } = {}) => {
  if (!local_file_path) return null;
  const ext = path.extname(local_file_path);
  const key = `${prefix}/${randomUUID()}${ext}`;

  try {
    await minio.fPutObject(bucket, key, local_file_path, {
      "Content-Type": content_type_for(ext),
    });
  } catch (e) {
    console.error("upload_to_minio failed:", e.message);
    try {
      fs.unlinkSync(local_file_path);
    } catch (cleanupError) {
      console.error("upload temp cleanup failed:", cleanupError.message);
    }
    return null;
  }

  try {
    fs.unlinkSync(local_file_path);
  } catch (cleanupError) {
    console.error("upload temp cleanup failed:", cleanupError.message);
  }

  return key;
};

export const remove_minio_object = async (bucket, key) => {
  if (!bucket || !key) return;
  await minio.removeObject(bucket, key);
};

// the stable, cacheable PUBLIC url for a key (no signing — the bucket is public-read).
// routed through Nginx (MEDIA_BASE) so repeat fetches hit the CDN cache.
export const public_media_url = (key) => {
  if (!key) return key;
  return `${MEDIA_BASE}/media/${key}`;
};

export const public_api_url = (path) =>
  `${MEDIA_BASE}${path.startsWith("/") ? path : `/${path}`}`;

// a time-limited, browser-reachable download URL for a PRIVATE object (default 1h).
export const get_presigned_get_url = async (key, expiry_seconds = 3600, bucket = PRIVATE_BUCKET) => {
  if (!key) return null;
  try {
    return await minioPublic.presignedGetObject(bucket, key, expiry_seconds);
  } catch (e) {
    console.error("get_presigned_get_url failed:", e.message);
    return null;
  }
};

// resolve a stored PUBLIC media value to something the browser can load:
//  - legacy Cloudinary values are already full http(s) URLs -> return as-is
//  - MinIO keys -> a stable public CDN url (NOT presigned; the bucket is public-read)
export const resolve_media_url = (value) => {
  if (!value) return value;
  if (/^https?:\/\//i.test(value)) return value; // legacy Cloudinary URL
  return public_media_url(value);                 // MinIO key -> stable /media/<key>
};

// resolve a legacy/direct PRIVATE (members-only) key to a short-lived presigned URL.
//  - legacy Cloudinary values stay as-is
//  - MinIO keys -> presigned URL from the private bucket
export const resolve_private_url = async (value, expiry_seconds = 3600) => {
  if (!value) return value;
  if (/^https?:\/\//i.test(value)) return value;
  return (await get_presigned_get_url(value, expiry_seconds, PRIVATE_BUCKET)) || null;
};

// delete an object (skips legacy Cloudinary URLs, which MinIO doesn't own).
// also accepts a full /media/<key> public URL and strips it back to the key.
export const delete_from_minio = async (value, bucket = PUBLIC_BUCKET) => {
  if (!value) return;
  let key = value;
  if (/^https?:\/\//i.test(value)) {
    const marker = "/media/";
    const idx = value.indexOf(marker);
    if (idx === -1) return; // a non-MinIO (e.g. Cloudinary) URL -> nothing to delete here
    key = value.slice(idx + marker.length);
  }
  try {
    await minio.removeObject(bucket, key);
  } catch (e) {
    console.error("delete_from_minio failed:", e.message);
  }
};
