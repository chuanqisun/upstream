import { createWorkerSqliteDb } from "../db/worker-db";
import { createMemoryMediaStore } from "../media/opfs-store";
import { DEFAULT_CONFIG } from "../state/config";
import { createWorkspaceStore, type WorkspaceStore } from "../state/workspace-store";

export interface DemoBootstrap {
  ws: WorkspaceStore;
  demoExitUrl: string;
}

export function createDemoBootstrap(): DemoBootstrap {
  const demoUrl = new URL("demo/vektor.sqlite3", document.baseURI).href;
  const demoExitUrl = typeof location !== "undefined" ? location.pathname : "./";

  const db = createWorkerSqliteDb({ demoUrl });
  const ws = createWorkspaceStore({ db, mediaStore: createMemoryMediaStore(), initialConfig: { ...DEFAULT_CONFIG } });
  return { ws, demoExitUrl };
}
