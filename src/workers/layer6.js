import { Queue, Worker } from "bullmq";
import nodemailer from "nodemailer";
import mongoose from "mongoose";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import connectDB from "../db/index.js";
import { redis } from "../db/redis.js";
import { Video } from "../models/video.model.js";
import { User } from "../models/user.model.js";
import {
  minio,
  PUBLIC_BUCKET,
  PRIVATE_BUCKET,
  STAGING_BUCKET,
  remove_minio_object,
} from "../utils/storage.js";
import {
  buildMasterPlaylist,
  buildRenditions,
  hlsContentType,
} from "../utils/hls.js";
import {
  flush_views,
  invalidate_video_cache,
} from "../utils/views.js";

const execFileAsync = promisify(execFile);
const VIDEO_QUEUE = "video-processing";
const EMAIL_QUEUE = "video-email";
const role = process.argv[2];

if (!["video", "email", "maintenance"].includes(role)) {
  throw new Error("Worker role must be video, email, or maintenance");
}

function redisConnection(worker = false) {
  const url = new URL(process.env.REDIS_URL || "redis://redis:6379");
  if (!["redis:", "rediss:"].includes(url.protocol)) {
    throw new Error("REDIS_URL must use redis:// or rediss://");
  }

  const database = url.pathname.replace(/^\//, "");
  const connection = {
    host: url.hostname,
    port: Number(url.port || 6379),
    maxRetriesPerRequest: worker ? null : 1,
  };

  if (url.username) connection.username = decodeURIComponent(url.username);
  if (url.password) connection.password = decodeURIComponent(url.password);
  if (database) connection.db = Number(database);
  if (url.protocol === "rediss:") connection.tls = {};
  if (!worker) connection.enableOfflineQueue = false;

  return connection;
}

function logQueueErrors(queue, name) {
  queue.on("error", (error) => {
    console.error(`${name} Redis error:`, error.message);
  });
}

function createTransport() {
  const host = process.env.SMTP_HOST;
  const from = process.env.SMTP_FROM;
  const port = Number(process.env.SMTP_PORT || 587);
  const user = process.env.SMTP_USER;
  const password = process.env.SMTP_PASSWORD;

  if (!host || !from || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("A valid SMTP_HOST, SMTP_PORT, and SMTP_FROM are required");
  }
  if (Boolean(user) !== Boolean(password)) {
    throw new Error("SMTP_USER and SMTP_PASSWORD must both be set or both empty");
  }

  const options = {
    host,
    port,
    secure: process.env.SMTP_SECURE === "true",
  };

  if (user) options.auth = { user, pass: password };
  return nodemailer.createTransport(options);
}

async function probeVideo(sourcePath) {
  const { stdout } = await execFileAsync(
    "ffprobe",
    [
      "-v",
      "error",
      "-protocol_whitelist",
      "file,pipe",
      "-show_entries",
      "format=duration:stream=codec_type,duration,width,height",
      "-of",
      "json",
      sourcePath,
    ],
    { timeout: 60_000, maxBuffer: 1024 * 1024 }
  );

  const result = JSON.parse(stdout);
  const videoStream = result.streams?.find(
    (stream) => stream.codec_type === "video"
  );
  const width = Number(videoStream?.width);
  const height = Number(videoStream?.height);
  const duration = Number(result.format?.duration ?? videoStream?.duration);
  if (
    !videoStream ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width < 2 ||
    height < 2 ||
    !Number.isFinite(duration) ||
    duration <= 0
  ) {
    throw new Error("Uploaded file is not a valid video");
  }
  return {
    duration,
    width,
    height,
    hasAudio: result.streams?.some((stream) => stream.codec_type === "audio"),
  };
}

async function transcodeRendition(sourcePath, rendition, outputDirectory) {
  const playlistPath = path.join(outputDirectory, "playlist.m3u8");
  const segmentPattern = path.join(outputDirectory, "segment-%05d.ts");
  await execFileAsync(
    "ffmpeg",
    [
      "-nostdin",
      "-v",
      "error",
      "-protocol_whitelist",
      "file,pipe",
      "-i",
      sourcePath,
      "-map",
      "0:v:0",
      "-map",
      "0:a:0?",
      "-vf",
      `scale=${rendition.width}:${rendition.height}`,
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-b:v",
      String(rendition.videoBitrate),
      "-maxrate",
      String(Math.ceil(rendition.videoBitrate * 1.07)),
      "-bufsize",
      String(rendition.videoBitrate * 2),
      "-threads",
      "2",
      "-pix_fmt",
      "yuv420p",
      "-sc_threshold",
      "0",
      "-force_key_frames",
      "expr:gte(t,n_forced*6)",
      "-c:a",
      "aac",
      "-b:a",
      "128k",
      "-f",
      "hls",
      "-hls_time",
      "6",
      "-hls_playlist_type",
      "vod",
      "-hls_flags",
      "independent_segments",
      "-hls_segment_filename",
      segmentPattern,
      "-y",
      playlistPath,
    ],
    { timeout: 60 * 60 * 1000, maxBuffer: 1024 * 1024 }
  );
  return playlistPath;
}

async function listFiles(directory, relativeDirectory = "") {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  const files = [];

  for (const entry of entries) {
    const relativePath = path.join(relativeDirectory, entry.name);
    const absolutePath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listFiles(absolutePath, relativePath)));
    } else if (entry.isFile()) {
      files.push({ absolutePath, relativePath });
    }
  }

  return files;
}

