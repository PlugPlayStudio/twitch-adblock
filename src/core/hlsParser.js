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

export function extractChannelFromUrl(url) {
  if (typeof url === 'string') {
    const match = url.match(/\/api\/(?:v\d+\/)?channel\/hls\/([a-z0-9_]{1,25})\.m3u8/i);
    if (match) {
      return match[1].toLowerCase();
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
      // Only explicit ",live" confirms live exit across a discontinuity inside an active ad range.
      return next.toLowerCase().includes(',live');
    }
    if (!next.startsWith('#')) {
      return false;
    }
  }
  return false;
}

function isLlhlsTrailingTag(line) {
  return (
    line.startsWith('#EXT-X-PART:') ||
    line.startsWith('#EXT-X-PRELOAD-HINT:') ||
    line.startsWith('#EXT-X-RENDITION-REPORT:')
  );
}

function isPlaylistTrailingMetadataTag(line) {
  return (
    line.startsWith('#EXT-X-DATERANGE:') ||
    line.startsWith('#EXT-X-SERVER-CONTROL:') ||
    line.startsWith('#EXT-X-PART-INF:') ||
    line.startsWith('#EXT-X-SKIP:') ||
    (line.startsWith('#EXT-X-TWITCH-') && !line.startsWith('#EXT-X-TWITCH-PREFETCH:'))
  );
}

/**
 * Parses a media .m3u8 playlist into header tags, segments, trailing LL-HLS tags, and footer tags.
 */
