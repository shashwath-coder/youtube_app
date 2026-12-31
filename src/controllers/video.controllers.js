import { asyncHandler } from "../utils/async_handler.js";
import { ApiError } from "../utils/ApiError.js";
import { ApiResponse } from "../utils/ApiResponse.js";
import { Video } from "../models/video.model.js";
import { minio, upload_to_minio, remove_minio_object, resolve_media_url, resolve_private_url, public_api_url, public_media_url, PUBLIC_BUCKET, PRIVATE_BUCKET, STAGING_BUCKET } from "../utils/storage.js";
import { subscription } from "../models/subscription.model.js";
import mongoose from "mongoose";
import { register_view, get_pending_views, get_pending_views_map, get_cached_video, set_cached_video, invalidate_video_cache } from "../utils/views.js";
import fs from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { hlsContentType } from "../utils/hls.js";

const is_hls_master_key = (value) =>
    typeof value === "string" &&
    !/^https?:\/\//i.test(value) &&
    value.endsWith("/master.m3u8");

const stream_private_hls_object = async (res, key) => {
    const object_stream = await minio.getObject(PRIVATE_BUCKET, key);
    res.set("Content-Type", hlsContentType(key));
    res.set("Cache-Control", "private, no-store");
    await pipeline(object_stream, res);
};

// members-only access = the channel owner, OR a subscriber of that channel.
// (reuses the existing subscribe feature as "membership".)
const can_access_members = async (user, video) => {
    if (!user) return false;
    const owner_id = video.owner?._id || video.owner;
    if (!owner_id) return false;
    if (String(owner_id) === String(user._id)) return true; // the owner always has access
    const sub = await subscription.exists({ subscriber: user._id, channel: owner_id });
    return !!sub;
};

const upload_video = asyncHandler(async (req, res) => {
    const video_path = req.files?.video?.[0].path;
    const thumbnail_path = req.files?.thumbnail?.[0].path;
    let source_key;
    let thumbnail_key;
    let video_record_write_started = false;

    try {
        if (!video_path) {
            throw new ApiError(400, "Video file is required");
        }

        if (!thumbnail_path) {
            throw new ApiError(400, "Thumbnail is required");
        }

        const { title, description } = req.body;

        if (!title?.trim() || !description?.trim()) {
            throw new ApiError(400, "Title and description are required");
        }

        let tags = req.body.tags || [];
        if (typeof tags === "string") {
            tags = tags.split(",").map((tag) => tag.trim()).filter(Boolean);
        }
        if (!Array.isArray(tags)) {
            throw new ApiError(400, "Tags must be a list or comma-separated string");
        }

        const members_only =
            req.body.members_only === "true" || req.body.members_only === true;

        source_key = await upload_to_minio(video_path, "incoming", {
            bucket: STAGING_BUCKET,
        });
        if (!source_key) {
            throw new ApiError(500, "Could not store original video");
        }

        thumbnail_key = await upload_to_minio(thumbnail_path, "thumbnail");
        if (!thumbnail_key) {
            throw new ApiError(500, "Could not store thumbnail");
        }

        video_record_write_started = true;
        const video = await Video.create({
            video_file: null,
            thumbnail: thumbnail_key,
            title: title.trim(),
            description: description.trim(),
            duration: 0,
            owner: req.user._id,
            tags,
            members_only,
            source_key,
            processing_status: "queued",
            email_status: "none",
            is_published: false,
        });
        return res.status(202).json(
            new ApiResponse(
                202,
                {
                    videoId: video._id,
                    processing_status: video.processing_status,
                },
                "Upload accepted. Video processing has been queued."
            )
        );
    } finally {
        for (const local_path of [video_path, thumbnail_path]) {
            if (!local_path) continue;
            try {
                await fs.rm(local_path, { force: true });
            } catch (error) {
                console.error("Could not remove temporary upload:", error.message);
            }
        }

        // A failed Mongo response can be ambiguous: the insert may have committed
        // even if the client did not receive its acknowledgement. Keep the objects
        // once the insert starts so a queued record cannot point to deleted files.
        if (!video_record_write_started) {
            for (const [bucket, key] of [
                [STAGING_BUCKET, source_key],
                [PUBLIC_BUCKET, thumbnail_key],
            ]) {
                if (!key) continue;
                try {
                    await remove_minio_object(bucket, key);
                } catch (error) {
                    console.error("Could not remove orphaned upload:", error.message);
                }
            }
        }
    }
});

