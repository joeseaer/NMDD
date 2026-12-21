const { createClient } = require('@supabase/supabase-js');
const { ChromaClient } = require('chromadb');
const { DEFAULT_USER_ID } = require('../config/currentUser');
const crypto = require('crypto');

const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_SERVICE_KEY;

let supabase = null;
if (supabaseUrl && supabaseKey) {
  supabase = createClient(supabaseUrl, supabaseKey);
}

const chromaClient = new ChromaClient({
  path: process.env.CHROMA_URL || 'http://localhost:8000',
});

let scenesCollection = null;
let sopCollection = null;

const MANAGED_IMAGE_BUCKET = 'mindmap-images';
const MANAGED_IMAGE_BUCKET_OPTIONS = Object.freeze({
  public: false,
  fileSizeLimit: 15 * 1024 * 1024,
  allowedMimeTypes: ['image/gif', 'image/jpeg', 'image/png', 'image/webp'],
});
let managedImageStorageReady = false;

const SMART_DOC_JSON_PREFIX = '<!-- smart-document-json:';
const SMART_DOC_JSON_SUFFIX = '-->';

const normalizeContentJson = (value) => {
  if (!value) return null;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && parsed.type === 'doc' ? parsed : null;
    } catch {
      return null;
    }
  }
  return value && typeof value === 'object' && value.type === 'doc' ? value : null;
};

const unpackSmartDocumentContent = (value) => {
  const rawContent = typeof value === 'string' ? value : '';
  if (!rawContent.startsWith(SMART_DOC_JSON_PREFIX)) {
    return { content: rawContent, contentJson: null };
  }

  const endIndex = rawContent.indexOf(SMART_DOC_JSON_SUFFIX);
  if (endIndex < 0) return { content: rawContent, contentJson: null };

  const encoded = rawContent.slice(SMART_DOC_JSON_PREFIX.length, endIndex).trim();
  const content = rawContent.slice(endIndex + SMART_DOC_JSON_SUFFIX.length).replace(/^\r?\n/, '');

  try {
    const decoded = Buffer.from(encoded, 'base64').toString('utf8');
    return {
      content,
      contentJson: normalizeContentJson(decoded),
    };
  } catch {
    return { content: rawContent, contentJson: null };
  }
};

const packSmartDocumentContent = (content, contentJson) => {
  const normalizedJson = normalizeContentJson(contentJson);
  if (!normalizedJson) return content;

  const encoded = Buffer.from(JSON.stringify(normalizedJson), 'utf8').toString('base64');
  return `${SMART_DOC_JSON_PREFIX}${encoded}${SMART_DOC_JSON_SUFFIX}\n${content || ''}`;
};

const DEFAULT_DOCUMENT_SCHEMA_VERSION = 1;
const DOCUMENT_RELIABILITY_FIELDS = ['content_schema_version', 'content_revision'];
const SOP_HIERARCHY_FIELDS = ['parent_id', 'sort_order', 'structure_updated_at'];

const getDatabaseErrorText = (error) => (
  [error?.message, error?.details, error?.hint].filter(Boolean).join(' ')
);

const escapeRegExp = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const errorMentionsColumn = (error, field) => {
  const code = String(error?.code || '').toUpperCase();
  const message = getDatabaseErrorText(error);
  const escapedField = escapeRegExp(field);

  if (code === 'PGRST204') {
    return (
      /schema cache/i.test(message) &&
      new RegExp(`(?:could not find\\s+)?['\"]${escapedField}['\"]\\s+column\\b`, 'i').test(message)
    );
  }

  if (code === '42703') {
    return new RegExp(
      `\\bcolumn\\s+(?:(?:['\"]?[^\\s.'\"]+['\"]?)\\.)?['\"]?${escapedField}['\"]?\\s+does not exist\\b`,
      'i'
    ).test(message);
  }

  return false;
};

const isMissingContentJsonColumn = (error) => errorMentionsColumn(error, 'content_json');

const isMissingDocumentReliabilityColumn = (error) => (
  DOCUMENT_RELIABILITY_FIELDS.some((field) => errorMentionsColumn(error, field))
);

const isMissingSopHierarchyColumn = (error) => (
  SOP_HIERARCHY_FIELDS.some((field) => errorMentionsColumn(error, field))
);

const stripDocumentReliabilityFields = (payload) => {
  const next = { ...(payload || {}) };
  DOCUMENT_RELIABILITY_FIELDS.forEach((field) => delete next[field]);
  return next;
};

const stripSopHierarchyFields = (payload) => {
  const next = { ...(payload || {}) };
  SOP_HIERARCHY_FIELDS.forEach((field) => delete next[field]);
  return next;
};

const normalizePositiveInteger = (value, fallback = null) => {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : fallback;
};

const normalizeDocumentSchemaVersion = (value) => (
  normalizePositiveInteger(value, DEFAULT_DOCUMENT_SCHEMA_VERSION)
);

const normalizeExpectedRevision = (sopData = {}) => {
  const provided = Object.prototype.hasOwnProperty.call(sopData, 'expected_revision')
    ? sopData.expected_revision
    : sopData.expectedRevision;
  if (provided === undefined || provided === null || provided === '') return null;
  const revision = normalizePositiveInteger(provided, null);
  if (revision === null) {
    const error = new Error('expected_revision must be a positive integer');
    error.name = 'SopRevisionValidationError';
    error.code = 'INVALID_EXPECTED_REVISION';
    error.statusCode = 400;
    throw error;
  }
  return revision;
};

class SopRevisionConflictError extends Error {
  constructor({ id, expectedRevision, currentRevision, contentSchemaVersion }) {
    super(`SOP ${id} changed after revision ${expectedRevision}`);
    this.name = 'SopRevisionConflictError';
    this.code = 'SOP_REVISION_CONFLICT';
    this.statusCode = 409;
    this.sopId = id;
    this.expectedRevision = expectedRevision;
    this.currentRevision = currentRevision;
    this.contentSchemaVersion = contentSchemaVersion;
  }
}

class SopNotFoundError extends Error {
  constructor(id) {
    super(`SOP ${id} was not found`);
    this.name = 'SopNotFoundError';
    this.code = 'SOP_NOT_FOUND';
    this.statusCode = 404;
    this.sopId = id;
  }
}

class SopHierarchyError extends Error {
  constructor(message, { code = 'INVALID_SOP_HIERARCHY', statusCode = 400, sopId } = {}) {
    super(message);
    this.name = 'SopHierarchyError';
    this.code = code;
    this.statusCode = statusCode;
    this.sopId = sopId;
  }
}

const SOP_METADATA_FIELDS = [
  'domain',
  'research_type',
  'research_status',
  'promoted_to_life',
  'promoted_at',
  'promoted_from_sop_id',
];

const VALID_SOP_DOMAINS = new Set(['life', 'research']);
const VALID_RESEARCH_TYPES = new Set(['document', 'idea', 'meeting']);
const VALID_RESEARCH_STATUSES = new Set(['seed', 'to_verify', 'absorbed', 'paused']);

const isMissingSopMetadataColumn = (error) => (
  SOP_METADATA_FIELDS.some((field) => errorMentionsColumn(error, field))
);

const stripSopMetadataFields = (payload) => {
  const next = { ...(payload || {}) };
  SOP_METADATA_FIELDS.forEach((field) => {
    delete next[field];
  });
  return next;
};

const SYSTEM_TAG_PREFIXES = [
  'domain:',
  'research_type:',
  'research_status:',
  'promoted_to_life:',
  'promoted_from:',
];

const normalizeSopTags = (tags) => (
  Array.isArray(tags) ? tags.map((tag) => String(tag || '').trim()).filter(Boolean) : []
);

const stripSopSystemTags = (tags) => (
  normalizeSopTags(tags).filter((tag) => !SYSTEM_TAG_PREFIXES.some((prefix) => tag.startsWith(prefix)))
);

const getSopTagValue = (tags, prefix) => {
  const tag = normalizeSopTags(tags).find((item) => item.startsWith(prefix));
  return tag ? tag.slice(prefix.length) : '';
};

const canStripSopMetadataFallback = (payload = {}) => {
  const domain = normalizeSopDomain(payload.domain);
  return (
    domain === 'life' &&
    !payload.research_type &&
    !payload.research_status &&
    !payload.promoted_to_life &&
    !payload.promoted_at &&
    !payload.promoted_from_sop_id
  );
};

const withSopMetadataFallbackTags = (payload = {}) => {
  const domain = normalizeSopDomain(payload.domain);
  const researchType = normalizeResearchType(payload.research_type, domain);
  const researchStatus = normalizeResearchStatus(payload.research_status, researchType);
  const tags = stripSopSystemTags(payload.tags);
  const systemTags = [];

  if (domain === 'research') systemTags.push('domain:research');
  if (researchType) systemTags.push(`research_type:${researchType}`);
  if (researchStatus) systemTags.push(`research_status:${researchStatus}`);
  if (payload.promoted_to_life) systemTags.push('promoted_to_life:true');
  if (payload.promoted_from_sop_id) systemTags.push(`promoted_from:${payload.promoted_from_sop_id}`);

  return {
    ...stripSopMetadataFields(payload),
    tags: [...tags, ...systemTags],
  };
};

const normalizeSopDomain = (value) => (
  VALID_SOP_DOMAINS.has(String(value || '').trim()) ? String(value).trim() : 'life'
);

const normalizeResearchType = (value, domain) => {
  const raw = String(value || '').trim();
  return domain === 'research' && VALID_RESEARCH_TYPES.has(raw) ? raw : null;
};

const normalizeResearchStatus = (value, researchType) => {
  const raw = String(value || '').trim();
  if (researchType !== 'idea') return null;
  return VALID_RESEARCH_STATUSES.has(raw) ? raw : 'seed';
};

const normalizeNullableUuid = (value) => {
  const raw = String(value || '').trim();
  return raw.length > 10 ? raw : null;
};

const normalizeParentId = (value, { field = 'parent_id' } = {}) => {
  if (value === undefined || value === null || value === '') return null;
  const normalized = normalizeNullableUuid(value);
  if (!normalized) {
    throw new SopHierarchyError(`${field} must be a valid page ID`, {
      code: 'INVALID_PARENT_ID',
    });
  }
  return normalized;
};

