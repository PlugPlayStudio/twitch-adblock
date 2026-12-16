const AD_MARKERS = [
  'twitch-stitched-ad',
  'stitched-ad',
  'x-tv-twitch-ad',
  'scte35-out',
  'amazon-ad',
  'ext-x-scte35-out',
  'ext-x-twitch-ad',
];

const NON_H264_CODEC_REGEX = /\b(av01|hev1|hvc1)\b/i;

export function hasAdMarkers(manifest) {
  if (typeof manifest !== 'string' || manifest.length === 0) return false;
  const lower = manifest.toLowerCase();
  return AD_MARKERS.some((marker) => lower.includes(marker));
}

export function getMatchedAdMarkers(manifest) {
  if (typeof manifest !== 'string' || manifest.length === 0) return [];
  const lower = manifest.toLowerCase();
  return AD_MARKERS.filter((marker) => lower.includes(marker));
}

export function isMasterPlaylist(manifest) {
  return typeof manifest === 'string' && manifest.includes('#EXT-X-STREAM-INF');
}

export function isMediaPlaylist(manifest) {
  return (
    typeof manifest === 'string' &&
    (manifest.includes('#EXTINF:') || manifest.includes('#EXT-X-TARGETDURATION'))
  );
}

const CHANNEL_SLUG_REGEX = /^[a-z0-9_]{1,25}$/;
const NON_CHANNEL_ROUTES = new Set([
  'directory',
  'settings',
  'p',
  'u',
  'moderator',
  'popout',
  'videos',
  'downloads',
  'jobs',
  'turbo',
  'subscriptions',
  'inventory',
  'drops',
  'wallet',
  'friends',
  'search',
]);

export function extractChannelFromUrl(url) {
  if (typeof url === 'string') {
    const match = url.match(/\/api\/channel\/hls\/([a-z0-9_]{1,25})\.m3u8/i);
    if (match) {
      return match[1].toLowerCase();
    }
  }

  // Fallback for /v1/playlist/... or worker URLs without the channel slug in the path.
  const pathname = globalThis.location?.pathname;
  if (typeof pathname === 'string' && pathname.length > 1) {
    const firstSegment = pathname.replace(/^\/+/, '').split('/')[0]?.toLowerCase() ?? '';
    if (
      firstSegment &&
      !NON_CHANNEL_ROUTES.has(firstSegment) &&
      CHANNEL_SLUG_REGEX.test(firstSegment)
    ) {
      return firstSegment;
    }
  }

  return null;
}

export function extractCodecsFromUrl(url) {
  try {
    const parsed = new URL(url);
    return parsed.searchParams.get('supported_codecs') || '';
  } catch {
    return '';
  }
}

/**
 * Filters out HEVC/AV1 variants from a master playlist when 2K/HEVC is disabled.
 * Falls back to the original manifest if filtering would remove all video variants.
 */
export function filterMasterCodecs(manifest, { allow2kHevc = true } = {}) {
  if (allow2kHevc || !isMasterPlaylist(manifest)) {
    return manifest;
  }

  const lines = manifest.split(/\r?\n/);
  const kept = [];
  let keptVideoVariants = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];

    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const nextLine = lines[i + 1] ?? '';
      const codecsMatch = line.match(/CODECS="([^"]+)"/i);
      const codecsValue = codecsMatch ? codecsMatch[1] : '';
      const isNonH264 = NON_H264_CODEC_REGEX.test(codecsValue);

      if (isNonH264) {
        // Skip both #EXT-X-STREAM-INF and its associated variant URI line.
        if (nextLine && !nextLine.startsWith('#')) {
          i += 1;
        }
        continue;
      }

      keptVideoVariants += 1;
      kept.push(line);
      if (nextLine && !nextLine.startsWith('#')) {
        kept.push(nextLine);
        i += 1;
      }
      continue;
    }

    kept.push(line);
  }

  // Safety guard: never return a master playlist with 0 video variants (prevents Error #4000).
  return keptVideoVariants > 0 ? kept.join('\n') : manifest;
}

function lineContainsAdTag(line) {
  return hasAdMarkers(line);
}

/**
 * Looks ahead from a #EXT-X-DISCONTINUITY inside an ad break to see whether
 * the next segment is explicitly live (without ad tags) or still part of the ad break.
 */
function nextSegmentLooksLive(lines, discontinuityIndex) {
  for (let j = discontinuityIndex + 1; j < lines.length; j += 1) {
    const next = lines[j];
    if (!next) continue;
    if (next.startsWith('#EXT-X-SCTE35-IN')) return true;
    if (lineContainsAdTag(next)) return false;
    if (next.startsWith('#EXTINF:')) {
      const lower = next.toLowerCase();
      // Twitch live segments use ",live"; non-live labels or ad-labeled segments stay in ad range.
      if (lower.includes(',live')) return true;
      return false;
    }
    if (!next.startsWith('#')) {
      return !lineContainsAdTag(next);
    }
  }
  return false;
}

/**
 * Parses a media .m3u8 playlist into header tags, segments, and footer tags.
 */
