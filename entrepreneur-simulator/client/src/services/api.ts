import { CURRENT_USER_ID } from '../config/currentUser';
import { apiFetch as fetch, startInitialRead } from './apiFetch';
import { truncateGraphemes } from '../features/document-editor/text/graphemes';
import {
    mindMapImageAssetUrl,
} from '../features/mindmap/assets/managedImageTransport';

export {
    mindMapImageAssetUrl,
    resolveMindMapImageResourceName,
} from '../features/mindmap/assets/managedImageTransport';

const API_BASE_URL = '/api';
export { CURRENT_USER_ID };

const htmlToPlainText = (value: string) => {
    if (!/[<&]/.test(value)) return value;
    if (typeof DOMParser !== 'undefined') {
        const document = new DOMParser().parseFromString(value, 'text/html');
        document.querySelectorAll('script, style, template').forEach((node) => node.remove());
        return document.body.textContent || '';
    }
    return value.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<[^>]+>/g, ' ');
};

export const parseApiErrorMessage = (
    responseText: string,
    fallback: string,
    maxLength = 200,
) => {
    const text = String(responseText || '').trim();
    if (!text) return fallback;

    let payload: any = null;
    try {
        payload = JSON.parse(text);
    } catch {
        // Non-JSON server responses are converted to safe plain text below.
    }

    const structuredMessage = payload && typeof payload === 'object'
        ? payload.error || payload.detail || payload.message
        : null;
    const message = htmlToPlainText(typeof structuredMessage === 'string' ? structuredMessage : text)
        .replace(/\s+/g, ' ')
        .trim();
    return truncateGraphemes(message || fallback, maxLength);
};

export type SOPSaveResult = {
    id: string;
    content_schema_version?: number;
    content_revision?: number | null;
    revision_supported?: boolean;
    parent_id?: string | null;
    sort_order?: number;
    hierarchy_supported?: boolean;
    message?: string;
};

export type SOPContentRepairResult = SOPSaveResult & {
    recovery_backup: {
        version: string;
        content_revision: number;
    };
};

export type SOPLocationResult = {
    id: string;
    parent_id: string | null;
    sort_order: number;
    structure_updated_at?: string | null;
};

export type SOPDeleteResult = {
    id: string;
    parent_id: string | null;
    promoted_child_ids: string[];
    hierarchy_supported?: boolean;
    message?: string;
};

export class SOPRevisionConflictError extends Error {
    readonly code = 'SOP_REVISION_CONFLICT';
    readonly status = 409;
    readonly sopId?: string;
    readonly expectedRevision?: number;
    readonly currentRevision?: number;
    readonly contentSchemaVersion?: number;

    constructor(payload: any) {
        super(payload?.error || 'Document changed in another editor. Reload before saving again.');
        this.name = 'SOPRevisionConflictError';
        this.sopId = payload?.id;
        this.expectedRevision = payload?.expected_revision;
        this.currentRevision = payload?.current_revision;
        this.contentSchemaVersion = payload?.content_schema_version;
    }
}

export type UploadResult = {
    url: string;
    /** Present for server-managed raster uploads; absent from legacy mocks/files. */
    objectKey?: string;
    fileName: string;
    mimeType: string;
    byteSize: number;
    sha256: string;
};

export interface ApiRequestOptions {
    readonly signal?: AbortSignal;
}

const MIND_MAP_IMAGE_MAX_BYTES = 15 * 1024 * 1024;

const uploadFileRequest = async (
    file: File,
    label: string = 'file',
    kind?: 'image',
    options: ApiRequestOptions = {},
): Promise<UploadResult> => {
    const formData = new FormData();
    formData.append('file', file);

    const response = await fetch(`${API_BASE_URL}/upload${kind ? `?kind=${kind}` : ''}`, {
        method: 'POST',
        body: formData,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
    });

    if (!response.ok) {
        const text = await response.text().catch(() => '');
        const statusHint = `HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`;
        const fallback = `Failed to upload ${label} (${statusHint})`;
        throw new Error(parseApiErrorMessage(text, fallback, 160));
    }

    return response.json();
};

