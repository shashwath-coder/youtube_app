# VideoTube — System Design Journey & Decision Log

> A running log of how this YouTube-clone backend is being grown, one system-design concept at a time.
> For each layer: the **problem**, the **concept**, the **decisions** (and *why* that choice beat the alternatives),
> the **key code**, and the **payoff** (how the decision pays off later).
>
> **Clickable links:** file links below are relative paths — in Cursor's markdown preview, click them to open the file.
> Line numbers are given so you can jump to the exact spot.

---

## How this project works (the method)

- **One concept per iteration.** Add a single system-design idea, redeploy, confirm it works, log the decision. Never bolt on five things at once.
- **Always stays deployable.** A running system at Layer 3 beats a broken one at Layer 8.
- **Concept first, then code.** Understand the idea + draw the diagram *before* writing anything (the way Docker "clicked").
- **Decisions are interview gold.** Each "why did you do X?" entry here is a ready-made interview answer.
- **Interviews test two separate things:** (1) algorithmic coding (LeetCode-style, separate practice), and (2) system-design + "tell me about a project" — which is what *this* log feeds. You are never asked to recite project code from memory.

---

## Architecture so far

```
                         ┌────► server (replica A) ─┐
viewer ──► Nginx ────────┤                           ├──┬──► MongoDB replica set "rs0" (Layer 4):
          (Layer 3)      └────► server (replica B) ─┘   │       PRIMARY ──► SECONDARY 1
                                                        │               └─► SECONDARY 2   (auto-failover)
                                                        ├──► Redis (counters + metadata cache + BullMQ)
                                                        └──► MinIO (Layer 5 media)

maintenance worker ──► MongoDB task records + BullMQ queues + periodic view flush
video worker ────────► BullMQ ──► FFmpeg ──► MinIO (private staging → processed output)
email worker ────────► BullMQ ──► SMTP provider

actual media files live in MinIO; Redis holds counters, cache entries, and small job payloads
```

| Layer | What | Status |
|---|---|---|
| 1 | Containerize backend + MongoDB | ✅ done |
| 2 | Redis view counter (write-behind) | ✅ done |
| 2b | Cache-aside for video metadata | ✅ done |
| 3 | Nginx + 2 backend replicas | ✅ done |
| 4 | MongoDB replication (3-node replica set) | ✅ done |
| 5 | Self-hosted storage (MinIO/S3) + CDN cache + members-only | 🚧 step 2 building (CDN cache + avatar migration + members-only; transcoding → Layer 6) |
| 6 | BullMQ + dedicated workers (transcoding, email, view flush) | ✅ implemented; runtime verification pending |
| 7+ | Observability, CI/CD, Kubernetes | ⬜ planned |

### Roadmap (pointwise) — what's implemented & what's next

**✅ Done**

1. **Layer 1 — Containerize backend + MongoDB.** App + Mongo as containers on one private network; data on a named volume; app finds Mongo by service name (`mongodb://mongo:27017`). *Learned: images vs build, volumes, service-name networking, restart policies.*
2. **Layer 2 — Redis view counter (write-behind).** Views `INCR` in Redis, flushed to Mongo every 30s with an atomic `GETDEL`. *Learned: hot-key bottleneck, write-behind buffer, atomicity, loss-tolerance tradeoff.*
3. **Layer 2b — Cache-aside for video metadata.** `get_video` checks Redis first (60s TTL); like/dislike actively invalidates the key. *Learned: cache-aside, TTL vs active invalidation, caching reads not writes.*
4. **Layer 3 — Nginx + 2 backend replicas.** Server scaled to 2 stateless replicas; Nginx reverse-proxy load-balances via Docker DNS + the variable-in-`proxy_pass` trick. *Learned: horizontal scaling, statelessness, reverse proxy, round-robin, L7 vs DNS load balancing.*
5. **Layer 4 — MongoDB replication (3-node replica set).** Primary + 2 secondaries with auto-failover/elections; `search_videos` reads routed to a secondary; `w:majority` for likes/uploads, `w:1` for the view-flush. *Learned: replication, oplog, elections/majority, read preference, write concern.*

**✅ Recently implemented**

6. **Layer 5 — Self-hosted storage (MinIO/S3) + CDN cache + members-only.** 🚧 *in progress.* **Step 1 done:** MinIO object storage + presigned serving. **Step 2 (building):** Nginx CDN cache for public media, avatar/cover full-replace, and a members-only feature (private bucket + subscription-gated playback). Background HLS rendition transcoding is in Layer 6. *Teaches: object storage, presigned URLs, CDN caching, presign-vs-cache trade-off, auth-at-app vs access-at-storage.*
7. **Layer 6 — BullMQ + dedicated workers.** The API stores originals in private MinIO staging and records a queued video in MongoDB; the maintenance process dispatches durable pending work to BullMQ; a video worker probes/transcodes with FFmpeg and publishes only completed outputs; an email worker sends the ready notification; the maintenance process owns the periodic view flush. Failed jobs retry with backoff, and status is available from the owner-only video status endpoint. *Learn: async processing, producer/consumer, durable dispatch, retries, idempotency limits, work isolation.*

**⬜ Next up**

8. **Layer 7+ — Observability, CI/CD, Kubernetes.** Logs/metrics/dashboards (Prometheus/Grafana), GitHub Actions pipeline, K8s orchestration (auto-scaling, self-healing, rolling deploys).

**🔧 Side fixes (whenever):** JWT refresh bug (`new_refresh_token` is `undefined`) + `this.fullname` typo in `generate_access_token`.

---

## Layer 6 — BullMQ + dedicated workers

**Problem:** FFmpeg transcoding and email-provider calls are slow and unpredictable. Running them inside an upload request holds the HTTP request open and ties up API capacity.

**Concept:** *Producer/consumer with durable work state.* The upload API stores the original in MinIO's private `video-uploads` bucket, creates a MongoDB video record in `queued` state, and quickly responds with `202 Accepted`. The dedicated maintenance process polls MongoDB and enqueues the small job payload in BullMQ/Redis. MongoDB is the durable source of pending work, so a temporary Redis outage does not lose the accepted request; the next poll can enqueue it.

```text
client ─► API ─► private MinIO original + MongoDB queued record
                    │
maintenance ────────┴─► BullMQ/Redis
                           ├─► video worker ─► ffprobe/FFmpeg ─► MinIO output
                           └─► email worker ─► SMTP provider

maintenance worker also owns the periodic Redis-view → MongoDB flush
```

### Decisions