export function parseMediaPlaylist(manifest) {
  const lines = manifest.split(/\r?\n/);
  const headers = [];
  const segments = [];
  const footers = [];

  let pendingTags = [];
  let mediaSequence = 0;
  let seenFirstSegment = false;
  let inAdRange = false;
  let seenAdSegmentInRange = false;
  let adTagLines = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line === '') continue;

    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      const parsedSeq = Number.parseInt(line.split(':')[1] ?? '0', 10);
      if (Number.isFinite(parsedSeq)) {
        mediaSequence = parsedSeq;
      }
      if (!seenFirstSegment) {
        headers.push(line);
      }
      continue;
    }

    if (line.startsWith('#EXT-X-ENDLIST')) {
      footers.push(line);
      continue;
    }

    if (line.startsWith('#')) {
      if (lineContainsAdTag(line)) {
        adTagLines += 1;
      }
      // Strip ad DATERANGE / SCTE35 tags and track the active ad-break range.
      if (line.startsWith('#EXT-X-DATERANGE:') && lineContainsAdTag(line)) {
        inAdRange = true;
        seenAdSegmentInRange = false;
        continue;
      }
      if (line.startsWith('#EXT-X-SCTE35-OUT')) {
        inAdRange = true;
        seenAdSegmentInRange = false;
        continue;
      }
      if (line.startsWith('#EXT-X-SCTE35-IN')) {
        inAdRange = false;
        seenAdSegmentInRange = false;
        continue;
      }
      if (line.startsWith('#EXT-X-TWITCH-PREFETCH:')) {
        // Strip prefetch directives when inside an ad break or tagged with an ad marker.
        if (inAdRange || lineContainsAdTag(line)) {
          continue;
        }
      }
      if (line.startsWith('#EXT-X-DISCONTINUITY') && inAdRange && seenAdSegmentInRange) {
        // Only exit ad range on discontinuity when the upcoming segment is live (no ad tags).
        if (nextSegmentLooksLive(lines, i)) {
          inAdRange = false;
          seenAdSegmentInRange = false;
        }
      }

      if (!seenFirstSegment && !isSegmentScopedTag(line)) {
        headers.push(line);
      } else {
        pendingTags.push(line);
      }
      continue;
    }

    // Non-comment line is a segment URI.
    seenFirstSegment = true;
    const tagHasAd = pendingTags.some((tag) => lineContainsAdTag(tag));
    const isAd = inAdRange || tagHasAd || lineContainsAdTag(line);

    if (isAd && inAdRange) {
      seenAdSegmentInRange = true;
    }

    // Strip ad-specific metadata tags from the segment's tag list.
    // For #EXTINF tags that carry an ad label, normalize the title to "live" to preserve duration.
    const cleanTags = pendingTags
      .filter((tag) => !lineContainsAdTag(tag) || tag.startsWith('#EXTINF:'))
      .map((tag) => {
        if (tag.startsWith('#EXTINF:') && lineContainsAdTag(tag)) {
          const commaIdx = tag.indexOf(',');
          return commaIdx !== -1 ? `${tag.slice(0, commaIdx + 1)}live` : tag;
        }
        return tag;
      });

    segments.push({
      tags: cleanTags,
      uri: line,
      isAd,
    });

    pendingTags = [];
  }

  const adSegments = segments.reduce((count, seg) => count + (seg.isAd ? 1 : 0), 0);
  return { headers, segments, footers, mediaSequence, adTagLines, adSegments };
}

export function inspectMediaAds(manifest) {
  const parsed = parseMediaPlaylist(manifest);
  const sampleAdLines = [];

  for (const rawLine of manifest.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('#') || !lineContainsAdTag(line)) continue;
    sampleAdLines.push(line.length > 160 ? `${line.slice(0, 157)}...` : line);
    if (sampleAdLines.length >= 6) break;
  }

  return {
    markers: getMatchedAdMarkers(manifest),
    adSegments: parsed.adSegments,
    keptSegments: parsed.segments.length - parsed.adSegments,
    totalSegments: parsed.segments.length,
    adTagLines: parsed.adTagLines,
    sampleAdLines,
  };
}

function isSegmentScopedTag(line) {
  return (
    line.startsWith('#EXTINF:') ||
    line.startsWith('#EXT-X-PROGRAM-DATE-TIME:') ||
    line.startsWith('#EXT-X-DISCONTINUITY') ||
    line.startsWith('#EXT-X-BYTERANGE:') ||
    line.startsWith('#EXT-X-KEY:') ||
    line.startsWith('#EXT-X-MAP:')
  );
}

export function extractLastCleanSegment(manifest) {
  const parsed = parseMediaPlaylist(manifest);
  for (let i = parsed.segments.length - 1; i >= 0; i -= 1) {
    const seg = parsed.segments[i];
    if (!seg.isAd) {
      return { tags: [...seg.tags], uri: seg.uri };
    }
  }
  return null;
}

