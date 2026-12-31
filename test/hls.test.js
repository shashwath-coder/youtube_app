import test from "node:test";
import assert from "node:assert/strict";

import { buildMasterPlaylist, buildRenditions } from "../src/utils/hls.js";

test("renditions never upscale and preserve even aspect-ratio dimensions", () => {
  const renditions = buildRenditions(1920, 1080, true);

  assert.deepEqual(
    renditions.map(({ name, width, height }) => ({ name, width, height })),
    [
      { name: "240p", width: 426, height: 240 },
      { name: "360p", width: 640, height: 360 },
      { name: "480p", width: 852, height: 480 },
      { name: "720p", width: 1280, height: 720 },
      { name: "1080p", width: 1920, height: 1080 },
    ]
  );
  assert.ok(renditions.every(({ bandwidth }) => bandwidth > 128_000));
});

test("small source videos produce one even-sized rendition without upscaling", () => {
  const renditions = buildRenditions(320, 239, false);

  assert.deepEqual(renditions, [
    {
      name: "238p",
      width: 318,
      height: 238,
      videoBitrate: 476_000,
      bandwidth: 509_321,
    },
  ]);
});

test("master playlist points at each generated rendition playlist", () => {
  const renditions = buildRenditions(1280, 720, true);
  const playlist = buildMasterPlaylist(renditions);

  assert.match(playlist, /^#EXTM3U\n#EXT-X-VERSION:3\n/);
  assert.match(playlist, /#EXT-X-STREAM-INF:BANDWIDTH=\d+,RESOLUTION=426x240\n240p\/playlist\.m3u8/);
  assert.match(playlist, /#EXT-X-STREAM-INF:BANDWIDTH=\d+,RESOLUTION=1280x720\n720p\/playlist\.m3u8/);
});
