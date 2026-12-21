import { CURRENT_USER_ID } from '../config/currentUser';
import { apiFetch, startInitialRead } from './apiFetch';
import { api } from './api';

type ViewQuery = { startAt: string; endAt: string; listId?: string; dueBefore?: string };
const plannerBase = `/api/planner`;
const user = encodeURIComponent(CURRENT_USER_ID);
const viewUrl = (query: ViewQuery) => {
  const params = new URLSearchParams({ startAt: query.startAt, endAt: query.endAt });
  if (query.listId) params.set('listId', query.listId);
  if (query.dueBefore) params.set('dueBefore', query.dueBefore);
  return `${plannerBase}/view/${user}?${params}`;
};

export function preloadTodayPlanner() {
  const date = new Date();
  const startAt = new Date(date.setHours(0, 0, 0, 0)).toISOString();
  const endAt = new Date(date.setHours(23, 59, 59, 999)).toISOString();
  const url = viewUrl({ startAt, endAt, dueBefore: startAt });
  const initial = window.__NMDD_PLANNER_READ__;
  delete window.__NMDD_PLANNER_READ__;
  // Midnight or a changed time zone can put the early read on a different day.
  startInitialRead(url, initial?.url === url ? initial.request : undefined);
}

export async function getPlannerView(query: ViewQuery) {
  const response = await apiFetch(viewUrl(query));
  if (response.ok) return response.json();
  if (response.status !== 404) throw new Error('待办加载失败');

  // Older servers may still be running during a staged rollout.
  const lists = query.listId ? undefined : await api.getPlannerLists(CURRENT_USER_ID);
  const listId = query.listId || lists?.find((list: { is_default_inbox?: boolean }) => list.is_default_inbox)?.id;
  const [items, overdue] = await Promise.all([
    api.getPlannerCalendarItems(CURRENT_USER_ID, { startAt: query.startAt, endAt: query.endAt, listId }),
    query.dueBefore
      ? api.getPlannerItems(CURRENT_USER_ID, { view: 'overdue', listId, dueBefore: query.dueBefore })
      : [],
  ]);
  return { lists, tasks: items.filter((item: { type: string }) => item.type === 'task'), overdue };
}

export async function getPlannerBirthdays() {
  const response = await apiFetch(`${plannerBase}/birthdays/${user}`);
  if (response.ok) return response.json();
  if (response.status !== 404) throw new Error('生日提醒加载失败');
  return api.getAllPeople(CURRENT_USER_ID);
}