const normalizeSopSortOrder = (value, fallback = Date.now()) => {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new SopHierarchyError('sort_order must be a non-negative safe integer', {
      code: 'INVALID_SORT_ORDER',
    });
  }
  return parsed;
};

const buildSopMetadataPayload = (sopData = {}) => {
  const domain = normalizeSopDomain(sopData.domain);
  const researchType = normalizeResearchType(sopData.research_type, domain);
  const researchStatus = normalizeResearchStatus(sopData.research_status, researchType);
  return {
    domain,
    research_type: researchType,
    research_status: researchStatus,
    promoted_to_life: !!sopData.promoted_to_life,
    promoted_at: sopData.promoted_at || null,
    promoted_from_sop_id: normalizeNullableUuid(sopData.promoted_from_sop_id),
  };
};

const runSopMutationWithFallback = async (mutate, payload, fallbackContent, options = {}) => {
  let currentPayload = options.documentReliability === false
    ? stripDocumentReliabilityFields(payload)
    : payload;
  let strippedContentJson = false;
  let strippedMetadata = false;
  let strippedHierarchy = false;
  let documentReliabilitySupported = options.documentReliability !== false;
  let hierarchySupported = options.hierarchy !== false;

  for (let attempt = 0; attempt < 8; attempt += 1) {
    const state = { documentReliabilitySupported, hierarchySupported };
    const result = await mutate(currentPayload, state);
    if (!result.error) return { ...result, ...state };

    if (isMissingContentJsonColumn(result.error) && !strippedContentJson) {
      const { content_json, ...fallbackPayload } = currentPayload;
      currentPayload = { ...fallbackPayload, content: fallbackContent };
      strippedContentJson = true;
      continue;
    }

    if (isMissingDocumentReliabilityColumn(result.error) && documentReliabilitySupported) {
      currentPayload = stripDocumentReliabilityFields(currentPayload);
      documentReliabilitySupported = false;
      continue;
    }

    if (isMissingSopMetadataColumn(result.error) && !strippedMetadata) {
      currentPayload = canStripSopMetadataFallback(currentPayload)
        ? stripSopMetadataFields(currentPayload)
        : withSopMetadataFallbackTags(currentPayload);
      strippedMetadata = true;
      continue;
    }

    if (isMissingSopHierarchyColumn(result.error) && hierarchySupported && !strippedHierarchy) {
      if (options.requireHierarchy) return { ...result, ...state };
      currentPayload = stripSopHierarchyFields(currentPayload);
      hierarchySupported = false;
      strippedHierarchy = true;
      continue;
    }

    return result;
  }

  const state = { documentReliabilitySupported, hierarchySupported };
  const result = await mutate(currentPayload, state);
  return { ...result, ...state };
};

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

const initDB = async () => {
  managedImageStorageReady = false;
  if (supabase) {
    console.log('✅ Connected to Supabase');
  } else {
    console.warn('⚠️ Supabase credentials missing. Data will NOT be persisted.');
  }

  if (process.env.CHROMA_URL) {
    try {
      scenesCollection = await chromaClient.getOrCreateCollection({ name: "scene_embeddings" });
      sopCollection = await chromaClient.getOrCreateCollection({ name: "sop_embeddings" });
      console.log('✅ Connected to ChromaDB Collections');
    } catch (err) {
      scenesCollection = null;
      sopCollection = null;
      console.warn('⚠️ ChromaDB Init Warning:', err.message);
    }
  }

  // Managed image storage is independent from optional ChromaDB embeddings.
  // A vector-store outage must not disable local image uploads.
  try {
    if (supabase) {
        const { data: buckets, error: listBucketsError } = await supabase.storage.listBuckets();
        if (listBucketsError) throw listBucketsError;
        if (buckets && !buckets.find(b => b.name === 'sop-images')) {
            await supabase.storage.createBucket('sop-images', { public: true });
            console.log('✅ Created "sop-images" storage bucket');
        }
        const managedImageBucket = buckets?.find((bucket) => bucket.name === MANAGED_IMAGE_BUCKET);
        if (!managedImageBucket) {
            const { error: createManagedBucketError } = await supabase.storage.createBucket(
              MANAGED_IMAGE_BUCKET,
              MANAGED_IMAGE_BUCKET_OPTIONS,
            );
            if (createManagedBucketError) throw createManagedBucketError;
            console.log('Created private "mindmap-images" storage bucket');
        } else if (managedImageBucket.public !== false) {
            // Fail closed if a pre-existing managed bucket was accidentally
            // made public. Generic uploads intentionally retain their legacy
            // public bucket and are not affected by this change.
            const { error: updateManagedBucketError } = await supabase.storage.updateBucket(
              MANAGED_IMAGE_BUCKET,
              MANAGED_IMAGE_BUCKET_OPTIONS,
            );
            if (updateManagedBucketError) throw updateManagedBucketError;
            console.log('Updated "mindmap-images" storage bucket to private');
        }
        managedImageStorageReady = true;
    }
  } catch (err) {
    managedImageStorageReady = false;
    console.warn('⚠️ Storage Init Warning:', err.message);
  }
};

// --- Scenes ---

const saveScene = async (sceneData) => {
  if (!supabase) throw new Error("Database connection not established. Check environment variables.");
  
  const { data, error } = await supabase
    .from('scenes')
    .insert([{
      user_id: sceneData.user_id,
      scene_type: sceneData.scene_type,
      npc_profile: sceneData.npc_profile,
      initial_context: sceneData.initial_context,
      conversation_log: sceneData.conversation_log,
      key_decisions: sceneData.key_decisions,
      final_result: sceneData.final_result,
      ai_feedback: sceneData.ai_feedback
    }])
    .select('id')
    .single();

  if (error) {
    console.error('Error saving scene:', error);
    throw error;
  }
  return data.id;
};

const getRecentScenes = async (userId, limit = 5) => {
  if (!supabase || !userId) return [];

  const { data, error } = await supabase
    .from('scenes')
    .select('*')
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
    .limit(limit);

  if (error) {
    console.error('Error fetching scenes:', error);
    return [];
  }
  return data;
};

// --- SOPs ---

const getSopHierarchySnapshot = async (userId) => {
  const { data, error } = await supabase
    .from('sops')
    .select('*')
    .eq('user_id', userId);
  if (error) throw error;
  return (Array.isArray(data) ? data : []).map((page) => {
    const rawTags = normalizeSopTags(page.tags);
    const taggedDomain = getSopTagValue(rawTags, 'domain:');
    const domain = normalizeSopDomain(page.domain || taggedDomain);
    const taggedResearchType = getSopTagValue(rawTags, 'research_type:');

    return {
      ...page,
      domain,
      research_type: normalizeResearchType(page.research_type || taggedResearchType, domain),
    };
  });
};

const validateSopParent = ({ pages, pageId = null, parentId, userId, domain }) => {
  if (!parentId) return null;
  if (pageId && parentId === pageId) {
    throw new SopHierarchyError('A page cannot be its own parent', {
      code: 'SOP_PARENT_SELF',
      sopId: pageId,
    });
  }

  const parent = pages.find((page) => String(page.id) === String(parentId));
  if (!parent || String(parent.user_id) !== String(userId)) {
    throw new SopHierarchyError('Parent page was not found', {
      code: 'SOP_PARENT_NOT_FOUND',
      statusCode: 404,
      sopId: pageId || parentId,
    });
  }
  if (normalizeSopDomain(parent.domain) !== normalizeSopDomain(domain)) {
    throw new SopHierarchyError('Parent and child pages must belong to the same document workspace', {
      code: 'SOP_PARENT_DOMAIN_MISMATCH',
      sopId: pageId || parentId,
    });
  }

  if (pageId) {
    const pagesById = new Map(pages.map((page) => [String(page.id), page]));
    const visited = new Set();
    let cursor = parent;
    while (cursor) {
      const cursorId = String(cursor.id);
      if (cursorId === String(pageId)) {
        throw new SopHierarchyError('A page cannot be moved inside one of its descendants', {
          code: 'SOP_PARENT_CYCLE',
          sopId: pageId,
        });
      }
      if (visited.has(cursorId)) {
        throw new SopHierarchyError('The target page hierarchy already contains a cycle', {
          code: 'SOP_HIERARCHY_CYCLE',
          sopId: pageId,
        });
      }
      visited.add(cursorId);
      cursor = cursor.parent_id ? pagesById.get(String(cursor.parent_id)) : null;
    }
  }

  return parent;
};