// ...existing code...
import { User } from "../models/user.model.js" // <--- added import
// ...existing code...

const get_video = asyncHandler(async (req, res) => {
    const { id } = req.params;

    // Validate id (previous code didn't guard early enough)
    if (!mongoose.Types.ObjectId.isValid(id)) {
        throw new ApiError(400, "Invalid video ID");
    }

    // ---- cache-aside read of the (stable) video metadata ----
    let video = await get_cached_video(id); // 1) try Redis first
    let cache_miss = false;
    if (!video) {
        cache_miss = true;
        // 2) cache MISS -> read Mongo (with the owner join)
        const doc = await Video.findById(id)
            .populate("owner", "username full_name avatar");
        if (!doc) {
            throw new ApiError(404, "Video not found");
        }
        // 3) populate the cache for the next readers (TTL-bounded)
        video = doc.toObject();
    }

    if (video.processing_status && video.processing_status !== "ready") {
        throw new ApiError(409, "Video is not ready for playback");
    }
    if (cache_miss) {
        await set_cached_video(id, video);
    }

    // Count only requests for videos that are ready to play.
    await register_view(id);

    // Ownership check: compare as strings, because a cached owner._id is a plain
    // string (from JSON), not a mongoose ObjectId, so .equals() wouldn't exist.
    const is_owner =
        req.user && video.owner && video.owner._id
            ? String(video.owner._id) === String(req.user._id)
            : false;

    // If authenticated viewer is NOT the owner, add video to their watch_history:
    // - remove any existing reference (avoid duplicates)
    // - push to front ($position:0)
    // - cap to 100 entries ($slice)
    // (previously watch_history wasn't updated when non-owner viewed)
    console.log("req.user in get_video:", req.user);
    console.log("is_owner:", is_owner);

    if (req.user && !is_owner) {
        try {
            // $pull then $push — two quick ops (atomic multi-op transactions would be ideal for strict consistency)
            await User.findByIdAndUpdate(
                req.user._id,
                { $pull: { watch_history: video._id } },
                { useFindAndModify: false }
            );

            await User.findByIdAndUpdate(
                req.user._id,
                {
                    $push: {
                        watch_history: {
                            $each: [video._id],
                            $position: 0,
                            $slice: 100
                        }
                    }
                },
                { useFindAndModify: false }
            );
        } catch (e) {
            // don't break the response if history update fails; log silently
            console.error("watch_history update failed", e);
        }
    }

    // Live total = cached/Mongo baseline + what's still pending in Redis.
    // NOTE: the baseline here is a snapshot, so it can lag by up to the cache TTL
    // after a flush — an accepted, bounded staleness for view counts.
    const pending = await get_pending_views(id);
    video.views = (video.views || 0) + pending;

    // Layer 5 step 2: resolve stored MinIO keys into browser URLs for the response only
    // (the cache keeps bare keys, so URLs never go stale in cache).
    // thumbnail is always public.
    video.thumbnail = resolve_media_url(video.thumbnail);

    // Members-only HLS uses authenticated API routes; legacy direct files retain
    // presigned URLs. Everyone else sees the video as locked.
    if (video.members_only) {
        const allowed = await can_access_members(req.user, video);
        if (allowed) {
            video.video_file = is_hls_master_key(video.video_file)
                ? public_api_url(`/api/v1/videos/${id}/hls/master.m3u8`)
                : await resolve_private_url(video.video_file);
            video.locked = false;
        } else {
            video.video_file = null;
            video.locked = true;
        }
    } else {
        video.video_file = resolve_media_url(video.video_file); // stable public CDN URL
        video.locked = false;
    }

    return res.status(200).json(new ApiResponse(200, { video, is_owner }, "Video fetched"));
});

const get_video_status = asyncHandler(async (req, res) => {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
        throw new ApiError(400, "Invalid video ID");
    }

    const video = await Video.findById(id)
        .select("owner processing_status")
        .select("+processing_error +email_status");

    if (!video) {
        throw new ApiError(404, "Video not found");
    }

    if (String(video.owner) !== String(req.user._id)) {
        throw new ApiError(403, "Only the owner can view processing status");
    }

    return res.status(200).json(
        new ApiResponse(
            200,
            {
                videoId: video._id,
                processing_status: video.processing_status || "ready",
                processing_error: video.processing_error || null,
                email_status: video.email_status || "none",
            },
            "Video status fetched"
        )
    );
});