export function parseMediaPlaylist(manifest) {
  const lines = manifest.split(/\r?\n/);
  const headers = [];
  const segments = [];
  const trailingTags = [];
  const orphanedSegmentTags = [];
  const footers = [];

  let pendingTags = [];
  let mediaSequence = 0;
  let hasExplicitMediaSequence = false;
  let hasInvalidMediaSequence = false;
  let discontinuitySequence = 0;
  let hasExplicitDiscontinuitySequence = false;
  let hasInvalidDiscontinuitySequence = false;
  let targetDuration = null;
  let hasInvalidTargetDuration = false;
  let seenFirstSegment = false;
  let inAdRange = false;
  let seenAdSegmentInRange = false;
  let adRangeRemainingSec = null;
  let adRangeEndMs = null;
  let adTagLines = 0;
  const adRangeIds = [];
  let prevSegmentByteRange = null;
  let sawTrailingPrefetchInPending = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === '') continue;

    if (line.startsWith('#EXT-X-TARGETDURATION:')) {
      const rawVal = (line.split(':')[1] ?? '').trim();
      const parsedDur = Number(rawVal);
      if (!/^\d+$/.test(rawVal) || !Number.isInteger(parsedDur) || parsedDur <= 0) {
        hasInvalidTargetDuration = true;
      } else {
        targetDuration = parsedDur;
      }
      if (!seenFirstSegment) {
        headers.push(line);
      }
      continue;
    }

    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      hasExplicitMediaSequence = true;
      const rawVal = (line.split(':')[1] ?? '').trim();
      const parsedSeq = Number(rawVal);
      if (!/^\d+$/.test(rawVal) || !Number.isInteger(parsedSeq) || parsedSeq < 0) {
        hasInvalidMediaSequence = true;
      } else {
        mediaSequence = parsedSeq;
      }
      if (!seenFirstSegment) {
        headers.push(line);
      }
      continue;
    }

    if (line.startsWith('#EXT-X-DISCONTINUITY-SEQUENCE:')) {
      hasExplicitDiscontinuitySequence = true;
      const rawVal = (line.split(':')[1] ?? '').trim();
      const parsedDisc = Number(rawVal);
      if (!/^\d+$/.test(rawVal) || !Number.isInteger(parsedDisc) || parsedDisc < 0) {
        hasInvalidDiscontinuitySequence = true;
      } else {
        discontinuitySequence = parsedDisc;
      }
      if (!seenFirstSegment) {
        headers.push(line);
      } else {
        pendingTags.push(line);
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
        const idMatch = line.match(/\bID="([^"]+)"/i);
        if (idMatch && !adRangeIds.includes(idMatch[1])) {
          adRangeIds.push(idMatch[1]);
        }
        const isQuartile = /twitch-ad-quartile|X-TV-TWITCH-AD-QUARTILE/i.test(line);
        const durMatch = line.match(/(?:PLANNED-DURATION|DURATION)=([0-9.]+)/i);
        const parsedDur = durMatch ? Number.parseFloat(durMatch[1]) : null;
        const startMatch = line.match(/\bSTART-DATE="([^"]+)"/i);
        const endMatch = line.match(/\bEND-DATE="([^"]+)"/i);
        const startMs = startMatch ? Date.parse(startMatch[1]) : NaN;
        const endMs = endMatch
          ? Date.parse(endMatch[1])
          : Number.isFinite(startMs) && Number.isFinite(parsedDur)
            ? startMs + parsedDur * 1000
            : NaN;

        if (!inAdRange) {
          inAdRange = true;
          seenAdSegmentInRange = false;
          adRangeRemainingSec = Number.isFinite(parsedDur) ? parsedDur : null;
          adRangeEndMs = Number.isFinite(endMs) ? endMs : null;
        } else if (!isQuartile) {
          // Do not let nested quartile sub-tags shrink the parent stitched-ad duration.
          if (Number.isFinite(parsedDur) && (adRangeRemainingSec === null || parsedDur > adRangeRemainingSec)) {
            adRangeRemainingSec = parsedDur;
          }
          if (Number.isFinite(endMs) && (adRangeEndMs === null || endMs > adRangeEndMs)) {
            adRangeEndMs = endMs;
          }
        }
        continue;
      }
      if (line.startsWith('#EXT-X-SCTE35-OUT')) {
        inAdRange = true;
        seenAdSegmentInRange = false;
        adRangeRemainingSec = null;
        adRangeEndMs = null;
        continue;
      }
      if (line.startsWith('#EXT-X-SCTE35-IN')) {
        inAdRange = false;
        seenAdSegmentInRange = false;
        adRangeRemainingSec = null;
        adRangeEndMs = null;
        continue;
      }
      if (line.startsWith('#EXT-X-TWITCH-PREFETCH:')) {
        sawTrailingPrefetchInPending = true;
        if (inAdRange || lineContainsAdTag(line)) {
          // Also drop an immediately preceding PDT tag paired with this ad prefetch URI
          // so it is never left stranded at EOF as a false orphaned segment tag.
          if (pendingTags.length > 0 && pendingTags[pendingTags.length - 1].startsWith('#EXT-X-PROGRAM-DATE-TIME:')) {
            pendingTags.pop();
          }
          continue;
        }
      }
      if (line.startsWith('#EXT-X-DISCONTINUITY') && inAdRange && seenAdSegmentInRange) {
        if (nextSegmentLooksLive(lines, i)) {
          inAdRange = false;
          seenAdSegmentInRange = false;
          adRangeRemainingSec = null;
          adRangeEndMs = null;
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
    const segPdtTag = pendingTags.find((t) => t.startsWith('#EXT-X-PROGRAM-DATE-TIME:'));
    const segPdtParsed = segPdtTag ? Date.parse(segPdtTag.slice(25).trim()) : NaN;
    const segPdtMs = Number.isFinite(segPdtParsed) ? segPdtParsed : null;
    if (
      inAdRange &&
      !tagHasAd &&
      !lineContainsAdTag(line) &&
      segPdtMs !== null &&
      adRangeEndMs !== null &&
      segPdtMs >= adRangeEndMs + 500
    ) {
      inAdRange = false;
      seenAdSegmentInRange = false;
      adRangeRemainingSec = null;
      adRangeEndMs = null;
    }
    const isAd = inAdRange || tagHasAd || lineContainsAdTag(line);

    if (isAd && inAdRange) {
      seenAdSegmentInRange = true;
      if (typeof adRangeRemainingSec === 'number' && Number.isFinite(adRangeRemainingSec)) {
        const extinfLine = pendingTags.find((t) => t.startsWith('#EXTINF:'));
        const segDur = extinfLine ? Number.parseFloat(extinfLine.slice(8).split(',')[0]) : 0;
        if (Number.isFinite(segDur) && segDur > 0) {
          adRangeRemainingSec -= segDur;
          if (adRangeRemainingSec <= 0.05) {
            inAdRange = false;
            seenAdSegmentInRange = false;
            adRangeRemainingSec = null;
          }
        }
      }
    }

    const cleanTags = pendingTags
      .filter((tag) => !lineContainsAdTag(tag) || tag.startsWith('#EXTINF:'))
      .map((tag) => {
        if (tag.startsWith('#EXTINF:') && lineContainsAdTag(tag)) {
          const commaIdx = tag.indexOf(',');
          return commaIdx !== -1 ? `${tag.slice(0, commaIdx + 1)}live` : tag;
        }
        return tag;
      });

    const extinfTag = cleanTags.find((t) => t.startsWith('#EXTINF:'));
    const durRaw = extinfTag ? extinfTag.slice(8).split(',')[0].trim() : '';
    const duration = /^\d+(?:\.\d+)?$/.test(durRaw) ? Number(durRaw) : null;
    const pdtTag = cleanTags.find((t) => t.startsWith('#EXT-X-PROGRAM-DATE-TIME:'));
    const pdtParsed = pdtTag ? Date.parse(pdtTag.slice(25).trim()) : NaN;
    const pdtMs = Number.isFinite(pdtParsed) ? pdtParsed : null;
    const brTag = cleanTags.find((t) => t.startsWith('#EXT-X-BYTERANGE:'));
    let byteRange = null;
    let resolvedByteRangeTag = null;
    let hasUnresolvedImplicitByterange = false;
    if (brTag) {
      const brMatch = brTag.slice(17).trim().match(/^(\d+)(?:@(\d+))?$/);
      if (brMatch) {
        const brLen = Number(brMatch[1]);
        const isExplicit = brMatch[2] !== undefined;
        const brOffset = isExplicit
          ? Number(brMatch[2])
          : (prevSegmentByteRange && prevSegmentByteRange.uri === line ? prevSegmentByteRange.endOffset : null);
        if (brLen > 0 && brOffset !== null) {
          prevSegmentByteRange = { uri: line, endOffset: brOffset + brLen };
          byteRange = `${brLen}@${brOffset}`;
          if (!isExplicit) {
            resolvedByteRangeTag = `#EXT-X-BYTERANGE:${brLen}@${brOffset}`;
          }
        } else {
          prevSegmentByteRange = null;
          byteRange = `${brLen}@seg${segments.length}`;
          hasUnresolvedImplicitByterange = true;
        }
      } else {
        prevSegmentByteRange = null;
      }
    } else {
      prevSegmentByteRange = null;
    }

    segments.push({
      tags: cleanTags,
      uri: line,
      isAd,
      duration,
      pdtMs,
      byteRange,
      resolvedByteRangeTag,
      hasUnresolvedImplicitByterange,
    });

    pendingTags = [];
    sawTrailingPrefetchInPending = false;
  }

  const hasRetainedLlhlsTrailingTag = pendingTags.some((t) => isLlhlsTrailingTag(t) && !lineContainsAdTag(t));
  const hasTrailingPartOrPrefetch =
    sawTrailingPrefetchInPending ||
    pendingTags.some((t) => t.startsWith('#EXT-X-TWITCH-PREFETCH:') || isLlhlsTrailingTag(t));
  for (const tag of pendingTags) {
    if (isLlhlsTrailingTag(tag) && !lineContainsAdTag(tag)) {
      trailingTags.push(tag);
    } else if (isPlaylistTrailingMetadataTag(tag) && !lineContainsAdTag(tag)) {
      trailingTags.push(tag);
    } else if (
      hasTrailingPartOrPrefetch &&
      (tag.startsWith('#EXT-X-PROGRAM-DATE-TIME:') || tag === '#EXT-X-DISCONTINUITY')
    ) {
      // Retain paired PDT/DISCONTINUITY only when a retained LL-HLS trailing tag
      // still exists; otherwise omit it so removing #EXT-X-TWITCH-PREFETCH never
      // leaves a stranded segment-scoped tag on re-validation.
      if (!inAdRange && hasRetainedLlhlsTrailingTag) {
        trailingTags.push(tag);
      }
      continue;
    } else if (!tag.startsWith('#EXT-X-TWITCH-PREFETCH:') && !lineContainsAdTag(tag)) {
      orphanedSegmentTags.push(tag);
    }
  }

  const adSegments = segments.reduce((count, seg) => count + (seg.isAd ? 1 : 0), 0);
  return {
    headers,
    segments,
    trailingTags,
    adRangeActiveAtEnd: inAdRange,
    trailingAdPartialCount: inAdRange
      ? trailingTags.filter((tag) => tag.startsWith('#EXT-X-PART:')).length
      : 0,
    orphanedSegmentTags,
    footers,
    mediaSequence,
    hasExplicitMediaSequence,
    discontinuitySequence,
    hasExplicitDiscontinuitySequence,
    targetDuration,
    hasInvalidTargetDuration,
    hasInvalidMediaSequence,
    hasInvalidDiscontinuitySequence,
    adTagLines,
    adSegments,
    adRangeIds,
  };
}

