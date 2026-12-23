import { asyncHandler } from "../utils/async_handler.js";
import { ApiError } from "../utils/ApiError.js";
import { ApiResponse } from "../utils/ApiResponse.js";
import { Video } from "../models/video.model.js";
import { upload_to_minio, resolve_media_url, resolve_private_url, PUBLIC_BUCKET, PRIVATE_BUCKET } from "../utils/storage.js";
import { subscription } from "../models/subscription.model.js";
import mongoose from "mongoose";
import { register_view, get_pending_views, get_pending_views_map, get_cached_video, set_cached_video, invalidate_video_cache } from "../utils/views.js";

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

const upload_video=asyncHandler(async(req,res)=>{

    const video_path=req.files?.video?.[0].path;
    const thumbnail_path=req.files?.thumbnail?.[0].path;
    let tags = req.body.tags || [];

     if (typeof tags === "string") {
     tags = tags
    .split(",")
    .map(t => t.trim())
    .filter(Boolean);
}
    if(!video_path)
    {
        throw new ApiError(400,"video file is required")
    }

    if(!thumbnail_path)
    {
        throw new ApiError(400,"thumbnail is required")
    }
    
    const {title,description}=req.body;

    if(!title || !description)
    {
        throw new ApiError(400,"title or description is missing")
    }

    // Layer 5 step 2: a members-only video's FILE goes to the PRIVATE bucket (served via
    // presigned URLs); a public video's file goes to the public bucket (served via the CDN).
    const members_only = req.body.members_only === "true" || req.body.members_only === true;

    const video_key = await upload_to_minio(video_path, "video", {
        bucket: members_only ? PRIVATE_BUCKET : PUBLIC_BUCKET,
    });
    if(!video_key)
    {
        throw new ApiError(500,"Video upload failed")
    }

    // thumbnail is ALWAYS public (shown in listings even for a locked members-only video)
    const thumbnail_key = await upload_to_minio(thumbnail_path, "thumbnail");
    if(!thumbnail_key)
    {
        throw new ApiError(500,"Thumbnail upload failed")
    }

    // NOTE: Cloudinary used to hand us the duration for free. MinIO doesn't, so for now
    // we take it from the request; accurate probing (ffmpeg/ffprobe) arrives in Layer 6.
    const duration = Number(req.body.duration) || 0;
    const video=await Video.create({
        video_file: video_key,     // MinIO object key (private bucket if members_only)
        thumbnail: thumbnail_key,  // MinIO object key (public bucket)
        title,
        description:description,
        duration,
        owner:req.user._id,
        tags: tags,
        members_only,
    })

    return res
    .status(201)
    .json(new ApiResponse(201,video,"Video uploaded!"))
})

// ...existing code...
import { User } from "../models/user.model.js" // <--- added import
// ...existing code...

const get_video = asyncHandler(async (req, res) => {
    const { id } = req.params;

    // Validate id (previous code didn't guard early enough)
    if (!mongoose.Types.ObjectId.isValid(id)) {
        throw new ApiError(400, "Invalid video ID");
    }

    // Count this view in Redis on EVERY request. This is a WRITE (side-effect), so it
    // must NOT be cached — otherwise cache-served videos would stop counting views.
    await register_view(id);

    // ---- cache-aside read of the (stable) video metadata ----
    let video = await get_cached_video(id); // 1) try Redis first
    if (!video) {
        // 2) cache MISS -> read Mongo (with the owner join)
        const doc = await Video.findById(id)
            .populate("owner", "username full_name avatar");
        if (!doc) {
            throw new ApiError(404, "Video not found");
        }
        // 3) populate the cache for the next readers (TTL-bounded)
        video = doc.toObject();
        await set_cached_video(id, video);
    }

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

    // members-only videos: serve the file from the PRIVATE bucket via a presigned URL,
    // but only to the owner or a subscriber. Everyone else sees it "locked".
    if (video.members_only) {
        const allowed = await can_access_members(req.user, video);
        if (allowed) {
            video.video_file = await resolve_private_url(video.video_file);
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
    const video = await Video.findById(id).select("video_file owner members_only");
    if(!video) {
        throw new ApiError(404,"Video not found");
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
        media_url = await resolve_private_url(video.video_file); // presigned, uncached
    } else {
        media_url = resolve_media_url(video.video_file);         // stable public CDN URL
    }

    if (media_url) {
        return res.redirect(media_url);
    }
    throw new ApiError(404, "Media not found");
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
    toggle_like,
    toggle_dislike,
    stream_video,
    search_videos
}