const saveSOP = async (sopData, options = {}) => {
  if (!supabase) throw new Error("Database connection not established. Check environment variables.");

  let sopId = sopData.id;
  let saveResult = null;
  const isUpdate = !!(sopData.id && sopData.id.length > 10);
  const expectedRevision = normalizeExpectedRevision(sopData);
  const hasContentSchemaVersion = (
    sopData.content_schema_version !== undefined &&
    sopData.content_schema_version !== null &&
    sopData.content_schema_version !== ''
  );
  const contentSchemaVersion = normalizeDocumentSchemaVersion(sopData.content_schema_version);
  const unpackedContent = unpackSmartDocumentContent(sopData.content);
  const contentJson = normalizeContentJson(sopData.content_json) || unpackedContent.contentJson;
  const content = unpackedContent.content;
  const fallbackContent = packSmartDocumentContent(content, contentJson);
  const requestedParentId = normalizeParentId(sopData.parent_id);
  const requestedSortOrder = normalizeSopSortOrder(sopData.sort_order);

  if (!isUpdate && expectedRevision !== null) {
    const error = new Error('expected_revision can only be used when updating an existing SOP');
    error.name = 'SopRevisionValidationError';
    error.code = 'INVALID_EXPECTED_REVISION';
    error.statusCode = 400;
    throw error;
  }

  // Ensure content is processed if it contains URL-encoded mindmap data
  // Although frontend decodes it for display, we want to store it as is or decoded?
  // Frontend sends Markdown. The markdown contains <div ... data-mindmap="...">
  // Postgres TEXT column can handle it fine. No special processing needed here usually.
  
  // Check if updating or inserting
  if (isUpdate) { // Simple check for UUID vs mock ID
      const payload = {
          title: sopData.title,
          category: sopData.category,
          tags: sopData.tags,
          version: sopData.version,
          content,
          content_json: contentJson,
          ...(hasContentSchemaVersion ? { content_schema_version: contentSchemaVersion } : {}),
          ...buildSopMetadataPayload(sopData),
          updated_at: new Date()
      };

      const mutationResult = await runSopMutationWithFallback(
        (nextPayload, state) => {
          let query = supabase
            .from('sops')
            .update(nextPayload)
            .eq('id', sopData.id);
          if (state.documentReliabilitySupported && expectedRevision !== null) {
            query = query.eq('content_revision', expectedRevision);
          }
          return query
            .select(state.documentReliabilitySupported
              ? 'id, content_revision, content_schema_version'
              : 'id')
            .maybeSingle();
        },
        payload,
        fallbackContent
      );

      if (mutationResult.error) throw mutationResult.error;

      if (!mutationResult.data) {
        if (mutationResult.documentReliabilitySupported && expectedRevision !== null) {
          const { data: current, error: currentError } = await supabase
            .from('sops')
            .select('id, content_revision, content_schema_version')
            .eq('id', sopData.id)
            .maybeSingle();
          if (currentError) throw currentError;
          if (current) {
            throw new SopRevisionConflictError({
              id: sopData.id,
              expectedRevision,
              currentRevision: normalizePositiveInteger(current.content_revision, null),
              contentSchemaVersion: normalizeDocumentSchemaVersion(current.content_schema_version),
            });
          }
        }
        throw new SopNotFoundError(sopData.id);
      }

      sopId = mutationResult.data.id;
      saveResult = {
        id: sopId,
        content_schema_version: mutationResult.documentReliabilitySupported
          ? normalizeDocumentSchemaVersion(mutationResult.data.content_schema_version)
          : DEFAULT_DOCUMENT_SCHEMA_VERSION,
        content_revision: mutationResult.documentReliabilitySupported
          ? normalizePositiveInteger(mutationResult.data.content_revision, null)
          : null,
        revision_supported: !!mutationResult.documentReliabilitySupported,
      };
  } else {
      // If ID is missing or short (temp ID), treat as insert
      // Remove temp ID from payload so Postgres generates new UUID
      const { id, ...insertData } = sopData;
      const insertUserId = insertData.user_id || DEFAULT_USER_ID;
      const hierarchyPages = requestedParentId
        ? await getSopHierarchySnapshot(insertUserId)
        : [];
      validateSopParent({
        pages: hierarchyPages,
        parentId: requestedParentId,
        userId: insertUserId,
        domain: insertData.domain,
      });
      const payload = {
          user_id: insertUserId,
          title: insertData.title,
          category: insertData.category,
          tags: insertData.tags,
          version: insertData.version,
          content,
          content_json: contentJson,
          content_schema_version: contentSchemaVersion,
          content_revision: 1,
          ...(Object.prototype.hasOwnProperty.call(insertData, 'chatgpt_access')
            ? { chatgpt_access: insertData.domain === 'research' && insertData.chatgpt_access === true }
            : {}),
          ...buildSopMetadataPayload(insertData),
          parent_id: requestedParentId,
          sort_order: requestedSortOrder,
          structure_updated_at: new Date(),
          // related_scenes is legacy, we use relational tables now
      };
      
      const mutationResult = await runSopMutationWithFallback(
        (nextPayload, state) => supabase
          .from('sops')
          .insert([nextPayload])
          .select(state.documentReliabilitySupported
            ? 'id, content_revision, content_schema_version'
            : 'id')
          .single(),
        payload,
        fallbackContent,
        { requireHierarchy: !!requestedParentId }
      );

      if (mutationResult.error) throw mutationResult.error;
      sopId = mutationResult.data.id;
      saveResult = {
        id: sopId,
        content_schema_version: mutationResult.documentReliabilitySupported
          ? normalizeDocumentSchemaVersion(mutationResult.data.content_schema_version)
          : DEFAULT_DOCUMENT_SCHEMA_VERSION,
        content_revision: mutationResult.documentReliabilitySupported
          ? normalizePositiveInteger(mutationResult.data.content_revision, 1)
          : null,
        revision_supported: !!mutationResult.documentReliabilitySupported,
        parent_id: mutationResult.hierarchySupported ? requestedParentId : null,
        sort_order: mutationResult.hierarchySupported ? requestedSortOrder : 0,
        hierarchy_supported: !!mutationResult.hierarchySupported,
      };
  }

  try {
    const mm = summarizeMindMapContent(content);
    if (mm.hasFence || mm.hasDiv) {
      const { data: saved, error: savedError } = await supabase
        .from('sops')
        .select('id, content, updated_at')
        .eq('id', sopId)
        .single();
      if (!savedError && saved) {
        console.log('[mindmap][db] saved-check', { id: saved.id, updated_at: saved.updated_at, ...summarizeMindMapContent(saved.content) });
      }
    }
  } catch (e) {
    console.warn('[mindmap][db] saved-check failed', e?.message || e);
  }

  // Save version history
  if (sopData.history && sopData.history.length > 0) {
      const latestHistory = sopData.history[0]; // Assuming latest is first
      // Check if this version already exists to prevent dupes on every save
      const { data: existingVersion } = await supabase
        .from('sop_versions')
        .select('id')
        .eq('sop_id', sopId)
        .eq('version', latestHistory.version)
        .single();

      if (!existingVersion) {
        const versionPayload = {
            sop_id: sopId,
            version: latestHistory.version,
            content,
            content_json: contentJson,
            content_schema_version: saveResult.content_schema_version,
            content_revision: saveResult.content_revision || 1,
            version_note: latestHistory.note
        };
        const versionResult = await runSopMutationWithFallback(
          (nextPayload) => supabase.from('sop_versions').insert(nextPayload),
          versionPayload,
          fallbackContent,
          { documentReliability: saveResult.revision_supported }
        );
        if (versionResult.error) {
          // The primary document revision has already committed at this point.
          // Treat history snapshots as best-effort so a transient secondary-table
          // failure cannot make the client retry a successful CAS write.
          console.warn('[sop][db] version history snapshot failed after document save', {
            sopId,
            version: latestHistory.version,
            error: versionResult.error?.message || versionResult.error,
          });
        }
      }
  }

  // Save Relations
  if (sopData.related) {
      // Scenes
      if (sopData.related.scenes) {
          // Delete existing
          await supabase.from('scene_sop_rel').delete().eq('sop_id', sopId);
          // Insert new
          if (sopData.related.scenes.length > 0) {
              const sceneRelations = sopData.related.scenes.map(s => ({
                  sop_id: sopId,
                  scene_id: s.id
              }));
              await supabase.from('scene_sop_rel').insert(sceneRelations);
          }
      }

      // People
      if (sopData.related.people) {
          // Delete existing
          await supabase.from('people_sop_rel').delete().eq('sop_id', sopId);
          // Insert new
          if (sopData.related.people.length > 0) {
              const peopleRelations = sopData.related.people.map(p => ({
                  sop_id: sopId,
                  people_id: p.id
              }));
              await supabase.from('people_sop_rel').insert(peopleRelations);
          }
      }
  }

  return options.returnResult ? saveResult : sopId;
};

/**
 * Replaces a document's incompatible structured content only after its exact
 * current Markdown/JSON pair has been copied to sop_versions. The snapshot is
 * deliberately mandatory: if it cannot be written, the repair is aborted.
 * The final update is revision-guarded so a concurrent edit can never be
 * overwritten by a recovery attempt based on stale content.
 */
const repairSOPContent = async ({
  id,
  userId,
  user_id: legacyUserId,
  content,
  content_json: contentJsonInput,
  content_schema_version: contentSchemaVersionInput,
  expected_revision: expectedRevisionInput,
  expectedRevision: legacyExpectedRevision,
} = {}) => {
  if (!supabase) throw new Error("Database connection not established. Check environment variables.");
  if (!id) {
    const error = new Error('Document id is required for content repair');
    error.code = 'INVALID_DOCUMENT_REPAIR';
    error.statusCode = 400;
    throw error;
  }

  const contentJson = normalizeContentJson(contentJsonInput);
  if (!contentJson) {
    const error = new Error('Repaired content_json must be a valid document root');
    error.code = 'INVALID_DOCUMENT_REPAIR';
    error.statusCode = 400;
    throw error;
  }

  const requestedRevision = normalizeExpectedRevision({
    expected_revision: expectedRevisionInput ?? legacyExpectedRevision,
  });
  const ownerId = userId || legacyUserId || DEFAULT_USER_ID;
  const { data: current, error: currentError } = await supabase
    .from('sops')
    .select('id, user_id, version, content, content_json, content_schema_version, content_revision')
    .eq('id', id)
    .eq('user_id', ownerId)
    .maybeSingle();

  if (currentError) throw currentError;
  if (!current) throw new SopNotFoundError(id);

  const currentRevision = normalizePositiveInteger(current.content_revision, null);
  const currentSchemaVersion = normalizeDocumentSchemaVersion(current.content_schema_version);
  if (requestedRevision !== null && currentRevision !== requestedRevision) {
    throw new SopRevisionConflictError({
      id,
      expectedRevision: requestedRevision,
      currentRevision,
      contentSchemaVersion: currentSchemaVersion,
    });
  }

  const repairRevision = currentRevision ?? requestedRevision ?? 1;
  const backupVersion = `recovery-backup-r${repairRevision}-${Date.now()}`;
  const backupPayload = {
    sop_id: id,
    version: backupVersion,
    content: typeof current.content === 'string' ? current.content : '',
    content_json: current.content_json ?? null,
    content_schema_version: currentSchemaVersion,
    content_revision: repairRevision,
    version_note: '结构化内容修复前自动备份（保留原始 JSON 与 Markdown）',
  };
  const backupFallbackContent = packSmartDocumentContent(
    backupPayload.content,
    backupPayload.content_json,
  );
  const backupResult = await runSopMutationWithFallback(
    (nextPayload) => supabase.from('sop_versions').insert(nextPayload),
    backupPayload,
    backupFallbackContent,
  );
  if (backupResult.error) {
    const backupError = new Error(
      backupResult.error.message || 'Could not create the mandatory pre-repair backup',
    );
    Object.assign(backupError, backupResult.error);
    throw backupError;
  }

  const nextSchemaVersion = Math.max(
    currentSchemaVersion,
    normalizeDocumentSchemaVersion(contentSchemaVersionInput),
  );
  let updateQuery = supabase
    .from('sops')
    .update({
      content: typeof content === 'string' ? content : '',
      content_json: contentJson,
      content_schema_version: nextSchemaVersion,
      updated_at: new Date(),
    })
    .eq('id', id)
    .eq('user_id', ownerId);
  if (currentRevision !== null) {
    updateQuery = updateQuery.eq('content_revision', currentRevision);
  }
  const { data: updated, error: updateError } = await updateQuery
    .select('id, content_schema_version, content_revision')
    .maybeSingle();

  if (updateError) throw updateError;
  if (!updated) {
    const { data: latest, error: latestError } = await supabase
      .from('sops')
      .select('id, content_schema_version, content_revision')
      .eq('id', id)
      .eq('user_id', ownerId)
      .maybeSingle();
    if (latestError) throw latestError;
    if (!latest) throw new SopNotFoundError(id);
    throw new SopRevisionConflictError({
      id,
      expectedRevision: currentRevision,
      currentRevision: normalizePositiveInteger(latest.content_revision, null),
      contentSchemaVersion: normalizeDocumentSchemaVersion(latest.content_schema_version),
    });
  }

  return {
    id: updated.id,
    content_schema_version: normalizeDocumentSchemaVersion(updated.content_schema_version),
    content_revision: normalizePositiveInteger(updated.content_revision, null),
    revision_supported: normalizePositiveInteger(updated.content_revision, null) !== null,
    recovery_backup: {
      version: backupVersion,
      content_revision: repairRevision,
    },
  };
};

