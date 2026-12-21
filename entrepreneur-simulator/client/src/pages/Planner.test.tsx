import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import Planner from './Planner';
import { preloadTodayPlanner } from '../services/plannerView';

const lists = [{ id: 'inbox', name: '收集箱', is_default_inbox: true }, { id: 'work', name: '工作' }];
const task = (title: string, date = new Date()) => ({
  id: title, title, type: 'task', status: 'open', due_at: date.toISOString(),
});

function mockPlanner(resolve: (url: URL, init?: RequestInit) => Response | Promise<Response>) {
  const requests: URL[] = [];
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    const url = new URL(input, window.location.origin);
    requests.push(url);
    if (url.pathname.includes('/secretary/')) return Response.json({});
    return resolve(url, init);
  });
  return requests;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('consumes a preloaded inbox once, then fetches only visible work for a week or another list', async () => {
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  const requests = mockPlanner(({ pathname, searchParams }) => {
    if (pathname.includes('/birthdays/')) return Response.json([]);
    const selected = searchParams.get('listId');
    return Response.json({
      lists: selected ? undefined : lists,
      tasks: [task(selected === 'work' ? '工作事项' : '今天事项')],
      overdue: searchParams.has('dueBefore') ? [task('遗留事项', yesterday)] : [],
    });
  });
  preloadTodayPlanner();
  await Promise.resolve();
  render(<Planner />);
  expect(await screen.findByDisplayValue('今天事项')).toBeInTheDocument();
  expect(screen.getByDisplayValue('遗留事项')).toBeInTheDocument();
  expect(requests).toHaveLength(3);
  expect(requests[0].searchParams.has('listId')).toBe(false);
  expect(requests[0].searchParams.get('dueBefore')).toEqual(requests[0].searchParams.get('startAt'));
  fireEvent.click(screen.getByText('周'));
  await waitFor(() => expect(screen.queryByText('加载中')).not.toBeInTheDocument());
  expect(requests[3].searchParams.get('listId')).toBe('inbox');
  expect(requests[3].searchParams.has('dueBefore')).toBe(false);
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'work' } });
  expect(await screen.findByDisplayValue('工作事项')).toBeInTheDocument();
  expect(requests[4].searchParams.get('listId')).toBe('work');
  expect(requests).toHaveLength(5);
});

it('ignores old list responses and refreshes the visible view after a write', async () => {
  let release!: (value: Response) => void;
  const slow = new Promise<Response>(resolve => { release = resolve; });
  let saved = false;
  const requests = mockPlanner(({ pathname, searchParams }, init) => {
    if (pathname.includes('/birthdays/')) return Response.json([]);
    if (searchParams.get('listId') === 'work') return slow;
    if (init?.method === 'PUT') {
      saved = true;
      return Response.json({});
    }
    return Response.json({ lists, tasks: [task(saved ? '已更新' : '今天事项')], overdue: [] });
  });
  render(<Planner />);
  await screen.findByDisplayValue('今天事项');
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'work' } });
  fireEvent.change(screen.getByRole('combobox'), { target: { value: '' } });
  await screen.findByDisplayValue('今天事项');
  await act(async () => { release(Response.json({ tasks: [task('延迟返回')], overdue: [] })); });
  expect(screen.queryByDisplayValue('延迟返回')).not.toBeInTheDocument();
  fireEvent.click(screen.getByTitle('标记完成'));
  await screen.findByDisplayValue('已更新');
  expect(requests[requests.length - 1].searchParams.get('listId')).toBe('inbox');
});

it('falls back to scoped legacy endpoints while the new server is unavailable', async () => {
  const requests = mockPlanner(({ pathname, searchParams }) => {
    if (pathname.includes('/lists/')) return Response.json(lists);
    if (pathname.includes('/people/')) return Response.json([]);
    if (pathname.includes('/items/')) return Response.json(
      searchParams.has('view') ? [] : [task('旧版任务'), { ...task('日历事件'), type: 'event' }],
    );
    return new Response(null, { status: 404 });
  });
  render(<Planner />);
  await screen.findByDisplayValue('旧版任务');
  expect(screen.queryByDisplayValue('日历事件')).not.toBeInTheDocument();
  const reads = requests.filter(url => url.pathname.includes('/items/'));
  expect(reads.map(url => url.searchParams.get('listId'))).toEqual(['inbox', 'inbox']);
});
