import { preloadTodayPlanner } from '../services/plannerView';
import { preloadDocumentList } from '../services/api';

export const defaultHome = import.meta.env.VITE_DEFAULT_HOME || 'planner';

export const pageLoaders = {
  dashboard: () => import('../pages/Dashboard'),
  training: () => import('../pages/Training'),
  review: () => import('../pages/Review'),
  notes: () => import('../pages/NoteManager'),
  'real-review': () => import('../pages/RealReview'),
  assistant: () => import('../pages/ChatAssistant'),
  'evolution-tree': () => import('../pages/EvolutionTree'),
  settings: () => import('../pages/Settings'),
  planner: () => import('../pages/Planner'),
  research: () => import('../pages/ResearchWorkspace'),
  'editor-lab': () => import('../pages/EditorLab'),
  relationships: () => import('../features/relationships/Relationships'),
  whiteboards: () => import('../pages/Whiteboards'),
  wardrobe: () => import('../pages/Wardrobe'),
  whiteboardEditor: () => import('../pages/WhiteboardEditorPage'),
};

// Only the authenticated initial route can start data alongside page code.
// Sidebar hover/focus continues to preload code alone.
export function prepareInitialPage(pathname: string) {
  const route = pathname.toLowerCase().replace(/\/+$/, '') || '/' + defaultHome;
  if (route === '/planner') {
    preloadTodayPlanner();
    void pageLoaders.planner().catch(() => undefined);
  } else if (route === '/notes' || route === '/sop' || route === '/research') {
    preloadDocumentList(route === '/research' ? 'research' : 'life');
  }
}

export function preloadPage(to: string) {
  const [section, id] = to.split(/[?#]/)[0].split('/').filter(Boolean);
  const key = section === 'whiteboards' && id ? 'whiteboardEditor'
    : section === 'personality' ? 'relationships' : section;
  const loader = pageLoaders[key as keyof typeof pageLoaders];
  return loader?.();
}
