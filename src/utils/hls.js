const VIDEO_BITRATES = new Map([
  [240, 400_000],
  [360, 800_000],
  [480, 1_400_000],
  [720, 2_800_000],
  [1080, 5_000_000],
]);

export function buildRenditions(width, height, hasAudio) {
  const evenHeight = Math.floor(height / 2) * 2;
  if (!Number.isFinite(width) || width < 2 || evenHeight < 2) {
    throw new Error("Video dimensions must be valid positive even-sized values");
  }

  const heights = [240, 360, 480, 720, 1080].filter(
    (renditionHeight) => renditionHeight <= evenHeight
  );
  if (heights.length === 0) heights.push(evenHeight);

  return heights.map((renditionHeight) => {
    const videoBitrate =
      VIDEO_BITRATES.get(renditionHeight) ||
      Math.max(300_000, Math.round(renditionHeight * 2_000));
    const audioBitrate = hasAudio ? 128_000 : 0;

    return {
      name: `${renditionHeight}p`,
      width: Math.max(
        2,
        Math.floor(((width * renditionHeight) / height) / 2) * 2
      ),
      height: renditionHeight,
      videoBitrate,
      bandwidth: Math.ceil(videoBitrate * 1.07) + audioBitrate,
    };
  });
}

export function buildMasterPlaylist(renditions) {
  return [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    ...renditions.flatMap((rendition) => [
      `#EXT-X-STREAM-INF:BANDWIDTH=${rendition.bandwidth},RESOLUTION=${rendition.width}x${rendition.height}`,
      `${rendition.name}/playlist.m3u8`,
    ]),
    "",
  ].join("\n");
}

export function hlsContentType(filePath) {
  if (filePath.endsWith(".m3u8")) return "application/vnd.apple.mpegurl";
  if (filePath.endsWith(".ts")) return "video/mp2t";
  return "application/octet-stream";
}
