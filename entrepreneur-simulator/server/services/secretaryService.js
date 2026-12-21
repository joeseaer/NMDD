const OpenAI = require('openai');
const dbService = require('./dbService');
const documentContextService = require('./documentContextService');
const { getLlmApiKey, getLlmModel, getOpenAIClientOptions } = require('./llmConfig');
const { resolveUserId } = require('../config/currentUser');
const { extractJsonObject } = require('../utils/aiResponse');

let openaiClient = null;

const dailyCache = new Map();
const pendingDaily = new Map();

function parseStrategyLayer(privateInfoRaw) {
  if (!privateInfoRaw || typeof privateInfoRaw !== 'string') return {};
  try {
    const obj = JSON.parse(privateInfoRaw);
    const s = obj?.strategy_layer && typeof obj.strategy_layer === 'object' ? obj.strategy_layer : {};
    return {
      relation_positioning: String(s.relation_positioning || '').trim(),
      relation_priority: String(s.relation_priority || '').trim(),
      relation_stage: String(s.relation_stage || '').trim(),
      short_term_goal_30d: String(s.short_term_goal_30d || '').trim(),
      mid_term_goal_90d: String(s.mid_term_goal_90d || '').trim(),
      expected_rhythm: String(s.expected_rhythm || '').trim(),
      contact_frequency: String(s.contact_frequency || '').trim(),
      weekly_time_budget_hours: String(s.weekly_time_budget_hours || '').trim(),
      strategy_status: String(s.strategy_status || '').trim(),
      strategy_roi_score: String(s.strategy_roi_score || '').trim(),
      updated_at: String(s.updated_at || '').trim(),
    };
  } catch {
    return {};
  }
}

function toDateKeyLocal(d) {
  const x = d instanceof Date ? d : new Date();
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
}

function getModel() {
  return getLlmModel();
}

function getOpenAIClientOrNull() {
  if (openaiClient) return openaiClient;
  const apiKey = getLlmApiKey();
  if (!apiKey) return null;
  openaiClient = new OpenAI(getOpenAIClientOptions());
  return openaiClient;
}

async function getSecretaryDaily({ userId, refresh }) {
  const uid = resolveUserId(userId);
  const now = new Date();
  const nowText = toDateKeyLocal(now);

  const cacheKey = `${uid}:${nowText}:v3`;
  if (!refresh && dailyCache.has(cacheKey)) {
    const cached = dailyCache.get(cacheKey);
    return { ...cached, cached: true, date: nowText };
  }

  if (!refresh && pendingDaily.has(cacheKey)) return pendingDaily.get(cacheKey);
  const work = buildSecretaryDaily(uid, now, nowText);
  pendingDaily.set(cacheKey, work);
  try {
    const result = await work;
    // A manual refresh may have superseded this request while the AI ran.
    if (pendingDaily.get(cacheKey) === work) dailyCache.set(cacheKey, result);
    return result;
  } finally {
    if (pendingDaily.get(cacheKey) === work) pendingDaily.delete(cacheKey);
  }
}

