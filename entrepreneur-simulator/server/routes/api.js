const sceneService = require('../services/sceneService');
const chatService = require('../services/chatService');
const dbService = require('../services/dbService');
const whiteboardService = require('../services/whiteboardService');
const plannerAssistantService = require('../services/plannerAssistantService');
const secretaryService = require('../services/secretaryService');
const documentContextService = require('../services/documentContextService');
const { DEFAULT_USER_ID } = require('../config/currentUser');
const { parseJsonObject, sendApiError } = require('../utils/aiResponse');
const crypto = require('crypto');

const normalizeForHash = (v) => {
  if (v === undefined || v === null) return '';
  if (Array.isArray(v)) return v.map(normalizeForHash);
  if (typeof v === 'object') {
    const keys = Object.keys(v).sort();
    const out = {};
    keys.forEach((k) => {
      out[k] = normalizeForHash(v[k]);
    });
    return out;
  }
  return String(v).trim().replace(/\s+/g, ' ');
};

const sha256 = (obj) => {
  const normalized = normalizeForHash(obj);
  return crypto.createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
};

const IMAGE_MIME_ALIASES = new Map([
  ['image/jpeg', 'image/jpeg'],
  ['image/jpg', 'image/jpeg'],
  ['image/png', 'image/png'],
  ['image/gif', 'image/gif'],
  ['image/webp', 'image/webp'],
]);

const IMAGE_EXTENSION_BY_MIME = new Map([
  ['image/gif', 'gif'],
  ['image/jpeg', 'jpg'],
  ['image/png', 'png'],
  ['image/webp', 'webp'],
]);

const IMAGE_MIME_BY_EXTENSION = new Map(
  [...IMAGE_EXTENSION_BY_MIME.entries()].map(([mimeType, extension]) => [extension, mimeType]),
);

const MANAGED_IMAGE_OBJECT_PREFIX = 'mindmap-images/sha256/';
const MANAGED_IMAGE_RESOURCE_NAME = /^([a-f0-9]{64})\.(gif|jpg|png|webp)$/;
const MANAGED_IMAGE_MAX_BYTES = 15 * 1024 * 1024;
const MANAGED_IMAGE_MAX_DIMENSION = 32_768;
const MANAGED_IMAGE_MAX_PIXELS = 40_000_000;

const sendWhiteboardRouteError = (reply, request, error) => {
  const statusCode = Number(error?.statusCode);
  const safeStatus = Number.isInteger(statusCode) && statusCode >= 400 && statusCode <= 599
    ? statusCode
    : 500;
  if (safeStatus >= 500) {
    request.log.error({ event: 'whiteboard_request_failed', code: error?.code || 'UNKNOWN' }, 'Whiteboard request failed');
  }
  const isKnown = error instanceof whiteboardService.WhiteboardError;
  return reply.code(safeStatus).send({
    error: isKnown ? error.message : '白板操作失败',
    code: isKnown ? error.code : 'WHITEBOARD_REQUEST_FAILED',
    ...(isKnown && error.details && typeof error.details === 'object' ? error.details : {}),
  });
};

const normalizeMimeType = (value) => {
  const mimeType = String(value || '').split(';', 1)[0].trim().toLowerCase();
  return mimeType || 'application/octet-stream';
};

const sanitizeUploadFileName = (value) => {
  const pathless = String(value || '')
    .normalize('NFKC')
    .replace(/\\/g, '/')
    .split('/')
    .pop() || '';
  const sanitized = pathless
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[<>:"/\\|?*]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .replace(/[. ]+$/g, '')
    .slice(0, 180);
  return sanitized || 'file';
};

const hasPrefix = (buffer, bytes) => (
  buffer.length >= bytes.length && bytes.every((byte, index) => buffer[index] === byte)
);

const validRasterSize = (width, height) => (
  Number.isSafeInteger(width)
  && Number.isSafeInteger(height)
  && width > 0
  && height > 0
  && width <= MANAGED_IMAGE_MAX_DIMENSION
  && height <= MANAGED_IMAGE_MAX_DIMENSION
  && width * height <= MANAGED_IMAGE_MAX_PIXELS
);

const PNG_CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < table.length; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) ? (0xedb88320 ^ (value >>> 1)) : (value >>> 1);
    }
    table[index] = value >>> 0;
  }
  return table;
})();