async function processVideo(job) {
  const { videoId } = job.data;
  if (!mongoose.Types.ObjectId.isValid(videoId)) {
    throw new Error("Video job has an invalid videoId");
  }

  const token = randomUUID();
  const video = await Video.findOneAndUpdate(
    {
      _id: videoId,
      processing_status: { $in: ["queued", "processing"] },
    },
    {
      $set: {
        processing_status: "processing",
        processing_token: token,
      },
      $unset: { processing_error: "" },
    },
    { new: true }
  ).select("+source_key +processing_token");

  if (!video) return;
  if (!video.source_key) throw new Error(`Video ${videoId} has no source key`);

  const sourceKey = video.source_key;
  const tempDir = await fs.mkdtemp(
    path.join(os.tmpdir(), "videotube-transcode-")
  );
  const sourcePath = path.join(tempDir, "source");
  const outputDirectory = path.join(tempDir, "hls");
  const outputBucket = video.members_only ? PRIVATE_BUCKET : PUBLIC_BUCKET;
  const outputPrefix = `video/${videoId}/${randomUUID()}`;
  const outputKey = `${outputPrefix}/master.m3u8`;
  const uploadedKeys = [];
  let keepOutputs = false;

  try {
    await minio.fGetObject(STAGING_BUCKET, sourceKey, sourcePath);
    const sourceInfo = await probeVideo(sourcePath);
    const renditions = buildRenditions(
      sourceInfo.width,
      sourceInfo.height,
      sourceInfo.hasAudio
    );
    await fs.mkdir(outputDirectory, { recursive: true });

    for (const rendition of renditions) {
      const renditionDirectory = path.join(outputDirectory, rendition.name);
      await fs.mkdir(renditionDirectory, { recursive: true });
      await transcodeRendition(sourcePath, rendition, renditionDirectory);
    }

    await fs.writeFile(
      path.join(outputDirectory, "master.m3u8"),
      buildMasterPlaylist(renditions)
    );

    const outputFiles = await listFiles(outputDirectory);
    for (const file of outputFiles) {
      const objectKey = `${outputPrefix}/${file.relativePath
        .split(path.sep)
        .join("/")}`;
      uploadedKeys.push(objectKey);
      await minio.fPutObject(outputBucket, objectKey, file.absolutePath, {
        "Content-Type": hlsContentType(file.relativePath),
        "Cache-Control": "public, max-age=31536000, immutable",
      });
    }

    let updated;
    try {
      updated = await Video.findOneAndUpdate(
        {
          _id: videoId,
          processing_status: "processing",
          processing_token: token,
        },
        {
          $set: {
            video_file: outputKey,
            streaming_variants: renditions.map(
              ({ name, width, height, bandwidth }) => ({
                name,
                width,
                height,
                bandwidth,
              })
            ),
            duration: sourceInfo.duration,
            processing_status: "ready",
            is_published: true,
            email_status: "queued",
          },
          $unset: {
            processing_token: "",
            processing_error: "",
            source_key: "",
          },
        },
        { new: true }
      );
    } catch (error) {
      // The write may have committed even if Mongo's acknowledgement was lost.
      // Preserve the objects so a ready record never points at deleted HLS files.
      keepOutputs = true;
      throw error;
    }

    if (!updated) {
      console.warn(`Video ${videoId}: processing attempt was superseded`);
      return;
    }

    keepOutputs = true;
    await invalidate_video_cache(videoId);

    try {
      await remove_minio_object(STAGING_BUCKET, sourceKey);
    } catch (error) {
      console.error(`Could not remove source ${sourceKey}:`, error.message);
    }

    console.log(`Video ${videoId} is ready`);
  } finally {
    if (!keepOutputs) {
      for (const key of uploadedKeys) {
        try {
          await remove_minio_object(outputBucket, key);
        } catch (error) {
          console.error(`Could not remove unused output ${key}:`, error.message);
        }
      }
    }

    try {
      await fs.rm(tempDir, { recursive: true, force: true });
    } catch (error) {
      console.error(`Could not remove worker temp directory:`, error.message);
    }
  }
}