| Decision | Choice | Why |
|---|---|---|
| Queue technology | BullMQ on the existing Redis | Keeps the layer focused and avoids introducing RabbitMQ as another service. |
| Queue payload | Video ID only | The video bytes stay in MinIO; Redis should hold job metadata, not media. |
| Durable pending work | MongoDB state + periodic dispatcher | If API-side Redis enqueueing were a second write after MongoDB, a crash between writes could strand the record. The dispatcher retries from the durable record. |
| Original storage | Private staging bucket | Neither public uploads nor members-only originals become publicly accessible before processing. |
| Worker isolation | Separate video, email and maintenance services | CPU-heavy FFmpeg work does not share the API event loop; email backlog is independent; one maintenance process owns flushing. |
| Video publication | `is_published=false` until the output is uploaded and the record transitions to `ready` | Search/recommendation/feed queries already filter published videos; this prevents them from exposing a partial upload. |
| Transcode format | HLS VOD with H.264/AAC renditions up to 1080p | The master playlist lets an HLS player switch renditions; source videos are never upscaled. |

### Flow and code

- [`src/controllers/video.controllers.js`](src/controllers/video.controllers.js) stores the original and thumbnail, inserts the queued record, returns `202`, and provides the authenticated owner-only `GET /api/v1/videos/:id/status` route.
- [`src/models/video.model.js`](src/models/video.model.js) stores processing/email statuses and keeps source keys/tokens out of ordinary query projections.
- [`src/workers/layer6.js`](src/workers/layer6.js) has three launch roles: `video`, `email`, and `maintenance`. Video and email jobs retry up to three times with exponential backoff; processing tokens prevent an obsolete video attempt from publishing over the current attempt.
- The video worker probes dimensions, creates a 240p/360p/480p/720p/1080p ladder capped by the source resolution, writes six-second HLS segments and playlists, then uploads all outputs before publishing the master playlist key.
- [`src/utils/hls.js`](src/utils/hls.js) chooses even-sized renditions and builds the HLS master playlist. `streaming_variants` in the video record gives clients labels and dimensions for a quality selector.
- Public HLS objects use the existing `/media/` CDN path. Private HLS playlists and segments use authenticated API routes so every request still checks channel membership; a single MinIO presigned URL would not authorize all child segments.
- [`docker-compose.yml`](docker-compose.yml) runs one maintenance service and separate video/email workers. FFmpeg is installed in the app image by [`Dockerfile`](Dockerfile).
- `npm start` and worker scripts preload `.env` before modules construct Redis/MinIO clients.

**Player note:** this repository contains the backend, not the web player. The frontend must use an HLS-capable player such as hls.js (or native HLS where available). hls.js selects quality automatically by default; the UI can list `hls.levels` and set `hls.currentLevel` for a manual quality choice. For private streams, configure its requests to include the login cookie (`xhr.withCredentials = true`) and set `CORS_ORIGIN` to the exact frontend origin (not `*`). The video element's `waiting`/`playing` events can drive a buffering indicator.

```js
const hls = new Hls({
  xhrSetup(xhr) {
    xhr.withCredentials = true; // required for private HLS API requests
  },
});
hls.loadSource(video.video_file);
hls.attachMedia(videoElement);

// Auto quality is the default. For a quality menu, show hls.levels and set:
hls.currentLevel = selectedLevelIndex; // use -1 to return to automatic

videoElement.addEventListener("waiting", showBuffering);
videoElement.addEventListener("playing", hideBuffering);
```

### Media concepts: re-encoding, MP4, HLS and DASH

| Term | Meaning |
|---|---|
| **Codec** | How audio/video is compressed. Examples: H.264 video and AAC audio. |
| **Container** | A file format that holds encoded audio/video tracks and timing information. MP4 is a container; it is not itself a codec. |
| **Re-encoding (transcoding)** | FFmpeg decodes the uploaded media and encodes it again using chosen codecs/settings. This can improve compatibility or change size/bitrate, and may reduce quality. It does **not** automatically create several resolutions. |
| **Packaging** | Arranging encoded media for delivery: for example, one MP4 file, or HLS/DASH playlists plus segments. FFmpeg only does the requested output; it does not automatically choose HLS or DASH. |

#### The earlier, single-MP4 flow

Before the HLS change, FFmpeg produced one H.264/AAC MP4, generally at the uploaded video's dimensions (rounded to even values). It did **not** create separate 240p/360p/720p versions:

```text
uploaded original → FFmpeg re-encodes once → one MP4 in MinIO → browser plays that MP4
```

The `+faststart` MP4 setting puts playback metadata near the beginning. The browser can then start after receiving enough file data instead of waiting for the entire file. It buffers **bytes** and decodes them into frames; it does not download one frame at a time. HTTP range requests can also fetch a part of the file when seeking. This is progressive playback of one quality, not adaptive quality switching.

#### The current, multi-rendition HLS flow

The current worker makes a separate encoded rendition for each supported resolution, packages each as short segments, and writes a master playlist that lists the renditions:

```text
uploaded original
  → FFmpeg encodes 240p / 360p / 480p / ... (up to the source resolution)
  → HLS variant playlists + segments
  → worker writes master.m3u8
  → MinIO stores the HLS output
```

**HLS** uses `.m3u8` playlists; **MPEG-DASH** uses an `.mpd` manifest. Both can describe segmented media and multiple renditions. This project currently implements HLS, not DASH. Multiple renditions plus a capable player enable **adaptive bitrate (ABR)**: the player estimates connection speed and buffer health, then chooses a suitable rendition at segment boundaries. The viewer can also select a quality manually. A single-rendition HLS stream would be segmented, but would not provide quality adaptation.

An HLS-capable player is the playback software—not a separate program the viewer normally installs. A website can include hls.js, which uses the browser's regular `<video>` element; some browsers, including Safari, support HLS natively. YouTube supplies its own player code in its website/app. The player reads the playlist, requests segments, selects quality, and can report buffering so the UI can show a loading indicator.

### How Compose starts and connects the workers