async function buildSecretaryDaily(uid, now, nowText) {
  const start = new Date(now);
  start.setDate(start.getDate() - 3); // 过去3天
  const end = new Date(now);
  end.setDate(end.getDate() + 14); // 未来14天

  const [people, events, tasks] = await Promise.all([
    dbService.getPeopleProfiles(uid, { forSecretary: true }),
    dbService.listPlannerItems({ userId: uid, type: 'event', startAt: start.toISOString(), endAt: end.toISOString() }),
    dbService.listPlannerItems({ userId: uid, type: 'task', status: 'open' }),
  ]);

  const peoplePayload = (people || []).map((p) => ({
    id: p.id,
    name: p.name,
    identity: p.identity,
    relationship_strength: p.relationship_strength,
    last_interaction_date: p.last_interaction_date,
    last_interaction: p.last_interaction,
    strategy_layer: parseStrategyLayer(p.private_info),
  }));

  const plannerPayload = {
    events: (events || []).map(e => ({ id: e.id, title: e.title, start: e.start_at, end: e.end_at })),
    tasks: (tasks || []).slice(0, 30).map(t => ({ id: t.id, title: t.title, due: t.due_at }))
  };

  // Build document memory from notes/SOPs that are relevant to today's decisions.
  const decisionQuery = [
    nowText,
    ...peoplePayload.map((p) => `${p.name || ''} ${p.identity || ''} ${p.last_interaction || ''}`),
    ...plannerPayload.events.map((e) => e.title || ''),
    ...plannerPayload.tasks.map((t) => t.title || ''),
  ].join(' ');
  const documentContext = await documentContextService.buildDecisionDocumentContext({
    userId: uid,
    query: decisionQuery,
    maxBlocks: 10,
  });
  const sopPayload = (documentContext.references || []).map((ref) => ({
    ref_id: ref.ref_id,
    id: ref.doc_id,
    block_id: ref.block_id,
    title: ref.title,
    category: ref.category,
    heading: ref.heading,
    snippet: ref.snippet,
    url: ref.url,
  }));

  const client = getOpenAIClientOrNull();
  if (!client) {
    const res = {
      available: false,
      suggestions: [],
      general_reminders: [],
      message: 'LLM_API_KEY 未配置',
      cached: false,
      date: nowText,
      document_context: { corpus: documentContext.corpus, references: documentContext.references },
    };
    return res;
  }

  const prompt = `你是用户的“全能精神秘书”。

当前日期：${nowText}
目标：基于用户的人脉网络、待办日程以及近期的经验随笔，给出当天或近几天的【综合行动建议与提醒】。

你将收到以下数据：
1. 【人脉库】：包含关系强度、上次互动及深度性格分析。
2. 【日程与待办】：用户记录的近期日程事件及未完成的任务。
3. 【随笔与经验】：用户最近记录的感悟或SOP。

请输出 JSON 格式（不要 markdown 标记），包含以下两个数组：
{
  "suggestions": [
    {
      "person_id": string,
      "person_name": string,
      "when": "today"|"tomorrow"|"this_week",
      "reason": string (30字以内),
      "action": string (可执行的一句话，如"发微信问候并约30分钟电话")
    }
  ],
  "general_reminders": [
    {
      "type": "task" | "idea" | "warning",
      "title": string (简短标题),
      "content": string (具体的提醒内容，结合了待办或随笔的洞察，50字以内),
      "priority": "high" | "medium" | "low",
      "source_document_refs": string[] (如 ["D1"], 没有则 [])
    }
  ]
}

规则：
- suggestions：最多 3 条；专注【人脉维护】，挑选关系强度高需维护、或很久没联系、或性格分析暗示需要推进的人。
- 必须结合每个人的 strategy_layer：
  1) strategy_status 为“暂停/退出”时默认降频，不要安排高投入推进动作，除非存在重大触发事件。
  2) expected_rhythm 为“快速熟络”时，可提高本周触达优先级。
  3) relation_positioning 为“降低投入/观察中”时，优先低成本动作。
  4) relation_priority 为 P0 时优先级更高；strategy_roi_score < 50 时不建议继续高投入。
- general_reminders：最多 3 条；专注【事务与认知提醒】。可以是对某个重要待办的催促、对某个日程的提前准备建议、或者是结合某篇近期随笔给出今天的行为准则（例如"你前天随笔写到要注意情绪控制，今天下午有重要会议，请注意深呼吸"）。如果没有特别要提醒的，可以少于3条。
- 如果使用了【随笔与经验】中的内容，请在 reason/content 中自然说明依据，并在 source_document_refs 中填入对应 D 编号；不要硬引用弱相关材料。

【数据输入】
人脉库: ${JSON.stringify(peoplePayload)}
日程与待办: ${JSON.stringify(plannerPayload)}
随笔与经验: ${JSON.stringify(sopPayload)}
文档检索统计: ${JSON.stringify(documentContext.corpus)}
`;

  try {
    const completion = await client.chat.completions.create({
      model: getModel(),
      messages: [{ role: 'system', content: prompt }],
    });
    const parsed = extractJsonObject(completion?.choices?.[0]?.message?.content);
    if (!parsed || typeof parsed !== 'object') {
      const res = {
        available: true,
        suggestions: [],
        general_reminders: [],
        message: 'AI 输出解析失败',
        cached: false,
        date: nowText,
        document_context: { corpus: documentContext.corpus, references: documentContext.references },
      };
      return res;
    }
    
    const suggestions = Array.isArray(parsed.suggestions) ? parsed.suggestions : [];
    const general_reminders = Array.isArray(parsed.general_reminders) ? parsed.general_reminders : [];
    
    const res = {
      available: true,
      suggestions: suggestions
        .map((s) => ({
          person_id: String(s.person_id || ''),
          person_name: String(s.person_name || ''),
          when: String(s.when || ''),
          reason: String(s.reason || ''),
          action: String(s.action || ''),
          source_document_refs: Array.isArray(s.source_document_refs) ? s.source_document_refs.map((x) => String(x)).filter(Boolean).slice(0, 3) : [],
        }))
        .filter((s) => s.person_name && s.action)
        .slice(0, 3),
      general_reminders: general_reminders
        .map((g) => ({
          type: String(g.type || 'idea'),
          title: String(g.title || ''),
          content: String(g.content || ''),
          priority: String(g.priority || 'medium'),
          source_document_refs: Array.isArray(g.source_document_refs) ? g.source_document_refs.map((x) => String(x)).filter(Boolean).slice(0, 3) : [],
        }))
        .filter((g) => g.title && g.content)
        .slice(0, 3),
      cached: false,
      date: nowText,
      document_context: {
        corpus: documentContext.corpus,
        references: documentContext.references,
      },
    };
    return res;
  } catch (e) {
    const res = {
      available: true,
      suggestions: [],
      general_reminders: [],
      message: e?.message || 'AI 请求失败',
      cached: false,
      date: nowText,
      document_context: { corpus: documentContext.corpus, references: documentContext.references },
    };
    return res;
  }
}

module.exports = { getSecretaryDaily, getOpenAIClientOrNull, getModel };