async function processEmail(job, transport) {
  const { videoId } = job.data;
  if (!mongoose.Types.ObjectId.isValid(videoId)) {
    throw new Error("Email job has an invalid videoId");
  }

  const token = randomUUID();
  const video = await Video.findOneAndUpdate(
    {
      _id: videoId,
      processing_status: "ready",
      email_status: { $in: ["queued", "sending"] },
    },
    {
      $set: { email_status: "sending", email_token: token },
    },
    { new: true }
  ).select("+email_status +email_token");

  if (!video) return;

  const owner = await User.findById(video.owner).select("email username");
  if (!owner?.email) {
    throw new Error(`Video ${videoId} owner has no email address`);
  }

  await transport.sendMail({
    from: process.env.SMTP_FROM,
    to: owner.email,
    subject: "Your video is ready",
    text: [
      `Hello ${owner.username || "creator"},`,
      "",
      `Your video "${video.title}" has finished processing.`,
      `Video ID: ${videoId}`,
    ].join("\n"),
  });

  const result = await Video.updateOne(
    { _id: videoId, email_status: "sending", email_token: token },
    {
      $set: { email_status: "sent" },
      $unset: { email_token: "" },
    }
  );

  if (result.modifiedCount !== 1) {
    console.warn(`Email for video ${videoId} was accepted, but status changed`);
  } else {
    console.log(`Ready email accepted for video ${videoId}`);
  }
}

function finalAttempt(job) {
  return job.attemptsMade >= (job.opts.attempts || 1);
}

async function markJobFailed(job, error) {
  const reason = String(error?.message || "Job failed").slice(0, 500);
  const { videoId } = job.data;

  if (job.name === "transcode") {
    await Video.updateOne(
      {
        _id: videoId,
        processing_status: { $in: ["queued", "processing"] },
      },
      {
        $set: {
          processing_status: "failed",
          processing_error: reason,
        },
        $unset: { processing_token: "" },
      }
    );
    await invalidate_video_cache(videoId);
  } else if (job.name === "video-ready") {
    await Video.updateOne(
      {
        _id: videoId,
        email_status: { $in: ["queued", "sending"] },
      },
      {
        $set: { email_status: "failed" },
        $unset: { email_token: "" },
      }
    );
  }
}