const applySopFilters = (items, filters = {}) => {
  const domain = filters.domain && VALID_SOP_DOMAINS.has(String(filters.domain)) ? String(filters.domain) : null;
  const researchType = filters.researchType && VALID_RESEARCH_TYPES.has(String(filters.researchType)) ? String(filters.researchType) : null;

  return (items || []).filter((item) => {
    if (domain && item.domain !== domain) return false;
    if (researchType && item.research_type !== researchType) return false;
    return true;
  });
};

const buildSopListSelect = (includeDocumentReliability) => `
  *,
  sop_versions (
    version,
    created_at,
    version_note${includeDocumentReliability ? ',\n    content_schema_version,\n    content_revision' : ''}
  ),
  sop_usage_logs (
    scene_type,
    score,
    created_at,
    notes,
    scene_id
  ),
  scene_sop_rel (
    scene_id,
    scenes (
        id,
        scene_type,
        initial_context
    )
  ),
  people_sop_rel (
    people_id,
    people_profiles (
        id,
        name,
        identity
    )
  )
`;

// Remember missing columns briefly, rather than paying for the same failed
// PostgREST probes on every page load. Reprobe after a minute for deployments
// that add the newer columns while the server is running.
const SOP_LIST_SCHEMA_RETRY_MS = 60_000;
const sopListSchema = { metadataRetryAt: 0, reliabilityRetryAt: 0, domainRetryAt: 0 };

const getSOPs = async (userId, filters = {}) => {
  if (!supabase) return [];

  // Fetch SOPs with their related data
  // Note: This relies on foreign key relationships being detected by Supabase/PostgREST
  const domain = filters.domain && VALID_SOP_DOMAINS.has(String(filters.domain)) ? String(filters.domain) : null;
  const researchType = filters.researchType && VALID_RESEARCH_TYPES.has(String(filters.researchType)) ? String(filters.researchType) : null;
  let metadataSupported = Date.now() >= sopListSchema.metadataRetryAt;
  let documentReliabilitySupported = Date.now() >= sopListSchema.reliabilityRetryAt;
  let domainColumnMissing = Date.now() < sopListSchema.domainRetryAt;
  let data = null;
  let error = null;

  for (let attempt = 0; attempt < 4; attempt += 1) {
    let query = supabase
      .from('sops')
      .select(buildSopListSelect(documentReliabilitySupported))
      .eq('user_id', userId);
    if (metadataSupported && domain) query = query.eq('domain', domain);
    if (metadataSupported && researchType) query = query.eq('research_type', researchType);
    if (!metadataSupported && domainColumnMissing) {
      // Legacy records encode the workspace in system tags. Filter before
      // downloading their full document bodies and joined history.
      if (domain === 'research') query = query.contains('tags', ['domain:research']);
      if (domain === 'life') query = query.or('tags.is.null,tags.not.cs.{domain:research}');
    }

    ({ data, error } = await query.order('updated_at', { ascending: false }));
    if (!error) break;
    if (metadataSupported && isMissingSopMetadataColumn(error)) {
      metadataSupported = false;
      sopListSchema.metadataRetryAt = Date.now() + SOP_LIST_SCHEMA_RETRY_MS;
      if (errorMentionsColumn(error, 'domain')) {
        domainColumnMissing = true;
        sopListSchema.domainRetryAt = sopListSchema.metadataRetryAt;
      }
      continue;
    }
    if (documentReliabilitySupported && isMissingDocumentReliabilityColumn(error)) {
      documentReliabilitySupported = false;
      sopListSchema.reliabilityRetryAt = Date.now() + SOP_LIST_SCHEMA_RETRY_MS;
      continue;
    }
    break;
  }

  if (error) {
    console.error('Error fetching SOPs:', error);
    return [];
  }
  
  // Transform data to match frontend SOPEntity structure
  const mapped = (data || []).map(sop => {
    const unpackedContent = unpackSmartDocumentContent(sop.content);
    const contentJson = normalizeContentJson(sop.content_json) || unpackedContent.contentJson;
    const usageLogs = sop.sop_usage_logs || [];
    const versions = sop.sop_versions || [];
    const rawTags = normalizeSopTags(sop.tags);
    const taggedDomain = getSopTagValue(rawTags, 'domain:');
    const taggedResearchType = getSopTagValue(rawTags, 'research_type:');
    const taggedResearchStatus = getSopTagValue(rawTags, 'research_status:');
    const sopDomain = normalizeSopDomain(sop.domain || taggedDomain);
    const researchType = normalizeResearchType(sop.research_type || taggedResearchType, sopDomain);
    
    // Calculate stats
    const use_count = usageLogs.length;
    const avg_score = use_count > 0 
      ? (usageLogs.reduce((sum, log) => sum + (log.score || 0), 0) / use_count).toFixed(1)
      : 0;
    const last_used = use_count > 0 
      ? new Date(Math.max(...usageLogs.map(l => new Date(l.created_at).getTime()))).toLocaleDateString()
      : '-';

    // Map history
    const history = versions.map(v => ({
      version: v.version,
      date: new Date(v.created_at).toLocaleDateString(),
      note: v.version_note || '',
      content_schema_version: normalizeDocumentSchemaVersion(v.content_schema_version),
      content_revision: normalizePositiveInteger(v.content_revision, null),
    })).sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());

    // Map validation (from usage logs where scene_id is present)
    const validation = usageLogs
      .filter(l => l.scene_id) // Assuming we have scene details available or just ID
      .map(l => ({
        scene: l.scene_id, // We might need to fetch scene title separately or join scenes
        date: new Date(l.created_at).toLocaleDateString(),
        score: l.score,
        note: l.notes
      }));

    // Map related scenes
    const relatedScenes = (sop.scene_sop_rel || []).map(rel => {
        const s = rel.scenes;
        return s ? {
            id: s.id,
            title: s.scene_type || 'Unknown Scene', // Fallback title
            score: 0, // Need to fetch score from usage logs or relations if stored there
            date: '-'
        } : null;
    }).filter(Boolean);

    // Map related people
    const relatedPeople = (sop.people_sop_rel || []).map(rel => {
        const p = rel.people_profiles;
        return p ? {
            id: p.id,
            name: p.name,
            role: p.identity || 'Unknown Role'
        } : null;
    }).filter(Boolean);

    return {
      id: sop.id,
      title: sop.title,
      category: sop.category,
      domain: sopDomain,
      research_type: researchType,
      chatgpt_access: sop.chatgpt_access === true,
      research_status: normalizeResearchStatus(sop.research_status || taggedResearchStatus, researchType),
      promoted_to_life: !!sop.promoted_to_life || getSopTagValue(rawTags, 'promoted_to_life:') === 'true',
      promoted_at: sop.promoted_at || null,
      promoted_from_sop_id: sop.promoted_from_sop_id || getSopTagValue(rawTags, 'promoted_from:') || null,
      parent_id: normalizeNullableUuid(sop.parent_id),
      sort_order: normalizeSopSortOrder(sop.sort_order, 0),
      structure_updated_at: sop.structure_updated_at || null,
      tags: stripSopSystemTags(rawTags),
      version: sop.version,
      created_at: new Date(sop.created_at).toISOString(),
      updated_at: new Date(sop.updated_at).toISOString(),
      content: unpackedContent.content,
      content_json: contentJson,
      content_schema_version: normalizeDocumentSchemaVersion(sop.content_schema_version),
      content_revision: normalizePositiveInteger(sop.content_revision, null),
      revision_supported: normalizePositiveInteger(sop.content_revision, null) !== null,
      stats: {
        use_count,
        avg_score: Number(avg_score),
        last_used,
        related_scenes_count: relatedScenes.length
      },
      related: {
        scenes: relatedScenes,
        people: relatedPeople,
        sops: []
      },
      history,
      validation
    };
  });

  return applySopFilters(mapped, filters);
};

