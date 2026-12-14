import { redis } from "../db/redis.js";
import { Video } from "../models/video.model.js";

// key shape: video:<id>:views   (holds the views NOT yet flushed to Mongo)
const PREFIX = "video:";
const SUFFIX = ":views";
const view_key = (id) => `${PREFIX}${id}${SUFFIX}`;

// +1 on every view: an in-memory INCR (~microseconds) instead of a Mongo write.
// We never let a view-count failure break the actual request.
export const register_view = async (video_id) => {
  try {
    await redis.incr(view_key(video_id));
  } catch (e) {
    console.error("register_view failed:", e.message);
  }
};

// how many views are buffered in Redis but not yet written to Mongo (for one video)
export const get_pending_views = async (video_id) => {
  try {
    const v = await redis.get(view_key(video_id));
    return v ? parseInt(v, 10) : 0;
  } catch {
    return 0;
  }
};

// batch version for lists (search results): one MGET instead of N round-trips.
// returns a Map of  id(string) -> pending count
export const get_pending_views_map = async (video_ids = []) => {
  const map = new Map();
  if (!video_ids.length) return map;
  try {
    const values = await redis.mget(video_ids.map(view_key));
    video_ids.forEach((id, i) => {
      map.set(String(id), values[i] ? parseInt(values[i], 10) : 0);
    });
  } catch (e) {
    console.error("get_pending_views_map failed:", e.message);
  }
  return map;
};

// ---------- cache-aside for video metadata (Layer 2b) ----------
// key shape: video:<id>:meta   (holds the cached, populated video document as JSON)
const meta_key = (id) => `video:${id}:meta`;
const META_TTL_SECONDS = 60; // passive safety-net expiry

// return the cached video object, or null on a miss (cache errors are treated as a miss)
export const get_cached_video = async (video_id) => {
  try {
    const raw = await redis.get(meta_key(video_id));
    return raw ? JSON.parse(raw) : null;
  } catch (e) {
    console.error("get_cached_video failed:", e.message);
    return null;
  }
};

// store the video object as JSON with a TTL
export const set_cached_video = async (video_id, doc, ttl = META_TTL_SECONDS) => {
  try {
    await redis.set(meta_key(video_id), JSON.stringify(doc), "EX", ttl);
  } catch (e) {
    console.error("set_cached_video failed:", e.message);
  }
};

// active invalidation: delete the cached doc the moment the video changes (like/dislike/edit)
export const invalidate_video_cache = async (video_id) => {
  try {
    await redis.del(meta_key(video_id));
  } catch (e) {
    console.error("invalidate_video_cache failed:", e.message);
  }
};

// move all pending counts from Redis into Mongo, clearing each counter atomically.
export const flush_views = async () => {
  const stream = redis.scanStream({ match: view_key("*"), count: 100 });
  for await (const keys of stream) {
    for (const key of keys) {
      try {
        // GETDEL = read the value AND delete it in ONE atomic step.
        // This is the fix for option-C: any view that arrives during the flush
        // lands on a fresh key starting at 0, so no views are ever lost.
        const count_str = await redis.getdel(key);
        const count = count_str ? parseInt(count_str, 10) : 0;
        if (!count) continue;

        const id = key.slice(PREFIX.length, key.length - SUFFIX.length);
        // Layer 4, Decision 3: views are approximate + loss-tolerant, so override the
        // default w:"majority" with a fast w:1 (only the primary must ack this batch $inc).
        await Video.findByIdAndUpdate(
          id,
          { $inc: { views: count } },
          { writeConcern: { w: 1 } }
        );
      } catch (e) {
        console.error("flush_views failed for", key, e.message);
      }
    }
  }
};

// run flush_views on a timer. One batched write per video per interval,
// instead of one Mongo write per view.
let timer = null;
export const start_view_flusher = (interval_ms = 30000) => {
  if (timer) return;
  timer = setInterval(() => {
    flush_views().catch((e) => console.error("flush cycle error:", e.message));
  }, interval_ms);
  console.log(`view flusher started (every ${interval_ms} ms)`);
};