async function dispatchPending(videoQueue, emailQueue) {
  const cursor = Video.find({
    $or: [
      { processing_status: { $in: ["queued", "processing"] } },
      {
        processing_status: "ready",
        email_status: { $in: ["queued", "sending"] },
      },
    ],
  })
    .select("_id processing_status")
    .select("+email_status")
    .lean()
    .cursor();

  for await (const video of cursor) {
    const videoId = String(video._id);

    if (["queued", "processing"].includes(video.processing_status)) {
      const jobId = `video-${videoId}`;
      const existing = await videoQueue.getJob(jobId);

      if (!existing) {
        await videoQueue.add(
          "transcode",
          { videoId },
          {
            jobId,
            attempts: 3,
            backoff: { type: "exponential", delay: 10_000 },
            removeOnComplete: true,
            removeOnFail: { age: 7 * 24 * 60 * 60, count: 1000 },
          }
        );
      } else if ((await existing.getState()) === "failed") {
        await markJobFailed(existing, new Error(existing.failedReason));
      }
    }

    if (
      video.processing_status === "ready" &&
      ["queued", "sending"].includes(video.email_status)
    ) {
      const jobId = `email-${videoId}`;
      const existing = await emailQueue.getJob(jobId);

      if (!existing) {
        await emailQueue.add(
          "video-ready",
          { videoId },
          {
            jobId,
            attempts: 3,
            backoff: { type: "exponential", delay: 10_000 },
            removeOnComplete: true,
            removeOnFail: { age: 7 * 24 * 60 * 60, count: 1000 },
          }
        );
      } else if ((await existing.getState()) === "failed") {
        await markJobFailed(existing, new Error(existing.failedReason));
      }
    }
  }
}

await connectDB();

let worker;
let videoQueue;
let emailQueue;
let emailTransport;
let dispatchTimer;
let flushTimer;
let dispatchRunning = false;
let flushRunning = false;
let shuttingDown = false;

if (role === "video") {
  worker = new Worker(VIDEO_QUEUE, processVideo, {
    connection: redisConnection(true),
    concurrency: 1,
  });
  logQueueErrors(worker, "Video worker");
  worker.on("failed", (job, error) => {
    console.error(`Video job ${job?.id} failed:`, error.message);
    if (job && finalAttempt(job)) {
      void markJobFailed(job, error).catch((failure) => {
        console.error("Could not save final video failure:", failure);
      });
    }
  });
  console.log("Video worker started");
}

if (role === "email") {
  emailTransport = createTransport();
  await emailTransport.verify();
  worker = new Worker(
    EMAIL_QUEUE,
    (job) => processEmail(job, emailTransport),
    {
      connection: redisConnection(true),
      concurrency: 3,
    }
  );
  logQueueErrors(worker, "Email worker");
  worker.on("failed", (job, error) => {
    console.error(`Email job ${job?.id} failed:`, error.message);
    if (job && finalAttempt(job)) {
      void markJobFailed(job, error).catch((failure) => {
        console.error("Could not save final email failure:", failure);
      });
    }
  });
  console.log("Email worker started");
}

if (role === "maintenance") {
  videoQueue = new Queue(VIDEO_QUEUE, { connection: redisConnection() });
  emailQueue = new Queue(EMAIL_QUEUE, { connection: redisConnection() });
  logQueueErrors(videoQueue, "Video queue");
  logQueueErrors(emailQueue, "Email queue");

  const runDispatch = async () => {
    if (dispatchRunning || shuttingDown) return;
    dispatchRunning = true;
    try {
      await dispatchPending(videoQueue, emailQueue);
    } catch (error) {
      console.error("Dispatch cycle failed:", error);
    } finally {
      dispatchRunning = false;
    }
  };

  const runFlush = async () => {
    if (flushRunning || shuttingDown) return;
    flushRunning = true;
    try {
      await flush_views();
    } catch (error) {
      console.error("View flush failed:", error);
    } finally {
      flushRunning = false;
    }
  };

  await runDispatch();
  dispatchTimer = setInterval(runDispatch, 15_000);
  flushTimer = setInterval(runFlush, 30_000);
  console.log("Maintenance worker started");
}

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}; shutting down ${role}`);

  clearInterval(dispatchTimer);
  clearInterval(flushTimer);

  try {
    if (worker) await worker.close();
    while (dispatchRunning || flushRunning) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (videoQueue) await videoQueue.close();
    if (emailQueue) await emailQueue.close();
    if (emailTransport) emailTransport.close();
    await mongoose.disconnect();
    await redis.quit();
    process.exit(0);
  } catch (error) {
    console.error("Worker shutdown failed:", error);
    process.exit(1);
  }
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