export function inspectMediaAds(manifest, parsedPrimary = null) {
  const parsed = parsedPrimary || parseMediaPlaylist(manifest);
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
    line.startsWith('#EXT-X-MAP:') ||
    line.startsWith('#EXT-X-PART:') ||
    line.startsWith('#EXT-X-PRELOAD-HINT:') ||
    line === '#EXT-X-GAP'
  );
}

/**
 * Validates structural and basic playback properties of a media HLS playlist.
 */
export function validateMediaPlaylist(manifest) {
  if (typeof manifest !== 'string') {
    return { valid: false, reason: 'not-a-string', segmentCount: 0 };
  }
  const firstNonEmpty = manifest.split(/\r?\n/).find((l) => l.trim().length > 0)?.trim();
  if (firstNonEmpty !== '#EXTM3U') {
    return { valid: false, reason: 'missing-extm3u', segmentCount: 0 };
  }

  const parsed = parseMediaPlaylist(manifest);
  if (parsed.hasInvalidTargetDuration || parsed.targetDuration === null) {
    return { valid: false, reason: 'invalid-target-duration', segmentCount: parsed.segments.length };
  }
  if (parsed.hasInvalidMediaSequence || parsed.hasInvalidDiscontinuitySequence) {
    return { valid: false, reason: 'invalid-sequence-tag', segmentCount: parsed.segments.length };
  }
  if (parsed.orphanedSegmentTags.length > 0) {
    return { valid: false, reason: 'orphaned-segment-tags', segmentCount: parsed.segments.length };
  }
  if (parsed.segments.length === 0) {
    return { valid: false, reason: 'no-segments', segmentCount: 0 };
  }

  for (const seg of parsed.segments) {
    if (!seg.uri || seg.uri.startsWith('#')) {
      return { valid: false, reason: 'invalid-segment-uri', segmentCount: parsed.segments.length };
    }
    const extinf = seg.tags.find((t) => t.startsWith('#EXTINF:'));
    if (!extinf) {
      return { valid: false, reason: 'missing-extinf', segmentCount: parsed.segments.length };
    }
    const rawDur = extinf.slice(8).split(',')[0].trim();
    const dur = Number(rawDur);
    if (!/^\d+(?:\.\d+)?$/.test(rawDur) || !Number.isFinite(dur) || dur < 0) {
      return { valid: false, reason: 'invalid-extinf-duration', segmentCount: parsed.segments.length };
    }
    const byterange = seg.tags.find((t) => t.startsWith('#EXT-X-BYTERANGE:'));
    if (byterange) {
      const brVal = byterange.slice(17).trim();
      if (!/^\d+(?:@\d+)?$/.test(brVal)) {
        return { valid: false, reason: 'invalid-byterange', segmentCount: parsed.segments.length };
      }
    }
  }

  return { valid: true, reason: null, segmentCount: parsed.segments.length };
}

/**
 * Converts positively classified ad slots to HLS gaps when safe removal would
 * change a live playlist's sequence mapping. Segment slots and timing remain
 * intact, while conforming clients should not load the ad segment URIs.
 */
