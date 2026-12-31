import mongoose,{Schema} from "mongoose";
import mongooseAggregatePaginate from "mongoose-aggregate-paginate-v2";

const video_schema=new Schema(
    {
        video_file:{
            type:String,//legacy media URL/key or the MinIO HLS master playlist key
            required:function () {
                return this.processing_status === "ready";
            }
        },
        streaming_variants:{
            type:[{
                _id:false,
                name:{type:String, required:true},
                width:{type:Number, required:true},
                height:{type:Number, required:true},
                bandwidth:{type:Number, required:true}
            }],
            default:[]
        },
        thumbnail:{
            type:String,//cloudinary url
            required:true
        },  
        title:{
            type:String,
            required:true
        },
        description:{
            type:String,
            required:true
        },
        duration:{
            type:Number,//cloudinary url
            required:true
        },
        views:{
            type:Number,
            default:0
        },
        is_published:{
            type:Boolean,
            default:true
        },
        processing_status:{
            type:String,
            enum:["queued","processing","ready","failed"],
            default:"ready",
            index:true
        },
        source_key:{
            type:String,
            select:false
        },
        processing_token:{
            type:String,
            select:false
        },
        processing_error:{
            type:String,
            select:false
        },
        email_status:{
            type:String,
            enum:["none","queued","sending","sent","failed"],
            default:"none",
            select:false
        },
        email_token:{
            type:String,
            select:false
        },
        // Members-only outputs live in the private MinIO bucket and are served
        // through membership-checked playback routes (legacy MP4s use presigned URLs).
        members_only:{
            type:Boolean,
            default:false
        },
        owner:{
            type:Schema.Types.ObjectId,// reference to a user
            ref:"User"
        },
        tags: [{ type: String, index: true }],
        likes: [
          {
            type: Schema.Types.ObjectId,
            ref: "User"
          }
        ],
        dislikes: [
          {
            type: Schema.Types.ObjectId,
            ref: "User"
          }
        ],
        likes_count: { type: Number, default: 0 },
        dislikes_count: { type: Number, default: 0 },
    },{timestamps:true}
)
video_schema.index({ title: "text", description: "text", tags: "text" });
video_schema.plugin(mongooseAggregatePaginate) // now we can write aggregation queries

export const Video = mongoose.model("Video",video_schema);