const toggle_like=asyncHandler(async(req,res)=>{

    const {id}=req.params


    if(!mongoose.Types.ObjectId.isValid(id)) throw new ApiError(400,"Invalid video id")
    
    if(!req.user._id) 
    {
        throw new ApiError(401,"Undefined user")
    }
    
    const video=await Video.findById(id).select("likes dislikes likes_count dislikes_count")
    
    if(!video)
    {
        throw new ApiError("video not found")
    }
    const user_id=String(req.user._id)

    const liked=(video.likes||[]).some((u)=>String(u)===user_id)//this is how u loop thru entire likes array
    
    const disliked=(video.dislikes||[]).some((u)=>String(u)===user_id)

    if(liked)
    {
        await Video.findByIdAndUpdate(id, {$pull:{likes:req.user._id},$inc:{likes_count:-1}})
    }

    else
    {
        const update={$addToSet:{likes:req.user._id},$inc:{likes_count:1}}
        if(disliked)
        {
            update.$pull={dislikes:req.user._id};
            update.$inc={dislikes_count:-1};
        }
        await Video.findByIdAndUpdate(id,update);
    }

    // like counts changed -> invalidate the cached video so the next read is fresh
    await invalidate_video_cache(id);

    const updated=await Video.findById(id).select("likes_count dislikes_count likes dislikes");
    return res.status(200).json(new ApiResponse(200, { liked: !liked, video: updated }, "Toggled like"));
})
const toggle_dislike=asyncHandler(async(req,res)=>{

    const {id}=req.params


    if(!mongoose.Types.ObjectId.isValid(id)) throw new ApiError(400,"Invalid video id")
    
    if(!req.user._id) 
    {
        throw new ApiError(401,"Undefined user")
    }
    
    const video=await Video.findById(id).select("likes dislikes likes_count dislikes_count")
    
    if(!video)
    {
        throw new ApiError("video not found")
    }
    const user_id=String(req.user._id)

    const liked=(video.likes||[]).some((u)=>String(u)===user_id)//this is how u loop thru entire likes array
    
    const disliked=(video.dislikes||[]).some((u)=>String(u)===user_id)

    if(disliked)
    {
        await Video.findByIdAndUpdate(id, {$pull:{dislikes:req.user._id},$inc:{dislikes_count:-1}})
    }

    else
    {
        const update={$addToSet:{dislikes:req.user._id},$inc:{dislikes_count:1}}
        if(liked)
        {
            update.$pull={likes:req.user._id};
            update.$inc={likes_count:-1};
        }
        await Video.findByIdAndUpdate(id,update);
    }

    // dislike counts changed -> invalidate the cached video so the next read is fresh
    await invalidate_video_cache(id);

    const updated=await Video.findById(id).select("likes_count dislikes_count likes dislikes");
    return res.status(200).json(new ApiResponse(200, { disliked: !disliked, video: updated }, "Toggled like"));
})

const stream_video=asyncHandler(async(req,res)=>{
    const{id}=req.params;

    if(!mongoose.Types.ObjectId.isValid(id)) {
        throw new ApiError(400,"Invalid video ID");
    }

    // view counting now happens ONCE in get_video (via Redis); streaming the bytes
    // is no longer a second +1. So here we just read the fields we need.
    const video = await Video.findById(id)
        .select("video_file owner members_only processing_status is_published");
    if(!video) {
        throw new ApiError(404,"Video not found");
    }
    if (
        (video.processing_status && video.processing_status !== "ready") ||
        !video.is_published
    ) {
        throw new ApiError(409, "Video is not ready for playback");
    }

    // Layer 5 step 2: decide the URL by visibility, then redirect so the browser streams
    // the bytes directly from storage/CDN — the app never pipes them.
    let media_url;
    if (video.members_only) {
        // gate members-only content: only the owner or a subscriber may stream it
        const allowed = await can_access_members(req.user, video);
        if (!allowed) {
            throw new ApiError(403, "This is a members-only video. Subscribe to watch.");
        }
        media_url = is_hls_master_key(video.video_file)
            ? public_api_url(`/api/v1/videos/${id}/hls/master.m3u8`)
            : await resolve_private_url(video.video_file); // legacy MP4
    } else {
        media_url = resolve_media_url(video.video_file);         // stable public CDN URL
    }

    if (media_url) {
        return res.redirect(media_url);
    }
    throw new ApiError(404, "Media not found");
});