export function markAdSegmentsAsGaps(manifest, { parsedPrimary = null, primaryBaseUrl = null } = {}) {
  if (typeof manifest !== 'string') return { ok: false, reason: 'not-a-string' };
  const parsed = parsedPrimary || parseMediaPlaylist(manifest);
  if ((parsed.adSegments <= 0 && (parsed.trailingAdPartialCount || 0) <= 0) || parsed.segments.length === 0) {
    return { ok: false, reason: 'no-classified-ad-segments' };
  }
  if (!validateMediaPlaylist(manifest).valid) return { ok: false, reason: 'invalid-primary-playlist' };

  const headers = [...parsed.headers];
  const versionIndex = headers.findIndex((line) => line.startsWith('#EXT-X-VERSION:'));
  if (versionIndex < 0) {
    const extm3uIndex = headers.findIndex((line) => line.trim() === '#EXTM3U');
    headers.splice(extm3uIndex >= 0 ? extm3uIndex + 1 : 0, 0, '#EXT-X-VERSION:6');
  } else {
    const version = Number(headers[versionIndex].slice('#EXT-X-VERSION:'.length));
    if (!Number.isInteger(version) || version < 1) return { ok: false, reason: 'invalid-playlist-version' };
    if (version < 6) headers[versionIndex] = '#EXT-X-VERSION:6';
  }

  const lines = [...headers];
  let gapMarkedCount = 0;
  let gapMarkedPartCount = 0;
  for (const segment of parsed.segments) {
    const tags = segment.tags.map((tag) => {
      if (segment.isAd && tag.startsWith('#EXTINF:')) {
        const duration = tag.slice('#EXTINF:'.length).split(',')[0].trim();
        return `#EXTINF:${duration},`;
      }
      if (segment.isAd && tag.startsWith('#EXT-X-PART:')) {
        gapMarkedPartCount += 1;
        return /(?:^|,)GAP=/i.test(tag)
          ? tag.replace(/(^|,)GAP=(?:YES|NO)(?=,|$)/i, '$1GAP=YES')
          : `${tag},GAP=YES`;
      }
      if (tag.startsWith('#EXT-X-MAP:') || tag.startsWith('#EXT-X-KEY:')) {
        return resolveTagUriAttribute(tag, primaryBaseUrl);
      }
      return tag;
    });
    if (segment.isAd) {
      if (!tags.includes('#EXT-X-GAP')) tags.push('#EXT-X-GAP');
      gapMarkedCount += 1;
    }
    lines.push(...tags, segment.uri);
  }
  for (const tag of parsed.trailingTags) {
    if (parsed.adRangeActiveAtEnd && tag.startsWith('#EXT-X-PRELOAD-HINT:') && /(?:^|[:,])TYPE=PART(?:,|$)/i.test(tag)) {
      continue;
    }
    if (parsed.adRangeActiveAtEnd && tag.startsWith('#EXT-X-PART:')) {
      const gapPart = /(?:^|,)GAP=/i.test(tag)
        ? tag.replace(/(^|,)GAP=(?:YES|NO)(?=,|$)/i, '$1GAP=YES')
        : `${tag},GAP=YES`;
      lines.push(gapPart);
      gapMarkedPartCount += 1;
      continue;
    }
    lines.push(tag);
  }
  lines.push(...parsed.footers);
  const gapManifest = `${lines.join('\n')}\n`;
  const validation = validateMediaPlaylist(gapManifest);
  if (!validation.valid || validation.segmentCount !== parsed.segments.length) {
    return { ok: false, reason: 'gap-playlist-validation-failed' };
  }
  return { ok: true, manifest: gapManifest, gapMarkedCount, gapMarkedPartCount, reason: 'known-ad-segments-marked-as-gaps' };
}

