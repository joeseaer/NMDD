import { lazy, Suspense, type ComponentProps } from 'react';

const loadEditor = () => import('./SmartDocumentEditor');
const Editor = lazy(async () => ({ default: (await loadEditor()).SmartDocumentEditor }));

// On a deep link the document and editor can load in parallel. A failed
// speculative import can still be retried when React mounts the editor.
export function preloadDocumentEditor() {
  void loadEditor().catch(() => undefined);
}

export function LazyDocumentEditor(props: ComponentProps<typeof Editor>) {
  return (
    <Suspense fallback={<div role="status" className="smart-document-canvas text-sm text-gray-500">正在加载编辑器…</div>}>
      <Editor {...props} />
    </Suspense>
  );
}