const updateSOPLocation = async ({ id, userId, parentId, sortOrder }) => {
  if (!supabase) throw new Error("Database connection not established. Check environment variables.");
  const normalizedParentId = normalizeParentId(parentId);
  const normalizedSortOrder = normalizeSopSortOrder(sortOrder);
  const pages = await getSopHierarchySnapshot(userId);
  const page = pages.find((candidate) => String(candidate.id) === String(id));
  if (!page) throw new SopNotFoundError(id);

  validateSopParent({
    pages,
    pageId: id,
    parentId: normalizedParentId,
    userId,
    domain: page.domain,
  });

  const structureUpdatedAt = new Date();
  const { data, error } = await supabase
    .from('sops')
    .update({
      parent_id: normalizedParentId,
      sort_order: normalizedSortOrder,
      structure_updated_at: structureUpdatedAt,
    })
    .eq('id', id)
    .eq('user_id', userId)
    .select('id, parent_id, sort_order, structure_updated_at')
    .maybeSingle();

  if (error) {
    if (isMissingSopHierarchyColumn(error)) {
      throw new SopHierarchyError('Document hierarchy migration has not been applied', {
        code: 'SOP_HIERARCHY_UNAVAILABLE',
        statusCode: 503,
        sopId: id,
      });
    }
    throw error;
  }
  if (!data) throw new SopNotFoundError(id);
  return {
    id: data.id,
    parent_id: normalizeNullableUuid(data.parent_id),
    sort_order: normalizeSopSortOrder(data.sort_order, normalizedSortOrder),
    structure_updated_at: data.structure_updated_at || structureUpdatedAt.toISOString(),
  };
};

const updateSOPMeta = async ({ id, userId, patch }) => {
  if (!supabase) throw new Error("Database connection not established. Check environment variables.");
  const payload = {};
  SOP_METADATA_FIELDS.forEach((field) => {
    if (Object.prototype.hasOwnProperty.call(patch || {}, field)) {
      payload[field] = patch[field];
    }
  });
  try {
    const { data: existing } = await supabase
      .from('sops')
      .select('tags')
      .eq('id', id)
      .eq('user_id', userId)
      .single();
    if (existing && Array.isArray(existing.tags)) {
      const existingTags = normalizeSopTags(existing.tags);
      payload.tags = existingTags;
      if (!Object.prototype.hasOwnProperty.call(payload, 'domain')) {
        const taggedDomain = getSopTagValue(existingTags, 'domain:');
        if (taggedDomain) payload.domain = taggedDomain;
      }
      if (!Object.prototype.hasOwnProperty.call(payload, 'research_type')) {
        const taggedResearchType = getSopTagValue(existingTags, 'research_type:');
        if (taggedResearchType) payload.research_type = taggedResearchType;
      }
      if (!Object.prototype.hasOwnProperty.call(payload, 'research_status')) {
        const taggedResearchStatus = getSopTagValue(existingTags, 'research_status:');
        if (taggedResearchStatus) payload.research_status = taggedResearchStatus;
      }
      if (!Object.prototype.hasOwnProperty.call(payload, 'promoted_from_sop_id')) {
        const taggedPromotedFrom = getSopTagValue(existingTags, 'promoted_from:');
        if (taggedPromotedFrom) payload.promoted_from_sop_id = taggedPromotedFrom;
      }
    }
  } catch {}
  payload.updated_at = new Date();

  const { data, error } = await runSopMutationWithFallback(
    (nextPayload) => supabase
      .from('sops')
      .update(nextPayload)
      .eq('id', id)
      .eq('user_id', userId)
      .select('id')
      .single(),
    payload,
    null
  );
  if (error) throw error;
  return data.id;
};