function extractPlaylistSignature(parsed) {
  let hasMap = false;
  let mapExt = null;
  let keyMethod = null;
  let hasKeyIv = false;
  let hasByterange = false;
  let earliestPdtMs = null;
  let latestPdtMs = null;

  const checkLine = (line) => {
    if (line.startsWith('#EXT-X-MAP:')) {
      hasMap = true;
      const uriMatch = line.match(/URI="([^"]+)"/i);
      if (uriMatch) {
        const extMatch = uriMatch[1].match(/\.([a-z0-9]+)(?:[?#]|$)/i);
        if (extMatch) mapExt = extMatch[1].toLowerCase();
      }
    }
    if (line.startsWith('#EXT-X-KEY:')) {
      const m = line.match(/METHOD=([^,\s]+)/i);
      if (m) {
        const method = m[1].toUpperCase();
        if (method === 'NONE') {
          keyMethod = null;
          hasKeyIv = false;
        } else {
          keyMethod = method;
          hasKeyIv = /\bIV=/i.test(line);
        }
      }
    }
    if (line.startsWith('#EXT-X-BYTERANGE:')) {
      hasByterange = true;
    }
    if (line.startsWith('#EXT-X-PROGRAM-DATE-TIME:')) {
      const ts = Date.parse(line.slice(25).trim());
      if (Number.isFinite(ts)) {
        if (earliestPdtMs === null || ts < earliestPdtMs) earliestPdtMs = ts;
        if (latestPdtMs === null || ts > latestPdtMs) latestPdtMs = ts;
      }
    }
  };
  for (const h of parsed.headers) checkLine(h);
  for (const s of parsed.segments) {
    for (const t of s.tags) checkLine(t);
  }
  return { hasMap, mapExt, keyMethod, hasKeyIv, hasByterange, earliestPdtMs, latestPdtMs };
}

function getCodecFamily(codecsStr) {
  if (!codecsStr || typeof codecsStr !== 'string') return null;
  const lower = codecsStr.toLowerCase();
  if (/\bavc1\b/.test(lower)) return 'avc1';
  if (/\b(?:hev1|hvc1)\b/.test(lower)) return 'hevc';
  if (/\bav01\b/.test(lower)) return 'av1';
  return null;
}

function resolveAbsoluteUri(rawUri, baseUrl) {
  if (typeof rawUri !== 'string' || !rawUri) return rawUri;
  if (!baseUrl) return rawUri;
  try {
    return new URL(rawUri, baseUrl).href;
  } catch {
    return rawUri;
  }
}

function resolveTagUriAttribute(tag, baseUrl) {
  if (!baseUrl || typeof tag !== 'string') return tag;
  if (!tag.startsWith('#EXT-X-MAP:') && !tag.startsWith('#EXT-X-KEY:')) return tag;
  return tag.replace(/URI="([^"]+)"/, (_m, rawUri) => `URI="${resolveAbsoluteUri(rawUri, baseUrl)}"`);
}

/**
 * Option B+ Stage 3 Safe Same-Stream Ad Filtering:
 * Strips leading or trailing ad segments ONLY when doing so preserves:
 * 1) Non-empty playable playlists (BUF-002),
 * 2) Exact EXT-X-MEDIA-SEQUENCE & EXT-X-DISCONTINUITY-SEQUENCE progression for kept live segments,
 * 3) Persistent #EXT-X-MAP and #EXT-X-KEY initialization/encryption state,
 * 4) Full structural HLS validity (validateMediaPlaylist).
 * Whenever no safe same-stream modification exists, preserves the original upstream playlist
 * (usedSafeFallback: true) rather than splicing incompatible cross-playlist timelines.
 */
export function rewriteMediaPlaylist(
  manifest,
  {
    strictMode = true,
    primaryBaseUrl = null,
    parsedPrimary = null,
  } = {}
) {
  const primary = parsedPrimary || parseMediaPlaylist(manifest);

  if (primary.segments.length === 0 || primary.adSegments === 0 || !strictMode) {
    return {
      manifest,
      usedSafeFallback: false,
      fallbackReason: null,
      stats: {
        totalSegments: primary.segments.length,
        adSegmentsBefore: primary.adSegments,
        liveSegmentsBefore: primary.segments.length - primary.adSegments,
        swappedCount: 0,
        strippedCount: 0,
        remainingSegments: primary.segments.length,
      },
    };
  }

  const liveSegmentsBefore = primary.segments.length - primary.adSegments;
  if (liveSegmentsBefore === 0) {
    return {
      manifest,
      usedSafeFallback: true,
      fallbackReason: 'empty-strict-playlist-prevented',
      stats: {
        totalSegments: primary.segments.length,
        adSegmentsBefore: primary.adSegments,
        liveSegmentsBefore: 0,
        swappedCount: 0,
        strippedCount: 0,
        remainingSegments: primary.segments.length,
      },
    };
  }

  let headerMapTag = null;
  let headerKeyTag = null;
  for (const h of primary.headers) {
    if (h.startsWith('#EXT-X-MAP:')) {
      headerMapTag = resolveTagUriAttribute(h, primaryBaseUrl);
    } else if (h.startsWith('#EXT-X-KEY:')) {
      const m = h.match(/METHOD=([^,\s]+)/i);
      headerKeyTag = m && m[1].toUpperCase() === 'NONE'
        ? null
        : resolveTagUriAttribute(h, primaryBaseUrl);
    }
  }

  let currentMapTag = headerMapTag;
  let currentKeyTag = headerKeyTag;
  let carriedMapTag = null;
  let carriedKeyTag = null;
  let carriedKeyReset = false;
  let seenKeptLive = false;
  let strippedMiddleSegment = false;
  let leadingStripped = 0;
  let leadingDiscontinuitiesStripped = 0;
  let strippedCount = 0;
  const outputSegments = [];

  for (const segment of primary.segments) {
    let segHadMap = false;
    let segHadKey = false;
    for (const t of segment.tags) {
      if (t.startsWith('#EXT-X-MAP:')) {
        currentMapTag = resolveTagUriAttribute(t, primaryBaseUrl);
        segHadMap = true;
      } else if (t.startsWith('#EXT-X-KEY:')) {
        const km = t.match(/METHOD=([^,\s]+)/i);
        const prevKey = currentKeyTag;
        currentKeyTag = km && km[1].toUpperCase() === 'NONE'
          ? null
          : resolveTagUriAttribute(t, primaryBaseUrl);
        segHadKey = true;
        if (segment.isAd && !seenKeptLive) {
          carriedKeyTag = currentKeyTag;
          carriedKeyReset = currentKeyTag === null && (prevKey !== null || headerKeyTag !== null);
        }
      }
    }

    if (segment.isAd) {
      strippedCount += 1;
      if (!seenKeptLive) {
        leadingStripped += 1;
        if (segment.tags.includes('#EXT-X-DISCONTINUITY')) {
          leadingDiscontinuitiesStripped += 1;
        }
        if (segHadMap) carriedMapTag = currentMapTag;
        if (!segHadKey && carriedKeyTag === null && currentKeyTag !== null) {
          carriedKeyTag = currentKeyTag;
        }
      } else {
        strippedMiddleSegment = true;
      }
      continue;
    }

    if (strippedMiddleSegment) {
      return {
        manifest,
        usedSafeFallback: true,
        fallbackReason: 'middle-segment-sequence-shift-prevented',
        stats: {
          totalSegments: primary.segments.length,
          adSegmentsBefore: primary.adSegments,
          liveSegmentsBefore,
          swappedCount: 0,
          strippedCount: 0,
          remainingSegments: primary.segments.length,
        },
      };
    }

    const outTags = [...segment.tags];
    if (!seenKeptLive) {
      if (leadingStripped > 0) {
        if (segment.hasUnresolvedImplicitByterange) {
          return {
            manifest,
            usedSafeFallback: true,
            fallbackReason: 'unresolved-implicit-byterange',
            stats: {
              totalSegments: primary.segments.length,
              adSegmentsBefore: primary.adSegments,
              liveSegmentsBefore,
              swappedCount: 0,
              strippedCount: 0,
              remainingSegments: primary.segments.length,
            },
          };
        }
        if (segment.resolvedByteRangeTag) {
          const brIdx = outTags.findIndex((t) => t.startsWith('#EXT-X-BYTERANGE:'));
          if (brIdx !== -1) {
            outTags[brIdx] = segment.resolvedByteRangeTag;
          }
        }
      }
      if (carriedMapTag && !outTags.some((t) => t.startsWith('#EXT-X-MAP:'))) {
        outTags.unshift(carriedMapTag);
      }
      if (carriedKeyTag && !outTags.some((t) => t.startsWith('#EXT-X-KEY:'))) {
        outTags.unshift(carriedKeyTag);
      } else if (carriedKeyReset && !outTags.some((t) => t.startsWith('#EXT-X-KEY:'))) {
        outTags.unshift('#EXT-X-KEY:METHOD=NONE');
      }
      carriedMapTag = null;
      carriedKeyTag = null;
      carriedKeyReset = false;
    }
    seenKeptLive = true;
    outputSegments.push({ ...segment, tags: outTags });
  }

  if (outputSegments.length === 0) {
    return {
      manifest,
      usedSafeFallback: true,
      fallbackReason: 'empty-strict-playlist-prevented',
      stats: {
        totalSegments: primary.segments.length,
        adSegmentsBefore: primary.adSegments,
        liveSegmentsBefore,
        swappedCount: 0,
        strippedCount: 0,
        remainingSegments: primary.segments.length,
      },
    };
  }

  const currentOutputFirstSeq = primary.mediaSequence + leadingStripped;
  const finalHeaders = primary.headers
    .filter((line) => {
      if (line.startsWith('#EXT-X-TWITCH-PREFETCH:') && lineContainsAdTag(line)) {
        return false;
      }
      return !lineContainsAdTag(line);
    })
    .map((line) => {
      if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
        return `#EXT-X-MEDIA-SEQUENCE:${currentOutputFirstSeq}`;
      }
      if (line.startsWith('#EXT-X-DISCONTINUITY-SEQUENCE:')) {
        return `#EXT-X-DISCONTINUITY-SEQUENCE:${primary.discontinuitySequence + leadingDiscontinuitiesStripped}`;
      }
      return line;
    });

  if (leadingDiscontinuitiesStripped > 0 && !primary.hasExplicitDiscontinuitySequence) {
    const seqIdx = finalHeaders.findIndex((l) => l.startsWith('#EXT-X-MEDIA-SEQUENCE:'));
    const discLine = `#EXT-X-DISCONTINUITY-SEQUENCE:${primary.discontinuitySequence + leadingDiscontinuitiesStripped}`;
    if (seqIdx !== -1) {
      finalHeaders.splice(seqIdx + 1, 0, discLine);
    } else {
      finalHeaders.push(discLine);
    }
  }

  if (leadingStripped > 0 && !primary.hasExplicitMediaSequence) {
    const targetIdx = finalHeaders.findIndex((l) => l.startsWith('#EXT-X-TARGETDURATION:'));
    const seqLine = `#EXT-X-MEDIA-SEQUENCE:${currentOutputFirstSeq}`;
    if (targetIdx !== -1) {
      finalHeaders.splice(targetIdx + 1, 0, seqLine);
    } else {
      finalHeaders.push(seqLine);
    }
  }

  const lines = [...finalHeaders];
  for (const seg of outputSegments) {
    lines.push(...seg.tags, seg.uri);
  }
  lines.push(...primary.trailingTags, ...primary.footers);

  const candidateManifest = `${lines.join('\n')}\n`;
  if (!validateMediaPlaylist(candidateManifest).valid) {
    return {
      manifest,
      usedSafeFallback: true,
      fallbackReason: 'invalid-modified-playlist-prevented',
      stats: {
        totalSegments: primary.segments.length,
        adSegmentsBefore: primary.adSegments,
        liveSegmentsBefore,
        swappedCount: 0,
        strippedCount: 0,
        remainingSegments: primary.segments.length,
      },
    };
  }

  return {
    manifest: candidateManifest,
    usedSafeFallback: false,
    fallbackReason: null,
    stats: {
      totalSegments: primary.segments.length,
      adSegmentsBefore: primary.adSegments,
      liveSegmentsBefore,
      swappedCount: 0,
      strippedCount,
      remainingSegments: outputSegments.length,
    },
  };
}

