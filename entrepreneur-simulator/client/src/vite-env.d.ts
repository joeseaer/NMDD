/// <reference types="vite/client" />

interface Window {
  __NMDD_SESSION__: Promise<boolean>;
  __NMDD_PLANNER_READ__?: { url: string; request: Promise<Response> };
}
