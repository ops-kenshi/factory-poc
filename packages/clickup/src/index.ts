// ClickUp for factory: the task-click-up fork (vendor/, imported through its side-effect-free src/lib.ts), plus
// hierarchy browsing, folder statuses and the token source.
import { createApi, createClient, type Fetch } from "task-clickup/src/lib.ts";
import { createHierarchy } from "./hierarchy.ts";

export * from "./hierarchy.ts";
export * from "./auth.ts";
export {
  createPoller,
  taskMarkdown,
  renderTaskMarkdown,
  type Api,
  type Batch,
  type ClickUpCommentBlock,
  type ClickUpTask,
  type Poller,
  type Select,
  type TaskDetail,
} from "task-clickup/src/lib.ts";

// One ClickUp connection: the fork's API calls plus hierarchy browsing, sharing one client.
export function connect(token: string, fetch?: Fetch) {
  const request = createClient({ token, fetch });
  const api = createApi(request);
  return { request, api, hierarchy: createHierarchy(request, api) };
}

export type ClickUp = ReturnType<typeof connect>;