const TS_PACKET_SIZE = 188;
const TS_SYNC_BYTE = 0x47;
const MPEG_PTS_CLOCK_HZ = 90000;
export const MPEG_TS_WRAP_SECONDS = (2 ** 33) / MPEG_PTS_CLOCK_HZ;

function readUint32BE(bytes, offset) {
  return (
    (bytes[offset] << 24) |
    (bytes[offset + 1] << 16) |
    (bytes[offset + 2] << 8) |
    bytes[offset + 3]
  ) >>> 0;
}

function readInt32BE(bytes, offset) {
  return (
    (bytes[offset] << 24) |
    (bytes[offset + 1] << 16) |
    (bytes[offset + 2] << 8) |
    bytes[offset + 3]
  );
}

function readAscii4(bytes, offset) {
  return String.fromCharCode(
    bytes[offset],
    bytes[offset + 1],
    bytes[offset + 2],
    bytes[offset + 3]
  );
}

function decodePesTimestamp(bytes, offset, expectedTopNibble = null) {
  const b0 = bytes[offset];
  const topNibble = (b0 >> 4) & 0x0f;
  if (expectedTopNibble !== null) {
    if (topNibble !== expectedTopNibble) return null;
  } else if (topNibble !== 0x02 && topNibble !== 0x03 && topNibble !== 0x01) {
    return null;
  }
  if ((b0 & 0x01) !== 1 || (bytes[offset + 2] & 0x01) !== 1 || (bytes[offset + 4] & 0x01) !== 1) {
    return null;
  }
  const value =
    ((b0 & 0x0e) * 536870912) +
    (bytes[offset + 1] * 4194304) +
    ((bytes[offset + 2] & 0xfe) * 16384) +
    (bytes[offset + 3] * 128) +
    ((bytes[offset + 4] & 0xfe) >> 1);
  if (!Number.isFinite(value) || value < 0) return null;
  return value / MPEG_PTS_CLOCK_HZ;
}

/**
 * Computes shortest circular delta between two 33-bit MPEG-TS timestamps (90 kHz clock),
 * handling wraparound across 2^33 / 90000 (~95443.718 s ≈ 26.5 h).
 */
export function computeMpegTsTimestampDeltaSeconds(aSec, bSec) {
  if (!Number.isFinite(aSec) || !Number.isFinite(bSec) || aSec < 0 || bSec < 0) {
    return { deltaSeconds: NaN, wrapped: false };
  }
  const raw = Math.abs(aSec - bSec) % MPEG_TS_WRAP_SECONDS;
  const wrappedDelta = MPEG_TS_WRAP_SECONDS - raw;
  if (wrappedDelta < raw) {
    return { deltaSeconds: wrappedDelta, wrapped: true };
  }
  return { deltaSeconds: raw, wrapped: false };
}

/**
 * Parses fMP4 moov/trak metadata (trackId, handlerType 'vide'/'soun', mdhd timescale)
 * so video and audio tfdt values are never divided by the wrong track's timescale.
 */