[`x-layer6-worker`](docker-compose.yml#L1) is a reusable YAML settings template, **not a container**. `&layer6-worker` names the template; `<<: *layer6-worker` merges those settings into each worker service. Each service starts a separate container with its own command:

```yaml
video-worker:
  <<: *layer6-worker
  command: ["npm", "run", "worker:video"]
```

The matching npm scripts pass `video`, `email`, or `maintenance` to [`layer6.js`](src/workers/layer6.js#L38). Docker Compose provides service-name DNS, so workers connect to `redis`, `minio`, and `mongo1` by service name; `localhost` inside a worker would mean that worker container itself.

### Job hand-off, in order

1. The maintenance role runs [`dispatchPending`](src/workers/layer6.js#L439), finds queued records in MongoDB, and calls `videoQueue.add("transcode", { videoId })`.
2. The video role registers a BullMQ `Worker` for `VIDEO_QUEUE` and gives it [`processVideo`](src/workers/layer6.js#L214) as the job handler. BullMQ calls that handler when it assigns a queued job; video concurrency is `1`, so it handles one video at a time.
3. On success, `processVideo` marks the video ready and its email status queued. A later maintenance scan adds a `video-ready` job to the email queue.
4. The email role registers a `Worker` for `EMAIL_QUEUE`; BullMQ calls [`processEmail`](src/workers/layer6.js#L349). Email concurrency is `3`, so it can process up to three jobs at once.

If a handler throws, BullMQ retries according to the job's attempts and backoff settings. The email token identifies the current processing attempt: it prevents a stale attempt from overwriting a newer attempt's database status. It cannot guarantee that an email provider won't deliver a duplicate if the worker crashes after sending.

### Guarantees and trade-offs

- `202 Accepted` means the file and queued record were saved; it does not mean the video is immediately playable. The client polls status until `ready` or `failed`.
- Queue delivery is retryable and effectively **at least once**, not exactly once. Video publication is guarded by a processing token. An email can be delivered twice if the provider accepted it but the worker crashed before saving `sent`; exactly-once email requires provider idempotency support.
- Originals are deleted from staging after successful publication. Failed videos keep their source for diagnosis/manual recovery; define a retention policy before production use.
- If the MongoDB insert response is ambiguous after the upload, the API preserves the MinIO objects so an accepted record cannot point at deleted files. A cleanup/lifecycle policy is still needed for truly unreferenced objects.
- The view flusher now runs in maintenance, not in every API replica. Its existing Redis `GETDEL` followed by MongoDB `$inc` is still loss-tolerant rather than transactionally exactly once; a crash between those operations can lose a batch.
- Configure real SMTP credentials in the ignored `.env`, verify `docker compose config`, and exercise video upload, success, and failure cases before relying on this setup. Docker runtime verification is not implied by the code change.

---

## Layer 1 — Containerize the app + MongoDB

**Problem:** the app only ran on a laptop with a hand-started Mongo. Not reproducible, not deployable.

**Concept:** *Stateless app, stateful store.* Two containers on one private network — a disposable app container and a database container whose data must survive on a **named volume**.

### Decisions

| Decision | Options | Best choice | Why |
|---|---|---|---|
| How to get MongoDB | build a custom image / use official image | **`image: mongo:7`** | Mongo is a standard product — pull the prebuilt image. Only *your* custom code needs `build:`. |
| Keep DB data across restarts | in-container / named volume | **named volume** | the container is disposable; a host-managed volume survives `down`/rebuild. |
| How the app finds Mongo | `localhost` / service name | **`mongodb://mongo:27017`** | inside a Docker network, the **service name** `mongo` resolves via Docker DNS; `localhost` would point the container at itself. |
| App crashes before Mongo is ready | healthcheck / restart policy | **`restart: unless-stopped`** | `depends_on` only waits for *start*, not *ready*; restart loops the app until Mongo accepts connections. |

### Key code

- [`Dockerfile`](Dockerfile) — builds the backend image; note `RUN mkdir -p public/temp` (multer's temp dir isn't in git) and the missing `start` script we added.
- [`docker-compose.yml`](docker-compose.yml) — the service-name networking (lines 36–37) and the volume (line 10):

→ open [`docker-compose.yml`](docker-compose.yml) (line 37)

```yaml
      - DB_URL=mongodb://mongo:27017 # "mongo" = the service name above, NOT localhost
```

**Payoff:** service-name networking + externalized state is the foundation that makes Layer 3 (replicas) possible at all.

---

## Layer 2 — Redis view counter (write-behind)

**Problem:** every single view wrote to MongoDB (`$inc:{views:1}`), *and* it was counted in two places (double-count bug). A viral video = thousands of writes/sec to one document → a classic **hot-key bottleneck**.

**Concept:** *Write-behind counter.* Count views in Redis (in-memory `INCR`, ~microseconds), and **flush** the totals to Mongo periodically (one batched write instead of thousands).

### Decisions

| Decision | Options | Best choice | Why |
|---|---|---|---|
| Redis in compose | build / official image | **`image: redis:7`** | same logic as Mongo — standard product. |
| Reset the counter on flush without losing concurrent increments | `GET` then `SET 0` / `DEL` first / **atomic `GETDEL`** | **`GETDEL`** | reads *and* clears in one atomic step; views arriving during the flush land on a fresh key. `GET`+`SET` has a race; `DEL` first throws the value away. A crash or MongoDB failure after `GETDEL` can still lose the drained batch. |
| Where to count a view | both `get_video` & `stream_video` / once | **once, in `get_video`** | fixes the old double-count. |

### Key code — [`src/utils/views.js`](src/utils/views.js)

The in-memory counter — open [`src/utils/views.js`](src/utils/views.js) (lines 11–17):

```js
export const register_view = async (video_id) => {
  try {
    await redis.incr(view_key(video_id));
  } catch (e) {
    console.error("register_view failed:", e.message);
  }
};
```

The atomic flush — open [`src/utils/views.js`](src/utils/views.js) (lines 85–93):

```js
        // GETDEL atomically takes this batch; concurrent views increment a fresh key.
        // A crash after GETDEL but before MongoDB acknowledges the increment can lose
        // this batch, which is an accepted limitation of the approximate view counter.
        const count_str = await redis.getdel(key);
        const count = count_str ? parseInt(count_str, 10) : 0;
        if (!count) continue;

        const id = key.slice(PREFIX.length, key.length - SUFFIX.length);
        await Video.findByIdAndUpdate(id, { $inc: { views: count } });
```

Read total = Mongo baseline + Redis pending (so users see the right number even before a flush).

**Tradeoff (and why it's fine):** if Redis dies before a flush, or the flusher crashes after `GETDEL` and before MongoDB acknowledges its increment, you can lose pending view counts. **Acceptable for views** (nobody's harmed). **NOT acceptable for payments** — money needs durability + ACID, so that same pattern would be wrong there.

**Payoff:** putting the counter in Redis (shared, external) is *exactly* what makes horizontal scaling work in Layer 3. See the contrast at the bottom of Layer 3.

---

## Layer 2b — Cache-aside for video metadata

**Problem:** `get_video` hit Mongo (`findById` + an owner **join**) on every view, even though title/thumbnail/owner rarely change.

**Concept:** *Cache-aside.* Check Redis first → **hit** returns instantly (Mongo skipped) → **miss** reads Mongo, stores the doc in Redis with a TTL, returns it.

### Decisions

| Decision | Options | Best choice | Why |
|---|---|---|---|
| Still count a view on a cache HIT? | skip it / only on miss / **always** | **always `register_view`** | **cache the READ, never the WRITE/side-effect.** Skipping it would make popular (always-cached) videos stop counting views. |
| Keep the cached snapshot fresh | no TTL / long TTL / **short TTL + invalidate on change** | **short TTL (60s) + delete key on like/dislike** | TTL = passive safety net; active invalidation = instant freshness when something actually changes. |

### Key code — [`src/utils/views.js`](src/utils/views.js) + [`src/controllers/video.controllers.js`](src/controllers/video.controllers.js)

Cache write stores the doc as **JSON** (Redis values are strings) with a TTL — open [`src/utils/views.js`](src/utils/views.js) (lines 62–68):

```js
export const set_cached_video = async (video_id, doc, ttl = META_TTL_SECONDS) => {
  try {
    await redis.set(meta_key(video_id), JSON.stringify(doc), "EX", ttl);
  } catch (e) {
    console.error("set_cached_video failed:", e.message);
  }
};
```

Active invalidation runs in `toggle_like` / `toggle_dislike` via `invalidate_video_cache(id)` (lines 70–77 of `views.js`).

**Clarification that tripped us up:** what's cached is the **metadata record as JSON** (title, URLs, counts, owner) — *not* the mp4. The real video file lives on Cloudinary; Mongo only stores a URL string to it. You'd **never** cache an mp4 in Redis (it's RAM, for tiny values) — big files are a **CDN's** job (Layer 5).

**Tradeoff:** the cached `views` baseline can lag by up to the TTL after a flush — accepted, bounded staleness for a view count.

---

## Layer 3 — Nginx + 2 backend replicas

**Problem:** one backend container has a ceiling (CPU/memory). To handle more traffic you need multiple copies.

**Concept:** *Horizontal scaling + load balancer.* Run several identical backend **replicas**; **Nginx** sits in front and spreads requests across them (round-robin).

Round robin load balancing is a traffic-distribution method that sends incoming client requests to a pool of servers in a repeating, sequential loop. For example, with three servers (A, B, and C), request 1 goes to A, request 2 goes to B, request 3 goes to C, and request 4 loops back to A.

How It Works & Common Variants

• Standard Round Robin: Treats every server equally in a fixed rotation, making it easy to set up and predictable when servers have similar specs and uniform workloads.
• Weighted Round Robin: Assigns higher weights to stronger servers so they get a larger share of requests in the rotation.
• Round Robin DNS: Uses DNS records to cycle through multiple IP addresses for a domain across different DNS queries instead of relying solely on a central load balancer.
• Sticky Sessions (Session Persistence): Routes a user's first request via round robin, then keeps sending follow-up requests from that user to the same server until the session expires.

Usage Examples & Trade-offs

• Where it shines: Web and API clusters with identical hardware or containers, stateless microservices, and straightforward traffic spikes where requests take roughly the same time to process.
• Where it falls short: Because it ignores active connections, CPU load, or slow response times, a server handling heavy or long-running tasks can still get bogged down. For uneven workloads or varying response speeds, teams often compare it with GeeksforGeeks' Load Balancing Algorithms guide or explore F5's Round-Robin Load Balancing overview.


### Decisions

| Decision | Options | Best choice | Why |
|---|---|---|---|
| Why is it safe to send a user's requests to any replica? | sticky sessions / Mongo copies into memory / **statelessness** | **statelessness** | identity is in the **JWT**; shared state (views, cache) is in **Redis/Mongo**; nothing unique lives in a replica's memory, so any replica can serve any request. |
| The view-flusher runs in every replica | leave it / env-flag one replica / dedicated worker | **dedicated maintenance worker** (Layer 6) | A single maintenance process avoids redundant scans and avoids overlapping flushers. The process still needs monitoring/restart behavior; `GETDEL` alone does not make the MongoDB write exactly once. |

### The payoff — *this is the whole point of Layers 2 & 2b*

> **Contrast:** if you'd kept the view counter as a plain JavaScript variable in memory, 2 replicas would have **2 separate counters → totally broken.** Putting it in Redis is *exactly* what lets you scale now. That's the payoff landing.

The same is true of auth: because identity rides in the **stateless JWT** (not a server-side session), any replica can verify any request — no sticky sessions needed. Decisions made "for cleanliness" three layers ago are what make horizontal scaling a config change instead of a rewrite.

### Key code

- [`nginx.conf`](nginx.conf) — the load balancer. The important trick: a **variable** in `proxy_pass` + Docker's DNS `resolver 127.0.0.11` forces per-request resolution so traffic actually spreads across replicas. Also `client_max_body_size 250m` so large video uploads aren't rejected with 413.

```nginx
location / {
  set $backend server;              # the compose service name
  proxy_pass http://$backend:8000;  # variable => runtime DNS => round-robin across replicas
}
```

- [`docker-compose.yml`](docker-compose.yml) — the `server` service dropped its `container_name` + host `ports` (replicas can't share those), gained `deploy.replicas: 2`, and `nginx` is now the only service published to the host (`8080:80`). New entry point: **`http://localhost:8080`**.

**Run it:** `docker compose up --build --scale server=2` → hit `http://localhost:8080`. Watch logs: requests alternate between `server-1` and `server-2`, proving the load balancing + statelessness.

---

## Layer 4 — MongoDB replication (3-node replica set)

**Problem:** there was **one** Mongo. A single point of failure — if it crashed/corrupted, the whole app was down, and every read+write hit that one node.

**Concept:** *Replica set.* A group of `mongod` nodes holding the **same** data. One **PRIMARY** takes all writes; **SECONDARIES** continuously copy the primary's **oplog** to stay in sync (asynchronously → small **replication lag**). If the primary dies, the survivors hold an **election** and promote a secondary automatically (**high availability**). A majority of votes is required to elect, which is why the count is **odd (3)**: one node can die and the other two still form a majority. (Replication = *copy* the data for availability; **not** sharding, which *splits* data for storage/write scaling.)

### Decisions

| Decision | Options | Best choice | Why |
|---|---|---|---|
| Topology | 3 data nodes / Primary+Secondary+**Arbiter** / 2 nodes | **3 data-bearing nodes** | odd number → survives 1 failure; MongoDB discourages arbiters (an arbiter can't satisfy `w:majority` when a data node is down). Cost: ~3× Mongo RAM (fine on a laptop). |
| Read routing | all primary / **search→secondary, rest→primary** / all secondary | **only `search_videos` → `secondaryPreferred`** | keeps `get_video` + like-checks on the primary to avoid **read-your-own-writes** staleness; offloads the heavy, staleness-tolerant list query to a secondary. `secondaryPreferred` falls back to primary if no secondary is up. |
| Write concern | all `w:majority` / **mixed** / all `w:1` | **`w:majority` default, `w:1` for the view-flush** | likes/uploads are durable user-facing facts → must survive a failover (`w:majority`); views are approximate + loss-tolerant → skip the majority-ack latency (`w:1`). Same loss-tolerance logic as Layer 2. |

### Key code

- [`docker-compose.yml`](docker-compose.yml) — three `mongod --replSet rs0` services (`mongo1/2/3`) + a one-shot **`mongo-init`** that runs `rs.initiate()` once (idempotent). `mongo1` reuses the existing `mongo_data` volume, so your current data becomes the primary's data. `server` now waits on `mongo-init` via `condition: service_completed_successfully`.

- **Connection string** points at all members + the set name; the driver finds the primary and follows failovers:
```yaml
      - DB_URL=mongodb://mongo1:27017,mongo2:27017,mongo3:27017/?replicaSet=rs0
```

- [`src/db/index.js`](src/db/index.js) — DB name moved to the `dbName` option (so the `?replicaSet=rs0` query still parses), default `writeConcern: { w: "majority" }`:
```js
await mongoose.connect(process.env.DB_URL, {
  dbName: DB_NAME,
  writeConcern: { w: "majority" },
});
```

- [`src/controllers/video.controllers.js`](src/controllers/video.controllers.js) — `search_videos` reads from a secondary:
```js
Video.find(filter).read("secondaryPreferred") ...
Video.countDocuments(filter).read("secondaryPreferred")
```

- [`src/utils/views.js`](src/utils/views.js) — the flusher overrides to fast `w:1`:
```js
await Video.findByIdAndUpdate(id, { $inc: { views: count } }, { writeConcern: { w: 1 } });
```

### See the payoff — the failover demo
```powershell
docker compose up -d --build
# find who's primary, then kill it:
docker exec -it videotube-mongo1 mongosh --quiet --eval "rs.status().members.map(m => m.name + ' : ' + m.stateStr)"
docker stop videotube-mongo1        # kill the primary
# within a few seconds a secondary is elected; the app keeps serving:
docker exec -it videotube-mongo2 mongosh --quiet --eval "rs.status().members.map(m => m.name + ' : ' + m.stateStr)"
docker start videotube-mongo1       # it rejoins as a secondary
```

**Payoff:** the app survives a database node dying — no manual intervention, no downtime. Combined with Layer 3's stateless replicas, you now have a **fully highly-available stack** (app tier *and* data tier). And again it was mostly config: the Mongo driver handles primary discovery + failover, so the app code barely changed.

> ⚠️ **Compass note:** connect to a single node with `mongodb://localhost:27018/?directConnection=true` (without `directConnection`, Compass tries to reach `mongo2`/`mongo3` by their internal Docker names, which don't resolve from your host).

---

## Layer 5 — Self-hosted storage (MinIO) + presigned serving  🚧 *(step 2)*

**Problem:** video/thumbnail files were on **Cloudinary** (a managed vendor). Goal: own the media pipeline with open-source parts — understand object storage, CDNs, presigned URLs, and transcoding instead of relying on a black box. (Honest note: Cloudinary already did all this; this is a **learning/resume** layer and the most optional one.)

**Concept (4 pieces):**
- **Object storage (MinIO)** — a self-hosted, **S3-compatible** blob store. Files = **objects** in **buckets**, each with a **key** (its name). MinIO is *software you run* (data on *your* disk) — not a vendor holding your data, and the S3 API is portable across providers → the opposite of lock-in.
- **Presigned URLs** — the app *authorizes* (mints a time-limited signed link); the **browser fetches bytes directly** from MinIO. The app never becomes a byte-pipe.
- **CDN** — edge cache for files (same principle as Redis caching, but for big files, geographically). Simulated locally with an Nginx caching proxy. *(pending)*
- **Transcoding** — FFmpeg work is slow/CPU-heavy, so it runs asynchronously in the **Layer 6 video worker**. The first implementation emits one H.264/AAC MP4; adaptive HLS/DASH renditions remain future work.

### Decisions

| Decision | Chosen | Why |
|---|---|---|
| Scope (transcoding) | **HLS VOD renditions in Layer 6** | FFmpeg is CPU-heavy, so upload stores a private original and returns while the worker creates switchable renditions and playlists. |
| How bytes move | **public CDN URLs; private HLS through membership-checked API routes** | Public media avoids the API byte path. Private manifests and segments are authorized individually; legacy direct files can still use presigned URLs. |
| Replace vs coexist with Cloudinary | **full replace** (staged) | cleanest end-state, no two-storage "split brain". Staged: video/thumbnail first, avatars next. |
| CDN (local) | **Nginx caching proxy in front of MinIO** *(pending)* | teaches edge-caching with no cloud account. |

### Key code (step 1)

- [`src/utils/storage.js`](src/utils/storage.js) — the S3 client + helpers. The internal client (`minio:9000`) uploads objects. `resolve_media_url` returns legacy Cloudinary URLs unchanged and turns public MinIO keys into stable Nginx `/media/` URLs. Legacy private MP4s use short-lived presigned URLs; new private HLS goes through membership-checked API routes:
```js
export const resolve_media_url = (value) => {
  if (!value) return value;
  if (/^https?:\/\//i.test(value)) return value; // legacy Cloudinary URL
  return public_media_url(value); // MinIO key -> stable public CDN URL
};
```
- [`docker-compose.yml`](docker-compose.yml) — MinIO has a public `videos` bucket, private `members` bucket, and private `video-uploads` staging bucket created by `minio-init`.
- [`src/controllers/video.controllers.js`](src/controllers/video.controllers.js) — upload stores the original key in `source_key` and the public thumbnail key in `thumbnail`. Once transcoding succeeds, the worker stores the final public/private output key in `video_file`; playback resolves that key according to visibility.

### The presigned-in-Docker gotcha (important)
A presigned URL embeds the host it was signed for. If we signed with the internal name `minio:9000`, the **browser couldn't resolve it**. So `storage.js` keeps a *second* client bound to `MINIO_PUBLIC_ENDPOINT=localhost:9000` purely for minting URLs. The `members` bucket stays **private**; public media uses stable URLs routed through Nginx's cache.

### Pending (step 2)
- Nginx caching proxy as the "CDN" in front of MinIO.
- Avatars/cover images → MinIO (completes "full replace"); ripples into the user-profile aggregation pipelines.
- Duration probing via ffprobe and adaptive HLS rendition transcoding are implemented in **Layer 6**. DASH packaging remains future work.

**Payoff:** you now own storage + delivery with open-source parts and can articulate **build-vs-buy** vs a managed service — a stronger story than "I called Cloudinary's API."

### Step 2 — CDN cache, public/private split, avatar migration & members-only

**The `region` fix (presigned-in-Docker, part 2).** `stream` returned `Cannot GET …/video/<key>.mp4`. Cause: `presignedGetObject` needs the bucket **region**; with none set it tries to *fetch* it from the endpoint first. The `minioPublic` client points at `localhost:9000`, but it runs **inside** the server container → `localhost` = the container itself → **nothing listening → `ECONNREFUSED`** → signing throws → `resolve_media_url` fell back to the bare **key** → `res.redirect` sent a **relative** path → 404. Fix: set `region:"us-east-1"` on the client so signing is **pure local math**, no network call. *Lesson: `localhost` means "whoever is speaking"; inside a container it is NOT the host.*

**The big tension — presigned URLs vs a CDN cache.** A cache keys files by **URL**. Presigned URLs carry a fresh `?X-Amz-Signature=…` **every time**, so:
- cache by full URL → every URL unique → **0% hit rate** (useless);
- cache by path only → it hits, but then serves the file to **anyone** with the path, even expired/forged signatures → **presigning's protection is gone**.

So they **fight each other**. Resolution = ask *what's actually private*: public videos gain **nothing** from presigning (anyone may watch), so the cost (no caching) buys no security. **Decision: public assets get stable, cacheable URLs; presigning is reserved for genuinely private content.**

**Public vs private URL generation (key distinction).**
| | Public bucket `videos` | Private bucket `members` |
|---|---|---|
| Need MinIO to *sign*? | ❌ no — plain string you build | ✅ yes — `presignedGetObject` |
| URL | `http://localhost:8080/media/<key>` (stable, via **Nginx**) | `http://localhost:9000/members/<key>?X-Amz-Signature=…` (unique) |
| Cacheable? | ✅ yes | ❌ no |
| Allowed because | bucket policy = **public-read** (`mc anonymous set download`) | a **valid signature** |

> "Generating a URL with MinIO" = **signing**, and that's **only** for private objects. Public URLs are just the object's address glued onto a fixed base — no SDK call.

**Why a CDN cache at all.** First fetch: `browser → Nginx → MinIO` (Nginx saves a copy); next fetches: `browser → Nginx [cached copy]`, MinIO untouched. Big files watched thousands of times → serve from the edge, don't re-read storage every time. Served via `MEDIA_BASE_URL` = `http://localhost:8080` (**Nginx**, not `:9000`) precisely so Nginx can cache it.

**Two buckets (the public-door / locked-room split).** Making `videos` public-read means members-only files **can't** sit there (anyone could grab them). So members-only **video files** live in a separate **private** `members` bucket (no anonymous policy); their **thumbnails stay public** (shown even when locked).

**Avatars/cover → stable public URL in Mongo.** Chosen over "store key + presign" because avatars appear inside **aggregation pipelines** (comment/subscriber lists) where you can't `await presign()` per row. Store the ready `/media/<key>` URL → pipelines return it as-is. ⚠️ *Caveat:* this bakes the host (`localhost:8080`) into the DB — fine locally; for a real domain you'd store a relative path and prepend the host at read-time.

**Members-only = JWT ↔ presign relay (why both are needed).** A **cookie/JWT only reaches YOUR app**; the file is served by **MinIO**, which never sees the cookie. So:
- **JWT** answers *"is this user a member?"* — checked by your app (`verify_jwt` + a `subscription` lookup).
- **Presigned URL** answers *"may this fetch, to storage that can't read your cookie, happen now?"* — a short-lived signed pass MinIO can verify itself.

The app checks membership **once**, then mints a presign so the browser streams **directly** from MinIO (app never becomes a byte-pipe). Flow: logged in → request members-only video → app checks owner-or-subscriber → if yes, presign; if no → `locked`/`403`. Alternative "stream every byte through the app" is rejected: it melts the app and throws away CDN/offload.
*Membership definition here:* a **subscriber** of the channel (a `subscription` doc with `subscriber = viewer`, `channel = owner`) **or** the owner.

### Decisions (step 2)

| Decision | Chosen | Why |
|---|---|---|
| Serve public media | **stable `/media/<key>` via Nginx cache** (public-read bucket) | presigning buys no security on public content and kills caching; stable URL finally lets the cache hit |
| Avatar/cover storage | **store full public URL in Mongo** | works inside aggregation pipelines with zero per-row work (host-baking caveat accepted) |
| Members-only storage | **separate private `members` bucket + presigned URL** | public-read `videos` can't hold private files; signing gates access without a cookie |
| Members-only gate | **subscription (subscriber or owner)** | reuses the existing subscribe feature as the "membership" |
| Range caching | **Nginx `slice` module** | makes seekable video ranges individually cacheable |

**Payoff (step 2):** can explain the **presign-vs-cache trade-off**, the **public-vs-private** storage split, and the **auth-at-app vs access-at-storage relay** — all common system-design interview themes.

---

## Cross-cutting concepts & clarifications (things we dug into)

- **JWT flow (stateless auth):** login issues a short-lived **access token** + long-lived **refresh token** (set as `httpOnly` cookies); `verify_jwt` middleware verifies the access token on each request and sets `req.user`; refresh uses a DB-stored refresh token so it can be revoked (logout). See [`src/middlewares/auth.middleware.js`](src/middlewares/auth.middleware.js) and [`src/models/user.model.js`](src/models/user.model.js). *(Known bug to fix: the refresh handler destructures `new_refresh_token`, but the helper returns `refresh_token` → it's `undefined`.)*
- **Redis key–value:** the key is the whole string `video:<id>:views`; the value is the number. The `id` is just glued into the key to make it unique. `view_key()` in [`src/utils/views.js`](src/utils/views.js) builds the key; `INCR` manages the value.
- **`scanStream` ≠ Redis Streams.** It's an **ioredis helper** that runs the Redis **`SCAN`** command as a Node stream (incremental, non-blocking key iteration). We use it instead of `KEYS` because `KEYS` blocks the whole server. Nothing to do with `XREAD`/Streams.
- **Cloudinary is already a CDN.** Its delivery URLs are edge-cached globally, so "calling Cloudinary" isn't hitting one far-away box every time. Self-hosting storage + our own CDN is a *learning* layer (Layer 5), not a current need.
- **How `get_video` is called:** nothing calls it directly — Express routes it. [`src/app.js`](src/app.js) mounts the router at `/api/v1/videos`; [`src/routes/video.routes.js`](src/routes/video.routes.js) maps `GET /:id` → `verify_jwt` → `get_video`. Full URL: `GET /api/v1/videos/:id`.

---

## Deployment & hosting — the decision (and why local wins for now)

**Goal:** get real deployment experience for the resume, cheaply, with no big upfront payment.

**Options explored (and why each was dropped):**

| Option | What it is | Verdict |
|---|---|---|
| Oracle Cloud Always Free | free always-on VM (1 GB micro shape) | **too slow** to actually use |
| AWS Lightsail 512 MB | cheap VPS | **too little RAM** — the 5-container stack needs ~1–1.5 GB; 512 MB needs swap and still thrashes |
| Hetzner CX22 (4 GB, ~₹350/mo) | best value VPS | great specs, but needs a **$25 prepaid deposit** → rejected |
| Cloudflare Tunnel | a **secure pipe**, *not* a server | free public URL, but the app still runs on **your laptop** → dies when the laptop sleeps/off |
| Managed-split (Atlas + Upstash + free app host) | DB/cache on free managed tiers | good resume line; keep as a future option |
| **Run locally with Docker Compose** | your laptop *is* the computer | ✅ **chosen for now** |

**Key concept — Cloudflare Tunnel ≠ VPS.** A VPS is a *rented, always-on computer* in a datacenter. A tunnel is just a relay from a machine you already own; it gives **no compute/RAM** of its own. Great for an on-demand demo link, not a substitute for a server.

**The decision: run the whole stack locally.** Docker doesn't care whether it runs in a datacenter or on your desk — the commands and the experience are **identical**. A VPS only adds *"publicly reachable + always-on,"* neither of which is needed just to **learn** the concepts or to **put the project on a resume**. Everything you'd say in an interview ("I containerized a multi-service app — Mongo, Redis, scaled Node replicas behind an Nginx load balancer") is **100% true running locally**.

**Future upgrades (optional, no rewrite needed thanks to statelessness):**
- **Public demo on demand:** add a **Cloudflare Tunnel** over the running local stack → free public link.
- **Student?** GitHub Student Pack → **DigitalOcean $200 credit** = a 2 GB droplet free for ~16 months (the "real VPS" story, zero deposit).
- **Managed-split:** point `DB_URL`/`REDIS_URL` at **MongoDB Atlas** (free) + **Upstash Redis** (free) → adds a managed-services line and shrinks local RAM needs.

---

## Running it locally (the daily loop)

```powershell
cd youtube-clone\youtube_app
copy .env.example .env      # first time only — then fill in real JWT + Cloudinary values
docker compose build        # first time / after code changes
docker compose up -d         # start the whole stack in the background
#   -> open http://localhost:8080   (Nginx is the only entry point)
docker compose down          # stop; DATA IS KEPT in the named volumes
docker compose down -v       # stop AND wipe mongo_data + redis_data
```

> RAM note: the 5 containers want ~1–1.5 GB. On 8 GB+ you're fine. If tight, set `deploy.replicas: 2 → 1` in [`docker-compose.yml`](docker-compose.yml) and it still demonstrates the full pipeline.

---

## Operational gotchas (hit these in real life)

### 1. Two MongoDBs fighting over port 27017

**Symptom:** MongoDB Compass at `mongodb://localhost:27017` shows *different / stale* data than the app actually has.

**Cause:** a **native Windows `mongod`** service already owned host port **27017**, so Compass was talking to *that*, while the app (inside Docker) writes to the **container** mongo over the private network (`mongodb://mongo:27017`). The real data lives in the Docker **`mongo_data` named volume** — never on the host port.

**Fix — Option C (chosen): remap the host port** so the two can coexist:
```yaml
# docker-compose.yml, mongo service
ports:
  - "27018:27017"   # host 27018 -> container 27017
```
Then connect Compass to **`mongodb://localhost:27018`** → the real Docker data. (Alternative: `Stop-Service MongoDB` and keep 27017.)

**Source of truth, ignores host ports entirely:**
```powershell
docker exec -it videotube-mongo mongosh
> use videotube
> db.videos.countDocuments()
```

> ❗ **Never "fix" a viewing mismatch by deleting collections.** The data isn't lost — Compass was just pointed at the wrong `mongod`.

### 2. Applying a `docker-compose.yml` change (rebuild vs restart vs up)

A port mapping is **runtime container config, not part of the image**, so:

| Command | Picks up the compose change? | Rebuild image? |
|---|---|---|
| `docker compose build` | n/a | yes, but **not needed** for a port change |
| `docker compose restart` | ❌ **no** — reuses the old container config | no |
| `docker compose up -d` | ✅ **yes** — recreates only the changed container | only if `build` context changed |

So after editing a port: just `docker compose up -d` (not `restart`). The data volume is untouched by a recreate.

---

## Exploring the new infra (hands-on inspection)

### Redis — the view counter + metadata cache
```powershell
docker exec -it videotube-redis redis-cli
```
```redis
KEYS video:*                 # all our keys
GET  video:<id>:views        # hot counter (a number) — climbs instantly on each view
GET  video:<id>:meta         # cached video doc (JSON) — present after first open
TTL  video:<id>:meta         # countdown to the 60s passive expiry (-2 = gone)
MONITOR                      # LIVE feed of every command — click around the app and watch INCR/GET/SET/DEL
```

**Watch write-behind end-to-end:** open a video a few times → `GET …:views` climbs, but Mongo's `views` field is unchanged (buffered in Redis). Wait ~30s (the flusher) → the Redis key **disappears** (atomic `GETDEL`) and Mongo's `views` **jumps** by exactly that amount (`$inc`).

**Watch cache-aside:** first open of a video = **miss** (Mongo queried, `…:meta` set); open again within 60s = **hit** (served from Redis). **Like/dislike** the video → `…:meta` is **deleted** (active invalidation), so the next read rebuilds it fresh.

### Mongo — the source of truth
```powershell
docker exec -it videotube-mongo mongosh
> use videotube
> show collections          # users, videos, likes, comments, ...
> db.videos.find().limit(1)
```

---

## Concept clarifications (Q&A we worked through — revision notes)

Short answers to the exact confusions that came up while exploring. Read these when a concept feels fuzzy again.

### 1. "Buffer" vs "cache" — why views are *flushed* but metadata is just *deleted*
The deciding question: **if this Redis key vanished, is any data lost?**

| | View counter `…:views` | Meta cache `…:meta` |
|---|---|---|
| Where the data is *born* | **in Redis** (the `INCR`s) | **in Mongo** (Redis holds a copy) |
| Does Mongo already have it? | ❌ not until flushed | ✅ always (source of truth) |
| Just `DEL` the key → | 💥 views **lost** | 😎 nothing lost |
| So it leaves Redis via | **flush = `GETDEL`** (move it to Mongo first) | **plain delete** (TTL or invalidation) |

- **View counter = a write buffer.** New data lives in Redis → must be *moved* to Mongo (`GETDEL` = read + write to Mongo + clear) or it's gone.
- **Meta cache = a disposable read copy.** The real doc is permanently in Mongo → deleting the copy loses nothing → nothing to flush.

> One-liner: *view counter is a write buffer (flush it); meta cache is a read copy (drop it).*

### 2. The meta cache does NOT live forever
It leaves Redis two ways: **passive TTL** (auto-expires after `META_TTL_SECONDS = 60`) or **active invalidation** (deleted immediately on like/dislike). Next `get_video` rebuilds it from Mongo. It's short-lived, never permanent.

### 3. Invalidation = *delete*, not *update* (cache-aside, lazy rebuild)
On like/dislike we **delete** the cached copy — we do **not** write a fresh one. The fresh copy is rebuilt **lazily on the next read**:
1. Like → Mongo updated → `invalidate_video_cache(id)` → `DEL video:<id>:meta`.
2. Next `get_video` → cache **miss** → read Mongo (now updated) → re-cache.
3. The view after that → cache **hit** with fresh data.

`redis.del` on a **missing key is a harmless no-op** (returns `0`, no error) — that's why we never need the key to already exist. This is the **cache-aside / invalidation** pattern; the alternative (**write-through** = push a fresh copy on every write) is valid too but riskier (can cache half-updated objects, races) and wastes work if nobody reads the video again. We chose "delete + rebuild on demand."

### 4. Likes/dislikes are stored in **Mongo**, not Redis
Redis's *only* role in a like/dislike is deleting the stale `…:meta` copy. The durable, relational data (`likes`/`dislikes` arrays + `likes_count`/`dislikes_count`) lives in Mongo — because it must be durable and is used for "did *I* like this?" checks. (Contrast: the view counter went to Redis precisely because it's high-frequency and loss-tolerant.)

### 5. `MONITOR` shows **commands received**, not **data changed**
Hitting like always prints `"DEL" "video:<id>:meta"` in `MONITOR` even if the key wasn't there — because the app *unconditionally sends* the `DEL`. `MONITOR` logs what Redis was *asked* to do, not whether anything changed. The `0` (nothing deleted) vs `1` (deleted) return value isn't shown by `MONITOR`. (And usually the key *was* there, since opening the video cached it first.)

### 6. MinIO: ports 9000 vs 9001 (and host:container publishing)
A port is a **numbered door** where a service listens. MinIO opens **two**: **9000 = the S3 API** (machines + the browser downloading files) and **9001 = the web console** (a human dashboard at `http://localhost:9001`). Those doors live *inside the container*; `"9000:9000"` **publishes** them — left = **your laptop (host)**, right = **container**. We publish 9000 so the browser can fetch files via presigned URLs, and 9001 so you can click around the console. (The app itself does NOT use the published 9000 — it reaches MinIO internally as `minio:9000`.)

### 7. Why TWO MinIO clients (`minio` vs `minioPublic`)
Same MinIO, two different **addresses**, chosen by **who uses the result**:
- `minio` → endpoint **`minio:9000`** (internal Docker name). Used **by the app** for **uploads (`fPutObject`) and deletes (`removeObject`)** — traffic that never leaves Docker.
- `minioPublic` → endpoint **`localhost:9000`**. Used **only** to **generate presigned URLs (`presignedGetObject`)**, because a presigned URL *bakes in* whatever host its client was configured with, and the **browser is outside Docker** — it can't resolve `minio`, but it *can* reach `localhost`.

Analogy: tell a coworker *inside the building* "go to room **Minio**"; tell a visitor *on the street* the **street address** "localhost, door 9000." Same room, different address by audience.

### 8. A presigned URL literally contains the endpoint host
It looks like `http://localhost:9000/videos/<key>?X-Amz-Signature=...&X-Amz-Expires=3600`. The `localhost:9000` is there *because* it was signed by `minioPublic`. ⚠️ On a real server you'd set `MINIO_PUBLIC_ENDPOINT` to the public domain (e.g. `storage.mysite.com`) and the URLs would contain that instead — **code unchanged, just the env var.**

### 9. Two different meanings of "private"
When we say MinIO/the bucket is "private," that's really **two** things stacked:
1. **Network reachability** — the name `minio` only resolves *inside* Docker (Docker DNS); the browser can't find it. → why the URL needs `localhost`/a public host.
2. **Authorization** — the bucket won't serve objects without a **valid signature**. → why we need a *presigned* URL at all.
The presigned URL solves **both**: a reachable host **and** a valid signature.

### 10. Key vs URL, bucket naming, and SSL
- **Key** = the object's permanent name/path in the bucket (e.g. `video/<uuid>.mp4`); this is what's stored in **Mongo**. It is **not** clickable.
- **Presigned URL** = a short-lived clickable link *generated from* the key at read-time (dies after the expiry). `presignedGetObject(bucket, key, expiry)` builds it; the browser opens it and MinIO streams the file directly.
- **Bucket** = an arbitrary top-level container name. `videos` holds **both** videos and image thumbnails, organized by key prefixes (`video/…`, `thumbnail/…`) — the name doesn't restrict content.
- **SSL** (`useSSL`) = the encryption behind `https`. `false` locally (plain http); `true` in production.

---

## Interview one-liners (the payoffs, condensed)

- "Views wrote to Mongo on every playback — a hot-key bottleneck. I moved the counter to Redis and flush to Mongo every 30s with an atomic `GETDEL`, preventing race loss from concurrent increments; a crash between `GETDEL` and MongoDB can still lose a batch."
- "`get_video` joined to users on every view, so I added cache-aside in Redis with a 60s TTL and active invalidation on like/dislike."
- "Because identity is in the JWT and shared state is in Redis/Mongo, the app is stateless — so scaling to N replicas behind Nginx was a config change, not a rewrite."
- "A view-count can lose ~30s on a Redis crash, which is fine; I'd never use write-behind for payments because money needs durability."
- "The stack is fully containerized with Docker Compose, so it runs identically on my laptop or any VPS — the only difference is a public IP, not the architecture."
- "I debugged a port clash where a native MongoDB and the containerized one both wanted 27017 — the app was writing to the Docker volume while Compass read the native server; I remapped the host port to 27018 to disambiguate."

---

*Keep appending a section per layer as you build. This file is your architecture story — update it the moment a decision is made, while the reasoning is fresh.*


The full path of one request

browser
  │  http://localhost:8080
  ▼
host port 8080  ──(docker "8080:80")──►  nginx container, port 80   ← Nginx is listening here
                                             │  proxy_pass http://server:8000
                                             ▼
                                   server replica (1 or 2), port 8000   ← your Node app
                                             │
                                   ┌─────────┴──────────┐
                                   ▼                    ▼
                         mongo container:27017   redis container:6379



At docker compose up, the 2 server replicas start, then nginx. Nginx listens on port 80 (published to your host as 8080). When a request hits it, Nginx resolves the name server via Docker's built-in DNS at 127.0.0.11 (which it re-checks every 10s), and because the name is in a variable, it re-resolves per request and round-robins across the replicas' IPs. It then forwards the request out to the chosen replica on port 8000 (proxy_pass), adding X-Real-IP/X-Forwarded-For/etc. so the backend still knows the original client. A proxy_read_timeout of 300s (up from the 60s default) gives big uploads/streams room to finish.


Docker's resolver is a lookup service (name → IPs); it never moves traffic. Nginx is the reachable front door that actually receives the user's request, picks a replica (using the resolver's answer), and relays the traffic — plus it adds health-awareness, headers, timeouts, and size limits that raw DNS can't. The phone book can't connect your call; the receptionist does.
Docker's DNS rotates the order of the IPs it returns on each lookup (that's "DNS round-robin").



Docker runs one embedded DNS server, reachable from every container at 127.0.0.11. Its job: translate names → IPs — your service names to their container IPs (and forward external names to the real internet DNS). That single mechanism is what powers both mongodb://mongo:27017 and Nginx finding the server replicas.