const stream_hls_master = asyncHandler(async (req, res) => {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
        throw new ApiError(400, "Invalid video ID");
    }

    const video = await Video.findById(id).select(
        "video_file owner members_only processing_status is_published"
    );
    if (!video) throw new ApiError(404, "Video not found");
    if (video.processing_status !== "ready" || !video.is_published) {
        throw new ApiError(409, "Video is not ready for playback");
    }
    if (!is_hls_master_key(video.video_file)) {
        throw new ApiError(404, "HLS playlist not found");
    }

    if (!video.members_only) {
        return res.redirect(public_media_url(video.video_file));
    }

    if (!(await can_access_members(req.user, video))) {
        throw new ApiError(403, "This is a members-only video. Subscribe to watch.");
    }

    await stream_private_hls_object(res, video.video_file);
});

const stream_hls_asset = asyncHandler(async (req, res) => {
    const { id, variant, asset } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
        throw new ApiError(400, "Invalid video ID");
    }

    const video = await Video.findById(id).select(
        "video_file owner members_only processing_status is_published streaming_variants"
    );
    if (!video) throw new ApiError(404, "Video not found");
    if (video.processing_status !== "ready" || !video.is_published) {
        throw new ApiError(409, "Video is not ready for playback");
    }
    if (!is_hls_master_key(video.video_file)) {
        throw new ApiError(404, "HLS asset not found");
    }

    const valid_variant = video.streaming_variants.some(
        (rendition) => rendition.name === variant
    );
    const valid_asset =
        asset === "playlist.m3u8" || /^segment-\d{5,}\.ts$/.test(asset);
    if (!valid_variant || !valid_asset) {
        throw new ApiError(404, "HLS asset not found");
    }

    const output_prefix = video.video_file.slice(
        0,
        video.video_file.lastIndexOf("/")
    );
    const object_key = `${output_prefix}/${variant}/${asset}`;
    if (!video.members_only) {
        return res.redirect(public_media_url(object_key));
    }

    if (!(await can_access_members(req.user, video))) {
        throw new ApiError(403, "This is a members-only video. Subscribe to watch.");
    }

    await stream_private_hls_object(res, object_key);
});


// GET /api/v1/videos?q=...&tags=tag1,tag2&owner=<id>&page=1&limit=12&sort=views|recent
const search_videos = asyncHandler(async (req, res) => {
  const q = String(req.query.q || "").trim();
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 12));
  const skip = (page - 1) * limit;

  const filter = { is_published: true };

  if (q) {
    // prefer $text search (requires the model text index); fallback to regex when needed
    filter.$text = { $search: q };
  }

  if (req.query.tags) {
    const tags = Array.isArray(req.query.tags)
      ? req.query.tags
      : String(req.query.tags).split(",").map((t) => t.trim()).filter(Boolean);
    if (tags.length) filter.tags = { $in: tags };
  }

  if (req.query.owner && mongoose.Types.ObjectId.isValid(req.query.owner)) {
    filter.owner = req.query.owner;
  }

  // sorting: default recent, allow 'views' for popularity
  const sortBy = req.query.sort === "views" ? { views: -1 } : { createdAt: -1 };

  // Layer 4, Decision 2: this is a heavy, staleness-tolerant list query, so we read it
  // from a SECONDARY (secondaryPreferred = use a secondary if one's up, else fall back to
  // the primary). get_video + like-checks stay on the primary to avoid read-your-own-writes.
  const [items, total] = await Promise.all([
    Video.find(filter)
      .read("secondaryPreferred")
      .sort(sortBy)
      .skip(skip)
      .limit(limit)
      .populate("owner", "username full_name avatar"),
    Video.countDocuments(filter).read("secondaryPreferred")
  ]);

  // add Redis-pending views to each item so list totals match the single-video view
  const pending_map = await get_pending_views_map(items.map((v) => v._id));
  const items_with_views = items.map((v) => {
    const obj = v.toObject();
    obj.views = (v.views || 0) + (pending_map.get(String(v._id)) || 0);
    return obj;
  });

  return res.status(200).json(new ApiResponse(200, { items: items_with_views, page, limit, total }, "Search results"));
});



export {
    upload_video,
    get_video,
    get_video_status,
    toggle_like,
    toggle_dislike,
    stream_video,
    stream_hls_master,
    stream_hls_asset,
    search_videos
}