const pngCrc32 = (buffer, start, end) => {
  let crc = 0xffffffff;
  for (let index = start; index < end; index += 1) {
    crc = PNG_CRC_TABLE[(crc ^ buffer[index]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
};

const pngHasValidStructure = (buffer) => {
  if (
    buffer.length < 45
    || !hasPrefix(buffer, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  ) return false;

  let offset = 8;
  let sawHeader = false;
  let sawPalette = false;
  let sawImageData = false;
  let imageDataEnded = false;
  let imageDataBytes = 0;
  let colorType;
  let canvasWidth;
  let canvasHeight;
  let declaredAnimationFrames = null;
  let animationFrameCount = 0;
  let animationFramePixels = 0;
  let nextAnimationSequence = 0;
  let currentAnimationFrameHasData = false;

  while (offset < buffer.length) {
    if (offset + 12 > buffer.length) return false;
    const chunkLength = buffer.readUInt32BE(offset);
    const typeStart = offset + 4;
    const dataStart = offset + 8;
    const dataEnd = dataStart + chunkLength;
    const chunkEnd = dataEnd + 4;
    if (chunkEnd > buffer.length) return false;

    const chunkType = buffer.subarray(typeStart, dataStart).toString('ascii');
    if (!/^[A-Za-z]{4}$/.test(chunkType)) return false;
    if (pngCrc32(buffer, typeStart, dataEnd) !== buffer.readUInt32BE(dataEnd)) return false;

    if (!sawHeader && chunkType !== 'IHDR') return false;
    if (sawImageData && chunkType !== 'IDAT') imageDataEnded = true;

    if (chunkType === 'IHDR') {
      if (sawHeader || offset !== 8 || chunkLength !== 13) return false;
      const width = buffer.readUInt32BE(dataStart);
      const height = buffer.readUInt32BE(dataStart + 4);
      const bitDepth = buffer[dataStart + 8];
      colorType = buffer[dataStart + 9];
      const allowedBitDepths = {
        0: [1, 2, 4, 8, 16],
        2: [8, 16],
        3: [1, 2, 4, 8],
        4: [8, 16],
        6: [8, 16],
      };
      if (
        !validRasterSize(width, height)
        || !allowedBitDepths[colorType]?.includes(bitDepth)
        || buffer[dataStart + 10] !== 0
        || buffer[dataStart + 11] !== 0
        || ![0, 1].includes(buffer[dataStart + 12])
      ) return false;
      canvasWidth = width;
      canvasHeight = height;
      sawHeader = true;
    } else if (chunkType === 'PLTE') {
      if (
        !sawHeader
        || sawPalette
        || sawImageData
        || [0, 4].includes(colorType)
        || chunkLength === 0
        || chunkLength > 768
        || chunkLength % 3 !== 0
      ) return false;
      sawPalette = true;
    } else if (chunkType === 'acTL') {
      if (declaredAnimationFrames !== null || sawImageData || chunkLength !== 8) return false;
      declaredAnimationFrames = buffer.readUInt32BE(dataStart);
      if (declaredAnimationFrames === 0) return false;
    } else if (chunkType === 'fcTL') {
      if (
        declaredAnimationFrames === null
        || chunkLength !== 26
        || buffer.readUInt32BE(dataStart) !== nextAnimationSequence
        || (animationFrameCount > 0 && !currentAnimationFrameHasData)
      ) return false;
      const frameWidth = buffer.readUInt32BE(dataStart + 4);
      const frameHeight = buffer.readUInt32BE(dataStart + 8);
      const frameX = buffer.readUInt32BE(dataStart + 12);
      const frameY = buffer.readUInt32BE(dataStart + 16);
      if (
        !validRasterSize(frameWidth, frameHeight)
        || frameX + frameWidth > canvasWidth
        || frameY + frameHeight > canvasHeight
        || buffer[dataStart + 24] > 2
        || buffer[dataStart + 25] > 1
      ) return false;
      animationFramePixels += frameWidth * frameHeight;
      if (animationFramePixels > MANAGED_IMAGE_MAX_PIXELS) return false;
      animationFrameCount += 1;
      nextAnimationSequence += 1;
      currentAnimationFrameHasData = false;
    } else if (chunkType === 'fdAT') {
      if (
        declaredAnimationFrames === null
        || !sawImageData
        || animationFrameCount === 0
        || chunkLength <= 4
        || buffer.readUInt32BE(dataStart) !== nextAnimationSequence
      ) return false;
      nextAnimationSequence += 1;
      currentAnimationFrameHasData = true;
    } else if (chunkType === 'IDAT') {
      if (!sawHeader || imageDataEnded || (colorType === 3 && !sawPalette)) return false;
      sawImageData = true;
      imageDataBytes += chunkLength;
      if (animationFrameCount > 0) currentAnimationFrameHasData = true;
    } else if (chunkType === 'IEND') {
      return (
        sawHeader
        && sawImageData
        && imageDataBytes > 0
        && chunkLength === 0
        && chunkEnd === buffer.length
        && (
          declaredAnimationFrames === null
          || (
            animationFrameCount === declaredAnimationFrames
            && currentAnimationFrameHasData
          )
        )
      );
    } else if (chunkType[0] === chunkType[0].toUpperCase()) {
      // PNG reserves uppercase-leading chunk types for critical chunks. There
      // are no other critical chunk types in the current specification.
      return false;
    }

    offset = chunkEnd;
  }
  return false;
};

const JPEG_START_OF_FRAME_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7,
  0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

const jpegHasValidStructure = (buffer) => {
  if (buffer.length < 14 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return false;
  let offset = 2;
  let sawFrame = false;
  let sawScan = false;

  while (offset < buffer.length) {
    if (buffer[offset] !== 0xff) return false;
    while (offset < buffer.length && buffer[offset] === 0xff) offset += 1;
    if (offset >= buffer.length) return false;
    const marker = buffer[offset];
    offset += 1;

    if (marker === 0xd9) return sawFrame && sawScan && offset === buffer.length;
    if (marker === 0x00 || marker === 0xd8 || marker === 0x01) return false;
    if (marker >= 0xd0 && marker <= 0xd7) return false;
    if (offset + 2 > buffer.length) return false;

    const segmentLength = buffer.readUInt16BE(offset);
    if (segmentLength < 2 || offset + segmentLength > buffer.length) return false;

    if (JPEG_START_OF_FRAME_MARKERS.has(marker)) {
      if (segmentLength < 11) return false;
      const componentCount = buffer[offset + 7];
      if (
        componentCount === 0
        || segmentLength !== 8 + (3 * componentCount)
        || !validRasterSize(
          buffer.readUInt16BE(offset + 5),
          buffer.readUInt16BE(offset + 3),
        )
      ) return false;
      sawFrame = true;
    }

    if (marker !== 0xda) {
      offset += segmentLength;
      continue;
    }

    const scanComponentCount = buffer[offset + 2];
    if (!sawFrame || scanComponentCount === 0 || segmentLength !== 6 + (2 * scanComponentCount)) {
      return false;
    }
    sawScan = true;
    offset += segmentLength;

    // Entropy-coded scan data uses 0xff00 byte stuffing and permits restart
    // markers. Any other marker resumes the outer segment parser.
    let foundNextMarker = false;
    while (offset < buffer.length) {
      if (buffer[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      const markerStart = offset;
      while (offset < buffer.length && buffer[offset] === 0xff) offset += 1;
      if (offset >= buffer.length) return false;
      const entropyMarker = buffer[offset];
      if (entropyMarker === 0x00 || (entropyMarker >= 0xd0 && entropyMarker <= 0xd7)) {
        offset += 1;
        continue;
      }
      offset = markerStart;
      foundNextMarker = true;
      break;
    }
    if (!foundNextMarker) return false;
  }
  return false;
};

const skipGifSubBlocks = (buffer, initialOffset) => {
  let offset = initialOffset;
  let dataBytes = 0;
  while (offset < buffer.length) {
    const blockLength = buffer[offset];
    offset += 1;
    if (blockLength === 0) return { offset, dataBytes };
    if (offset + blockLength > buffer.length) return null;
    dataBytes += blockLength;
    offset += blockLength;
  }
  return null;
};

const gifHasValidStructure = (buffer) => {
  if (buffer.length < 14) return false;
  const header = buffer.subarray(0, 6).toString('ascii');
  if (header !== 'GIF87a' && header !== 'GIF89a') return false;
  const canvasWidth = buffer.readUInt16LE(6);
  const canvasHeight = buffer.readUInt16LE(8);
  if (!validRasterSize(canvasWidth, canvasHeight)) return false;

  const logicalScreenPacked = buffer[10];
  let offset = 13;
  if ((logicalScreenPacked & 0x80) !== 0) {
    offset += 3 * (2 ** ((logicalScreenPacked & 0x07) + 1));
    if (offset > buffer.length) return false;
  }

  let imageCount = 0;
  let totalFramePixels = 0;
  while (offset < buffer.length) {
    const marker = buffer[offset];
    offset += 1;
    if (marker === 0x3b) return imageCount > 0 && offset === buffer.length;

    if (marker === 0x21) {
      if (offset >= buffer.length) return false;
      offset += 1; // Extension label.
      const extension = skipGifSubBlocks(buffer, offset);
      if (!extension) return false;
      offset = extension.offset;
      continue;
    }

    if (marker !== 0x2c || offset + 9 > buffer.length) return false;
    const left = buffer.readUInt16LE(offset);
    const top = buffer.readUInt16LE(offset + 2);
    const width = buffer.readUInt16LE(offset + 4);
    const height = buffer.readUInt16LE(offset + 6);
    const imagePacked = buffer[offset + 8];
    offset += 9;
    if (
      !validRasterSize(width, height)
      || left + width > canvasWidth
      || top + height > canvasHeight
    ) return false;

    totalFramePixels += width * height;
    if (totalFramePixels > MANAGED_IMAGE_MAX_PIXELS) return false;
    if ((imagePacked & 0x80) !== 0) {
      offset += 3 * (2 ** ((imagePacked & 0x07) + 1));
      if (offset > buffer.length) return false;
    }
    if (offset >= buffer.length || buffer[offset] < 2 || buffer[offset] > 8) return false;
    offset += 1; // LZW minimum code size.
    const imageData = skipGifSubBlocks(buffer, offset);
    if (!imageData || imageData.dataBytes === 0) return false;
    offset = imageData.offset;
    imageCount += 1;
  }
  return false;
};

const parseWebPBitstream = (buffer, fourCC, dataStart, chunkLength) => {
  if (fourCC === 'VP8L') {
    if (chunkLength < 5 || buffer[dataStart] !== 0x2f || (buffer[dataStart + 4] & 0xe0) !== 0) {
      return null;
    }
    return {
      width: 1 + buffer[dataStart + 1] + ((buffer[dataStart + 2] & 0x3f) << 8),
      height: 1 + (buffer[dataStart + 2] >> 6)
        + (buffer[dataStart + 3] << 2)
        + ((buffer[dataStart + 4] & 0x0f) << 10),
    };
  }
  if (
    fourCC === 'VP8 '
    && chunkLength >= 10
    && (buffer[dataStart] & 0x01) === 0
    && buffer[dataStart + 3] === 0x9d
    && buffer[dataStart + 4] === 0x01
    && buffer[dataStart + 5] === 0x2a
  ) {
    return {
      width: buffer.readUInt16LE(dataStart + 6) & 0x3fff,
      height: buffer.readUInt16LE(dataStart + 8) & 0x3fff,
    };
  }
  return null;
};

const parseWebPChunkRange = (buffer, start, end) => {
  let offset = start;
  const chunks = [];
  while (offset < end) {
    if (offset + 8 > end) return null;
    const fourCC = buffer.subarray(offset, offset + 4).toString('ascii');
    const chunkLength = buffer.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    const dataEnd = dataStart + chunkLength;
    const chunkEnd = dataEnd + (chunkLength & 1);
    if (!/^[\x20-\x7e]{4}$/.test(fourCC) || chunkEnd > end) return null;
    chunks.push({ fourCC, chunkLength, dataStart, dataEnd });
    offset = chunkEnd;
  }
  return offset === end ? chunks : null;
};

const webpHasValidStructure = (buffer) => {
  if (
    buffer.length < 20
    || buffer.subarray(0, 4).toString('ascii') !== 'RIFF'
    || buffer.readUInt32LE(4) !== buffer.length - 8
    || buffer.subarray(8, 12).toString('ascii') !== 'WEBP'
  ) return false;

  const chunks = parseWebPChunkRange(buffer, 12, buffer.length);
  if (!chunks || chunks.length === 0) return false;
  let canvas = null;
  let extendedFlags = 0;
  let topLevelBitstream = null;
  let animationFrames = 0;
  let totalFramePixels = 0;

  for (let index = 0; index < chunks.length; index += 1) {
    const chunk = chunks[index];
    if (chunk.fourCC === 'VP8X') {
      if (canvas || index !== 0 || chunk.chunkLength !== 10) return false;
      extendedFlags = buffer[chunk.dataStart];
      if (
        (extendedFlags & 0xc1) !== 0
        || buffer[chunk.dataStart + 1] !== 0
        || buffer[chunk.dataStart + 2] !== 0
        || buffer[chunk.dataStart + 3] !== 0
      ) return false;
      canvas = {
        width: buffer.readUIntLE(chunk.dataStart + 4, 3) + 1,
        height: buffer.readUIntLE(chunk.dataStart + 7, 3) + 1,
      };
      if (!validRasterSize(canvas.width, canvas.height)) return false;
      continue;
    }

    const dimensions = parseWebPBitstream(
      buffer,
      chunk.fourCC,
      chunk.dataStart,
      chunk.chunkLength,
    );
    if (dimensions) {
      if (topLevelBitstream || !validRasterSize(dimensions.width, dimensions.height)) return false;
      topLevelBitstream = dimensions;
      continue;
    }

    if (chunk.fourCC !== 'ANMF') continue;
    if (!canvas || chunk.chunkLength < 24) return false;
    const frameX = 2 * buffer.readUIntLE(chunk.dataStart, 3);
    const frameY = 2 * buffer.readUIntLE(chunk.dataStart + 3, 3);
    const frameWidth = buffer.readUIntLE(chunk.dataStart + 6, 3) + 1;
    const frameHeight = buffer.readUIntLE(chunk.dataStart + 9, 3) + 1;
    if (
      !validRasterSize(frameWidth, frameHeight)
      || frameX + frameWidth > canvas.width
      || frameY + frameHeight > canvas.height
    ) return false;

    const frameChunks = parseWebPChunkRange(buffer, chunk.dataStart + 16, chunk.dataEnd);
    if (!frameChunks) return false;
    const frameBitstreams = frameChunks
      .map((frameChunk) => parseWebPBitstream(
        buffer,
        frameChunk.fourCC,
        frameChunk.dataStart,
        frameChunk.chunkLength,
      ))
      .filter(Boolean);
    if (
      frameBitstreams.length !== 1
      || frameBitstreams[0].width !== frameWidth
      || frameBitstreams[0].height !== frameHeight
    ) return false;
    totalFramePixels += frameWidth * frameHeight;
    if (totalFramePixels > MANAGED_IMAGE_MAX_PIXELS) return false;
    animationFrames += 1;
  }

  if (canvas) {
    const animated = (extendedFlags & 0x02) !== 0;
    if (animated) return animationFrames > 0 && !topLevelBitstream;
    return (
      animationFrames === 0
      && Boolean(topLevelBitstream)
      && topLevelBitstream.width === canvas.width
      && topLevelBitstream.height === canvas.height
    );
  }
  return Boolean(topLevelBitstream) && animationFrames === 0;
};

const detectRasterMimeType = (buffer) => {
  if (pngHasValidStructure(buffer)) return 'image/png';
  if (jpegHasValidStructure(buffer)) return 'image/jpeg';
  if (gifHasValidStructure(buffer)) return 'image/gif';
  if (
    buffer.length >= 12
    && buffer.subarray(0, 4).toString('ascii') === 'RIFF'
    && webpHasValidStructure(buffer)
  ) {
    return 'image/webp';
  }
  return null;
};

const MULTIPART_LIMIT_ERROR_CODES = new Set([
  'FST_REQ_FILE_TOO_LARGE',
  'FST_FILES_LIMIT',
  'FST_FIELDS_LIMIT',
  'FST_PARTS_LIMIT',
]);

const expectedRevisionFromRequest = (request) => {
  const body = request.body || {};
  if (Object.prototype.hasOwnProperty.call(body, 'expected_revision')) return body.expected_revision;
  if (Object.prototype.hasOwnProperty.call(body, 'expectedRevision')) return body.expectedRevision;

  const rawHeader = request.headers?.['if-match'];
  if (rawHeader === undefined || rawHeader === null || rawHeader === '') return undefined;
  const normalized = String(rawHeader).trim().replace(/^W\//i, '').replace(/^"|"$/g, '');
  return /^\d+$/.test(normalized) ? Number(normalized) : normalized;
};

const parsePrivateInfoObject = (privateInfo) => {
  if (!privateInfo) return {};
  if (privateInfo && typeof privateInfo === 'object') return privateInfo;
  if (typeof privateInfo !== 'string') return {};
  const raw = privateInfo.trim();
  if (!raw) return {};
  try {
    const obj = JSON.parse(raw);
    return obj && typeof obj === 'object' ? obj : {};
  } catch {
    return {};
  }
};

const normalizeStringList = (arr) => {
  if (!Array.isArray(arr)) return [];
  return arr
    .map((x) => (x === undefined || x === null ? '' : String(x).trim()))
    .filter(Boolean);
};

const parsePrivateInfoToAnalysis = (privateInfo) => {
  const empty = {
    layer_1_core: { personality_traits: '', core_values: '', cognitive_mode: '', emotional_energy: '' },
    layer_2_drive: { motivation_system: '', skills_capabilities: '', resource_network: '' },
    layer_3_surface: { behavior_habits: '', life_trajectory: '', current_status_path: '' },
    strategy_layer: {
      relation_positioning: '',
      relation_priority: '',
      relation_stage: '',
      short_term_goal_30d: '',
      mid_term_goal_90d: '',
      expected_rhythm: '',
      channel_preference: '',
      contact_frequency: '',
      preferred_topics: '',
      taboo_topics: '',
      weekly_time_budget_hours: '',
      money_budget_monthly: '',
      boundaries_red_lines: '',
      strategy_status: '',
      strategy_confidence: '',
      weekly_action_plan: '',
      expected_feedback_signals: '',
      weekly_review_result: '',
      deviation_reason: '',
      next_week_adjustment: '',
      invested_time_hours_month: '',
      invested_money_month: '',
      gained_value_score: '',
      strategy_roi_score: '',
      system_recommendation: '',
      updated_at: '',
    },
    behavioral_archive: {
      life_patterns: '',
      consumption_traits: '',
      language_signals: '',
      key_events: '',
      observation_points: [],
    },
    emotional_decoder: {
      charging_guide: '',
      mine_avoidance: '',
      conflict_first_aid: '',
      updated_at: '',
    },
    verification_checklists: {},
  };

  if (!privateInfo || typeof privateInfo !== 'string') return empty;
  const raw = privateInfo.trim();
  if (!raw) return empty;

  try {
    const obj = JSON.parse(raw);
    if (obj && typeof obj === 'object') {
      return {
        layer_1_core: { ...empty.layer_1_core, ...(obj.layer_1_core || {}) },
        layer_2_drive: { ...empty.layer_2_drive, ...(obj.layer_2_drive || {}) },
        layer_3_surface: { ...empty.layer_3_surface, ...(obj.layer_3_surface || {}) },
        strategy_layer: { ...empty.strategy_layer, ...(obj.strategy_layer || {}) },
        behavioral_archive: {
          ...empty.behavioral_archive,
          ...(obj.behavioral_archive || {}),
          observation_points: normalizeStringList(obj?.behavioral_archive?.observation_points || obj?.observation_points || []),
        },
        emotional_decoder: { ...empty.emotional_decoder, ...(obj.emotional_decoder || {}) },
        verification_checklists: obj.verification_checklists && typeof obj.verification_checklists === 'object' ? obj.verification_checklists : {},
      };
    }
  } catch {}

  return {
    ...empty,
    layer_3_surface: { ...empty.layer_3_surface, current_status_path: raw },
  };
};

const summarizeStrategyLayer = (privateInfo) => {
  const info = parsePrivateInfoObject(privateInfo);
  const s = info?.strategy_layer && typeof info.strategy_layer === 'object' ? info.strategy_layer : {};
  return {
    relation_positioning: String(s.relation_positioning || '').trim(),
    relation_priority: String(s.relation_priority || '').trim(),
    relation_stage: String(s.relation_stage || '').trim(),
    short_term_goal_30d: String(s.short_term_goal_30d || '').trim(),
    mid_term_goal_90d: String(s.mid_term_goal_90d || '').trim(),
    expected_rhythm: String(s.expected_rhythm || '').trim(),
    channel_preference: String(s.channel_preference || '').trim(),
    contact_frequency: String(s.contact_frequency || '').trim(),
    preferred_topics: String(s.preferred_topics || '').trim(),
    taboo_topics: String(s.taboo_topics || '').trim(),
    weekly_time_budget_hours: String(s.weekly_time_budget_hours || '').trim(),
    money_budget_monthly: String(s.money_budget_monthly || '').trim(),
    boundaries_red_lines: String(s.boundaries_red_lines || '').trim(),
    strategy_status: String(s.strategy_status || '').trim(),
    strategy_confidence: String(s.strategy_confidence || '').trim(),
    weekly_action_plan: String(s.weekly_action_plan || '').trim(),
    expected_feedback_signals: String(s.expected_feedback_signals || '').trim(),
    weekly_review_result: String(s.weekly_review_result || '').trim(),
    deviation_reason: String(s.deviation_reason || '').trim(),
    next_week_adjustment: String(s.next_week_adjustment || '').trim(),
    invested_time_hours_month: String(s.invested_time_hours_month || '').trim(),
    invested_money_month: String(s.invested_money_month || '').trim(),
    gained_value_score: String(s.gained_value_score || '').trim(),
    strategy_roi_score: String(s.strategy_roi_score || '').trim(),
    system_recommendation: String(s.system_recommendation || '').trim(),
    updated_at: String(s.updated_at || '').trim(),
  };
};

const SCENARIO_CARD_PREFIX = 'SCENARIO_CARD_JSON:';

const buildScenarioCardContent = (card) => {
  const payload = {
    title: String(card?.title || ''),
    category: String(card?.category || 'work'),
    scenario: String(card?.scenario || ''),
    predicted_reaction: String(card?.predicted_reaction || ''),
    strategy: String(card?.strategy || ''),
    verdict: card?.verdict === 'accept' ? 'accept' : (card?.verdict === 'reject' ? 'reject' : 'pending'),
    updated_at: new Date().toISOString(),
  };
  return [
    '# 场景预演卡片',
    '',
    `${SCENARIO_CARD_PREFIX}${JSON.stringify(payload)}`,
    '',
    `## 标题`,
    payload.title || '未命名场景',
    '',
    `## 场景`,
    payload.scenario || '无',
    '',
    `## AI 预测反应`,
    payload.predicted_reaction || '无',
    '',
    `## AI 建议对策`,
    payload.strategy || '无',
  ].join('\n');
};

const parseScenarioCardFromSOP = (sop) => {
  const text = typeof sop?.content === 'string' ? sop.content : '';
  const line = text.split('\n').find((l) => l.startsWith(SCENARIO_CARD_PREFIX));
  if (!line) return null;
  const raw = line.slice(SCENARIO_CARD_PREFIX.length).trim();
  try {
    const card = JSON.parse(raw);
    if (!card || typeof card !== 'object') return null;
    const normalizedCategory = String(card.category || '').trim();
    return {
      sop_id: sop.id,
      sop_title: sop.title,
      title: String(card.title || sop.title || '未命名场景'),
      scenario: String(card.scenario || ''),
      predicted_reaction: String(card.predicted_reaction || ''),
      strategy: String(card.strategy || ''),
      category: normalizedCategory || '未分类',
      verdict: String(card.verdict || 'pending'),
      updated_at: card.updated_at || sop.updated_at || sop.created_at || null,
    };
  } catch {
    return null;
  }
};

const createId = () => {
  if (crypto.randomUUID) return crypto.randomUUID();
  return `${Date.now()}_${Math.random().toString(16).slice(2)}`;
};

const getAdvisorWorkspace = (privateObj) => {
  const advisor = privateObj?.advisor_workspace;
  if (!advisor || typeof advisor !== 'object') return { threads: [], active_thread_id: null };
  const threads = Array.isArray(advisor.threads) ? advisor.threads : [];
  return {
    threads: threads.map((t) => ({
      id: String(t?.id || createId()),
      title: String(t?.title || '未命名会话'),
      updated_at: t?.updated_at || new Date().toISOString(),
      created_at: t?.created_at || new Date().toISOString(),
      messages: Array.isArray(t?.messages) ? t.messages.map((m) => ({
        id: String(m?.id || createId()),
        role: m?.role === 'assistant' ? 'assistant' : 'user',
        content: String(m?.content || ''),
        created_at: m?.created_at || new Date().toISOString(),
        applied: !!m?.applied,
      })) : [],
    })),
    active_thread_id: advisor.active_thread_id || null,
  };
};

const withAdvisorWorkspace = (privateObj, workspace) => ({
  ...(privateObj || {}),
  advisor_workspace: {
    threads: Array.isArray(workspace?.threads) ? workspace.threads : [],
    active_thread_id: workspace?.active_thread_id || null,
  },
});

function summarizeMindMapContent(content) {
  const text = typeof content === 'string' ? content : '';
  const hasFence = text.includes('```mindmap');
  const hasDiv = text.includes('data-type="mind-map"') || text.includes("data-type='mind-map'");
  const idx = hasFence ? text.indexOf('```mindmap') : (hasDiv ? text.indexOf('data-type') : -1);
  const snippet = idx >= 0
    ? text.slice(Math.max(0, idx - 60), Math.min(text.length, idx + 240))
    : '';
  return {
    len: text.length,
    hasFence,
    hasDiv,
    snippet,
  };
}

async function routes(fastify, options) {
  
  // Scene Generation
  fastify.post('/scene/create', async (request, reply) => {
    try {
      const { user_id, goal } = request.body;
      const userProfile = {
        level: "Lv.12",
        strengths: ["Initial Approach"],
        weaknesses: ["High-Stakes Negotiation"]
      };
      
      const scene = await sceneService.generateScene(userProfile, goal);
      return scene;
    } catch (err) {
      request.log.error(err);
      reply.code(500).send({ error: 'Failed to generate scene' });
    }
  });

  // Scene Interaction (Chat) - Usually handled via WebSocket, but here's an API fallback
  fastify.post('/scene/chat', async (request, reply) => {
    try {
      const { scene_id, user_input, conversation_history, npc_profile, context, emotion_state } = request.body;
      const response = await sceneService.processInteraction({ scene_id, user_input, conversation_history, npc_profile, context, emotion_state });
      return response;
    } catch (err) {
      request.log.error(err);
      reply.code(500).send({ error: 'Interaction failed' });
    }
  });

  // Scene Completion & Feedback
  fastify.post('/scene/analyze', async (request, reply) => {
    try {
      const sceneData = request.body;
      const analysis = await sceneService.analyzeScene(sceneData);
      return analysis;
    } catch (err) {
      request.log.error(err);
      reply.code(500).send({ error: 'Scene analysis failed' });
    }
  });

  fastify.post('/scene/complete', async (request, reply) => {
    try {
      const { scene_id, conversation_log, final_result } = request.body;
      const feedback = await sceneService.assessConversation(conversation_log, final_result);
      
      // Save to DB
      await dbService.saveScene({
        ...request.body,
        ai_feedback: feedback
      });
      
      return { feedback };
    } catch (err) {
      request.log.error(err);
      reply.code(500).send({ error: 'Completion failed' });
    }
  });

  // Get User History
  fastify.get('/history/:userId', async (request, reply) => {
    const { userId } = request.params;
    const { limit } = request.query;
    const history = await dbService.getRecentScenes(userId, limit ? parseInt(limit) : 20);
    return history;
  });

  // SOP Management
  fastify.get('/sop/:userId', async (request, reply) => {
    const { userId } = request.params;
    const domain = String(request.query?.domain || '').trim();
    const researchType = String(request.query?.researchType || request.query?.research_type || '').trim();
    const sops = await dbService.getSOPs(userId, {
      domain: domain || undefined,
      researchType: researchType || undefined,
    });

    try {
      const mindmapCount = (sops || []).filter((s) => summarizeMindMapContent(s.content).hasFence || summarizeMindMapContent(s.content).hasDiv).length;
      request.log.info({ userId, domain, researchType, count: (sops || []).length, mindmapCount }, 'Fetched SOPs');
    } catch {}

    return sops;
  });

  fastify.post('/sop/create', async (request, reply) => {
    try {
      const sopData = { ...(request.body || {}) };
      const expectedRevision = expectedRevisionFromRequest(request);
      if (expectedRevision !== undefined) sopData.expected_revision = expectedRevision;
      const mm = summarizeMindMapContent(sopData?.content);
      request.log.info({ title: sopData?.title, id: sopData?.id, user_id: sopData?.user_id, ...mm }, 'Saving SOP');
      const saved = await dbService.saveSOP(sopData, { returnResult: true });
      const result = typeof saved === 'string'
        ? { id: saved, content_schema_version: 1, content_revision: null, revision_supported: false }
        : saved;
      if (sopData.content_json && typeof sopData.content_json === 'object') {
        try {
          await whiteboardService.syncDocumentReferences({
            sopId: result.id,
            userId: sopData.user_id || sopData.userId || DEFAULT_USER_ID,
            contentJson: sopData.content_json,
          });
        } catch (_referenceError) {
          // Reference indexing is additive. Older deployments may receive the
          // client before the migration and must still be able to save docs.
          request.log.warn(
            { event: 'whiteboard_reference_sync_failed', sop_id: result.id },
            'Whiteboard references were not indexed',
          );
        }
      }
      request.log.info({ id: result.id, content_revision: result.content_revision }, 'SOP Saved');
      if (Number.isSafeInteger(result.content_revision)) {
        reply.header('ETag', `"${result.content_revision}"`);
      }
      return { ...result, message: "SOP Created Successfully" };
    } catch (err) {
      if (err?.code === 'SOP_REVISION_CONFLICT') {
        request.log.warn({
          id: err.sopId,
          expected_revision: err.expectedRevision,
          current_revision: err.currentRevision,
        }, 'SOP save rejected because the document revision is stale');
        return reply.code(409).send({
          error: 'Document changed in another editor. Reload before saving again.',
          code: err.code,
          id: err.sopId,
          expected_revision: err.expectedRevision,
          current_revision: err.currentRevision,
          content_schema_version: err.contentSchemaVersion,
        });
      }
      request.log.error(err);
      if (err?.statusCode === 400 || err?.statusCode === 404) {
        return reply.code(err.statusCode).send({
          error: err.message || 'Failed to save SOP',
          code: err.code || 'SOP_SAVE_ERROR',
          id: err.sopId,
        });
      }
      return reply.code(500).send({ error: err.message || 'Failed to save SOP' });
    }
  });

  fastify.post('/sop/:id/repair-content', async (request, reply) => {
    try {
      const { id } = request.params;
      const body = request.body || {};
      const expectedRevision = expectedRevisionFromRequest(request);
      const result = await dbService.repairSOPContent({
        id,
        userId: body.userId || body.user_id || request.query?.userId || DEFAULT_USER_ID,
        content: body.content,
        content_json: body.content_json,
        content_schema_version: body.content_schema_version,
        ...(expectedRevision === undefined ? {} : { expected_revision: expectedRevision }),
      });
      if (Number.isSafeInteger(result.content_revision)) {
        reply.header('ETag', `"${result.content_revision}"`);
      }
      return { ...result, message: 'Document content repaired safely' };
    } catch (err) {
      if (err?.code === 'SOP_REVISION_CONFLICT') {
        return reply.code(409).send({
          error: 'Document changed in another editor. Reload before repairing it.',
          code: err.code,
          id: err.sopId,
          expected_revision: err.expectedRevision,
          current_revision: err.currentRevision,
          content_schema_version: err.contentSchemaVersion,
        });
      }
      request.log.error(err);
      const statusCode = Number(err?.statusCode) || 500;
      return reply.code(statusCode).send({
        error: err?.message || 'Failed to repair document content',
        code: err?.code || 'DOCUMENT_REPAIR_ERROR',
        id: err?.sopId || request.params?.id,
      });
    }
  });

  fastify.patch('/sop/:id/location', async (request, reply) => {
    try {
      const { id } = request.params;
      const userId = request.body?.userId || request.body?.user_id || request.query?.userId || DEFAULT_USER_ID;
      const result = await dbService.updateSOPLocation({
        id,
        userId,
        parentId: request.body?.parent_id ?? request.body?.parentId ?? null,
        sortOrder: request.body?.sort_order ?? request.body?.sortOrder,
      });
      return result;
    } catch (err) {
      request.log.error(err);
      const statusCode = Number(err?.statusCode) || 500;
      return reply.code(statusCode).send({
        error: err?.message || 'Failed to move document page',
        code: err?.code || 'SOP_HIERARCHY_ERROR',
        id: err?.sopId || request.params.id,
      });
    }
  });

  fastify.post('/sop/:id/promote-to-life', async (request, reply) => {
    try {
      const { id } = request.params;
      const userId = request.body?.userId || request.body?.user_id || request.query?.userId || DEFAULT_USER_ID;
      const result = await dbService.promoteSOPToLife({
        id,
        userId,
        title: request.body?.title,
        summary: request.body?.summary,
      });
      return { ...result, message: 'Research item promoted to life' };
    } catch (err) {
      request.log.error(err);
      reply.code(500).send({ error: err.message || 'Failed to promote research item' });
    }
  });

  fastify.delete('/sop/:id', async (request, reply) => {
    try {
        const { id } = request.params;
        const result = await dbService.deleteSOP(id);
        return { ...result, message: "SOP Deleted Successfully" };
    } catch (err) {
        request.log.error(err);
        reply.code(Number(err?.statusCode) || 500).send({
          error: err?.message || 'Failed to delete SOP',
          code: err?.code || 'SOP_DELETE_ERROR',
          id: err?.sopId || request.params.id,
        });
    }
  });

  // Chat Assistant (API endpoint for non-realtime usage)
  fastify.post('/assistant/chat', async (request, reply) => {
    try {
      const { userId, query } = request.body;
      const uid = userId || DEFAULT_USER_ID;
      const cleanQuery = String(query || '').trim();
      if (!cleanQuery) return reply.code(400).send({ error: 'query is required' });

      const [history, documentContext] = await Promise.all([
        dbService.getRecentScenes(uid),
        documentContextService.buildDecisionDocumentContext({ userId: uid, query: cleanQuery, maxBlocks: 12 }),
      ]);
      
      const response = await chatService.processAssistantMessage({ userId: uid, query: cleanQuery, history, documentContext });
      return response;
    } catch (err) {
      request.log.error(err);
      return sendApiError(reply, request, { error: 'Assistant failed', err, stage: 'llm_call' });
    }
  });

  fastify.get('/assistant/document-context/:userId', async (request, reply) => {
    try {
      const { userId } = request.params;
      const query = String(request.query?.query || '').trim();
      const limit = Number.parseInt(String(request.query?.limit || '12'), 10);
      const domain = String(request.query?.domain || 'life').trim();
      const researchType = String(request.query?.researchType || request.query?.research_type || '').trim();
      return documentContextService.buildDecisionDocumentContext({
        userId: userId || DEFAULT_USER_ID,
        query,
        maxBlocks: Number.isFinite(limit) ? Math.max(1, Math.min(24, limit)) : 12,
        domain,
        researchType: researchType || null,
      });
    } catch (err) {
      request.log.error(err);
      return sendApiError(reply, request, { error: 'Document context failed', err, stage: 'document_context' });
    }
  });

  // People Profile Management
  fastify.get('/people/:userId', async (request, reply) => {
    const { userId } = request.params;
    if (request.query?.view === 'choices') return dbService.getPeopleChoices(userId);
    return dbService.getPeopleProfiles(userId);
  });

  fastify.post('/people/create', async (request, reply) => {
    try {
      const profileData = request.body;
      const id = await dbService.savePersonProfile(profileData);
      return { id, message: "Person Profile Saved Successfully" };
    } catch (err) {
      request.log.error(err);
      reply.code(500).send({ error: 'Failed to save Person Profile', detail: err?.message });
    }
  });

  fastify.put('/people/:id', async (request, reply) => {
    try {
      const { id } = request.params;
      const profileData = { ...request.body, id };
      const updatedId = await dbService.savePersonProfile(profileData);
      return { id: updatedId, message: "Person Profile Updated Successfully" };
    } catch (err) {
      request.log.error(err);
      reply.code(500).send({ error: 'Failed to update Person Profile' });
    }
  });

  fastify.delete('/people/:id', async (request, reply) => {
    try {
      const { id } = request.params;
      await dbService.deletePersonProfile(id);
      return { id, message: 'Person Profile Deleted Successfully' };
    } catch (err) {
      request.log.error(err);
      reply.code(500).send({ error: 'Failed to delete Person Profile', detail: err?.message });
    }
  });

  const plannerListsWithInbox = async (userId) => {
    const lists = await dbService.getPlannerLists(userId);
    if (lists.some((list) => list.is_default_inbox)) return lists;
    await dbService.ensurePlannerInbox(userId);
    return dbService.getPlannerLists(userId);
  };

  fastify.get('/planner/birthdays/:userId', async (request) =>
    dbService.getPlannerBirthdays(request.params.userId));

  // Keep only the last seen inbox ID, never task data or an auth decision.
  // A hint lets us read tasks while rechecking the user's current lists.
  const inboxHints = new Map();
  const maxInboxHints = 128;
  fastify.get('/planner/view/:userId', {
    schema: {
      querystring: {
        type: 'object',
        required: ['startAt', 'endAt'],
        properties: {
          startAt: { type: 'string', format: 'date-time' },
          endAt: { type: 'string', format: 'date-time' },
          dueBefore: { type: 'string', format: 'date-time' },
          listId: { type: 'string', minLength: 1 },
        },
      },
    },
  }, async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const { userId } = request.params;
    const { startAt, endAt, dueBefore, listId } = request.query;
    if (Date.parse(startAt) > Date.parse(endAt)) return reply.code(400).send({ error: 'Invalid date range' });
    const readTasks = (id) => {
      const filter = { userId, type: 'task', checklist: true, listId: id };
      return Promise.all([
        dbService.listPlannerItems({ ...filter, dueAfter: startAt, dueBefore: endAt }),
        dueBefore ? dbService.listPlannerItems({ ...filter, status: 'open', dueBefore }) : [],
      ]);
    };

    const hint = !listId && inboxHints.get(userId);
    const pending = hint ? readTasks(hint) : null;
    // Observe failures while the list read is pending. Await the original
    // promise below so errors still propagate if the hint was correct.
    void pending?.catch(() => {});
    const lists = listId ? undefined : await plannerListsWithInbox(userId);
    const activeId = listId || lists.find(list => list.is_default_inbox)?.id;
    if (!listId) {
      inboxHints.delete(userId);
      if (activeId) inboxHints.set(userId, activeId);
      if (inboxHints.size > maxInboxHints) inboxHints.delete(inboxHints.keys().next().value);
    }
    const [tasks, overdue] = await (pending && activeId === hint ? pending : readTasks(activeId));
    // The /api onRequest hook has already checked this request's session.
    reply.header('X-NMDD-Authenticated', '1');
    return { lists, tasks, overdue };
  });

  fastify.get('/planner/lists/:userId', async (request, reply) => {
    try {
      return await plannerListsWithInbox(request.params.userId);
    } catch (err) {
      request.log.error(err);
      reply.code(500).send({ error: 'Failed to fetch planner lists', detail: err?.message });
    }
  });

  fastify.post('/planner/lists', async (request, reply) => {
    try {
      const { userId, name } = request.body || {};
      const list = await dbService.createPlannerList({ userId, name });
      return list;
    } catch (err) {
      request.log.error(err);
      reply.code(500).send({ error: 'Failed to create planner list', detail: err?.message });
    }
  });

  fastify.patch('/planner/lists/:id', async (request, reply) => {
    try {
      const { id } = request.params;
      const { userId, patch } = request.body || {};
      const list = await dbService.updatePlannerList({ id, userId, patch: patch || {} });
      return list;
    } catch (err) {
      request.log.error(err);
      reply.code(500).send({ error: 'Failed to update planner list', detail: err?.message });
    }
  });

  fastify.delete('/planner/lists/:id', async (request, reply) => {
    try {
      const { id } = request.params;
      const userId = request.query?.userId || request.body?.userId;
      const deletedId = await dbService.deletePlannerList({ id, userId });
      return { id: deletedId };
    } catch (err) {
      request.log.error(err);
      reply.code(500).send({ error: 'Failed to delete planner list', detail: err?.message });
    }
  });

  const dayRange = (nowInput) => {
    const now = nowInput ? new Date(String(nowInput)) : new Date();
    const start = new Date(now);
    start.setHours(0, 0, 0, 0);
    const end = new Date(now);
    end.setHours(23, 59, 59, 999);
    return { start: start.toISOString(), end: end.toISOString() };
  };

  fastify.get('/planner/items/:userId', async (request, reply) => {
    try {
      const { userId } = request.params;
      const { type, status, listId, view, startAt, endAt, now, dueBefore: queryDueBefore } = request.query || {};

      if (type === 'calendar') {
        const [events, tasks] = await Promise.all([
          dbService.listPlannerItems({ userId, type: 'event', status, listId, startAt, endAt }),
          dbService.listPlannerItems({ userId, type: 'task', status, listId, dueAfter: startAt, dueBefore: endAt }),
        ]);
        const combined = [...(events || []), ...(tasks || [])].filter(Boolean);
        combined.sort((a, b) => {
          const ta = a.type === 'task' ? a.due_at : a.start_at;
          const tb = b.type === 'task' ? b.due_at : b.start_at;
          const na = ta ? new Date(ta).getTime() : 0;
          const nb = tb ? new Date(tb).getTime() : 0;
          return na - nb;
        });
        return combined;
      }

      if (view === 'today' || view === 'overdue' || view === 'upcoming') {
        const { start, end } = dayRange(now);
        if (view === 'today') {
          return await dbService.listPlannerItems({ userId, type: 'task', status, listId, dueAfter: start, dueBefore: end });
        }
        if (view === 'overdue') {
          const limit = queryDueBefore || start;
          return await dbService.listPlannerItems({ userId, type: 'task', status: 'open', listId, dueBefore: limit });
        }
        return await dbService.listPlannerItems({ userId, type: 'task', status, listId, dueAfter: end });
      }

      return await dbService.listPlannerItems({ userId, type, status, listId, startAt, endAt });
    } catch (err) {
      request.log.error(err);
      reply.code(500).send({ error: 'Failed to fetch planner items', detail: err?.message });
    }
  });

  fastify.post('/planner/items', async (request, reply) => {
    try {
      const { userId, item } = request.body || {};
      const next = { ...(item || {}) };
      if (!next.list_id) {
        const inbox = await dbService.ensurePlannerInbox(userId);
        if (inbox?.id) next.list_id = inbox.id;
      }
      const created = await dbService.createPlannerItem({ userId, item: next });
      return created;
    } catch (err) {
      request.log.error(err);
      reply.code(500).send({ error: 'Failed to create planner item', detail: err?.message });
    }
  });

  fastify.post('/planner/nl/parse', async (request, reply) => {
    try {
      const { userId, text, listId, tzOffsetMinutes } = request.body || {};
      const uid = userId || DEFAULT_USER_ID;
      if (!text) {
        reply.code(400).send({ error: 'Text is required' });
        return;
      }
      const parsed = await plannerAssistantService.parsePlannerText({ text, tzOffsetMinutes });
      
      if (parsed.suggestion) {
        // legacy compat
        parsed.suggestions = [parsed.suggestion];
        delete parsed.suggestion;
      }

      const items = (parsed.suggestions || []).map(suggestion => {
        const buildRes = plannerAssistantService.buildPlannerItemFromSuggestion({
          suggestion,
          tzOffsetMinutes,
          listId,
        });
        return buildRes.ok ? buildRes.item : null;
      }).filter(Boolean);

      reply.code(200).send({
        ...parsed,
        items
      });
    } catch (err) {
      request.log.error(err);
      reply.code(500).send({ error: 'Failed to parse' });
    }
  });

  fastify.put('/planner/items/:id', async (request, reply) => {
    try {
      const { id } = request.params;
      const { userId, patch } = request.body || {};
      const updated = await dbService.updatePlannerItem({ id, userId, patch: patch || {} });
      return updated;
    } catch (err) {
      request.log.error(err);
      reply.code(500).send({ error: 'Failed to update planner item', detail: err?.message });
    }
  });

  fastify.delete('/planner/items/:id', async (request, reply) => {
    try {
      const { id } = request.params;
      const userId = request.query?.userId || request.body?.userId;
      const deletedId = await dbService.deletePlannerItem({ id, userId });
      return { id: deletedId };
    } catch (err) {
      request.log.error(err);
      reply.code(500).send({ error: 'Failed to delete planner item', detail: err?.message });
    }
  });

  fastify.patch('/people/:id/profile-analysis', async (request, reply) => {
    try {
      const { id } = request.params;
      const { profile_analysis } = request.body || {};

      const incoming = typeof profile_analysis === 'string'
        ? (() => { try { return JSON.parse(profile_analysis); } catch { return null; } })()
        : (profile_analysis ?? null);

      const profiles = await dbService.getPeopleProfiles(DEFAULT_USER_ID);
      const current = profiles.find(p => p.id === id);
      const base = current && typeof current.private_info === 'string'
        ? (() => { try { return JSON.parse(current.private_info); } catch { return {}; } })()
        : {};

      const next = {
        ...(base && typeof base === 'object' ? base : {}),
        layer_1_core: incoming?.layer_1_core ?? base?.layer_1_core ?? {},
        layer_2_drive: incoming?.layer_2_drive ?? base?.layer_2_drive ?? {},
        layer_3_surface: incoming?.layer_3_surface ?? base?.layer_3_surface ?? {},
        strategy_layer: incoming?.strategy_layer
          ? { ...(incoming?.strategy_layer || {}), updated_at: new Date().toISOString() }
          : (base?.strategy_layer ?? {}),
        behavioral_archive: incoming?.behavioral_archive ?? base?.behavioral_archive ?? {},
        emotional_decoder: incoming?.emotional_decoder ?? base?.emotional_decoder ?? {},
      };

      const updatedId = await dbService.updatePersonPrivateInfo(id, JSON.stringify(next));
      return { id: updatedId, message: 'Profile analysis updated' };
    } catch (err) {
      request.log.error(err);
      reply.code(500).send({ error: 'Failed to update profile analysis' });
    }
  });

  fastify.post('/people/:id/ai-suggestion', async (request, reply) => {
    try {
      const { id } = request.params;
      const userId = request.body?.userId || request.query?.userId || DEFAULT_USER_ID;
      const profiles = await dbService.getPeopleProfiles(userId);
      const profile = profiles.find(p => p.id === id);
      if (!profile) return reply.code(404).send({ error: 'Person not found' });

      const logs = await dbService.getInteractionLogs(id);
      const strategy = summarizeStrategyLayer(profile.private_info);
      
      const prompt = `你是用户的“人脉关系顾问”。
目标：基于人物档案和过往互动记录，为用户提供【极短且个性化】的跟进标签词。

人物信息：
姓名：${profile.name}
身份：${profile.identity || '未知'}
DISC：${profile.disc_type || '未知'}
标签：${Array.isArray(profile.tags) ? profile.tags.join('、') : '无'}
关系强度：${profile.relationship_strength}
最近互动时间：${profile.last_interaction_date || '无'}
最近互动摘要：${profile.last_interaction || '无'}
我的主观策略：
- 关系定位：${strategy.relation_positioning || '未设置'}
- 关系优先级：${strategy.relation_priority || '未设置'}
- 关系阶段：${strategy.relation_stage || '未设置'}
- 30天目标：${strategy.short_term_goal_30d || '未设置'}
- 90天目标：${strategy.mid_term_goal_90d || '未设置'}
- 期望节奏：${strategy.expected_rhythm || '未设置'}
- 渠道偏好：${strategy.channel_preference || '未设置'}
- 触达频次：${strategy.contact_frequency || '未设置'}
- 策略置信度：${strategy.strategy_confidence || '未设置'}
- 每周时间预算：${strategy.weekly_time_budget_hours || '未设置'}
- 策略状态：${strategy.strategy_status || '未设置'}
- ROI评分：${strategy.strategy_roi_score || '未设置'}
- 策略版本：${strategy.updated_at || '未设置'}
上一条建议：${(() => {
  const raw = profile.ai_followup_suggestion;
  if (!raw) return '无';
  if (typeof raw === 'string') return raw;
  if (typeof raw === 'object' && raw.label) return raw.label;
  return '无';
})()}

互动历史摘要：
${logs.slice(0, 3).map(l => `- ${l.event_date}: ${l.event_context}`).join('\n')}

请输出一段纯 JSON，包含 label 和 color 字段。
要求：
1. label: 必须极其简短（5-8个字以内），必须带 emoji 开头，且必须包含一个具体动作词（如：问候/约聊/跟进/破冰/致谢/祝贺）。
2. color: 根据紧迫程度选择 Tailwind CSS 类。例如红色 "bg-red-100 text-red-700" (紧急/久未联系)，蓝色 "bg-blue-100 text-blue-700" (常规维护)，橙色 "bg-orange-100 text-orange-700" (近期需跟进)，绿色 "bg-green-100 text-green-700" (状态良好)。
3. 不要输出泛化句式（如“近期可问候”“建议本周联系”这类无对象特征句）。
4. label 要结合身份/互动内容体现差异，例如导师可偏“汇报/请教”，同学可偏“近况/合作”，合作伙伴可偏“进度/资源”。
5. 若“上一条建议”不是“无”，尽量避免重复相同措辞，除非判断为紧急场景。
6. 若策略状态是“暂停/退出”，默认生成低频维持类标签，不要生成高投入推进动作。

只输出 JSON 对象，不要任何多余的字符：
{
  "label": "🔥 跟进论文进展",
  "color": "bg-red-100 text-red-700"
}`;

      const client = secretaryService.getOpenAIClientOrNull ? secretaryService.getOpenAIClientOrNull() : null;
      if (!client) {
        return reply.code(503).send({ error: 'AI service unavailable', detail: 'OpenAI client not initialized' });
      }

      let suggestionObj = null;
      try {
        const completion = await client.chat.completions.create({
          model: secretaryService.getModel ? secretaryService.getModel() : 'gpt-3.5-turbo',
          messages: [{ role: 'system', content: prompt }],
          temperature: 0.9,
        });
        const content = completion?.choices?.[0]?.message?.content || '{}';
        request.log.info({ msg: 'AI suggestion response', content, personId: id });
        const parsed = parseJsonObject(content, 'AI suggestion output is not valid JSON');
        if (!parsed || typeof parsed.label !== 'string' || !parsed.label.trim()) {
          return sendApiError(reply, request, { statusCode: 502, error: 'Invalid AI output', detail: 'Missing label field from AI response', stage: 'json_validate' });
        }
        suggestionObj = {
          label: parsed.label.trim().slice(0, 20),
          color: typeof parsed.color === 'string' && parsed.color.trim() ? parsed.color.trim() : 'bg-blue-100 text-blue-700',
        };
      } catch (e) {
        request.log.error({ msg: 'AI suggestion generate/parse failed', error: e?.message, personId: id });
        return sendApiError(reply, request, { statusCode: 502, error: 'AI suggestion generation failed', err: e, stage: e?.stage || 'llm_call' });
      }

      try {
        await dbService.updatePersonAIFollowUp(id, suggestionObj);
      } catch (e) {
        request.log.error({ msg: 'Persist ai followup failed', error: e?.message, personId: id });
        return sendApiError(reply, request, { error: 'Failed to persist AI suggestion', err: e, stage: 'db_write' });
      }

      return { id, suggestion: suggestionObj, source: 'ai', persisted: true };

    } catch (err) {
      request.log.error(err);
      return sendApiError(reply, request, { error: 'Failed to generate AI follow-up suggestion', err, stage: err?.stage || 'llm_call' });
    }
  });

  fastify.post('/people/:id/strategy-suggestion', async (request, reply) => {
    try {
      const { id } = request.params;
      const userId = request.body?.userId || request.query?.userId || DEFAULT_USER_ID;
      const profiles = await dbService.getPeopleProfiles(userId);
      const profile = profiles.find((p) => p.id === id);
      if (!profile) return reply.code(404).send({ error: 'Person not found' });

      const logs = await dbService.getInteractionLogs(id);
      const strategy = summarizeStrategyLayer(profile.private_info);
      const logsText = (logs || [])
        .slice(0, 6)
        .map((l) => `- ${l.event_date}: ${l.event_context} | 我:${l.my_behavior} | TA:${l.their_reaction} | 关系变化:${l.relationship_change}%`)
        .join('\n');

      const prompt = `你是用户的人际关系策略顾问。请基于人物客观档案与用户主观情况，给出“主观策略层建议草案”。
要求：
1) 输出仅 JSON，不要 markdown。
2) 这是“建议草案”，不可直接代替用户输入，不要出现“一键采纳”表达。
3) 建议要包含策略匹配说明与投入成本提示（low|medium|high）。
4) 若当前策略状态为“暂停/退出”，优先给低投入维护或观察建议。

人物客观信息：
- 姓名: ${profile.name}
- 身份: ${profile.identity || '未知'}
- DISC/MBTI: ${profile.disc_type || '未知'} / ${profile.mbti_type || '未知'}
- 关系强度: ${profile.relationship_strength}
- 最近互动: ${profile.last_interaction || '无'}
- 最近互动时间: ${profile.last_interaction_date || '无'}

历史互动（最近6条）：
${logsText || '无'}

用户主观策略现状：
${JSON.stringify(strategy)}

请输出：
{
  "strategy_version": "基于策略版本（若未设置写未设置）",
  "recommendation": {
    "relation_positioning": "...",
    "relation_priority": "P0|P1|P2",
    "relation_stage": "初识|建立信任|协作中|稳定期|退出期",
    "short_term_goal_30d": "...",
    "mid_term_goal_90d": "...",
    "expected_rhythm": "快速熟络|稳步推进|低频维持",
    "channel_preference": "...",
    "contact_frequency": "...",
    "preferred_topics": "...",
    "taboo_topics": "...",
    "weekly_time_budget_hours": "...",
    "money_budget_monthly": "...",
    "boundaries_red_lines": "...",
    "strategy_status": "推进中|暂停|退出",
    "strategy_confidence": "0-100",
    "weekly_action_plan": "...",
    "expected_feedback_signals": "...",
    "weekly_review_result": "...",
    "deviation_reason": "...",
    "next_week_adjustment": "..."
  },
  "match_reason": "因为...所以...",
  "cost_hint": "low|medium|high",
  "next_action": "本周可执行的一句话动作"
}`;

      const client = secretaryService.getOpenAIClientOrNull ? secretaryService.getOpenAIClientOrNull() : null;
      if (!client) return reply.code(503).send({ error: 'AI service unavailable', detail: 'OpenAI client not initialized' });
      const completion = await client.chat.completions.create({
        model: secretaryService.getModel ? secretaryService.getModel() : 'gpt-3.5-turbo',
        messages: [{ role: 'system', content: prompt }],
        temperature: 0.6,
      });
      const content = completion?.choices?.[0]?.message?.content || '{}';
      const parsed = parseJsonObject(content, 'Strategy suggestion output is not valid JSON');
      if (!parsed || typeof parsed !== 'object' || !parsed.recommendation || typeof parsed.recommendation !== 'object') {
        return sendApiError(reply, request, { statusCode: 502, error: 'Invalid AI output', detail: 'Missing recommendation field', stage: 'json_validate' });
      }
      const recommendation = {
        relation_positioning: String(parsed.recommendation.relation_positioning || '').trim(),
        relation_priority: String(parsed.recommendation.relation_priority || '').trim(),
        relation_stage: String(parsed.recommendation.relation_stage || '').trim(),
        short_term_goal_30d: String(parsed.recommendation.short_term_goal_30d || '').trim(),
        mid_term_goal_90d: String(parsed.recommendation.mid_term_goal_90d || '').trim(),
        expected_rhythm: String(parsed.recommendation.expected_rhythm || '').trim(),
        channel_preference: String(parsed.recommendation.channel_preference || '').trim(),
        contact_frequency: String(parsed.recommendation.contact_frequency || '').trim(),
        preferred_topics: String(parsed.recommendation.preferred_topics || '').trim(),
        taboo_topics: String(parsed.recommendation.taboo_topics || '').trim(),
        weekly_time_budget_hours: String(parsed.recommendation.weekly_time_budget_hours || '').trim(),
        money_budget_monthly: String(parsed.recommendation.money_budget_monthly || '').trim(),
        boundaries_red_lines: String(parsed.recommendation.boundaries_red_lines || '').trim(),
        strategy_status: String(parsed.recommendation.strategy_status || '').trim(),
        strategy_confidence: String(parsed.recommendation.strategy_confidence || '').trim(),
        weekly_action_plan: String(parsed.recommendation.weekly_action_plan || '').trim(),
        expected_feedback_signals: String(parsed.recommendation.expected_feedback_signals || '').trim(),
        weekly_review_result: String(parsed.recommendation.weekly_review_result || '').trim(),
        deviation_reason: String(parsed.recommendation.deviation_reason || '').trim(),
        next_week_adjustment: String(parsed.recommendation.next_week_adjustment || '').trim(),
      };
      return {
        strategy_version: String(parsed.strategy_version || strategy.updated_at || '未设置'),
        recommendation,
        match_reason: String(parsed.match_reason || ''),
        cost_hint: String(parsed.cost_hint || 'medium').toLowerCase(),
        next_action: String(parsed.next_action || ''),
      };
    } catch (err) {
      request.log.error(err);
      return sendApiError(reply, request, { statusCode: err?.stage === 'json_parse' ? 502 : 500, error: 'Failed to generate strategy suggestion', err, stage: err?.stage || 'llm_call' });
    }
  });

  fastify.post('/people/:id/strategy-evaluate', async (request, reply) => {
    try {
      const { id } = request.params;
      const userId = request.body?.userId || request.query?.userId || DEFAULT_USER_ID;
      const profiles = await dbService.getPeopleProfiles(userId);
      const profile = profiles.find((p) => p.id === id);
      if (!profile) return reply.code(404).send({ error: 'Person not found' });
      const strategy = summarizeStrategyLayer(profile.private_info);
      const logs = await dbService.getInteractionLogs(id);

      const num = (text) => {
        const m = String(text || '').match(/-?\d+(\.\d+)?/);
        if (!m) return 0;
        const n = Number(m[0]);
        return Number.isFinite(n) ? n : 0;
      };
      const clamp = (x, min, max) => Math.max(min, Math.min(max, x));

      const recentLogs = (logs || []).slice(0, 12);
      const pos = recentLogs.filter((x) => Number(x.relationship_change || 0) > 0).length;
      const neg = recentLogs.filter((x) => Number(x.relationship_change || 0) < 0).length;
      const trendScore = recentLogs.length > 0 ? clamp(((pos - neg) / recentLogs.length) * 50 + 50, 0, 100) : 50;

      const relationScore = clamp(Number(profile.relationship_strength || 0), 0, 100);
      const gainedValue = clamp(num(strategy.gained_value_score), 0, 100);
      const confidence = clamp(num(strategy.strategy_confidence), 0, 100);
      const investedTime = Math.max(0, num(strategy.invested_time_hours_month || strategy.weekly_time_budget_hours));
      const investedMoney = Math.max(0, num(strategy.invested_money_month || strategy.money_budget_monthly));
      const costScore = clamp(investedTime * 2 + investedMoney / 50, 0, 100);
      const outcomeScore = clamp(0.35 * relationScore + 0.35 * trendScore + 0.2 * gainedValue + 0.1 * confidence, 0, 100);
      const roiScore = clamp(Math.round(outcomeScore * 0.7 + (100 - costScore) * 0.3), 0, 100);

      let action = '保持当前节奏并持续观察反馈';
      if (String(strategy.strategy_status || '').trim() === '暂停' || String(strategy.strategy_status || '').trim() === '退出') {
        action = '策略状态为暂停/退出，建议低频维护并等待关键触发事件';
      } else if (roiScore >= 75) {
        action = '投入产出比高，建议适度升频推进并增加一次高质量触达';
      } else if (roiScore >= 50) {
        action = '投入产出比中等，建议维持稳步推进并优化触达话题';
      } else {
        action = '投入产出比偏低，建议降频并收敛时间/金钱投入，先验证关系价值';
      }

      const nextPrivate = parsePrivateInfoObject(profile.private_info);
      nextPrivate.strategy_layer = {
        ...(nextPrivate.strategy_layer || {}),
        strategy_roi_score: String(roiScore),
        system_recommendation: action,
        updated_at: new Date().toISOString(),
      };
      await dbService.updatePersonPrivateInfo(id, JSON.stringify(nextPrivate));

      return {
        strategy_version: nextPrivate.strategy_layer.updated_at,
        roi_score: roiScore,
        outcome_score: Math.round(outcomeScore),
        cost_score: Math.round(costScore),
        recommendation: action,
      };
    } catch (err) {
      request.log.error(err);
      reply.code(500).send({ error: 'Failed to evaluate strategy', detail: err?.message });
    }
  });

  fastify.patch('/people/:id/reaction-library', async (request, reply) => {
    try {
      const { id } = request.params;
      const { reaction_library } = request.body || {};
      const updatedId = await dbService.updatePersonReactionLibrary(id, reaction_library);
      return { id: updatedId, message: 'Reaction library updated' };
    } catch (err) {
      request.log.error(err);
      reply.code(500).send({ error: 'Failed to update reaction library' });
    }
  });

  fastify.post('/people/analyze', async (request, reply) => {
    try {
        const { personId, currentData } = request.body;
        // Fetch person and logs
        const profiles = await dbService.getPeopleProfiles(request.body?.userId || request.query?.userId || DEFAULT_USER_ID); // Simplified: fetching all to find one is inefficient but works for now. Better to add getPersonById.
        let profile = profiles.find(p => p.id === personId);
        
        if (!profile) return reply.code(404).send({ error: 'Person not found' });

        // If currentData is provided, merge it into profile so the analysis respects manual edits
        if (currentData) {
            profile = { ...profile, ...currentData };
        }

        const logs = await dbService.getInteractionLogs(personId);
        
        const analysis = await chatService.analyzePerson({ profile, logs });
        return analysis;
    } catch (err) {
        request.log.error(err);
        return sendApiError(reply, request, { error: 'Analysis failed', err, stage: err?.stage || 'llm_call' });
    }
  });

  fastify.post('/people/script', async (request, reply) => {
      try {
          const { personId, intent, context } = request.body;
          const profiles = await dbService.getPeopleProfiles(request.body?.userId || request.query?.userId || DEFAULT_USER_ID);
          const profile = profiles.find(p => p.id === personId);
          if (!profile) return reply.code(404).send({ error: 'Person not found' });
          
          const logs = await dbService.getInteractionLogs(personId);
          const result = await chatService.generateScript({ profile, logs, intent, context });
          return result;
      } catch (err) {
          request.log.error(err);
          return sendApiError(reply, request, { error: 'Script generation failed', err, stage: err?.stage || 'llm_call' });
      }
  });

  // AI Consultation
  fastify.post('/people/consult', async (request, reply) => {
      try {
          const { personId, query } = request.body;
          const userId = request.body?.userId || request.query?.userId || DEFAULT_USER_ID;
          const profiles = await dbService.getPeopleProfiles(userId);
          const profile = profiles.find(p => p.id === personId);
          if (!profile) return reply.code(404).send({ error: 'Person not found' });
          
          const [logs, documentContext] = await Promise.all([
            dbService.getInteractionLogs(personId),
            documentContextService.buildDecisionDocumentContext({
              userId,
              query: `${profile.name || ''} ${profile.identity || ''} ${query || ''}`,
              maxBlocks: 8,
            }),
          ]);
          const result = await chatService.consultPerson({ profile, logs, query, documentContext });
          return { ...result, document_context: { corpus: documentContext.corpus, references: documentContext.references } };
      } catch (err) {
          request.log.error(err);
          return sendApiError(reply, request, { error: 'Consultation failed', err, stage: err?.stage || 'llm_call' });
      }
  });

  fastify.get('/people/:id/advisor/threads', async (request, reply) => {
    try {
      const { id } = request.params;
      const userId = request.query?.userId || DEFAULT_USER_ID;
      const profiles = await dbService.getPeopleProfiles(userId);
      const profile = profiles.find((p) => p.id === id);
      if (!profile) return reply.code(404).send({ error: 'Person not found' });
      const base = parsePrivateInfoObject(profile.private_info);
      const workspace = getAdvisorWorkspace(base);
      const threads = (workspace.threads || [])
        .map((t) => ({ id: t.id, title: t.title, updated_at: t.updated_at, created_at: t.created_at, message_count: (t.messages || []).length }))
        .sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
      return { threads, active_thread_id: workspace.active_thread_id || null };
    } catch (err) {
      request.log.error(err);
      reply.code(500).send({ error: 'Failed to fetch advisor threads' });
    }
  });

  fastify.post('/people/:id/advisor/thread', async (request, reply) => {
    try {
      const { id } = request.params;
      const userId = request.body?.userId || request.query?.userId || DEFAULT_USER_ID;
      const title = String(request.body?.title || '新建会话').trim().slice(0, 60) || '新建会话';
      const profiles = await dbService.getPeopleProfiles(userId);
      const profile = profiles.find((p) => p.id === id);
      if (!profile) return reply.code(404).send({ error: 'Person not found' });
      const base = parsePrivateInfoObject(profile.private_info);
      const workspace = getAdvisorWorkspace(base);
      const now = new Date().toISOString();
      const thread = { id: createId(), title, created_at: now, updated_at: now, messages: [] };
      const nextWorkspace = {
        ...workspace,
        active_thread_id: thread.id,
        threads: [thread, ...(workspace.threads || [])],
      };
      const nextPrivate = withAdvisorWorkspace(base, nextWorkspace);
      await dbService.updatePersonPrivateInfo(id, JSON.stringify(nextPrivate));
      return { thread: { id: thread.id, title: thread.title, created_at: thread.created_at, updated_at: thread.updated_at, message_count: 0 } };
    } catch (err) {
      request.log.error(err);
      reply.code(500).send({ error: 'Failed to create advisor thread' });
    }
  });

  fastify.get('/people/:id/advisor/thread/:threadId', async (request, reply) => {
    try {
      const { id, threadId } = request.params;
      const userId = request.query?.userId || DEFAULT_USER_ID;
      const profiles = await dbService.getPeopleProfiles(userId);
      const profile = profiles.find((p) => p.id === id);
      if (!profile) return reply.code(404).send({ error: 'Person not found' });
      const base = parsePrivateInfoObject(profile.private_info);
      const workspace = getAdvisorWorkspace(base);
      const thread = (workspace.threads || []).find((t) => String(t.id) === String(threadId));
      if (!thread) return reply.code(404).send({ error: 'Thread not found' });
      return { thread };
    } catch (err) {
      request.log.error(err);
      reply.code(500).send({ error: 'Failed to fetch advisor thread' });
    }
  });

  fastify.post('/people/:id/advisor/chat', async (request, reply) => {
    try {
      const { id } = request.params;
      const userId = request.body?.userId || request.query?.userId || DEFAULT_USER_ID;
      const threadId = String(request.body?.threadId || '');
      const content = String(request.body?.content || '').trim();
      if (!threadId || !content) return reply.code(400).send({ error: 'threadId and content are required' });
      const profiles = await dbService.getPeopleProfiles(userId);
      const profile = profiles.find((p) => p.id === id);
      if (!profile) return reply.code(404).send({ error: 'Person not found' });
      const base = parsePrivateInfoObject(profile.private_info);
      const workspace = getAdvisorWorkspace(base);
      const threadIndex = (workspace.threads || []).findIndex((t) => String(t.id) === threadId);
      if (threadIndex < 0) return reply.code(404).send({ error: 'Thread not found' });
      const thread = workspace.threads[threadIndex];
      const userMsg = { id: createId(), role: 'user', content, created_at: new Date().toISOString(), applied: false };
      const historyText = [...(thread.messages || []), userMsg]
        .slice(-12)
        .map((m) => `${m.role === 'assistant' ? '军师' : '我'}：${m.content}`)
        .join('\n');
      const [logs, documentContext] = await Promise.all([
        dbService.getInteractionLogs(id),
        documentContextService.buildDecisionDocumentContext({
          userId,
          query: `${profile.name || ''} ${profile.identity || ''} ${content}`,
          maxBlocks: 8,
        }),
      ]);
      const query = `请基于以下连续会话进行多轮决策建议。\n${historyText}\n\n请延续上下文回答，并给出可执行建议。`;
      const result = await chatService.consultPerson({ profile, logs, query, documentContext });
      const assistantMsg = {
        id: createId(),
        role: 'assistant',
        content: String(result?.reply || '').trim(),
        created_at: new Date().toISOString(),
        applied: false,
      };
      const nextThread = {
        ...thread,
        title: (thread.title === '新建会话' ? content.slice(0, 20) : thread.title) || thread.title,
        updated_at: new Date().toISOString(),
        messages: [...(thread.messages || []), userMsg, assistantMsg],
      };
      const nextThreads = [...workspace.threads];
      nextThreads.splice(threadIndex, 1);
      nextThreads.unshift(nextThread);
      const nextWorkspace = { ...workspace, active_thread_id: threadId, threads: nextThreads };
      const nextPrivate = withAdvisorWorkspace(base, nextWorkspace);
      await dbService.updatePersonPrivateInfo(id, JSON.stringify(nextPrivate));
      return {
        user_message: userMsg,
        assistant_message: assistantMsg,
        thread: { id: nextThread.id, title: nextThread.title, updated_at: nextThread.updated_at, message_count: nextThread.messages.length },
        document_context: { corpus: documentContext.corpus, references: documentContext.references },
      };
    } catch (err) {
      request.log.error(err);
      reply.code(500).send({ error: 'Failed to process advisor chat' });
    }
  });

  fastify.post('/people/:id/advisor/apply', async (request, reply) => {
    try {
      const { id } = request.params;
      const userId = request.body?.userId || request.query?.userId || DEFAULT_USER_ID;
      const threadId = String(request.body?.threadId || '');
      const messageId = String(request.body?.messageId || '');
      if (!threadId || !messageId) return reply.code(400).send({ error: 'threadId and messageId are required' });
      const profiles = await dbService.getPeopleProfiles(userId);
      const profile = profiles.find((p) => p.id === id);
      if (!profile) return reply.code(404).send({ error: 'Person not found' });

      const base = parsePrivateInfoObject(profile.private_info);
      const workspace = getAdvisorWorkspace(base);
      const threadIndex = (workspace.threads || []).findIndex((t) => String(t.id) === threadId);
      if (threadIndex < 0) return reply.code(404).send({ error: 'Thread not found' });
      const thread = workspace.threads[threadIndex];
      const msgIndex = (thread.messages || []).findIndex((m) => String(m.id) === messageId && m.role === 'assistant');
      if (msgIndex < 0) return reply.code(404).send({ error: 'Assistant message not found' });
      const msg = thread.messages[msgIndex];
      const archive = parsePrivateInfoToAnalysis(profile.private_info)?.behavioral_archive || {};
      const oldText = String(archive.life_patterns || '').trim();
      const snippet = String(msg.content || '').slice(0, 500);
      const line = `[军师洞察 ${new Date().toISOString().slice(0, 10)}] ${snippet}`;
      const nextArchiveText = [oldText, line].filter(Boolean).join('\n');
      const updatedMessage = { ...msg, applied: true, applied_at: new Date().toISOString() };
      const nextMessages = [...(thread.messages || [])];
      nextMessages[msgIndex] = updatedMessage;
      const nextThread = { ...thread, messages: nextMessages, updated_at: new Date().toISOString() };
      const nextThreads = [...workspace.threads];
      nextThreads[threadIndex] = nextThread;
      const nextWorkspace = { ...workspace, threads: nextThreads, active_thread_id: threadId };
      const nextPrivate = withAdvisorWorkspace(base, nextWorkspace);
      nextPrivate.behavioral_archive = {
        ...(base?.behavioral_archive || {}),
        ...(archive || {}),
        life_patterns: nextArchiveText,
      };
      await dbService.updatePersonPrivateInfo(id, JSON.stringify(nextPrivate));
      return { ok: true, behavioral_archive: nextPrivate.behavioral_archive };
    } catch (err) {
      request.log.error(err);
      reply.code(500).send({ error: 'Failed to apply advisor insight' });
    }
  });

  // AI Summary & Reminders
  fastify.post('/people/summary', async (request, reply) => {
      try {
          const { personId, forceRefresh } = request.body;
          const userId = request.body?.userId || request.query?.userId || DEFAULT_USER_ID;
          const profiles = await dbService.getPeopleProfiles(userId);
          const profile = profiles.find(p => p.id === personId);
          if (!profile) return reply.code(404).send({ error: 'Person not found' });

          const privateObj = parsePrivateInfoObject(profile.private_info);
          const today = new Date().toISOString().slice(0, 10);
          const cachedBriefing = privateObj?.daily_briefing;

          if (
            !forceRefresh &&
            cachedBriefing &&
            typeof cachedBriefing === 'object' &&
            cachedBriefing.date === today &&
            cachedBriefing.payload &&
            typeof cachedBriefing.payload === 'object'
          ) {
            return {
              ...cachedBriefing.payload,
              generated_at: cachedBriefing.generated_at || null,
              date: cachedBriefing.date,
              cached: true,
            };
          }

          const logs = await dbService.getInteractionLogs(personId);
          const result = await chatService.generateSummary({ profile, logs });
          const nextPrivate = {
            ...(privateObj || {}),
            daily_briefing: {
              date: today,
              generated_at: new Date().toISOString(),
              payload: result,
            },
          };
          await dbService.updatePersonPrivateInfo(personId, JSON.stringify(nextPrivate));
          return {
            ...result,
            date: today,
            cached: false,
          };
      } catch (err) {
          request.log.error(err);
          return sendApiError(reply, request, { error: 'Summary generation failed', err, stage: err?.stage || 'llm_call' });
      }
  });

  // AI Practical Scene Library (Triggers & Pleasers)
  fastify.post('/people/practical-scenes', async (request, reply) => {
    try {
      const { personId } = request.body;
      const profiles = await dbService.getPeopleProfiles(request.body?.userId || request.query?.userId || DEFAULT_USER_ID);
      const profile = profiles.find(p => p.id === personId);
      if (!profile) return reply.code(404).send({ error: 'Person not found' });

      const logs = await dbService.getInteractionLogs(personId);
      const result = await chatService.generatePracticalSceneLibrary({ profile, logs });

      await dbService.updatePersonTriggersPleasers(personId, result.triggers, result.pleasers);

      return { triggers: result.triggers, pleasers: result.pleasers };
    } catch (err) {
      request.log.error(err);
      return sendApiError(reply, request, { error: 'Failed to generate practical scenes', err, stage: err?.stage || 'llm_call' });
    }
  });

  fastify.get('/people/:id/scenario-cards', async (request, reply) => {
    try {
      const { id } = request.params;
      const userId = request.query?.userId || DEFAULT_USER_ID;
      const sops = await dbService.getSOPs(userId);
      const cards = (sops || [])
        .filter((s) => Array.isArray(s.tags) && s.tags.includes('scenario-lab') && s.tags.includes(`person:${id}`))
        .map(parseScenarioCardFromSOP)
        .filter(Boolean)
        .sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
      return { items: cards };
    } catch (err) {
      request.log.error(err);
      reply.code(500).send({ error: 'Failed to fetch scenario cards' });
    }
  });

  fastify.post('/people/:id/scenario-simulate', async (request, reply) => {
    try {
      const { id } = request.params;
      const userId = request.body?.userId || request.query?.userId || DEFAULT_USER_ID;
      const query = String(request.body?.query || '').trim();
      const category = String(request.body?.category || '').trim().slice(0, 24) || '职场协作';

      const profiles = await dbService.getPeopleProfiles(userId);
      const profile = profiles.find(p => p.id === id);
      if (!profile) return reply.code(404).send({ error: 'Person not found' });

      const logs = await dbService.getInteractionLogs(id);
      const generated = await chatService.generateScenarioSimulation({ profile, logs, query, category });

      const scenarioText = query || generated.title || '未命名场景';
      const card = {
        title: generated.title || scenarioText,
        category: generated.category || category,
        scenario: scenarioText,
        predicted_reaction: generated.predicted_reaction || '',
        strategy: generated.strategy || '',
        verdict: 'pending',
      };
      const sopData = {
        user_id: userId,
        title: `剧本｜${card.title}`.slice(0, 80),
        category: 'people',
        tags: ['scenario-lab', `person:${id}`, `scenario:${card.category}`],
        version: 'V1.0',
        content: buildScenarioCardContent(card),
      };
      const sopId = await dbService.saveSOP(sopData);
      return {
        item: {
          sop_id: sopId,
          sop_title: sopData.title,
          ...card,
          updated_at: new Date().toISOString(),
        },
      };
    } catch (err) {
      request.log.error(err);
      return sendApiError(reply, request, { error: 'Failed to generate scenario simulation', err, stage: err?.stage || 'llm_call' });
    }
  });

  fastify.patch('/people/:id/scenario-cards/:sopId', async (request, reply) => {
    try {
      const { id, sopId } = request.params;
      const userId = request.body?.userId || request.query?.userId || DEFAULT_USER_ID;
      const patch = request.body?.patch || {};
      const sops = await dbService.getSOPs(userId);
      const sop = (sops || []).find((s) => s.id === sopId);
      if (!sop) return reply.code(404).send({ error: 'Scenario card not found' });
      const current = parseScenarioCardFromSOP(sop);
      if (!current) return reply.code(400).send({ error: 'Invalid scenario card content' });
      const next = {
        title: patch.title ?? current.title,
        category: String(patch.category ?? current.category ?? '未分类').trim().slice(0, 24) || '未分类',
        scenario: patch.scenario ?? current.scenario,
        predicted_reaction: patch.predicted_reaction ?? current.predicted_reaction,
        strategy: patch.strategy ?? current.strategy,
        verdict: patch.verdict === 'accept' ? 'accept' : (patch.verdict === 'reject' ? 'reject' : current.verdict),
      };
      const updatedTags = ['scenario-lab', `person:${id}`, `scenario:${next.category}`];
      const data = {
        id: sopId,
        user_id: userId,
        title: `剧本｜${next.title}`.slice(0, 80),
        category: 'people',
        tags: updatedTags,
        version: sop.version || 'V1.0',
        content: buildScenarioCardContent(next),
      };
      const updatedId = await dbService.saveSOP(data);
      return { id: updatedId, item: { sop_id: updatedId, ...next, updated_at: new Date().toISOString() } };
    } catch (err) {
      request.log.error(err);
      reply.code(500).send({ error: 'Failed to update scenario card', detail: err?.message });
    }
  });

  fastify.delete('/people/:id/scenario-cards/:sopId', async (request, reply) => {
    try {
      const { id, sopId } = request.params;
      const userId = request.body?.userId || request.query?.userId || DEFAULT_USER_ID;
      const sops = await dbService.getSOPs(userId);
      const sop = (sops || []).find((s) => s.id === sopId);
      if (!sop) return reply.code(404).send({ error: 'Scenario card not found' });
      const tags = Array.isArray(sop.tags) ? sop.tags : [];
      const isScenarioCard = tags.includes('scenario-lab') && tags.includes(`person:${id}`);
      if (!isScenarioCard) return reply.code(400).send({ error: 'SOP is not a scenario card of this person' });
      await dbService.deleteSOP(sopId);
      return { ok: true, id: sopId };
    } catch (err) {
      request.log.error(err);
      reply.code(500).send({ error: 'Failed to delete scenario card', detail: err?.message });
    }
  });

  fastify.post('/people/:id/map-proposal/apply', async (request, reply) => {
    try {
      const { id } = request.params;
      const userId = request.body?.userId || request.query?.userId || DEFAULT_USER_ID;
      const proposal = request.body?.proposal || {};
      const profiles = await dbService.getPeopleProfiles(userId);
      const profile = profiles.find(p => p.id === id);
      if (!profile) return reply.code(404).send({ error: 'Person not found' });

      const existingPrivate = parsePrivateInfoToAnalysis(profile.private_info);
      const basePrivate = parsePrivateInfoObject(profile.private_info);
      const mergedTriggers = Array.from(new Set([...(profile.triggers || []), ...normalizeStringList(proposal.red_lights || [])]));
      const mergedPleasers = Array.from(new Set([...(profile.pleasers || []), ...normalizeStringList(proposal.green_lights || [])]));
      await dbService.updatePersonTriggersPleasers(id, mergedTriggers, mergedPleasers);

      const archiveNotes = normalizeStringList(proposal.archive_notes || []);
      const oldPatterns = String(existingPrivate?.behavioral_archive?.life_patterns || '').trim();
      const joinedPatterns = [oldPatterns, ...archiveNotes].filter(Boolean).join('\n');
      const observationTasks = Array.from(new Set([
        ...normalizeStringList(existingPrivate?.behavioral_archive?.observation_points || []),
        ...normalizeStringList(proposal.observation_tasks || []),
      ]));
      const nextPrivate = {
        ...(basePrivate || {}),
        behavioral_archive: {
          ...(existingPrivate?.behavioral_archive || {}),
          life_patterns: joinedPatterns,
          observation_points: observationTasks,
        },
      };
      await dbService.updatePersonPrivateInfo(id, JSON.stringify(nextPrivate));

      return {
        triggers: mergedTriggers,
        pleasers: mergedPleasers,
        behavioral_archive: nextPrivate.behavioral_archive,
      };
    } catch (err) {
      request.log.error(err);
      reply.code(500).send({ error: 'Failed to apply map proposal', detail: err?.message });
    }
  });

  // AI Verification Checklist (Iceberg layer)
  fastify.post('/people/verification-checklist', async (request, reply) => {
    try {
      const { personId, layerKey, force } = request.body || {};
      if (!personId || !layerKey) return reply.code(400).send({ error: 'Missing personId or layerKey' });

      const profiles = await dbService.getPeopleProfiles(request.body?.userId || request.query?.userId || DEFAULT_USER_ID);
      const profile = profiles.find(p => p.id === personId);
      if (!profile) return reply.code(404).send({ error: 'Person not found' });

      const analysis = parsePrivateInfoToAnalysis(profile.private_info);
      const layerData = analysis[layerKey];
      if (!layerData || typeof layerData !== 'object') return reply.code(400).send({ error: 'Invalid layerKey' });

      const layerTitleMap = {
        layer_1_core: '第一层：底层操作系统',
        layer_2_drive: '第二层：中间驱动层',
        layer_3_surface: '第三层：表层表现层',
      };
      const layerTitle = layerTitleMap[layerKey] || layerKey;

      const currentHash = sha256(layerData);
      const existing = analysis.verification_checklists?.[layerKey];
      if (!force && existing && existing.hash === currentHash && Array.isArray(existing.items)) {
        return { items: existing.items, hash: existing.hash, reused: true };
      }

      const logs = await dbService.getInteractionLogs(personId);
      const result = await chatService.generateVerificationChecklist({
        profile,
        layerKey,
        layerTitle,
        layerData,
        logs,
      });

      const next = {
        ...analysis,
        verification_checklists: {
          ...(analysis.verification_checklists || {}),
          [layerKey]: {
            hash: currentHash,
            items: Array.isArray(result.items) ? result.items : [],
            generated_at: new Date().toISOString(),
          },
        },
      };

      await dbService.updatePersonPrivateInfo(personId, JSON.stringify(next));
      return { items: next.verification_checklists[layerKey].items, hash: currentHash, reused: false };
    } catch (err) {
      request.log.error(err);
      return sendApiError(reply, request, { error: 'Failed to generate verification checklist', err, stage: err?.stage || 'llm_call' });
    }
  });

  // Interaction Logs
  fastify.get('/interaction/:personId', async (request, reply) => {
    const { personId } = request.params;
    const logs = await dbService.getInteractionLogs(personId);
    return logs;
  });

  fastify.post('/interaction/create', async (request, reply) => {
    try {
      const logData = request.body;
      const id = await dbService.saveInteractionLog(logData);
      let proposal = null;
      try {
        const personId = logData?.person_id;
        if (personId) {
          const profiles = await dbService.getPeopleProfiles(request.body?.userId || request.query?.userId || DEFAULT_USER_ID);
          const profile = profiles.find((p) => p.id === personId);
          if (profile) {
            const logs = await dbService.getInteractionLogs(personId);
            const latest = (logs || []).find((l) => String(l.id) === String(id)) || logs?.[0];
            if (latest) {
              proposal = await chatService.generateMapPatchProposal({ profile, log: latest });
            }
          }
        }
      } catch (e) {
        request.log.warn({ msg: 'generateMapPatchProposal failed', error: e?.message, logId: id });
      }
      return { id, message: "Interaction Log Saved Successfully", proposal };
    } catch (err) {
      request.log.error(err);
      reply.code(500).send({ error: 'Failed to save Interaction Log' });
    }
  });

  fastify.patch('/interaction/:logId', async (request, reply) => {
    try {
      const { logId } = request.params;
      const updates = request.body || {};
      const allow = ['event_date', 'event_context', 'my_behavior', 'their_reaction', 'relationship_change', 'ai_analysis'];
      const safe = {};
      allow.forEach((k) => {
        if (Object.prototype.hasOwnProperty.call(updates, k)) safe[k] = updates[k];
      });
      if (Object.keys(safe).length === 0) return reply.code(400).send({ error: 'No valid fields to update' });
      await dbService.updateInteractionLog(logId, safe);
      return { id: logId, message: 'Interaction Log Updated Successfully' };
    } catch (err) {
      request.log.error(err);
      reply.code(500).send({ error: 'Failed to update Interaction Log', detail: err?.message });
    }
  });

  fastify.delete('/interaction/:logId', async (request, reply) => {
    try {
      const { logId } = request.params;
      const deleted = await dbService.deleteInteractionLog(logId);
      if (!deleted) return reply.code(404).send({ error: 'Log not found' });
      return { id: deleted.id, person_id: deleted.person_id, message: 'Interaction Log Deleted Successfully' };
    } catch (err) {
      request.log.error(err);
      reply.code(500).send({ error: 'Failed to delete Interaction Log', detail: err?.message });
    }
  });

  fastify.post('/interaction/parse-create', async (request, reply) => {
    try {
      const { person_id, text, default_date, userId } = request.body || {};
      if (!person_id) return reply.code(400).send({ error: 'person_id is required' });
      if (!text || !String(text).trim()) return reply.code(400).send({ error: 'text is required' });

      const uid = userId || DEFAULT_USER_ID;
      const profiles = await dbService.getPeopleProfiles(uid);
      const profile = profiles.find((p) => p.id === person_id);
      if (!profile) return reply.code(404).send({ error: 'Person not found' });

      const client = secretaryService.getOpenAIClientOrNull ? secretaryService.getOpenAIClientOrNull() : null;
      if (!client) return reply.code(503).send({ error: 'AI service unavailable', detail: 'OpenAI client not initialized' });

      const fallbackDate = (() => {
        const d = default_date ? new Date(String(default_date)) : new Date();
        if (Number.isNaN(d.getTime())) return new Date().toISOString().slice(0, 10);
        return d.toISOString().slice(0, 10);
      })();

      const prompt = `你是“互动记录结构化助手”。请从用户输入中抽取1条或多条互动记录。
要求：
1) 只输出 JSON，不要 markdown。
2) 输出格式：{"logs":[{...}]}
3) logs 数组可为 1 条或多条；若文本里包含多次互动，请拆分。
4) 每条必须含字段：
   - event_date: YYYY-MM-DD（不确定时用 ${fallbackDate}）
   - event_context: 场景摘要（<= 30字）
   - my_behavior: 我的行为/表达
   - their_reaction: 对方反应/反馈
   - relationship_change: -10 到 10 的整数（未知时 0）
   - ai_analysis: 可选简短分析（<= 80字）
5) 不要杜撰细节；不确定可概括但要合理。

人物信息：
- 姓名：${profile.name}
- 身份：${profile.identity || '未知'}
- 关系强度：${profile.relationship_strength}

用户原文：
${String(text).trim()}
`;

      const completion = await client.chat.completions.create({
        model: secretaryService.getModel ? secretaryService.getModel() : 'gpt-3.5-turbo',
        messages: [{ role: 'system', content: prompt }],
        temperature: 0.2,
      });
      const content = completion?.choices?.[0]?.message?.content || '{}';
      const parsed = parseJsonObject(content, 'Interaction log extraction output is not valid JSON');
      const logs = Array.isArray(parsed?.logs) ? parsed.logs : [];
      if (!logs.length) return reply.code(422).send({ error: 'No interaction logs extracted' });

      const normalizeDate = (v) => {
        const raw = String(v || '').trim();
        if (!raw) return fallbackDate;
        const d = new Date(raw);
        if (Number.isNaN(d.getTime())) return fallbackDate;
        return d.toISOString().slice(0, 10);
      };
      const toInt = (v) => {
        const n = Number(v);
        if (!Number.isFinite(n)) return 0;
        return Math.max(-10, Math.min(10, Math.round(n)));
      };

      const createdIds = [];
      const createdLogs = [];
      for (const item of logs) {
        const payload = {
          person_id,
          event_date: normalizeDate(item?.event_date),
          event_context: String(item?.event_context || '').trim() || '互动记录',
          my_behavior: String(item?.my_behavior || '').trim() || '（未明确）',
          their_reaction: String(item?.their_reaction || '').trim() || '（未明确）',
          relationship_change: toInt(item?.relationship_change),
          ai_analysis: String(item?.ai_analysis || '').trim(),
        };
        const id = await dbService.saveInteractionLog(payload);
        createdIds.push(id);
        createdLogs.push({ id, ...payload });
      }

      // 先秒回：保证 parse-create 不被后续 AI 任务阻塞
      const responsePayload = {
        count: createdIds.length,
        ids: createdIds,
        logs: createdLogs,
        proposals: [],
        proposal_status: 'pending',
        message: `已添加 ${createdIds.length} 条互动记录`,
      };
      reply.send(responsePayload);

      // proposal 改为后台异步任务，不影响接口响应
      setImmediate(async () => {
        try {
          const latestLogs = await dbService.getInteractionLogs(person_id);
          const byId = new Map((latestLogs || []).map((l) => [String(l.id), l]));
          for (const id of createdIds) {
            const log = byId.get(String(id));
            if (!log) continue;
            await chatService.generateMapPatchProposal({ profile, log });
          }
        } catch (e) {
          request.log.warn({ msg: 'bulk generateMapPatchProposal failed (async)', error: e?.message, person_id });
        }
      });
      return;
    } catch (err) {
      request.log.error(err);
      return sendApiError(reply, request, { statusCode: err?.stage === 'json_parse' ? 502 : 500, error: 'Failed to parse and create interaction logs', err, stage: err?.stage || 'llm_call' });
    }
  });

  // Generate Interaction Review
  fastify.post('/interaction/:logId/review', async (request, reply) => {
    try {
        const { logId } = request.params;
        const { personId } = request.body;
        
        const logs = await dbService.getInteractionLogs(personId);
        const log = logs.find(l => l.id == logId);
        
        if (!log) return reply.code(404).send({ error: 'Log not found' });
        
        // If review exists, return it
        if (log.ai_review) return { review: log.ai_review };

        const profiles = await dbService.getPeopleProfiles(request.body?.userId || request.query?.userId || DEFAULT_USER_ID);
        const profile = profiles.find(p => p.id === personId);
        
        if (!profile) return reply.code(404).send({ error: 'Person not found' });

        const result = await chatService.generateInteractionReview({ profile, log });
        
        // Save review
        if (result.review) {
            await dbService.updateInteractionLog(logId, { ai_review: result.review });
        }
        
        return result;
      } catch (err) {
        request.log.error(err);
        return sendApiError(reply, request, { error: 'Review generation failed', err, stage: err?.stage || 'llm_call' });
      }
  });

  // --- Real Scene Review Routes ---

  fastify.get('/review/list/:userId', async (request, reply) => {
      const { userId } = request.params;
      const sessions = await dbService.getReviewSessions(userId);
      return sessions;
  });

  fastify.post('/review/create', async (request, reply) => {
      try {
          const sessionData = request.body;
          const id = await dbService.saveReviewSession(sessionData);
          return { id, message: "Review Session Created" };
      } catch (err) {
          request.log.error(err);
          reply.code(500).send({ error: 'Failed to create review session' });
      }
  });

  fastify.post('/review/chat', async (request, reply) => {
      try {
          const { userId, sessionId, userInput } = request.body;
          
          // 1. Get Session
          const session = await dbService.getReviewSession(sessionId);
          if (!session) return reply.code(404).send({ error: "Session not found" });

          // 2. Process Interaction
          const history = session.messages || [];
          const aiResponse = await chatService.processReviewInteraction({ userId, sessionId, userInput, history });

          // 3. Update Session with new messages
          const updatedMessages = [
              ...history,
              { role: 'user', content: userInput, timestamp: new Date() },
              aiResponse
          ];

          const updates = {
              id: sessionId,
              messages: updatedMessages
          };

          // 4. If summary generated, update status and summary data
          if (aiResponse.type === 'summary_card' && aiResponse.summaryData) {
              updates.status = 'completed';
              updates.summaryData = aiResponse.summaryData;
              // Determine result based on 'actual' field simply? No, AI didn't return success/fail explicitly.
              // Let's assume 'success' for now or leave it as is. 
              // Or we can ask AI to output result status too.
              // For now, let's just mark completed.
          } else {
              updates.status = 'pending';
          }

          await dbService.saveReviewSession(updates);

          return aiResponse;
      } catch (err) {
          request.log.error(err);
          return sendApiError(reply, request, { error: 'Review chat failed', err, stage: err?.stage || 'llm_call' });
      }
  });

  fastify.post('/review/link-person', async (request, reply) => {
      try {
          const { reviewId, personId } = request.body;
          const session = await dbService.getReviewSession(reviewId);
          if (!session) return reply.code(404).send({ error: "Session not found" });

          // Calculate relationship change from summary data if available
          let relationshipChange = 0;
          if (session.summaryData && session.summaryData.relationship_change) {
              relationshipChange = parseInt(session.summaryData.relationship_change) || 0;
          }

          // Create interaction log
          const logData = {
              person_id: personId,
              event_date: new Date().toISOString().split('T')[0],
              event_context: `【真实复盘】${session.title}`,
              my_behavior: "进行了深度复盘",
              their_reaction: "（复盘记录）",
              relationship_change: relationshipChange,
              ai_analysis: session.summaryData ? JSON.stringify(session.summaryData) : "查看复盘详情",
              ai_review: `关联的复盘会话ID: ${reviewId}\n\n${session.messages.map(m => `${m.role}: ${m.content}`).join('\n')}`
          };

          await dbService.saveInteractionLog(logData);
          return { message: "Linked successfully", relationshipChange };
      } catch (err) {
          request.log.error(err);
          reply.code(500).send({ error: 'Link person failed' });
      }
  });

  fastify.post('/review/save-sop-draft', async (request, reply) => {
      try {
          const { reviewId, summaryData } = request.body;
          
          // Use AI to generate better SOP content
          const sopContent = await chatService.generateSOPFromReview(summaryData);
          
          const sopData = {
              title: sopContent ? sopContent.title : `[草稿] 基于“${summaryData.target}”的复盘经验`,
              category: sopContent ? sopContent.category : '经验沉淀',
              tags: sopContent ? [...sopContent.tags, '复盘转化'] : ['复盘转化', '草稿'],
              version: '0.1',
              content: sopContent ? `## 来源复盘\nID: ${reviewId}\n\n${sopContent.content}` : `## 来源复盘\nID: ${reviewId}\n\n## 亮点 (Keep)\n${summaryData.keep.map(i=>`- ${i}`).join('\n')}\n\n## 不足 (Improve)\n${summaryData.improve.map(i=>`- ${i}`).join('\n')}\n\n## 行动点 (Action)\n${summaryData.action.map(i=>`- ${i}`).join('\n')}`,
              user_id: request.body?.userId || request.query?.userId || DEFAULT_USER_ID
          };

          const id = await dbService.saveSOP(sopData);
          return { id, message: "SOP Draft Saved" };
      } catch (err) {
          request.log.error(err);
          return sendApiError(reply, request, { error: 'Save SOP draft failed', err, stage: err?.stage || 'llm_call' });
      }
  });

  fastify.post('/sop/analyze', async (request, reply) => {
      try {
          const { content } = request.body;
          const result = await chatService.analyzeSOPContent(content);
          return result;
      } catch (err) {
          request.log.error(err);
          return sendApiError(reply, request, { error: 'SOP analysis failed', err, stage: err?.stage || 'llm_call' });
      }
  });

  fastify.get('/user/stats/:userId', async (request, reply) => {
      const { userId } = request.params;
      const stats = await dbService.getUserStats(userId);
      return stats;
  });

  fastify.post('/npc/relation/create', async (request, reply) => {
      try {
          const relationData = request.body;
          const id = await dbService.saveNPCRelation(relationData);
          return { id, message: "Relation Established" };
      } catch (err) {
          request.log.error(err);
          reply.code(500).send({ error: 'Failed to create NPC relation' });
      }
  });

  fastify.get('/npc/relation/list/:userId', async (request, reply) => {
      const { userId } = request.params;
      const relations = await dbService.getNPCRelations(userId);
      return relations;
  });

  // Data Backup
  fastify.get('/backup/export', async (request, reply) => {
    try {
      const { userId } = request.query;
      // Default to configured local user if not provided (for dev convenience)
      const uid = userId || DEFAULT_USER_ID;
      const data = await dbService.getAllUserData(uid);
      let whiteboardData = {
        whiteboards: [],
        whiteboard_assets: [],
        whiteboard_document_refs: [],
      };
      try {
        whiteboardData = await whiteboardService.getBackupData(uid);
      } catch (_whiteboardError) {
        // Keep the existing backup endpoint compatible before the additive
        // whiteboard migration is deployed.
        request.log.warn({ event: 'whiteboard_backup_export_skipped' }, 'Whiteboard backup data is unavailable');
      }
      
      reply
        .header('Content-Type', 'application/json')
        .header('Content-Disposition', `attachment; filename="backup-${uid}-${new Date().toISOString().split('T')[0]}.json"`)
        .send({
          ...(data || {}),
          ...whiteboardData,
          tables: {
            ...(data?.tables || {}),
            ...whiteboardData,
          },
        });
    } catch (err) {
      request.log.error(err);
      reply.code(500).send({ error: 'Backup export failed' });
    }
  });

  // Standalone Excalidraw whiteboards. The application currently uses one
  // configured local account, so routes consistently scope data to the same
  // DEFAULT_USER_ID used by documents and planners.
  fastify.get('/whiteboards', async (request, reply) => {
    try {
      const userId = String(request.query?.userId || DEFAULT_USER_ID);
      return await whiteboardService.listWhiteboards(userId);
    } catch (error) {
      return sendWhiteboardRouteError(reply, request, error);
    }
  });

  fastify.post('/whiteboards', async (request, reply) => {
    try {
      const body = request.body || {};
      const result = await whiteboardService.createWhiteboard({
        userId: String(body.userId || body.user_id || DEFAULT_USER_ID),
        title: body.title,
        scene: body.scene || body.scene_json,
      });
      return reply.code(201).send(result);
    } catch (error) {
      return sendWhiteboardRouteError(reply, request, error);
    }
  });

  fastify.get('/whiteboards/:id', async (request, reply) => {
    try {
      const userId = String(request.query?.userId || DEFAULT_USER_ID);
      return await whiteboardService.getWhiteboard(request.params.id, userId);
    } catch (error) {
      return sendWhiteboardRouteError(reply, request, error);
    }
  });

  fastify.get('/whiteboards/:id/meta', async (request, reply) => {
    try {
      const userId = String(request.query?.userId || DEFAULT_USER_ID);
      return await whiteboardService.getWhiteboardMetadata(request.params.id, userId);
    } catch (error) {
      return sendWhiteboardRouteError(reply, request, error);
    }
  });

  fastify.patch('/whiteboards/:id', async (request, reply) => {
    try {
      const body = request.body || {};
      const result = await whiteboardService.updateWhiteboard({
        id: request.params.id,
        userId: String(body.userId || body.user_id || DEFAULT_USER_ID),
        title: body.title,
        scene: body.scene || body.scene_json,
        expectedRevision: body.expected_revision ?? body.expectedRevision,
      });
      reply.header('ETag', `"${result.content_revision}"`);
      return result;
    } catch (error) {
      return sendWhiteboardRouteError(reply, request, error);
    }
  });

  fastify.post('/whiteboards/:id/duplicate', async (request, reply) => {
    try {
      const body = request.body || {};
      const result = await whiteboardService.duplicateWhiteboard({
        id: request.params.id,
        userId: String(body.userId || body.user_id || DEFAULT_USER_ID),
        title: body.title,
      });
      return reply.code(201).send(result);
    } catch (error) {
      return sendWhiteboardRouteError(reply, request, error);
    }
  });

  fastify.get('/whiteboards/:id/references', async (request, reply) => {
    try {
      const userId = String(request.query?.userId || DEFAULT_USER_ID);
      return await whiteboardService.getReferences(request.params.id, userId);
    } catch (error) {
      return sendWhiteboardRouteError(reply, request, error);
    }
  });

  fastify.delete('/whiteboards/:id', async (request, reply) => {
    try {
      const userId = String(request.query?.userId || DEFAULT_USER_ID);
      return await whiteboardService.deleteWhiteboard({ id: request.params.id, userId });
    } catch (error) {
      return sendWhiteboardRouteError(reply, request, error);
    }
  });

  fastify.post('/whiteboards/:id/assets', async (request, reply) => {
    try {
      const part = await request.file();
      if (!part) return reply.code(400).send({ error: '没有上传图片', code: 'WHITEBOARD_ASSET_MISSING' });
      const buffer = await part.toBuffer();
      if (buffer.length === 0) return reply.code(400).send({ error: '上传图片为空', code: 'WHITEBOARD_ASSET_EMPTY' });
      if (buffer.length > MANAGED_IMAGE_MAX_BYTES) {
        return reply.code(413).send({ error: '图片超过 15MB 限制', code: 'WHITEBOARD_ASSET_TOO_LARGE' });
      }
      const declaredMimeType = IMAGE_MIME_ALIASES.get(normalizeMimeType(part.mimetype));
      const detectedMimeType = detectRasterMimeType(buffer);
      if (!declaredMimeType || !detectedMimeType || declaredMimeType !== detectedMimeType) {
        return reply.code(415).send({ error: '图片格式无效或与声明类型不一致', code: 'INVALID_WHITEBOARD_ASSET' });
      }
      const fileId = String(request.query?.fileId || part.fields?.fileId?.value || '').trim();
      const userId = String(request.query?.userId || part.fields?.userId?.value || DEFAULT_USER_ID);
      const contentSha256 = crypto.createHash('sha256').update(buffer).digest('hex');
      const result = await whiteboardService.putAsset({
        id: request.params.id,
        userId,
        fileId,
        buffer,
        mimeType: detectedMimeType,
        sha256: contentSha256,
        metadata: {
          created: Number(request.query?.created || part.fields?.created?.value) || Date.now(),
          fileName: sanitizeUploadFileName(part.filename),
        },
      });
      return reply.code(201).send({
        ...result,
        url: `/api/whiteboards/${encodeURIComponent(request.params.id)}/assets/${encodeURIComponent(fileId)}`,
      });
    } catch (error) {
      if (MULTIPART_LIMIT_ERROR_CODES.has(error?.code)) {
        return reply.code(413).send({ error: '图片超过 15MB 限制', code: 'WHITEBOARD_ASSET_TOO_LARGE' });
      }
      return sendWhiteboardRouteError(reply, request, error);
    }
  });

  fastify.get('/whiteboards/:id/assets/:fileId', async (request, reply) => {
    try {
      const userId = String(request.query?.userId || DEFAULT_USER_ID);
      const asset = await whiteboardService.getAsset({
        id: request.params.id,
        userId,
        fileId: request.params.fileId,
      });
      if (!asset) return reply.code(404).send({ error: '白板图片不存在', code: 'WHITEBOARD_ASSET_NOT_FOUND' });
      return reply
        .header('Content-Type', asset.mime_type)
        .header('Content-Length', String(asset.buffer.length))
        .header('ETag', `"${asset.sha256}"`)
        .header('Cache-Control', 'private, no-store')
        .header('X-Content-Type-Options', 'nosniff')
        .send(asset.buffer);
    } catch (error) {
      return sendWhiteboardRouteError(reply, request, error);
    }
  });

  fastify.put('/whiteboards/:id/preview', async (request, reply) => {
    try {
      const part = await request.file();
      if (!part) return reply.code(400).send({ error: '没有上传缩略图', code: 'WHITEBOARD_PREVIEW_MISSING' });
      const buffer = await part.toBuffer();
      const detectedMimeType = detectRasterMimeType(buffer);
      if (detectedMimeType !== 'image/png') {
        return reply.code(415).send({ error: '缩略图必须为 PNG', code: 'INVALID_WHITEBOARD_PREVIEW' });
      }
      const revision = request.query?.revision || part.fields?.revision?.value;
      const userId = String(request.query?.userId || part.fields?.userId?.value || DEFAULT_USER_ID);
      return await whiteboardService.putPreview({
        id: request.params.id,
        userId,
        revision,
        buffer,
      });
    } catch (error) {
      if (MULTIPART_LIMIT_ERROR_CODES.has(error?.code)) {
        return reply.code(413).send({ error: '缩略图超过上传限制', code: 'WHITEBOARD_PREVIEW_TOO_LARGE' });
      }
      return sendWhiteboardRouteError(reply, request, error);
    }
  });

  fastify.get('/whiteboards/:id/preview', async (request, reply) => {
    try {
      const userId = String(request.query?.userId || DEFAULT_USER_ID);
      const preview = await whiteboardService.getPreview({ id: request.params.id, userId });
      if (!preview) return reply.code(404).send({ error: '白板尚无缩略图', code: 'WHITEBOARD_PREVIEW_NOT_FOUND' });
      return reply
        .header('Content-Type', 'image/png')
        .header('Content-Length', String(preview.buffer.length))
        .header('ETag', `"whiteboard-${request.params.id}-${preview.revision}"`)
        .header('Cache-Control', 'private, no-store')
        .header('X-Content-Type-Options', 'nosniff')
        .send(preview.buffer);
    } catch (error) {
      return sendWhiteboardRouteError(reply, request, error);
    }
  });

  fastify.get('/secretary/daily/:userId', async (request, reply) => {
    try {
      const { userId } = request.params;
      const refresh = String((request.query || {}).refresh || '') === '1';
      const data = await secretaryService.getSecretaryDaily({ userId, refresh });
      return data;
    } catch (err) {
      request.log.error(err);
      return sendApiError(reply, request, { error: 'Failed to generate secretary reminders', err, stage: err?.stage || 'llm_call' });
    }
  });

  // File Upload
  fastify.post('/upload', async (request, reply) => {
    const kind = String((request.query || {}).kind || '').trim().toLowerCase();
    if (kind && kind !== 'image') {
      return reply.code(400).send({ error: 'Invalid upload kind' });
    }

    try {
      const data = await request.file();
      if (!data) {
        return reply.code(400).send({ error: 'No file uploaded' });
      }

      const buffer = await data.toBuffer();
      if (buffer.length === 0) {
        return reply.code(400).send({ error: 'Uploaded file is empty' });
      }

      const fileName = sanitizeUploadFileName(data.filename);
      const declaredMimeType = normalizeMimeType(data.mimetype);
      let mimeType = declaredMimeType;

      if (kind === 'image') {
        if (buffer.length > MANAGED_IMAGE_MAX_BYTES) {
          return reply.code(413).send({ error: 'File exceeds upload size limit' });
        }
        const allowedMimeType = IMAGE_MIME_ALIASES.get(declaredMimeType);
        if (!allowedMimeType) {
          return reply.code(415).send({ error: 'Unsupported image type' });
        }
        const detectedMimeType = detectRasterMimeType(buffer);
        if (!detectedMimeType || detectedMimeType !== allowedMimeType) {
          return reply.code(415).send({ error: 'Image content does not match its declared MIME type' });
        }
        mimeType = detectedMimeType;
      }

      const byteSize = buffer.length;
      const contentSha256 = crypto.createHash('sha256').update(buffer).digest('hex');
      let objectKey;
      let url;
      if (kind === 'image') {
        const extension = IMAGE_EXTENSION_BY_MIME.get(mimeType);
        if (!extension) {
          return reply.code(415).send({ error: 'Unsupported image type' });
        }
        // Raster resources are immutable and content-addressed. Re-importing
        // the same bytes therefore reuses the same object instead of creating
        // one object per cancelled or retried import.
        objectKey = `${MANAGED_IMAGE_OBJECT_PREFIX}${contentSha256}.${extension}`;
        await dbService.putMindMapImage(buffer, objectKey, mimeType);
        // Never return a storage-provider URL for managed assets. This
        // same-origin route remains behind the application's /api auth guard.
        url = `/api/mindmap/image-assets/${contentSha256}.${extension}`;
      } else {
        // Generic uploads retain the legacy collision-safe random-key contract.
        const storageKey = crypto.randomUUID();
        url = await dbService.uploadFile(buffer, storageKey, mimeType);
      }

      return {
        url,
        ...(objectKey === undefined ? {} : { objectKey }),
        fileName,
        mimeType,
        byteSize,
        sha256: contentSha256,
      };
    } catch (err) {
      if (MULTIPART_LIMIT_ERROR_CODES.has(err?.code)) {
        return reply.code(413).send({ error: 'File exceeds upload size limit' });
      }
      if (err?.code === 'FST_INVALID_MULTIPART_CONTENT_TYPE') {
        return reply.code(400).send({ error: 'No file uploaded' });
      }

      // Do not log exception messages here: storage errors can contain local
      // paths, object keys, or signed query parameters. This fixed event is
      // enough to correlate a server failure without leaking those values.
      request.log.error({ event: 'upload_failed', kind: kind || 'file' }, 'Upload failed');
      return reply.code(500).send({ error: 'Upload failed' });
    }
  });

  fastify.get('/mindmap/image-assets/:resourceName', async (request, reply) => {
    const resourceName = String(request.params?.resourceName || '');
    const match = MANAGED_IMAGE_RESOURCE_NAME.exec(resourceName);
    if (!match) {
      return reply.code(400).send({ error: 'Invalid image resource name' });
    }

    const [, expectedSha256, extension] = match;
    const expectedMimeType = IMAGE_MIME_BY_EXTENSION.get(extension);
    const objectKey = `${MANAGED_IMAGE_OBJECT_PREFIX}${resourceName}`;
    try {
      const stored = await dbService.getMindMapImage(objectKey);
      if (!stored) return reply.code(404).send({ error: 'Image asset not found' });

      const buffer = Buffer.isBuffer(stored.buffer)
        ? stored.buffer
        : Buffer.from(stored.buffer || []);
      if (buffer.length === 0 || buffer.length > MANAGED_IMAGE_MAX_BYTES) {
        request.log.error(
          { event: 'managed_image_integrity_failed' },
          'Managed image failed integrity validation',
        );
        return reply.code(500).send({ error: 'Image asset unavailable' });
      }
      const detectedMimeType = detectRasterMimeType(buffer);
      const actualSha256 = crypto.createHash('sha256').update(buffer).digest('hex');
      if (
        !expectedMimeType
        || detectedMimeType !== expectedMimeType
        || actualSha256 !== expectedSha256
      ) {
        request.log.error(
          { event: 'managed_image_integrity_failed' },
          'Managed image failed integrity validation',
        );
        return reply.code(500).send({ error: 'Image asset unavailable' });
      }

      return reply
        .header('Content-Type', detectedMimeType)
        .header('Content-Length', String(buffer.length))
        .header('ETag', `"${actualSha256}"`)
        .header('Cache-Control', 'private, no-store')
        .header('X-Content-Type-Options', 'nosniff')
        .send(buffer);
    } catch (_error) {
      // Storage exceptions may contain bucket paths, object keys, or signed
      // credentials. Log only a fixed event and return a stable response.
      request.log.error(
        { event: 'managed_image_read_failed' },
        'Managed image read failed',
      );
      return reply.code(500).send({ error: 'Image asset unavailable' });
    }
  });

  // Init DB (for dev)

  // Init DB (for dev)
}

module.exports = routes;