type DocumentFilters = { domain?: 'life' | 'research'; researchType?: 'document' | 'idea' | 'meeting' };

function documentListUrl(userId: string, opts?: DocumentFilters) {
    const params = new URLSearchParams();
    if (opts?.domain) params.set('domain', opts.domain);
    if (opts?.researchType) params.set('researchType', opts.researchType);
    const query = params.toString();
    return `${API_BASE_URL}/sop/${userId}${query ? `?${query}` : ''}`;
}

export function preloadDocumentList(domain: 'life' | 'research') {
    startInitialRead(documentListUrl(CURRENT_USER_ID, { domain }));
}

export const api = {
    setResearchDocumentChatGPTAccess: async (id: string, enabled: boolean): Promise<{ id: string; chatgpt_access: boolean }> => {
        const response = await fetch(`${API_BASE_URL}/research/documents/${encodeURIComponent(id)}/chatgpt-access`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ enabled }),
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || 'ChatGPT 授权保存失败');
        return data;
    },
    // SOPs
    getSOPs: async (
        userId: string = CURRENT_USER_ID,
        opts?: DocumentFilters
    ) => {
        const response = await fetch(documentListUrl(userId, opts));
        if (!response.ok) throw new Error('Failed to fetch SOPs');
        return response.json();
    },

    uploadFile: async (file: File) => uploadFileRequest(file, 'file'),

    uploadImage: async (file: File, options: ApiRequestOptions = {}) => (
        uploadFileRequest(file, 'image', 'image', options)
    ),

    getMindMapImageAssetBytes: async (
        resourceNameOrObjectKey: string,
        options: ApiRequestOptions = {},
    ): Promise<Uint8Array> => {
        const response = await fetch(mindMapImageAssetUrl(resourceNameOrObjectKey, API_BASE_URL), {
            credentials: 'same-origin',
            ...(options.signal === undefined ? {} : { signal: options.signal }),
        });
        if (!response.ok) {
            const text = await response.text().catch(() => '');
            const fallback = `Failed to read image asset (HTTP ${response.status})`;
            throw new Error(parseApiErrorMessage(text, fallback, 160));
        }

        const declaredLength = Number(response.headers.get('content-length'));
        if (Number.isFinite(declaredLength) && declaredLength > MIND_MAP_IMAGE_MAX_BYTES) {
            throw new Error('Managed image exceeds the 15MB read limit.');
        }
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (bytes.byteLength === 0 || bytes.byteLength > MIND_MAP_IMAGE_MAX_BYTES) {
            throw new Error('Managed image has an invalid byte length.');
        }
        return bytes;
    },

    createSOP: async (sopData: any): Promise<SOPSaveResult> => {
        // Ensure user_id is present
        const dataToSend = { ...sopData, user_id: sopData.user_id || CURRENT_USER_ID };
        
        // Ensure content is not undefined or empty string if it's supposed to be JSON for some cases
        // But for SOPs, content is usually Markdown string.
        // If it's empty, make sure it's an empty string, not undefined.
        if (dataToSend.content === undefined || dataToSend.content === null) {
            dataToSend.content = '';
        }

        const response = await fetch(`${API_BASE_URL}/sop/create`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(dataToSend)
        });
        
        const text = await response.text();
        const statusHint = `HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`;

        if (!response.ok) {
            if (!text) throw new Error(`创建失败（${statusHint}）：服务无响应或返回空内容`);
            let errorData: any = null;
            try {
                errorData = JSON.parse(text);
            } catch {
                // Keep the raw response as the fallback message below.
            }
            if (response.status === 409 && errorData?.code === 'SOP_REVISION_CONFLICT') {
                throw new SOPRevisionConflictError(errorData);
            }
            throw new Error(errorData?.error || `创建失败（${statusHint}）：${truncateGraphemes(text, 120)}`);
        }

        if (!text) {
            throw new Error(`创建失败（${statusHint}）：服务返回空内容（未拿到 ID）`);
        }

        try {
            const data = JSON.parse(text);
            if (!data.id) {
                throw new Error('Server response missing SOP ID');
            }
            return data;
        } catch (e: any) {
            console.error("JSON Parse Error:", e, "Response Text:", text);
            throw new Error(e.message || `Invalid JSON response: ${truncateGraphemes(text, 100)}...`);
        }
    },

    repairSOPContent: async (
        id: string,
        payload: {
            content: string;
            content_json: unknown;
            content_schema_version: number;
            expected_revision?: number;
            userId?: string;
        },
    ): Promise<SOPContentRepairResult> => {
        const response = await fetch(`${API_BASE_URL}/sop/${encodeURIComponent(id)}/repair-content`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                ...payload,
                userId: payload.userId || CURRENT_USER_ID,
            }),
        });
        const text = await response.text();
        if (!response.ok) {
            let errorData: any = null;
            try {
                errorData = text ? JSON.parse(text) : null;
            } catch {
                // The normalized fallback below is sufficient for non-JSON errors.
            }
            if (response.status === 409 && errorData?.code === 'SOP_REVISION_CONFLICT') {
                throw new SOPRevisionConflictError(errorData);
            }
            throw new Error(errorData?.error || parseApiErrorMessage(text, '文档修复失败'));
        }
        if (!text) throw new Error('文档修复失败：服务未返回确认信息');
        return JSON.parse(text) as SOPContentRepairResult;
    },

    updateSOPLocation: async (
        id: string,
        payload: { parent_id: string | null; sort_order?: number; userId?: string },
    ): Promise<SOPLocationResult> => {
        const response = await fetch(`${API_BASE_URL}/sop/${id}/location`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                userId: payload.userId || CURRENT_USER_ID,
                parent_id: payload.parent_id,
                ...(payload.sort_order === undefined ? {} : { sort_order: payload.sort_order }),
            }),
        });
        const text = await response.text();
        if (!response.ok) {
            throw new Error(parseApiErrorMessage(text, 'Failed to move document page'));
        }
        return JSON.parse(text);
    },

    deleteSOP: async (id: string): Promise<SOPDeleteResult> => {
        const response = await fetch(`${API_BASE_URL}/sop/${id}`, {
            method: 'DELETE'
        });
        if (!response.ok) throw new Error('Failed to delete SOP');
        return response.json();
    },

    promoteSOPToLife: async (
        id: string,
        payload: {
            userId?: string;
            title?: string;
            summary?: { what?: string; why?: string; impact?: string; followup?: string };
        }
    ) => {
        const response = await fetch(`${API_BASE_URL}/sop/${id}/promote-to-life`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ userId: payload.userId || CURRENT_USER_ID, title: payload.title, summary: payload.summary || {} })
        });
        if (!response.ok) {
            const text = await response.text().catch(() => '');
            throw new Error(parseApiErrorMessage(text, 'Failed to promote research item'));
        }
        return response.json();
    },

    // Scenes (for related selection)
    getAllScenes: async (userId: string = CURRENT_USER_ID) => {
         const response = await fetch(`${API_BASE_URL}/history/${userId}`); 
         if (!response.ok) throw new Error('Failed to fetch scenes');
         return response.json();
    },

    // People (for related selection)
    getAllPeople: async (userId: string = CURRENT_USER_ID, view?: 'choices') => {
        const response = await fetch(`${API_BASE_URL}/people/${userId}${view === 'choices' ? '?view=choices' : ''}`);
        if (!response.ok) throw new Error('Failed to fetch people');
        return response.json();
    },

    createPerson: async (personData: any) => {
        const dataToSend = { ...personData, user_id: personData.user_id || CURRENT_USER_ID };
        const response = await fetch(`${API_BASE_URL}/people/create`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(dataToSend)
        });
        if (!response.ok) throw new Error('Failed to create person');
        return response.json();
    },

    updatePerson: async (id: string, personData: any) => {
        const response = await fetch(`${API_BASE_URL}/people/${id}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(personData)
        });
        if (!response.ok) {
            const text = await response.text().catch(() => '');
            const statusHint = `HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`;
            const fallback = `Failed to update person (${statusHint})`;
            throw new Error(parseApiErrorMessage(text, fallback, 160));
        }
        return response.json();
    },

    deletePerson: async (id: string) => {
        const response = await fetch(`${API_BASE_URL}/people/${id}`, {
            method: 'DELETE'
        });
        if (!response.ok) throw new Error('Failed to delete person');
        return response.json();
    },

    updatePersonProfileAnalysis: async (id: string, profileAnalysis: any) => {
        const response = await fetch(`${API_BASE_URL}/people/${id}/profile-analysis`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ profile_analysis: profileAnalysis })
        });
        if (!response.ok) throw new Error('Failed to update profile analysis');
        return response.json();
    },

    getPlannerLists: async (userId: string = CURRENT_USER_ID) => {
        const response = await fetch(`${API_BASE_URL}/planner/lists/${userId}`);
        if (!response.ok) throw new Error('Failed to fetch planner lists');
        return response.json();
    },

    getPlannerItems: async (userId: string = CURRENT_USER_ID, opts?: { view?: 'today' | 'overdue' | 'upcoming'; listId?: string; dueBefore?: string }) => {
        const params = new URLSearchParams();
        if (opts?.view) params.set('view', opts.view);
        if (opts?.listId) params.set('listId', opts.listId);
        if (opts?.dueBefore) params.set('dueBefore', opts.dueBefore);
        const q = params.toString();
        const response = await fetch(`${API_BASE_URL}/planner/items/${userId}${q ? `?${q}` : ''}`);
        if (!response.ok) throw new Error('Failed to fetch planner items');
        return response.json();
    },

    getPlannerEvents: async (userId: string = CURRENT_USER_ID, opts: { startAt: string; endAt: string; listId?: string }) => {
        const params = new URLSearchParams();
        params.set('type', 'event');
        params.set('startAt', opts.startAt);
        params.set('endAt', opts.endAt);
        if (opts.listId) params.set('listId', opts.listId);
        const response = await fetch(`${API_BASE_URL}/planner/items/${userId}?${params.toString()}`);
        if (!response.ok) throw new Error('Failed to fetch planner events');
        return response.json();
    },

    getPlannerCalendarItems: async (userId: string = CURRENT_USER_ID, opts: { startAt: string; endAt: string; listId?: string }) => {
        const params = new URLSearchParams();
        params.set('type', 'calendar');
        params.set('startAt', opts.startAt);
        params.set('endAt', opts.endAt);
        if (opts.listId) params.set('listId', opts.listId);
        const response = await fetch(`${API_BASE_URL}/planner/items/${userId}?${params.toString()}`);
        if (!response.ok) throw new Error('Failed to fetch planner calendar items');
        return response.json();
    },

    createPlannerItem: async (userId: string, item: any) => {
        const response = await fetch(`${API_BASE_URL}/planner/items`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ userId, item })
        });
        if (!response.ok) throw new Error('Failed to create planner item');
        return response.json();
    },

    updatePlannerItem: async (id: string, userId: string, patch: any) => {
        const response = await fetch(`${API_BASE_URL}/planner/items/${id}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ userId, patch })
        });
        if (!response.ok) throw new Error('Failed to update planner item');
        return response.json();
    },

    deletePlannerItem: async (id: string, userId: string) => {
        const response = await fetch(`${API_BASE_URL}/planner/items/${id}?userId=${encodeURIComponent(userId)}`, {
            method: 'DELETE'
        });
        if (!response.ok) throw new Error('Failed to delete planner item');
        return response.json();
    },

    parsePlannerText: async (userId: string, payload: { text: string; listId?: string | null; tzOffsetMinutes?: number }) => {
        const response = await fetch(`${API_BASE_URL}/planner/nl/parse`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ userId, ...payload })
        });
        if (!response.ok) throw new Error('Failed to parse planner text');
        return response.json();
    },

    updatePersonReactionLibrary: async (id: string, reactionLibrary: any[]) => {
        const response = await fetch(`${API_BASE_URL}/people/${id}/reaction-library`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ reaction_library: reactionLibrary })
        });
        if (!response.ok) throw new Error('Failed to update reaction library');
        return response.json();
    },

    analyzePerson: async (personId: string, currentData?: any) => {
        const response = await fetch(`${API_BASE_URL}/people/analyze`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ personId, currentData })
        });
        if (!response.ok) throw new Error('Failed to analyze person');
        return response.json();
    },

    generateAIFollowUpSuggestion: async (personId: string, userId: string = CURRENT_USER_ID) => {
        const response = await fetch(`${API_BASE_URL}/people/${personId}/ai-suggestion`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ userId })
        });
        if (!response.ok) {
            const text = await response.text().catch(() => '');
            throw new Error(parseApiErrorMessage(text, '刷新 AI 建议失败', 160));
        }
        return response.json();
    },

    generateStrategySuggestion: async (personId: string, userId: string = CURRENT_USER_ID) => {
        const response = await fetch(`${API_BASE_URL}/people/${personId}/strategy-suggestion`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ userId })
        });
        if (!response.ok) {
            const text = await response.text().catch(() => '');
            throw new Error(parseApiErrorMessage(text, '生成策略建议失败', 160));
        }
        return response.json();
    },

    evaluateStrategy: async (personId: string, userId: string = CURRENT_USER_ID) => {
        const response = await fetch(`${API_BASE_URL}/people/${personId}/strategy-evaluate`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ userId })
        });
        if (!response.ok) {
            const text = await response.text().catch(() => '');
            throw new Error(parseApiErrorMessage(text, '策略评估失败', 160));
        }
        return response.json();
    },

    getSecretaryDaily: async (userId: string = CURRENT_USER_ID, opts?: { refresh?: boolean }) => {
        const url = new URL(`${API_BASE_URL}/secretary/daily/${encodeURIComponent(userId)}`, window.location.origin);
        if (opts?.refresh) url.searchParams.set('refresh', '1');
        const response = await fetch(url.toString());
        if (!response.ok) throw new Error('Failed to fetch secretary daily');
        return response.json();
    },

    generateScript: async (personId: string, intent?: string, context?: string) => {
        const response = await fetch(`${API_BASE_URL}/people/script`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ personId, intent, context })
        });
        if (!response.ok) throw new Error('Failed to generate script');
        return response.json();
    },

    consultPerson: async (personId: string, query: string) => {
        const response = await fetch(`${API_BASE_URL}/people/consult`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ personId, query })
        });
        if (!response.ok) throw new Error('Failed to consult person');
        return response.json();
    },

    getAdvisorThreads: async (personId: string, userId: string = CURRENT_USER_ID) => {
        const response = await fetch(`${API_BASE_URL}/people/${personId}/advisor/threads?userId=${encodeURIComponent(userId)}`);
        if (!response.ok) throw new Error('Failed to fetch advisor threads');
        return response.json();
    },

    createAdvisorThread: async (personId: string, title?: string, userId: string = CURRENT_USER_ID) => {
        const response = await fetch(`${API_BASE_URL}/people/${personId}/advisor/thread`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ userId, title })
        });
        if (!response.ok) throw new Error('Failed to create advisor thread');
        return response.json();
    },

    getAdvisorThread: async (personId: string, threadId: string, userId: string = CURRENT_USER_ID) => {
        const response = await fetch(`${API_BASE_URL}/people/${personId}/advisor/thread/${threadId}?userId=${encodeURIComponent(userId)}`);
        if (!response.ok) throw new Error('Failed to fetch advisor thread');
        return response.json();
    },

    advisorChat: async (personId: string, payload: { threadId: string; content: string }, userId: string = CURRENT_USER_ID) => {
        const response = await fetch(`${API_BASE_URL}/people/${personId}/advisor/chat`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ userId, ...payload })
        });
        if (!response.ok) throw new Error('Failed to send advisor message');
        return response.json();
    },

    applyAdvisorInsight: async (personId: string, payload: { threadId: string; messageId: string }, userId: string = CURRENT_USER_ID) => {
        const response = await fetch(`${API_BASE_URL}/people/${personId}/advisor/apply`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ userId, ...payload })
        });
        if (!response.ok) throw new Error('Failed to apply advisor insight');
        return response.json();
    },

    getPersonSummary: async (personId: string, forceRefresh: boolean = false, userId: string = CURRENT_USER_ID) => {
        const response = await fetch(`${API_BASE_URL}/people/summary`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ personId, forceRefresh, userId })
        });
        if (!response.ok) {
            const text = await response.text().catch(() => '');
            const statusHint = `HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`;
            if (!text) throw new Error(`获取每日内参失败（${statusHint}）`);
            let parsed: any = null;
            try {
                parsed = JSON.parse(text);
            } catch {
                parsed = null;
            }
            const detail = parsed?.detail || parsed?.error;
            if (detail) throw new Error(`获取每日内参失败（${statusHint}）：${detail}`);
            throw new Error(`获取每日内参失败（${statusHint}）：${truncateGraphemes(text, 300)}`);
        }
        return response.json();
    },

    generatePracticalScenes: async (personId: string) => {
        const response = await fetch(`${API_BASE_URL}/people/practical-scenes`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ personId })
        });
        if (!response.ok) throw new Error('Failed to generate practical scenes');
        return response.json();
    },

    getScenarioCards: async (personId: string, userId: string = CURRENT_USER_ID) => {
        const response = await fetch(`${API_BASE_URL}/people/${personId}/scenario-cards?userId=${encodeURIComponent(userId)}`);
        if (!response.ok) throw new Error('Failed to fetch scenario cards');
        return response.json();
    },

    generateScenarioSimulation: async (personId: string, payload: { query: string; category: string }, userId: string = CURRENT_USER_ID) => {
        const response = await fetch(`${API_BASE_URL}/people/${personId}/scenario-simulate`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ userId, ...payload })
        });
        if (!response.ok) throw new Error('Failed to generate scenario simulation');
        return response.json();
    },

    updateScenarioCard: async (personId: string, sopId: string, patch: any, userId: string = CURRENT_USER_ID) => {
        const response = await fetch(`${API_BASE_URL}/people/${personId}/scenario-cards/${sopId}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ userId, patch })
        });
        if (!response.ok) throw new Error('Failed to update scenario card');
        return response.json();
    },

    deleteScenarioCard: async (personId: string, sopId: string, userId: string = CURRENT_USER_ID) => {
        const response = await fetch(`${API_BASE_URL}/people/${personId}/scenario-cards/${sopId}`, {
            method: 'DELETE',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ userId })
        });
        if (!response.ok) throw new Error('Failed to delete scenario card');
        return response.json();
    },

    applyMapProposal: async (personId: string, proposal: any, userId: string = CURRENT_USER_ID) => {
        const response = await fetch(`${API_BASE_URL}/people/${personId}/map-proposal/apply`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ userId, proposal })
        });
        if (!response.ok) throw new Error('Failed to apply map proposal');
        return response.json();
    },

    ensureVerificationChecklist: async (personId: string, layerKey: string, force: boolean = false) => {
        const response = await fetch(`${API_BASE_URL}/people/verification-checklist`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ personId, layerKey, force })
        });
        if (!response.ok) throw new Error('Failed to generate verification checklist');
        return response.json();
    },

    generateReview: async (logId: number, personId: string) => {
        const response = await fetch(`${API_BASE_URL}/interaction/${logId}/review`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ personId })
        });
        if (!response.ok) throw new Error('Failed to generate review');
        return response.json();
    },

    // Logs
    getInteractionLogs: async (personId: string) => {
        const response = await fetch(`${API_BASE_URL}/interaction/${personId}`);
        if (!response.ok) throw new Error('Failed to fetch logs');
        return response.json();
    },

    createInteractionLog: async (logData: any) => {
        const response = await fetch(`${API_BASE_URL}/interaction/create`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(logData)
        });
        if (!response.ok) throw new Error('Failed to create log');
        return response.json();
    },

    updateInteractionLog: async (logId: string | number, updates: any) => {
        const response = await fetch(`${API_BASE_URL}/interaction/${logId}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(updates || {})
        });
        if (!response.ok) throw new Error('Failed to update log');
        return response.json();
    },

    deleteInteractionLog: async (logId: string | number) => {
        const response = await fetch(`${API_BASE_URL}/interaction/${logId}`, {
            method: 'DELETE'
        });
        if (!response.ok) throw new Error('Failed to delete log');
        return response.json();
    },

    createInteractionLogsFromText: async (payload: { person_id: string; text: string; default_date?: string; userId?: string }) => {
        let response: Response;
        try {
            response = await fetch(`${API_BASE_URL}/interaction/parse-create`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });
        } catch (err) {
            throw new Error('网络连接失败：云端后端可能不可达或尚未发布该接口');
        }
        if (!response.ok) {
            if (response.status === 404) {
                throw new Error('云端后端尚未发布 AI 提取接口（/api/interaction/parse-create），请先部署后端最新版');
            }
            const text = await response.text().catch(() => '');
            throw new Error(parseApiErrorMessage(text, 'AI提取互动记录失败', 200));
        }
        return response.json();
    },

    // Review Sessions
    getReviewSessions: async (userId: string = CURRENT_USER_ID) => {
        const response = await fetch(`${API_BASE_URL}/review/list/${userId}`);
        if (!response.ok) throw new Error('Failed to fetch review sessions');
        return response.json();
    },

    createReviewSession: async (sessionData: any) => {
        const dataToSend = { ...sessionData, user_id: sessionData.user_id || CURRENT_USER_ID };
        const response = await fetch(`${API_BASE_URL}/review/create`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(dataToSend)
        });
        if (!response.ok) throw new Error('Failed to create review session');
        return response.json();
    },

    chatReview: async (sessionId: string, userInput: string) => {
        const response = await fetch(`${API_BASE_URL}/review/chat`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ userId: CURRENT_USER_ID, sessionId, userInput })
        });
        if (!response.ok) throw new Error('Failed to chat review');
        return response.json();
    },

    linkReviewToPerson: async (reviewId: string, personId: string) => {
        const response = await fetch(`${API_BASE_URL}/review/link-person`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ reviewId, personId })
        });
        if (!response.ok) throw new Error('Failed to link person');
        return response.json();
    },

    saveSOPDraft: async (reviewId: string, summaryData: any) => {
        const response = await fetch(`${API_BASE_URL}/review/save-sop-draft`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ reviewId, summaryData })
        });
        if (!response.ok) throw new Error('Failed to save SOP draft');
        return response.json();
    },

    analyzeSOP: async (content: string) => {
        const response = await fetch(`${API_BASE_URL}/sop/analyze`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ content })
        });
        return response.json();
    },

    getUserStats: async (userId: string = CURRENT_USER_ID) => {
        const response = await fetch(`${API_BASE_URL}/user/stats/${userId}`);
        if (!response.ok) throw new Error('Failed to fetch user stats');
        return response.json();
    },

    // NPC Relations
    createNPCRelation: async (relationData: any) => {
        const dataToSend = { ...relationData, user_id: relationData.user_id || CURRENT_USER_ID };
        const response = await fetch(`${API_BASE_URL}/npc/relation/create`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(dataToSend)
        });
        if (!response.ok) throw new Error('Failed to create NPC relation');
        return response.json();
    },

    getNPCRelations: async (userId: string = CURRENT_USER_ID) => {
        const response = await fetch(`${API_BASE_URL}/npc/relation/list/${userId}`);
        if (!response.ok) throw new Error('Failed to fetch NPC relations');
        return response.json();
    }
};
