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
export const BUCKET = process.env.MINIO_BUCKET || "videos";

// the client the APP uses to upload/delete (talks to "minio:9000" inside Docker)
const minio = new Client({
  endPoint: INTERNAL_ENDPOINT,
  port: INTERNAL_PORT,
  useSSL: USE_SSL,
  accessKey: ACCESS_KEY,
  secretKey: SECRET_KEY,
});

// a SECOND client used ONLY to mint presigned URLs with a browser-reachable host
// (the browser is not inside the Docker network, so it can't resolve "minio").
const minioPublic = new Client({
  endPoint: PUBLIC_ENDPOINT,
  port: PUBLIC_PORT,
  useSSL: USE_SSL,
  accessKey: ACCESS_KEY,
  secretKey: SECRET_KEY,
  region:"us-east-1",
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

// upload a local temp file to MinIO under "<prefix>/<uuid><ext>"; returns the object KEY
export const upload_to_minio = async (local_file_path, prefix = "misc") => {
  if (!local_file_path) return null;
  try {
    const ext = path.extname(local_file_path);
    const key = `${prefix}/${randomUUID()}${ext}`;
    await minio.fPutObject(BUCKET, key, local_file_path, {
      "Content-Type": content_type_for(ext),
    });
    fs.unlinkSync(local_file_path); // drop the temp file after a successful upload
    return key;
  } catch (e) {
    console.error("upload_to_minio failed:", e.message);
    try { fs.unlinkSync(local_file_path); } catch {}
    return null;
  }
};

// a time-limited, browser-reachable download URL for a private object (default 1h)
export const get_presigned_get_url = async (key, expiry_seconds = 3600) => {
  if (!key) return null;
  try {
    return await minioPublic.presignedGetObject(BUCKET, key, expiry_seconds);
  } catch (e) {
    console.error("get_presigned_get_url failed:", e.message);
    return null;
  }
};

// resolve a stored media value to something playable:
//  - legacy Cloudinary values are already full http(s) URLs -> return as-is
//  - MinIO values are bare object keys -> mint a presigned URL
// (this lets old Cloudinary videos keep working while new ones use MinIO)
export const resolve_media_url = async (value) => {
  if (!value) return value;
  if (/^https?:\/\//i.test(value)) return value;
  return (await get_presigned_get_url(value)) || value;
};

// delete an object (skips legacy Cloudinary URLs, which MinIO doesn't own)
export const delete_from_minio = async (key) => {
  if (!key || /^https?:\/\//i.test(key)) return;
  try {
    await minio.removeObject(BUCKET, key);
  } catch (e) {
    console.error("delete_from_minio failed:", e.message);
  }
};