/**
 * Rewrites an ad-contaminated media playlist:
 * 1) Swaps ad segments with clean segments from `backupManifest` if available.
 * 2) In `strictMode`, strips remaining ad segments and prefetch tags while
 *    preserving EXT-X-DISCONTINUITY and updating EXT-X-MEDIA-SEQUENCE to prevent Error #4000.
 *    Never emits a known ad segment in strictMode; uses `fallbackSegment` (last clean live
 *    segment) if available, or a valid 0-segment live playlist if none exists yet.
 */
export function rewriteMediaPlaylist(
  manifest,
  { backupManifest = null, strictMode = true, fallbackSegment = null } = {}
) {
  const primary = parseMediaPlaylist(manifest);
  const backupSegments = backupManifest
    ? parseMediaPlaylist(backupManifest).segments.filter((seg) => !seg.isAd)
    : [];

  let backupCursor = Math.max(0, backupSegments.length - primary.segments.length);
  let leadingStripped = 0;
  let seenKeptSegment = false;
  let needDiscontinuity = false;
  let strippedCount = 0;
  let swappedCount = 0;

  const outputSegments = [];

  const hasPlaylistAds = hasAdMarkers(manifest);
  // Only strip all prefetch directives when Strict Mode could not swap in clean backup segments.
  const stripAllPrefetch = strictMode && backupSegments.length === 0 && hasPlaylistAds;

  for (const segment of primary.segments) {
    if (!segment.isAd) {
      const tags = stripAllPrefetch
        ? segment.tags.filter((tag) => !tag.startsWith('#EXT-X-TWITCH-PREFETCH:'))
        : [...segment.tags];
      if (needDiscontinuity && !tags.includes('#EXT-X-DISCONTINUITY')) {
        tags.unshift('#EXT-X-DISCONTINUITY');
      }
      needDiscontinuity = false;
      seenKeptSegment = true;
      outputSegments.push({ ...segment, tags });
      if (backupCursor < backupSegments.length) {
        backupCursor += 1;
      }
      continue;
    }

    // Attempt Stage 2 segment swap from clean backup stream.
    const replacement = backupSegments[backupCursor];
    if (replacement) {
      backupCursor += 1;
      swappedCount += 1;
      seenKeptSegment = true;
      const tags = [...replacement.tags];
      if (!tags.includes('#EXT-X-DISCONTINUITY')) {
        tags.unshift('#EXT-X-DISCONTINUITY');
      }
      outputSegments.push({
        tags,
        uri: replacement.uri,
        isAd: false,
      });
      needDiscontinuity = true;
      continue;
    }

    // Stage 3: Strict Mode strips unswapped ad segments.
    if (strictMode) {
      strippedCount += 1;
      if (!seenKeptSegment) {
        leadingStripped += 1;
      } else {
        needDiscontinuity = true;
      }
      continue;
    }

    // Non-strict fallback: keep segment as-is.
    seenKeptSegment = true;
    outputSegments.push(segment);
  }

  // Ensure a discontinuity marker precedes the first kept live segment when leading ads were stripped.
  if (strictMode && leadingStripped > 0 && outputSegments.length > 0) {
    const firstTags = outputSegments[0].tags;
    if (!firstTags.includes('#EXT-X-DISCONTINUITY')) {
      firstTags.unshift('#EXT-X-DISCONTINUITY');
    }
  }

  // Never emit a known ad segment in Strict Mode. If all segments in the window were ads,
  // substitute the last known clean live segment (for mid-rolls) or keep a valid 0-segment
  // HLS live playlist (for pre-rolls) so the player polls again without playing ads.
  if (strictMode && outputSegments.length === 0 && fallbackSegment?.uri) {
    const rawTags = fallbackSegment.tags ?? [];
    const tags = stripAllPrefetch
      ? rawTags.filter((tag) => !tag.startsWith('#EXT-X-TWITCH-PREFETCH:'))
      : [...rawTags];
    if (!tags.includes('#EXT-X-DISCONTINUITY')) {
      tags.unshift('#EXT-X-DISCONTINUITY');
    }
    outputSegments.push({
      tags,
      uri: fallbackSegment.uri,
      isAd: false,
    });
    // Reserve the previous sequence slot for the substituted segment so the next live segment is not skipped.
    leadingStripped = Math.max(0, leadingStripped - 1);
  }

  const finalHeaders = primary.headers
    .filter((line) => {
      if ((stripAllPrefetch || lineContainsAdTag(line)) && line.startsWith('#EXT-X-TWITCH-PREFETCH:')) {
        return false;
      }
      return !lineContainsAdTag(line);
    })
    .map((line) => {
      if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
        return `#EXT-X-MEDIA-SEQUENCE:${primary.mediaSequence + leadingStripped}`;
      }
      return line;
    });

  const lines = [...finalHeaders];
  for (const seg of outputSegments) {
    lines.push(...seg.tags, seg.uri);
  }
  lines.push(...primary.footers);

  return {
    manifest: `${lines.join('\n')}\n`,
    stats: {
      totalSegments: primary.segments.length,
      adSegmentsBefore: primary.adSegments,
      liveSegmentsBefore: primary.segments.length - primary.adSegments,
      swappedCount,
      strippedCount,
      remainingSegments: outputSegments.length,
    },
  };
}
