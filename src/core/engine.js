import {
  extractChannelFromUrl,
  extractCodecsFromUrl,
  filterMasterCodecs,
  hasAdMarkers,
  inspectMediaAds,
  isMasterPlaylist,
  isMediaPlaylist,
  markAdSegmentsAsGaps,
  parseMediaPlaylist,
  rewriteMediaPlaylist,
  validateMediaPlaylist,
} from './hlsParser.js';
import { StateMachine } from './mediaStateMachine.js';
import { MediaContextManager } from './mediaContext.js';
import { PlayerRegistry } from './playerRegistry.js';
import { WorkerRegistry } from './workerRegistry.js';
import { AcquisitionManager } from './acquisitionManager.js';
import { PlaybackManager } from './playbackManager.js';
import { RecoveryManager } from './recoveryManager.js';
import { redactString } from './logger.js';

const GLOBAL_MEDIA_KEYS = new Set(['MediaPlayPause', 'MediaPause', 'MediaPlay', 'MediaStop']);
const PLAYER_SHORTCUT_KEYS = new Set([' ', 'k', 'K']);
const PAUSE_STACK_MAX_FRAMES = 6;

function sanitizePauseStack(rawStack) {
  if (typeof rawStack !== 'string' || !rawStack) return [];
  const frames = [];
  for (const rawLine of rawStack.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line === 'Error') continue;
    if (line.includes('taPauseObserverWrapper')) continue;
    const stripped = line.replace(/\?[^\s):]+/g, '').replace(/#[^\s):]+/g, '');
    frames.push(redactString(stripped).slice(0, 180));
    if (frames.length >= PAUSE_STACK_MAX_FRAMES) break;
  }
  return frames;
}

const TWITCH_CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';
const PROXY_TIMEOUT_MS = 2500;
const CLEAN_MASTER_BUDGET_MS = 1200;
const MAX_CONTIGUOUS_BUFFER_AHEAD_SECONDS = 600;
const MAX_BUFFER_GAP_SEEK_SECONDS = 1;
const CLEAN_MASTER_REACQUIRE_COOLDOWN_MS = 3_500;
const CLEAN_MASTER_PROFILE_COOLDOWN_MS = 20_000;
const QUALITY_RESTORE_COOLDOWN_MS = 10_000;
const QUALITY_RESTORE_MAX_ATTEMPTS = 6;
const QUALITY_RESTORE_HANDOFF_TIMEOUT_MS = 12_000;
const QUALITY_RESTORE_STABILITY_MS = 2_000;
const AD_HOLD_WINDOW_MS = 7000;
const SAFE_WARN_COOLDOWN_MS = 5000;
const SAFE_BUFFER_MARGIN_S = 0.25;
const POST_AD_RECOVERY_MAX_DURATION_MS = 10_000;
const POST_AD_RECOVERY_POLL_MS = 500;
const POST_AD_RECOVERY_MAX_ATTEMPTS = 3;
const POST_AD_RECOVERY_COOLDOWN_MS = 2000;
const POST_AD_PROGRESS_THRESHOLD_S = 0.2;
const POST_AD_AUTO_PAUSE_MAX_RESUMES = 2;
const STALL_MAX_RECOVERY_ATTEMPTS = 2;
const STALL_AUTO_PAUSE_RESUME_DELAY_MS = 2500;
const STALL_RETRY_COOLDOWN_MS = 3000;
const STALL_USER_GESTURE_WINDOW_MS = 5000;
const MEDIA_CAPABILITY_TOTAL_BUDGET_MS = 180;
const MEDIA_CAPABILITY_QUERY_TIMEOUT_MS = 120;
const MEDIA_CAPABILITY_CACHE_LIMIT = 128;
const MEDIA_CAPABILITY_CACHE_TTL_MS = 5 * 60_000;
const MEDIA_CAPABILITY_UNKNOWN_TTL_MS = 1000;
const MEDIA_CAPABILITY_MAX_IN_FLIGHT = 2;
const MEDIA_CAPABILITY_CIRCUIT_FAILURE_LIMIT = 2;
const MEDIA_CAPABILITY_CIRCUIT_OPEN_MS = 10_000;

const CLEAN_MASTER_PROFILES = [
  { id: 'embed', platform: 'web', playerType: 'embed' },
  { id: 'popout', platform: 'web', playerType: 'popout' },
  { id: 'autoplay', platform: 'web', playerType: 'autoplay' },
  { id: 'picture-by-picture', platform: 'web', playerType: 'picture-by-picture' },
  { id: 'android', platform: 'android', playerType: 'site' },
];

const CLEAN_MASTER_TOKEN_QUERY = `
query PlaybackAccessToken_Template($login: String!, $isLive: Boolean!, $platform: String!, $playerType: String!) {
  streamPlaybackAccessToken(
    channelName: $login,
    params: { platform: $platform, playerBackend: "mediaplayer", playerType: $playerType }
  ) @include(if: $isLive) {
    value
    signature
    __typename
  }
}
`.trim();

function resolveManifestUri(rawUri, baseUrl) {
  const trimmed = String(rawUri || '').trim();
  if (!trimmed) return trimmed;
  if (!baseUrl) return trimmed;
  try {
    return new URL(trimmed, baseUrl).href;
  } catch {
    return trimmed;
  }
}

function parseCodecDetails(rawCodecs) {
  if (!rawCodecs || typeof rawCodecs !== 'string') {
    return { raw: null, videoFamily: null, audioFamily: null };
  }
  const tokens = rawCodecs
    .split(',')
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
  let videoFamily = null;
  let audioFamily = null;
  for (const tok of tokens) {
    if (tok.startsWith('avc1') || tok.startsWith('avc3')) {
      videoFamily = 'avc1';
    } else if (tok.startsWith('hev1') || tok.startsWith('hvc1')) {
      videoFamily = 'hevc';
    } else if (tok.startsWith('av01')) {
      videoFamily = 'av01';
    } else if (tok.startsWith('mp4a')) {
      audioFamily = 'mp4a';
    } else if (tok === 'opus' || tok.startsWith('opus.')) {
      audioFamily = 'opus';
    } else if (tok.startsWith('ac-3') || tok.startsWith('ec-3')) {
      audioFamily = 'ac3';
    } else if (tok.startsWith('flac')) {
      audioFamily = 'flac';
    } else if (!videoFamily) {
      videoFamily = 'unknown';
    }
  }
  return { raw: rawCodecs.trim(), videoFamily, audioFamily };
}

function parseMasterRenditions(masterManifest, baseUrl, preferredQuality) {
  const lines = masterManifest.split(/\r?\n/);
  const headerLines = [];
  const mediaTags = [];
  const variants = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) continue;

    if (trimmed.startsWith('#EXT-X-MEDIA:')) {
      const typeMatch = trimmed.match(/TYPE=([A-Z0-9-]+)/i);
      const groupMatch = trimmed.match(/GROUP-ID="([^"]+)"/i);
      const nameMatch = trimmed.match(/NAME="([^"]+)"/i);
      const langMatch = trimmed.match(/LANGUAGE="([^"]+)"/i);
      const uriMatch = trimmed.match(/URI="([^"]+)"/i);
      const resolvedUri = uriMatch ? resolveManifestUri(uriMatch[1], baseUrl) : null;
      const resolvedLine = uriMatch
        ? line.replace(/URI="([^"]+)"/i, `URI="${resolvedUri}"`)
        : line;
      mediaTags.push({
        type: typeMatch ? typeMatch[1].toUpperCase() : null,
        groupId: groupMatch ? groupMatch[1] : null,
        name: nameMatch ? nameMatch[1] : null,
        language: langMatch ? langMatch[1] : null,
        isDefault: /\bDEFAULT=YES\b/i.test(trimmed),
        autoselect: /\bAUTOSELECT=YES\b/i.test(trimmed),
        uri: resolvedUri,
        resolvedLine,
      });
      continue;
    }

    if (trimmed.startsWith('#EXT-X-STREAM-INF:')) {
      let nextIdx = i + 1;
      while (nextIdx < lines.length && !lines[nextIdx].trim()) {
        nextIdx += 1;
      }
      const nextUri = lines[nextIdx];
      if (!nextUri || nextUri.trim().startsWith('#')) continue;
      const videoMatch = trimmed.match(/VIDEO="([^"]+)"/i);
      const nameMatch = trimmed.match(/NAME="([^"]+)"/i);
      const audioMatch = trimmed.match(/AUDIO="([^"]+)"/i);
      const bandwidthMatch = trimmed.match(/BANDWIDTH=(\d+)/i);
      const resMatch = trimmed.match(/RESOLUTION=(\d+)x(\d+)/i);
      const fpsMatch = trimmed.match(/FRAME-RATE=([0-9.]+)/i);
      const codecsMatch = trimmed.match(/CODECS="([^"]+)"/i);
      const video = (videoMatch ? videoMatch[1] : nameMatch ? nameMatch[1] : '').toLowerCase();
      const codecs = codecsMatch ? codecsMatch[1] : null;
      const codecDetails = parseCodecDetails(codecs);
      if (video === 'audio_only' || (codecs && !codecDetails.videoFamily && codecDetails.audioFamily)) {
        i = nextIdx;
        continue;
      }
      const width = resMatch ? Number.parseInt(resMatch[1], 10) : null;
      const height = resMatch ? Number.parseInt(resMatch[2], 10) : null;
      const resolution = resMatch ? `${width}x${height}` : null;
      const parsedFps = fpsMatch ? Number.parseFloat(fpsMatch[1]) : null;
      const audioGroup = audioMatch ? audioMatch[1] : null;
      variants.push({
        streamInfLine: line,
        rawUri: nextUri.trim(),
        resolvedUri: resolveManifestUri(nextUri.trim(), baseUrl),
        video,
        name: nameMatch ? nameMatch[1] : null,
        audioGroup,
        audio: audioGroup,
        bandwidth: bandwidthMatch ? Number.parseInt(bandwidthMatch[1], 10) : 0,
        resolution,
        width,
        height,
        frameRate: Number.isFinite(parsedFps) ? parsedFps : null,
        codecs,
        codecDetails,
      });
      i = nextIdx;
      continue;
    }

    headerLines.push(line);
  }

  const pref = String(preferredQuality || 'chunked').toLowerCase();
  variants.sort((a, b) => {
    const aExact = a.video === pref || (pref === 'chunked' && a.video === 'chunked') ? 1 : 0;
    const bExact = b.video === pref || (pref === 'chunked' && b.video === 'chunked') ? 1 : 0;
    if (aExact !== bExact) return bExact - aExact;
    return b.bandwidth - a.bandwidth;
  });

  return { headerLines, mediaTags, variants };
}

function buildVerifiedMasterManifest(parsedMaster, verifiedVariants) {
  const referencedAudioGroups = new Set(
    verifiedVariants.map((v) => v.audioGroup).filter(Boolean)
  );
  const out = [...parsedMaster.headerLines];
  for (const media of parsedMaster.mediaTags) {
    if (!media.groupId || referencedAudioGroups.size === 0 || referencedAudioGroups.has(media.groupId)) {
      out.push(media.resolvedLine);
    }
  }
  for (const variant of verifiedVariants) {
    out.push(variant.streamInfLine, variant.resolvedUri);
  }
  return `${out.join('\n')}\n`;
}

function normalizePlaylistIdentity(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return '';
  try {
    const parsed = new URL(rawUrl, 'https://localhost');
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return rawUrl.split('?')[0];
  }
}

function resolveMediaPlaylistUris(manifest, baseUrl) {
  if (!baseUrl) return manifest;
  const URI_TAG_RE = /^#(EXT-X-MAP|EXT-X-KEY|EXT-X-PART|EXT-X-PRELOAD-HINT|EXT-X-RENDITION-REPORT):/i;
  return manifest
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        if (URI_TAG_RE.test(trimmed)) {
          return line.replace(/URI="([^"]+)"/i, (_, rawUri) => `URI="${resolveManifestUri(rawUri, baseUrl)}"`);
        }
        return line;
      }
      return resolveManifestUri(trimmed, baseUrl);
    })
    .join('\n');
}

function findEffectiveTag(parsed, segment, prefix) {
  const segTag = segment?.tags?.find((t) => t.startsWith(prefix));
  if (segTag) return segTag;
  const headerTag = parsed?.headerLines?.find((t) => t.startsWith(prefix));
  return headerTag || null;
}

function extractMapInfo(mapTag, baseUrl) {
  if (!mapTag) return null;
  const uriMatch = mapTag.match(/URI="([^"]+)"/i);
  const brMatch = mapTag.match(/BYTERANGE="([^"]+)"/i);
  const rawUri = uriMatch ? uriMatch[1] : '';
  const resolvedUri = rawUri && baseUrl ? resolveManifestUri(rawUri, baseUrl) : rawUri;
  return {
    uri: resolvedUri,
    byteRange: brMatch ? brMatch[1] : null,
    containerExt: resolvedUri ? getSegmentContainerExt(resolvedUri) : '',
  };
}

function areMapUrisEquivalent(primaryUri, cleanUri) {
  if (!primaryUri || !cleanUri) return false;
  if (primaryUri === cleanUri) return true;
  try {
    const pUrl = new URL(primaryUri);
    const cUrl = new URL(cleanUri);
    if (pUrl.origin === cUrl.origin && pUrl.pathname === cUrl.pathname) return true;
    const isTwitchMediaHost = (host) => /(?:^|\.)ttvnw\.net$/i.test(host);
    if (isTwitchMediaHost(pUrl.hostname) && isTwitchMediaHost(cUrl.hostname)) {
      const pBase = pUrl.pathname.split('/').filter(Boolean).pop() || '';
      const cBase = cUrl.pathname.split('/').filter(Boolean).pop() || '';
      if (pBase && pBase === cBase && /\.(mp4|m4s|fmp4|cmfv|cmfa)$/i.test(pBase)) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

function inferFrameRateFromRenditionLabel(label) {
  const m = String(label || '').trim().toLowerCase().match(/^\d{3,4}p(\d{2,3})$/);
  if (!m) return null;
  const fps = Number.parseFloat(m[1]);
  return Number.isFinite(fps) && fps > 0 ? fps : null;
}

function extractKeyInfo(keyTag, baseUrl) {
  if (!keyTag) {
    return { method: 'NONE', keyFormat: 'identity', keyFormatVersions: '1', iv: null, uri: null };
  }
  const methodMatch = keyTag.match(/METHOD=([A-Z0-9-]+)/i);
  const formatMatch = keyTag.match(/KEYFORMAT="([^"]+)"/i);
  const versionsMatch = keyTag.match(/KEYFORMATVERSIONS="([^"]+)"/i);
  const ivMatch = keyTag.match(/\bIV=(0x[0-9a-f]+)/i);
  const uriMatch = keyTag.match(/\bURI="([^"]+)"/i);
  const rawUri = uriMatch ? uriMatch[1] : null;
  return {
    method: methodMatch ? methodMatch[1].toUpperCase() : 'NONE',
    keyFormat: formatMatch ? formatMatch[1].toLowerCase() : 'identity',
    keyFormatVersions: versionsMatch ? versionsMatch[1] : '1',
    iv: ivMatch ? ivMatch[1].toLowerCase() : null,
    uri: rawUri && baseUrl ? resolveManifestUri(rawUri, baseUrl) : rawUri,
  };
}

function getSegmentProgramDateTime(segment, segments, index) {
  if (Number.isFinite(segment?.pdtMs)) return segment.pdtMs;
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    const previous = segments[cursor];
    if (!Number.isFinite(previous?.pdtMs)) continue;
    let derived = previous.pdtMs;
    for (let next = cursor; next < index; next += 1) {
      const duration = Number(segments[next]?.duration);
      if (!Number.isFinite(duration) || duration <= 0) return null;
      derived += duration * 1000;
    }
    return derived;
  }
  return null;
}

function getEffectiveSegmentTag(parsed, index, prefix) {
  let value = (parsed?.headers || parsed?.headerLines)?.find((tag) => tag.startsWith(prefix)) || null;
  for (let cursor = 0; cursor <= index; cursor += 1) {
    const tag = parsed?.segments?.[cursor]?.tags?.find((item) => item.startsWith(prefix));
    if (tag) value = tag;
  }
  return value;
}

function cleanPlaylistHasConsistentMediaFormat(parsedClean, targetUri) {
  if (!parsedClean?.segments?.length) return false;
  const first = parsedClean.segments[0];
  const firstExt = first?.uri ? getSegmentContainerExt(resolveManifestUri(first.uri, targetUri)) : '';
  const firstMapTag = getEffectiveSegmentTag(parsedClean, 0, '#EXT-X-MAP:');
  const firstMap = firstMapTag ? extractMapInfo(firstMapTag, targetUri) : null;
  const firstKey = extractKeyInfo(getEffectiveSegmentTag(parsedClean, 0, '#EXT-X-KEY:'), targetUri);
  for (let index = 0; index < parsedClean.segments.length; index += 1) {
    const segment = parsedClean.segments[index];
    if (!segment?.uri || !Number.isFinite(segment.duration) || segment.duration <= 0 || segment.hasUnresolvedImplicitByterange) return false;
    const ext = getSegmentContainerExt(resolveManifestUri(segment.uri, targetUri));
    if (Boolean(firstExt) !== Boolean(ext) || (firstExt && ext !== firstExt)) return false;
    const mapTag = getEffectiveSegmentTag(parsedClean, index, '#EXT-X-MAP:');
    if (Boolean(mapTag) !== Boolean(firstMapTag)) return false;
    if (mapTag) {
      const map = extractMapInfo(mapTag, targetUri);
      if (!map?.uri || map.uri !== firstMap?.uri || map.byteRange !== firstMap?.byteRange) return false;
    }
    const key = extractKeyInfo(getEffectiveSegmentTag(parsedClean, index, '#EXT-X-KEY:'), targetUri);
    if (key.method !== firstKey.method || key.keyFormat !== firstKey.keyFormat ||
      key.keyFormatVersions !== firstKey.keyFormatVersions || key.iv !== firstKey.iv || key.uri !== firstKey.uri) return false;
  }
  return true;
}

function hasAlignedLiveTimeline(parsedPrimary, parsedClean, targetUri, { includeAllAdPrimaryAnchors = false, primaryBaseUrl = '', diagnostics = null } = {}) {
  if (!parsedPrimary.hasExplicitMediaSequence || !parsedClean.hasExplicitMediaSequence ||
    parsedPrimary.hasInvalidMediaSequence || parsedClean.hasInvalidMediaSequence ||
    parsedPrimary.hasInvalidDiscontinuitySequence || parsedClean.hasInvalidDiscontinuitySequence) {
    if (diagnostics) diagnostics.reason = 'missing-or-invalid-sequence-metadata';
    return false;
  }

  const primaryAnchors = parsedPrimary.segments
    .map((segment, index) => ({
      segment,
      index,
      discontinuityCount: parsedPrimary.segments.slice(0, index + 1)
        .reduce((count, item) => count + (item.tags?.some((tag) => tag === '#EXT-X-DISCONTINUITY') ? 1 : 0), 0),
      pdtMs: getSegmentProgramDateTime(segment, parsedPrimary.segments, index),
    }))
    .filter(({ segment, pdtMs }) => (!segment.isAd || includeAllAdPrimaryAnchors) && Number.isFinite(pdtMs));
  const cleanAnchors = parsedClean.segments
    .map((segment, index) => ({
      segment,
      index,
      discontinuityCount: parsedClean.segments.slice(0, index + 1)
        .reduce((count, item) => count + (item.tags?.some((tag) => tag === '#EXT-X-DISCONTINUITY') ? 1 : 0), 0),
      pdtMs: getSegmentProgramDateTime(segment, parsedClean.segments, index),
    }))
    .filter(({ segment, pdtMs }) => !segment.isAd && Number.isFinite(pdtMs));

  if (diagnostics) {
    diagnostics.primaryAnchorCount = primaryAnchors.length;
    diagnostics.cleanAnchorCount = cleanAnchors.length;
    diagnostics.rejectedChecks = [];
  }
  if (primaryAnchors.length < 2 || cleanAnchors.length < 2) {
    if (diagnostics) diagnostics.reason = 'fewer-than-two-pdt-anchors';
    return false;
  }
  const maxSkewMs = 1000;
  const rejectedChecks = new Set();
  let firstPair = null;
  for (let p = 0; p < primaryAnchors.length - 1; p += 1) {
    for (let c = 0; c < cleanAnchors.length - 1; c += 1) {
      const firstPrimary = primaryAnchors[p];
      const secondPrimary = primaryAnchors[p + 1];
      const firstClean = cleanAnchors[c];
      const secondClean = cleanAnchors[c + 1];
      const firstSequenceOffset = (parsedPrimary.mediaSequence + firstPrimary.index) - (parsedClean.mediaSequence + firstClean.index);
      const secondSequenceOffset = (parsedPrimary.mediaSequence + secondPrimary.index) - (parsedClean.mediaSequence + secondClean.index);
      const firstDiscontinuityOffset = (parsedPrimary.discontinuitySequence + firstPrimary.discontinuityCount) -
        (parsedClean.discontinuitySequence + firstClean.discontinuityCount);
      const secondDiscontinuityOffset = (parsedPrimary.discontinuitySequence + secondPrimary.discontinuityCount) -
        (parsedClean.discontinuitySequence + secondClean.discontinuityCount);
      const pair = {
        primaryIndices: [firstPrimary.index, secondPrimary.index],
        cleanIndices: [firstClean.index, secondClean.index],
        mediaSequenceOffsets: [firstSequenceOffset, secondSequenceOffset],
        discontinuitySequenceOffsets: [firstDiscontinuityOffset, secondDiscontinuityOffset],
        pdtSkewsMs: [firstPrimary.pdtMs - firstClean.pdtMs, secondPrimary.pdtMs - secondClean.pdtMs],
        durationDeltasSeconds: [firstPrimary.segment.duration - firstClean.segment.duration, secondPrimary.segment.duration - secondClean.segment.duration],
      };
      if (!firstPair) firstPair = pair;
      if (firstSequenceOffset !== secondSequenceOffset) { rejectedChecks.add('media-sequence-offset-changes-between-anchors'); continue; }
      if (firstDiscontinuityOffset !== secondDiscontinuityOffset) { rejectedChecks.add('discontinuity-sequence-offset-changes-between-anchors'); continue; }
      if (Math.abs(firstPrimary.pdtMs - firstClean.pdtMs) > maxSkewMs ||
        Math.abs(secondPrimary.pdtMs - secondClean.pdtMs) > maxSkewMs) { rejectedChecks.add('pdt-anchor-skew-exceeds-1000ms'); continue; }
      if (Math.abs(firstPrimary.segment.duration - firstClean.segment.duration) > 0.05 ||
        Math.abs(secondPrimary.segment.duration - secondClean.segment.duration) > 0.05) { rejectedChecks.add('anchor-segment-duration-diff-exceeds-50ms'); continue; }
      let initializationAndEncryptionCompatible = true;
      let initializationOrEncryptionReason = null;
      for (const [primaryAnchor, cleanAnchor] of [[firstPrimary, firstClean], [secondPrimary, secondClean]]) {
        const primaryMapTag = getEffectiveSegmentTag(parsedPrimary, primaryAnchor.index, '#EXT-X-MAP:');
        const cleanMapTag = getEffectiveSegmentTag(parsedClean, cleanAnchor.index, '#EXT-X-MAP:');
        if (Boolean(primaryMapTag) !== Boolean(cleanMapTag)) {
          initializationAndEncryptionCompatible = false;
          initializationOrEncryptionReason = 'ext-x-map-presence-mismatch';
          break;
        }
        if (primaryMapTag && cleanMapTag) {
          const primaryMap = extractMapInfo(primaryMapTag, primaryBaseUrl);
          const cleanMap = extractMapInfo(cleanMapTag, targetUri);
          if (!primaryMap?.uri || !cleanMap?.uri || !areMapUrisEquivalent(primaryMap.uri, cleanMap.uri) ||
            primaryMap.byteRange !== cleanMap.byteRange ||
            (primaryMap.containerExt && cleanMap.containerExt && primaryMap.containerExt !== cleanMap.containerExt)) {
            initializationAndEncryptionCompatible = false;
            initializationOrEncryptionReason = 'ext-x-map-uri-or-range-mismatch';
            break;
          }
        }
        if (Boolean(primaryAnchor.segment.byteRange) !== Boolean(cleanAnchor.segment.byteRange) ||
          primaryAnchor.segment.hasUnresolvedImplicitByterange || cleanAnchor.segment.hasUnresolvedImplicitByterange ||
          (primaryAnchor.segment.byteRange && primaryAnchor.segment.byteRange !== cleanAnchor.segment.byteRange)) {
          initializationAndEncryptionCompatible = false;
          initializationOrEncryptionReason = 'segment-byte-range-mismatch-or-unresolved';
          break;
        }
        const primaryKeyTag = getEffectiveSegmentTag(parsedPrimary, primaryAnchor.index, '#EXT-X-KEY:');
        const cleanKeyTag = getEffectiveSegmentTag(parsedClean, cleanAnchor.index, '#EXT-X-KEY:');
        const primaryKey = extractKeyInfo(primaryKeyTag, primaryBaseUrl);
        const cleanKey = extractKeyInfo(cleanKeyTag, targetUri);
        if (primaryKey.method !== cleanKey.method || primaryKey.keyFormat !== cleanKey.keyFormat ||
          primaryKey.keyFormatVersions !== cleanKey.keyFormatVersions || primaryKey.iv !== cleanKey.iv ||
          (primaryKey.uri && cleanKey.uri && primaryKey.uri !== cleanKey.uri)) {
          initializationAndEncryptionCompatible = false;
          initializationOrEncryptionReason = 'ext-x-key-method-format-iv-or-key-identity-mismatch';
          break;
        }
      }
      if (!initializationAndEncryptionCompatible) { rejectedChecks.add(initializationOrEncryptionReason || 'map-key-or-range-mismatch'); continue; }
      const primaryFirstExt = getSegmentContainerExt(firstPrimary.segment.uri);
      const cleanFirstExt = getSegmentContainerExt(resolveManifestUri(firstClean.segment.uri, targetUri));
      const primarySecondExt = getSegmentContainerExt(secondPrimary.segment.uri);
      const cleanSecondExt = getSegmentContainerExt(resolveManifestUri(secondClean.segment.uri, targetUri));
      if ((primaryFirstExt && cleanFirstExt && primaryFirstExt !== cleanFirstExt) ||
        (primarySecondExt && cleanSecondExt && primarySecondExt !== cleanSecondExt)) { rejectedChecks.add('segment-container-mismatch'); continue; }
      if (!cleanPlaylistHasConsistentMediaFormat(parsedClean, targetUri)) { rejectedChecks.add('clean-rendition-media-format-inconsistent'); continue; }
      if (diagnostics) Object.assign(diagnostics, { aligned: true, reason: null, matchedPair: pair });
      return true;
    }
  }
  if (diagnostics) Object.assign(diagnostics, {
    aligned: false,
    reason: rejectedChecks.values().next().value || 'no-compatible-consecutive-pdt-anchor-pair',
    rejectedChecks: [...rejectedChecks],
    inspectedPair: firstPair,
  });
  return false;
}

function getSegmentContainerExt(uri) {
  try {
    const pathname = new URL(uri, 'https://example.invalid').pathname.toLowerCase();
    const m = pathname.match(/\.(ts|m4s|mp4|aac|fmp4)$/);
    return m ? m[1] : '';
  } catch {
    return '';
  }
}

function areMediaPlaylistsCompatible(
  parsedPrimary,
  parsedClean,
  targetUri,
  primaryManifest = '',
  cleanManifest = '',
  { isPreRoll = false, primaryBaseUrl = '' } = {}
) {
  if (!parsedPrimary || !parsedClean || parsedClean.segments.length === 0 || parsedPrimary.segments.length === 0) {
    return false;
  }
  const mixedMidRoll = !isPreRoll && parsedPrimary.adSegments > 0 && parsedPrimary.adSegments < parsedPrimary.segments.length;
  const allAdMidRoll = !isPreRoll && parsedPrimary.adSegments === parsedPrimary.segments.length;
  if (mixedMidRoll) {
    const aligned = hasAlignedLiveTimeline(parsedPrimary, parsedClean, targetUri, { primaryBaseUrl });
    if (parsedClean.adSegments > 0 || !aligned) return false;
    if (parsedPrimary.targetDuration > 0 && parsedClean.targetDuration > 0 &&
      Math.abs(parsedClean.targetDuration - parsedPrimary.targetDuration) > 2) return false;
    return true;
  }
  // Keep the existing tightly bounded same-sequence handoff for a short
  // all-ad refresh. A pair of PDT anchors is required when the ad window's
  // sequence has frozen/reset away from the live candidate's sequence.
  const allAdSequenceOffsetIsExtreme = allAdMidRoll && parsedPrimary.hasExplicitMediaSequence && parsedClean.hasExplicitMediaSequence &&
    !parsedPrimary.hasInvalidMediaSequence && !parsedClean.hasInvalidMediaSequence &&
    (parsedClean.mediaSequence < parsedPrimary.mediaSequence - 32 || parsedClean.mediaSequence > parsedPrimary.mediaSequence + 32);
  if (allAdSequenceOffsetIsExtreme) {
    // During a full SSAI ad window, Twitch may freeze/reset the primary media
    // sequence while retaining PDT on each ad segment. Sequence equality alone
    // then rejects the clean rendition even when two consecutive wall-clock
    // anchors prove the same live interval. All safety checks (stable sequence
    // and discontinuity offsets, PDT/duration, map, byte-range, key, container,
    // and clean rendition format) still apply to the anchor pair.
    const aligned = hasAlignedLiveTimeline(parsedPrimary, parsedClean, targetUri, {
      includeAllAdPrimaryAnchors: allAdMidRoll,
      primaryBaseUrl,
    });
    if (parsedClean.adSegments > 0 || !aligned) return false;
    if (parsedPrimary.targetDuration > 0 && parsedClean.targetDuration > 0 &&
      Math.abs(parsedClean.targetDuration - parsedPrimary.targetDuration) > 2) return false;
    return true;
  }
  if (parsedPrimary.targetDuration > 0 && parsedClean.targetDuration > 0) {
    if (Math.abs(parsedClean.targetDuration - parsedPrimary.targetDuration) > 2) {
      return false;
    }
  }
  const pFirst = parsedPrimary.segments[0];
  const cFirst = parsedClean.segments[0];

  // 5.2 Initialization Compatibility (EXT-X-MAP)
  const pMapTag = findEffectiveTag(parsedPrimary, pFirst, '#EXT-X-MAP:');
  const cMapTag = findEffectiveTag(parsedClean, cFirst, '#EXT-X-MAP:');
  if (Boolean(pMapTag) !== Boolean(cMapTag)) return false;
  if (pMapTag && cMapTag) {
    const pMap = extractMapInfo(pMapTag, primaryBaseUrl);
    const cMap = extractMapInfo(cMapTag, targetUri);
    if (!pMap?.uri || !cMap?.uri) return false;
    if (pMap.byteRange !== cMap.byteRange) return false;
    if (pMap.containerExt && cMap.containerExt && pMap.containerExt !== cMap.containerExt) return false;
    if (!areMapUrisEquivalent(pMap.uri, cMap.uri)) return false;
  }

  // 5.4 Byte-Range Compatibility
  if (Boolean(pFirst?.byteRange) !== Boolean(cFirst?.byteRange)) return false;
  if (pFirst?.hasUnresolvedImplicitByterange || cFirst?.hasUnresolvedImplicitByterange) return false;
  if (pFirst?.byteRange && cFirst?.byteRange && pFirst.byteRange !== cFirst.byteRange) {
    return false;
  }

  // 5.3 Encryption Compatibility (EXT-X-KEY)
  const pKeyTag = findEffectiveTag(parsedPrimary, pFirst, '#EXT-X-KEY:') || primaryManifest.match(/^#EXT-X-KEY:.*$/im)?.[0];
  const cKeyTag = findEffectiveTag(parsedClean, cFirst, '#EXT-X-KEY:') || cleanManifest.match(/^#EXT-X-KEY:.*$/im)?.[0];
  const pKey = extractKeyInfo(pKeyTag, primaryBaseUrl);
  const cKey = extractKeyInfo(cKeyTag, targetUri);
  if (
    pKey.method !== cKey.method ||
    pKey.keyFormat !== cKey.keyFormat ||
    pKey.keyFormatVersions !== cKey.keyFormatVersions ||
    pKey.iv !== cKey.iv
  ) {
    return false;
  }
  if (cKey.method !== 'NONE') {
    if (!cKey.uri || (pKey.uri && pKey.uri !== cKey.uri)) return false;
    if (cKey.method === 'AES-128' && !cKey.iv) {
      if (!parsedPrimary.hasExplicitMediaSequence || !parsedClean.hasExplicitMediaSequence) return false;
      if (parsedPrimary.mediaSequence !== parsedClean.mediaSequence) return false;
    }
  }

  const pExt = pFirst?.uri ? getSegmentContainerExt(pFirst.uri) : '';
  const cExt = cFirst?.uri ? getSegmentContainerExt(resolveManifestUri(cFirst.uri, targetUri)) : '';
  if (pExt && cExt && pExt !== cExt) return false;

  // 5.5 Timeline Compatibility: require explicit mediaSequence, and tight PDT alignment.
  // For an established mid-roll timeline, also enforce matching discontinuitySequence and a bounded
  // mediaSequence window. For an initial pre-roll with zero live playback yet (ad-only primary),
  // Twitch's ad-stitched playlist frequently has a diverged discontinuitySequence/mediaSequence
  // relative to the clean live stream; wall-clock PDT alignment still rejects stale/wrong streams.
  if (!parsedPrimary.hasExplicitMediaSequence || !parsedClean.hasExplicitMediaSequence) {
    return false;
  }
  if (!isPreRoll) {
    if (parsedClean.discontinuitySequence !== parsedPrimary.discontinuitySequence) {
      return false;
    }
    if (
      parsedClean.mediaSequence < parsedPrimary.mediaSequence - 4 ||
      parsedClean.mediaSequence > parsedPrimary.mediaSequence + 32
    ) {
      return false;
    }
  }

  const pPdt = pFirst?.pdtMs ?? null;
  const cPdt = cFirst?.pdtMs ?? null;
  if (pPdt !== null && cPdt !== null) {
    const maxPdtSkewMs = isPreRoll
      ? Math.max(12_000, (parsedPrimary.targetDuration || 2) * 6000)
      : Math.max(4000, (parsedPrimary.targetDuration || 2) * 2000);
    if (Math.abs(cPdt - pPdt) > maxPdtSkewMs) return false;
    return true;
  }
  return false;
}

function inspectFreshIndependentCleanMedia(parsedClean, now = Date.now()) {
  if (!parsedClean || parsedClean.segments.length < 2 || !parsedClean.hasExplicitMediaSequence ||
    parsedClean.hasInvalidMediaSequence || parsedClean.hasInvalidDiscontinuitySequence ||
    parsedClean.adSegments > 0 || parsedClean.footers?.some((tag) => tag.startsWith('#EXT-X-ENDLIST'))) {
    return { valid: false, reason: 'not-a-live-clean-media-window' };
  }
  const lastIndex = parsedClean.segments.length - 1;
  const previous = parsedClean.segments[lastIndex - 1];
  const latest = parsedClean.segments[lastIndex];
  if (latest.tags?.some((tag) => tag === '#EXT-X-DISCONTINUITY')) {
    return { valid: false, reason: 'latest-clean-window-crosses-discontinuity' };
  }
  const previousPdt = getSegmentProgramDateTime(previous, parsedClean.segments, lastIndex - 1);
  const latestPdt = getSegmentProgramDateTime(latest, parsedClean.segments, lastIndex);
  if (!Number.isFinite(previousPdt) || !Number.isFinite(latestPdt)) {
    return { valid: false, reason: 'clean-live-edge-pdt-missing' };
  }
  if (!Number.isFinite(previous.duration) || !Number.isFinite(latest.duration) ||
    previous.duration <= 0 || latest.duration <= 0 ||
    Math.abs(previousPdt + previous.duration * 1000 - latestPdt) > 250) {
    return { valid: false, reason: 'clean-live-edge-pdt-not-contiguous' };
  }
  const liveEdgeMs = latestPdt + latest.duration * 1000;
  const liveEdgeAgeMs = now - liveEdgeMs;
  const maxLiveEdgeAgeMs = Math.min(12_000, Math.max(4_000, parsedClean.targetDuration * 6000));
  if (!Number.isFinite(liveEdgeAgeMs) || liveEdgeAgeMs < -1000 || liveEdgeAgeMs > maxLiveEdgeAgeMs) {
    return { valid: false, reason: 'clean-live-edge-stale', liveEdgeAgeMs, maxLiveEdgeAgeMs };
  }
  return { valid: true, liveEdgeAgeMs, maxLiveEdgeAgeMs };
}

export function inspectCachedCleanMediaForReuse(parsedPrimary, parsedClean, cachedAgeMs, { isPreRoll = false } = {}) {
  if (!parsedClean || !parsedPrimary || !parsedClean.segments.length) return { valid: false, reason: 'missing-segments' };
  const targetDuration = Number(parsedClean.targetDuration);
  if (!Number.isFinite(targetDuration) || targetDuration <= 0) return { valid: false, reason: 'invalid-target-duration' };
  const maxAgeMs = Math.min(12_000, Math.max(2_000, targetDuration * 3_000));
  if (!Number.isFinite(cachedAgeMs) || cachedAgeMs < 0 || cachedAgeMs > maxAgeMs) return { valid: false, reason: 'playlist-cache-age-exceeded', maxAgeMs };
  if (!parsedClean.hasExplicitMediaSequence || parsedClean.hasInvalidMediaSequence ||
    parsedClean.hasInvalidDiscontinuitySequence || parsedClean.adSegments > 0) {
    return { valid: false, reason: 'invalid-or-contaminated-playlist' };
  }
  if (parsedClean.trailingTags.some((tag) => tag.startsWith('#EXT-X-PART:') || tag.startsWith('#EXT-X-PRELOAD-HINT:'))) {
    return { valid: false, reason: 'stale-ll-hls-tail' };
  }

  const segmentKeys = new Set();
  let latestMediaTime = null;
  for (const segment of parsedClean.segments) {
    if (!Number.isFinite(segment.duration) || segment.duration <= 0 || Math.ceil(segment.duration - 1e-6) > targetDuration) {
      return { valid: false, reason: 'invalid-segment-duration' };
    }
    let segmentUrl;
    try { segmentUrl = new URL(segment.uri); } catch { return { valid: false, reason: 'invalid-segment-url' }; }
    if (!['http:', 'https:'].includes(segmentUrl.protocol) || segmentUrl.username || segmentUrl.password) {
      return { valid: false, reason: 'unsafe-segment-url' };
    }
    const identity = `${segmentUrl.href}|${segment.byteRange || ''}`;
    if (segmentKeys.has(identity)) return { valid: false, reason: 'duplicate-segment-identity' };
    segmentKeys.add(identity);
    if (segment.pdtMs !== null) latestMediaTime = segment.pdtMs + segment.duration * 1000;
    else if (latestMediaTime !== null && !segment.tags.some((tag) => tag.startsWith('#EXT-X-DISCONTINUITY'))) {
      latestMediaTime += segment.duration * 1000;
    } else if (segment.tags.some((tag) => tag.startsWith('#EXT-X-DISCONTINUITY'))) {
      latestMediaTime = null;
    }
    for (const [key, value] of segmentUrl.searchParams) {
      if (!/^(?:exp|expires|expiry)$/i.test(key) || !/^\d{9,16}$/.test(value)) continue;
      const expiry = Number(value) < 10_000_000_000 ? Number(value) * 1000 : Number(value);
      if (Date.now() >= expiry) return { valid: false, reason: 'segment-url-expired' };
    }
  }
  if (latestMediaTime !== null) {
    const playlistEdgeAgeMs = Date.now() - latestMediaTime;
    if (playlistEdgeAgeMs < -1_000 || playlistEdgeAgeMs > maxAgeMs) {
      return { valid: false, reason: 'program-date-time-live-edge-stale', maxAgeMs };
    }
  }

  for (let index = 1; index < parsedClean.segments.length; index += 1) {
    const previous = parsedClean.segments[index - 1];
    const current = parsedClean.segments[index];
    if (previous.pdtMs === null || current.pdtMs === null) continue;
    if (current.pdtMs < previous.pdtMs) return { valid: false, reason: 'program-date-time-moved-backward' };
    const hasDiscontinuity = current.tags.some((tag) => tag.startsWith('#EXT-X-DISCONTINUITY'));
    if (!hasDiscontinuity) {
      const expectedPdt = previous.pdtMs + previous.duration * 1000;
      if (Math.abs(current.pdtMs - expectedPdt) > Math.max(1_500, targetDuration * 750)) {
        return { valid: false, reason: 'program-date-time-gap' };
      }
    }
  }

  if (!isPreRoll) {
    if (parsedClean.discontinuitySequence !== parsedPrimary.discontinuitySequence) {
      return { valid: false, reason: 'discontinuity-sequence-mismatch' };
    }
    const cleanLastSequence = parsedClean.mediaSequence + parsedClean.segments.length - 1;
    const primaryLastSequence = parsedPrimary.mediaSequence + parsedPrimary.segments.length - 1;
    const sequenceTolerance = Math.max(2, Math.ceil(targetDuration));
    if (cleanLastSequence < primaryLastSequence - sequenceTolerance ||
      cleanLastSequence > primaryLastSequence + sequenceTolerance) {
      return { valid: false, reason: 'live-edge-sequence-drift' };
    }
    const cleanLast = parsedClean.segments.at(-1);
    const primaryLast = parsedPrimary.segments.at(-1);
    if (cleanLast?.pdtMs !== null && primaryLast?.pdtMs !== null &&
      Math.abs(cleanLast.pdtMs - primaryLast.pdtMs) > Math.max(4_000, targetDuration * 2_000)) {
      return { valid: false, reason: 'live-edge-program-date-time-drift' };
    }
  }

  return { valid: true, reason: null, maxAgeMs };
}

/**
 * Option B+ Playback-First Adblock Pipeline:
 * Stage 1: Optional backend manifest proxy (silent fallback on disabled/error/timeout)
 * Stage 3: Safe same-stream HLS segment filtering (leading/trailing only when sequence- and
 *          initialization-safe; otherwise preserves original playback without cross-playlist splicing)
 */
const MAX_WORKER_CONTEXTS = 32;

export class AdblockEngine {
  constructor({ configStore, logger, nativeFetch }) {
    this.configStore = configStore;
    this.logger = logger;
    this.nativeFetch = nativeFetch;
    this.destroyed = false;

    this.currentChannel = null;
    this.pageChannelAuthoritative = false;
    this.retiredPageChannels = new Set();
    this.lastUnchangedManifest = null;
    this.cleanLiveGeneration = 0;
    this.primarySequenceWatermarks = new Map();
    this.statusListeners = new Set();

    this.stallTimer = null;
    this.stallGuardGeneration = 0;
    this.stalledSince = 0;
    this.stallLastTime = null;
    this.stallLastFrames = null;
    this.stallRecoveryAttempts = 0;
    this.stallPauseSince = 0;
    this.postAdRecoveryTimer = null;
    this.postAdRecoveryMeta = null;
    this.recoveryGeneration = 0;
    this.postAdRecoveryGenerationByContext = new Map();
    this.lastNudgeAt = 0;
    this.lastEntryRecoveryAt = 0;
    this.stallPlayRejected = false;
    this.recoveryPlaySequence = 0;
    this.pendingRecoveryPlayByVideo = new WeakMap();
    this.latestRecoveryPlayByVideo = new WeakMap();
    this.channelSwitchedAt = 0;
    this.channelEntryRecovered = false;
    this.channelEpoch = 0;
    this.globalState = new StateMachine('global', 'ready');
    this.mediaContexts = new MediaContextManager({ maxContexts: 64 });
    this.playerRegistry = new PlayerRegistry({ maxPlayers: 32, logger });
    this.acquisitionManager = new AcquisitionManager({ maxInFlight: 32, maxCooldowns: 64 });
    this.playbackManager = new PlaybackManager({ playerRegistry: this.playerRegistry });
    this.recoveryManager = new RecoveryManager({ maxAttempts: POST_AD_RECOVERY_MAX_ATTEMPTS, cooldownMs: POST_AD_RECOVERY_COOLDOWN_MS });
    this.recoveryTokens = new Map();
    this.recoveryContextKeysByMediaContext = new Map();
    this.workerRegistry = new WorkerRegistry({
      maxWorkers: MAX_WORKER_CONTEXTS,
      onEvict: (evictedId, evictedRec, reason) => {
        if (evictedRec?.contextId) {
          this.mediaContexts.unbindWorker(evictedRec.contextId, evictedId);
          const mCtx = this.mediaContexts.getContext(evictedRec.contextId);
          if (mCtx && mCtx.workerIds.size === 0) {
            this.mediaContexts.invalidateContext(evictedRec.contextId, reason || 'worker-evicted');
          }
        }
      },
    });
    this.mediaCapabilityGeneration = 0;
    this.mediaCapabilityCache = new Map();
    this.mediaCapabilityInFlight = new Map();
    this.mediaCapabilityLogicalSlots = 0;
    this.mediaCapabilityNativeInFlight = 0;
    this.mediaCapabilityCircuit = { state: 'closed', openedAt: 0, consecutiveFailures: 0, probeInFlight: false };
    this.lastAdSignalAt = 0;
    this.adBreakStartedAt = 0;
    this.firstLiveDuringAdAt = 0;
    this.activeAdPlaylistUrl = null;
    this.activeAdRangeIds = new Set();
    this.activeAdContext = null;
    this.channelRenditionByUrl = new Map();
    this.mediaUrlContexts = new Map();
    this.mediaMasterContexts = new Map();
    this.sourceQualityMeta = null;
    this.downgradedQualitySince = 0;
    this.lastQualityRestoreAttemptAt = 0;
    this.qualityRestoreAttemptsCount = 0;
    this.downgradePreferredQuality = null;
    this.qualityRestoreHandoff = null;
    this.pendingCleanMasterQualityRestore = null;
    this.qualityRestoreInFlight = false;
    this.qualityHandoffInFlight = false;
    this.holdTimer = null;
    this.lastSafeFallbackWarn = { key: null, at: 0 };
    this.channelAbortController = new AbortController();
    this.channelMasterAcquired = false;
    this.channelTimelineEstablished = false;
    this.channelSwitchAwaitingLiveMedia = false;
    this.cleanMasterAcquisitionSeq = 0;
    this.establishedMasterAcquisitionId = null;
    this.contaminatedAcquisitionId = null;
    this.contaminatedProfileCooldowns = new Map();
    this.lastCleanMasterReacquireAt = 0;
    this.lastCleanMasterReacquireAtByContext = new Map();
    this.pendingVerifiedCleanMaster = null;
    this._legacyVerifiedCleanMediaHandoff = null;
    this._legacyCleanMediaPreparationInFlight = null;
    this.verifiedCleanMediaHandoffsByContext = new Map();
    this.cleanMediaPreparationsByContext = new Map();
    this.qualityRestoreByContext = new Map();
    this.postAdRecoveryTimersByContext = new Map();
    this.postAdRecoveryMetaByContext = new Map();
    this.postAdStabilityMonitors = new Map();
    this.stallVideoElement = null;
    this.stallVideoListeners = null;
    this.stallVideoContextId = null;
    this.lastVideoWaitingAt = 0;
    this.lastUserGestureAt = 0;
    this.lastMediaKeyAt = 0;
    this.lastMediaSessionPauseAt = 0;
    this.videoPauseOrigin = 'unknown';
    this.videoPauseOrigins = new WeakMap();
    this.lastPauseAttributionByVideo = new WeakMap();
    this.userGestureAttached = false;
    this.onUserGesture = null;
    this.pauseObserverInstalled = false;
    this.origMediaPause = null;
    this.pauseObserverWrapper = null;
    this.origSetActionHandler = null;
    this.mediaSessionWrapper = null;
    this.#installPauseDiagnostics();

    this.unsubscribeConfig = this.configStore.subscribe((nextCfg) => {
      if (this.destroyed) return;
      this.mediaCapabilityGeneration += 1;
      if (!nextCfg.enabled && this.postAdRecoveryTimer !== null) {
        this.#stopPostAdRecovery('cancelled');
      }
      if (!nextCfg.enabled) {
        for (const contextId of [...this.postAdRecoveryTimersByContext.keys()]) {
          this.#stopPostAdRecovery('cancelled', {}, contextId);
        }
        for (const monitor of [...this.postAdStabilityMonitors.values()]) {
          this.#clearPostAdStabilityMonitor(monitor.contextId);
        }
      }
    });

    this.status = {
      activeStage: 'idle',
      lastChannel: null,
      isAdActive: false,
      secondaryAdActive: false,
      secondaryAdStage: null,
      activeAdContextsCount: 0,
      adsBlockedCount: 0,
      adBreaksDetectedCount: 0,
      proxyStatus: 'disabled', // disabled | ok | fallback
      activeProfile: null,
      interceptionMode: 'worker-and-main', // worker-and-main | restricted-main-thread-only | unavailable
      hlsRequestsDetected: 0,
      hlsPlaylistsRead: 0,
      hlsPlaylistsProcessed: 0,
      hlsProcessingErrors: 0,
      adMarkersDetectedCount: 0,
      adSegmentsClassifiedCount: 0,
      adSegmentsModifiedCount: 0,
      emptyPlaylistCount: 0,
      hasPlayableSegments: true,
      lastPlaylistError: false,
      safeFallbacksTriggered: 0,
      cleanMasterAcquiredCount: 0,
      cleanMasterAttemptsCount: 0,
      cleanMasterVerifiedCount: 0,
      cleanMasterReturnedCount: 0,
      cleanMasterDeliveredCount: 0,
      cleanMasterRejectedAfterAcquireCount: 0,
      cleanMasterPreRollSwapsCount: 0,
      cleanMasterAdaptiveSwapsCount: 0,
      cleanMasterSkippedCount: 0,
      lastCleanMasterSkipReason: null,
      lastCleanMasterOutcome: null,
      lastCleanMasterRejectionReason: null,
      lastCleanMasterCandidateRejections: [],
      cleanMasterCallerCancelledCount: 0,
      cleanMasterContaminatedCount: 0,
      lastCleanMasterProfileId: null,
      bestAcquiredResolution: null,
      bestAcquiredLabel: null,
      isDowngradedQuality: false,
      preferredQuality: 'chunked',
      decodedResolution: null,
      qualityRestoreState: 'idle', // idle | pending | waiting | restored | exhausted | cancelled-user
      qualityRestoredCount: 0,
      qualityRestoreAttemptsCount: 0,
      midRollCleanMediaDeliveredCount: 0,
      lastMidRollCleanMediaReason: null,
      lastMidRollMismatchCounts: null,
      lastAdaptiveSwapDetail: null,
      liveContentRestoredCount: 0,
      unchangedPlaylistHits: 0,
      playlistsModifiedCount: 0,
      recoveryState: 'idle', // idle | pending | stability-monitoring | stable | unstable | timed-out | cancelled | skipped-paused | failed
      recoveryAttemptsCount: 0,
      recoveryActionsAppliedCount: 0,
      recoverySuccessCount: 0,
      recoveryTimeoutsCount: 0,
      playbackOutcome: 'unknown', // unknown | clean-playlist-only | fallback-original | progress-observed
      hookDiagnostics: {
        masterFetch: 0,
        masterXhr: 0,
        masterWorker: 0,
        mediaFetch: 0,
        mediaXhr: 0,
        mediaWorker: 0,
        redirectedMaster: 0,
        masterProxyMessages: 0,
        workerMasterDelivered: 0,
        workerMediaDelivered: 0,
        workerPostErrors: 0,
      },
      networkStats: {
        playerRequestsIntercepted: 0,
        internalNetworkRequests: 0,
        internalRequestsActive: 0,
        internalRequestsSucceeded: 0,
        internalRequestsFailed: 0,
        internalRequestsAborted: 0,
        internalRequestsTimedOut: 0,
        coalescedRequests: 0,
        retryAttempts: 0,
        pendingWorkerRequests: 0,
        staleResultsDiscarded: 0,
      },
    };
  }

  setInterceptionMode(mode) {
    if (!mode || this.status.interceptionMode === mode) return;
    this.#updateStatus({ interceptionMode: mode });
  }

  recordPlayerRequestIntercepted() {
    this.#bumpNetworkStats({ playerRequestsIntercepted: 1 });
  }

  adjustPendingWorkerRequests(delta) {
    this.#bumpNetworkStats({ pendingWorkerRequests: delta });
  }

  #indexMasterRenditions(masterUrl, manifest) {
    const parsed = parseMasterRenditions(manifest, masterUrl);
    const setBounded = (key, entry) => {
      if (!key) return;
      if (this.channelRenditionByUrl.size >= 32 && !this.channelRenditionByUrl.has(key)) {
        const oldest = this.channelRenditionByUrl.keys().next().value;
        if (oldest !== undefined) this.channelRenditionByUrl.delete(oldest);
      }
      this.channelRenditionByUrl.set(key, entry);
    };

    for (const media of parsed.mediaTags) {
      if (media.type === 'AUDIO' && media.uri) {
        setBounded(normalizePlaylistIdentity(media.uri), {
          rendition: 'audio_only',
          isAudioOnly: true,
          groupId: media.groupId || null,
          name: media.name || null,
          language: media.language || null,
          indexedFromMaster: true,
        });
      }
    }

    for (const variant of parsed.variants) {
      const h = variant.height ?? 0;
      const fps = variant.frameRate ?? 0;
      const bw = variant.bandwidth ?? 0;
      if (
        !this.sourceQualityMeta ||
        h > this.sourceQualityMeta.height ||
        (h === this.sourceQualityMeta.height && fps > this.sourceQualityMeta.frameRate) ||
        (h === this.sourceQualityMeta.height &&
          fps === this.sourceQualityMeta.frameRate &&
          bw > this.sourceQualityMeta.bandwidth)
      ) {
        if (h > 0 || bw > 0) {
          this.sourceQualityMeta = {
            height: h,
            frameRate: fps,
            bandwidth: bw,
            label: variant.video || null,
            resolution: variant.resolution || null,
          };
        }
      }
      setBounded(normalizePlaylistIdentity(variant.resolvedUri), {
        rendition: variant.video || null,
        name: variant.name || null,
        isAudioOnly: false,
        codecs: variant.codecs || null,
        codecDetails: variant.codecDetails || parseCodecDetails(variant.codecs),
        resolution: variant.resolution || null,
        width: variant.width ?? null,
        height: variant.height ?? null,
        frameRate: variant.frameRate ?? null,
        audio: variant.audioGroup || null,
        audioGroup: variant.audioGroup || null,
        bandwidth: variant.bandwidth || 0,
        indexedFromMaster: true,
      });
    }

    const mappedChannel = extractChannelFromUrl(masterUrl);
    if (mappedChannel && isMasterPlaylist(manifest)) {
      this.#mapMediaContextFromMaster(masterUrl, manifest, mappedChannel);
    }
  }

  #mapMediaContextFromMaster(masterUrl, manifest, channel, workerId = null) {
    if (!masterUrl || !isMasterPlaylist(manifest)) return null;
    let context = null;
    if (workerId) {
      const rec = this.workerRegistry.getWorker(workerId);
      context = rec?.contextId ? this.mediaContexts.resolveContext({
        contextId: rec.contextId,
        workerId,
        channelEpoch: rec.channelEpoch,
      }) : null;
    } else if (channel) {
      const masterKey = normalizePlaylistIdentity(masterUrl);
      const existing = this.mediaMasterContexts.get(masterKey);
      context = existing ? this.mediaContexts.resolveContext({ contextId: existing.contextId, channelEpoch: existing.channelEpoch }) : null;
      if (!context) {
        context = this.mediaContexts.createContext({ channel, channelEpoch: this.channelEpoch, masterUrl });
        if (context) {
          if (this.mediaMasterContexts.size >= 64 && !this.mediaMasterContexts.has(masterKey)) {
            this.mediaMasterContexts.delete(this.mediaMasterContexts.keys().next().value);
          }
          this.mediaMasterContexts.set(masterKey, { contextId: context.id, channelEpoch: context.channelEpoch });
        }
      }
      if (context.channel !== channel || context.channelEpoch !== this.channelEpoch) {
        this.mediaContexts.invalidateContext(context.id, 'master-context-reassigned');
        this.mediaMasterContexts.delete(masterKey);
        context = this.mediaContexts.createContext({ channel, channelEpoch: this.channelEpoch, masterUrl });
        if (context) this.mediaMasterContexts.set(masterKey, { contextId: context.id, channelEpoch: context.channelEpoch });
      }
    }
    if (!context) return null;
    const parsed = parseMasterRenditions(manifest, masterUrl);
    const sourceVariant = [...parsed.variants]
      .filter((variant) => Number(variant.height || 0) > 0)
      .sort((a, b) => (b.height || 0) - (a.height || 0) || (b.frameRate || 0) - (a.frameRate || 0))[0];
    if (sourceVariant) {
      context.sourceQualityMeta = {
        height: sourceVariant.height || 0,
        frameRate: sourceVariant.frameRate || 0,
        bandwidth: sourceVariant.bandwidth || 0,
        label: sourceVariant.video || null,
        resolution: sourceVariant.resolution || null,
      };
    }
    for (const uri of [...parsed.variants.map((item) => item.resolvedUri),
    ...parsed.mediaTags.map((item) => item.uri).filter(Boolean)]) {
      const key = normalizePlaylistIdentity(uri);
      const previous = this.mediaUrlContexts.get(key);
      if (previous && previous.contextId !== context.id) {
        const previousContext = this.mediaContexts.resolveContext({ contextId: previous.contextId, channelEpoch: previous.channelEpoch });
        if (!previousContext || previousContext.channelEpoch !== this.channelEpoch) {
          this.mediaUrlContexts.set(key, { contextId: context.id, channelEpoch: context.channelEpoch, ambiguous: false });
        } else {
          previous.ambiguous = true;
          this.mediaUrlContexts.set(key, previous);
        }
      } else if (!previous?.ambiguous) {
        if (this.mediaUrlContexts.size >= 256 && !this.mediaUrlContexts.has(key)) {
          this.mediaUrlContexts.delete(this.mediaUrlContexts.keys().next().value);
        }
        this.mediaUrlContexts.set(key, { contextId: context.id, channelEpoch: context.channelEpoch, ambiguous: false });
        this.mediaContexts.linkMediaToMaster(context.id, uri, masterUrl);
      }
    }
    return context;
  }

  #resolveMediaContext(url, workerId = null) {
    if (workerId) {
      const rec = this.workerRegistry.getWorker(workerId);
      return rec?.contextId ? this.mediaContexts.resolveContext({
        contextId: rec.contextId, workerId, channelEpoch: rec.channelEpoch,
      }) : null;
    }
    const relation = this.mediaUrlContexts.get(normalizePlaylistIdentity(url));
    if (!relation || relation.ambiguous) return null;
    const context = this.mediaContexts.resolveContext({ contextId: relation.contextId, channelEpoch: relation.channelEpoch });
    if (!context) this.mediaUrlContexts.delete(normalizePlaylistIdentity(url));
    return context;
  }

  #getMappedChannel(url) {
    const relation = this.mediaUrlContexts.get(normalizePlaylistIdentity(url));
    if (!relation || relation.ambiguous) return null;
    const context = this.mediaContexts.resolveContext({ contextId: relation.contextId, channelEpoch: relation.channelEpoch });
    if (!context) this.mediaUrlContexts.delete(normalizePlaylistIdentity(url));
    return context?.channel || null;
  }

  #getPlaybackContextId(contextId) {
    if (!contextId || !this.mediaContexts.getContext(contextId)) return null;
    // Preserve the established single-player path when there is only one stream context.
    // Multiple contexts require an explicit player binding; they never borrow another player's element.
    return this.mediaContexts.size <= 1 ? null : contextId;
  }

  attachDocument(documentRef, lifecycleScope = null) {
    this.playerRegistry.attach(documentRef, lifecycleScope);
    return this.playerRegistry.size;
  }

  #bindContextToPrimaryPlayer(contextId) {
    const context = this.mediaContexts.getContext(contextId);
    if (!context || context.playerIds.size > 0) return context?.playerIds.size > 0;
    this.playerRegistry.scan();
    const ownedPlayerIds = new Set();
    let activeAdContexts = 0;
    let totalContexts = 0;
    for (const candidateContext of this.mediaContexts.getAllContexts?.() || []) {
      totalContexts += 1;
      if (candidateContext.adState?.isAdActive || candidateContext.adState?.primaryAdActive) activeAdContexts += 1;
      if (candidateContext.id !== contextId) {
        for (const playerId of candidateContext.playerIds || []) ownedPlayerIds.add(playerId);
      }
    }
    const isAdContext = Boolean(context.adState?.isAdActive || context.adState?.primaryAdActive);
    if (isAdContext && activeAdContexts > 1) return false;
    if (!isAdContext && totalContexts > 1 && activeAdContexts > 0) return false;
    const players = this.playerRegistry.getPlayers().filter((entry) => {
      try {
        const video = entry.element;
        if (!video || video.isConnected === false || ownedPlayerIds.has(entry.id) || video.dataset?.taIgnore ||
            video.getAttribute?.('aria-hidden') === 'true') return false;
        const container = entry.containerElement;
        if (!container || container.isConnected === false) return false;
        const rect = container.getBoundingClientRect?.() || video.getBoundingClientRect?.();
        return Boolean(rect && Number(rect.width) > 0 && Number(rect.height) > 0);
      } catch {
        return false;
      }
    }).map((entry) => {
      try {
        const rect = entry.containerElement.getBoundingClientRect?.() || entry.element.getBoundingClientRect?.();
        return { entry, area: Number(rect.width) * Number(rect.height) };
      } catch {
        return { entry, area: 0 };
      }
    }).sort((a, b) => b.area - a.area);
    if (players.length === 0) return false;

    const adContainers = isAdContext ? players.filter(({ entry }) => {
      try {
        return Boolean(entry.containerElement.querySelector?.([
          '[data-a-target="commercial-break-overlay"]',
          '[data-a-target="ad-countdown"]',
          '[data-a-target="video-ad-label"]',
          '[data-a-target="video-ad-countdown"]',
          '[data-test-selector="ad-banner-default-text"]',
          '[data-test-selector="sad-overlay"]',
        ].join(', ')));
      } catch {
        return false;
      }
    }) : [];
    const pbpSidePlayers = players.filter(({ entry }) => entry.classification === 'pbp-side');
    const explicitlyClassifiedMainPlayers = players.filter(({ entry }) => entry.classification === 'main');
    let selected = adContainers.length === 1 ? adContainers[0] : null;
    if (!selected && isAdContext && pbpSidePlayers.length === 1 && explicitlyClassifiedMainPlayers.length === 0) {
      selected = pbpSidePlayers[0];
    }
    if (!selected && explicitlyClassifiedMainPlayers.length === 1) selected = explicitlyClassifiedMainPlayers[0];
    if (!selected && !isAdContext && players.length === 1 && players[0].entry.classification !== 'pbp-side') {
      selected = players[0];
    }
    if (!selected && isAdContext && players.length === 1) selected = players[0];
    if (!selected && players.length > 1 && players[0].area >= players[1].area * 3 &&
      (isAdContext || players[0].entry.classification !== 'pbp-side')) {
      selected = players[0];
    }
    if (!selected) return false;

    const playerId = selected.entry.id;
    if (!this.playerRegistry.bindContext(playerId, contextId) || !this.mediaContexts.bindPlayer(contextId, playerId)) return false;
    return true;
  }

  #bumpNetworkStats(deltas) {
    if (this.destroyed) return;
    const nextStats = { ...this.status.networkStats };
    for (const [k, v] of Object.entries(deltas)) {
      nextStats[k] = Math.max(0, (nextStats[k] ?? 0) + v);
    }
    this.status = {
      ...this.status,
      networkStats: nextStats,
    };
  }

  recordHookEvent(eventName) {
    if (this.destroyed || !eventName || !Object.prototype.hasOwnProperty.call(this.status.hookDiagnostics, eventName)) {
      return;
    }
    const current = this.status.hookDiagnostics[eventName] ?? 0;
    if (current >= 1_000_000) return;
    this.status = {
      ...this.status,
      hookDiagnostics: {
        ...this.status.hookDiagnostics,
        [eventName]: current + 1,
      },
    };
  }

  registerWorkerContext(workerId, { channel = null, epoch = this.channelEpoch } = {}) {
    if (!workerId) return null;
    const workerRec = this.workerRegistry.register({ id: workerId, channelEpoch: epoch });
    if (!workerRec) return null;
    if (!workerRec.meta) {
      workerRec.meta = {
        workerId,
        channel: null,
        epoch,
        hasMaster: false,
        mediaCount: 0,
        inFlightCount: 0,
        lastSeenAt: Date.now(),
      };
    }
    const resolvedChannel = channel || workerRec.meta.channel || null;
    workerRec.meta.channel = resolvedChannel;
    workerRec.meta.epoch = epoch;
    workerRec.meta.lastSeenAt = Date.now();
    if (!workerRec.contextId) {
      const mCtx = this.mediaContexts.createContext({
        channel: resolvedChannel,
        channelEpoch: epoch,
        workerId,
      });
      if (mCtx) {
        this.workerRegistry.bindContext(workerId, mCtx.id, epoch);
      }
    } else if (resolvedChannel) {
      this.mediaContexts.setChannel(workerRec.contextId, resolvedChannel, epoch);
    }
    return workerRec.meta;
  }

  getWorkerContext(workerId) {
    if (!workerId) return null;
    const workerRec = this.workerRegistry.getWorker(workerId);
    return workerRec?.meta || null;
  }

  markWorkerMaster(workerId, channel = null) {
    if (!workerId) return null;
    const workerRec = this.workerRegistry.getWorker(workerId);
    if (!workerRec?.meta) return null;
    workerRec.meta.hasMaster = true;
    if (channel) {
      workerRec.meta.channel = channel;
      this.mediaContexts.setChannel(workerRec.contextId, channel, workerRec.channelEpoch);
    }
    workerRec.meta.lastSeenAt = Date.now();
    this.workerRegistry.markActive(workerId);
    if (workerRec.contextId) {
      this.mediaContexts.transitionState(workerRec.contextId, 'source-mapped', 'worker-master');
    }
    return workerRec.meta;
  }

  markWorkerMedia(workerId) {
    if (!workerId) return null;
    const workerRec = this.workerRegistry.getWorker(workerId);
    if (!workerRec?.meta) return null;
    workerRec.meta.mediaCount += 1;
    workerRec.meta.lastSeenAt = Date.now();
    this.workerRegistry.markActive(workerId);
    if (workerRec.contextId) {
      this.mediaContexts.touch(workerRec.contextId);
    }
    return workerRec.meta;
  }

  beginWorkerRequest(workerId) {
    if (!workerId) return;
    const workerRec = this.workerRegistry.getWorker(workerId);
    if (workerRec?.meta) {
      workerRec.meta.inFlightCount = (workerRec.meta.inFlightCount || 0) + 1;
      workerRec.meta.lastSeenAt = Date.now();
    }
    this.workerRegistry.markActive(workerId);
  }

  endWorkerRequest(workerId) {
    if (!workerId) return;
    const workerRec = this.workerRegistry.getWorker(workerId);
    if (workerRec?.meta && (workerRec.meta.inFlightCount || 0) > 0) {
      workerRec.meta.inFlightCount -= 1;
      workerRec.meta.lastSeenAt = Date.now();
    }
  }

  unregisterWorkerContext(workerId) {
    if (!workerId) return false;
    const workerRec = this.workerRegistry.getWorker(workerId);
    if (!workerRec) return false;
    if (workerRec.contextId) {
      this.#clearPostAdStabilityMonitor(workerRec.contextId);
      this.acquisitionManager.invalidateContext(workerRec.contextId);
      this.recoveryManager.invalidateContext(workerRec.contextId);
      this.recoveryTokens.delete(workerRec.contextId);
      this.mediaContexts.unbindWorker(workerRec.contextId, workerId);
      this.verifiedCleanMediaHandoffsByContext.delete(workerRec.contextId);
      this.cleanMediaPreparationsByContext.delete(workerRec.contextId);
      this.qualityRestoreByContext.delete(workerRec.contextId);
      const ctxRecoveryTimer = this.postAdRecoveryTimersByContext.get(workerRec.contextId);
      if (ctxRecoveryTimer || this.postAdRecoveryMetaByContext.has(workerRec.contextId)) {
        this.#stopPostAdRecovery('cancelled', {}, workerRec.contextId);
      }
      this.postAdRecoveryGenerationByContext.delete(workerRec.contextId);
      const mCtx = this.mediaContexts.getContext(workerRec.contextId);
      if (mCtx && mCtx.workerIds.size === 0) {
        for (const playerId of [...(mCtx.playerIds || [])]) {
          this.playerRegistry.bindContext(playerId, null);
          this.mediaContexts.unbindPlayer(workerRec.contextId, playerId);
        }
        this.mediaContexts.invalidateContext(workerRec.contextId, 'worker-unregistered');
      }
    }
    return this.workerRegistry.teardownWorker(workerId, 'worker-unregistered');
  }

  get workerContexts() {
    const view = new Map();
    for (const workerId of this.workerRegistry.ids?.() || []) {
      const rec = this.workerRegistry.getWorker(workerId);
      if (rec?.meta) view.set(workerId, rec.meta);
    }
    return view;
  }

  getActiveWorkerContextCount() {
    return this.workerRegistry.size;
  }

  getStatus() {
    return {
      ...this.status,
      channelMasterAcquired: this.channelMasterAcquired,
      channelTimelineEstablished: this.channelTimelineEstablished,
      activeWorkerContexts: this.workerRegistry.size,
      hasMultipleWorkers: this.workerRegistry.size > 1,
      hookDiagnostics: { ...this.status.hookDiagnostics },
      networkStats: { ...this.status.networkStats },
      architecture: {
        globalState: this.globalState.state,
        mediaContexts: this.mediaContexts.getDiagnostics(),
        workers: this.workerRegistry.getDiagnostics(),
        players: this.playerRegistry.getDiagnostics(),
        acquisition: this.acquisitionManager.getDiagnostics(),
        playback: this.playbackManager.getDiagnostics(),
        recovery: this.recoveryManager.getDiagnostics(),
      },
    };
  }

  subscribeStatus(listener) {
    if (this.destroyed) return () => { };
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }


  #updateStatus(patch) {
    if (this.destroyed) return;
    const prevAdActive = this.status.isAdActive;
    const nextStatus = { ...this.status, ...patch };
    const summary = this.mediaContexts.getActiveAdSummary(this.channelEpoch);
    let activeAdContextsCount = 0;
    let unresolvedAdContextsCount = 0;
    let secondaryAdStage = summary?.activeStage || null;
    for (const ctx of this.mediaContexts.getAllContexts?.() || []) {
      if (ctx.channelEpoch !== this.channelEpoch) continue;
      if (ctx.adState?.primaryAdActive || ctx.adState?.isAdActive) {
        activeAdContextsCount += 1;
        if (ctx.adState?.isAdActive) {
          unresolvedAdContextsCount += 1;
          if (ctx.adState?.activeStage && ctx.adState.activeStage !== 'idle') {
            secondaryAdStage = ctx.adState.activeStage;
          }
        }
      }
    }
    nextStatus.activeAdContextsCount = activeAdContextsCount;
    nextStatus.secondaryAdActive =
      (activeAdContextsCount > 1 && unresolvedAdContextsCount > 0) ||
      (unresolvedAdContextsCount > 0 && !nextStatus.isAdActive);
    nextStatus.secondaryAdStage = nextStatus.secondaryAdActive ? (secondaryAdStage || 'passthrough') : null;
    this.status = nextStatus;

    if (prevAdActive !== this.status.isAdActive) {
      this.#syncStallGuard(this.status.isAdActive);
    }

    for (const listener of this.statusListeners) {
      try {
        listener({ ...this.status });
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  #handleChannelChange(nextChannel) {
    if (this.destroyed || !nextChannel || nextChannel === this.currentChannel) return;

    const previousChannel = this.currentChannel;
    const hadPrevious = previousChannel !== null;
    this.currentChannel = nextChannel;

    if (!hadPrevious) {
      this.#updateStatus({ lastChannel: nextChannel });
      return;
    }

    this.channelEpoch += 1;
    this.primarySequenceWatermarks.clear();
    for (const monitor of [...this.postAdStabilityMonitors.values()]) {
      this.#clearPostAdStabilityMonitor(monitor.contextId);
    }
    if (previousChannel) this.mediaContexts.invalidateByChannel(previousChannel, { reason: 'channel-epoch-advanced' });
    this.mediaCapabilityGeneration += 1;
    this.mediaCapabilityCache.clear();
    this.mediaCapabilityInFlight.clear();
    try {
      const abortErr = new Error('Channel switched');
      abortErr.name = 'AbortError';
      this.channelAbortController.abort(abortErr);
    } catch {
      // Ignore abort errors
    }
    this.channelAbortController = new AbortController();
    this.channelMasterAcquired = false;
    this.channelTimelineEstablished = false;
    this.channelSwitchAwaitingLiveMedia = true;
    this.establishedMasterAcquisitionId = null;
    this.contaminatedAcquisitionId = null;
    this.contaminatedProfileCooldowns.clear();
    this.lastCleanMasterReacquireAt = 0;
    this.lastCleanMasterReacquireAtByContext.clear();
    this.pendingVerifiedCleanMaster = null;
    this.verifiedCleanMediaHandoff = null;
    this.cleanMediaPreparationInFlight = null;
    this.#detachStallVideoListeners();
    this.stallPlayRejected = false;
    this.lastVideoWaitingAt = 0;
    this.lastUserGestureAt = 0;
    this.videoPauseOrigin = 'unknown';
    this.lastUnchangedManifest = null;
    this.cleanLiveGeneration += 1;
    this.lastAdSignalAt = 0;
    this.adBreakStartedAt = 0;
    this.firstLiveDuringAdAt = 0;
    this.activeAdPlaylistUrl = null;
    this.activeAdRangeIds.clear();
    this.activeAdContext = null;
    this.channelRenditionByUrl.clear();
    this.mediaUrlContexts.clear();
    this.mediaMasterContexts.clear();
    this.sourceQualityMeta = null;
    this.downgradedQualitySince = 0;
    this.lastQualityRestoreAttemptAt = 0;
    this.qualityRestoreAttemptsCount = 0;
    this.downgradePreferredQuality = null;
    this.qualityRestoreHandoff = null;
    this.pendingCleanMasterQualityRestore = null;
    this.qualityRestoreInFlight = false;
    this.qualityHandoffInFlight = false;
    this.stalledSince = 0;
    this.stallLastTime = null;
    this.stallLastFrames = null;
    this.stallRecoveryAttempts = 0;
    this.stallPauseSince = 0;
    this.lastNudgeAt = 0;
    this.lastEntryRecoveryAt = 0;
    this.channelSwitchedAt = Date.now();
    this.channelEntryRecovered = false;
    this.lastSafeFallbackWarn = { key: null, at: 0 };
    this.#clearHoldTimer();
    this.#stopPostAdRecovery('cancelled');

    this.#updateStatus({
      lastChannel: nextChannel,
      isAdActive: false,
      activeProfile: null,
      lastCleanMasterProfileId: null,
      bestAcquiredResolution: null,
      bestAcquiredLabel: null,
      isDowngradedQuality: false,
      decodedResolution: null,
      qualityRestoreState: 'idle',
      lastMidRollCleanMediaReason: null,
      lastMidRollMismatchCounts: null,
      lastAdaptiveSwapDetail: null,
      activeStage: this.status.proxyStatus === 'ok' ? 'stage-1-proxy' : 'idle',
    });
  }

  setPageChannel(channel) {
    const normalized = typeof channel === 'string' && channel.trim()
      ? channel.trim().toLowerCase()
      : null;
    if (!normalized || normalized === this.currentChannel) return;
    if (this.currentChannel && this.currentChannel !== normalized) {
      this.retiredPageChannels.add(this.currentChannel);
      if (this.retiredPageChannels.size > 32) {
        const oldest = this.retiredPageChannels.values().next().value;
        if (oldest !== undefined) this.retiredPageChannels.delete(oldest);
      }
    }
    this.retiredPageChannels.delete(normalized);
    this.pageChannelAuthoritative = true;
    if (this.currentChannel === null) {
      this.currentChannel = normalized;
      this.#updateStatus({ lastChannel: normalized });
      return;
    }
    this.#handleChannelChange(normalized);
  }


  #getDecodedVideoHeight() {
    if (typeof document === 'undefined') return 0;
    const video = this.#findPrimaryVideo();
    if (!video || Number(video.readyState || 0) < 1 || video.paused || video.error) return 0;
    return Number(video.videoHeight || 0);
  }

  #recordQualityRestoreHandoff(channel, epoch, contextId = null) {
    const video = this.#findPrimaryVideo(false, contextId);
    const handoff = {
      channel,
      epoch,
      contextId,
      startedAt: Date.now(),
      baselineTime: video ? Number(video.currentTime || 0) : null,
      stableSince: 0,
      stableTime: null,
      stableFrames: null,
    };
    if (contextId) {
      const state = this.#getQualityRestoreState(contextId);
      state.handoffMeta = handoff;
      state.restoreState = 'handed-off';
    } else {
      this.qualityRestoreHandoff = handoff;
    }
  }

  confirmQualityRestoration(contextId = null) {
    const contextState = contextId ? this.#getQualityRestoreState(contextId) : null;
    const sourceQualityMeta = contextState?.sourceQualityMeta || this.sourceQualityMeta;
    const handoffState = contextState?.handoffMeta || this.qualityRestoreHandoff;
    const restoreState = contextState?.restoreState || this.status.qualityRestoreState;
    const isDowngraded = contextId ? Boolean(contextState?.isDowngraded ?? this.status.isDowngradedQuality) : this.status.isDowngradedQuality;
    if (!isDowngraded || !sourceQualityMeta?.height) {
      return false;
    }
    const cfg = this.configStore.get();
    if (!cfg?.enabled || (contextId ? this.mediaContexts.getContext(contextId)?.adState?.isAdActive : this.status.isAdActive)) {
      return false;
    }
    const currentPref = String(cfg.preferredQuality || 'chunked').toLowerCase();
    const preferredAtDowngrade = contextState?.preferredQuality || this.downgradePreferredQuality;
    if (preferredAtDowngrade && currentPref !== preferredAtDowngrade) {
      if (contextState) {
        contextState.isDowngraded = false;
        contextState.restoreState = 'cancelled-user';
        contextState.candidate = null;
        contextState.handoffMeta = null;
        return false;
      }
      this.downgradedQualitySince = 0;
      this.qualityRestoreAttemptsCount = 0;
      this.downgradePreferredQuality = null;
      this.qualityRestoreHandoff = null;
      this.#updateStatus({
        isDowngradedQuality: false,
        preferredQuality: cfg.preferredQuality || 'chunked',
        qualityRestoreState: 'cancelled-user',
      });
      return false;
    }
    if (restoreState === 'candidate-ready') {
      const p = contextState?.candidate || this.pendingVerifiedCleanMaster;
      if (!p || p.expiresAt <= Date.now()) {
        if (contextState) {
          contextState.candidate = null;
          contextState.restoreState = 'waiting';
        } else {
          this.pendingVerifiedCleanMaster = null;
          this.#updateStatus({ qualityRestoreState: 'waiting' });
        }
        return false;
      }
      return false;
    }
    if (restoreState !== 'handed-off') {
      return false;
    }
    const handoff = handoffState;
    if (!handoff || handoff.epoch !== this.channelEpoch || handoff.channel !== this.currentChannel || (contextId && handoff.contextId !== contextId)) {
      if (contextState) {
        contextState.handoffMeta = null;
        contextState.restoreState = 'waiting';
      } else {
        this.qualityRestoreHandoff = null;
        this.#updateStatus({ qualityRestoreState: 'waiting' });
      }
      return false;
    }
    if (Date.now() - handoff.startedAt >= QUALITY_RESTORE_HANDOFF_TIMEOUT_MS) {
      if (contextState) {
        contextState.handoffMeta = null;
        contextState.restoreState = contextState.attempts >= QUALITY_RESTORE_MAX_ATTEMPTS ? 'exhausted' : 'waiting';
      } else {
        this.qualityRestoreHandoff = null;
        this.#updateStatus({
          qualityRestoreState:
            this.qualityRestoreAttemptsCount >= QUALITY_RESTORE_MAX_ATTEMPTS ? 'exhausted' : 'waiting',
        });
      }
      return false;
    }
    const video = this.#findPrimaryVideo(false, contextId);
    if (!video || Number(video.readyState || 0) < 1 || video.paused || video.error) {
      return false;
    }
    const decodedHeight = Number(video.videoHeight || 0);
    if (decodedHeight < sourceQualityMeta.height) {
      return false;
    }
    const curTime = Number(video.currentTime || 0);
    const decodedFrames = this.#getDecodedFrameCount(video);
    const progressedFromHandoff =
      handoff.baselineTime === null ? Number(video.readyState || 0) >= 3 : curTime > handoff.baselineTime;
    if (!progressedFromHandoff) {
      return false;
    }
    const now = Date.now();
    if (!handoff.stableSince || handoff.stableTime === null) {
      handoff.stableSince = now;
      handoff.stableTime = curTime;
      handoff.stableFrames = decodedFrames;
      return false;
    }
    const frameProgress =
      decodedFrames === null || handoff.stableFrames === null || decodedFrames > handoff.stableFrames;
    if (
      now - handoff.stableSince < QUALITY_RESTORE_STABILITY_MS ||
      curTime - handoff.stableTime < 1 ||
      !frameProgress
    ) {
      if (curTime < handoff.stableTime || (decodedFrames !== null && handoff.stableFrames !== null && decodedFrames < handoff.stableFrames)) {
        handoff.stableSince = now;
        handoff.stableTime = curTime;
        handoff.stableFrames = decodedFrames;
      }
      return false;
    }
    const decodedRes = contextId ? this.#getDecodedVideoResolutionForContext(contextId) : this.#getDecodedVideoResolution();
    if (contextState) {
      contextState.isDowngraded = false;
      contextState.restoreState = 'restored';
      contextState.handoffMeta = null;
      contextState.candidate = null;
      contextState.attempts = 0;
    } else {
      this.downgradedQualitySince = 0;
      this.qualityRestoreAttemptsCount = 0;
      this.downgradePreferredQuality = null;
      this.qualityRestoreHandoff = null;
      this.#updateStatus({
        isDowngradedQuality: false,
        decodedResolution: decodedRes,
        qualityRestoreState: 'restored',
        qualityRestoredCount: this.status.qualityRestoredCount + 1,
      });
    }
    this.logger.info('Stage2N', 'Original quality confirmed by decoded video resolution and playback progress', {
      decodedResolution: decodedRes,
      currentTime: curTime,
      contextId,
      handoffDurationMs: Math.max(0, Date.now() - handoff.startedAt),
      stablePlaybackDurationMs: handoff.stableSince ? Math.max(0, Date.now() - handoff.stableSince) : 0,
    });
    return true;
  }

  #getDecodedVideoResolution() {
    if (typeof document === 'undefined') return null;
    const video = this.#findPrimaryVideo();
    if (!video || Number(video.readyState || 0) < 1) return null;
    const w = Number(video.videoWidth || 0);
    const h = Number(video.videoHeight || 0);
    if (w <= 0 || h <= 0) return null;
    return `${w}x${h}`;
  }

  #getDecodedVideoResolutionForContext(contextId) {
    const video = this.#findPrimaryVideo(false, contextId);
    if (!video || Number(video.readyState || 0) < 1) return null;
    const width = Number(video.videoWidth || 0);
    const height = Number(video.videoHeight || 0);
    return width > 0 && height > 0 ? `${width}x${height}` : null;
  }

  /**
   * Attempts to find a clean original-quality candidate after a temporary downgrade
   * (e.g. 1080p60 -> 360p -> 1080p60) without player restarts or infinite loops.
   * Transitions honestly: waiting -> pending -> candidate-ready (never directly restored).
   * Actual restoration ('restored') is confirmed ONLY after handoff AND decoded video resolution.
   */
  #getQualityRestoreState(contextId = null) {
    if (!contextId) return null;
    let state = this.qualityRestoreByContext.get(contextId);
    if (!state) {
      if (this.qualityRestoreByContext.size >= 32) {
        for (const [k] of this.qualityRestoreByContext) {
          const ctx = this.mediaContexts.getContext(k);
          if (!ctx || ctx.invalidated) this.qualityRestoreByContext.delete(k);
        }
      }
      const context = this.mediaContexts.getContext(contextId);
      state = {
        inFlight: false,
        attempts: 0,
        lastAttemptAt: 0,
        handoff: null,
        sourceQualityMeta: context?.sourceQualityMeta
          ? { ...context.sourceQualityMeta }
          : this.sourceQualityMeta ? { ...this.sourceQualityMeta } : null,
        downgradedSince: this.downgradedQualitySince || 0,
        preferredQuality: this.downgradePreferredQuality || null,
        restoreState: 'waiting',
        handoffMeta: null,
        candidate: null,
        isDowngraded: Boolean(this.status.isDowngradedQuality),
      };
      this.qualityRestoreByContext.set(contextId, state);
    }
    return state;
  }

  async maybeRestoreOriginalQuality(channel, requestEpoch, cfg, signal, contextId = null) {
    const ctxQualityState = this.#getQualityRestoreState(contextId);
    if (ctxQualityState ? ctxQualityState.inFlight : this.qualityRestoreInFlight) {
      return false;
    }
    if (contextId) {
      const mCtx = this.mediaContexts.getContext(contextId);
      if (!mCtx || mCtx.invalidated) return false;
      if (mCtx.adState?.isAdActive) return false;
    } else if (this.status.isAdActive) {
      return false;
    }
    const adActivityAtStart = contextId
      ? this.mediaContexts.getContext(contextId)?.adState?.lastAdSeenTs || 0
      : this.lastAdSignalAt;
    const sourceQualityMeta = ctxQualityState?.sourceQualityMeta || this.sourceQualityMeta;
    const isDowngraded = ctxQualityState ? Boolean(ctxQualityState.isDowngraded ?? this.status.isDowngradedQuality) : this.status.isDowngradedQuality;
    if (!channel || !cfg?.enabled || !isDowngraded) {
      return false;
    }
    if (requestEpoch !== this.channelEpoch || signal?.aborted) {
      return false;
    }
    const currentPref = String(cfg.preferredQuality || 'chunked').toLowerCase();
    const preferredAtDowngrade = ctxQualityState?.preferredQuality || this.downgradePreferredQuality;
    if (preferredAtDowngrade && currentPref !== preferredAtDowngrade) {
      // User manually changed preferred quality: respect it and cancel automatic restoration.
      this.downgradedQualitySince = 0;
      this.qualityRestoreAttemptsCount = 0;
      this.downgradePreferredQuality = null;
      this.qualityRestoreHandoff = null;
      this.#updateStatus({
        isDowngradedQuality: false,
        preferredQuality: cfg.preferredQuality || 'chunked',
        qualityRestoreState: 'cancelled-user',
      });
      return false;
    }
    if (!sourceQualityMeta || !sourceQualityMeta.height) {
      return false;
    }
    const now = Date.now();
    const restoreAttempts = ctxQualityState ? ctxQualityState.attempts : this.qualityRestoreAttemptsCount;
    const lastRestoreAttemptAt = ctxQualityState ? ctxQualityState.lastAttemptAt : this.lastQualityRestoreAttemptAt;
    if (restoreAttempts >= QUALITY_RESTORE_MAX_ATTEMPTS) {
      this.#updateStatus({ qualityRestoreState: 'exhausted' });
      return false;
    }
    if (lastRestoreAttemptAt > 0 && now - lastRestoreAttemptAt < QUALITY_RESTORE_COOLDOWN_MS) {
      return false;
    }

    if (ctxQualityState) {
      ctxQualityState.inFlight = true;
      ctxQualityState.lastAttemptAt = now;
      ctxQualityState.attempts += 1;
    } else {
      this.qualityRestoreInFlight = true;
      this.lastQualityRestoreAttemptAt = now;
      this.qualityRestoreAttemptsCount += 1;
    }
    this.#updateStatus({
      qualityRestoreState: 'pending',
      qualityRestoreAttemptsCount: this.status.qualityRestoreAttemptsCount + 1,
    });

    try {
      const masterUrl = `https://usher.ttvnw.net/api/channel/hls/${encodeURIComponent(channel)}.m3u8`;
      const acquired = await this.tryAcquireCleanMaster(masterUrl, {
        signal,
        allowMidRollReacquire: true,
        commitState: false,
        contextId,
        workerId: contextId ? [...(this.mediaContexts.getContext(contextId)?.workerIds || [])][0] || null : null,
      });

      const liveCfg = this.configStore.get();
      const livePref = String(liveCfg?.preferredQuality || 'chunked').toLowerCase();
      if (
        requestEpoch !== this.channelEpoch ||
        (contextId && (!this.mediaContexts.getContext(contextId) || this.qualityRestoreByContext.get(contextId) !== ctxQualityState)) ||
        (contextId
          ? (this.mediaContexts.getContext(contextId)?.adState?.lastAdSeenTs || 0) !== adActivityAtStart
          : this.lastAdSignalAt !== adActivityAtStart) ||
        signal?.aborted ||
        !liveCfg?.enabled ||
        (contextId ? this.mediaContexts.getContext(contextId)?.adState?.isAdActive : this.status.isAdActive) ||
        (preferredAtDowngrade && livePref !== preferredAtDowngrade)
      ) {
        if (contextId && ctxQualityState?.candidate?.acquisitionId === acquired?.acquisitionId) {
          ctxQualityState.candidate = null;
        } else if (acquired && this.pendingVerifiedCleanMaster?.acquisitionId === acquired.acquisitionId) {
          this.pendingVerifiedCleanMaster = null;
        }
        if (
          requestEpoch === this.channelEpoch &&
          preferredAtDowngrade &&
          livePref !== preferredAtDowngrade
        ) {
          this.downgradedQualitySince = 0;
          this.qualityRestoreAttemptsCount = 0;
          this.downgradePreferredQuality = null;
          this.qualityRestoreHandoff = null;
          this.#updateStatus({
            isDowngradedQuality: false,
            preferredQuality: liveCfg.preferredQuality || 'chunked',
            qualityRestoreState: 'cancelled-user',
          });
        }
        return false;
      }

      if (!acquired) {
        this.logger.warn('Stage2N', 'Original-quality clean candidate was not acquired', {
          channel,
          contextId,
          reason: this.status.lastCleanMasterRejectionReason || this.status.lastCleanMasterOutcome || 'no-candidate',
          candidateRejections: this.status.lastCleanMasterCandidateRejections || [],
          attempt: ctxQualityState?.attempts ?? this.qualityRestoreAttemptsCount,
        });
        this.#updateStatus({
          qualityRestoreState:
          (ctxQualityState?.attempts ?? this.qualityRestoreAttemptsCount) >= QUALITY_RESTORE_MAX_ATTEMPTS ? 'exhausted' : 'waiting',
        });
        return false;
      }

      const bestHeight = typeof acquired === 'object' ? (acquired.bestHeight || 0) : 0;
      const bestFrameRate = typeof acquired === 'object' ? (acquired.bestFrameRate || 0) : 0;
      const meetsOriginal =
        bestHeight >= sourceQualityMeta.height &&
        bestFrameRate >= Math.max(0, (sourceQualityMeta.frameRate || 0) - 1);

      if (!meetsOriginal) {
        this.logger.warn('Stage2N', 'Original-quality candidate rejected because it did not meet the saved source quality', {
          channel,
          contextId,
          candidateResolution: acquired.bestResolution || null,
          candidateHeight: bestHeight,
          candidateFrameRate: bestFrameRate,
          requiredHeight: sourceQualityMeta.height,
          requiredFrameRate: sourceQualityMeta.frameRate || 0,
        });
        this.#updateStatus({
          qualityRestoreState:
          (ctxQualityState?.attempts ?? this.qualityRestoreAttemptsCount) >= QUALITY_RESTORE_MAX_ATTEMPTS ? 'exhausted' : 'waiting',
        });
        return false;
      }

      if (ctxQualityState) {
        const acquiredCandidate = acquired && typeof acquired === 'object' ? acquired : null;
        const pending = this.pendingVerifiedCleanMaster?.acquisitionId === acquiredCandidate?.acquisitionId
          ? this.pendingVerifiedCleanMaster
          : null;
        ctxQualityState.candidate = {
          ...(pending || {}),
          ...(acquiredCandidate || {}),
          masterManifest: acquiredCandidate?.masterManifest || acquiredCandidate?.manifest || pending?.masterManifest || null,
          channel,
          epoch: requestEpoch,
          expiresAt: pending?.expiresAt || Date.now() + 4500,
        };
        ctxQualityState.restoreState = 'candidate-ready';
        ctxQualityState.isDowngraded = true;
      }

      // Candidate verified, NOT yet handed off or decoded: keep isDowngradedQuality=true.
      this.#updateStatus({
        bestAcquiredResolution: acquired.bestResolution || sourceQualityMeta.resolution || null,
        bestAcquiredLabel: acquired.bestLabel || sourceQualityMeta.label || null,
        ...(!ctxQualityState ? { qualityRestoreState: 'candidate-ready' } : {}),
        decodedResolution: contextId ? this.#getDecodedVideoResolutionForContext(contextId) : this.#getDecodedVideoResolution(),
      });
      this.logger.info('Stage2N', `Original-quality candidate ready for "${channel}" (awaiting handoff)`, {
        resolution: acquired.bestResolution || this.sourceQualityMeta.resolution,
        frameRate: bestFrameRate || this.sourceQualityMeta.frameRate,
      });
      return true;
    } finally {
      if (ctxQualityState) {
        ctxQualityState.inFlight = false;
      } else {
        this.qualityRestoreInFlight = false;
      }
    }
  }

  #selectQualityUpgradeVariant(primaryRendition, parsedMaster, targetMeta, unsupportedCodecKeys = null) {
    if (!primaryRendition || !parsedMaster || !targetMeta || !targetMeta.height) {
      return { uri: null, reason: 'missing-upgrade-metadata' };
    }
    if (primaryRendition.isAudioOnly || primaryRendition.hasMediaError) {
      return { uri: null, reason: 'primary-not-upgradeable' };
    }
    const activeVideo = this.#findPrimaryVideo();
    if (activeVideo?.error) {
      return { uri: null, reason: 'player-error-state' };
    }
    const pDet = primaryRendition.codecDetails || parseCodecDetails(primaryRendition.codecs);
    const expectedAudioGroup = primaryRendition.audioGroup || primaryRendition.audio || null;
    const declaredAudioGroups = new Set(
      parsedMaster.mediaTags
        .filter((m) => m.type === 'AUDIO')
        .map((m) => m.groupId)
        .filter(Boolean)
    );
    const hasMseApi =
      typeof MediaSource !== 'undefined' && typeof MediaSource.isTypeSupported === 'function';
    const hasCanPlayApi = typeof activeVideo?.canPlayType === 'function';
    const primaryHeight = primaryRendition.height || 0;
    const primaryFps = primaryRendition.frameRate || 0;

    const candidates = parsedMaster.variants
      .filter((v) => {
        if (!v.resolvedUri || !v.codecs) return false;
        if (unsupportedCodecKeys?.has(this.#getMediaCapabilityKey(v))) return false;
        const vHeight = v.height || 0;
        const vFps = v.frameRate || 0;
        // Must strictly improve over current rendition AND meet original target quality.
        const improvesCurrent =
          vHeight > primaryHeight || (vHeight === primaryHeight && vFps > primaryFps + 1);
        const meetsTarget =
          vHeight >= targetMeta.height && vFps >= Math.max(0, (targetMeta.frameRate || 0) - 1);
        if (!improvesCurrent || !meetsTarget) return false;

        const vDet = v.codecDetails || parseCodecDetails(v.codecs);
        if (!vDet.videoFamily || vDet.videoFamily === 'unknown') return false;
        if (pDet.videoFamily && pDet.videoFamily !== 'unknown') {
          if (pDet.videoFamily !== vDet.videoFamily) return false;
        } else if (vDet.videoFamily !== 'avc1') {
          return false;
        }
        if (primaryRendition.indexedFromMaster || pDet.audioFamily) {
          if (Boolean(pDet.audioFamily) !== Boolean(vDet.audioFamily)) return false;
          if (pDet.audioFamily && pDet.audioFamily !== vDet.audioFamily) return false;
        }
        if (primaryRendition.indexedFromMaster && Boolean(expectedAudioGroup) !== Boolean(v.audioGroup)) {
          return false;
        }
        if (v.audioGroup && !declaredAudioGroups.has(v.audioGroup)) return false;
        if (expectedAudioGroup && v.audioGroup !== expectedAudioGroup) return false;

        const mime = `video/mp4; codecs="${v.codecs}"`;
        if (hasMseApi) {
          if (!MediaSource.isTypeSupported(mime)) return false;
        } else if (hasCanPlayApi) {
          const support = activeVideo.canPlayType(mime);
          if (support !== 'probably' && support !== 'maybe') return false;
        } else {
          return false;
        }
        return true;
      })
      .sort(
        (a, b) =>
          (b.height || 0) - (a.height || 0) ||
          (b.frameRate || 0) - (a.frameRate || 0) ||
          (b.bandwidth || 0) - (a.bandwidth || 0)
      );

    if (candidates.length === 0) {
      return { uri: null, reason: 'no-compatible-upgrade-variant' };
    }
    return {
      uri: candidates[0].resolvedUri,
      reason: null,
      selectedVariant: candidates[0],
      upgradeMode: 'cross-quality-upgrade',
    };
  }

  async #tryActiveQualityHandoffMedia(channel, requestEpoch, primaryUrl, parsedPrimary, primaryManifest, cfg, signal, contextId = null) {
    const qualityState = contextId ? this.#getQualityRestoreState(contextId) : null;
    if (qualityState ? qualityState.handoffInFlight : this.qualityHandoffInFlight) {
      return null;
    }
    const p = qualityState?.candidate || this.pendingVerifiedCleanMaster;
    const candidateId = p?.acquisitionId ?? null;
    const clearOwnedPending = () => {
      if (qualityState && qualityState.candidate?.acquisitionId === candidateId) {
        qualityState.candidate = null;
        qualityState.restoreState = 'waiting';
      } else if (candidateId !== null && this.pendingVerifiedCleanMaster?.acquisitionId === candidateId) {
        this.pendingVerifiedCleanMaster = null;
      }
    };
    const isContextValid = () => {
      const liveCfg = this.configStore.get();
      const livePref = String(liveCfg?.preferredQuality || 'chunked').toLowerCase();
      if (requestEpoch !== this.channelEpoch || (contextId ? this.mediaContexts.getContext(contextId)?.channel !== channel : this.currentChannel !== channel)) return { ok: false, stale: true };
      if (!liveCfg?.enabled || signal?.aborted || (contextId ? this.mediaContexts.getContext(contextId)?.adState?.isAdActive : this.status.isAdActive)) return { ok: false, stale: false };
      if (!(qualityState ? qualityState.isDowngraded && qualityState.restoreState === 'candidate-ready' : this.status.isDowngradedQuality && this.status.qualityRestoreState === 'candidate-ready')) {
        return { ok: false, stale: false };
      }
      const preferredAtDowngrade = qualityState?.preferredQuality || this.downgradePreferredQuality;
      if (preferredAtDowngrade && livePref !== preferredAtDowngrade) {
        return { ok: false, stale: false, userCancelled: true, pref: liveCfg.preferredQuality || 'chunked' };
      }
      const currentCandidate = qualityState?.candidate || this.pendingVerifiedCleanMaster;
      if (!currentCandidate || currentCandidate.acquisitionId !== candidateId) {
        return { ok: false, stale: true };
      }
      if (currentCandidate.expiresAt <= Date.now()) {
        return { ok: false, stale: false, expired: true };
      }
      return { ok: true };
    };

    const initialCheck = isContextValid();
    if (!initialCheck.ok) {
      if (initialCheck.expired) clearOwnedPending();
      if (!initialCheck.stale && requestEpoch === this.channelEpoch) {
        if (initialCheck.userCancelled) {
          this.downgradedQualitySince = 0;
          this.qualityRestoreAttemptsCount = 0;
          this.downgradePreferredQuality = null;
          this.qualityRestoreHandoff = null;
          this.#updateStatus({
            isDowngradedQuality: false,
            preferredQuality: initialCheck.pref,
            qualityRestoreState: 'cancelled-user',
          });
        } else if (this.status.isDowngradedQuality && this.status.qualityRestoreState === 'candidate-ready') {
      if (qualityState) qualityState.restoreState = 'waiting';
      else this.#updateStatus({ qualityRestoreState: 'waiting' });
        }
      }
      return null;
    }

    const masterUrl = `https://usher.ttvnw.net/api/channel/hls/${encodeURIComponent(channel)}.m3u8`;
    const parsedMaster = parseMasterRenditions(p.masterManifest, masterUrl, cfg.preferredQuality);
    const primaryRendition = this.#identifyPrimaryRendition(primaryUrl, parsedPrimary);
    const configKey = `${cfg.enabled}|${cfg.strictMode}|${cfg.noBackupMode}|${cfg.allow2kHevc}`;
    const unsupportedCodecKeys = await this.#getExplicitlyUnsupportedCodecKeys(parsedMaster, { signal, requestEpoch, configKey });
    const postCapabilityCheck = isContextValid();
    if (!postCapabilityCheck.ok || unsupportedCodecKeys === null) {
      if (postCapabilityCheck.expired) clearOwnedPending();
      return false;
    }
    let selection = this.#selectCompatibleCleanVariant(primaryRendition, parsedMaster, {
      allowAdaptiveFallback: false,
      unsupportedCodecKeys,
    });
    if (!selection.uri) {
      // Mode B: genuine cross-quality restoration (e.g. 360p30 -> 1080p60, 720p60 -> 1080p60, 1080p60 -> 1440p60)
      // strictly gated to active quality restoration with codec, audio, and MSE/canPlayType verification.
      selection = this.#selectQualityUpgradeVariant(primaryRendition, parsedMaster, qualityState?.sourceQualityMeta || this.sourceQualityMeta, unsupportedCodecKeys);
    }
    if (!selection.uri) {
      clearOwnedPending();
      if (requestEpoch === this.channelEpoch) {
        this.#updateStatus({
          qualityRestoreState: 'waiting',
          lastMidRollCleanMediaReason: selection.reason,
          ...(selection.mismatchCounts ? { lastMidRollMismatchCounts: { ...selection.mismatchCounts } } : {}),
        });
      }
      return null;
    }

    if (qualityState) qualityState.handoffInFlight = true;
    else this.qualityHandoffInFlight = true;
    try {
      const res = await this.nativeFetch(selection.uri, {
        method: 'GET',
        credentials: 'omit',
        signal,
      });
      const postFetch = isContextValid();
      if (!postFetch.ok) {
        if (!postFetch.stale) clearOwnedPending();
        if (postFetch.userCancelled && requestEpoch === this.channelEpoch) {
          this.downgradedQualitySince = 0;
          this.qualityRestoreAttemptsCount = 0;
          this.downgradePreferredQuality = null;
          this.qualityRestoreHandoff = null;
          this.#updateStatus({
            isDowngradedQuality: false,
            preferredQuality: postFetch.pref,
            qualityRestoreState: 'cancelled-user',
          });
        } else if (!postFetch.stale && requestEpoch === this.channelEpoch && this.status.isDowngradedQuality) {
          this.#updateStatus({ qualityRestoreState: 'waiting' });
        }
        return null;
      }
      if (!res?.ok) {
        clearOwnedPending();
        this.#updateStatus({ qualityRestoreState: 'waiting', lastMidRollCleanMediaReason: 'media-http-error' });
        return null;
      }

      const effectiveMediaUrl = res.url || selection.uri;
      const rawMediaText = await res.text();
      const postBody = isContextValid();
      if (!postBody.ok) {
        if (!postBody.stale) clearOwnedPending();
        if (postBody.userCancelled && requestEpoch === this.channelEpoch) {
          this.downgradedQualitySince = 0;
          this.qualityRestoreAttemptsCount = 0;
          this.downgradePreferredQuality = null;
          this.qualityRestoreHandoff = null;
          this.#updateStatus({
            isDowngradedQuality: false,
            preferredQuality: postBody.pref,
            qualityRestoreState: 'cancelled-user',
          });
        } else if (!postBody.stale && requestEpoch === this.channelEpoch && this.status.isDowngradedQuality) {
          this.#updateStatus({ qualityRestoreState: 'waiting' });
        }
        return null;
      }
      if (!rawMediaText || !isMediaPlaylist(rawMediaText)) {
        clearOwnedPending();
        this.#updateStatus({ qualityRestoreState: 'waiting', lastMidRollCleanMediaReason: 'invalid-media-manifest' });
        return null;
      }

      const resolvedMediaText = resolveMediaPlaylistUris(rawMediaText, effectiveMediaUrl);
      const validation = validateMediaPlaylist(resolvedMediaText);
      const parsedClean = parseMediaPlaylist(resolvedMediaText);
      if (!validation.valid || parsedClean.segments.length === 0 || parsedClean.adSegments > 0 || hasAdMarkers(resolvedMediaText)) {
        clearOwnedPending();
        this.#updateStatus({ qualityRestoreState: 'waiting', lastMidRollCleanMediaReason: 'invalid-media-structure' });
        return null;
      }

      if (
        !areMediaPlaylistsCompatible(
          parsedPrimary,
          parsedClean,
          effectiveMediaUrl,
          primaryManifest,
          resolvedMediaText,
          { isPreRoll: false, primaryBaseUrl: primaryUrl }
        )
      ) {
        clearOwnedPending();
        this.#updateStatus({ qualityRestoreState: 'waiting', lastMidRollCleanMediaReason: 'incompatible-media-timeline' });
        return null;
      }

      clearOwnedPending();
      if (!contextId) {
        this.#indexMasterRenditions(masterUrl, p.masterManifest);
        this.channelMasterAcquired = true;
        this.establishedMasterAcquisitionId = p.acquisitionId;
        this.contaminatedAcquisitionId = null;
      }
      this.#recordQualityRestoreHandoff(channel, requestEpoch, contextId);
      if (qualityState) qualityState.candidate = null;
      this.#updateStatus({
        ...(!qualityState ? { qualityRestoreState: 'handed-off' } : {}),
        cleanMasterDeliveredCount: this.status.cleanMasterDeliveredCount + 1,
        lastMidRollCleanMediaReason: null,
      });
      this.logger.info('Stage2N', `Active quality handoff delivered for "${channel}"`, {
        resolution: selection.selectedVariant?.resolution || null,
        frameRate: selection.selectedVariant?.frameRate ?? null,
      });
      return resolvedMediaText;
    } catch {
      if (requestEpoch === this.channelEpoch && this.currentChannel === channel) {
        clearOwnedPending();
        if (this.status.isDowngradedQuality && this.status.qualityRestoreState === 'candidate-ready') {
          this.#updateStatus({ qualityRestoreState: 'waiting' });
        }
      }
      return null;
    } finally {
      if (qualityState) qualityState.handoffInFlight = false;
      else this.qualityHandoffInFlight = false;
    }
  }

  #getBufferAheadSeconds(contextId = null) {
    if (typeof document === 'undefined') return null;
    const video = this.#findPrimaryVideo(false, contextId);
    if (!video || !video.buffered || !Number.isInteger(video.buffered.length) || video.buffered.length < 0) return null;
    const currentTime = Number(video.currentTime);
    if (!Number.isFinite(currentTime) || currentTime < 0) return null;
    if (video.buffered.length === 0) return 0;
    for (let i = 0; i < video.buffered.length; i += 1) {
      let start;
      let end;
      try {
        start = Number(video.buffered.start(i));
        end = Number(video.buffered.end(i));
      } catch {
        return null;
      }
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start) return null;
      if (start <= currentTime + 0.05 && end >= currentTime - 0.05) {
        const ahead = Math.max(0, end - currentTime);
        if (ahead > MAX_CONTIGUOUS_BUFFER_AHEAD_SECONDS) return null;
        return Number(ahead.toFixed(3));
      }
    }
    return null;
  }

  #hasUninitializedPlaybackTimeline(contextId = null) {
    const video = this.#findPrimaryVideo(false, contextId);
    if (!video || video.error || video.seeking || !video.buffered) return false;
    const readyState = Number(video.readyState);
    const currentTime = Number(video.currentTime);
    let bufferedLength;
    try {
      bufferedLength = Number(video.buffered.length);
    } catch {
      return false;
    }
    if (!Number.isFinite(readyState) || readyState < 0 || readyState > 2 ||
      !Number.isFinite(currentTime) || currentTime < 0 || currentTime > 0.1 ||
      bufferedLength !== 0) return false;

    const decodedFrames = this.#getDecodedFrameCount(video);
    const noDecodedFrames = decodedFrames === 0 ||
      (decodedFrames === null && Number(video.videoWidth || 0) === 0 && Number(video.videoHeight || 0) === 0);
    return noDecodedFrames;
  }

  #hasObservedPlaybackTimeline(contextId = null) {
    const video = this.#findPrimaryVideo(false, contextId);
    if (!video || video.error || video.seeking) return false;
    const currentTime = Number(video.currentTime);
    if (Number.isFinite(currentTime) && currentTime > 0.1) return true;
    try {
      if (Number(video.buffered?.length) > 0) return true;
    } catch { return false; }
    return (this.#getDecodedFrameCount(video) || 0) > 0;
  }

  #getDecodedFrameCount(video) {
    try {
      const standard = Number(video?.getVideoPlaybackQuality?.()?.totalVideoFrames);
      if (Number.isFinite(standard) && standard >= 0) return standard;
      const webkit = Number(video?.webkitDecodedFrameCount);
      if (Number.isFinite(webkit) && webkit >= 0) return webkit;
      const gecko = Number(video?.mozPresentedFrames);
      if (Number.isFinite(gecko) && gecko >= 0) return gecko;
    } catch {
      // Some browser media wrappers expose throwing or cross-realm getters.
    }
    return null;
  }

  #requestVideoPlay(video, context, { onResolved, onRejected, allowPaused = false } = {}) {
    if (!video || (video.paused && !allowPaused) || this.stallPlayRejected || typeof video.play !== 'function') return false;
    const requestEpoch = this.channelEpoch;
    const now = Date.now();
    const pending = this.pendingRecoveryPlayByVideo.get(video);
    if (pending && requestEpoch === pending.epoch) {
      pending.onResolved.push(onResolved);
      pending.onRejected.push(onRejected);
      this.logger.warn('Engine', 'Concurrent recovery play request coalesced for the same video element', {
        recoveryActionSequence: pending.requestId,
        firstContext: pending.context,
        concurrentContext: context,
        playerId: pending.playerId,
        contextId: pending.contextId,
        pendingDurationMs: Math.max(0, now - pending.requestedAt),
      });
      return true;
    }
    const playerEntry = this.playerRegistry.getPlayerByElement(video);
    const record = {
      requestId: ++this.recoveryPlaySequence,
      epoch: requestEpoch,
      context,
      contextId: playerEntry?.contextId || this.stallVideoContextId || this.postAdRecoveryContextId || null,
      playerId: playerEntry?.id || null,
      requestedAt: now,
      beforeTime: Number.isFinite(Number(video.currentTime)) ? Number(video.currentTime) : null,
      beforeFrames: this.#getDecodedFrameCount(video),
      state: 'pending',
      onResolved: [onResolved],
      onRejected: [onRejected],
    };
    this.pendingRecoveryPlayByVideo.set(video, record);
    this.latestRecoveryPlayByVideo.set(video, record);
    const settle = (state, error = null) => {
      record.state = state;
      record.settledAt = Date.now();
      if (this.pendingRecoveryPlayByVideo.get(video) === record) this.pendingRecoveryPlayByVideo.delete(video);
      if (requestEpoch !== this.channelEpoch) return;
      if (state === 'resolved') {
        for (const callback of record.onResolved) callback?.();
        this.logger.debug('Engine', 'Recovery play() resolved', {
          recoveryActionSequence: record.requestId,
          context,
          contextId: record.contextId,
          playerId: record.playerId,
          elapsedMs: Math.max(0, record.settledAt - record.requestedAt),
          paused: Boolean(video.paused),
          currentTime: Number.isFinite(Number(video.currentTime)) ? Number(video.currentTime) : null,
          readyState: Number.isFinite(Number(video.readyState)) ? video.readyState : null,
          decodedFrames: this.#getDecodedFrameCount(video),
        });
        return;
      }
      if (this.#findPrimaryVideo() !== video) return;
      this.stallPlayRejected = true;
      for (const callback of record.onRejected) callback?.(error);
      this.logger.debug('Engine', 'Recovery play() rejected', {
        recoveryActionSequence: record.requestId,
        context,
        contextId: record.contextId,
        playerId: record.playerId,
        reason: error?.message || 'rejected',
        elapsedMs: Math.max(0, record.settledAt - record.requestedAt),
        paused: Boolean(video.paused),
        readyState: Number.isFinite(Number(video.readyState)) ? video.readyState : null,
        networkState: Number.isFinite(Number(video.networkState)) ? video.networkState : null,
      });
    };
    try {
      const playPromise = video.play();
      if (playPromise && typeof playPromise.then === 'function') {
        playPromise.then(() => settle('resolved'), (error) => settle('rejected', error));
      } else settle('resolved');
      return true;
    } catch (err) {
      settle('rejected', err);
      return false;
    }
  }

  #getRecoveryPlayCorrelation(video, now = Date.now()) {
    const request = video ? this.latestRecoveryPlayByVideo.get(video) : null;
    if (!request || request.epoch !== this.channelEpoch || now - request.requestedAt > 10_000) return null;
    const currentTime = Number(video.currentTime);
    const frames = this.#getDecodedFrameCount(video);
    const timeAdvanced = Number.isFinite(currentTime) && Number.isFinite(request.beforeTime) && currentTime - request.beforeTime >= 0.05;
    const framesAdvanced = frames !== null && request.beforeFrames !== null && frames > request.beforeFrames;
    const contextId = this.playerRegistry.getPlayerByElement(video)?.contextId || request.contextId || null;
    return {
      recoveryActionSequence: request.requestId,
      context: request.context,
      contextId,
      playerId: request.playerId,
      requestState: request.state,
      ageMs: Math.max(0, now - request.requestedAt),
      timeAdvancedSinceRequest: timeAdvanced,
      framesAdvancedSinceRequest: framesAdvanced,
      activeRecoverySystems: {
        adStallGuard: this.stallTimer !== null,
        contextPostAdRecovery: Boolean(contextId && this.postAdRecoveryTimersByContext.has(contextId)),
        legacyPostAdRecovery: this.postAdRecoveryTimer !== null,
        postAdStabilityMonitor: Boolean(contextId && this.postAdStabilityMonitors.has(contextId)),
      },
      sourceAttribution: 'correlation-only',
    };
  }

  #isDocumentHidden() {
    try {
      return typeof document !== 'undefined' &&
        (document.hidden === true || document.visibilityState === 'hidden');
    } catch {
      return false;
    }
  }

  #isVideoInPiP(video) {
    try {
      return Boolean(video && typeof document !== 'undefined' && document.pictureInPictureElement === video);
    } catch {
      return false;
    }
  }

  #hasRecoverableBufferGap(video) {
    if (!video?.buffered || !Number.isInteger(video.buffered.length) || video.buffered.length <= 0) return false;
    const currentTime = Number(video.currentTime);
    if (!Number.isFinite(currentTime) || currentTime < 0) return false;
    const ranges = [];
    try {
      for (let i = 0; i < video.buffered.length; i += 1) {
        const start = Number(video.buffered.start(i));
        const end = Number(video.buffered.end(i));
        if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start) return false;
        ranges.push({ start, end });
      }
    } catch {
      return false;
    }
    const currentRange = ranges.find(({ start, end }) => start <= currentTime + 0.05 && end >= currentTime - 0.05);
    if (currentRange && Math.max(0, currentRange.end - currentTime) >= 0.5) return false;
    const nextRange = ranges.find(({ start, end }) => start > currentTime + 0.1 && end - start >= 0.1);
    return Boolean(nextRange && nextRange.start - currentTime <= MAX_BUFFER_GAP_SEEK_SECONDS);
  }

  #isUserPlaybackEvent(event, video) {
    if (!event) return false;
    if (event.type === 'keydown' && GLOBAL_MEDIA_KEYS.has(event.key)) {
      this.lastMediaKeyAt = Date.now();
      return true;
    }
    const target = event.target;
    const playerSel = '[data-a-target="video-player"], .video-player, [data-a-target*="pbp"], [data-test-selector*="pbp"], .picture-by-picture-player';
    let fsEl = null;
    try { fsEl = typeof document !== 'undefined' ? (document.fullscreenElement || document.webkitFullscreenElement) : null; } catch { fsEl = null; }
    const container = video?.closest?.(playerSel) || null;
    const pointerInsidePlayer = target === video ||
      Boolean(container && target?.closest?.(playerSel) === container) ||
      Boolean(fsEl && target && (target === fsEl || fsEl.contains?.(target)));
    if (event.type === 'pointerdown' && pointerInsidePlayer) return true;
    if (event.type === 'keydown' && PLAYER_SHORTCUT_KEYS.has(event.key)) {
      const activeContainer = typeof document !== 'undefined' ? document.activeElement?.closest?.(playerSel) : null;
      if (container && activeContainer && activeContainer === container) return true;
      if (fsEl && document?.activeElement && (document.activeElement === fsEl || fsEl.contains?.(document.activeElement))) return true;
    }
    return false;
  }

  #getPauseCallerAttribution(video, pausedAt = Date.now(), contextId = null) {
    const raw = video ? this.lastPauseAttributionByVideo.get(video) : null;
    const freshCall = raw && pausedAt - raw.at <= 1500 ? raw : null;
    return {
      source: freshCall ? freshCall.source : 'event-only-no-native-wrapper',
      callAgeMs: freshCall ? Math.max(0, pausedAt - freshCall.at) : null,
      stack: freshCall ? freshCall.stack : [],
      inFullscreen: Boolean(typeof document !== 'undefined' && (document.fullscreenElement || document.webkitFullscreenElement)),
      inPiP: this.#isVideoInPiP(video),
      documentHidden: this.#isDocumentHidden(),
      userGestureAgeMs: this.lastUserGestureAt > 0 ? Math.max(0, pausedAt - this.lastUserGestureAt) : null,
      mediaKeyAgeMs: this.lastMediaKeyAt > 0 ? Math.max(0, pausedAt - this.lastMediaKeyAt) : null,
      mediaSessionPauseAgeMs: this.lastMediaSessionPauseAt > 0 ? Math.max(0, pausedAt - this.lastMediaSessionPauseAt) : null,
      hasBufferGap: this.#hasRecoverableBufferGap(video),
      activeSystems: {
        adStallGuard: this.stallTimer !== null,
        postAdRecovery: Boolean(contextId ? this.postAdRecoveryTimersByContext.has(contextId) : this.postAdRecoveryTimer !== null),
        stabilityMonitor: Boolean(this.postAdStabilityMonitors.has(contextId || '__legacy__')),
        qualityRestoreInFlight: Boolean(
          contextId ? this.qualityRestoreByContext.get(contextId)?.inFlight : this.qualityRestoreInFlight
        ),
      },
    };
  }

  #classifyPauseOrigin(video, contextId, localUserGestureAt, deliveredCleanMedia, pausedAt = Date.now()) {
    const playerEntry = video ? this.playerRegistry.getPlayerByElement(video) : null;
    const effectiveUserGestureAt = Math.max(localUserGestureAt || 0, this.lastUserGestureAt || 0);
    const recentGesture = effectiveUserGestureAt > 0 && pausedAt - effectiveUserGestureAt <= STALL_USER_GESTURE_WINDOW_MS;
    const recentMediaKey = this.lastMediaKeyAt > 0 && pausedAt - this.lastMediaKeyAt <= STALL_USER_GESTURE_WINDOW_MS;
    const recentMediaSession = this.lastMediaSessionPauseAt > 0 && pausedAt - this.lastMediaSessionPauseAt <= STALL_USER_GESTURE_WINDOW_MS;
    if (recentGesture || recentMediaKey || recentMediaSession || playerEntry?.userPaused === true) {
      return 'user';
    }
    if (this.#isVideoInPiP(video)) {
      return 'pip-control';
    }
    if (deliveredCleanMedia) {
      return 'unattributed-after-clean-handoff';
    }
    if (this.#isDocumentHidden()) {
      return 'background-preserved';
    }
    const hasLowReadyState = video != null && Number.isFinite(Number(video.readyState)) && Number(video.readyState) <= 2;
    const hasBufferGap = this.#hasRecoverableBufferGap(video);
    if (hasBufferGap || hasLowReadyState) {
      return 'unattributed-after-clean-progress';
    }
    return 'unknown-preserved';
  }

  #hasActivePostAdOwnerForVideo(video) {
    if (!video) return false;
    if (this.postAdRecoveryMeta?.videoElement === video && this.postAdRecoveryTimer !== null) return true;
    for (const meta of this.postAdRecoveryMetaByContext.values()) {
      if (meta?.videoElement === video) return true;
    }
    for (const monitor of this.postAdStabilityMonitors.values()) {
      if (monitor?.video === video) return true;
    }
    return false;
  }

  #installPauseDiagnostics() {
    if (this.pauseObserverInstalled) return;
    const engine = this;
    try {
      const proto = globalThis.HTMLMediaElement?.prototype;
      if (proto && typeof proto.pause === 'function') {
        const desc = Object.getOwnPropertyDescriptor(proto, 'pause');
        if (!desc || desc.configurable || desc.writable) {
          const origPause = proto.pause;
          const taPauseObserverWrapper = function taPauseObserverWrapper() {
            try {
              const pausedAt = Date.now();
              const stack = sanitizePauseStack(new Error().stack);
              engine.lastPauseAttributionByVideo.set(this, {
                at: pausedAt,
                source: 'native-pause-call',
                stack,
              });
            } catch {
              // Strict zero-interference passive observer.
            }
            return origPause.apply(this, arguments);
          };
          this.origMediaPause = origPause;
          this.pauseObserverWrapper = taPauseObserverWrapper;
          proto.pause = taPauseObserverWrapper;
          this.pauseObserverInstalled = true;
        }
      }
    } catch {
      // Restricted realm / Firefox Xray — continue safely without instrumentation.
    }
    try {
      const mediaSession = globalThis.navigator?.mediaSession;
      if (mediaSession && typeof mediaSession.setActionHandler === 'function') {
        const origSetActionHandler = mediaSession.setActionHandler;
        const wrappedSetActionHandler = function (action, handler) {
          if ((action === 'pause' || action === 'stop') && typeof handler === 'function') {
            const wrappedHandler = function (...args) {
              try { engine.lastMediaSessionPauseAt = Date.now(); } catch { /* passive */ }
              return handler.apply(this, args);
            };
            return origSetActionHandler.call(this, action, wrappedHandler);
          }
          return origSetActionHandler.apply(this, arguments);
        };
        this.origSetActionHandler = origSetActionHandler;
        this.mediaSessionWrapper = wrappedSetActionHandler;
        mediaSession.setActionHandler = wrappedSetActionHandler;
      }
    } catch {
      // Restricted navigator.mediaSession — ignore safely.
    }
  }

  #uninstallPauseDiagnostics() {
    try {
      const proto = globalThis.HTMLMediaElement?.prototype;
      if (proto && this.pauseObserverWrapper && proto.pause === this.pauseObserverWrapper && this.origMediaPause) {
        proto.pause = this.origMediaPause;
      }
    } catch {
      // Ignore restricted cleanup
    }
    try {
      const mediaSession = globalThis.navigator?.mediaSession;
      if (mediaSession && this.mediaSessionWrapper && mediaSession.setActionHandler === this.mediaSessionWrapper && this.origSetActionHandler) {
        mediaSession.setActionHandler = this.origSetActionHandler;
      }
    } catch {
      // Ignore restricted cleanup
    }
    this.pauseObserverInstalled = false;
    this.origMediaPause = null;
    this.pauseObserverWrapper = null;
    this.origSetActionHandler = null;
    this.mediaSessionWrapper = null;
  }

  #clearHoldTimer() {
    if (this.holdTimer !== null) {
      clearTimeout(this.holdTimer);
      this.holdTimer = null;
    }
  }

  #refreshHoldTimer() {
    this.#clearHoldTimer();
    this.holdTimer = setTimeout(() => {
      this.holdTimer = null;
      if (!this.status.isAdActive) return;
      if (Date.now() - this.lastAdSignalAt >= AD_HOLD_WINDOW_MS) {
        this.activeAdContext = null;
        this.activeAdPlaylistUrl = null;
        this.activeAdRangeIds.clear();
        this.#updateStatus({
          isAdActive: false,
          activeStage: this.status.proxyStatus === 'ok' ? 'stage-1-proxy' : 'idle',
          activeProfile: null,
          playbackOutcome: 'unknown',
        });
      }
    }, AD_HOLD_WINDOW_MS);
  }


  #detachStallVideoListeners() {
    if (this.userGestureAttached && typeof document !== 'undefined' && this.onUserGesture) {
      try {
        document.removeEventListener?.('pointerdown', this.onUserGesture, true);
        document.removeEventListener?.('keydown', this.onUserGesture, true);
      } catch {
        // Ignore cleanup errors
      }
    }
    this.userGestureAttached = false;
    this.onUserGesture = null;

    if (!this.stallVideoElement || !this.stallVideoListeners) {
      this.stallVideoElement = null;
      this.stallVideoListeners = null;
      this.stallVideoContextId = null;
      return;
    }
    const { onWaiting, onPause, onPlay } = this.stallVideoListeners;
    try {
      this.stallVideoElement.removeEventListener?.('waiting', onWaiting);
      this.stallVideoElement.removeEventListener?.('stalled', onWaiting);
      this.stallVideoElement.removeEventListener?.('pause', onPause);
      this.stallVideoElement.removeEventListener?.('play', onPlay);
    } catch {
      // Ignore cleanup errors
    }
    this.stallVideoElement = null;
    this.stallVideoListeners = null;
    this.stallVideoContextId = null;
  }

  #attachStallVideoListeners(video) {
    if (!video) return;
    if (video !== this.stallVideoElement) {
      this.#detachStallVideoListeners();
      this.stallVideoContextId = this.playerRegistry.getPlayerByElement(video)?.contextId || null;
      this.stallPlayRejected = false;
      this.stalledSince = 0;
      this.stallLastTime = null;
      this.stallLastFrames = null;
      this.stallRecoveryAttempts = 0;
      this.stallPauseSince = 0;
    }
    if (!this.userGestureAttached && typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      this.onUserGesture = (event) => {
        const primaryVideo = this.#findPrimaryVideo();
        if (!this.#isUserPlaybackEvent(event, primaryVideo)) return;
        this.lastUserGestureAt = Date.now();
        this.stallPlayRejected = false;
        if (primaryVideo?.paused) {
          this.videoPauseOrigin = 'user';
          this.videoPauseOrigins.set(primaryVideo, 'user');
          this.playbackManager.markUserPaused(primaryVideo, true);
          this.stallPauseSince = this.lastUserGestureAt;
          this.stallRecoveryAttempts = 0;
        }
        if (this.postAdRecoveryMeta) this.postAdRecoveryMeta.playAttempted = false;
      };
      try {
        document.addEventListener('pointerdown', this.onUserGesture, true);
        document.addEventListener('keydown', this.onUserGesture, true);
        this.userGestureAttached = true;
      } catch {
        this.userGestureAttached = false;
        this.onUserGesture = null;
      }
    }
    if (video === this.stallVideoElement) return;
    this.stallVideoElement = video;
    this.stallVideoListeners = null;
    this.lastVideoWaitingAt = 0;
    this.videoPauseOrigin = 'unknown';
    if (typeof video.addEventListener !== 'function') return;
    const onWaiting = () => {
      if (this.stallVideoElement !== video) return;
      this.lastVideoWaitingAt = Date.now();
    };
    const onPause = (event) => {
      if (this.stallVideoElement !== video) return;
      const pausedAt = Date.now();
      const deliveredCleanMedia = this.#hasCurrentVerifiedCleanHandoff(pausedAt, this.stallVideoContextId);
      const origin = this.#classifyPauseOrigin(video, this.stallVideoContextId, this.lastUserGestureAt, deliveredCleanMedia, pausedAt);
      this.videoPauseOrigin = origin;
      this.videoPauseOrigins.set(video, origin);
      if (origin === 'user' || origin === 'pip-control') {
        this.playbackManager.markUserPaused(video, true);
      }
      this.stallPauseSince = pausedAt;
      this.stalledSince = 0;
      this.stallLastTime = Number.isFinite(Number(video.currentTime)) ? Number(video.currentTime) : null;
      this.stallLastFrames = this.#getDecodedFrameCount(video);
      this.logger.debug('Engine', 'Player pause classified for bounded recovery', {
        pauseOrigin: this.videoPauseOrigin,
        recentUserGesture: origin === 'user',
        deliveredCleanMedia,
        eventTrusted: event?.isTrusted === true,
        callerAttribution: this.#getPauseCallerAttribution(video, pausedAt, this.stallVideoContextId),
        recoveryRequestCorrelation: this.#getRecoveryPlayCorrelation(video, pausedAt),
        playerId: this.playerRegistry.getPlayerByElement(video)?.id || null,
        contextId: this.stallVideoContextId,
        currentTime: Number.isFinite(Number(video.currentTime)) ? Number(video.currentTime) : null,
        readyState: Number.isFinite(Number(video.readyState)) ? video.readyState : null,
        networkState: Number.isFinite(Number(video.networkState)) ? video.networkState : null,
        decodedFrames: this.#getDecodedFrameCount(video),
        bufferAheadSeconds: this.#getBufferAheadSeconds(this.stallVideoContextId),
      });
    };
    const onPlay = () => {
      if (this.stallVideoElement !== video) return;
      this.videoPauseOrigin = 'unknown';
      this.videoPauseOrigins.delete(video);
      this.playbackManager.markUserPaused(video, false);
      this.stallPauseSince = 0;
    };
    this.stallVideoListeners = { onWaiting, onPause, onPlay };
    try {
      video.addEventListener('waiting', onWaiting);
      video.addEventListener('stalled', onWaiting);
      video.addEventListener('pause', onPause);
      video.addEventListener('play', onPlay);
    } catch {
      // Ignore attach errors
    }
  }

  #syncStallGuard(isAdActive) {
    if (!isAdActive) {
      if (this.stallTimer !== null) {
        clearInterval(this.stallTimer);
        this.stallTimer = null;
      }
      this.#detachStallVideoListeners();
      this.stallGuardGeneration += 1;
      this.stalledSince = 0;
      this.stallLastTime = null;
      this.stallLastFrames = null;
      this.stallRecoveryAttempts = 0;
      this.stallPauseSince = 0;
      return;
    }

    if (this.stallTimer !== null || typeof document === 'undefined') return;

    const generation = this.stallGuardGeneration;
    this.stallTimer = setInterval(() => {
      if (this.stallGuardGeneration !== generation || typeof document === 'undefined' || !this.status.isAdActive) return;
      const video = this.#findPrimaryVideo();
      if (!video) {
        this.#detachStallVideoListeners();
        this.stalledSince = 0;
        return;
      }
      this.#attachStallVideoListeners(video);
      this.stallVideoContextId = this.playerRegistry.getPlayerByElement(video)?.contextId || null;
      if (this.#hasActivePostAdOwnerForVideo(video)) {
        // Avoid competing recovery loops racing on the same <video> element.
        return;
      }
      if (video.seeking || video.error) {
        this.stalledSince = 0;
        this.stallLastTime = Number.isFinite(Number(video.currentTime)) ? Number(video.currentTime) : null;
        this.stallLastFrames = this.#getDecodedFrameCount(video);
        return;
      }

      const now = Date.now();
      if (video.paused) {
        this.stalledSince = 0;
        this.stallLastTime = Number.isFinite(Number(video.currentTime)) ? Number(video.currentTime) : null;
        this.stallLastFrames = this.#getDecodedFrameCount(video);
        const autoPauseDuration = this.videoPauseOrigin === 'unattributed-after-clean-handoff' && this.stallPauseSince > 0
          ? now - this.stallPauseSince
          : 0;
        if (autoPauseDuration < STALL_AUTO_PAUSE_RESUME_DELAY_MS ||
          !this.#hasCurrentVerifiedCleanHandoff(now, this.stallVideoContextId) ||
          this.stallRecoveryAttempts >= STALL_MAX_RECOVERY_ATTEMPTS ||
          now - this.lastNudgeAt < (this.stallRecoveryAttempts > 0 ? STALL_RETRY_COOLDOWN_MS : 0)) {
          return;
        }
        if (this.stallRecoveryAttempts === 0 && this.stallPlayRejected) this.stallPlayRejected = false;
        else if (this.stallPlayRejected && this.stallRecoveryAttempts >= 1) {
          // Allow one bounded retry after cooldown during verified clean handoff only.
          this.stallPlayRejected = false;
        }
        this.stallRecoveryAttempts += 1;
        this.lastNudgeAt = now;
        const playRequested = this.#requestVideoPlay(video, 'automatic-ad-handoff-pause', { allowPaused: true });
        this.logger.debug('Engine', 'Attempted bounded resume after automatic pause during verified clean handoff', {
          channel: this.currentChannel,
          playRequested,
          attempt: this.stallRecoveryAttempts,
        });
        return;
      }

      const currentTime = Number(video.currentTime);
      const currentFrames = this.#getDecodedFrameCount(video);
      if (!Number.isFinite(currentTime) || currentTime < 0) {
        this.stalledSince = 0;
        this.stallLastTime = null;
        this.stallLastFrames = currentFrames;
        return;
      }

      const timeAdvanced = this.stallLastTime !== null && currentTime - this.stallLastTime >= 0.05;
      const framesAvailable = currentFrames !== null && this.stallLastFrames !== null;
      const framesAdvanced = framesAvailable && currentFrames > this.stallLastFrames;
      const playbackAdvanced = framesAvailable ? timeAdvanced && framesAdvanced : timeAdvanced;
      this.stallLastTime = currentTime;
      this.stallLastFrames = currentFrames;
      if (playbackAdvanced) {
        this.stalledSince = 0;
        this.stallRecoveryAttempts = 0;
        this.stallPlayRejected = false;
        this.stallPauseSince = 0;
        return;
      }

      if (this.stalledSince === 0) {
        this.stalledSince = now;
        return;
      }

      const isStrict = this.status.activeStage === 'stage-3-strict';
      const frozenDecodedFrame = video.readyState > 2 && framesAvailable && !framesAdvanced;
      const stallThresholdMs = frozenDecodedFrame ? 2000 : isStrict ? 1000 : 1500;
      const nudgeCooldownMs = isStrict ? 2200 : 3500;

      const recoveryCooldownMs = this.stallRecoveryAttempts > 0 ? STALL_RETRY_COOLDOWN_MS : nudgeCooldownMs;
      if (now - this.stalledSince <= stallThresholdMs ||
        this.stallRecoveryAttempts >= STALL_MAX_RECOVERY_ATTEMPTS ||
        now - this.lastNudgeAt < recoveryCooldownMs) {
        return;
      }

      const nudged = this.#nudgeVideoToLiveBuffer(video);
      const bufferAhead = this.#getBufferAheadSeconds();
      if (nudged || (bufferAhead !== null && bufferAhead > 0.1)) {
        // A second attempt is allowed only after a bounded cooldown and only
        // while the same ad episode remains under observation.
        if (this.stallPlayRejected) this.stallPlayRejected = false;
        this.stallRecoveryAttempts += 1;
        this.lastNudgeAt = now;
        // A recovery seek is not proof of playback progress. Rebase the sample
        // so the seek itself cannot reset the one-attempt freeze budget.
        this.stallLastTime = Number.isFinite(Number(video.currentTime)) ? Number(video.currentTime) : null;
        this.stallLastFrames = this.#getDecodedFrameCount(video);
        const playRequested = this.#requestVideoPlay(video, 'stall-recovery');
        this.logger.debug('Engine', 'Attempted bounded stalled playback recovery during ad break', {
          nudged, bufferAhead, playRequested, attempt: this.stallRecoveryAttempts,
        });
      }
    }, 1000);
  }

  #hasCurrentVerifiedCleanHandoff(now = Date.now(), contextId = null) {
    const handoff = contextId ? this.#getVerifiedHandoff(contextId) : this.verifiedCleanMediaHandoff;
    const cfg = this.configStore.get();
    const configKey = `${cfg.enabled}|${cfg.strictMode}|${cfg.noBackupMode}|${cfg.allow2kHevc}`;
    let cleanUrlValid = false;
    try {
      const cleanUrl = new URL(handoff?.cleanMediaUrl);
      cleanUrlValid = cleanUrl.protocol === 'https:' || cleanUrl.protocol === 'http:';
    } catch {
      cleanUrlValid = false;
    }
    if (!handoff || handoff.deliveryConfirmed !== true || !cfg.enabled || handoff.expiresAt <= now || !cleanUrlValid ||
      handoff.channel !== this.currentChannel || handoff.epoch !== this.channelEpoch ||
      handoff.primaryPlaylistKey == null || handoff.configKey !== configKey ||
      !(handoff.acquisitionId || handoff.verifiedAcquisitionId)) return false;
    return handoff.acquisitionId == null || handoff.acquisitionId === this.establishedMasterAcquisitionId;
  }

  #findPrimaryVideo(requirePlayerContainer = false, contextId = null) {
    if (typeof document === 'undefined') return null;
    if (contextId) {
      const context = this.mediaContexts.getContext(contextId);
      if (!context) return null;
      const boundVideos = [];
      for (const playerId of context.playerIds) {
        const entry = this.playerRegistry.getPlayer(playerId);
        if (!entry) continue;
        let element = entry.element;
        try {
          if (element?.isConnected === false && entry.containerElement?.isConnected !== false) {
            const replacement = entry.containerElement?.querySelector?.('video');
            if (replacement && this.playerRegistry.replaceElement(playerId, replacement)) element = replacement;
          }
          if (element && element.isConnected !== false && !element.dataset?.taIgnore && element.getAttribute?.('aria-hidden') !== 'true') {
            boundVideos.push(element);
          }
        } catch {
          // Restricted Firefox/Xray access leaves this context without a safe player candidate.
        }
      }
      if (boundVideos.length === 0) return null;
      const primary = boundVideos.reduce((best, video) => {
        const area = (element) => {
          const rect = element.getBoundingClientRect?.();
          return rect ? Math.max(0, rect.width) * Math.max(0, rect.height) : 0;
        };
        return area(video) > area(best) ? video : best;
      });
      this.playbackManager.evaluateVideo(primary);
      return primary;
    }

    const hasPlayerContainer =
      requirePlayerContainer ||
      Boolean(document.querySelector?.('[data-a-target="video-player"], .video-player'));
    if (typeof document.querySelectorAll === 'function') {
      const videos = Array.from(document.querySelectorAll('video')).filter((v) => {
        if (!v) return false;
        if (v.dataset?.taIgnore || v.getAttribute?.('aria-hidden') === 'true') return false;
        return true;
      });
      if (videos.length > 0) {
        const playerVideos = videos.filter(
          (v) => v.closest?.('[data-a-target="video-player"], .video-player')
        );
        // Twitch can render a secondary stream beside the main player. Use the
        // largest visible player surface so its buffer and playback state cannot
        // drive recovery or quality decisions for the main player.
        const playerVideo = playerVideos.length > 1
          ? playerVideos.reduce((best, video) => {
            const area = (element) => {
              const rect = element.getBoundingClientRect?.();
              if (!rect || element.isConnected === false) return 0;
              return Math.max(0, rect.width) * Math.max(0, rect.height);
            };
            return area(video) > area(best) ? video : best;
          })
          : playerVideos[0];
        if (playerVideo) {
          this.playbackManager.evaluateVideo(playerVideo);
          return playerVideo;
        }
        if (hasPlayerContainer) return null;
        const activeVideo = videos.find(
          (v) => !v.paused || v.readyState > 0 || (v.buffered && v.buffered.length > 0)
        );
        if (activeVideo) {
          this.playbackManager.evaluateVideo(activeVideo);
          return activeVideo;
        }
        return null;
      }
    }
    const fallback = document.querySelector?.('video') ?? null;
    if (!fallback) return null;
    if (hasPlayerContainer && typeof fallback.closest === 'function') {
      if (!fallback.closest('[data-a-target="video-player"], .video-player')) return null;
    }
    this.playbackManager.evaluateVideo(fallback);
    return fallback;
  }

  getPrimaryVideoForContext(contextId) {
    return this.#findPrimaryVideo(false, contextId);
  }

  #getVideoSourceKey(video) {
    if (!video) return '';
    return String(video.currentSrc || video.src || '');
  }

  #detachRecoveryVideoListeners(meta) {
    if (!meta) return;
    if (meta.videoElement) {
      try {
        if (meta.onSeekEvent) {
          meta.videoElement.removeEventListener?.('seeking', meta.onSeekEvent);
          meta.videoElement.removeEventListener?.('seeked', meta.onSeekEvent);
        }
        if (meta.onPauseEvent) meta.videoElement.removeEventListener?.('pause', meta.onPauseEvent);
        if (meta.onPlayEvent) meta.videoElement.removeEventListener?.('play', meta.onPlayEvent);
      } catch {
        // Ignore listener cleanup errors
      }
    }
    meta.onSeekEvent = null;
    meta.onPauseEvent = null;
    meta.onPlayEvent = null;
    if (meta.onUserGesture && typeof document !== 'undefined') {
      try {
        document.removeEventListener?.('pointerdown', meta.onUserGesture, true);
        document.removeEventListener?.('keydown', meta.onUserGesture, true);
      } catch {
        // Ignore listener cleanup errors
      }
    }
    meta.onUserGesture = null;
  }

  #attachRecoveryVideoListeners(meta, video) {
    this.#detachRecoveryVideoListeners(meta);
    if (!video || typeof video.addEventListener !== 'function') return;
    const onSeekEvent = () => {
      if (!this.#isRecoveryMetaCurrent(meta)) return;
      const curTime = Number(video.currentTime || 0);
      meta.baselineTime = curTime;
      meta.lastObservedTime = curTime;
      meta.ignoreNextDelta = true;
    };
    const onPauseEvent = (event) => {
      if (!this.#isRecoveryMetaCurrent(meta)) return;
      const now = Date.now();
      const deliveredCleanMedia = this.#hasCurrentVerifiedCleanHandoff(now, meta.contextId);
      const context = meta.contextId ? this.mediaContexts.getContext(meta.contextId) : null;
      const origin = this.#classifyPauseOrigin(
        video,
        meta.contextId,
        meta.lastUserGestureAt,
        deliveredCleanMedia && (!context || context.adState?.isAdActive !== true),
        now
      );
      meta.pauseOrigin = origin;
      this.videoPauseOrigins.set(video, origin);
      if (origin === 'user' || origin === 'pip-control') {
        this.playbackManager.markUserPaused(video, true);
      }
      meta.pauseStartedAt = now;
      meta.autoPauseResumeEligible =
        (origin === 'unattributed-after-clean-handoff' && deliveredCleanMedia) ||
        origin === 'unattributed-after-clean-progress';
      this.logger.debug('Engine', 'Player pause classified during post-ad recovery', {
        channel: meta.channel,
        contextId: meta.contextId,
        pauseOrigin: meta.pauseOrigin,
        recentUserGesture: origin === 'user',
        eventTrusted: event?.isTrusted === true,
        deliveredCleanMedia,
        callerAttribution: this.#getPauseCallerAttribution(video, now, meta.contextId),
        contextAdActive: context?.adState?.isAdActive ?? null,
        recoveryRequestCorrelation: this.#getRecoveryPlayCorrelation(video, now),
        playerId: this.playerRegistry.getPlayerByElement(video)?.id || null,
        currentTime: Number.isFinite(Number(video.currentTime)) ? Number(video.currentTime) : null,
        readyState: Number.isFinite(Number(video.readyState)) ? video.readyState : null,
        networkState: Number.isFinite(Number(video.networkState)) ? video.networkState : null,
        decodedFrames: this.#getDecodedFrameCount(video),
        bufferAheadSeconds: this.#getBufferAheadSeconds(meta.contextId),
      });
    };
    const onPlayEvent = () => {
      if (!this.#isRecoveryMetaCurrent(meta)) return;
      this.videoPauseOrigins.delete(video);
      this.playbackManager.markUserPaused(video, false);
      meta.pauseOrigin = 'unknown';
      meta.autoPauseResumeEligible = false;
    };
    meta.onSeekEvent = onSeekEvent;
    meta.onPauseEvent = onPauseEvent;
    meta.onPlayEvent = onPlayEvent;
    try {
      video.addEventListener('seeking', onSeekEvent);
      video.addEventListener('seeked', onSeekEvent);
      video.addEventListener('pause', onPauseEvent);
      video.addEventListener('play', onPlayEvent);
    } catch {
      // Ignore listener attach errors
    }

    if (typeof document?.addEventListener === 'function' && !meta.onUserGesture) {
      meta.onUserGesture = (event) => {
        if (!this.#isUserPlaybackEvent(event, video)) return;
        meta.lastUserGestureAt = Date.now();
        this.lastUserGestureAt = meta.lastUserGestureAt;
        if (video.paused) {
          meta.pauseOrigin = 'user';
          this.videoPauseOrigins.set(video, 'user');
          this.playbackManager.markUserPaused(video, true);
          meta.autoPauseResumeEligible = false;
        }
      };
      try {
        document.addEventListener('pointerdown', meta.onUserGesture, true);
        document.addEventListener('keydown', meta.onUserGesture, true);
      } catch {
        meta.onUserGesture = null;
      }
    }
  }

  #isRecoveryMetaCurrent(meta) {
    return meta?.contextId
      ? this.postAdRecoveryMetaByContext.get(meta.contextId) === meta
      : this.postAdRecoveryMeta === meta && this.recoveryGeneration === meta.generation;
  }

  #stopPostAdRecovery(nextState = 'idle', extraPatch = {}, targetContextId = null) {
    if (targetContextId) {
      const tokenKey = this.recoveryContextKeysByMediaContext.get(targetContextId) || targetContextId;
      const token = this.recoveryTokens.get(tokenKey);
      if (token) {
        this.recoveryManager.endAttempt(token, {
          succeeded: nextState === 'stable',
          cancelled: nextState === 'cancelled',
        });
        this.recoveryTokens.delete(tokenKey);
      }
      this.recoveryContextKeysByMediaContext.delete(targetContextId);
    } else if (this.recoveryTokens.size > 0) {
      for (const [ctxId, token] of [...this.recoveryTokens.entries()]) {
        this.recoveryManager.endAttempt(token, {
          succeeded: nextState === 'stable',
          cancelled: nextState === 'cancelled',
        });
        this.recoveryTokens.delete(ctxId);
      }
    }
    if (targetContextId) {
      const timer = this.postAdRecoveryTimersByContext.get(targetContextId);
      if (timer !== undefined) clearInterval(timer);
      this.postAdRecoveryTimersByContext.delete(targetContextId);
      const meta = this.postAdRecoveryMetaByContext.get(targetContextId);
      this.#detachRecoveryVideoListeners(meta);
      this.postAdRecoveryMetaByContext.delete(targetContextId);
      if (this.postAdRecoveryMeta === meta) {
        this.postAdRecoveryMeta = null;
        this.postAdRecoveryTimer = null;
      }
      if (meta) this.#updateStatus({ recoveryState: nextState, ...extraPatch });
      return;
    }
    if (this.postAdRecoveryTimer !== null) {
      clearInterval(this.postAdRecoveryTimer);
      this.postAdRecoveryTimer = null;
    }
    this.#detachRecoveryVideoListeners(this.postAdRecoveryMeta);
    this.recoveryGeneration += 1;
    this.postAdRecoveryMeta = null;
    this.#updateStatus({
      recoveryState: nextState,
      ...extraPatch,
    });
  }

  #clearPostAdStabilityMonitor(contextId = null) {
    const key = contextId || '__legacy__';
    const monitor = this.postAdStabilityMonitors.get(key);
    if (!monitor) return;
    clearInterval(monitor.timer);
    try {
      monitor.video?.removeEventListener?.('pause', monitor.onPause);
      monitor.video?.removeEventListener?.('play', monitor.onPlay);
    } catch { /* detached media element */ }
    if (typeof document !== 'undefined' && monitor.onUserGesture) {
      try {
        document.removeEventListener?.('pointerdown', monitor.onUserGesture, true);
        document.removeEventListener?.('keydown', monitor.onUserGesture, true);
      } catch { /* detached document */ }
    }
    this.postAdStabilityMonitors.delete(key);
  }

  #startPostAdStabilityMonitor(meta, video) {
    const key = meta.contextId || '__legacy__';
    this.#clearPostAdStabilityMonitor(meta.contextId);
    const monitor = {
      channel: meta.channel,
      epoch: meta.epoch,
      contextId: meta.contextId,
      recoveryContextId: meta.recoveryContextId,
      startedAt: Date.now(),
      video,
      sourceKey: this.#getVideoSourceKey(video),
      lastTime: Number(video.currentTime || 0),
      lastFrames: this.#getDecodedFrameCount(video),
      stalledPolls: 0,
      interruptionObserved: false,
      attempts: 0,
      pauseResumeAttempts: 0,
      pauseRetrySuppressed: false,
      progressSincePauseResume: false,
      pauseRetrySuppressionLogged: false,
      lastAttemptAt: 0,
      pauseOrigin: null,
      pauseStartedAt: 0,
      lastUserGestureAt: Math.max(meta.lastUserGestureAt || 0, this.lastUserGestureAt || 0),
      pauseLogged: false,
      onPause: null,
      onPlay: null,
      onUserGesture: null,
      timer: null,
    };
    monitor.onPlay = () => {
      if (this.postAdStabilityMonitors.get(key) !== monitor) return;
      this.videoPauseOrigins.delete(monitor.video);
      this.playbackManager.markUserPaused(monitor.video, false);
      monitor.pauseOrigin = null;
      monitor.pauseStartedAt = 0;
      monitor.pauseLogged = false;
    };
    monitor.onPause = (event) => {
      if (this.postAdStabilityMonitors.get(key) !== monitor) return;
      const now = Date.now();
      const context = monitor.contextId ? this.mediaContexts.getContext(monitor.contextId) : null;
      const deliveredCleanMedia = this.#hasCurrentVerifiedCleanHandoff(now, monitor.contextId);
      const repeatedAfterRecovery = monitor.pauseResumeAttempts > 0 && !monitor.progressSincePauseResume;
      const classified = this.#classifyPauseOrigin(
        monitor.video,
        monitor.contextId,
        monitor.lastUserGestureAt,
        deliveredCleanMedia && (!context || context.adState?.isAdActive !== true),
        now
      );
      monitor.pauseOrigin =
        classified === 'user' || classified === 'pip-control' || classified === 'background-preserved'
          ? classified
          : repeatedAfterRecovery
            ? 'repeated-after-recovery-before-progress'
            : classified;
      if (monitor.pauseOrigin === 'user' || monitor.pauseOrigin === 'pip-control') {
        this.videoPauseOrigins.set(monitor.video, monitor.pauseOrigin);
        this.playbackManager.markUserPaused(monitor.video, true);
      } else if (monitor.pauseOrigin === 'background-preserved' || monitor.pauseOrigin === 'unknown-preserved') {
        this.videoPauseOrigins.set(monitor.video, monitor.pauseOrigin);
      }
      if (repeatedAfterRecovery) monitor.pauseRetrySuppressed = true;
      monitor.pauseStartedAt = now;
      monitor.interruptionObserved = true;
      monitor.pauseLogged = false;
      this.logger.debug('Engine', 'Post-ad pause observed after confirmed playback progress', {
        channel: monitor.channel,
        contextId: monitor.contextId,
        pauseOrigin: monitor.pauseOrigin,
        recentUserGesture: monitor.pauseOrigin === 'user',
        eventTrusted: event?.isTrusted === true,
        callerAttribution: this.#getPauseCallerAttribution(monitor.video, now, monitor.contextId),
        recoveryRequestCorrelation: this.#getRecoveryPlayCorrelation(monitor.video, now),
        playerId: this.playerRegistry.getPlayerByElement(monitor.video)?.id || null,
        currentTime: Number.isFinite(Number(monitor.video?.currentTime)) ? Number(monitor.video.currentTime) : null,
        readyState: Number.isFinite(Number(monitor.video?.readyState)) ? Number(monitor.video.readyState) : null,
        networkState: Number.isFinite(Number(monitor.video?.networkState)) ? Number(monitor.video.networkState) : null,
        decodedFrames: this.#getDecodedFrameCount(monitor.video),
        bufferAheadSeconds: this.#getBufferAheadSeconds(monitor.contextId),
        aggregateAdActive: this.status.isAdActive,
        contextAdActive: context?.adState?.isAdActive ?? null,
      });
    };
    try {
      video?.addEventListener?.('pause', monitor.onPause);
      video?.addEventListener?.('play', monitor.onPlay);
    } catch { /* restricted media wrapper */ }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      monitor.onUserGesture = (event) => {
        if (!this.#isUserPlaybackEvent(event, monitor.video)) return;
        monitor.lastUserGestureAt = Date.now();
        this.lastUserGestureAt = monitor.lastUserGestureAt;
      };
      try {
        document.addEventListener('pointerdown', monitor.onUserGesture, true);
        document.addEventListener('keydown', monitor.onUserGesture, true);
      } catch { monitor.onUserGesture = null; }
    }
    monitor.timer = setInterval(() => {
      if (this.postAdStabilityMonitors.get(key) !== monitor) return;
      const now = Date.now();
      const activeContext = monitor.contextId ? this.mediaContexts.getContext(monitor.contextId) : null;
      if (!this.configStore.get().enabled || this.channelEpoch !== monitor.epoch ||
        (this.currentChannel && monitor.channel && this.currentChannel !== monitor.channel) ||
        (monitor.contextId ? !activeContext || activeContext.adState?.isAdActive : this.status.isAdActive)) {
        this.#clearPostAdStabilityMonitor(monitor.contextId);
        return;
      }
      const currentVideo = this.#findPrimaryVideo(Boolean(monitor.video?.closest?.('[data-a-target="video-player"], .video-player')), monitor.contextId);
      if (!currentVideo || currentVideo.error || currentVideo.networkState === 3) {
        // Do not act on a missing or failed media element.
        this.#updateStatus({ recoveryState: 'unstable', playbackOutcome: 'progress-not-stable' });
        this.#clearPostAdStabilityMonitor(monitor.contextId);
        return;
      }
      if (currentVideo.paused) {
        if (monitor.pauseOrigin === 'user' || monitor.pauseOrigin === 'pip-control' ||
            this.playerRegistry.getPlayerByElement(currentVideo)?.userPaused === true) {
          this.#updateStatus({ recoveryState: 'skipped-paused', playbackOutcome: 'user-paused' });
          this.#clearPostAdStabilityMonitor(monitor.contextId);
          return;
        }
        if (monitor.pauseOrigin === 'background-preserved' || monitor.pauseOrigin === 'unknown-preserved') {
          if (!monitor.pauseLogged) {
            monitor.pauseLogged = true;
            this.#updateStatus({ recoveryState: 'skipped-paused', playbackOutcome: 'pause-preserved-unknown-origin' });
            this.logger.warn('Engine', 'Post-ad playback pause preserved because origin could not be proven unintended', {
              channel: monitor.channel,
              contextId: monitor.contextId,
              pauseOrigin: monitor.pauseOrigin,
              callerAttribution: this.#getPauseCallerAttribution(currentVideo, now, monitor.contextId),
            });
          }
          return;
        }
        if (monitor.pauseRetrySuppressed) {
          if (!monitor.pauseRetrySuppressionLogged) {
            monitor.pauseRetrySuppressionLogged = true;
            this.#updateStatus({ recoveryState: 'unstable', playbackOutcome: 'pause-recurred-after-recovery' });
            this.logger.warn('Engine', 'Post-ad resume retry suppressed after pause recurred before media progress', {
              channel: monitor.channel,
              contextId: monitor.contextId,
              attempts: monitor.pauseResumeAttempts,
              pauseOrigin: monitor.pauseOrigin,
              callerAttribution: this.#getPauseCallerAttribution(currentVideo, now, monitor.contextId),
            });
          }
          return;
        }
        const maxMonitorDurationMs = monitor.extendedWatch ? 120_000 : 60_000;
        if (now - monitor.startedAt >= maxMonitorDurationMs) {
          this.#updateStatus({ recoveryState: 'unstable', playbackOutcome: 'progress-not-stable' });
          this.#clearPostAdStabilityMonitor(monitor.contextId);
          return;
        }
        const eligibleAutoPause =
          monitor.pauseOrigin === 'unattributed-after-clean-progress' ||
          monitor.pauseOrigin === 'unattributed-after-clean-handoff';
        if (eligibleAutoPause &&
          now - monitor.pauseStartedAt >= STALL_AUTO_PAUSE_RESUME_DELAY_MS &&
          monitor.pauseResumeAttempts === 0) {
          monitor.pauseResumeAttempts += 1;
          monitor.progressSincePauseResume = false;
          monitor.attempts += 1;
          monitor.lastAttemptAt = now;
          const nudged = this.#nudgeVideoToLiveBuffer(currentVideo);
          const requested = this.#requestVideoPlay(currentVideo, 'late-post-ad-automatic-pause', {
            allowPaused: true,
            onResolved: () => {
              if (this.postAdStabilityMonitors.get(key) === monitor) {
                this.#updateStatus({ recoveryActionsAppliedCount: this.status.recoveryActionsAppliedCount + 1 });
              }
            },
          });
          if (nudged && !requested) {
            this.#updateStatus({ recoveryActionsAppliedCount: this.status.recoveryActionsAppliedCount + 1 });
          }
          this.logger.warn('Engine', 'Attempted one bounded resume after an evidenced post-ad stall/gap pause', {
            channel: monitor.channel,
            contextId: monitor.contextId,
            pauseOrigin: monitor.pauseOrigin,
            nudged,
            requested,
            attempt: monitor.pauseResumeAttempts,
            callerAttribution: this.#getPauseCallerAttribution(currentVideo, now, monitor.contextId),
          });
        } else if (!eligibleAutoPause && !monitor.pauseLogged) {
          monitor.pauseLogged = true;
          this.logger.warn('Engine', 'Post-ad playback is paused with no reliable ownership signal; preserving pause', {
            channel: monitor.channel,
            contextId: monitor.contextId,
            pauseOrigin: monitor.pauseOrigin || 'unattributed',
            callerAttribution: this.#getPauseCallerAttribution(currentVideo, now, monitor.contextId),
          });
        }
        return;
      }
      const sourceKey = this.#getVideoSourceKey(currentVideo);
      const currentTime = Number(currentVideo.currentTime || 0);
      const currentFrames = this.#getDecodedFrameCount(currentVideo);
      if (currentVideo !== monitor.video || sourceKey !== monitor.sourceKey) {
        try {
          monitor.video?.removeEventListener?.('pause', monitor.onPause);
          monitor.video?.removeEventListener?.('play', monitor.onPlay);
        } catch { /* replaced media element */ }
        monitor.video = currentVideo;
        try {
          currentVideo.addEventListener?.('pause', monitor.onPause);
          currentVideo.addEventListener?.('play', monitor.onPlay);
        } catch { /* restricted media wrapper */ }
        monitor.sourceKey = sourceKey;
        monitor.lastTime = currentTime;
        monitor.lastFrames = currentFrames;
        monitor.stalledPolls = 0;
        monitor.interruptionObserved = true;
        return;
      }
      const framesAdvanced = currentFrames !== null && monitor.lastFrames !== null && currentFrames > monitor.lastFrames;
      const timeAdvanced = Number.isFinite(currentTime) && currentTime - monitor.lastTime >= 0.05;
      monitor.lastTime = currentTime;
      monitor.lastFrames = currentFrames;
      if (timeAdvanced || framesAdvanced) {
        monitor.stalledPolls = 0;
        monitor.progressSincePauseResume = true;
        monitor.pauseRetrySuppressed = false;
        monitor.pauseRetrySuppressionLogged = false;
        monitor.pauseResumeAttempts = 0;
        monitor.pauseOrigin = null;
        monitor.pauseStartedAt = 0;
        monitor.pauseLogged = false;
      } else {
        monitor.stalledPolls += 1;
        if (monitor.stalledPolls >= 2) monitor.interruptionObserved = true;
        if (monitor.stalledPolls === 2) {
          this.logger.warn('Engine', 'Post-ad playback froze after initial progress; bounded stability recovery started', {
            channel: monitor.channel,
            contextId: monitor.contextId,
            elapsedMs: now - monitor.startedAt,
            readyState: currentVideo.readyState ?? null,
            networkState: currentVideo.networkState ?? null,
            bufferAheadSeconds: this.#getBufferAheadSeconds(monitor.contextId),
          });
        }
        if (monitor.stalledPolls >= 3 && monitor.attempts < POST_AD_RECOVERY_MAX_ATTEMPTS &&
          (monitor.attempts === 0 || now - monitor.lastAttemptAt >= POST_AD_RECOVERY_COOLDOWN_MS)) {
          monitor.attempts += 1;
          monitor.lastAttemptAt = now;
          monitor.stalledPolls = 0;
          this.#updateStatus({ recoveryAttemptsCount: this.status.recoveryAttemptsCount + 1 });
          const nudged = this.#nudgeVideoToLiveBuffer(currentVideo);
          const requested = this.#requestVideoPlay(currentVideo, 'late-post-ad-freeze', { allowPaused: false });
          if (nudged || requested) this.#updateStatus({ recoveryActionsAppliedCount: this.status.recoveryActionsAppliedCount + 1 });
          this.logger.warn('Engine', 'Applied bounded recovery for a late post-ad playback freeze', {
            channel: monitor.channel,
            contextId: monitor.contextId,
            attempt: monitor.attempts,
            nudged,
            playRequested: requested,
          });
        }
      }
      if (!monitor.confirmedAt60s && now - monitor.startedAt >= 60_000) {
        monitor.confirmedAt60s = true;
        const stable = !monitor.interruptionObserved && !currentVideo.paused && currentVideo.readyState > 2 &&
          (timeAdvanced || framesAdvanced);
        if (stable) {
          this.recoveryManager.confirmStablePlayback({
            contextId: monitor.recoveryContextId,
            channelEpoch: monitor.epoch,
          });
          monitor.extendedWatch = true;
          this.#updateStatus({
            recoveryState: 'stable',
            playbackOutcome: 'stable-playback-observed',
            recoverySuccessCount: this.status.recoverySuccessCount + 1,
          });
          return;
        }
        this.#updateStatus({
          recoveryState: 'unstable',
          playbackOutcome: 'progress-not-stable',
        });
        this.#clearPostAdStabilityMonitor(monitor.contextId);
        return;
      }
      if (monitor.extendedWatch && now - monitor.startedAt >= 120_000) {
        const stillStable = !monitor.interruptionObserved && !currentVideo.paused && currentVideo.readyState > 2 &&
          (timeAdvanced || framesAdvanced);
        if (!stillStable) {
          this.#updateStatus({
            recoveryState: 'unstable',
            playbackOutcome: 'progress-not-stable',
          });
        }
        this.#clearPostAdStabilityMonitor(monitor.contextId);
      }
    }, POST_AD_RECOVERY_POLL_MS);
    this.postAdStabilityMonitors.set(key, monitor);
  }

  startPostAdRecovery(channel, epoch, contextId = null) {
    this.#clearPostAdStabilityMonitor(contextId);
    if (contextId) this.#stopPostAdRecovery('cancelled', {}, contextId);
    else this.#stopPostAdRecovery('cancelled');
    if (typeof document === 'undefined' || !this.configStore.get().enabled) {
      this.#updateStatus({ recoveryState: 'idle' });
      return;
    }

    const initialVideo = this.#findPrimaryVideo(false, contextId);
    const initialPauseOrigin = initialVideo ? this.videoPauseOrigins.get(initialVideo) : null;
    const initialRecoverableHandoffPause = Boolean(
      initialVideo?.paused &&
      ['automatic', 'unattributed-after-clean-handoff'].includes(initialPauseOrigin || (!contextId ? this.videoPauseOrigin : null)) &&
      this.#hasCurrentVerifiedCleanHandoff(Date.now(), contextId)
    );
    const userPaused = Boolean(initialVideo?.paused && !initialRecoverableHandoffPause);
    if (userPaused) {
      if (initialVideo) this.playbackManager.markUserPaused(initialVideo, true);
      this.#updateStatus({ recoveryState: 'skipped-paused' });
      return;
    }
    const initialPlayerEntry = initialVideo
      ? (this.playerRegistry.getPlayerByElement(initialVideo) || this.playerRegistry.register(initialVideo))
      : null;
    const isPlayerBoundToContext = Boolean(initialPlayerEntry?.contextId && (!contextId || initialPlayerEntry.contextId === contextId));
    const resolvedContextId = isPlayerBoundToContext
      ? initialPlayerEntry.contextId
      : (contextId || null);
    this.postAdRecoveryContextId = resolvedContextId;
    const recoveryContextId = initialPlayerEntry && isPlayerBoundToContext
      ? `${resolvedContextId}|${initialPlayerEntry.id}`
      : (resolvedContextId || (initialPlayerEntry ? `player:${initialPlayerEntry.id}` : (channel ? `ch:${String(channel).toLowerCase()}` : null)));
    if (recoveryContextId) {
      if (!this.recoveryManager.canAttempt({ contextId: recoveryContextId, channelEpoch: epoch, userPaused })) {
        this.#updateStatus({ recoveryState: 'failed' });
        return;
      }
      const token = this.recoveryManager.beginAttempt({
        contextId: recoveryContextId,
        channelEpoch: epoch,
      });
      if (token) {
        this.recoveryTokens.set(recoveryContextId, token);
        if (resolvedContextId) this.recoveryContextKeysByMediaContext.set(resolvedContextId, recoveryContextId);
      }
    }
    if (initialVideo?.error) {
      this.#updateStatus({ recoveryState: 'failed' });
      return;
    }

    const generation = contextId ? (this.postAdRecoveryGenerationByContext.get(contextId) || 0) + 1 : ++this.recoveryGeneration;
    if (contextId) this.postAdRecoveryGenerationByContext.set(contextId, generation);
    const initialInContainer = Boolean(
      initialVideo?.closest?.('[data-a-target="video-player"], .video-player')
    );
    const meta = {
      channel,
      contextId: resolvedContextId,
      recoveryContextId,
      epoch,
      generation,
      startedAt: Date.now(),
      attempts: 0,
      playAttempted: false,
      lastAttemptAt: 0,
      hadPlayerContainer: initialInContainer,
      videoElement: initialVideo,
      sourceKey: this.#getVideoSourceKey(initialVideo),
      baselineTime: initialVideo ? Number(initialVideo.currentTime || 0) : null,
      lastObservedTime: initialVideo ? Number(initialVideo.currentTime || 0) : null,
      lastObservedFrames: this.#getDecodedFrameCount(initialVideo),
      ignoreNextDelta: false,
      stalledReadyPolls: 0,
      blackScreenWarned: false,
      onSeekEvent: null,
      onPauseEvent: null,
      onUserGesture: null,
      pauseOrigin: initialRecoverableHandoffPause ? 'unattributed-after-clean-handoff' : 'unattributed',
      pauseStartedAt: initialRecoverableHandoffPause ? Date.now() : 0,
      lastUserGestureAt: this.lastUserGestureAt,
      autoPauseResumeEligible: initialRecoverableHandoffPause,
      autoPauseResumeAttempts: 0,
      lastAutoPauseResumeAt: 0,
    };
    this.#attachRecoveryVideoListeners(meta, initialVideo);
    if (!resolvedContextId) this.postAdRecoveryMeta = meta;
    this.#updateStatus({ recoveryState: 'pending' });

    const timerHandle = setInterval(() => {
      if (!this.#isRecoveryMetaCurrent(meta)) {
        return;
      }
      if (
        !this.configStore.get().enabled ||
        this.channelEpoch !== meta.epoch ||
        (this.currentChannel && meta.channel && this.currentChannel !== meta.channel) ||
        (resolvedContextId
          ? this.mediaContexts.getContext(resolvedContextId)?.adState?.isAdActive
          : this.status.isAdActive)
      ) {
        this.#stopPostAdRecovery('cancelled', {}, resolvedContextId);
        return;
      }

      const now = Date.now();
      if (now - meta.startedAt >= POST_AD_RECOVERY_MAX_DURATION_MS) {
        const curVideo = this.#findPrimaryVideo(meta.hadPlayerContainer, resolvedContextId);
          if (!curVideo) {
            this.logger.warn('Engine', 'Post-ad recovery target video unavailable; playback progress was not observable', {
              channel: meta.channel,
              contextId: resolvedContextId,
              attempts: meta.attempts,
              boundPlayerCount: resolvedContextId ? this.mediaContexts.getContext(resolvedContextId)?.playerIds?.size ?? 0 : null,
              activePlayerCount: this.playerRegistry.size,
            });
            this.#stopPostAdRecovery('target-unavailable', { playbackOutcome: 'unknown' }, resolvedContextId);
            return;
          }
          this.logger.warn('Engine', 'Post-ad playback recovery timed out without observed progress', {
            channel: meta.channel,
            contextId: resolvedContextId,
            attempts: meta.attempts,
            bufferAheadSeconds: this.#getBufferAheadSeconds(resolvedContextId),
            readyState: curVideo.readyState ?? null,
            networkState: curVideo.networkState ?? null,
            bufferedRangesCount: curVideo.buffered?.length ?? 0,
          });
        this.#stopPostAdRecovery('timed-out', {
          recoveryTimeoutsCount: this.status.recoveryTimeoutsCount + 1,
          playbackOutcome: 'unknown',
        }, resolvedContextId);
        return;
      }

      const video = this.#findPrimaryVideo(meta.hadPlayerContainer, resolvedContextId);
      if (!video) {
        this.#detachRecoveryVideoListeners(meta);
        meta.videoElement = null;
        meta.sourceKey = '';
        meta.baselineTime = null;
        meta.lastObservedTime = null;
        meta.lastObservedFrames = null;
        meta.ignoreNextDelta = false;
        return;
      }

      if (video.error || video.networkState === 3) {
        this.logger.warn('Engine', 'Post-ad playback recovery stopped on media/network error', {
          channel: meta.channel,
          code: video.error?.code ?? 'no-source',
          networkState: video.networkState ?? null,
        });
        this.#stopPostAdRecovery('failed', { playbackOutcome: 'unknown' }, resolvedContextId);
        return;
      }

      if (video.paused) {
        const entry = this.playerRegistry.getPlayerByElement(video);
        const canResumeAutomaticPause =
          entry?.userPaused !== true &&
          meta.pauseOrigin === 'unattributed-after-clean-handoff' &&
          meta.autoPauseResumeEligible &&
          this.#hasCurrentVerifiedCleanHandoff(now, resolvedContextId);
        if (!canResumeAutomaticPause) {
          this.#stopPostAdRecovery('skipped-paused', {}, resolvedContextId);
          return;
        }
        if (now - meta.pauseStartedAt < STALL_AUTO_PAUSE_RESUME_DELAY_MS) return;
        if (meta.autoPauseResumeAttempts >= POST_AD_AUTO_PAUSE_MAX_RESUMES) {
          this.#stopPostAdRecovery('failed', { playbackOutcome: 'unknown' }, resolvedContextId);
          return;
        }
        if (
          meta.autoPauseResumeAttempts > 0 &&
          now - meta.lastAutoPauseResumeAt < POST_AD_RECOVERY_COOLDOWN_MS
        ) return;

        meta.autoPauseResumeAttempts += 1;
        meta.lastAutoPauseResumeAt = now;
        meta.attempts += 1;
        meta.lastAttemptAt = now;
        this.#updateStatus({ recoveryAttemptsCount: this.status.recoveryAttemptsCount + 1 });
        // This is a bounded native HTMLMediaElement action, and only follows a
        // verified clean handoff plus an evidenced automatic (not user initiated) pause.
        if (this.stallPlayRejected && meta.autoPauseResumeAttempts > 1) {
          this.#stopPostAdRecovery('failed', { playbackOutcome: 'play-rejected' }, resolvedContextId);
          return;
        }
        this.#nudgeVideoToLiveBuffer(video);
        const requested = this.#requestVideoPlay(video, 'post-ad-automatic-pause', {
          allowPaused: true,
          onResolved: () => {
            if (this.#isRecoveryMetaCurrent(meta)) {
              this.#updateStatus({
                recoveryActionsAppliedCount: this.status.recoveryActionsAppliedCount + 1,
              });
            }
          },
        });
        this.logger.debug('Engine', 'Attempted bounded resume after verified post-ad automatic pause', {
          channel: meta.channel,
          requested,
          attempt: meta.autoPauseResumeAttempts,
        });
        return;
      }

      const curTime = Number(video.currentTime || 0);
      const nextSourceKey = this.#getVideoSourceKey(video);
      if (video !== meta.videoElement || nextSourceKey !== meta.sourceKey) {
        // Media element replaced or source changed: invalidate old baseline without extending deadline/budget.
        if (video.closest?.('[data-a-target="video-player"], .video-player')) {
          meta.hadPlayerContainer = true;
        }
        this.#attachRecoveryVideoListeners(meta, video);
        meta.videoElement = video;
        meta.sourceKey = nextSourceKey;
        meta.baselineTime = curTime;
        meta.lastObservedTime = curTime;
        meta.lastObservedFrames = this.#getDecodedFrameCount(video);
        meta.ignoreNextDelta = false;
        meta.playAttempted = false;
        return;
      }

      if (video.seeking) {
        meta.baselineTime = curTime;
        meta.lastObservedTime = curTime;
        meta.lastObservedFrames = this.#getDecodedFrameCount(video);
        meta.ignoreNextDelta = true;
        return;
      }

      const currentFrames = this.#getDecodedFrameCount(video);
      const framesAvailable = currentFrames !== null && meta.lastObservedFrames !== null;
      const framesAdvanced = framesAvailable && currentFrames > meta.lastObservedFrames;
      if (meta.ignoreNextDelta || meta.baselineTime === null || meta.lastObservedTime === null) {
        meta.baselineTime = curTime;
        meta.lastObservedTime = curTime;
        meta.lastObservedFrames = currentFrames;
        meta.ignoreNextDelta = false;
      } else {
        const deltaSinceLast = curTime - meta.lastObservedTime;
        if (deltaSinceLast < 0 || deltaSinceLast > 2.5) {
          // Backward jump or large forward timeline discontinuity: re-baseline instead of counting as natural playback.
          meta.baselineTime = curTime;
          meta.lastObservedTime = curTime;
          meta.lastObservedFrames = currentFrames;
        } else {
          meta.lastObservedTime = curTime;
          meta.lastObservedFrames = currentFrames;
          const advancedFromBaseline = curTime - meta.baselineTime >= POST_AD_PROGRESS_THRESHOLD_S;
          const decodedProgress = !framesAvailable || framesAdvanced;
          if ((advancedFromBaseline || deltaSinceLast >= 0.15) && video.readyState > 2 && decodedProgress) {
            this.logger.debug('Engine', 'Post-ad playback progress observed', {
              channel: meta.channel,
              elapsedMs: now - meta.startedAt,
              bufferAheadSeconds: this.#getBufferAheadSeconds(resolvedContextId),
            });
            this.#startPostAdStabilityMonitor(meta, video);
            this.#stopPostAdRecovery('stability-monitoring', {
              playbackOutcome: 'progress-observed',
            }, resolvedContextId);
            return;
          }
          if (video.readyState > 2 && (deltaSinceLast < 0.05 || (framesAvailable && !framesAdvanced)) && !video.paused) {
            meta.stalledReadyPolls += 1;
            if (meta.stalledReadyPolls >= 2 && !meta.blackScreenWarned) {
              meta.blackScreenWarned = true;
              this.logger.warn('Engine', 'Ready video element stalled without time progression (potential black screen)', {
                channel: meta.channel,
                readyState: video.readyState,
                networkState: video.networkState ?? null,
                bufferAheadSeconds: this.#getBufferAheadSeconds(resolvedContextId),
                bufferedRangesCount: video.buffered?.length ?? 0,
              });
            }
          } else {
            meta.stalledReadyPolls = 0;
          }
        }
      }

      if (
        (video.readyState <= 2 || meta.stalledReadyPolls >= 3) &&
        meta.attempts < POST_AD_RECOVERY_MAX_ATTEMPTS &&
        (meta.attempts === 0 || now - meta.lastAttemptAt >= POST_AD_RECOVERY_COOLDOWN_MS)
      ) {
        meta.attempts += 1;
        meta.lastAttemptAt = now;
        this.#updateStatus({
          recoveryAttemptsCount: this.status.recoveryAttemptsCount + 1,
        });

        const nudged = this.#nudgeVideoToLiveBuffer(video);
        if (nudged) {
          const postNudgeTime = Number(video.currentTime || 0);
          meta.baselineTime = postNudgeTime;
          meta.lastObservedTime = postNudgeTime;
          meta.ignoreNextDelta = true;
          this.#updateStatus({
            recoveryActionsAppliedCount: this.status.recoveryActionsAppliedCount + 1,
          });
        }
        if (!meta.playAttempted) {
          meta.playAttempted = this.#requestVideoPlay(video, 'post-ad-recovery', {
            onResolved: () => {
              if (!nudged && this.#isRecoveryMetaCurrent(meta)) {
                this.#updateStatus({
                  recoveryActionsAppliedCount: this.status.recoveryActionsAppliedCount + 1,
                });
              }
            },
          });
        }
      }
    }, POST_AD_RECOVERY_POLL_MS);
    if (resolvedContextId) {
      const prevCtxTimer = this.postAdRecoveryTimersByContext.get(resolvedContextId);
      if (prevCtxTimer) clearInterval(prevCtxTimer);
      this.postAdRecoveryTimersByContext.set(resolvedContextId, timerHandle);
      this.postAdRecoveryMetaByContext.set(resolvedContextId, meta);
    } else {
      this.postAdRecoveryTimer = timerHandle;
      this.postAdRecoveryMeta = meta;
    }
  }

  #nudgeVideoToLiveBuffer(video) {
    if (!video?.buffered || !Number.isInteger(video.buffered.length) || video.buffered.length <= 0) return false;
    const currentTime = Number(video.currentTime);
    if (!Number.isFinite(currentTime) || currentTime < 0) return false;
    const ranges = [];
    try {
      for (let i = 0; i < video.buffered.length; i += 1) {
        const start = Number(video.buffered.start(i));
        const end = Number(video.buffered.end(i));
        if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start) return false;
        ranges.push({ start, end });
      }
    } catch {
      return false;
    }

    const currentRange = ranges.find(({ start, end }) => start <= currentTime + 0.05 && end >= currentTime - 0.05);
    if (currentRange) {
      const contiguousAhead = Math.max(0, currentRange.end - currentTime);
      // An implausibly distant range may belong to a mismatched media timeline.
      // A healthy contiguous buffer is never a reason to seek forward.
      if (contiguousAhead > MAX_CONTIGUOUS_BUFFER_AHEAD_SECONDS || contiguousAhead >= 0.5) return false;
    }

    const nextRange = ranges.find(({ start, end }) => start > currentTime + 0.1 && end - start >= 0.1);
    if (!nextRange || nextRange.start - currentTime > MAX_BUFFER_GAP_SEEK_SECONDS) return false;
    const target = Math.min(nextRange.start + 0.02, nextRange.end);
    if (target <= currentTime || target - currentTime > MAX_BUFFER_GAP_SEEK_SECONDS + 0.02) return false;
    const bufferAheadBefore = currentRange ? Number(Math.max(0, currentRange.end - currentTime).toFixed(3)) : 0;
    video.currentTime = target;
    this.logger.debug('Engine', 'Buffer gap recovery', {
      bufferAheadBefore,
      bufferAheadAfter: Number(Math.max(0, nextRange.end - video.currentTime).toFixed(3)),
      gapSeconds: Number((nextRange.start - currentTime).toFixed(3)),
    });
    return true;
  }

  #triggerStrictEntryRecovery() {
    if (typeof document === 'undefined') return;
    const now = Date.now();
    if (now - this.lastEntryRecoveryAt < 2000 || now - this.lastNudgeAt < 2200) return;

    const video = this.#findPrimaryVideo();
    if (!video || video.paused || video.error) return;

    const contiguousAhead = this.#getBufferAheadSeconds();
    if (contiguousAhead !== null && contiguousAhead >= 0.5) {
      return;
    }

    this.lastEntryRecoveryAt = now;
    if (this.#nudgeVideoToLiveBuffer(video)) {
      this.lastNudgeAt = now;
      this.#requestVideoPlay(video, 'strict-entry-recovery');
      this.logger.debug('Engine', 'Triggered fast strict-entry buffer recovery');
    }
  }

  /**
   * Stage 1: Attempts to fetch a clean master playlist from the configured backend proxy.
   * Returns null on disabled/error/timeout so callers fall back silently to Stage 3.
   */
  async tryFetchMasterViaProxy(originalUrl, { signal, workerId = null } = {}) {
    if (signal?.aborted) {
      this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
      return null;
    }

    const cfg =
      typeof this.configStore.getPrivateConfig === 'function'
        ? this.configStore.getPrivateConfig()
        : this.configStore.get();
    const channel = extractChannelFromUrl(originalUrl);
    if (!workerId && this.pageChannelAuthoritative && channel && channel !== this.currentChannel && this.retiredPageChannels.has(channel)) {
      this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
      return null;
    }
    if (channel) {
      this.#handleChannelChange(channel);
    }

    if (!cfg.enabled || !cfg.useProxy || !cfg.proxyUrl || !channel) {
      this.#updateStatus({ proxyStatus: cfg.useProxy ? 'fallback' : 'disabled' });
      return null;
    }

    const codecs = extractCodecsFromUrl(originalUrl);
    const query = codecs ? `?supported_codecs=${encodeURIComponent(codecs)}` : '';
    const targetUrl = `${cfg.proxyUrl}/playlist/${encodeURIComponent(channel)}.m3u8${query}`;

    const headers = {};
    if (cfg.proxyApiKey) {
      headers['X-Api-Key'] = cfg.proxyApiKey;
    }

    const requestEpoch = this.channelEpoch;
    const channelSignal = this.channelAbortController.signal;
    const combinedSignal =
      signal && typeof AbortSignal.any === 'function'
        ? AbortSignal.any([channelSignal, signal])
        : signal || channelSignal;

    try {
      const manifest = await this.#requestViaGmOrFetch(
        targetUrl,
        headers,
        PROXY_TIMEOUT_MS,
        combinedSignal
      );
      if (signal?.aborted || requestEpoch !== this.channelEpoch) {
        this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
        return null;
      }
      if (!manifest || !manifest.trimStart().startsWith('#EXTM3U')) {
        throw new Error('Proxy returned non-M3U8 payload');
      }

      const guarded = filterMasterCodecs(manifest, { allow2kHevc: cfg.allow2kHevc });
      this.#indexMasterRenditions(originalUrl, guarded);
      this.#updateStatus({
        activeStage: 'stage-1-proxy',
        proxyStatus: 'ok',
        isAdActive: false,
      });
      this.logger.info('Stage1', `Loaded clean master manifest via proxy for "${channel}"`);
      return guarded;
    } catch (err) {
      if (signal?.aborted || requestEpoch !== this.channelEpoch || err?.name === 'AbortError') {
        this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
        return null;
      }
      this.#updateStatus({ proxyStatus: 'fallback' });
      this.logger.warn('Stage1', `Proxy failed for "${channel}", falling back to Stage 3: ${err.message}`);
      return null;
    }
  }

  /**
   * 04-098 / 04-099 / 04-102 / 04-103 / 04-106:
   * Acquires a clean-candidate master playlist BEFORE the initial media playlist
   * request so pre-roll ads can be avoided from frame 0 without cross-playlist splicing.
   * Verifies candidate video renditions structurally and filters out ad-contaminated
   * or unverified renditions, enforces a hard independent deadline, and coalesces
   * concurrent master requests per channel epoch.
   */
  async tryAcquireCleanMaster(originalUrl, { signal, allowMidRollReacquire = false, commitState = true, workerId = null, contextId = null } = {}) {
    if (workerId && !this.getWorkerContext(workerId)) {
      this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
      return null;
    }
    const channel = extractChannelFromUrl(originalUrl);
    if (!workerId && this.pageChannelAuthoritative && channel && channel !== this.currentChannel && this.retiredPageChannels.has(channel)) {
      this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
      return null;
    }
    if (workerId) {
      const workerCtx = this.getWorkerContext(workerId);
      if (workerCtx && workerCtx.channel && channel && workerCtx.channel !== channel) {
        this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
        return null;
      }
    }
    if (channel) {
      this.#handleChannelChange(channel);
    }

    if (signal?.aborted) {
      this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
      this.#updateStatus({
        cleanMasterSkippedCount: this.status.cleanMasterSkippedCount + 1,
        cleanMasterCallerCancelledCount: this.status.cleanMasterCallerCancelledCount + 1,
        lastCleanMasterSkipReason: 'caller-aborted',
      });
      return null;
    }

    const cfg = this.configStore.get();
    if (!cfg.enabled || !channel) {
      this.#updateStatus({
        cleanMasterSkippedCount: this.status.cleanMasterSkippedCount + 1,
        lastCleanMasterSkipReason: !cfg.enabled ? 'disabled' : 'no-channel',
      });
      return null;
    }

    const workerRecForAcq = workerId ? this.workerRegistry.getWorker(workerId) : null;
    if (workerRecForAcq?.contextId) {
      this.mediaContexts.nextAcquisitionGeneration(workerRecForAcq.contextId);
    }
    const acqKey = this.acquisitionManager.buildKey({
      contextId: contextId || workerRecForAcq?.contextId || null,
      channel,
      channelEpoch: this.channelEpoch,
      compatibilityKey: allowMidRollReacquire ? 'midroll' : 'master',
    });
    if (acqKey && this.acquisitionManager.isContaminated(acqKey)) {
      this.#updateStatus({
        cleanMasterSkippedCount: this.status.cleanMasterSkippedCount + 1,
        lastCleanMasterSkipReason: 'contaminated-cooldown',
      });
      return null;
    }

    const nowMs = Date.now();
    const acquisitionContextId = contextId || workerRecForAcq?.contextId || null;
    const clearOwnedQualityRestoreCandidate = () => {
      if (this.pendingCleanMasterQualityRestore?.acquisitionId === entry.acquisitionId) {
        this.pendingCleanMasterQualityRestore = null;
        if (this.status.qualityRestoreState === 'candidate-ready' && this.status.isDowngradedQuality) {
          this.#updateStatus({ qualityRestoreState: 'waiting' });
        }
      }
    };
    const pendingVerified = this.pendingVerifiedCleanMaster;
    if (
      commitState &&
      pendingVerified &&
      pendingVerified.channel === channel &&
      pendingVerified.epoch === this.channelEpoch &&
      pendingVerified.expiresAt > nowMs &&
      !this.contaminatedProfileCooldowns.has(pendingVerified.profileId)
    ) {
      this.pendingVerifiedCleanMaster = null;
      this.#indexMasterRenditions(originalUrl, pendingVerified.masterManifest);
      // Master adoption establishes the acquired master for this channel, NOT a live media timeline.
      this.channelMasterAcquired = true;
      this.establishedMasterAcquisitionId = pendingVerified.acquisitionId;
      this.contaminatedAcquisitionId = null;
      const isQualityRestoreHandoff =
        this.status.isDowngradedQuality && this.status.qualityRestoreState === 'candidate-ready';
      if (isQualityRestoreHandoff) {
        this.#recordQualityRestoreHandoff(channel, this.channelEpoch);
      }
      this.#updateStatus({
        activeStage: pendingVerified.source === 'proxy' ? 'stage-1-proxy' : 'stage-2-clean-master',
        activeProfile: pendingVerified.profileId,
        lastCleanMasterProfileId: pendingVerified.profileId,
        isAdActive: false,
        cleanMasterReturnedCount: this.status.cleanMasterReturnedCount + 1,
        cleanMasterDeliveredCount: this.status.cleanMasterDeliveredCount + 1,
        ...(isQualityRestoreHandoff ? { qualityRestoreState: 'handed-off' } : {}),
        lastCleanMasterOutcome: pendingVerified.source === 'proxy' ? 'proxy-acquired' : 'acquired',
        lastCleanMasterRejectionReason: null,
        lastCleanMasterSkipReason: null,
      });
      return pendingVerified.masterManifest;
    }

    const isContaminatedMaster =
      this.establishedMasterAcquisitionId !== null &&
      this.contaminatedAcquisitionId === this.establishedMasterAcquisitionId;
    const requestEpoch = this.channelEpoch;
    const inflightKey = acquisitionContextId
      ? `${channel}:${requestEpoch}:${acquisitionContextId}`
      : `${channel}:${requestEpoch}`;
    // A concurrent caller joins the acquisition already started for this epoch.
    // Its start timestamp must not turn the same request into a cooldown skip.
    let entry = this.acquisitionManager.getInFlightEntry(inflightKey);
    const effectiveReacquireCooldownMs =
      !this.status.isAdActive && allowMidRollReacquire ? 0 : CLEAN_MASTER_REACQUIRE_COOLDOWN_MS;
    const isEligibleForAdReacquire =
      allowMidRollReacquire ||
      (this.status.isAdActive &&
        (!this.channelMasterAcquired ||
          this.establishedMasterAcquisitionId === null ||
          isContaminatedMaster));
    const lastReacquireAt = acquisitionContextId && this.lastCleanMasterReacquireAtByContext.has(acquisitionContextId)
      ? Math.min(this.lastCleanMasterReacquireAt, this.lastCleanMasterReacquireAtByContext.get(acquisitionContextId))
      : this.lastCleanMasterReacquireAt;
    const cooldownReady = nowMs - lastReacquireAt >= effectiveReacquireCooldownMs;
    const canReacquireDuringMidRoll =
      this.currentChannel === channel &&
      isEligibleForAdReacquire &&
      cooldownReady;

    if (
      this.currentChannel === channel &&
      (this.channelMasterAcquired || this.channelTimelineEstablished || this.status.isAdActive) &&
      !canReacquireDuringMidRoll && !entry
    ) {
      let skipReason = 'timeline-established';
      if (this.status.isAdActive) {
        skipReason = isEligibleForAdReacquire ? 'ad-active-cooldown' : 'ad-active-uncontaminated-master';
      } else if (allowMidRollReacquire && !cooldownReady) {
        skipReason = 'reacquire-cooldown';
      }
      this.#updateStatus({
        cleanMasterSkippedCount: this.status.cleanMasterSkippedCount + 1,
        lastCleanMasterSkipReason: skipReason,
      });
      return null;
    }

    const allowReacquire = entry ? entry.allowReacquire : canReacquireDuringMidRoll;
    if (!entry && allowReacquire) {
      this.lastCleanMasterReacquireAt = nowMs;
      if (acquisitionContextId) {
        this.lastCleanMasterReacquireAtByContext.set(acquisitionContextId, nowMs);
      }
    }

    if (!entry) {
      const acquisitionId = ++this.cleanMasterAcquisitionSeq;
      this.#updateStatus({
        cleanMasterAttemptsCount: this.status.cleanMasterAttemptsCount + 1,
        lastCleanMasterOutcome: 'started',
        lastCleanMasterRejectionReason: null,
        lastCleanMasterCandidateRejections: [],
      });
      const promise = this.#runCombinedCleanMasterAcquisition(
        originalUrl,
        channel,
        requestEpoch,
        acquisitionId,
        CLEAN_MASTER_BUDGET_MS,
        cfg,
        { allowReacquire, commitState }
      ).finally(() => {
        this.acquisitionManager.deleteInFlightEntry(inflightKey, promise);
      });
      entry = { acquisitionId, promise, allowReacquire };
      this.acquisitionManager.setInFlightEntry(inflightKey, entry);
    }

    let result;
    if (signal) {
      let onCallerAbort;
      const callerAbortPromise = new Promise((resolve) => {
        onCallerAbort = () => resolve({ callerAborted: true });
        signal.addEventListener('abort', onCallerAbort, { once: true });
      });
      try {
        const raced = await Promise.race([
          entry.promise.then((manifest) => ({ manifest })),
          callerAbortPromise,
        ]);
        if (raced?.callerAborted) {
          this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
          this.#updateStatus({
            cleanMasterCallerCancelledCount: this.status.cleanMasterCallerCancelledCount + 1,
            lastCleanMasterSkipReason: 'caller-aborted',
          });
          return null;
        }
        result = raced?.manifest ?? null;
      } finally {
        if (onCallerAbort) signal.removeEventListener('abort', onCallerAbort);
      }
    } else {
      result = await entry.promise;
    }

    if (!result) {
      clearOwnedQualityRestoreCandidate();
      return null;
    }
    const isCompatibleConcurrentCaller =
      this.channelMasterAcquired &&
      this.establishedMasterAcquisitionId === entry.acquisitionId;
    if (
      signal?.aborted ||
      requestEpoch !== this.channelEpoch ||
      !this.configStore.get().enabled ||
      (!allowReacquire && this.status.isAdActive) ||
      (!allowReacquire && (this.channelMasterAcquired || this.channelTimelineEstablished) && !isCompatibleConcurrentCaller)
    ) {
      clearOwnedQualityRestoreCandidate();
      this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
      if (signal?.aborted) {
        this.#updateStatus({
          cleanMasterCallerCancelledCount: this.status.cleanMasterCallerCancelledCount + 1,
          lastCleanMasterSkipReason: 'caller-aborted',
        });
      }
      return null;
    }

    if (commitState && (!this.channelMasterAcquired || allowReacquire)) {
      // Master acquisition must NOT set channelTimelineEstablished; only real live media establishes it.
      this.channelMasterAcquired = true;
      this.establishedMasterAcquisitionId = entry.acquisitionId;
      this.contaminatedAcquisitionId = null;
    }
    const qualityRestoreCandidate = this.pendingCleanMasterQualityRestore;
    const qualityRestoreHandoff = Boolean(
      commitState &&
      qualityRestoreCandidate?.channel === channel &&
      qualityRestoreCandidate?.epoch === requestEpoch &&
      qualityRestoreCandidate?.acquisitionId === entry.acquisitionId &&
      qualityRestoreCandidate?.expiresAt > Date.now() &&
      this.status.isDowngradedQuality
    );
    if (qualityRestoreHandoff) {
      this.#recordQualityRestoreHandoff(channel, requestEpoch);
      this.pendingCleanMasterQualityRestore = null;
    }
    this.#updateStatus({
      cleanMasterReturnedCount: this.status.cleanMasterReturnedCount + 1,
      ...(commitState ? { cleanMasterDeliveredCount: this.status.cleanMasterDeliveredCount + 1 } : {}),
      ...(qualityRestoreHandoff ? { qualityRestoreState: 'handed-off' } : {}),
    });
    return result;
  }

  #commitCleanMasterDiagnostic(requestEpoch, acquisitionId, patch, { terminal = false } = {}) {
    if (requestEpoch !== this.channelEpoch) return false;
    if (acquisitionId < this.cleanMasterAcquisitionSeq) return false;
    if (acquisitionId <= (this.lastTerminalAcquisitionId || 0)) return false;
    if (terminal) {
      this.lastTerminalAcquisitionId = acquisitionId;
    }
    this.#updateStatus(patch);
    return true;
  }

  #createRejectionError(reasonCode, message) {
    const err = new Error(message || reasonCode);
    err.reasonCode = reasonCode;
    return err;
  }

  async #runCombinedCleanMasterAcquisition(
    originalUrl,
    channel,
    requestEpoch,
    acquisitionId,
    budgetMs,
    cfg,
    { allowReacquire = false, commitState = true } = {}
  ) {
    const startedAt = Date.now();
    const channelSignal = this.channelAbortController.signal;
    if (channelSignal.aborted) {
      this.#commitCleanMasterDiagnostic(
        requestEpoch,
        acquisitionId,
        {
          lastCleanMasterOutcome: 'channel-aborted',
          lastCleanMasterRejectionReason: 'channel-aborted',
        },
        { terminal: true }
      );
      return null;
    }

    const raceController = new AbortController();
    const combinedSignal =
      typeof AbortSignal.any === 'function'
        ? AbortSignal.any([channelSignal, raceController.signal])
        : raceController.signal;

    const cleanups = [];
    if (typeof AbortSignal.any !== 'function') {
      const forwardAbort = () => raceController.abort();
      channelSignal.addEventListener('abort', forwardAbort, { once: true });
      cleanups.push(() => channelSignal.removeEventListener('abort', forwardAbort));
    }

    let budgetTimer = null;
    let bestVerifiedFallback = null;
    const deadlinePromise = new Promise((resolve) => {
      budgetTimer = setTimeout(() => {
        raceController.abort();
        if (bestVerifiedFallback) {
          resolve(bestVerifiedFallback);
        } else {
          this.#commitCleanMasterDiagnostic(
            requestEpoch,
            acquisitionId,
            {
              lastCleanMasterOutcome: 'deadline-exceeded',
              lastCleanMasterRejectionReason: 'deadline-exceeded',
            },
            { terminal: true }
          );
          resolve({ timedOut: true });
        }
      }, budgetMs);
    });

    const channelAbortPromise = new Promise((resolve) => {
      const onChannelAbort = () => resolve({ aborted: true });
      channelSignal.addEventListener('abort', onChannelAbort, { once: true });
      cleanups.push(() => channelSignal.removeEventListener('abort', onChannelAbort));
    });

    try {
      const executeCombined = async () => {
        const proxyManifest = await this.tryFetchMasterViaProxy(originalUrl, {
          signal: combinedSignal,
        });
        if (proxyManifest !== null) {
          return {
            source: 'proxy',
            profileId: 'proxy',
            masterManifest: proxyManifest,
          };
        }

        if (requestEpoch !== this.channelEpoch) {
          return { staleChannel: true };
        }
        if (channelSignal.aborted) {
          return { channelAborted: true };
        }
        if (!this.configStore.get().enabled) {
          return { disabled: true };
        }
        if (combinedSignal.aborted || Date.now() - startedAt >= budgetMs - 50) {
          return { deadlineExceeded: true };
        }

        const probeProfile = async (profile) => {
          const gqlRes = await this.nativeFetch('https://gql.twitch.tv/gql', {
            method: 'POST',
            credentials: 'omit',
            headers: {
              'Client-ID': TWITCH_CLIENT_ID,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              operationName: 'PlaybackAccessToken_Template',
              query: CLEAN_MASTER_TOKEN_QUERY,
              variables: {
                login: channel,
                isLive: true,
                platform: profile.platform || 'web',
                playerType: profile.playerType,
              },
            }),
            signal: combinedSignal,
          });
          if (!gqlRes?.ok) {
            throw this.#createRejectionError('gql-http-error', `GQL ${gqlRes?.status}`);
          }
          const gqlJson = await gqlRes.json();
          const tokenObj = gqlJson?.data?.streamPlaybackAccessToken;
          if (!tokenObj?.value || !tokenObj?.signature) {
            throw this.#createRejectionError('no-token', 'No anonymous playback token');
          }

          const codecs = extractCodecsFromUrl(originalUrl);
          const usherParams = new URLSearchParams({
            allow_source: 'true',
            fast_bread: 'true',
            p: String(Math.floor(Math.random() * 1_000_000)),
            player_backend: 'mediaplayer',
            playlist_include_framerate: 'true',
            sig: tokenObj.signature,
            token: tokenObj.value,
          });
          if (codecs) usherParams.set('supported_codecs', codecs);
          const usherUrl = `https://usher.ttvnw.net/api/channel/hls/${encodeURIComponent(channel)}.m3u8?${usherParams.toString()}`;
          const masterRes = await this.nativeFetch(usherUrl, {
            method: 'GET',
            credentials: 'omit',
            signal: combinedSignal,
          });
          if (!masterRes?.ok) {
            throw this.#createRejectionError(
              masterRes?.status === 404 ? 'usher-404' : 'usher-http-error',
              `Usher ${masterRes?.status}`
            );
          }
          const masterText = await masterRes.text();
          if (!masterText || !isMasterPlaylist(masterText)) {
            throw this.#createRejectionError('invalid-master', 'Invalid master manifest');
          }

          const effectiveMasterUrl = masterRes.url || usherUrl;
          const guardedMaster = filterMasterCodecs(masterText, { allow2kHevc: cfg.allow2kHevc });
          const parsedMaster = parseMasterRenditions(
            guardedMaster,
            effectiveMasterUrl,
            cfg.preferredQuality
          );
          if (parsedMaster.variants.length === 0) {
            throw this.#createRejectionError('no-playable-variant', 'No playable variant');
          }

          const verifyMediaUri = async (uri, kind = 'video') => {
            const mediaRes = await this.nativeFetch(uri, {
              method: 'GET',
              credentials: 'omit',
              signal: combinedSignal,
            });
            if (!mediaRes?.ok) {
              throw this.#createRejectionError('media-http-error', `Media ${mediaRes?.status}`);
            }
            const mediaText = await mediaRes.text();
            if (!mediaText || !isMediaPlaylist(mediaText)) {
              throw this.#createRejectionError('invalid-media-manifest', 'Invalid media manifest');
            }
            const validation = validateMediaPlaylist(mediaText);
            if (!validation.valid) {
              throw this.#createRejectionError(
                'invalid-media-structure',
                `Invalid media structure: ${validation.reason}`
              );
            }
            const parsed = parseMediaPlaylist(mediaText);
            if (parsed.segments.length === 0 || parsed.adSegments > 0 || hasAdMarkers(mediaText)) {
              throw this.#createRejectionError(
                kind === 'audio' ? 'contaminated-audio-rendition' : 'contaminated-video-rendition',
                'Candidate rendition contains ads or is empty'
              );
            }
          };

          const candidateVariants = parsedMaster.variants.slice(0, 4);
          const variantChecks = await Promise.allSettled(
            candidateVariants.map(async (variant) => {
              await verifyMediaUri(variant.resolvedUri);
              return variant;
            })
          );

          let verifiedVariants = variantChecks
            .filter((r) => r.status === 'fulfilled')
            .map((r) => r.value);
          if (verifiedVariants.length === 0) {
            const reasons = variantChecks
              .filter((r) => r.status === 'rejected')
              .map((r) => r.reason?.reasonCode || 'unexpected-error');
            const uniqueReasons = [...new Set(reasons)];
            const reason = uniqueReasons.length === 1 ? uniqueReasons[0] : 'all-candidates-rejected';
            throw this.#createRejectionError(reason, 'All candidate renditions failed clean verification');
          }

          const declaredAudioGroups = new Set(
            parsedMaster.mediaTags
              .filter((m) => m.type === 'AUDIO')
              .map((m) => m.groupId)
              .filter(Boolean)
          );
          verifiedVariants = verifiedVariants.filter(
            (v) => !v.audioGroup || declaredAudioGroups.has(v.audioGroup)
          );
          if (verifiedVariants.length === 0) {
            throw this.#createRejectionError(
              'missing-audio-group',
              'All candidate renditions referenced missing audio groups'
            );
          }

          const referencedAudioGroups = new Set(
            verifiedVariants.map((v) => v.audioGroup).filter(Boolean)
          );
          const requiredAudioMedia = parsedMaster.mediaTags.filter(
            (m) =>
              m.type === 'AUDIO' &&
              m.uri &&
              (!m.groupId || referencedAudioGroups.size === 0 || referencedAudioGroups.has(m.groupId))
          );
          if (requiredAudioMedia.length > 0) {
            const audioChecks = await Promise.allSettled(
              requiredAudioMedia.map(async (mediaTag) => {
                await verifyMediaUri(mediaTag.uri, 'audio');
                return mediaTag.groupId;
              })
            );
            const failedAudioGroups = new Set();
            let ungroupedAudioFailed = false;
            audioChecks.forEach((res, idx) => {
              if (res.status === 'rejected') {
                const gid = requiredAudioMedia[idx].groupId;
                if (gid) failedAudioGroups.add(gid);
                else ungroupedAudioFailed = true;
              }
            });
            if (ungroupedAudioFailed) {
              throw this.#createRejectionError(
                'contaminated-audio-rendition',
                'Required external audio rendition failed verification'
              );
            }
            if (failedAudioGroups.size > 0) {
              verifiedVariants = verifiedVariants.filter(
                (v) => !v.audioGroup || !failedAudioGroups.has(v.audioGroup)
              );
              if (verifiedVariants.length === 0) {
                throw this.#createRejectionError(
                  'contaminated-audio-rendition',
                  'All candidate renditions depended on unverified audio'
                );
              }
            }
          }

          const verifiedMaster = buildVerifiedMasterManifest(parsedMaster, verifiedVariants);
          const sortedByQuality = [...verifiedVariants].sort(
            (a, b) =>
              (b.height || 0) - (a.height || 0) ||
              (b.frameRate || 0) - (a.frameRate || 0) ||
              (b.bandwidth || 0) - (a.bandwidth || 0)
          );
          const topVariant = sortedByQuality[0] || null;
          const bestHeight = topVariant?.height || 0;
          const bestFrameRate = topVariant?.frameRate || 0;
          const bestBandwidth = topVariant?.bandwidth || 0;
          const pref = String(cfg.preferredQuality || 'chunked').toLowerCase();
          const hasExactPreferred = verifiedVariants.some((v) => v.video === pref);
          const targetMeta = this.sourceQualityMeta;
          const meetsTargetQuality =
            pref === 'chunked'
              ? targetMeta && targetMeta.height > 0
                ? bestHeight >= targetMeta.height && bestFrameRate >= Math.max(0, (targetMeta.frameRate || 0) - 1)
                : hasExactPreferred && bestHeight >= 1080
              : hasExactPreferred;
          return {
            source: 'native',
            profileId: profile.id,
            masterManifest: verifiedMaster,
            verifiedVariantCount: verifiedVariants.length,
            bestHeight,
            bestFrameRate,
            bestBandwidth,
            bestResolution: topVariant?.resolution || null,
            bestLabel: topVariant?.video || null,
            hasPreferredQuality: meetsTargetQuality,
            isDowngradedQuality: !meetsTargetQuality && bestHeight > 0,
          };
        };

        const probeNow = Date.now();
        for (const [profileId, expiresAt] of this.contaminatedProfileCooldowns.entries()) {
          if (expiresAt <= probeNow) {
            this.contaminatedProfileCooldowns.delete(profileId);
          }
        }
        const preferredProfiles = CLEAN_MASTER_PROFILES.filter(
          (p) => !this.contaminatedProfileCooldowns.has(p.id)
        );
        const profilesToProbe =
          preferredProfiles.length > 0 ? preferredProfiles : CLEAN_MASTER_PROFILES;

        const selectQualityAwareResult = () =>
          new Promise((resolve, reject) => {
            const errors = new Array(profilesToProbe.length);
            let remaining = profilesToProbe.length;
            let settled = false;
            let bestDowngraded = null;

            const cleanupGrace = () => {
              combinedSignal.removeEventListener('abort', onAbort);
            };
            const finish = (val) => {
              if (settled) return;
              settled = true;
              cleanupGrace();
              resolve(val);
            };
            const failAll = () => {
              if (settled) return;
              settled = true;
              cleanupGrace();
              if (bestDowngraded) {
                resolve(bestDowngraded);
              } else {
                const agg = new Error('All clean master profiles failed');
                agg.errors = errors;
                reject(agg);
              }
            };
            const onAbort = () => {
              failAll();
            };
            if (combinedSignal.aborted) {
              failAll();
              return;
            }
            combinedSignal.addEventListener('abort', onAbort, { once: true });

            profilesToProbe.forEach((p, idx) => {
              Promise.resolve()
                .then(() => probeProfile(p))
                .then((res) => {
                  remaining -= 1;
                  if (settled) return;
                  if (res.hasPreferredQuality) {
                    finish(res);
                    return;
                  }
                  if (
                    !bestDowngraded ||
                    (res.bestHeight || 0) > (bestDowngraded.bestHeight || 0) ||
                    ((res.bestHeight || 0) === (bestDowngraded.bestHeight || 0) &&
                      (res.bestFrameRate || 0) > (bestDowngraded.bestFrameRate || 0)) ||
                    ((res.bestHeight || 0) === (bestDowngraded.bestHeight || 0) &&
                      (res.bestFrameRate || 0) === (bestDowngraded.bestFrameRate || 0) &&
                      (res.bestBandwidth || 0) > (bestDowngraded.bestBandwidth || 0)) ||
                    ((res.bestHeight || 0) === (bestDowngraded.bestHeight || 0) &&
                      (res.bestFrameRate || 0) === (bestDowngraded.bestFrameRate || 0) &&
                      (res.bestBandwidth || 0) === (bestDowngraded.bestBandwidth || 0) &&
                      res.verifiedVariantCount > bestDowngraded.verifiedVariantCount)
                  ) {
                    bestDowngraded = res;
                  }
                  bestVerifiedFallback = bestDowngraded;
                  if (remaining === 0) failAll();
                })
                .catch((err) => {
                  errors[idx] = err;
                  remaining -= 1;
                  if (remaining === 0) {
                    failAll();
                  }
                });
            });
          });

        try {
          return await selectQualityAwareResult();
        } catch (err) {
          const errors = Array.isArray(err?.errors) ? err.errors : [err];
          const candidateRejections = errors.slice(0, 5).map((e, i) => ({
            profileId: profilesToProbe[i]?.id || 'unknown',
            reason: e?.reasonCode || 'unexpected-error',
          }));
          const uniqueReasons = [...new Set(candidateRejections.map((c) => c.reason))];
          const rejectionReason =
            uniqueReasons.length === 1 ? uniqueReasons[0] : 'all-candidates-rejected';
          return {
            rejected: true,
            rejectionReason,
            candidateRejections,
          };
        }
      };

      const workPromise = executeCombined();
      workPromise.catch(() => { });

      const raced = await Promise.race([workPromise, deadlinePromise, channelAbortPromise]);
      raceController.abort();

      if (raced?.timedOut) {
        return null;
      }
      if (raced?.aborted || raced?.channelAborted) {
        this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
        this.#commitCleanMasterDiagnostic(
          requestEpoch,
          acquisitionId,
          {
            lastCleanMasterOutcome: 'channel-aborted',
            lastCleanMasterRejectionReason: 'channel-aborted',
          },
          { terminal: true }
        );
        return null;
      }
      if (raced?.staleChannel) {
        this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
        return null;
      }
      if (raced?.disabled) {
        this.#commitCleanMasterDiagnostic(
          requestEpoch,
          acquisitionId,
          {
            lastCleanMasterOutcome: 'skipped',
            lastCleanMasterSkipReason: 'disabled',
            lastCleanMasterRejectionReason: 'disabled',
          },
          { terminal: true }
        );
        return null;
      }
      if (raced?.deadlineExceeded) {
        this.#commitCleanMasterDiagnostic(
          requestEpoch,
          acquisitionId,
          {
            lastCleanMasterOutcome: 'deadline-exceeded',
            lastCleanMasterRejectionReason: 'deadline-exceeded',
          },
          { terminal: true }
        );
        return null;
      }
      if (raced?.rejected) {
        this.#commitCleanMasterDiagnostic(
          requestEpoch,
          acquisitionId,
          {
            lastCleanMasterOutcome: 'all-candidates-rejected',
            lastCleanMasterRejectionReason: raced.rejectionReason,
            lastCleanMasterCandidateRejections: raced.candidateRejections,
          },
          { terminal: true }
        );
        return null;
      }
      if (!raced?.masterManifest) {
        this.#commitCleanMasterDiagnostic(
          requestEpoch,
          acquisitionId,
          {
            lastCleanMasterOutcome: 'unexpected-error',
            lastCleanMasterRejectionReason: 'unexpected-error',
          },
          { terminal: true }
        );
        return null;
      }

      if (
        requestEpoch !== this.channelEpoch ||
        !this.configStore.get().enabled ||
        (!allowReacquire && (this.channelMasterAcquired || this.channelTimelineEstablished)) ||
        (!allowReacquire && this.status.isAdActive && this.currentChannel === channel)
      ) {
        this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
        this.#commitCleanMasterDiagnostic(
          requestEpoch,
          acquisitionId,
          {
            lastCleanMasterOutcome: 'stale-discarded',
            lastCleanMasterRejectionReason: 'stale-acquisition',
          },
          { terminal: true }
        );
        return null;
      }

      if (commitState) {
        this.#indexMasterRenditions(originalUrl, raced.masterManifest);
        if (raced.source === 'proxy') {
          this.#commitCleanMasterDiagnostic(
            requestEpoch,
            acquisitionId,
            {
              cleanMasterAcquiredCount: this.status.cleanMasterAcquiredCount + 1,
              lastCleanMasterProfileId: 'proxy',
              lastCleanMasterOutcome: 'proxy-acquired',
              lastCleanMasterRejectionReason: null,
              lastCleanMasterCandidateRejections: [],
            },
            { terminal: true }
          );
        } else if (raced.source === 'native') {
          const wasDowngradedQuality = this.status.isDowngradedQuality;
          const needsDecodedQualityConfirmation = wasDowngradedQuality && !raced.isDowngradedQuality;
          if (raced.isDowngradedQuality) {
            if (!this.downgradedQualitySince) this.downgradedQualitySince = Date.now();
            this.downgradePreferredQuality = String(cfg.preferredQuality || 'chunked').toLowerCase();
          } else if (!needsDecodedQualityConfirmation) {
            this.downgradedQualitySince = 0;
            this.downgradePreferredQuality = null;
          }
          const stateCommitted = this.#commitCleanMasterDiagnostic(
            requestEpoch,
            acquisitionId,
            {
              activeStage: 'stage-2-clean-master',
              activeProfile: raced.profileId,
              lastCleanMasterProfileId: raced.profileId,
              bestAcquiredResolution: raced.bestResolution || null,
              bestAcquiredLabel: raced.bestLabel || null,
              // Finding a full-quality playlist is only a candidate. Keep the
              // downgrade state until the returned master is handed off and the
              // video element proves sustained target-quality decode progress.
              isDowngradedQuality: Boolean(raced.isDowngradedQuality || needsDecodedQualityConfirmation),
              preferredQuality: cfg.preferredQuality || 'chunked',
              decodedResolution: this.#getDecodedVideoResolution(),
              ...(raced.isDowngradedQuality
                ? { qualityRestoreState: 'waiting' }
                : needsDecodedQualityConfirmation
                  ? { qualityRestoreState: 'candidate-ready' }
                  : { qualityRestoreState: this.status.qualityRestoreState }),
              isAdActive: false,
              cleanMasterAcquiredCount: this.status.cleanMasterAcquiredCount + 1,
              cleanMasterVerifiedCount: this.status.cleanMasterVerifiedCount + 1,
              lastCleanMasterOutcome: 'acquired',
              lastCleanMasterRejectionReason: null,
              lastCleanMasterCandidateRejections: [],
            },
            { terminal: true }
          );
          if (stateCommitted && needsDecodedQualityConfirmation) {
            this.pendingCleanMasterQualityRestore = {
              channel,
              epoch: requestEpoch,
              acquisitionId,
              expiresAt: Date.now() + 4500,
            };
          }
          this.logger.info(
            'Stage2N',
            `Acquired clean candidate master (${raced.profileId}, ${raced.verifiedVariantCount} verified rendition(s)) for "${channel}"`
          );
        }
      } else {
        this.pendingVerifiedCleanMaster = {
          channel,
          epoch: requestEpoch,
          source: raced.source,
          profileId: raced.profileId,
          masterManifest: raced.masterManifest,
          verifiedVariantCount: raced.verifiedVariantCount || 0,
          acquisitionId,
          expiresAt: Date.now() + 4500,
        };
        this.#commitCleanMasterDiagnostic(
          requestEpoch,
          acquisitionId,
          {
            cleanMasterAcquiredCount: this.status.cleanMasterAcquiredCount + 1,
            ...(raced.source === 'native'
              ? { cleanMasterVerifiedCount: this.status.cleanMasterVerifiedCount + 1 }
              : {}),
            lastCleanMasterOutcome: raced.source === 'proxy' ? 'proxy-acquired' : 'acquired',
            lastCleanMasterRejectionReason: null,
            lastCleanMasterCandidateRejections: [],
          },
          { terminal: true }
        );
      }
      return commitState
        ? raced.masterManifest
        : {
          manifest: raced.masterManifest,
          profileId: raced.profileId,
          acquisitionId,
          bestHeight: raced.bestHeight || 0,
          bestFrameRate: raced.bestFrameRate || 0,
          bestResolution: raced.bestResolution || null,
          bestLabel: raced.bestLabel || null,
        };
    } catch {
      this.#commitCleanMasterDiagnostic(
        requestEpoch,
        acquisitionId,
        {
          lastCleanMasterOutcome: 'unexpected-error',
          lastCleanMasterRejectionReason: 'unexpected-error',
        },
        { terminal: true }
      );
      return null;
    } finally {
      if (budgetTimer !== null) clearTimeout(budgetTimer);
      for (const fn of cleanups) fn();
    }
  }

  #identifyPrimaryRendition(primaryUrl, parsedPrimary) {
    const indexed = this.channelRenditionByUrl.get(normalizePlaylistIdentity(primaryUrl)) ?? null;
    if (indexed) {
      return indexed;
    }

    const activeVideo = this.#findPrimaryVideo();
    if (activeVideo?.error) {
      return { hasMediaError: true };
    }

    let embeddedAudioGroup = null;
    let embeddedVideoGroup = null;
    for (const h of parsedPrimary?.headers || []) {
      if (!h.startsWith('#EXT-X-MEDIA:')) continue;
      const typeMatch = h.match(/TYPE=([A-Z0-9-]+)/i);
      const groupMatch = h.match(/GROUP-ID="([^"]+)"/i);
      const kind = typeMatch ? typeMatch[1].toUpperCase() : '';
      if (kind === 'AUDIO' && groupMatch?.[1]) {
        embeddedAudioGroup = groupMatch[1];
      } else if (kind === 'VIDEO' && groupMatch?.[1]) {
        embeddedVideoGroup = groupMatch[1];
      }
    }

    const liveResolution =
      activeVideo &&
        Number(activeVideo.readyState || 0) >= 1 &&
        Number(activeVideo.videoWidth || 0) > 0 &&
        Number(activeVideo.videoHeight || 0) > 0
        ? `${activeVideo.videoWidth}x${activeVideo.videoHeight}`
        : null;

    if (!embeddedAudioGroup && !embeddedVideoGroup && !liveResolution) {
      return null;
    }

    const urlCodecs = extractCodecsFromUrl(primaryUrl);
    const codecDetails = parseCodecDetails(urlCodecs);
    return {
      rendition: embeddedVideoGroup ? embeddedVideoGroup.toLowerCase() : null,
      isAudioOnly: Boolean(embeddedAudioGroup && !embeddedVideoGroup && !liveResolution),
      groupId: embeddedAudioGroup || null,
      audioGroup: embeddedAudioGroup || null,
      audio: embeddedAudioGroup || null,
      resolution: liveResolution,
      liveResolution,
      frameRate: null,
      codecs: codecDetails.raw,
      codecDetails,
      indexedFromMaster: false,
    };
  }

  #getMediaCapabilityConfiguration(variant) {
    if (!variant?.codecs || !Number.isFinite(variant.width) || variant.width <= 0 ||
      !Number.isFinite(variant.height) || variant.height <= 0 ||
      !Number.isFinite(variant.frameRate) || variant.frameRate <= 0 ||
      !Number.isFinite(variant.bandwidth) || variant.bandwidth <= 0) return null;
    const details = variant.codecDetails || parseCodecDetails(variant.codecs);
    const tokens = variant.codecs.split(',').map((token) => token.trim()).filter(Boolean);
    const videoCodec = tokens.find((token) => /^(avc1|avc3|hev1|hvc1|av01|vp09)/i.test(token));
    const audioCodec = tokens.find((token) => /^(mp4a|opus|ac-3|ec-3|flac)/i.test(token));
    if (!videoCodec || !details.videoFamily || details.videoFamily === 'unknown') return null;
    const configuration = {
      type: 'media-source',
      video: {
        contentType: `video/mp4; codecs="${videoCodec.toLowerCase()}"`,
        width: variant.width,
        height: variant.height,
        bitrate: variant.bandwidth,
        framerate: variant.frameRate,
      },
    };
    if (audioCodec) configuration.audio = { contentType: `audio/mp4; codecs="${audioCodec.toLowerCase()}"` };
    return configuration;
  }

  #setMediaCapabilityCache(key, state) {
    const ttl = state === 'unknown' ? MEDIA_CAPABILITY_UNKNOWN_TTL_MS : MEDIA_CAPABILITY_CACHE_TTL_MS;
    this.mediaCapabilityCache.delete(key);
    this.mediaCapabilityCache.set(key, { state, expiresAt: Date.now() + ttl });
    while (this.mediaCapabilityCache.size > MEDIA_CAPABILITY_CACHE_LIMIT) {
      this.mediaCapabilityCache.delete(this.mediaCapabilityCache.keys().next().value);
    }
  }

  #queryMediaCapability(key, configuration, mediaCapabilities, generation, generationDeadline) {
    const cached = this.mediaCapabilityCache.get(key);
    if (cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.state);
    if (cached) this.mediaCapabilityCache.delete(key);
    const existing = this.mediaCapabilityInFlight.get(key);
    if (existing) return existing.promise;
    const circuit = this.mediaCapabilityCircuit;
    let circuitProbe = false;
    if (circuit.state === 'open') {
      if (Date.now() - circuit.openedAt < MEDIA_CAPABILITY_CIRCUIT_OPEN_MS ||
        circuit.probeInFlight ||
        this.mediaCapabilityNativeInFlight >= MEDIA_CAPABILITY_MAX_IN_FLIGHT ||
        this.mediaCapabilityLogicalSlots >= MEDIA_CAPABILITY_MAX_IN_FLIGHT) {
        this.#setMediaCapabilityCache(key, 'unknown');
        return Promise.resolve('unknown');
      }
      circuit.state = 'half-open';
      circuit.probeInFlight = true;
      circuitProbe = true;
    } else if (circuit.state === 'half-open') {
      this.#setMediaCapabilityCache(key, 'unknown');
      return Promise.resolve('unknown');
    }
    if (this.mediaCapabilityNativeInFlight >= MEDIA_CAPABILITY_MAX_IN_FLIGHT ||
      this.mediaCapabilityLogicalSlots >= MEDIA_CAPABILITY_MAX_IN_FLIGHT) {
      this.#setMediaCapabilityCache(key, 'unknown');
      return Promise.resolve('unknown');
    }

    this.mediaCapabilityLogicalSlots += 1;
    this.mediaCapabilityNativeInFlight += 1;
    const token = { promise: null, logicalReleased: false, nativeReleased: false, circuitProbe, generation };
    let timeoutId = null;
    let settled = false;
    token.promise = new Promise((resolve) => {
      const releaseLogicalSlot = () => {
        if (token.logicalReleased) return;
        token.logicalReleased = true;
        this.mediaCapabilityLogicalSlots = Math.max(0, this.mediaCapabilityLogicalSlots - 1);
      };
      const releaseNativeSlot = () => {
        if (token.nativeReleased) return;
        token.nativeReleased = true;
        this.mediaCapabilityNativeInFlight = Math.max(0, this.mediaCapabilityNativeInFlight - 1);
      };
      const recordCircuitOutcome = (state, timedOut = false) => {
        if (state === 'supported' || state === 'unsupported') {
          if (circuitProbe || circuit.state === 'half-open') {
            circuit.state = 'closed';
            circuit.openedAt = 0;
            circuit.consecutiveFailures = 0;
            circuit.probeInFlight = false;
          } else if (circuit.state === 'closed') {
            circuit.consecutiveFailures = 0;
          }
          return;
        }
        circuit.consecutiveFailures += 1;
        if (circuitProbe || timedOut || circuit.consecutiveFailures >= MEDIA_CAPABILITY_CIRCUIT_FAILURE_LIMIT) {
          circuit.state = 'open';
          circuit.openedAt = Date.now();
          circuit.probeInFlight = false;
        }
      };
      const finish = (state) => {
        if (settled) return;
        settled = true;
        if (timeoutId !== null) clearTimeout(timeoutId);
        releaseLogicalSlot();
        recordCircuitOutcome(state, state === 'unknown');
        if (this.mediaCapabilityGeneration === generation && Date.now() <= generationDeadline) {
          this.#setMediaCapabilityCache(key, state);
        }
        if (this.mediaCapabilityInFlight.get(key) === token) this.mediaCapabilityInFlight.delete(key);
        resolve(state);
      };
      timeoutId = setTimeout(() => {
        finish('unknown');
      }, MEDIA_CAPABILITY_QUERY_TIMEOUT_MS);
      Promise.resolve().then(() => mediaCapabilities.decodingInfo(configuration)).then(
        (result) => {
          releaseNativeSlot();
          if (settled) return;
          finish(result?.supported === true ? 'supported' : result?.supported === false ? 'unsupported' : 'unknown');
        },
        () => {
          releaseNativeSlot();
          if (settled) return;
          finish('unknown');
        }
      );
    });
    this.mediaCapabilityInFlight.set(key, token);
    return token.promise;
  }

  #getMediaCapabilityKey(variant) {
    const configuration = this.#getMediaCapabilityConfiguration(variant);
    return configuration ? JSON.stringify(configuration) : null;
  }

  async #getExplicitlyUnsupportedCodecKeys(parsedMaster, { signal, requestEpoch, configKey } = {}) {
    const mediaCapabilities = globalThis.navigator?.mediaCapabilities;
    const generation = this.mediaCapabilityGeneration;
    if (typeof mediaCapabilities?.decodingInfo !== 'function') {
      const cfg = this.configStore.get();
      const currentConfigKey = `${cfg.enabled}|${cfg.strictMode}|${cfg.noBackupMode}|${cfg.allow2kHevc}`;
      return signal?.aborted || requestEpoch !== this.channelEpoch || generation !== this.mediaCapabilityGeneration || (configKey && configKey !== currentConfigKey)
        ? null
        : new Set();
    }
    const deadline = Date.now() + MEDIA_CAPABILITY_TOTAL_BUDGET_MS;
    const unsupported = new Set();
    const configurations = new Map();
    for (const variant of parsedMaster?.variants || []) {
      const configuration = this.#getMediaCapabilityConfiguration(variant);
      if (!configuration) continue;
      const key = JSON.stringify(configuration);
      if (!configurations.has(key)) configurations.set(key, configuration);
    }
    const entries = [...configurations.entries()];
    let nextIndex = 0;
    const worker = async () => {
      while (nextIndex < entries.length && Date.now() < deadline && !signal?.aborted) {
        const [key, configuration] = entries[nextIndex++];
        const state = await this.#queryMediaCapability(key, configuration, mediaCapabilities, generation, deadline);
        if (state === 'unsupported') unsupported.add(key);
      }
    };
    const checks = Promise.all(Array.from({ length: Math.min(MEDIA_CAPABILITY_MAX_IN_FLIGHT, entries.length) }, () => worker()));
    let timeoutId = null;
    let removeAbort = null;
    const abortPromise = signal ? new Promise((resolve) => {
      const onAbort = () => resolve('stale');
      if (signal.aborted) onAbort();
      else {
        signal.addEventListener('abort', onAbort, { once: true });
        removeAbort = () => signal.removeEventListener('abort', onAbort);
      }
    }) : new Promise(() => { });
    try {
      const state = await Promise.race([
        checks.then(() => 'complete'),
        new Promise((resolve) => { timeoutId = setTimeout(() => resolve('timeout'), Math.max(0, deadline - Date.now())); }),
        abortPromise,
      ]);
      const cfg = this.configStore.get();
      const currentConfigKey = `${cfg.enabled}|${cfg.strictMode}|${cfg.noBackupMode}|${cfg.allow2kHevc}`;
      if (state === 'stale' || signal?.aborted || requestEpoch !== this.channelEpoch || generation !== this.mediaCapabilityGeneration || (configKey && configKey !== currentConfigKey)) return null;
    } finally {
      if (timeoutId !== null) clearTimeout(timeoutId);
      removeAbort?.();
    }
    return unsupported;
  }

  #selectCompatibleCleanVariant(primaryRendition, parsedMaster, {
    allowAdaptiveFallback = false,
    allowSafeRenditionSwitch = false,
    unsupportedCodecKeys = null,
  } = {}) {
    if (!primaryRendition) {
      return { uri: null, reason: 'unidentified-primary-rendition' };
    }
    if (primaryRendition.hasMediaError || this.#findPrimaryVideo()?.error) {
      return { uri: null, reason: 'player-error-state' };
    }
    if (primaryRendition.isAudioOnly) {
      if (!primaryRendition.groupId) {
        return { uri: null, reason: 'missing-audio-group-id' };
      }
      const audioTag = parsedMaster.mediaTags.find(
        (m) => m.type === 'AUDIO' && m.uri && m.groupId === primaryRendition.groupId
      );
      return audioTag?.uri
        ? { uri: audioTag.uri, reason: null }
        : { uri: null, reason: 'missing-matching-audio-rendition' };
    }

    const declaredAudioGroups = new Set(
      parsedMaster.mediaTags
        .filter((m) => m.type === 'AUDIO')
        .map((m) => m.groupId)
        .filter(Boolean)
    );

    const mismatchCounts = {};
    const bumpMismatch = (reason) => {
      mismatchCounts[reason] = (mismatchCounts[reason] || 0) + 1;
      return false;
    };

    const exactVariant = parsedMaster.variants.find((v) => {
      if (unsupportedCodecKeys?.has(this.#getMediaCapabilityKey(v))) return bumpMismatch('media-capabilities-unsupported');
      const pDet = primaryRendition.codecDetails || parseCodecDetails(primaryRendition.codecs);
      const vDet = v.codecDetails || parseCodecDetails(v.codecs);
      const normCodecs = (raw) => String(raw || '').toLowerCase().replace(/\s+/g, '');
      const candidateFps = Number.isFinite(v.frameRate) ? v.frameRate : inferFrameRateFromRenditionLabel(v.video);

      const hasStrictVideoEquivalence = Boolean(
        primaryRendition.resolution &&
        v.resolution &&
        primaryRendition.resolution === v.resolution &&
        primaryRendition.codecs &&
        v.codecs &&
        normCodecs(primaryRendition.codecs) === normCodecs(v.codecs) &&
        pDet.videoFamily &&
        pDet.videoFamily !== 'unknown' &&
        pDet.videoFamily === vDet.videoFamily &&
        Boolean(pDet.audioFamily) === Boolean(vDet.audioFamily) &&
        (!pDet.audioFamily || pDet.audioFamily === vDet.audioFamily) &&
        Number.isFinite(primaryRendition.frameRate) &&
        Number.isFinite(candidateFps) &&
        Math.abs(candidateFps - primaryRendition.frameRate) <= 1.0
      );

      if (primaryRendition.rendition) {
        const expectedLabel = String(primaryRendition.rendition).toLowerCase();
        if (v.video !== expectedLabel && !hasStrictVideoEquivalence) {
          return bumpMismatch('video-label');
        }
      } else if (primaryRendition.liveResolution) {
        if (!v.resolution || v.resolution !== primaryRendition.liveResolution) {
          return bumpMismatch('resolution');
        }
      } else {
        return bumpMismatch('missing-identifier');
      }

      if (primaryRendition.resolution) {
        if (!v.resolution || v.resolution !== primaryRendition.resolution) {
          return bumpMismatch('resolution');
        }
      }

      if (primaryRendition.frameRate !== null && primaryRendition.frameRate !== undefined) {
        if (candidateFps === null || candidateFps === undefined) {
          return bumpMismatch('frame-rate-missing');
        }
        if (Math.abs(candidateFps - primaryRendition.frameRate) > 1.0) {
          return bumpMismatch('frame-rate');
        }
      }

      const expectedAudioGroup = primaryRendition.audioGroup || primaryRendition.audio || null;
      if (primaryRendition.indexedFromMaster && Boolean(expectedAudioGroup) !== Boolean(v.audioGroup)) {
        return bumpMismatch('audio-group-presence');
      }
      if (v.audioGroup && !declaredAudioGroups.has(v.audioGroup)) {
        return bumpMismatch('audio-group-undeclared');
      }
      if (expectedAudioGroup && v.audioGroup !== expectedAudioGroup) {
        return bumpMismatch('audio-group');
      }

      if (primaryRendition.indexedFromMaster) {
        if (Boolean(primaryRendition.codecs) !== Boolean(v.codecs)) {
          return bumpMismatch('codecs-presence');
        }
        if (primaryRendition.codecs && v.codecs) {
          if (!pDet.videoFamily || pDet.videoFamily === 'unknown') return bumpMismatch('codecs-unknown');
          if (pDet.videoFamily !== vDet.videoFamily) return bumpMismatch('codecs-video');
          if (Boolean(pDet.audioFamily) !== Boolean(vDet.audioFamily)) return bumpMismatch('codecs-audio-presence');
          if (pDet.audioFamily && pDet.audioFamily !== vDet.audioFamily) return bumpMismatch('codecs-audio');
        }
      } else {
        if (!v.codecs || !vDet.videoFamily || vDet.videoFamily === 'unknown') {
          return bumpMismatch('codecs-missing');
        }
        if (pDet.videoFamily && pDet.videoFamily !== 'unknown') {
          if (pDet.videoFamily !== vDet.videoFamily) return bumpMismatch('codecs-video');
          if (pDet.audioFamily && vDet.audioFamily && pDet.audioFamily !== vDet.audioFamily) {
            return bumpMismatch('codecs-audio');
          }
        } else if (vDet.videoFamily !== 'avc1' || (vDet.audioFamily && vDet.audioFamily !== 'mp4a')) {
          return bumpMismatch('codecs-non-h264');
        }
      }

      if (
        v.codecs &&
        vDet.videoFamily &&
        vDet.videoFamily !== 'unknown' &&
        typeof MediaSource !== 'undefined' &&
        typeof MediaSource.isTypeSupported === 'function'
      ) {
        if (!MediaSource.isTypeSupported(`video/mp4; codecs="${v.codecs}"`)) {
          return bumpMismatch('mse-unsupported');
        }
      }

      return true;
    });

    if (exactVariant?.resolvedUri) {
      return {
        uri: exactVariant.resolvedUri,
        reason: null,
        mismatchCounts: null,
        adaptive: false,
        selectedVariant: exactVariant,
      };
    }

    // Adaptive source switch is available for initial pre-roll and, separately,
    // as a mid-roll fallback after exact rendition matching fails. For mid-roll
    // the primary quality must be known and full timeline compatibility is still
    // checked below before returning any media.
    // Safety requirements:
    //  - Audio group presence & identity must match the primary rendition.
    //  - Audio codec family presence & identity must match the primary rendition.
    //  - If a decoder already has metadata (readyState >= 1), require exact normalized codec string.
    //  - Player compatibility MUST be positively verified via MediaSource.isTypeSupported or video.canPlayType.
    if ((allowAdaptiveFallback || allowSafeRenditionSwitch) && !primaryRendition.isAudioOnly) {
      const activeVideo = this.#findPrimaryVideo();
      const decoderInitialized = Boolean(activeVideo && Number(activeVideo.readyState || 0) >= 1);
      const pDet = primaryRendition.codecDetails || parseCodecDetails(primaryRendition.codecs);
      const expectedAudioGroup = primaryRendition.audioGroup || primaryRendition.audio || null;
      const normCodecs = (raw) => String(raw || '').toLowerCase().replace(/\s+/g, '');
      const primaryHeight = Number(primaryRendition.height || String(primaryRendition.resolution || '').split('x')[1] || 0);
      const primaryFrameRate = Number(primaryRendition.frameRate || 0);
      // Mid-roll quality fallback is permitted only with positively known
      // source geometry and frame rate. Unknown rendition metadata stays closed.
      if (allowSafeRenditionSwitch && (!primaryRendition.indexedFromMaster || primaryHeight <= 0 || primaryFrameRate <= 0)) {
        return { uri: null, reason: 'unidentified-primary-quality', mismatchCounts };
      }
      const hasMseApi =
        typeof MediaSource !== 'undefined' && typeof MediaSource.isTypeSupported === 'function';
      const hasCanPlayApi = typeof activeVideo?.canPlayType === 'function';

      const adaptiveCandidates = parsedMaster.variants
        .filter((v) => {
          if (unsupportedCodecKeys?.has(this.#getMediaCapabilityKey(v))) return false;
          if (!v.resolvedUri) return false;
          const candFps = Number.isFinite(v.frameRate) ? v.frameRate : inferFrameRateFromRenditionLabel(v.video);
          if (allowSafeRenditionSwitch &&
            (!Number.isFinite(v.height) || v.height <= 0 || !Number.isFinite(candFps) || candFps <= 0)) {
            return false;
          }
          const vDet = v.codecDetails || parseCodecDetails(v.codecs);
          if (!v.codecs || !vDet.videoFamily || vDet.videoFamily === 'unknown') {
            return false;
          }
          if (decoderInitialized && primaryRendition.codecs) {
            if (normCodecs(primaryRendition.codecs) !== normCodecs(v.codecs)) return false;
          }
          if (pDet.videoFamily && pDet.videoFamily !== 'unknown') {
            if (pDet.videoFamily !== vDet.videoFamily) return false;
          } else if (vDet.videoFamily !== 'avc1') {
            return false;
          }
          if (primaryRendition.indexedFromMaster || pDet.audioFamily) {
            if (Boolean(pDet.audioFamily) !== Boolean(vDet.audioFamily)) return false;
            if (pDet.audioFamily && pDet.audioFamily !== vDet.audioFamily) return false;
          }
          if (primaryRendition.indexedFromMaster && Boolean(expectedAudioGroup) !== Boolean(v.audioGroup)) {
            return false;
          }
          if (v.audioGroup && !declaredAudioGroups.has(v.audioGroup)) {
            return false;
          }
          if (expectedAudioGroup && v.audioGroup !== expectedAudioGroup) {
            return false;
          }
          const mime = `video/mp4; codecs="${v.codecs}"`;
          if (hasMseApi) {
            if (!MediaSource.isTypeSupported(mime)) return false;
          } else if (hasCanPlayApi) {
            const support = activeVideo.canPlayType(mime);
            if (support !== 'probably' && support !== 'maybe') return false;
          } else {
            return false;
          }
          return true;
        })
        .sort((a, b) => {
          if (allowSafeRenditionSwitch) {
            const distance = (variant) => {
              const vFps = Number.isFinite(variant.frameRate) ? variant.frameRate : (inferFrameRateFromRenditionLabel(variant.video) || 0);
              return Math.abs((variant.height || 0) - primaryHeight) * 100 +
                Math.abs(vFps - primaryFrameRate);
            };
            return distance(a) - distance(b) || (b.bandwidth || 0) - (a.bandwidth || 0);
          }
          return (b.bandwidth || 0) - (a.bandwidth || 0);
        });

      if (adaptiveCandidates.length > 0) {
        const chosen = adaptiveCandidates[0];
        return {
          uri: chosen.resolvedUri,
          reason: null,
          mismatchCounts: null,
          adaptive: true,
          selectedVariant: chosen,
          adaptiveDetail: {
            fromLabel: primaryRendition.rendition || null,
            fromRes: primaryRendition.resolution || null,
            toLabel: chosen.video || null,
            toRes: chosen.resolution || null,
            toFps: Number.isFinite(chosen.frameRate) ? chosen.frameRate : inferFrameRateFromRenditionLabel(chosen.video),
          },
        };
      }
    }

    return { uri: null, reason: 'no-compatible-rendition', mismatchCounts, adaptive: false };
  }

  get verifiedCleanMediaHandoff() {
    if (this._legacyVerifiedCleanMediaHandoff) return this._legacyVerifiedCleanMediaHandoff;
    if (this.verifiedCleanMediaHandoffsByContext?.size === 1) {
      return this.verifiedCleanMediaHandoffsByContext.values().next().value || null;
    }
    return null;
  }

  set verifiedCleanMediaHandoff(value) {
    this._legacyVerifiedCleanMediaHandoff = value;
    if (value === null && this.verifiedCleanMediaHandoffsByContext?.size === 1) {
      this.verifiedCleanMediaHandoffsByContext.clear();
    }
  }

  get cleanMediaPreparationInFlight() {
    if (this._legacyCleanMediaPreparationInFlight) return this._legacyCleanMediaPreparationInFlight;
    if (this.cleanMediaPreparationsByContext?.size === 1) {
      return this.cleanMediaPreparationsByContext.values().next().value || null;
    }
    return null;
  }

  set cleanMediaPreparationInFlight(value) {
    this._legacyCleanMediaPreparationInFlight = value;
    if (value === null && this.cleanMediaPreparationsByContext?.size === 1) {
      this.cleanMediaPreparationsByContext.clear();
    }
  }

  #getVerifiedHandoff(contextId = null) {
    if (contextId) return this.verifiedCleanMediaHandoffsByContext.get(contextId) || null;
    return this._legacyVerifiedCleanMediaHandoff;
  }

  setVerifiedHandoff(handoff, contextId = null) {
    return this.#setVerifiedHandoff(handoff, contextId);
  }

  #setVerifiedHandoff(handoff, contextId = null) {
    if (contextId) {
      if (this.verifiedCleanMediaHandoffsByContext.size >= 32 && !this.verifiedCleanMediaHandoffsByContext.has(contextId)) {
        const now = Date.now();
        for (const [key, entry] of this.verifiedCleanMediaHandoffsByContext) {
          const ctx = this.mediaContexts.getContext(key);
          if (!ctx || ctx.invalidated || !entry || entry.expiresAt <= now) {
            this.verifiedCleanMediaHandoffsByContext.delete(key);
          }
        }
        if (this.verifiedCleanMediaHandoffsByContext.size >= 32) {
          // Do not evict an active, valid handoff candidate.
          return false;
        }
      }
      this.verifiedCleanMediaHandoffsByContext.set(contextId, handoff);
      return true;
    }
    this._legacyVerifiedCleanMediaHandoff = handoff;
    return true;
  }

  #clearVerifiedHandoff(contextId = null, expected = null) {
    if (contextId) {
      if (!expected || this.verifiedCleanMediaHandoffsByContext.get(contextId) === expected) {
        this.verifiedCleanMediaHandoffsByContext.delete(contextId);
      }
      return;
    }
    if (!expected || this._legacyVerifiedCleanMediaHandoff === expected) {
      this._legacyVerifiedCleanMediaHandoff = null;
    }
  }

  async #tryAcquireCleanMidRollMedia(channel, requestEpoch, primaryUrl, parsedPrimary, primaryManifest, cfg, signal, contextId = null) {
    if (!channel || !cfg.enabled || requestEpoch !== this.channelEpoch || signal?.aborted) {
      return null;
    }
    const configKey = `${cfg.enabled}|${cfg.strictMode}|${cfg.noBackupMode}|${cfg.allow2kHevc}`;
    const primaryPlaylistKey = normalizePlaylistIdentity(primaryUrl);
    const cached = this.#getVerifiedHandoff(contextId);
    if (cached) {
      const cacheIsCurrent =
        cached.channel === channel &&
        cached.epoch === requestEpoch &&
        cached.primaryPlaylistKey === primaryPlaylistKey &&
        cached.configKey === configKey &&
        cached.expiresAt > Date.now() &&
        (cached.acquisitionId == null || cached.acquisitionId === this.establishedMasterAcquisitionId) &&
        (!parsedPrimary.hasExplicitMediaSequence || cached.lastPrimarySequence == null ||
          parsedPrimary.mediaSequence >= cached.lastPrimarySequence);
      if (!cacheIsCurrent) {
        // An out-of-order primary playlist belongs to an older refresh. Keep
        // the verified handoff intact and prevent this request from starting
        // a competing master acquisition.
        if (cached.channel === channel && cached.epoch === requestEpoch &&
          cached.primaryPlaylistKey === primaryPlaylistKey && cached.configKey === configKey &&
          cached.expiresAt > Date.now() && parsedPrimary.hasExplicitMediaSequence &&
          cached.lastPrimarySequence != null && parsedPrimary.mediaSequence < cached.lastPrimarySequence) {
          return { stale: true };
        }
        this.#clearVerifiedHandoff(contextId, cached);
      } else {
        const refreshGeneration = (cached.refreshGeneration || 0) + 1;
        cached.refreshGeneration = refreshGeneration;
        const refreshController = new AbortController();
        let refreshTimer;
        const refreshTimeout = new Promise((_, reject) => {
          refreshTimer = setTimeout(() => {
            refreshController.abort();
            reject(new Error('clean-refresh-timeout'));
          }, 250);
        });
        const refreshSignal = typeof AbortSignal.any === 'function'
          ? AbortSignal.any([refreshController.signal, this.channelAbortController.signal, ...(signal ? [signal] : [])])
          : refreshController.signal;
        try {
          const response = await Promise.race([this.nativeFetch(cached.cleanMediaUrl, {
            method: 'GET', credentials: 'omit', signal: refreshSignal,
          }), refreshTimeout]);
          if (!response?.ok || response.status !== 200 || refreshSignal.aborted) throw new Error('clean-refresh-http-error');
          const freshUrl = response.url || cached.cleanMediaUrl;
          const freshRaw = await Promise.race([response.text(), refreshTimeout]);
          if (signal?.aborted || this.channelAbortController.signal.aborted ||
            requestEpoch !== this.channelEpoch || this.currentChannel !== channel ||
            this.#getVerifiedHandoff(contextId) !== cached || cached.refreshGeneration !== refreshGeneration) throw new Error('stale-clean-refresh');
          const freshManifest = resolveMediaPlaylistUris(freshRaw, freshUrl);
          const freshValidation = validateMediaPlaylist(freshManifest);
          const freshParsed = parseMediaPlaylist(freshManifest);
          if (!freshValidation.valid || !freshParsed.segments.length || freshParsed.adSegments || hasAdMarkers(freshManifest)) {
            throw new Error('contaminated-clean-refresh');
          }
          if (parsedPrimary.hasExplicitMediaSequence && cached.lastPrimarySequence != null &&
            parsedPrimary.mediaSequence < cached.lastPrimarySequence) throw new Error('stale-primary-sequence');
          let nextSameSequenceRefreshes = cached.sameSequenceRefreshes || 0;
          let nextLastSequenceAdvanceAt = cached.lastSequenceAdvanceAt;
          if (freshParsed.hasExplicitMediaSequence && cached.lastCleanSequence != null) {
            if (freshParsed.mediaSequence < cached.lastCleanSequence) throw new Error('stale-clean-sequence');
            if (freshParsed.mediaSequence === cached.lastCleanSequence) {
              nextSameSequenceRefreshes += 1;
              if (nextSameSequenceRefreshes > 2 || Date.now() - nextLastSequenceAdvanceAt > 6000) {
                throw new Error('clean-sequence-not-advancing');
              }
            } else {
              nextSameSequenceRefreshes = 0;
              nextLastSequenceAdvanceAt = Date.now();
            }
          }
          if (!areMediaPlaylistsCompatible(parsedPrimary, freshParsed, freshUrl, primaryManifest, freshManifest, {
            isPreRoll: cached.isPreRoll,
            primaryBaseUrl: primaryUrl,
          })) throw new Error('incompatible-clean-refresh');
          cached.lastPrimarySequence = parsedPrimary.hasExplicitMediaSequence ? parsedPrimary.mediaSequence : cached.lastPrimarySequence;
          cached.lastCleanSequence = freshParsed.hasExplicitMediaSequence ? freshParsed.mediaSequence : cached.lastCleanSequence;
          cached.lastVerifiedMediaText = freshManifest;
          cached.lastVerifiedMediaAt = Date.now();
          cached.sameSequenceRefreshes = nextSameSequenceRefreshes;
          cached.lastSequenceAdvanceAt = nextLastSequenceAdvanceAt;
          cached.expiresAt = Date.now() + 12_000;
          const adaptiveSwapNotified = Boolean(cached.adaptiveSwap && !cached.adaptiveSwapDelivered);
          if (adaptiveSwapNotified) cached.adaptiveSwapDelivered = true;
          return {
            mediaText: freshManifest, cleanMaster: cached.cleanMaster, masterUrl: cached.masterUrl,
            cleanMediaUrl: cached.cleanMediaUrl, profileId: cached.profileId,
            acquisitionId: cached.verifiedAcquisitionId ?? cached.acquisitionId,
            isPreRoll: cached.isPreRoll, adaptiveSwap: adaptiveSwapNotified,
            adaptiveDetail: cached.adaptiveDetail || null,
            qualityDowngrade: Boolean(cached.qualityDowngrade), reused: true,
            independentInitialTimeline: Boolean(cached.independentInitialTimeline),
            lastCleanSequence: cached.lastCleanSequence
          };
        } catch (error) {
          const staleRefresh = error?.message === 'stale-clean-refresh' ||
            signal?.aborted || this.channelAbortController.signal.aborted ||
            requestEpoch !== this.channelEpoch || this.currentChannel !== channel ||
            this.#getVerifiedHandoff(contextId) !== cached || cached.refreshGeneration !== refreshGeneration;
          if (staleRefresh) return { stale: true };
          const cachedManifest = cached.lastVerifiedMediaText;
          const cachedAgeMs = Date.now() - (cached.lastVerifiedMediaAt || 0);
          const cachedValidation = cachedManifest ? validateMediaPlaylist(cachedManifest) : null;
          const cachedParsed = cachedManifest ? parseMediaPlaylist(cachedManifest) : null;
          const cachedSafety = cachedParsed
            ? inspectCachedCleanMediaForReuse(parsedPrimary, cachedParsed, cachedAgeMs, { isPreRoll: cached.isPreRoll })
            : { valid: false, reason: 'missing-cached-playlist' };
          const canReuseVerifiedMedia = Boolean(
            refreshController.signal.aborted && !signal?.aborted && !this.channelAbortController.signal.aborted &&
            cachedManifest && cachedValidation?.valid && cachedParsed?.segments.length &&
            cachedParsed.adSegments === 0 && !hasAdMarkers(cachedManifest) &&
            cachedSafety.valid &&
            (cached.sameSequenceRefreshes || 0) < 2 &&
            Date.now() - (cached.lastSequenceAdvanceAt || 0) <= 6000 &&
            areMediaPlaylistsCompatible(parsedPrimary, cachedParsed, cached.cleanMediaUrl, primaryManifest, cachedManifest, {
              isPreRoll: cached.isPreRoll,
              primaryBaseUrl: primaryUrl,
            })
          );
          if (canReuseVerifiedMedia) {
            if (parsedPrimary.hasExplicitMediaSequence) {
              cached.lastPrimarySequence = Math.max(cached.lastPrimarySequence ?? parsedPrimary.mediaSequence, parsedPrimary.mediaSequence);
            }
            cached.sameSequenceRefreshes = (cached.sameSequenceRefreshes || 0) + 1;
            this.logger.warn('Stage2N', 'Clean-media refresh exceeded its 250ms budget; reused the last verified compatible media playlist', {
              channel,
              contextId,
              reason: error?.message || 'clean-refresh-timeout',
              cachedAgeMs,
              cachedMaxAgeMs: cachedSafety.maxAgeMs || null,
              cachedSafetyReason: cachedSafety.reason,
              primaryMediaSequence: parsedPrimary.mediaSequence,
              cleanMediaSequence: cachedParsed.mediaSequence,
              boundedSameSequenceRefreshes: cached.sameSequenceRefreshes,
            });
            return {
              mediaText: cachedManifest,
              cleanMaster: cached.cleanMaster,
              masterUrl: cached.masterUrl,
              cleanMediaUrl: cached.cleanMediaUrl,
              profileId: cached.profileId,
              acquisitionId: cached.verifiedAcquisitionId ?? cached.acquisitionId,
              isPreRoll: cached.isPreRoll,
              adaptiveSwap: false,
              adaptiveDetail: cached.adaptiveDetail || null,
              qualityDowngrade: Boolean(cached.qualityDowngrade),
              reused: true,
              independentInitialTimeline: Boolean(cached.independentInitialTimeline),
              lastCleanSequence: cached.lastCleanSequence,
              cacheReuse: true,
            };
          }
          if (this.#getVerifiedHandoff(contextId) === cached && cached.refreshGeneration === refreshGeneration) {
            this.#clearVerifiedHandoff(contextId, cached);
          }
        } finally {
          clearTimeout(refreshTimer);
        }
      }
    }
    const deadlineController = new AbortController();
    const budgetTimer = setTimeout(() => deadlineController.abort(), 2000);
    const channelSignal = this.channelAbortController.signal;
    const cleanups = [];
    const combinedSignal =
      typeof AbortSignal.any === 'function'
        ? AbortSignal.any(signal ? [channelSignal, deadlineController.signal, signal] : [channelSignal, deadlineController.signal])
        : deadlineController.signal;

    if (typeof AbortSignal.any !== 'function') {
      const forwardAbort = () => deadlineController.abort();
      channelSignal.addEventListener('abort', forwardAbort, { once: true });
      cleanups.push(() => channelSignal.removeEventListener('abort', forwardAbort));
      if (signal) {
        signal.addEventListener('abort', forwardAbort, { once: true });
        cleanups.push(() => signal.removeEventListener('abort', forwardAbort));
      }
    }

    const raceWithAbort = (promise) => {
      if (combinedSignal.aborted) return Promise.reject(new Error('Aborted'));
      return new Promise((resolve, reject) => {
        const onAbort = () => reject(new Error('Aborted'));
        combinedSignal.addEventListener('abort', onAbort, { once: true });
        Promise.resolve(promise).then(
          (val) => {
            combinedSignal.removeEventListener('abort', onAbort);
            resolve(val);
          },
          (err) => {
            combinedSignal.removeEventListener('abort', onAbort);
            reject(err);
          }
        );
      });
    };

    try {
      const masterUrl = `https://usher.ttvnw.net/api/channel/hls/${encodeURIComponent(channel)}.m3u8`;
      const acquired = await raceWithAbort(
        this.tryAcquireCleanMaster(masterUrl, {
          signal: combinedSignal,
          allowMidRollReacquire: true,
          commitState: false,
          contextId,
        })
      );
      const cleanMaster = typeof acquired === 'string' ? acquired : acquired?.manifest;
      if (!cleanMaster && requestEpoch === this.channelEpoch && !combinedSignal.aborted) {
        const reason = this.status.lastCleanMasterRejectionReason || this.status.lastCleanMasterSkipReason || 'clean-master-unavailable';
        this.#updateStatus({ lastMidRollCleanMediaReason: reason, lastMidRollMismatchCounts: null });
        this.logger.warn('Stage2N', 'No clean master candidate was available for the active ad playlist; original-playlist fallback remains active', {
          channel,
          contextId,
          reason,
          candidateRejections: this.status.lastCleanMasterCandidateRejections || [],
          cleanMasterSkipReason: this.status.lastCleanMasterSkipReason || null,
          reacquireCooldownRemainingMs: Math.max(0, CLEAN_MASTER_REACQUIRE_COOLDOWN_MS -
            (Date.now() - this.lastCleanMasterReacquireAt)),
          acquisitionInFlight: Boolean(this.acquisitionManager.getInFlightEntry(`${channel}:${requestEpoch}`)),
          masterContaminated: this.establishedMasterAcquisitionId !== null &&
            this.contaminatedAcquisitionId === this.establishedMasterAcquisitionId,
          playerIds: contextId ? [...(this.mediaContexts.getContext(contextId)?.playerIds || [])] : [],
          mediaState: contextId ? this.mediaContexts.getContext(contextId)?.stateMachine?.state || null : null,
          bufferAheadSeconds: this.#getBufferAheadSeconds(contextId),
        });
        return null;
      }
      if (!cleanMaster || requestEpoch !== this.channelEpoch || combinedSignal.aborted) {
        return null;
      }

      // Channel changes can reuse Twitch's <video> element while its readyState,
      // currentTime, and buffered ranges still describe the previous channel.
      // Those values must not classify the new channel's first ad-only playlist
      // as an established mid-roll timeline. Ignore that stale state only until
      // this channel epoch supplies live media; a genuinely uninitialized player
      // remains a valid initial pre-roll case even if Twitch exposed an unplayed
      // clean manifest first.
      // Keep codec/container/encryption/PDT checks in areMediaPlaylistsCompatible.
      this.playerRegistry.scan();
      const activeMediaContext = contextId ? this.mediaContexts.getContext(contextId) : null;
      const contextHasLiveTimeline = activeMediaContext
        ? activeMediaContext.liveTimelineEstablished === true
        : this.channelTimelineEstablished;
      const playbackContextId = this.#getPlaybackContextId(contextId);
      const decoderUninitialized = this.#hasUninitializedPlaybackTimeline(playbackContextId);
      const contextHasIndependentTimeline = Boolean(activeMediaContext);
      const channelSwitchHasEmptyBuffer = this.channelSwitchAwaitingLiveMedia &&
        this.#getBufferAheadSeconds(playbackContextId) === 0;
      const isPreRoll =
        (contextHasIndependentTimeline
          ? !contextHasLiveTimeline || decoderUninitialized
          : decoderUninitialized || (!contextHasLiveTimeline && this.channelSwitchAwaitingLiveMedia &&
            this.#hasObservedPlaybackTimeline(playbackContextId))) &&
        parsedPrimary.segments.length > 0 &&
        parsedPrimary.adSegments === parsedPrimary.segments.length;
      const parsedMaster = parseMasterRenditions(cleanMaster, masterUrl, cfg.preferredQuality);
      const primaryRendition = this.#identifyPrimaryRendition(primaryUrl, parsedPrimary);
      const unsupportedCodecKeys = await this.#getExplicitlyUnsupportedCodecKeys(parsedMaster, { signal: combinedSignal, requestEpoch, configKey });
      if (unsupportedCodecKeys === null || requestEpoch !== this.channelEpoch || combinedSignal.aborted) return null;
      const hasKnownPlaybackElement = Boolean(this.#findPrimaryVideo(false, playbackContextId));
      const allowAdaptivePreRoll = isPreRoll && (decoderUninitialized || channelSwitchHasEmptyBuffer);
      const selection = this.#selectCompatibleCleanVariant(primaryRendition, parsedMaster, {
        // A quality-changing decoder reset with codec-profile relaxation is only
        // safe when we can prove no frames or buffered media entered the element.
        // When a real playback element is present and initialized on refresh
        // pre-roll, safe rendition switching permits same-codec lower-resolution
        // clean variants (enforcing exact normalized codecs, audio group, and MSE).
        allowAdaptiveFallback: allowAdaptivePreRoll,
        allowSafeRenditionSwitch: !isPreRoll ||
          (!allowAdaptivePreRoll && hasKnownPlaybackElement && Boolean(primaryRendition?.indexedFromMaster)),
        unsupportedCodecKeys,
      });
      const recordMidRollRejection = (
        reason,
        { clearPending = false, profileId = null, markContaminated = false, mismatchCounts = null, timelineEvidence = null } = {}
      ) => {
        if (requestEpoch !== this.channelEpoch) return;
        if (clearPending) {
          this.pendingVerifiedCleanMaster = null;
        }
        if (markContaminated && profileId && profileId !== 'proxy') {
          this.contaminatedProfileCooldowns.set(profileId, Date.now() + CLEAN_MASTER_PROFILE_COOLDOWN_MS);
          const hasRemainingUntriedProfiles = CLEAN_MASTER_PROFILES.some(
            (p) => !this.contaminatedProfileCooldowns.has(p.id)
          );
          if (hasRemainingUntriedProfiles) {
            if (contextId) this.lastCleanMasterReacquireAtByContext.delete(contextId);
            else this.lastCleanMasterReacquireAt = 0;
          }
        }
        this.#updateStatus({
          lastMidRollCleanMediaReason: reason,
          lastMidRollMismatchCounts: mismatchCounts ? { ...mismatchCounts } : null,
          cleanMasterRejectedAfterAcquireCount: this.status.cleanMasterRejectedAfterAcquireCount + 1,
        });
        this.logger.warn('Stage2N', 'Clean media candidate rejected before handoff', {
          channel,
          contextId,
          reason,
          profileId,
          mismatchCounts: mismatchCounts ? { ...mismatchCounts } : null,
          ...(timelineEvidence ? { timelineEvidence } : {}),
        });
      };
      const acquiredProfileId = typeof acquired === 'object' ? acquired.profileId : null;
      if (!selection.uri) {
        recordMidRollRejection(selection.reason, {
          clearPending: true,
          profileId: acquiredProfileId,
          mismatchCounts: selection.mismatchCounts,
        });
        this.logger.debug('Stage2N', 'Clean mid-roll/pre-roll skipped: incompatible or unidentified rendition', {
          channel,
          reason: selection.reason,
          ...(selection.mismatchCounts ? { mismatchCounts: selection.mismatchCounts } : {}),
        });
        return null;
      }

      const res = await raceWithAbort(
        this.nativeFetch(selection.uri, {
          method: 'GET',
          credentials: 'omit',
          signal: combinedSignal,
        })
      );
      if (!res?.ok || requestEpoch !== this.channelEpoch || combinedSignal.aborted) {
        recordMidRollRejection('media-http-error', { clearPending: true });
        return null;
      }
      const effectiveMediaUrl = res.url || selection.uri;
      const rawMediaText = await raceWithAbort(res.text());
      if (!rawMediaText || !isMediaPlaylist(rawMediaText) || requestEpoch !== this.channelEpoch || combinedSignal.aborted) {
        recordMidRollRejection('invalid-media-manifest', { clearPending: true });
        return null;
      }

      const resolvedMediaText = resolveMediaPlaylistUris(rawMediaText, effectiveMediaUrl);
      const validation = validateMediaPlaylist(resolvedMediaText);
      if (!validation.valid) {
        recordMidRollRejection('invalid-media-structure', { clearPending: true });
        return null;
      }

      const parsedClean = parseMediaPlaylist(resolvedMediaText);
      if (parsedClean.segments.length === 0 || parsedClean.adSegments > 0 || hasAdMarkers(resolvedMediaText)) {
        recordMidRollRejection('contaminated-candidate-media', {
          clearPending: true,
          profileId: acquiredProfileId,
          markContaminated: true,
        });
        return null;
      }
      const standardTimelineCompatible = areMediaPlaylistsCompatible(
        parsedPrimary,
        parsedClean,
        effectiveMediaUrl,
        primaryManifest,
        resolvedMediaText,
        { isPreRoll, primaryBaseUrl: primaryUrl }
      );
      let independentlyVerifiedInitialMedia = null;
      let independentFreshness = { valid: false, reason: 'initial-handoff-not-applicable' };
      if (!standardTimelineCompatible && isPreRoll && decoderUninitialized) {
        independentFreshness = inspectFreshIndependentCleanMedia(parsedClean);
        const targetDurationCompatible = parsedPrimary.targetDuration <= 0 || parsedClean.targetDuration <= 0 ||
          Math.abs(parsedClean.targetDuration - parsedPrimary.targetDuration) <= 2;
        const consistentCleanFormat = cleanPlaylistHasConsistentMediaFormat(parsedClean, effectiveMediaUrl);
        if (independentFreshness.valid && targetDurationCompatible && consistentCleanFormat) {
          independentlyVerifiedInitialMedia = independentFreshness;
          this.logger.info('Stage2N', 'Initial ad-only media replaced from an independently fresh clean live window', {
            channel,
            contextId,
            primarySequence: parsedPrimary.mediaSequence,
            cleanSequence: parsedClean.mediaSequence,
            primaryHasPdt: parsedPrimary.segments.some((segment) => Number.isFinite(segment.pdtMs)),
            cleanLiveEdgeAgeMs: independentFreshness.liveEdgeAgeMs,
            cleanLiveEdgeMaxAgeMs: independentFreshness.maxLiveEdgeAgeMs,
          });
        }
      }
      if (!standardTimelineCompatible && !independentlyVerifiedInitialMedia) {
        const primaryPdtCount = parsedPrimary.segments.filter((segment) => Number.isFinite(segment.pdtMs)).length;
        const cleanPdtCount = parsedClean.segments.filter((segment) => Number.isFinite(segment.pdtMs)).length;
        const primaryFirst = parsedPrimary.segments[0] || null;
        const cleanFirst = parsedClean.segments[0] || null;
        const primaryLastIndex = parsedPrimary.segments.length - 1;
        const cleanLastIndex = parsedClean.segments.length - 1;
        const primaryFirstPdt = primaryFirst ? getSegmentProgramDateTime(primaryFirst, parsedPrimary.segments, 0) : null;
        const cleanFirstPdt = cleanFirst ? getSegmentProgramDateTime(cleanFirst, parsedClean.segments, 0) : null;
        const primaryLastPdt = primaryLastIndex >= 0
          ? getSegmentProgramDateTime(parsedPrimary.segments[primaryLastIndex], parsedPrimary.segments, primaryLastIndex) : null;
        const cleanLastPdt = cleanLastIndex >= 0
          ? getSegmentProgramDateTime(parsedClean.segments[cleanLastIndex], parsedClean.segments, cleanLastIndex) : null;
        const pMapTag = primaryFirst ? getEffectiveSegmentTag(parsedPrimary, 0, '#EXT-X-MAP:') : null;
        const cMapTag = cleanFirst ? getEffectiveSegmentTag(parsedClean, 0, '#EXT-X-MAP:') : null;
        const pMap = pMapTag ? extractMapInfo(pMapTag, primaryUrl) : null;
        const cMap = cMapTag ? extractMapInfo(cMapTag, effectiveMediaUrl) : null;
        const pKeyTag = primaryFirst ? getEffectiveSegmentTag(parsedPrimary, 0, '#EXT-X-KEY:') : null;
        const cKeyTag = cleanFirst ? getEffectiveSegmentTag(parsedClean, 0, '#EXT-X-KEY:') : null;
        const pKey = extractKeyInfo(pKeyTag, primaryUrl);
        const cKey = extractKeyInfo(cKeyTag, effectiveMediaUrl);
        const primaryContainer = primaryFirst ? getSegmentContainerExt(primaryFirst.uri) : '';
        const cleanContainer = cleanFirst ? getSegmentContainerExt(resolveManifestUri(cleanFirst.uri, effectiveMediaUrl)) : '';
        const timelineAlignment = {};
        const mixedMidRoll = !isPreRoll && parsedPrimary.adSegments > 0 && parsedPrimary.adSegments < parsedPrimary.segments.length;
        const allAdExtremeSequenceShift = !isPreRoll && parsedPrimary.adSegments === parsedPrimary.segments.length &&
          parsedPrimary.hasExplicitMediaSequence && parsedClean.hasExplicitMediaSequence &&
          (parsedClean.mediaSequence < parsedPrimary.mediaSequence - 32 || parsedClean.mediaSequence > parsedPrimary.mediaSequence + 32);
        if (mixedMidRoll || allAdExtremeSequenceShift) {
          hasAlignedLiveTimeline(parsedPrimary, parsedClean, effectiveMediaUrl, {
            includeAllAdPrimaryAnchors: allAdExtremeSequenceShift,
            primaryBaseUrl: primaryUrl,
            diagnostics: timelineAlignment,
          });
        }
        let timelineRejectionReason = timelineAlignment.reason || null;
        if (!timelineRejectionReason && (!parsedPrimary.hasExplicitMediaSequence || !parsedClean.hasExplicitMediaSequence)) {
          timelineRejectionReason = 'missing-explicit-media-sequence';
        }
        if (!timelineRejectionReason && (parsedPrimary.hasInvalidMediaSequence || parsedClean.hasInvalidMediaSequence ||
          parsedPrimary.hasInvalidDiscontinuitySequence || parsedClean.hasInvalidDiscontinuitySequence)) {
          timelineRejectionReason = 'invalid-sequence-metadata';
        }
        if (!timelineRejectionReason && !isPreRoll && parsedPrimary.discontinuitySequence !== parsedClean.discontinuitySequence) {
          timelineRejectionReason = 'discontinuity-sequence-base-mismatch';
        }
        if (!timelineRejectionReason && !isPreRoll && !mixedMidRoll && !allAdExtremeSequenceShift &&
          (parsedClean.mediaSequence < parsedPrimary.mediaSequence - 4 || parsedClean.mediaSequence > parsedPrimary.mediaSequence + 32)) {
          timelineRejectionReason = 'media-sequence-outside-bounded-window';
        }
        if (!timelineRejectionReason && parsedPrimary.targetDuration > 0 && parsedClean.targetDuration > 0 &&
          Math.abs(parsedClean.targetDuration - parsedPrimary.targetDuration) > 2) {
          timelineRejectionReason = 'target-duration-diff-exceeds-2-seconds';
        }
        if (!timelineRejectionReason && Boolean(pMapTag) !== Boolean(cMapTag)) timelineRejectionReason = 'ext-x-map-presence-mismatch';
        if (!timelineRejectionReason && pMapTag && cMapTag && (!pMap?.uri || !cMap?.uri || !areMapUrisEquivalent(pMap.uri, cMap.uri))) {
          timelineRejectionReason = 'ext-x-map-identity-mismatch';
        }
        if (!timelineRejectionReason && pMapTag && cMapTag && pMap?.byteRange !== cMap?.byteRange) {
          timelineRejectionReason = 'ext-x-map-byte-range-mismatch';
        }
        if (!timelineRejectionReason && (pKey.method !== cKey.method || pKey.keyFormat !== cKey.keyFormat ||
          pKey.keyFormatVersions !== cKey.keyFormatVersions || pKey.iv !== cKey.iv ||
          (pKey.uri && cKey.uri && pKey.uri !== cKey.uri))) {
          timelineRejectionReason = 'ext-x-key-method-format-iv-or-key-identity-mismatch';
        }
        if (!timelineRejectionReason && primaryContainer && cleanContainer && primaryContainer !== cleanContainer) {
          timelineRejectionReason = 'segment-container-mismatch';
        }
        if (!timelineRejectionReason && Number.isFinite(primaryFirst?.duration) && Number.isFinite(cleanFirst?.duration) &&
          Math.abs(primaryFirst.duration - cleanFirst.duration) > 0.05) {
          timelineRejectionReason = 'first-segment-duration-diff-exceeds-50ms';
        }
        const maxPdtSkewMs = isPreRoll ? Math.max(12_000, (parsedPrimary.targetDuration || 2) * 6000)
          : Math.max(4000, (parsedPrimary.targetDuration || 2) * 2000);
        if (!timelineRejectionReason && Number.isFinite(primaryFirstPdt) && Number.isFinite(cleanFirstPdt) &&
          Math.abs(primaryFirstPdt - cleanFirstPdt) > maxPdtSkewMs) {
          timelineRejectionReason = `first-pdt-skew-exceeds-${maxPdtSkewMs}ms`;
        }
        if (!timelineRejectionReason && (!Number.isFinite(primaryFirstPdt) || !Number.isFinite(cleanFirstPdt))) {
          timelineRejectionReason = 'pdt-anchor-missing';
        }
        const timelineDetails = {
          rejectionReason: timelineRejectionReason || 'playlist-compatibility-check-failed',
          mediaSequenceOffsetCleanMinusPrimary: parsedClean.hasExplicitMediaSequence && parsedPrimary.hasExplicitMediaSequence
            ? parsedClean.mediaSequence - parsedPrimary.mediaSequence : null,
          discontinuitySequenceOffsetCleanMinusPrimary: parsedClean.hasExplicitDiscontinuitySequence && parsedPrimary.hasExplicitDiscontinuitySequence
            ? parsedClean.discontinuitySequence - parsedPrimary.discontinuitySequence : null,
          pdt: {
            primaryTaggedSegments: primaryPdtCount,
            cleanTaggedSegments: cleanPdtCount,
            firstPrimaryMs: Number.isFinite(primaryFirstPdt) ? primaryFirstPdt : null,
            firstCleanMs: Number.isFinite(cleanFirstPdt) ? cleanFirstPdt : null,
            firstSkewMs: Number.isFinite(primaryFirstPdt) && Number.isFinite(cleanFirstPdt) ? primaryFirstPdt - cleanFirstPdt : null,
            lastPrimaryMs: Number.isFinite(primaryLastPdt) ? primaryLastPdt : null,
            lastCleanMs: Number.isFinite(cleanLastPdt) ? cleanLastPdt : null,
            lastSkewMs: Number.isFinite(primaryLastPdt) && Number.isFinite(cleanLastPdt) ? primaryLastPdt - cleanLastPdt : null,
            anchorAlignment: Object.keys(timelineAlignment).length ? timelineAlignment : null,
          },
          duration: {
            targetPrimarySeconds: Number.isFinite(parsedPrimary.targetDuration) ? parsedPrimary.targetDuration : null,
            targetCleanSeconds: Number.isFinite(parsedClean.targetDuration) ? parsedClean.targetDuration : null,
            firstPrimarySeconds: Number.isFinite(primaryFirst?.duration) ? primaryFirst.duration : null,
            firstCleanSeconds: Number.isFinite(cleanFirst?.duration) ? cleanFirst.duration : null,
            firstDeltaSeconds: Number.isFinite(primaryFirst?.duration) && Number.isFinite(cleanFirst?.duration)
              ? primaryFirst.duration - cleanFirst.duration : null,
          },
          mediaFormat: {
            primaryContainer,
            cleanContainer,
            containerCompatible: !primaryContainer || !cleanContainer || primaryContainer === cleanContainer,
            primaryRendition: primaryRendition ? {
              label: primaryRendition.label || null,
              resolution: primaryRendition.resolution || null,
              frameRate: Number(primaryRendition.frameRate) || null,
              codecs: primaryRendition.codecs || null,
            } : null,
            selectedRendition: selection.selectedVariant ? {
              label: selection.selectedVariant.label || null,
              resolution: selection.selectedVariant.resolution || null,
              frameRate: Number(selection.selectedVariant.frameRate) || null,
              codecs: selection.selectedVariant.codecs || null,
            } : null,
          },
          initialization: {
            primaryMapPresent: Boolean(pMapTag),
            cleanMapPresent: Boolean(cMapTag),
            mapPresenceCompatible: Boolean(pMapTag) === Boolean(cMapTag),
            mapIdentityCompatible: !pMapTag || !cMapTag || Boolean(pMap?.uri && cMap?.uri && areMapUrisEquivalent(pMap.uri, cMap.uri)),
            mapByteRangeCompatible: !pMapTag || !cMapTag || pMap?.byteRange === cMap?.byteRange,
            primaryMapContainer: pMap?.containerExt || null,
            cleanMapContainer: cMap?.containerExt || null,
          },
          encryption: {
            primaryMethod: pKey.method,
            cleanMethod: cKey.method,
            primaryKeyFormat: pKey.keyFormat,
            cleanKeyFormat: cKey.keyFormat,
            primaryKeyFormatVersions: pKey.keyFormatVersions,
            cleanKeyFormatVersions: cKey.keyFormatVersions,
            primaryHasExplicitIv: Boolean(pKey.iv),
            cleanHasExplicitIv: Boolean(cKey.iv),
            keyIdentityCompatible: !pKey.uri || !cKey.uri || pKey.uri === cKey.uri,
          },
          player: (() => {
            const video = this.#findPrimaryVideo(false, playbackContextId);
            const entry = video ? this.playerRegistry.getPlayerByElement(video) : null;
            const context = playbackContextId ? this.mediaContexts.getContext(playbackContextId) : null;
            return {
              contextId: playbackContextId || null,
              playerId: entry?.id || null,
              playerState: entry?.stateMachine?.state || null,
              mediaState: context?.stateMachine?.state || null,
              boundPlayerIds: context ? [...context.playerIds] : [],
              contextAdActive: context?.adState?.isAdActive ?? null,
              decoder: video ? {
                paused: Boolean(video.paused),
                currentTime: Number.isFinite(Number(video.currentTime)) ? Number(video.currentTime) : null,
                readyState: Number.isFinite(Number(video.readyState)) ? video.readyState : null,
                networkState: Number.isFinite(Number(video.networkState)) ? video.networkState : null,
                decodedFrames: this.#getDecodedFrameCount(video),
                bufferAheadSeconds: this.#getBufferAheadSeconds(playbackContextId),
                bufferedRangesCount: Number.isInteger(video.buffered?.length) ? video.buffered.length : null,
              } : null,
            };
          })(),
        };
        recordMidRollRejection('incompatible-media-timeline', {
          timelineEvidence: {
            ...timelineDetails,
            isPreRoll,
            contextHasLiveTimeline: activeMediaContext?.liveTimelineEstablished ?? this.channelTimelineEstablished,
            decoderUninitialized,
            primarySegments: parsedPrimary.segments.length,
            primaryAdSegments: parsedPrimary.adSegments,
            primarySequence: parsedPrimary.mediaSequence,
            primaryDiscontinuitySequence: parsedPrimary.discontinuitySequence,
            primaryPdtSegments: primaryPdtCount,
            cleanSegments: parsedClean.segments.length,
            cleanSequence: parsedClean.mediaSequence,
            cleanDiscontinuitySequence: parsedClean.discontinuitySequence,
            cleanPdtSegments: cleanPdtCount,
            independentFreshnessReason: independentFreshness?.reason || null,
          },
        });
        return null;
      }

      if (requestEpoch === this.channelEpoch) {
        this.#updateStatus({
          lastMidRollCleanMediaReason: null,
          lastMidRollMismatchCounts: null,
          ...(selection.adaptiveDetail ? { lastAdaptiveSwapDetail: selection.adaptiveDetail } : {}),
        });
      }
      if (selection.adaptive && selection.adaptiveDetail) {
        this.logger.info('Stage2N', 'Adaptive clean-source rendition switch selected compatible variant', {
          channel,
          ...selection.adaptiveDetail,
        });
      }
      const sourceHeight = Number(primaryRendition?.height || String(primaryRendition?.resolution || '').split('x')[1] || 0);
      const sourceFrameRate = Number(primaryRendition?.frameRate || 0);
      const selectedHeight = Number(selection.selectedVariant?.height || 0);
      const selectedFrameRate = Number(
        Number.isFinite(selection.selectedVariant?.frameRate)
          ? selection.selectedVariant.frameRate
          : (inferFrameRateFromRenditionLabel(selection.selectedVariant?.video) || 0)
      );
      return {
        mediaText: resolvedMediaText,
        cleanMediaUrl: selection.uri,
        cleanMaster,
        masterUrl,
        isPreRoll,
        independentInitialTimeline: Boolean(independentlyVerifiedInitialMedia),
        adaptiveSwap: Boolean(selection.adaptive),
        adaptiveDetail: selection.adaptiveDetail || null,
        qualityDowngrade: Boolean(selection.adaptive && sourceHeight > 0 && sourceFrameRate > 0 &&
          selectedHeight > 0 && selectedFrameRate > 0 &&
          (selectedHeight < sourceHeight || selectedFrameRate < sourceFrameRate - 1)),
        profileId: acquiredProfileId,
        acquisitionId: typeof acquired === 'object' ? acquired.acquisitionId : null,
        lastCleanSequence: parsedClean.hasExplicitMediaSequence ? parsedClean.mediaSequence : null,
      };
    } catch (error) {
      if (requestEpoch === this.channelEpoch && !signal?.aborted && !this.channelAbortController.signal.aborted) {
        const reason = error?.reasonCode || error?.message || 'unexpected-clean-media-acquisition-error';
        this.#updateStatus({
          lastMidRollCleanMediaReason: reason,
          cleanMasterRejectedAfterAcquireCount: this.status.cleanMasterRejectedAfterAcquireCount + 1,
        });
        this.logger.warn('Stage2N', 'Clean media acquisition failed before handoff', {
          channel,
          contextId,
          reason,
        });
      }
      return null;
    } finally {
      clearTimeout(budgetTimer);
      for (const fn of cleanups) fn();
    }
  }

  #prepareCleanMediaForAd(channel, requestEpoch, primaryUrl, parsedPrimary, primaryManifest, cfg, contextId = null) {
    const configKey = `${cfg.enabled}|${cfg.strictMode}|${cfg.noBackupMode}|${cfg.allow2kHevc}`;
    const preparationKey = `${contextId || channel}|${requestEpoch}|${normalizePlaylistIdentity(primaryUrl)}|${configKey}`;
    const existing = contextId
      ? this.cleanMediaPreparationsByContext.get(contextId)
      : this._legacyCleanMediaPreparationInFlight;
    if (existing?.key === preparationKey &&
      (existing.completedAt == null || Date.now() - existing.completedAt <= 4500)) return existing.promise;
    if (existing?.key === preparationKey) {
      if (contextId && this.cleanMediaPreparationsByContext.get(contextId) === existing) this.cleanMediaPreparationsByContext.delete(contextId);
      else if (!contextId && this._legacyCleanMediaPreparationInFlight === existing) this._legacyCleanMediaPreparationInFlight = null;
    }

    if (contextId && this.cleanMediaPreparationsByContext.size >= 32 && !this.cleanMediaPreparationsByContext.has(contextId)) {
      const now = Date.now();
      for (const [preparedContextId, prepared] of this.cleanMediaPreparationsByContext) {
        if (prepared.completedAt != null && now - prepared.completedAt > 4500) {
          this.cleanMediaPreparationsByContext.delete(preparedContextId);
        }
      }
      if (this.cleanMediaPreparationsByContext.size >= 32) {
        return Promise.resolve({ stale: true, reason: 'capacity-limit' });
      }
    }

    const cleanLiveGeneration = this.cleanLiveGeneration;
    const contextPlaybackGen = contextId ? (this.mediaContexts.getContext(contextId)?.playbackGeneration ?? 0) : 0;
    const preparation = { key: preparationKey, contextId, contextPlaybackGen, promise: null };
    if (contextId) {
      this.cleanMediaPreparationsByContext.set(contextId, preparation);
    } else {
      this._legacyCleanMediaPreparationInFlight = preparation;
    }
    // This bounded, channel-scoped preparation must outlive an individual
    // intercepted playlist request: Twitch may abort that request while a
    // better clean candidate is still being verified.
    preparation.promise = this.#tryAcquireCleanMidRollMedia(
      channel,
      requestEpoch,
      primaryUrl,
      parsedPrimary,
      primaryManifest,
      cfg,
      undefined,
      contextId
    ).then((result) => {
      if (result?.mediaText) {
        preparation.completedAt = Date.now();
      } else if (contextId && this.cleanMediaPreparationsByContext.get(contextId) === preparation) {
        this.cleanMediaPreparationsByContext.delete(contextId);
      } else if (!contextId && this._legacyCleanMediaPreparationInFlight === preparation) {
        this._legacyCleanMediaPreparationInFlight = null;
      }
      return result;
    }, (error) => {
      if (contextId && this.cleanMediaPreparationsByContext.get(contextId) === preparation) {
        this.cleanMediaPreparationsByContext.delete(contextId);
      } else if (!contextId && this._legacyCleanMediaPreparationInFlight === preparation) {
        this._legacyCleanMediaPreparationInFlight = null;
      }
      throw error;
    });

    preparation.promise.then((result) => {
      try {
        const currentCfg = this.configStore.get();
        const activeCtx = contextId ? this.mediaContexts.getContext(contextId) : null;
        const generationValid = contextId
          ? Boolean(activeCtx && !activeCtx.invalidated && activeCtx.playbackGeneration === contextPlaybackGen)
          : this.cleanLiveGeneration === cleanLiveGeneration;
        if (!result?.mediaText || result.reused || requestEpoch !== this.channelEpoch ||
          this.currentChannel !== channel || !generationValid ||
          currentCfg.enabled !== cfg.enabled ||
          `${currentCfg.enabled}|${currentCfg.strictMode}|${currentCfg.noBackupMode}|${currentCfg.allow2kHevc}` !== configKey ||
          this.#getVerifiedHandoff(contextId)) return;
        this.#setVerifiedHandoff({
          channel,
          epoch: requestEpoch,
          contextId,
          primaryPlaylistKey: normalizePlaylistIdentity(primaryUrl),
          cleanMediaUrl: result.cleanMediaUrl,
          cleanMaster: result.cleanMaster,
          masterUrl: result.masterUrl,
          profileId: result.profileId,
          acquisitionId: null,
          verifiedAcquisitionId: result.acquisitionId,
          expiresAt: Date.now() + 12_000,
          lastVerifiedMediaText: result.mediaText,
          lastVerifiedMediaAt: Date.now(),
          lastPrimarySequence: parsedPrimary.hasExplicitMediaSequence ? parsedPrimary.mediaSequence : null,
          lastCleanSequence: result.lastCleanSequence,
          sameSequenceRefreshes: 0,
          lastSequenceAdvanceAt: Date.now(),
          isPreRoll: result.isPreRoll,
          independentInitialTimeline: Boolean(result.independentInitialTimeline),
          adaptiveSwap: Boolean(result.adaptiveSwap),
          adaptiveSwapDelivered: false,
          adaptiveDetail: result.adaptiveDetail || null,
          qualityDowngrade: Boolean(result.qualityDowngrade),
          configKey,
        }, contextId);
      } catch (error) {
        this.logger.warn('Stage2N', 'Could not commit verified clean-media preparation', {
          channel,
          reason: error?.message || 'state-commit-failed',
        });
      }
    }, (error) => {
      this.logger.debug('Stage2N', 'Early clean-media preparation did not produce a verified handoff', {
        channel,
        reason: error?.message || 'acquisition-failed',
      });
    });
    return preparation.promise;
  }

  /**
   * Stage 3 (Master): Applies 2K/HEVC codec filtering when proxy was not used.
   */
  processMasterPlaylist(url, manifest, { signal, workerId = null } = {}) {
    if (signal?.aborted) {
      this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
      return manifest;
    }
    if (workerId && !this.getWorkerContext(workerId)) {
      this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
      return manifest;
    }
    const cfg = this.configStore.get();
    const channel = extractChannelFromUrl(url) || (workerId ? this.getWorkerContext(workerId)?.channel : null);
    if (!workerId && this.pageChannelAuthoritative && channel && channel !== this.currentChannel && this.retiredPageChannels.has(channel)) {
      this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
      return manifest;
    }
    const isCurrentPageChannel = !workerId && channel && channel === this.currentChannel;
    if (workerId) {
      const workerCtx = this.getWorkerContext(workerId);
      if (workerCtx && workerCtx.channel && channel && workerCtx.channel !== channel) {
        this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
        return manifest;
      }
    }
    if (channel && !workerId && (!this.currentChannel || !isCurrentPageChannel)) this.#handleChannelChange(channel);

    if (!cfg.enabled || !isMasterPlaylist(manifest)) {
      return manifest;
    }

    this.#updateStatus({
      hlsRequestsDetected: this.status.hlsRequestsDetected + 1,
      hlsPlaylistsRead: this.status.hlsPlaylistsRead + 1,
    });

    try {
      const workerChannel = workerId ? this.getWorkerContext(workerId)?.channel : null;
      this.#mapMediaContextFromMaster(url, manifest, channel || workerChannel, workerId);
      this.#indexMasterRenditions(url, manifest);
      const filtered = filterMasterCodecs(manifest, { allow2kHevc: cfg.allow2kHevc });
      if (signal?.aborted) {
        this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
        return manifest;
      }
      this.#updateStatus({
        hlsPlaylistsProcessed: this.status.hlsPlaylistsProcessed + 1,
        lastPlaylistError: false,
      });
      return filtered;
    } catch (err) {
      if (signal?.aborted || err?.name === 'AbortError') {
        this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
        return manifest;
      }
      this.#updateStatus({
        hlsProcessingErrors: this.status.hlsProcessingErrors + 1,
        lastPlaylistError: true,
      });
      this.logger.warn('Engine', 'Master playlist processing failed; passing through original', {
        channel: this.currentChannel,
        error: err?.message ?? String(err),
      });
      return manifest;
    }
  }

  /**
   * Stage 3 (Media): Safe same-stream ad filtering (Option B+).
   * Strips leading/trailing ad segments only when sequence- and initialization-safe;
   * otherwise preserves the original upstream playlist.
   */
  async processMediaPlaylist(url, manifest, { signal, workerId = null } = {}) {
    if (signal?.aborted) {
      this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
      return manifest;
    }
    if (workerId && !this.getWorkerContext(workerId)) {
      this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
      return manifest;
    }
    const cfg = this.configStore.get();
    if (!cfg.enabled || !isMediaPlaylist(manifest)) {
      return manifest;
    }

    const mediaCtx = this.#resolveMediaContext(url, workerId);
    let playbackContextId = this.#getPlaybackContextId(mediaCtx?.id || null);
    const workerCtx = workerId ? this.getWorkerContext(workerId) : null;
    const channel = extractChannelFromUrl(url) || mediaCtx?.channel || workerCtx?.channel || this.#getMappedChannel(url);
    if (workerId && !channel) {
      this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
      return manifest;
    }
    if (workerId) {
      if (workerCtx && workerCtx.channel && channel && workerCtx.channel !== channel) {
        this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
        return manifest;
      }
    }
    if (channel && !mediaCtx && !workerId) this.#handleChannelChange(channel);
    const requestEpoch = this.channelEpoch;
    const configKey = `${cfg.enabled}|${cfg.strictMode}|${cfg.noBackupMode}|${cfg.allow2kHevc}`;
    const nowPreMs = Date.now();

    if (
      !signal?.aborted &&
      !hasAdMarkers(manifest) &&
      this.lastUnchangedManifest &&
      this.lastUnchangedManifest.url === url &&
      this.lastUnchangedManifest.manifest === manifest &&
      this.lastUnchangedManifest.channel === channel &&
      this.lastUnchangedManifest.epoch === requestEpoch &&
      this.lastUnchangedManifest.configKey === configKey &&
      this.lastUnchangedManifest.isAdActive === this.status.isAdActive &&
      this.lastUnchangedManifest.liveGen === this.cleanLiveGeneration &&
      nowPreMs - this.lastUnchangedManifest.at <= 500
    ) {
      this.#updateStatus({
        unchangedPlaylistHits: this.status.unchangedPlaylistHits + 1,
        hlsPlaylistsProcessed: this.status.hlsPlaylistsProcessed + 1,
      });
      return this.lastUnchangedManifest.result;
    }

    this.#updateStatus({
      hlsRequestsDetected: this.status.hlsRequestsDetected + 1,
      hlsPlaylistsRead: this.status.hlsPlaylistsRead + 1,
    });

    try {
      if (signal?.aborted) {
        this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
        return manifest;
      }

      const parsedPrimary = parseMediaPlaylist(manifest);
      const hasActualAds = hasAdMarkers(manifest) && parsedPrimary.adSegments > 0;
      if (parsedPrimary.hasExplicitMediaSequence && !parsedPrimary.hasInvalidMediaSequence &&
        validateMediaPlaylist(manifest).valid) {
        const sequenceKey = `${mediaCtx?.id || channel || 'unknown'}|${requestEpoch}|${normalizePlaylistIdentity(url)}`;
        const previous = this.primarySequenceWatermarks.get(sequenceKey);
        if (previous && (parsedPrimary.mediaSequence < previous.sequence ||
          (parsedPrimary.mediaSequence === previous.sequence && previous.clean && hasActualAds))) {
          this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
          return manifest;
        }
        if (!previous || parsedPrimary.mediaSequence > previous.sequence) {
          if (this.primarySequenceWatermarks.size >= 256) {
            this.primarySequenceWatermarks.delete(this.primarySequenceWatermarks.keys().next().value);
          }
          this.primarySequenceWatermarks.set(sequenceKey, { sequence: parsedPrimary.mediaSequence, clean: !hasActualAds });
        } else if (!hasActualAds && !previous.clean) {
          this.primarySequenceWatermarks.set(sequenceKey, { sequence: parsedPrimary.mediaSequence, clean: true });
        }
      }
      if (mediaCtx) {
        this.mediaContexts.linkMediaToMaster(mediaCtx.id, url);
        if (hasAdMarkers(manifest)) {
          this.mediaContexts.transitionState(mediaCtx.id, 'ad-detected', 'media-ad-marker');
          this.mediaContexts.updateAdState(mediaCtx.id, {
            isAdActive: true,
            primaryAdActive: true,
            lastAdSeenTs: Date.now(),
          });
          this.#bindContextToPrimaryPlayer(mediaCtx.id);
        } else {
          this.mediaContexts.transitionState(mediaCtx.id, 'live', 'media-clean');
          this.mediaContexts.updateAdState(mediaCtx.id, {
            isAdActive: false,
            primaryAdActive: false,
            activeStage: 'idle',
          });
          this.#bindContextToPrimaryPlayer(mediaCtx.id);
        }
        // Ad detection can bind this context to its Twitch player above. Resolve
        // the playback scope after that binding so decoder and buffer checks see
        // the actual player instead of treating it as unavailable.
        playbackContextId = this.#getPlaybackContextId(mediaCtx.id);
      }
      if (parsedPrimary.segments.length > 0 && parsedPrimary.segments.length > parsedPrimary.adSegments) {
        this.channelTimelineEstablished = true;
        this.channelSwitchAwaitingLiveMedia = false;
        if (mediaCtx) mediaCtx.liveTimelineEstablished = true;
      }
      const playlistKey = normalizePlaylistIdentity(url);
      const renditionInfo = this.channelRenditionByUrl.get(playlistKey) ?? null;

      if (!hasActualAds) {
        const nowCleanMs = Date.now();
        if (this.status.isAdActive && this.activeAdContext) {
          if (this.activeAdContext.epoch !== requestEpoch) {
            this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
            return manifest;
          }
          if (renditionInfo?.isAudioOnly) {
            this.#updateStatus({
              hlsPlaylistsProcessed: this.status.hlsPlaylistsProcessed + 1,
            });
            return manifest;
          }
          if (playlistKey !== this.activeAdContext.playlistKey) {
            const prevCount = this.activeAdContext.cleanConfirmationsByKey.get(playlistKey) ?? 0;
            const nextCount = prevCount + 1;
            this.activeAdContext.cleanConfirmationsByKey.set(playlistKey, nextCount);
            if (nextCount < 2) {
              this.#updateStatus({
                hlsPlaylistsProcessed: this.status.hlsPlaylistsProcessed + 1,
              });
              return manifest;
            }
          } else if (
            parsedPrimary.hasExplicitMediaSequence &&
            this.activeAdContext.lastMediaSequence !== null &&
            parsedPrimary.mediaSequence < this.activeAdContext.lastMediaSequence
          ) {
            this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
            return manifest;
          }
        }

        if (mediaCtx && this.mediaContexts.hasOtherActiveAdContext(mediaCtx.id)) {
          this.mediaContexts.nextPlaybackGeneration(mediaCtx.id);
          this.#updateStatus({
            hlsPlaylistsProcessed: this.status.hlsPlaylistsProcessed + 1,
            hasPlayableSegments: parsedPrimary.segments.length > 0,
            emptyPlaylistCount:
              this.status.emptyPlaylistCount + (parsedPrimary.segments.length === 0 ? 1 : 0),
            lastPlaylistError: false,
          });
          // Allow this independent context to recover its own playback even while another context is in an ad.
          if (parsedPrimary.segments.length > 0) {
            this.startPostAdRecovery(channel, requestEpoch, playbackContextId);
          }
          return manifest;
        }

        if (mediaCtx) {
          this.mediaContexts.nextPlaybackGeneration(mediaCtx.id);
        }
        this.cleanLiveGeneration += 1;
        this.lastUnchangedManifest = null;
        const statusPatch = {
          hlsPlaylistsProcessed: this.status.hlsPlaylistsProcessed + 1,
          hasPlayableSegments: parsedPrimary.segments.length > 0,
          emptyPlaylistCount:
            this.status.emptyPlaylistCount + (parsedPrimary.segments.length === 0 ? 1 : 0),
          lastPlaylistError: false,
          playbackOutcome:
            parsedPrimary.segments.length > 0 ? 'clean-playlist-only' : 'unknown',
        };
        if (this.status.isAdActive && parsedPrimary.segments.length > 0) {
          this.#clearHoldTimer();
          const liveResumedAfterMs =
            this.adBreakStartedAt > 0 ? nowCleanMs - this.adBreakStartedAt : 0;
          this.adBreakStartedAt = 0;
          this.firstLiveDuringAdAt = 0;
          this.activeAdPlaylistUrl = null;
          this.activeAdRangeIds.clear();
          this.activeAdContext = null;
          this.logger.debug('Engine', 'Ad break ended, live playlist restored', {
            channel,
            contextId: playbackContextId || null,
            transition: 'ad-detected -> live',
            mediaState: mediaCtx?.stateMachine?.state || null,
            playerIds: mediaCtx ? [...mediaCtx.playerIds] : [],
            liveResumedAfterMs,
            bufferAheadSeconds: this.#getBufferAheadSeconds(playbackContextId),
            decoder: (() => {
              const video = this.#findPrimaryVideo(false, playbackContextId);
              return video ? {
                paused: Boolean(video.paused),
                readyState: Number.isFinite(Number(video.readyState)) ? video.readyState : null,
                networkState: Number.isFinite(Number(video.networkState)) ? video.networkState : null,
                currentTime: Number.isFinite(Number(video.currentTime)) ? Number(video.currentTime) : null,
                decodedFrames: this.#getDecodedFrameCount(video),
              } : null;
            })(),
          });
          Object.assign(statusPatch, {
            isAdActive: false,
            lastChannel: channel ?? this.status.lastChannel,
            activeStage: this.status.proxyStatus === 'ok' ? 'stage-1-proxy' : 'idle',
            activeProfile: null,
            liveContentRestoredCount: this.status.liveContentRestoredCount + 1,
          });
          this.#updateStatus(statusPatch);
          this.startPostAdRecovery(channel, requestEpoch, playbackContextId);
          if ((playbackContextId ? this.#getQualityRestoreState(playbackContextId)?.isDowngraded : this.status.isDowngradedQuality) && channel && requestEpoch === this.channelEpoch) {
            void this.maybeRestoreOriginalQuality(channel, requestEpoch, cfg, signal, playbackContextId);
          }
          return manifest;
        }
        this.#updateStatus({
          ...statusPatch,
          decodedResolution: this.#getDecodedVideoResolution(),
        });
        if ((playbackContextId ? this.#getQualityRestoreState(playbackContextId)?.isDowngraded : this.status.isDowngradedQuality) && channel && requestEpoch === this.channelEpoch) {
          const contextRestoreState = playbackContextId
            ? this.#getQualityRestoreState(playbackContextId)?.restoreState
            : this.status.qualityRestoreState;
          if (contextRestoreState === 'handed-off') {
            this.confirmQualityRestoration(playbackContextId);
          } else if (contextRestoreState === 'candidate-ready') {
            const handedOffMedia = await this.#tryActiveQualityHandoffMedia(
              channel,
              requestEpoch,
              url,
              parsedPrimary,
              manifest,
              cfg,
              signal,
              playbackContextId
            );
            if (handedOffMedia) {
              return handedOffMedia;
            }
          } else {
            void this.maybeRestoreOriginalQuality(channel, requestEpoch, cfg, signal, playbackContextId);
          }
        }
        return manifest;
      }

      const nowMs = Date.now();
      const adStartLiveGen = this.cleanLiveGeneration;
      const isNewAdBreak =
        !this.status.isAdActive ||
        this.activeAdContext?.channel !== channel ||
        this.activeAdContext?.epoch !== requestEpoch;

      if (this.status.isAdActive === false && this.postAdRecoveryTimer !== null) {
        this.#stopPostAdRecovery('cancelled');
      }
      this.lastAdSignalAt = nowMs;
      this.activeAdPlaylistUrl = url;
      if (!this.activeAdContext || this.activeAdContext.epoch !== requestEpoch || this.activeAdContext.channel !== channel) {
        this.activeAdContext = {
          channel,
          epoch: requestEpoch,
          playlistKey,
          rendition: renditionInfo?.rendition ?? null,
          lastMediaSequence: parsedPrimary.hasExplicitMediaSequence ? parsedPrimary.mediaSequence : null,
          adRangeIds: new Set(),
          cleanConfirmationsByKey: new Map(),
        };
      } else {
        this.activeAdContext.playlistKey = playlistKey;
        if (renditionInfo?.rendition) {
          this.activeAdContext.rendition = renditionInfo.rendition;
        }
        if (parsedPrimary.hasExplicitMediaSequence) {
          this.activeAdContext.lastMediaSequence = parsedPrimary.mediaSequence;
        }
        this.activeAdContext.cleanConfirmationsByKey.clear();
      }
      if (Array.isArray(parsedPrimary.adRangeIds)) {
        for (const id of parsedPrimary.adRangeIds) {
          this.activeAdRangeIds.add(id);
          this.activeAdContext.adRangeIds.add(id);
        }
      }
      if (this.adBreakStartedAt === 0) {
        this.adBreakStartedAt = nowMs;
        this.firstLiveDuringAdAt = 0;
        this.logger.debug('Engine', 'Ad break telemetry started', {
          channel,
          bufferAheadOnAdStart: this.#getBufferAheadSeconds(mediaCtx?.id || null),
        });
      }
      this.#refreshHoldTimer();
      const isNewlyContaminatedAcquisition =
        this.establishedMasterAcquisitionId !== null &&
        this.contaminatedAcquisitionId !== this.establishedMasterAcquisitionId;
      if (isNewlyContaminatedAcquisition) {
        this.contaminatedAcquisitionId = this.establishedMasterAcquisitionId;
        this.pendingVerifiedCleanMaster = null;
        const activeProf = this.status.lastCleanMasterProfileId;
        if (activeProf && activeProf !== 'proxy') {
          this.contaminatedProfileCooldowns.set(activeProf, nowMs + CLEAN_MASTER_PROFILE_COOLDOWN_MS);
        }
      }
      this.#updateStatus({
        adMarkersDetectedCount: this.status.adMarkersDetectedCount + 1,
        cleanMasterContaminatedCount:
          this.status.cleanMasterContaminatedCount + (isNewlyContaminatedAcquisition ? 1 : 0),
      });
      this.logger.info('Engine', 'Ad markers detected in media playlist', {
        url,
        channel,
        contextId: mediaCtx?.id || null,
        transition: `${mediaCtx?.stateMachine?.state || 'unknown'} -> ad-detected`,
        playerIds: mediaCtx ? [...mediaCtx.playerIds] : [],
        contextAdActive: mediaCtx?.adState?.isAdActive ?? null,
        bufferAheadSeconds: this.#getBufferAheadSeconds(mediaCtx?.id || null),
      });
      if (cfg.debugLogging) {
        this.logger.debug('Engine', 'Matched ad markers', {
          channel,
          ...inspectMediaAds(manifest, parsedPrimary),
        });
      }

      const useMuteKeep = cfg.noBackupMode === 'mute-keep';
      const effectiveStrict = useMuteKeep ? false : cfg.strictMode;

      let rewritten = rewriteMediaPlaylist(manifest, {
        strictMode: effectiveStrict,
        primaryBaseUrl: url,
        parsedPrimary,
      });
      if (rewritten.usedSafeFallback && hasActualAds && !useMuteKeep) {
        const gapFallback = markAdSegmentsAsGaps(manifest, { parsedPrimary, primaryBaseUrl: url });
        if (gapFallback.ok) {
          rewritten = {
            ...rewritten,
            manifest: gapFallback.manifest,
            adBlockingGap: true,
            stats: {
              ...rewritten.stats,
              gapMarkedCount: gapFallback.gapMarkedCount,
              gapMarkedPartCount: gapFallback.gapMarkedPartCount,
              strippedCount: gapFallback.gapMarkedCount,
              remainingSegments: parsedPrimary.segments.length,
            },
          };
        }
      }

      const handoffContextId = mediaCtx?.id || null;
      const shouldPreWarmCleanMedia =
        rewritten.usedSafeFallback ||
        (rewritten.stats?.strippedCount || 0) >= 2 ||
        Boolean(!cfg.useProxy && mediaCtx && (rewritten.stats?.adSegmentsBefore || 0) >= 1 &&
          (rewritten.stats?.liveSegmentsBefore || 0) >= 1);
      let cleanMediaPreparationPromise = null;
      if (hasActualAds && shouldPreWarmCleanMedia && !useMuteKeep && channel &&
        requestEpoch === this.channelEpoch && !signal?.aborted && !this.#getVerifiedHandoff(handoffContextId)) {
        // Start validating immediately on the first classified ad segment,
        // including an ad-only window. Acquisition and validation remain
        // bounded; delivery still requires full media/timeline compatibility.
        const preparation = this.#prepareCleanMediaForAd(channel, requestEpoch, url, parsedPrimary, manifest, cfg, handoffContextId);
        cleanMediaPreparationPromise = handoffContextId && !this.cleanMediaPreparationsByContext.has(handoffContextId)
          ? null
          : preparation;
      }

      if (
        (rewritten.usedSafeFallback || (hasActualAds && (Boolean(this.#getVerifiedHandoff(handoffContextId)) || Boolean(cleanMediaPreparationPromise)))) &&
        !useMuteKeep &&
        channel &&
        requestEpoch === this.channelEpoch &&
        !signal?.aborted
      ) {
        const startCleanLiveGeneration = this.cleanLiveGeneration;
        const startContextPlaybackGen = handoffContextId ? (this.mediaContexts.getContext(handoffContextId)?.playbackGeneration ?? 0) : 0;
        const cleanHandoffWaitStartedAt = Date.now();
        const handoffAtRequestStart = this.#getVerifiedHandoff(handoffContextId);
        // A live verified handoff is refreshed per intercepted playlist so
        // refreshGeneration can order overlapping responses. Only initial
        // source acquisition is shared; sharing a refresh promise would make
        // the newer request wait on an older one and defeat stale-result
        // rejection when Twitch supersedes that request.
        const hasVerifiedHandoff = Boolean(handoffAtRequestStart &&
          handoffAtRequestStart.channel === channel &&
          handoffAtRequestStart.epoch === requestEpoch &&
          handoffAtRequestStart.primaryPlaylistKey === normalizePlaylistIdentity(url));
        const preparationPromise = hasVerifiedHandoff
          ? this.#tryAcquireCleanMidRollMedia(channel, requestEpoch, url, parsedPrimary, manifest, cfg, signal, handoffContextId)
          : (cleanMediaPreparationPromise || this.#prepareCleanMediaForAd(channel, requestEpoch, url, parsedPrimary, manifest, cfg, handoffContextId));
        let abortPreparationWait;
        let cleanPreparationTimer = null;
        const bufferAheadAtHandoff = this.#getBufferAheadSeconds(handoffContextId);
        // Keep candidate validation from consuming more playback time than the
        // observed buffer can cover. The bounded acquisition continues in its
        // preparation slot and can be consumed on the next playlist refresh.
        const cleanWaitBudgetMs = bufferAheadAtHandoff === null
          ? 250
          // A zero-buffer sample can occur between media element and buffered-range
          // updates. Retain a small scheduling window for an already prepared clean
          // candidate instead of racing it with a zero-delay timer.
          : Math.max(50, Math.min(750, Math.floor(bufferAheadAtHandoff * 1000) - 150));
        const budgetedPreparation = Promise.race([
          preparationPromise,
          new Promise((resolve) => {
            cleanPreparationTimer = setTimeout(() => resolve({ timedOut: true }), cleanWaitBudgetMs);
          }),
        ]);
        const midRollResult = signal
          ? await Promise.race([
            budgetedPreparation,
            new Promise((resolve) => {
              abortPreparationWait = () => resolve({ stale: true });
              if (signal.aborted) abortPreparationWait();
              else signal.addEventListener('abort', abortPreparationWait, { once: true });
            }),
          ])
          : await budgetedPreparation;
        if (cleanPreparationTimer !== null) clearTimeout(cleanPreparationTimer);
        if (abortPreparationWait) signal.removeEventListener('abort', abortPreparationWait);
        if (midRollResult?.timedOut) {
          this.logger.warn('Stage2N', 'Clean candidate exceeded the measured playback buffer budget; preserving playback while acquisition continues', {
            channel,
            contextId: handoffContextId,
            bufferAheadSeconds: bufferAheadAtHandoff,
            waitBudgetMs: cleanWaitBudgetMs,
          });
        }
        const currentCtxAfterAwait = handoffContextId ? this.mediaContexts.getContext(handoffContextId) : null;
        const generationStillValid = handoffContextId
          ? Boolean(currentCtxAfterAwait && !currentCtxAfterAwait.invalidated && currentCtxAfterAwait.playbackGeneration === startContextPlaybackGen)
          : this.cleanLiveGeneration === startCleanLiveGeneration;
        if (!generationStillValid || requestEpoch !== this.channelEpoch || signal?.aborted) {
          this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
          return manifest;
        }
        const currentHandoff = this.#getVerifiedHandoff(handoffContextId);
        const resultOwnsCurrentHandoff = Boolean(
          midRollResult?.acquisitionId && currentHandoff &&
          (currentHandoff.acquisitionId === midRollResult.acquisitionId ||
            currentHandoff.verifiedAcquisitionId === midRollResult.acquisitionId)
        );
        if (midRollResult?.stale ||
          (handoffAtRequestStart && currentHandoff && currentHandoff !== handoffAtRequestStart &&
            !midRollResult?.reused && !resultOwnsCurrentHandoff)) {
          this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
          return manifest;
        }
        if (midRollResult?.mediaText) {
          const candidateValidation = validateMediaPlaylist(midRollResult.mediaText);
          const candidateParsed = parseMediaPlaylist(midRollResult.mediaText);
          if (!candidateValidation.valid || !candidateParsed.segments.length || candidateParsed.adSegments > 0 ||
            hasAdMarkers(midRollResult.mediaText) ||
            (!midRollResult.independentInitialTimeline && !areMediaPlaylistsCompatible(parsedPrimary, candidateParsed,
              midRollResult.cleanMediaUrl, manifest, midRollResult.mediaText,
              { isPreRoll: midRollResult.isPreRoll, primaryBaseUrl: url }))) {
            if (midRollResult.reused && this.#getVerifiedHandoff(handoffContextId)?.cleanMediaUrl === midRollResult.cleanMediaUrl) {
              this.#clearVerifiedHandoff(handoffContextId);
            }
            const rejectedPreparation = handoffContextId
              ? this.cleanMediaPreparationsByContext.get(handoffContextId)
              : this._legacyCleanMediaPreparationInFlight;
            if (rejectedPreparation?.completedAt != null && rejectedPreparation.promise === preparationPromise) {
              if (handoffContextId && this.cleanMediaPreparationsByContext.get(handoffContextId) === rejectedPreparation) {
                this.cleanMediaPreparationsByContext.delete(handoffContextId);
              } else if (!handoffContextId && this._legacyCleanMediaPreparationInFlight === rejectedPreparation) {
                this._legacyCleanMediaPreparationInFlight = null;
              }
            }
            return rewritten.manifest;
          }
          if (midRollResult.reused) {
            const currentHandoff = this.#getVerifiedHandoff(handoffContextId);
            if (!currentHandoff || currentHandoff.channel !== channel || currentHandoff.epoch !== requestEpoch ||
              currentHandoff.primaryPlaylistKey !== normalizePlaylistIdentity(url) ||
              currentHandoff.configKey !== configKey || currentHandoff.expiresAt <= Date.now() ||
              (currentHandoff.acquisitionId != null && currentHandoff.acquisitionId !== this.establishedMasterAcquisitionId)) {
              return rewritten.manifest;
            }
            if (currentHandoff.acquisitionId == null && midRollResult.acquisitionId) {
              currentHandoff.acquisitionId = midRollResult.acquisitionId;
              currentHandoff.verifiedAcquisitionId = null;
            }
          currentHandoff.deliveryConfirmed = true;
          currentHandoff.deliveredAt = Date.now();
          // The independent timeline exception is valid for this initial
          // decoder handoff only. Subsequent refreshes must match the now
          // established clean timeline through the normal compatibility path.
          currentHandoff.independentInitialTimeline = false;
          } else {
            this.#setVerifiedHandoff({
              channel,
              epoch: requestEpoch,
              contextId: handoffContextId,
              primaryPlaylistKey: normalizePlaylistIdentity(url),
              cleanMediaUrl: midRollResult.cleanMediaUrl,
              cleanMaster: midRollResult.cleanMaster,
              masterUrl: midRollResult.masterUrl,
              profileId: midRollResult.profileId,
              acquisitionId: midRollResult.acquisitionId,
              expiresAt: Date.now() + 12_000,
              lastVerifiedMediaText: midRollResult.mediaText,
              lastVerifiedMediaAt: Date.now(),
              lastPrimarySequence: parsedPrimary.mediaSequence,
              lastCleanSequence: midRollResult.lastCleanSequence,
              sameSequenceRefreshes: 0,
              lastSequenceAdvanceAt: Date.now(),
              isPreRoll: midRollResult.isPreRoll,
              independentInitialTimeline: false,
              adaptiveSwap: Boolean(midRollResult.adaptiveSwap),
              adaptiveSwapDelivered: Boolean(midRollResult.adaptiveSwap),
              adaptiveDetail: midRollResult.adaptiveDetail || null,
              qualityDowngrade: Boolean(midRollResult.qualityDowngrade),
              configKey,
            deliveryConfirmed: true,
            deliveredAt: Date.now(),
            }, handoffContextId);
          }
          this.pendingVerifiedCleanMaster = null;
          this.#indexMasterRenditions(midRollResult.masterUrl, midRollResult.cleanMaster);
          if (midRollResult.acquisitionId) {
            this.channelMasterAcquired = true;
            this.establishedMasterAcquisitionId = midRollResult.acquisitionId;
            this.contaminatedAcquisitionId = null;
          }
          const newlyDowngradedByCleanHandoff = Boolean(midRollResult.qualityDowngrade && !this.status.isDowngradedQuality);
          if (newlyDowngradedByCleanHandoff) {
            this.downgradedQualitySince = Date.now();
            this.qualityRestoreAttemptsCount = 0;
            this.downgradePreferredQuality = String(cfg.preferredQuality || 'chunked').toLowerCase();
            this.qualityRestoreHandoff = null;
          }
          // The request arrived on an ad-marked primary playlist, but this
          // context is now receiving a verified ad-free media response. Keep
          // the aggregate ad episode alive until the primary itself confirms
          // a clean refresh, while clearing the context-local ad state so it
          // cannot keep unrelated players or recovery paths in an ad phase.
          if (handoffContextId) {
            this.mediaContexts.transitionState(handoffContextId, 'clean-handoff', 'verified-clean-media-delivered');
            this.mediaContexts.updateAdState(handoffContextId, {
              isAdActive: false,
              primaryAdActive: true,
              activeStage: 'stage-2-clean-master',
            });
            const deliveredContext = this.mediaContexts.getContext(handoffContextId);
            if (deliveredContext) deliveredContext.liveTimelineEstablished = true;
          }
          this.#updateStatus({
            activeStage: 'stage-2-clean-master',
            activeProfile: midRollResult.profileId ?? this.status.activeProfile,
            lastCleanMasterProfileId: midRollResult.profileId ?? this.status.lastCleanMasterProfileId,
            lastChannel: channel ?? this.status.lastChannel,
            isAdActive: true,
            hlsPlaylistsProcessed: this.status.hlsPlaylistsProcessed + 1,
            playlistsModifiedCount: this.status.playlistsModifiedCount + 1,
            midRollCleanMediaDeliveredCount: this.status.midRollCleanMediaDeliveredCount + 1,
            ...(midRollResult.isPreRoll
              ? { cleanMasterPreRollSwapsCount: this.status.cleanMasterPreRollSwapsCount + 1 }
              : {}),
            ...(midRollResult.adaptiveSwap
              ? { cleanMasterAdaptiveSwapsCount: this.status.cleanMasterAdaptiveSwapsCount + 1 }
              : {}),
            ...(newlyDowngradedByCleanHandoff
              ? { isDowngradedQuality: true, qualityRestoreState: 'waiting' }
              : {}),
            hasPlayableSegments: true,
            lastPlaylistError: false,
            playbackOutcome: 'clean-playlist-only',
          });
          this.logger.info('Stage2N', 'Clean media handoff delivered for active ad playlist', {
            channel,
            contextId: handoffContextId,
            transition: 'ad-detected -> clean-handoff',
            mediaState: handoffContextId ? this.mediaContexts.getContext(handoffContextId)?.stateMachine?.state || null : null,
            playerIds: handoffContextId ? [...(this.mediaContexts.getContext(handoffContextId)?.playerIds || [])] : [],
            cacheReuse: Boolean(midRollResult.cacheReuse),
            handoffWaitMs: Math.max(0, Date.now() - cleanHandoffWaitStartedAt),
            primarySequence: parsedPrimary.mediaSequence ?? null,
            cleanSequence: candidateParsed.mediaSequence ?? null,
            liveSegments: candidateParsed.segments.length,
            bufferAheadSeconds: this.#getBufferAheadSeconds(handoffContextId),
            decoder: (() => {
              const video = this.#findPrimaryVideo(false, handoffContextId);
              return video ? {
                paused: Boolean(video.paused),
                readyState: Number.isFinite(Number(video.readyState)) ? video.readyState : null,
                networkState: Number.isFinite(Number(video.networkState)) ? video.networkState : null,
                currentTime: Number.isFinite(Number(video.currentTime)) ? Number(video.currentTime) : null,
                decodedFrames: this.#getDecodedFrameCount(video),
              } : null;
            })(),
          });
          this.lastUnchangedManifest = {
            url,
            manifest,
            channel,
            epoch: requestEpoch,
            configKey,
            isAdActive: true,
            liveGen: adStartLiveGen,
            result: midRollResult.mediaText,
            at: Date.now(),
          };
          return midRollResult.mediaText;
        }
      }

      const playlistWasModified = rewritten.manifest !== manifest;
      if (
        rewritten.stats.liveSegmentsBefore > 0 &&
        this.firstLiveDuringAdAt === 0 &&
        this.adBreakStartedAt > 0
      ) {
        this.firstLiveDuringAdAt = Date.now();
        this.logger.debug('Engine', 'First live segments appeared during ad break', {
          channel,
          firstLiveAfterMs: this.firstLiveDuringAdAt - this.adBreakStartedAt,
          liveSegmentsBefore: rewritten.stats.liveSegmentsBefore,
          bufferAheadSeconds: this.#getBufferAheadSeconds(mediaCtx?.id || null),
        });
      }

      const stage = rewritten.adBlockingGap
        ? 'ad-blocking-gap'
        : rewritten.usedSafeFallback
        ? 'safe-fallback'
        : useMuteKeep
          ? 'passthrough'
          : cfg.strictMode
            ? 'stage-3-strict'
            : 'passthrough';

      const adClassified = rewritten.stats.adSegmentsBefore ?? 0;
      const adModified = rewritten.adBlockingGap
        ? (rewritten.stats.gapMarkedCount ?? 0)
        : rewritten.usedSafeFallback ? 0 : (rewritten.stats.strippedCount ?? 0);
      const remainingSegments = rewritten.stats.remainingSegments ?? 0;
      const playableSegments = Math.max(0, remainingSegments - (rewritten.stats.gapMarkedCount ?? 0));
      const isEmptyPlaylist = remainingSegments === 0;
      const stageChanged = this.status.activeStage !== stage;
      if (mediaCtx) {
        this.mediaContexts.updateAdState(mediaCtx.id, {
          primaryAdActive: true,
          activeStage: stage,
        });
      }

      this.#updateStatus({
        activeStage: stage,
        lastChannel: channel ?? this.status.lastChannel,
        isAdActive: true,
        activeProfile: null,
        adBreaksDetectedCount: this.status.adBreaksDetectedCount + (isNewAdBreak ? 1 : 0),
        hlsPlaylistsProcessed: this.status.hlsPlaylistsProcessed + 1,
        playlistsModifiedCount: this.status.playlistsModifiedCount + (playlistWasModified ? 1 : 0),
        adSegmentsClassifiedCount: this.status.adSegmentsClassifiedCount + adClassified,
        adSegmentsModifiedCount: this.status.adSegmentsModifiedCount + adModified,
        emptyPlaylistCount: this.status.emptyPlaylistCount + (isEmptyPlaylist ? 1 : 0),
        hasPlayableSegments: playableSegments > 0,
        lastPlaylistError: false,
        playbackOutcome: rewritten.adBlockingGap
          ? 'ad-blocking-gap'
          : rewritten.usedSafeFallback
          ? 'fallback-original'
          : isEmptyPlaylist
            ? 'unknown'
            : 'clean-playlist-only',
        safeFallbacksTriggered:
          this.status.safeFallbacksTriggered + (rewritten.usedSafeFallback ? 1 : 0),
      });

      this.lastUnchangedManifest = {
        url,
        manifest,
        channel,
        epoch: requestEpoch,
        configKey,
        isAdActive: !rewritten.usedSafeFallback || this.status.isAdActive,
        liveGen: adStartLiveGen,
        result: rewritten.manifest,
        at: Date.now(),
      };

      if (rewritten.adBlockingGap) {
        this.logger.warn('Engine', 'Known ad segments marked as HLS gaps because no compatible clean media was available', {
          channel,
          contextId: mediaCtx?.id || null,
          transition: `${mediaCtx?.stateMachine?.state || 'ad-detected'} -> safe-fallback`,
          reason: rewritten.fallbackReason,
          primaryMediaSequence: parsedPrimary.hasExplicitMediaSequence ? parsedPrimary.mediaSequence : null,
          primaryDiscontinuitySequence: parsedPrimary.hasExplicitDiscontinuitySequence ? parsedPrimary.discontinuitySequence : null,
          gapMarkedCount: rewritten.stats?.gapMarkedCount || 0,
          gapMarkedPartCount: rewritten.stats?.gapMarkedPartCount || 0,
          totalSegments: parsedPrimary.segments.length,
          playerIds: mediaCtx ? [...mediaCtx.playerIds] : [],
          bufferAheadSeconds: this.#getBufferAheadSeconds(mediaCtx?.id || null),
          decoder: (() => {
            const video = this.#findPrimaryVideo(false, mediaCtx?.id || null);
            return video ? {
              paused: Boolean(video.paused),
              readyState: Number.isFinite(Number(video.readyState)) ? video.readyState : null,
              networkState: Number.isFinite(Number(video.networkState)) ? video.networkState : null,
              currentTime: Number.isFinite(Number(video.currentTime)) ? Number(video.currentTime) : null,
              decodedFrames: this.#getDecodedFrameCount(video),
            } : null;
          })(),
        });
        this.logger.info('Engine', 'Ad-blocking-first fallback is active; current ad slots remain sequence-aligned and are marked as gaps', {
          channel,
          contextId: mediaCtx?.id || null,
          gapMarkedCount: rewritten.stats?.gapMarkedCount || 0,
          gapMarkedPartCount: rewritten.stats?.gapMarkedPartCount || 0,
          fallbackReason: rewritten.fallbackReason,
          playbackOutcome: 'controlled-interruption-until-clean-media-returns',
        });
      } else if (rewritten.usedSafeFallback) {
        if (hasActualAds && !useMuteKeep) {
          this.logger.warn('Engine', 'Ad-blocking gap fallback rejected; original playlist remains available because structural safety could not be proven', {
            channel,
            contextId: mediaCtx?.id || null,
            fallbackReason: rewritten.fallbackReason,
          });
        }
        const fbKey = `${channel || 'unknown'}:${rewritten.fallbackReason || 'unknown'}`;
        const fbNow = Date.now();
        const isRepeatFb =
          this.lastSafeFallbackWarn.key === fbKey &&
          fbNow - this.lastSafeFallbackWarn.at < SAFE_WARN_COOLDOWN_MS;
        if (!isRepeatFb) {
          this.lastSafeFallbackWarn = { key: fbKey, at: fbNow };
          this.logger.warn(
            'Engine',
            'Safe fallback activated to prevent empty or invalid playlist',
            {
              channel,
              reason: rewritten.fallbackReason,
              totalSegments: rewritten.stats.totalSegments,
            }
          );
        } else {
          this.logger.debug(
            'Engine',
            'Safe fallback remains active (original playlist preserved)',
            {
              channel,
              reason: rewritten.fallbackReason,
              totalSegments: rewritten.stats.totalSegments,
            }
          );
        }
      } else if (isEmptyPlaylist) {
        this.logger.warn(
          'Engine',
          'Empty media playlist after strict ad strip (0 playable segments)',
          {
            channel,
            totalSegments: rewritten.stats.totalSegments,
            strippedCount: rewritten.stats.strippedCount,
          }
        );
      }

      const withinSwitchWindow =
        !this.channelEntryRecovered &&
        this.channelSwitchedAt > 0 &&
        Date.now() - this.channelSwitchedAt <= 4000;

      if (
        stage === 'stage-3-strict' &&
        rewritten.stats.strippedCount > 0 &&
        (isNewAdBreak || withinSwitchWindow)
      ) {
        this.channelEntryRecovered = true;
        this.#triggerStrictEntryRecovery();
      }

      if (rewritten.usedSafeFallback && !rewritten.adBlockingGap) {
        this.logger.debug(
          'Engine',
          'Safe fallback active (original playlist preserved)',
          rewritten.stats
        );
      } else if (isNewAdBreak || stageChanged) {
        this.logger.info('Engine', `Ad break active (${stage})`, rewritten.stats);
      } else {
        this.logger.debug('Engine', `Rewrote playlist (${stage})`, rewritten.stats);
      }
      return rewritten.manifest;
    } catch (err) {
      if (signal?.aborted || err?.name === 'AbortError') {
        this.#bumpNetworkStats({ staleResultsDiscarded: 1 });
        return manifest;
      }
      this.#updateStatus({
        hlsProcessingErrors: this.status.hlsProcessingErrors + 1,
        lastPlaylistError: true,
      });
      this.logger.warn(
        'Engine',
        'Media playlist processing failed; passing through original playlist',
        {
          channel: this.currentChannel,
          error: err?.message ?? String(err),
        }
      );
      return manifest;
    }
  }

  async #fetchWithTimeout(
    url,
    init = {},
    timeoutMs = PROXY_TIMEOUT_MS,
    { retryOnTransient = false, deadline = null } = {}
  ) {
    const maxAttempts = retryOnTransient ? 2 : 1;
    let lastError = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const externalSignal = init?.signal ?? this.channelAbortController?.signal;
      if (externalSignal?.aborted) {
        this.#bumpNetworkStats({ internalRequestsAborted: 1 });
        const abortErr = new Error('Request aborted');
        abortErr.name = 'AbortError';
        throw abortErr;
      }

      const effectiveTimeoutMs = deadline ? Math.min(timeoutMs, deadline - Date.now()) : timeoutMs;
      if (effectiveTimeoutMs <= 25) {
        const abortErr = new Error('Request budget exhausted');
        abortErr.name = 'AbortError';
        throw abortErr;
      }

      const controller = new AbortController();
      let timedOut = false;
      let onExternalAbort = null;
      let signal = controller.signal;

      if (externalSignal) {
        if (typeof AbortSignal.any === 'function') {
          signal = AbortSignal.any([externalSignal, controller.signal]);
        } else {
          onExternalAbort = () => controller.abort(externalSignal.reason);
          externalSignal.addEventListener('abort', onExternalAbort, { once: true });
        }
      }

      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, effectiveTimeoutMs);

      this.#bumpNetworkStats({
        internalNetworkRequests: 1,
        internalRequestsActive: 1,
        ...(attempt > 1 ? { retryAttempts: 1 } : {}),
      });

      let keepControllerForBody = false;
      try {
        const res = await this.nativeFetch(url, {
          ...init,
          signal,
        });
        if (retryOnTransient && attempt < maxAttempts && res.status >= 500) {
          this.#bumpNetworkStats({ internalRequestsFailed: 1 });
          if (deadline && deadline - Date.now() <= 65) {
            return res;
          }
          await new Promise((r) => setTimeout(r, 40));
          continue;
        }
        this.#bumpNetworkStats({ internalRequestsSucceeded: 1 });
        return res;
      } catch (err) {
        lastError = err;
        const isAbort = err?.name === 'AbortError' || externalSignal?.aborted;
        if (timedOut && !externalSignal?.aborted) {
          this.#bumpNetworkStats({ internalRequestsTimedOut: 1 });
        } else if (isAbort) {
          this.#bumpNetworkStats({ internalRequestsAborted: 1 });
        } else {
          this.#bumpNetworkStats({ internalRequestsFailed: 1 });
        }

        if (retryOnTransient && attempt < maxAttempts && !isAbort && !timedOut && (!deadline || deadline - Date.now() > 65)) {
          await new Promise((resolve, reject) => {
            if (externalSignal?.aborted) {
              const abortErr = new Error('Request aborted');
              abortErr.name = 'AbortError';
              return reject(abortErr);
            }
            const delayTimer = setTimeout(() => {
              externalSignal?.removeEventListener('abort', onDelayAbort);
              resolve();
            }, 40);
            const onDelayAbort = () => {
              clearTimeout(delayTimer);
              const abortErr = new Error('Request aborted');
              abortErr.name = 'AbortError';
              reject(abortErr);
            };
            externalSignal?.addEventListener('abort', onDelayAbort, { once: true });
          });
          continue;
        }
        throw err;
      } finally {
        if (!keepControllerForBody) {
          clearTimeout(timer);
          if (externalSignal && onExternalAbort) {
            externalSignal.removeEventListener('abort', onExternalAbort);
          }
        }
        this.#bumpNetworkStats({ internalRequestsActive: -1 });
      }
    }

    throw lastError;
  }

  #requestViaGmOrFetch(url, headers, timeoutMs, signal) {
    if (signal?.aborted) {
      const abortErr = new Error('Request aborted');
      abortErr.name = 'AbortError';
      return Promise.reject(abortErr);
    }

    if (typeof GM_xmlhttpRequest === 'function') {
      return new Promise((resolve, reject) => {
        let req = null;
        let settled = false;
        const cleanup = () => signal?.removeEventListener?.('abort', onAbort);
        const finish = (callback, value) => {
          if (settled) return;
          settled = true;
          cleanup();
          callback(value);
        };
        const onAbort = () => {
          try { req?.abort?.(); } catch { /* Abort is best-effort; the promise still settles. */ }
          const error = new Error('Request aborted');
          error.name = 'AbortError';
          finish(reject, error);
        };
        try {
          req = GM_xmlhttpRequest({
            method: 'GET',
            url,
            headers,
            timeout: timeoutMs,
            onload: (response) => {
              if (response.status >= 200 && response.status < 300) {
                finish(resolve, response.responseText);
              } else {
                finish(reject, new Error(`HTTP ${response.status}`));
              }
            },
            ontimeout: () => finish(reject, new Error(`Timeout after ${timeoutMs}ms`)),
            onerror: () => finish(reject, new Error('Network error')),
            onabort: () => {
              const error = new Error('Request aborted');
              error.name = 'AbortError';
              finish(reject, error);
            },
          });
          if (!settled) {
            if (!settled) {
              if (signal?.aborted) onAbort();
              else signal?.addEventListener?.('abort', onAbort, { once: true });
            }
          }
        } catch (error) {
          finish(reject, error);
        }
      });
    }

    return this.#fetchWithTimeout(
      url,
      {
        method: 'GET',
        credentials: 'omit',
        headers,
        signal,
      },
      timeoutMs
    ).then((res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.text();
    });
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.globalState.transition('destroying', 'engine-destroy');
    this.channelEpoch += 1;
    this.mediaCapabilityGeneration += 1;
    this.cleanLiveGeneration += 1;
    this.primarySequenceWatermarks.clear();
    this.unsubscribeConfig?.();
    this.unsubscribeConfig = null;
    this.pendingVerifiedCleanMaster = null;
    this.verifiedCleanMediaHandoff = null;
    this.cleanMediaPreparationInFlight = null;
    this.verifiedCleanMediaHandoffsByContext.clear();
    this.cleanMediaPreparationsByContext.clear();
    this.lastCleanMasterReacquireAtByContext.clear();
    this.qualityRestoreByContext.clear();
    for (const timer of this.postAdRecoveryTimersByContext.values()) {
      clearInterval(timer);
    }
    this.postAdRecoveryTimersByContext.clear();
    this.postAdRecoveryMetaByContext.clear();
    this.postAdRecoveryGenerationByContext.clear();
    this.mediaCapabilityInFlight.clear();
    this.mediaCapabilityCache.clear();
    this.statusListeners.clear();
    this.acquisitionManager.clear();
    this.playbackManager.clear();
    this.recoveryManager.clear();
    this.recoveryTokens.clear();
    this.recoveryContextKeysByMediaContext.clear();
    this.mediaContexts.clear('runtime-teardown');
    this.mediaUrlContexts.clear();
    this.mediaMasterContexts.clear();
    this.workerRegistry.clear('runtime-teardown');
    this.playerRegistry.clear();
    this.#clearHoldTimer();
    this.#syncStallGuard(false);
    this.#stopPostAdRecovery('cancelled');
    this.#clearPostAdStabilityMonitor();
    for (const monitor of [...this.postAdStabilityMonitors.values()]) {
      this.#clearPostAdStabilityMonitor(monitor.contextId);
    }
    this.#detachStallVideoListeners();
    this.#uninstallPauseDiagnostics();
    try {
      this.channelAbortController?.abort();
    } catch {
      // Ignore abort errors
    }
    this.globalState.transition('destroyed', 'engine-destroy-complete');
  }
}