export function extractMp4TrackInfo(initBytes) {
  const bytes = initBytes instanceof Uint8Array
    ? initBytes
    : initBytes instanceof ArrayBuffer
      ? new Uint8Array(initBytes)
      : null;
  if (!bytes || bytes.length < 24) {
    return { tracks: [], videoTimescale: null, audioTimescale: null, firstTimescale: null };
  }

  const tracks = [];
  const parseTrak = (start, end) => {
    let trackId = null;
    let handlerType = null;
    let timescale = null;
    const walkTrak = (s, e) => {
      let off = s;
      while (off + 8 <= e) {
        let size = readUint32BE(bytes, off);
        const type = readAscii4(bytes, off + 4);
        let headerSize = 8;
        if (size === 1) {
          if (off + 16 > e) break;
          size = readUint32BE(bytes, off + 8) * 4294967296 + readUint32BE(bytes, off + 12);
          headerSize = 16;
        } else if (size === 0) {
          size = e - off;
        }
        if (size < headerSize || off + size > e) break;
        const body = off + headerSize;
        const boxEnd = off + size;
        if (type === 'tkhd' && body + 20 <= boxEnd) {
          const version = bytes[body];
          const idOff = version === 1 ? body + 20 : body + 12;
          if (idOff + 4 <= boxEnd) trackId = readUint32BE(bytes, idOff);
        } else if (type === 'mdia') {
          walkTrak(body, boxEnd);
        } else if (type === 'hdlr' && body + 12 <= boxEnd) {
          handlerType = readAscii4(bytes, body + 8);
        } else if (type === 'mdhd' && body + 16 <= boxEnd) {
          const version = bytes[body];
          const tsOff = version === 1 ? body + 20 : body + 12;
          if (tsOff + 4 <= boxEnd) {
            const val = readUint32BE(bytes, tsOff);
            if (val > 0) timescale = val;
          }
        }
        off = boxEnd;
      }
    };
    walkTrak(start, end);
    if (timescale !== null) {
      tracks.push({ trackId, handlerType, timescale });
    }
  };

  const walkMoov = (start, end) => {
    let off = start;
    while (off + 8 <= end) {
      let size = readUint32BE(bytes, off);
      const type = readAscii4(bytes, off + 4);
      let headerSize = 8;
      if (size === 1) {
        if (off + 16 > end) break;
        size = readUint32BE(bytes, off + 8) * 4294967296 + readUint32BE(bytes, off + 12);
        headerSize = 16;
      } else if (size === 0) {
        size = end - off;
      }
      if (size < headerSize || off + size > end) break;
      const body = off + headerSize;
      const boxEnd = off + size;
      if (type === 'moov') walkMoov(body, boxEnd);
      else if (type === 'trak') parseTrak(body, boxEnd);
      off = boxEnd;
    }
  };
  walkMoov(0, bytes.length);

  const videoTrack = tracks.find((t) => t.handlerType === 'vide') || null;
  const audioTrack = tracks.find((t) => t.handlerType === 'soun') || null;
  return {
    tracks,
    videoTimescale: videoTrack?.timescale ?? null,
    audioTimescale: audioTrack?.timescale ?? null,
    firstTimescale: tracks[0]?.timescale ?? null,
  };
}

/**
 * Extracts structured video/audio PTS and DTS timestamps (in seconds) from MPEG-TS or fMP4 segments.
 * Never guesses fMP4 timescales: requires either trackInfo (from #EXT-X-MAP init segment) or explicit timescale.
 */