const compactSopText = (value, maxLength = 800) => {
  const text = String(value || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/[#>*_`[\]()~-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text || text.length <= maxLength) return text;
  return `${text.slice(0, maxLength - 1).trim()}...`;
};

const promoteSOPToLife = async ({ id, userId, title, summary }) => {
  const researchDocs = await getSOPs(userId, { domain: 'research' });
  let source = (researchDocs || []).find((item) => String(item.id) === String(id));
  if (!source) {
    const allDocs = await getSOPs(userId);
    const candidate = (allDocs || []).find((item) => String(item.id) === String(id));
    if (candidate && candidate.domain === 'research') source = candidate;
  }
  if (!source) throw new Error('Research item not found');

  const sourceTypeLabel = {
    document: 'document',
    idea: 'idea',
    meeting: 'meeting',
  }[source.research_type] || 'research';

  const summaryObj = summary && typeof summary === 'object' ? summary : {};
  const what = compactSopText(summaryObj.what || source.title || 'Untitled research item', 500);
  const why = compactSopText(summaryObj.why || '', 500);
  const impact = compactSopText(summaryObj.impact || '', 500);
  const followup = compactSopText(summaryObj.followup || '', 500);
  const sourceExcerpt = compactSopText(source.content || '', 700);
  const lifeTitle = String(title || `科研上浮：${source.title || '未命名科研条目'}`).trim().slice(0, 120);
  const promotedAt = new Date().toISOString();

  const content = [
    `# ${lifeTitle}`,
    '',
    `来源：${source.title || 'Untitled'} (${sourceTypeLabel})`,
    `来源ID：${source.id}`,
    `上浮时间：${promotedAt}`,
    '',
    '## 这件事是什么',
    what || sourceExcerpt || '待补充',
    '',
    '## 为什么重要',
    why || '待补充',
    '',
    '## 对时间/压力/方向/关系的影响',
    impact || '待补充',
    '',
    '## 是否需要进入复盘或计划',
    followup || '待补充',
  ].join('\n');

  const lifeId = await saveSOP({
    user_id: userId || DEFAULT_USER_ID,
    title: lifeTitle,
    category: 'note',
    tags: ['research-promoted', `research:${sourceTypeLabel}`, `source:${source.id}`],
    version: 'V1.0',
    content,
    content_json: null,
    domain: 'life',
    promoted_from_sop_id: source.id,
  });

  await updateSOPMeta({
    id: source.id,
    userId: userId || DEFAULT_USER_ID,
    patch: {
      promoted_to_life: true,
      promoted_at: promotedAt,
    },
  });

  return { id: lifeId, source_id: source.id, promoted_at: promotedAt };
};

const deleteSOP = async (sopId) => {
  if (!supabase) return { id: sopId, parent_id: null, promoted_child_ids: [] };

  const { data: page, error: pageError } = await supabase
    .from('sops')
    .select('*')
    .eq('id', sopId)
    .maybeSingle();
  if (pageError) throw pageError;
  if (!page) throw new SopNotFoundError(sopId);

  const parentId = normalizeNullableUuid(page.parent_id);
  let promotedChildIds = [];
  const childResult = await supabase
    .from('sops')
    .select('id')
    .eq('parent_id', sopId);

  if (childResult.error && !isMissingSopHierarchyColumn(childResult.error)) {
    throw childResult.error;
  }

  if (!childResult.error) {
    promotedChildIds = (childResult.data || []).map((child) => child.id).filter(Boolean);
    if (promotedChildIds.length) {
      const { error: promoteError } = await supabase
        .from('sops')
        .update({
          parent_id: parentId,
          structure_updated_at: new Date(),
        })
        .eq('parent_id', sopId);
      if (promoteError) throw promoteError;
    }
  }

  const { error: deleteError } = await supabase.from('sops').delete().eq('id', sopId);
  if (deleteError) throw deleteError;
  return {
    id: sopId,
    parent_id: parentId,
    promoted_child_ids: promotedChildIds,
    hierarchy_supported: !childResult.error,
  };
}

const deleteSOPsByTitle = async (title) => {
    if (!supabase) return;
    const { error } = await supabase.from('sops').delete().eq('title', title);
    if (error) throw error;
}

// --- People Profiles ---

const savePersonProfile = async (profileData) => {
  if (!supabase) throw new Error("Database connection not established. Check environment variables.");

  const normalizeDate = (v) => {
    if (v === undefined || v === null) return null;
    if (typeof v === 'string') {
      const s = v.trim();
      return s ? s : null;
    }
    return v;
  };

  const normalizeBasicInfoExtra = (v) => {
    if (!Array.isArray(v)) return [];
    return v
      .map((it) => {
        if (!it || typeof it !== 'object') return null;
        return {
          id: typeof it.id === 'string' ? it.id : undefined,
          icon: typeof it.icon === 'string' ? it.icon : undefined,
          label: typeof it.label === 'string' ? it.label : '',
          value: typeof it.value === 'string' ? it.value : '',
        };
      })
      .filter((it) => it && (it.label.trim() || it.value.trim()));
  };

  if (profileData.id) {
      // Update existing
      const { data, error } = await supabase
        .from('people_profiles')
        .update({
            name: profileData.name,
            identity: profileData.identity,
            field: profileData.field,
            hometown: profileData.hometown,
            tags: profileData.tags,
            relationship_strength: profileData.relationship_strength,
            disc_type: profileData.disc_type,
            mbti_type: profileData.mbti_type,
            ai_analysis: profileData.ai_analysis,
            interaction_tips: profileData.interaction_tips,
            contact_info: profileData.contact_info,
            first_met_date: normalizeDate(profileData.first_met_date),
            first_met_scene: profileData.first_met_scene,
            current_mood: profileData.current_mood,
            triggers: profileData.triggers,
            pleasers: profileData.pleasers,
            private_info: profileData.private_info,
            birthday: normalizeDate(profileData.birthday),
            avatar_real: profileData.avatar_real,
            avatar_ai: profileData.avatar_ai,
            avatar_type: profileData.avatar_type,
            related_people: profileData.related_people,
            category: profileData.category, // Added category
            basic_info_extra: normalizeBasicInfoExtra(profileData.basic_info_extra),
            reaction_library: Array.isArray(profileData.reaction_library) ? profileData.reaction_library : [],
            updated_at: new Date()
        })
        .eq('id', profileData.id)
        .select('id')
        .single();

      if (error) throw error;
      return data.id;
  } else {
      // Insert new
      const { data, error } = await supabase
        .from('people_profiles')
        .insert([{
            user_id: profileData.user_id,
            name: profileData.name,
            identity: profileData.identity,
            field: profileData.field,
            hometown: profileData.hometown,
            tags: profileData.tags,
            relationship_strength: profileData.relationship_strength,
            disc_type: profileData.disc_type,
            mbti_type: profileData.mbti_type,
            ai_analysis: profileData.ai_analysis,
            interaction_tips: profileData.interaction_tips,
            contact_info: profileData.contact_info,
            first_met_date: normalizeDate(profileData.first_met_date),
            first_met_scene: profileData.first_met_scene,
            current_mood: profileData.current_mood,
            triggers: profileData.triggers,
            pleasers: profileData.pleasers,
            private_info: profileData.private_info,
            birthday: normalizeDate(profileData.birthday),
            avatar_real: profileData.avatar_real,
            avatar_ai: profileData.avatar_ai,
            avatar_type: profileData.avatar_type,
            related_people: profileData.related_people,
            category: profileData.category, // Added category
            basic_info_extra: normalizeBasicInfoExtra(profileData.basic_info_extra),
            reaction_library: Array.isArray(profileData.reaction_library) ? profileData.reaction_library : []
        }])
        .select('id')
        .single();

      if (error) throw error;
      return data.id;
  }
};

const updatePersonPrivateInfo = async (personId, privateInfo) => {
  if (!supabase) throw new Error("Database connection not established. Check environment variables.");

  const { data, error } = await supabase
    .from('people_profiles')
    .update({
      private_info: privateInfo,
      updated_at: new Date(),
    })
    .eq('id', personId)
    .select('id')
    .single();

  if (error) throw error;
  return data.id;
};

const updatePersonTriggersPleasers = async (personId, triggers, pleasers) => {
  if (!supabase) throw new Error("Database connection not established. Check environment variables.");

  const { data, error } = await supabase
    .from('people_profiles')
    .update({
      triggers: Array.isArray(triggers) ? triggers : [],
      pleasers: Array.isArray(pleasers) ? pleasers : [],
      updated_at: new Date(),
    })
    .eq('id', personId)
    .select('id')
    .single();

  if (error) throw error;
  return data.id;
};

const updatePersonReactionLibrary = async (personId, reactionLibrary) => {
  if (!supabase) throw new Error("Database connection not established. Check environment variables.");

  const { data, error } = await supabase
    .from('people_profiles')
    .update({
      reaction_library: Array.isArray(reactionLibrary) ? reactionLibrary : [],
      updated_at: new Date(),
    })
    .eq('id', personId)
    .select('id')
    .single();

  if (error) throw error;
  return data.id;
};

const updatePersonAIFollowUp = async (personId, suggestion) => {
  if (!supabase) throw new Error("Database connection not established. Check environment variables.");

  const { data, error } = await supabase
    .from('people_profiles')
    .update({
      ai_followup_suggestion: suggestion,
      updated_at: new Date(),
    })
    .eq('id', personId)
    .select('id')
    .single();

  if (!error) return data.id;

  const msg = String(error?.message || '');
  if (!msg.includes('ai_followup_suggestion')) throw error;

  const { data: personRow, error: getErr } = await supabase
    .from('people_profiles')
    .select('private_info')
    .eq('id', personId)
    .single();
  if (getErr) throw getErr;

  let parsedPrivate = {};
  if (personRow?.private_info && typeof personRow.private_info === 'string') {
    try {
      const x = JSON.parse(personRow.private_info);
      if (x && typeof x === 'object') parsedPrivate = x;
    } catch {}
  } else if (personRow?.private_info && typeof personRow.private_info === 'object') {
    parsedPrivate = personRow.private_info;
  }

  const nextPrivate = {
    ...(parsedPrivate || {}),
    ai_followup_suggestion: suggestion,
  };

  const { data: fallbackData, error: fallbackErr } = await supabase
    .from('people_profiles')
    .update({
      private_info: JSON.stringify(nextPrivate),
      updated_at: new Date(),
    })
    .eq('id', personId)
    .select('id')
    .single();
  if (fallbackErr) throw fallbackErr;
  return fallbackData.id;
};

const deletePersonProfile = async (personId) => {
  if (!supabase) throw new Error("Database connection not established. Check environment variables.");
  const { error } = await supabase
    .from('people_profiles')
    .delete()
    .eq('id', personId);
  if (error) throw error;
  return personId;
};

const getPlannerLists = async (userId) => {
  if (!supabase || !userId) return [];
  const { data, error } = await supabase
    .from('planner_lists')
    .select('*')
    .eq('user_id', userId)
    .order('sort_order', { ascending: true })
    .order('created_at', { ascending: true });
  if (error) throw error;
  return data || [];
};

const ensurePlannerInbox = async (userId) => {
  if (!supabase || !userId) return null;
  const { data: existing, error: existingError } = await supabase
    .from('planner_lists')
    .select('*')
    .eq('user_id', userId)
    .eq('is_default_inbox', true)
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle();
  if (existingError) throw existingError;
  if (existing) return existing;

  const { data, error } = await supabase
    .from('planner_lists')
    .insert([{ user_id: userId, name: '收集箱', sort_order: 0, is_default_inbox: true }])
    .select('*')
    .single();
  if (error) throw error;
  return data;
};

const createPlannerList = async ({ userId, name }) => {
  if (!supabase) throw new Error("Database connection not established. Check environment variables.");
  const cleanName = String(name || '').trim();
  if (!cleanName) throw new Error('List name is required');
  const { data, error } = await supabase
    .from('planner_lists')
    .insert([{ user_id: userId, name: cleanName, updated_at: new Date() }])
    .select('*')
    .single();
  if (error) throw error;
  return data;
};

const updatePlannerList = async ({ id, userId, patch }) => {
  if (!supabase) throw new Error("Database connection not established. Check environment variables.");
  const next = { ...patch, updated_at: new Date() };
  const { data, error } = await supabase
    .from('planner_lists')
    .update(next)
    .eq('id', id)
    .eq('user_id', userId)
    .select('*')
    .single();
  if (error) throw error;
  return data;
};

const deletePlannerList = async ({ id, userId }) => {
  if (!supabase) throw new Error("Database connection not established. Check environment variables.");
  const { error } = await supabase
    .from('planner_lists')
    .delete()
    .eq('id', id)
    .eq('user_id', userId);
  if (error) throw error;
  return id;
};

const normalizeTs = (v) => {
  if (!v) return null;
  const s = String(v).trim();
  if (!s) return null;
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString();
};

const createPlannerItem = async ({ userId, item }) => {
  if (!supabase) throw new Error("Database connection not established. Check environment variables.");
  const type = item?.type === 'event' ? 'event' : 'task';
  const title = String(item?.title || '').trim();
  if (!title) throw new Error('Title is required');
  const payload = {
    user_id: userId,
    type,
    title,
    note: item?.note ?? null,
    start_at: normalizeTs(item?.start_at),
    end_at: normalizeTs(item?.end_at),
    is_all_day: !!item?.is_all_day,
    due_at: normalizeTs(item?.due_at),
    status: item?.status || 'open',
    priority: item?.priority || 'medium',
    list_id: item?.list_id ?? null,
    remind_at: normalizeTs(item?.remind_at),
    updated_at: new Date(),
  };
  const { data, error } = await supabase
    .from('planner_items')
    .insert([payload])
    .select('*')
    .single();
  if (error) throw error;
  return data;
};

const updatePlannerItem = async ({ id, userId, patch }) => {
  if (!supabase) throw new Error("Database connection not established. Check environment variables.");
  const next = { ...patch };
  if ('title' in next) next.title = String(next.title || '').trim();
  if ('start_at' in next) next.start_at = normalizeTs(next.start_at);
  if ('end_at' in next) next.end_at = normalizeTs(next.end_at);
  if ('due_at' in next) next.due_at = normalizeTs(next.due_at);
  if ('remind_at' in next) next.remind_at = normalizeTs(next.remind_at);
  next.updated_at = new Date();

  const { data, error } = await supabase
    .from('planner_items')
    .update(next)
    .eq('id', id)
    .eq('user_id', userId)
    .select('*')
    .single();
  if (error) throw error;
  return data;
};

const deletePlannerItem = async ({ id, userId }) => {
  if (!supabase) throw new Error("Database connection not established. Check environment variables.");
  const { error } = await supabase
    .from('planner_items')
    .delete()
    .eq('id', id)
    .eq('user_id', userId);
  if (error) throw error;
  return id;
};

// PostgREST may cap a response below our requested page size. Use the
// filtered total and actual returned length, with a stable order across pages.
const readPeoplePages = async (buildQuery, limit = Infinity) => {
  const people = [];
  while (people.length < limit) {
    const size = Math.min(1000, limit - people.length);
    const { data, count, error } = await buildQuery()
      .order('updated_at', { ascending: false })
      .order('id')
      .range(people.length, people.length + size - 1);
    if (error) throw error;
    if (!data?.length) break;
    people.push(...data);
    if (Number.isFinite(count) ? people.length >= count : data.length < size) break;
  }
  return people;
};

const getPlannerBirthdays = async (userId) => {
  if (!supabase || !userId) return [];
  return readPeoplePages(() => supabase
    .from('people_profiles')
    .select('id,name,birthday', { count: 'exact' })
    .eq('user_id', userId)
    .not('birthday', 'is', null));
};

const getPeopleChoices = async (userId) => {
  if (!supabase || !userId) return [];
  return readPeoplePages(() => supabase
    .from('people_profiles')
    .select('id,name,identity', { count: 'exact' })
    .eq('user_id', userId));
};

const listPlannerItems = async ({ userId, type, status, listId, startAt, endAt, dueBefore, dueAfter, checklist = false }) => {
  if (!supabase || !userId) return [];
  let q = supabase
    .from('planner_items')
    .select(checklist ? 'id,type,title,due_at,status,list_id,created_at' : '*')
    .eq('user_id', userId);
  if (type) q = q.eq('type', type);
  if (status) q = q.eq('status', status);
  else q = q.neq('status', 'archived');
  if (listId) q = q.eq('list_id', listId);

  if (type === 'event') {
    if (startAt && endAt) {
      q = q.lt('start_at', endAt).gt('end_at', startAt);
    } else {
      if (startAt) q = q.gte('start_at', startAt);
      if (endAt) q = q.lte('start_at', endAt);
    }
    q = q.order('start_at', { ascending: true }).order('created_at', { ascending: true });
  } else {
    if (dueAfter) q = q.gte('due_at', dueAfter);
    if (dueBefore) q = q.lte('due_at', dueBefore);
    q = q.order('due_at', { ascending: true, nullsFirst: false }).order('created_at', { ascending: true });
  }

  const { data, error } = await q;
  if (error) throw error;
  return data || [];
};

// Older installations may have both tables without a discoverable FK.
// Keep IN filters small and exclude already resolved people on each pass
// so even a single person's history longer than the row cap is safe.
const readLegacyPeople = async (userId, limit) => {
  const people = await readPeoplePages(() => supabase
    .from('people_profiles')
    .select('*', { count: 'exact' })
    .eq('user_id', userId), limit);
  for (let i = 0; i < people.length; i += 100) {
    const missing = new Map(people.slice(i, i + 100).map(person => [person.id, person]));
    while (missing.size) {
      const { data, error } = await supabase.from('interaction_logs')
        .select('person_id,event_context,event_date')
        .in('person_id', [...missing.keys()])
        .order('event_date', { ascending: false });
      if (error || !data?.length) break;
      const before = missing.size;
      for (const log of data) {
        const person = missing.get(log.person_id);
        if (!person) continue;
        person.interaction_logs = [log];
        missing.delete(log.person_id);
      }
      if (before === missing.size) break;
    }
  }
  return people;
};

const getPeopleProfiles = async (userId, { forSecretary = false } = {}) => {
  if (!supabase) return [];

  // The embedded limit applies per person, so a prolific contact cannot
  // consume the row budget for another person's most recent interaction.
  const fields = forSecretary ? 'id,name,identity,relationship_strength,private_info' : '*';
  const limit = forSecretary ? 30 : Infinity;
  let people;
  try {
    people = await readPeoplePages(() => supabase
      .from('people_profiles')
      .select(`${fields},interaction_logs(event_context,event_date)`, { count: 'exact' })
      .eq('user_id', userId)
      .order('event_date', { ascending: false, referencedTable: 'interaction_logs' })
      .limit(1, { referencedTable: 'interaction_logs' }), limit)
      .catch(error => {
        if (['PGRST200', 'PGRST201'].includes(error.code) || errorMentionsColumn(error, 'private_info')) {
          return readLegacyPeople(userId, limit);
        }
        throw error;
      });
  } catch (error) {
    console.error('getPeopleProfiles error', error);
    return [];
  }

  return people.map(({ interaction_logs: logs, ...person }) => {
    let aiFollowUpSuggestion = person.ai_followup_suggestion || null;
    if (!forSecretary && !aiFollowUpSuggestion && person.private_info) {
      try {
        const info = typeof person.private_info === 'string' ? JSON.parse(person.private_info) : person.private_info;
        if (info && typeof info === 'object' && info.ai_followup_suggestion) {
          aiFollowUpSuggestion = info.ai_followup_suggestion;
        }
      } catch {}
    }
    return {
      ...person,
      ai_followup_suggestion: aiFollowUpSuggestion,
      last_interaction: logs?.[0]?.event_context ?? null,
      last_interaction_date: logs?.[0]?.event_date ?? null,
    };
  });
};

// --- Interaction Logs ---

const saveInteractionLog = async (logData) => {
  if (!supabase) throw new Error("Database connection not established. Check environment variables.");

  const { data, error } = await supabase
    .from('interaction_logs')
    .insert([{
        person_id: logData.person_id,
        event_date: logData.event_date,
        event_context: logData.event_context,
        my_behavior: logData.my_behavior,
        their_reaction: logData.their_reaction,
        relationship_change: logData.relationship_change,
        ai_analysis: logData.ai_analysis,
        ai_review: logData.ai_review // Added ai_review
    }])
    .select('id')
    .single();

  if (error) throw error;
  
  // Update person timestamp and relationship strength
  // 1. Get current strength
  const { data: personData, error: personError } = await supabase
      .from('people_profiles')
      .select('relationship_strength')
      .eq('id', logData.person_id)
      .single();

  if (!personError && personData) {
      let currentStrength = personData.relationship_strength || 0;
      let newStrength = currentStrength + (logData.relationship_change || 0);
      
      // Clamp between 0 and 100
      newStrength = Math.max(0, Math.min(100, newStrength));

      await supabase
        .from('people_profiles')
        .update({ 
            updated_at: new Date(),
            relationship_strength: newStrength
        })
        .eq('id', logData.person_id);
  } else {
      // Fallback if fetch fails, just update timestamp
      await supabase
        .from('people_profiles')
        .update({ updated_at: new Date() })
        .eq('id', logData.person_id);
  }

  return data.id;
};

const updateInteractionLog = async (logId, updates) => {
  if (!supabase) return null;
  const { data, error } = await supabase
    .from('interaction_logs')
    .update(updates)
    .eq('id', logId)
    .select('id')
    .single();
  if (error) throw error;
  return data;
};

const deleteInteractionLog = async (logId) => {
  if (!supabase) return null;
  const { data, error } = await supabase
    .from('interaction_logs')
    .delete()
    .eq('id', logId)
    .select('id, person_id')
    .single();
  if (error) throw error;
  return data;
};

const getInteractionLogs = async (personId) => {
  if (!supabase) return [];

  const { data, error } = await supabase
    .from('interaction_logs')
    .select('*')
    .eq('person_id', personId)
    .order('event_date', { ascending: false });

  if (error) return [];
  return data;
};

// --- Review Sessions (Real Scene Review) ---

const saveReviewSession = async (sessionData) => {
    if (!supabase) throw new Error("Database connection not established. Check environment variables.");

    // Check if exists
    if (sessionData.id && sessionData.id.length > 10) {
        const { data, error } = await supabase
            .from('review_sessions')
            .update({
                title: sessionData.title,
                status: sessionData.status,
                review_type: sessionData.type,
                result: sessionData.result,
                messages: sessionData.messages,
                summary_data: sessionData.summaryData, // JSON
                updated_at: new Date()
            })
            .eq('id', sessionData.id)
            .select('id')
            .single();
        if (error) throw error;
        return data.id;
    } else {
        const { data, error } = await supabase
            .from('review_sessions')
            .insert([{
                user_id: sessionData.user_id || DEFAULT_USER_ID,
                title: sessionData.title,
                status: sessionData.status,
                review_type: sessionData.type,
                result: sessionData.result,
                messages: sessionData.messages,
                summary_data: sessionData.summaryData,
                created_at: new Date(),
                updated_at: new Date()
            }])
            .select('id')
            .single();
        if (error) throw error;
        return data.id;
    }
};

const getReviewSessions = async (userId) => {
    if (!supabase) return [];
    const { data, error } = await supabase
        .from('review_sessions')
        .select('*')
        .eq('user_id', userId)
        .order('created_at', { ascending: false });
    
    if (error) {
        console.error('getReviewSessions error', error);
        return [];
    }

    return data.map(s => ({
        id: s.id,
        title: s.title,
        date: new Date(s.created_at).toLocaleDateString(),
        status: s.status,
        type: s.review_type,
        result: s.result,
        messages: s.messages || [],
        summaryData: s.summary_data
    }));
};

const getReviewSession = async (sessionId) => {
    const { data, error } = await supabase
        .from('review_sessions')
        .select('*')
        .eq('id', sessionId)
        .single();
    if (error) return null;
    return data;
};

// --- NPC Relations ---

const saveNPCRelation = async (relationData) => {
    if (!supabase) throw new Error("Database connection not established. Check environment variables.");

    const { data, error } = await supabase
        .from('user_npc_relations')
        .insert([relationData])
        .select()
        .single();
    if (error) throw error;
    return data.id;
};

const getNPCRelations = async (userId) => {
    const { data, error } = await supabase
        .from('user_npc_relations')
        .select('*')
        .eq('user_id', userId)
        .order('last_met_at', { ascending: false });
    if (error) return [];
    return data;
};

const updateNPCRelation = async (id, updates) => {
    const { error } = await supabase
        .from('user_npc_relations')
        .update({ ...updates, updated_at: new Date() })
        .eq('id', id);
    if (error) throw error;
};

const getUserStats = async (userId) => {
    if (!supabase) return null;

    // 1. Count completed reviews by type
    const { data: reviews, error: reviewError } = await supabase
        .from('review_sessions')
        .select('review_type, status')
        .eq('user_id', userId)
        .eq('status', 'completed');

    if (reviewError) {
        console.error("Error fetching review stats", reviewError);
        return null;
    }

    const reviewCounts = {
        negotiation: 0,
        social: 0,
        speech: 0,
        conflict: 0,
        other: 0,
        total: 0
    };

    reviews.forEach(r => {
        if (reviewCounts[r.review_type] !== undefined) {
            reviewCounts[r.review_type]++;
        } else {
            reviewCounts.other++;
        }
        reviewCounts.total++;
    });

    // 2. Count People profiles
    const { count: peopleCount } = await supabase
        .from('people_profiles')
        .select('id', { count: 'exact', head: true })
        .eq('user_id', userId);

    // 3. Count life-domain SOPs/documents only, so research notes do not inflate the life dashboard.
    const lifeSops = await getSOPs(userId, { domain: 'life' });
    const sopCount = lifeSops.length;

    // 4. Calculate Scores (Simple Logic based on activity)
    // In a real app, this would be more complex based on scene results
    const scores = {
        business_cognition: Math.min(100, (reviewCounts.negotiation * 5) + 20),
        people_skills: Math.min(100, (reviewCounts.social * 5) + (peopleCount * 2) + 20),
        personal_branding: Math.min(100, (sopCount * 10) + 10),
        communication: Math.min(100, (reviewCounts.speech * 10) + (reviewCounts.social * 2) + 30),
        resource_integration: Math.min(100, (reviewCounts.negotiation * 3) + 10),
        risk_management: Math.min(100, (reviewCounts.conflict * 8) + 20)
    };

    return {
        reviewCounts,
        peopleCount: peopleCount || 0,
        sopCount: sopCount || 0,
        scores
    };
};

const getAllUserData = async (userId) => {
  if (!supabase) return null;

  try {
    const { data: scenes } = await supabase.from('scenes').select('*').eq('user_id', userId);
    const { data: sops } = await supabase
      .from('sops')
      .select('*, sop_versions(*), sop_usage_logs(*), scene_sop_rel(*), people_sop_rel(*)')
      .eq('user_id', userId);
    const { data: people } = await supabase.from('people_profiles').select('*').eq('user_id', userId);
    const { data: reviews } = await supabase.from('review_sessions').select('*').eq('user_id', userId);
    const { data: npcRelations } = await supabase.from('user_npc_relations').select('*').eq('user_id', userId);
    const { data: plannerLists } = await supabase.from('planner_lists').select('*').eq('user_id', userId);
    const { data: plannerItems } = await supabase.from('planner_items').select('*').eq('user_id', userId);
    const { data: plannerTags } = await supabase.from('planner_tags').select('*').eq('user_id', userId);
    const { data: plannerItemTags } = await supabase.from('planner_item_tags').select('*').eq('user_id', userId);
    
    // Interaction logs (need to fetch all related to the user's people profiles)
    let logs = [];
    if (people && people.length > 0) {
        const personIds = people.map(p => p.id);
        const { data: interactionLogs } = await supabase.from('interaction_logs').select('*').in('person_id', personIds);
        logs = interactionLogs || [];
    }

    let relations = {};
    try {
      const sopIds = (sops || []).map((s) => s.id).filter(Boolean);
      const sceneIds = (scenes || []).map((s) => s.id).filter(Boolean);
      const peopleIds = (people || []).map((p) => p.id).filter(Boolean);

      const relOut = {};

      const uniqBy = (arr, key) => {
        const seen = new Set();
        const out = [];
        (arr || []).forEach((x) => {
          const k = x && x[key];
          if (!k || seen.has(k)) return;
          seen.add(k);
          out.push(x);
        });
        return out;
      };

      let sceneSopRel = [];
      if (sopIds.length) {
        const { data } = await supabase.from('scene_sop_rel').select('*').in('sop_id', sopIds);
        sceneSopRel = sceneSopRel.concat(data || []);
      }
      if (sceneIds.length) {
        const { data } = await supabase.from('scene_sop_rel').select('*').in('scene_id', sceneIds);
        sceneSopRel = sceneSopRel.concat(data || []);
      }
      relOut.scene_sop_rel = uniqBy(sceneSopRel, 'id');

      let peopleSopRel = [];
      if (sopIds.length) {
        const { data } = await supabase.from('people_sop_rel').select('*').in('sop_id', sopIds);
        peopleSopRel = peopleSopRel.concat(data || []);
      }
      if (peopleIds.length) {
        const { data } = await supabase.from('people_sop_rel').select('*').in('people_id', peopleIds);
        peopleSopRel = peopleSopRel.concat(data || []);
      }
      relOut.people_sop_rel = uniqBy(peopleSopRel, 'id');

      relations = relOut;
    } catch (e) {
      relations = { _error: e?.message || 'Failed to fetch relation tables' };
    }

    let sopVersions = [];
    try {
      const sopIds = (sops || []).map((s) => s.id).filter(Boolean);
      if (sopIds.length) {
        const { data } = await supabase.from('sop_versions').select('*').in('sop_id', sopIds);
        sopVersions = data || [];
      }
    } catch {
      sopVersions = [];
    }

    let sopUsageLogs = [];
    try {
      const { data } = await supabase.from('sop_usage_logs').select('*').eq('user_id', userId);
      sopUsageLogs = data || [];
    } catch {
      sopUsageLogs = [];
    }

    const tables = {
      scenes: scenes || [],
      sops: sops || [],
      sop_versions: sopVersions,
      sop_usage_logs: sopUsageLogs,
      scene_sop_rel: Array.isArray(relations?.scene_sop_rel) ? relations.scene_sop_rel : [],
      people_sop_rel: Array.isArray(relations?.people_sop_rel) ? relations.people_sop_rel : [],
      people_profiles: people || [],
      interaction_logs: logs,
      review_sessions: reviews || [],
      user_npc_relations: npcRelations || [],
      planner_lists: plannerLists || [],
      planner_items: plannerItems || [],
      planner_tags: plannerTags || [],
      planner_item_tags: plannerItemTags || [],
    };

    return {
        timestamp: new Date().toISOString(),
        userId,
        scenes: scenes || [],
        sops: sops || [],
        people: people || [],
        interactionLogs: logs,
        reviewSessions: reviews || [],
        npcRelations: npcRelations || [],
        planner: {
          lists: plannerLists || [],
          items: plannerItems || [],
          tags: plannerTags || [],
          itemTags: plannerItemTags || [],
        },
        tables,
        relations,
    };
  } catch (err) {
    console.error("Export Error:", err);
    throw err;
  }
};

const uploadFile = async (fileBuffer, fileName, mimeType) => {
    if (!supabase) throw new Error("Database connection not established");

    const { data, error } = await supabase.storage
        .from('sop-images')
        .upload(fileName, fileBuffer, {
            contentType: mimeType,
            upsert: false
        });

    if (error) {
        console.error("Upload Error:", error);
        throw error;
    }

    const { data: publicData } = supabase.storage
        .from('sop-images')
        .getPublicUrl(fileName);

    return publicData.publicUrl;
};

const MANAGED_IMAGE_OBJECT_KEY = (
  /^mindmap-images\/sha256\/([a-f0-9]{64})\.(gif|jpg|png|webp)$/
);

const MANAGED_IMAGE_MIME_BY_EXTENSION = {
  gif: 'image/gif',
  jpg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
};

const assertManagedImageObjectKey = (objectKey) => {
  const match = typeof objectKey === 'string'
    ? MANAGED_IMAGE_OBJECT_KEY.exec(objectKey)
    : null;
  if (!match) {
    throw new Error('Invalid managed image object key');
  }
  return { sha256: match[1], extension: match[2] };
};

/**
 * Stores an immutable, server-addressed mind-map raster in a private bucket.
 * The route computes the SHA-256 key; upsert makes retries idempotent without
 * changing generic upload behaviour. No storage-provider URL is exposed.
 */
const putMindMapImage = async (fileBuffer, objectKey, mimeType) => {
  if (!supabase) throw new Error('Database connection not established');
  if (!managedImageStorageReady) throw new Error('Managed image storage is not ready');
  const expected = assertManagedImageObjectKey(objectKey);
  const actualSha256 = crypto.createHash('sha256').update(fileBuffer).digest('hex');
  if (
    actualSha256 !== expected.sha256
    || MANAGED_IMAGE_MIME_BY_EXTENSION[expected.extension] !== mimeType
  ) {
    throw new Error('Managed image metadata does not match its object key');
  }

  const bucket = supabase.storage.from(MANAGED_IMAGE_BUCKET);
  const { error } = await bucket.upload(objectKey, fileBuffer, {
    cacheControl: '0',
    contentType: mimeType,
    upsert: true,
  });
  if (error) throw error;
};

const isStorageNotFound = (error) => {
  const status = Number(error?.statusCode ?? error?.status);
  return status === 404;
};

const storagePayloadToBuffer = async (data) => {
  if (Buffer.isBuffer(data)) return Buffer.from(data);
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  }
  if (data && typeof data.arrayBuffer === 'function') {
    return Buffer.from(await data.arrayBuffer());
  }
  throw new Error('Managed image storage returned an unsupported payload');
};

/** Returns null only for a definite storage 404; all other failures bubble. */
const getMindMapImage = async (objectKey) => {
  if (!supabase) throw new Error('Database connection not established');
  if (!managedImageStorageReady) throw new Error('Managed image storage is not ready');
  assertManagedImageObjectKey(objectKey);

  const { data, error } = await supabase.storage
    .from(MANAGED_IMAGE_BUCKET)
    .download(objectKey);
  if (error) {
    if (isStorageNotFound(error)) return null;
    throw error;
  }
  if (!data) return null;
  return {
    buffer: await storagePayloadToBuffer(data),
    mimeType: typeof data.type === 'string' ? data.type : undefined,
  };
};

// Narrow dependency seam for node:test. Production code never calls this; it
// lets persistence tests exercise the real saveSOP flow without a live project.
const __setSupabaseClientForTests = (client) => {
  supabase = client;
  managedImageStorageReady = false;
  sopListSchema.metadataRetryAt = 0;
  sopListSchema.reliabilityRetryAt = 0;
  sopListSchema.domainRetryAt = 0;
};

module.exports = { 
  initDB, saveScene, getRecentScenes, saveSOP, repairSOPContent, getSOPs, updateSOPLocation, updateSOPMeta, promoteSOPToLife, deleteSOP, deleteSOPsByTitle,
  savePersonProfile, updatePersonPrivateInfo, updatePersonTriggersPleasers, updatePersonReactionLibrary, updatePersonAIFollowUp, deletePersonProfile, getPeopleProfiles, getPeopleChoices, saveInteractionLog, getInteractionLogs, updateInteractionLog, deleteInteractionLog,
  saveReviewSession, getReviewSessions, getReviewSession, getUserStats,
  getPlannerLists, ensurePlannerInbox, createPlannerList, updatePlannerList, deletePlannerList,
  createPlannerItem, updatePlannerItem, deletePlannerItem, listPlannerItems, getPlannerBirthdays,
  saveNPCRelation, getNPCRelations, updateNPCRelation, getAllUserData, uploadFile,
  putMindMapImage, getMindMapImage,
  unpackSmartDocumentContent,
  SopRevisionConflictError,
  SopHierarchyError,
  __setSupabaseClientForTests,
  __test: {
    errorMentionsColumn,
    normalizeExpectedRevision,
    normalizeDocumentSchemaVersion,
    isMissingDocumentReliabilityColumn,
    isMissingSopHierarchyColumn,
    validateSopParent,
  },
};
