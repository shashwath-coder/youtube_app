import { asyncHandler } from "../utils/async_handler.js";
import { ApiError } from "../utils/ApiError.js";
import { ApiResponse } from "../utils/ApiResponse.js";
import { Video } from "../models/video.model.js";
import { upload_on_cloudinary } from "../models/cloudinary.js";
import mongoose from "mongoose";
import { register_view, get_pending_views, get_pending_views_map } from "../utils/views.js";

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

    const uploaded_video=await upload_on_cloudinary(video_path);
    console.log(uploaded_video)
    if(!uploaded_video) 
    {
        throw new ApiError(500,"Video upload failed")
    }

    const uploaded_thumbnail=await upload_on_cloudinary(thumbnail_path);
    if(!uploaded_thumbnail)
    {
        throw new ApiError(500,"Thumbnail upload failed")
    }

    const duration = uploaded_video.duration || Number(req.body.duration) || 0;
    const video=await Video.create({
        video_file:uploaded_video.url||uploaded_video.secure_url,
        thumbnail:uploaded_thumbnail.url||uploaded_thumbnail.secure_url,
        title,
        description:description,
        duration, // uploaded_video has duration property in it which cloudinary itself provides 
        owner:req.user._id,
        tags: tags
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

    // Read the video. The view counter is NO LONGER incremented in Mongo here —
    // views now live in Redis (Layer 2) and are flushed to Mongo periodically.
    const video = await Video.findById(id)
        .populate("owner", "username full_name avatar");

    // Check existence before using video.owner (previous bug: used video.owner before null-check)
    if (!video) {
        throw new ApiError(404, "Video not found");
    }

    // Count this view in Redis (fast INCR). This is the single place a view is counted
    // (the old code counted here AND in stream_video => double-count; now fixed).
    await register_view(id);

    // Safer ownership check using mongoose ObjectId.equals (handles strings/ObjectIds)
    const is_owner =
        req.user && video.owner && video.owner._id
            ? video.owner._id.equals(req.user._id)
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

    // True total = what's persisted in Mongo + what's still pending in Redis.
    const pending = await get_pending_views(id);
    const video_obj = video.toObject();
    video_obj.views = (video.views || 0) + pending;

    return res.status(200).json(new ApiResponse(200, { video: video_obj, is_owner }, "Video fetched"));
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

    const updated=await Video.findById(id).select("likes_count dislikes_count likes dislikes");
    return res.status(200).json(new ApiResponse(200, { disliked: !disliked, video: updated }, "Toggled like"));
})

import { get_signed_video_url_from_url } from "../models/cloudinary.js";

const stream_video=asyncHandler(async(req,res)=>{
    const{id}=req.params;

    if(!mongoose.Types.ObjectId.isValid(id)) {
        throw new ApiError(400,"Invalid video ID");
    }

    // view counting now happens ONCE in get_video (via Redis); streaming the bytes
    // is no longer a second +1. So here we just read the fields we need.
    const video = await Video.findById(id).select("video_file public_id owner");
    if(!video) {
        throw new ApiError(404,"Video not found");
    }
   
    if(process.env.CLOUDINARY_SIGNED==='true')
    {
        const signed=await get_signed_video_url_from_url(video.video_file);
        if(signed)
        {
            return res.redirect(signed);
        }
        return res.redirect(video.video_file);
    }
    
    const is_owner =
        req.user && video.owner && video.owner._id
            ? video.owner._id.equals(req.user._id)
            : false;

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

  const [items, total] = await Promise.all([
    Video.find(filter)
      .sort(sortBy)
      .skip(skip)
      .limit(limit)
      .populate("owner", "username full_name avatar"),
    Video.countDocuments(filter)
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