export function extractMediaTimestamps(inputBytes, containerExt = 'ts', { trackInfo = null, timescale = null } = {}) {
  const bytes = inputBytes instanceof Uint8Array
    ? inputBytes
    : inputBytes instanceof ArrayBuffer
      ? new Uint8Array(inputBytes)
      : null;
  const empty = {
    container: String(containerExt || '').toLowerCase().replace(/^\./, '') || null,
    videoPtsSeconds: null,
    videoDtsSeconds: null,
    audioPtsSeconds: null,
    firstPtsSeconds: null,
    decodeTimeSeconds: null,
    compositionOffsetSeconds: null,
  };
  if (!bytes || bytes.length < 16) return empty;
  const ext = empty.container || (bytes[0] === TS_SYNC_BYTE ? 'ts' : '');

  if (ext === 'ts') {
    let startOffset = -1;
    const scanLimit = Math.min(bytes.length - TS_PACKET_SIZE, TS_PACKET_SIZE * 2);
    for (let i = 0; i <= scanLimit; i += 1) {
      if (bytes[i] !== TS_SYNC_BYTE) continue;
      if (i + TS_PACKET_SIZE < bytes.length && bytes[i + TS_PACKET_SIZE] !== TS_SYNC_BYTE) continue;
      startOffset = i;
      break;
    }
    if (startOffset < 0) return empty;

    let videoPts = null;
    let videoDts = null;
    let audioPts = null;
    let firstPts = null;
    for (let off = startOffset; off + TS_PACKET_SIZE <= bytes.length; off += TS_PACKET_SIZE) {
      if (bytes[off] !== TS_SYNC_BYTE) break;
      const pusi = (bytes[off + 1] & 0x40) !== 0;
      if (!pusi) continue;
      const afc = (bytes[off + 3] >> 4) & 0x03;
      if (afc === 0 || afc === 2) continue;
      let pos = off + 4;
      if (afc === 3) pos += 1 + bytes[pos];
      if (pos + 14 > off + TS_PACKET_SIZE) continue;
      if (bytes[pos] !== 0x00 || bytes[pos + 1] !== 0x00 || bytes[pos + 2] !== 0x01) continue;
      const streamId = bytes[pos + 3];
      const isVideo = streamId >= 0xe0 && streamId <= 0xef;
      const isAudio = streamId >= 0xc0 && streamId <= 0xdf;
      if (!isVideo && !isAudio) continue;
      const ptsDtsFlags = (bytes[pos + 7] >> 6) & 0x03;
      if (ptsDtsFlags !== 0x02 && ptsDtsFlags !== 0x03) continue;
      const p = pos + 9;
      if (p + 5 > off + TS_PACKET_SIZE) continue;
      const pts = decodePesTimestamp(bytes, p, ptsDtsFlags);
      if (pts === null) continue;
      let dts = pts;
      if (ptsDtsFlags === 0x03 && p + 10 <= off + TS_PACKET_SIZE) {
        const parsedDts = decodePesTimestamp(bytes, p + 5, 0x01);
        if (parsedDts !== null) dts = parsedDts;
      }
      if (firstPts === null) firstPts = pts;
      if (isVideo && videoPts === null) {
        videoPts = pts;
        videoDts = dts;
      } else if (isAudio && audioPts === null) {
        audioPts = pts;
      }
      if (videoPts !== null && audioPts !== null) break;
    }
    return {
      container: 'ts',
      videoPtsSeconds: videoPts,
      videoDtsSeconds: videoDts,
      audioPtsSeconds: audioPts,
      firstPtsSeconds: firstPts,
      decodeTimeSeconds: videoDts,
      compositionOffsetSeconds: videoPts !== null && videoDts !== null ? videoPts - videoDts : null,
    };
  }

  if (ext === 'm4s' || ext === 'mp4' || ext === 'fmp4') {
    const explicitTs = Number(timescale);
    const hasTrackInfo = Array.isArray(trackInfo?.tracks) && trackInfo.tracks.length > 0;
    if (!hasTrackInfo && (!Number.isFinite(explicitTs) || explicitTs <= 0)) {
      return empty;
    }
    let videoPts = null;
    let videoDts = null;
    let audioPts = null;
    let firstPts = null;
    let firstDecode = null;
    let firstCto = null;

    const parseTraf = (start, end) => {
      let trackId = null;
      let decodeTime = null;
      let cto = null;
      let off = start;
      while (off + 8 <= end) {
        let size = readUint32BE(bytes, off);
        const type = readAscii4(bytes, off + 4);
        let headerSize = 8;
        if (size === 1) {
          if (off + 16 > end) break;
          size = readUint32BE(bytes, off + 8) * 4294967296 + readUint32BE(bytes, off + 12);
          headerSize = 16;
        } else if (size === 0) {
          size = end - off;
        }
        if (size < headerSize || off + size > end) break;
        const body = off + headerSize;
        const boxEnd = off + size;
        if (type === 'tfhd' && body + 8 <= boxEnd) {
          trackId = readUint32BE(bytes, body + 4);
        } else if (type === 'tfdt' && body + 8 <= boxEnd) {
          const version = bytes[body];
          if (version === 0) decodeTime = readUint32BE(bytes, body + 4);
          else if (version === 1 && body + 12 <= boxEnd) {
            decodeTime = readUint32BE(bytes, body + 4) * 4294967296 + readUint32BE(bytes, body + 8);
          }
        } else if (type === 'trun' && body + 12 <= boxEnd) {
          const version = bytes[body];
          const flags = ((bytes[body + 1] << 16) | (bytes[body + 2] << 8) | bytes[body + 3]) >>> 0;
          const sampleCount = readUint32BE(bytes, body + 4);
          if (sampleCount > 0 && (flags & 0x0800) !== 0) {
            let cursor = body + 8;
            if ((flags & 0x0001) !== 0) cursor += 4; // data_offset
            if ((flags & 0x0004) !== 0) cursor += 4; // first_sample_flags
            if ((flags & 0x0100) !== 0) cursor += 4; // sample_duration
            if ((flags & 0x0200) !== 0) cursor += 4; // sample_size
            if ((flags & 0x0400) !== 0) cursor += 4; // sample_flags
            if (cursor + 4 <= boxEnd) {
              cto = version === 1 ? readInt32BE(bytes, cursor) : readUint32BE(bytes, cursor);
            }
          }
        }
        off = boxEnd;
      }
      if (decodeTime === null || !Number.isFinite(decodeTime) || decodeTime < 0) return;
      const matchedTrack = hasTrackInfo
        ? (trackInfo.tracks.find((t) => trackId !== null && t.trackId === trackId) || null)
        : null;
      const ts = matchedTrack?.timescale ?? (Number.isFinite(explicitTs) && explicitTs > 0 ? explicitTs : null);
      if (!ts || ts <= 0) return;
      const dtsSec = decodeTime / ts;
      const ctoSec = cto !== null ? cto / ts : 0;
      const ptsSec = dtsSec + ctoSec;
      if (firstPts === null) {
        firstPts = ptsSec;
        firstDecode = dtsSec;
        firstCto = cto !== null ? ctoSec : null;
      }
      if (matchedTrack?.handlerType === 'vide' && videoPts === null) {
        videoPts = ptsSec;
        videoDts = dtsSec;
      } else if (matchedTrack?.handlerType === 'soun' && audioPts === null) {
        audioPts = ptsSec;
      } else if (!matchedTrack && videoPts === null) {
        videoPts = ptsSec;
        videoDts = dtsSec;
      }
    };

    const walk = (start, end) => {
      let off = start;
      while (off + 8 <= end) {
        let size = readUint32BE(bytes, off);
        const type = readAscii4(bytes, off + 4);
        let headerSize = 8;
        if (size === 1) {
          if (off + 16 > end) break;
          size = readUint32BE(bytes, off + 8) * 4294967296 + readUint32BE(bytes, off + 12);
          headerSize = 16;
        } else if (size === 0) {
          size = end - off;
        }
        if (size < headerSize || off + size > end) break;
        const body = off + headerSize;
        const boxEnd = off + size;
        if (type === 'moof') walk(body, boxEnd);
        else if (type === 'traf') parseTraf(body, boxEnd);
        off = boxEnd;
      }
    };
    walk(0, bytes.length);
    return {
      container: ext,
      videoPtsSeconds: videoPts,
      videoDtsSeconds: videoDts,
      audioPtsSeconds: audioPts,
      firstPtsSeconds: firstPts,
      decodeTimeSeconds: firstDecode,
      compositionOffsetSeconds: firstCto,
    };
  }

  return empty;
}

/**
 * Extracts the first media timestamp (in seconds) from an MPEG-TS or fMP4 segment prefix.
 * Backward-compatible wrapper around extractMediaTimestamps().
 */
export function extractFirstMediaTimestampSeconds(inputBytes, containerExt = 'ts', { timescale = null, trackInfo = null } = {}) {
  const res = extractMediaTimestamps(inputBytes, containerExt, { timescale, trackInfo });
  return res.videoPtsSeconds ?? res.firstPtsSeconds ?? res.audioPtsSeconds ?? null;
}

/**
 * Extracts the video (preferred) or first media mdhd timescale from an fMP4 initialization segment.
 */
export function extractMp4Timescale(initBytes) {
  const info = extractMp4TrackInfo(initBytes);
  return info.videoTimescale ?? info.firstTimescale ?? null;
}
