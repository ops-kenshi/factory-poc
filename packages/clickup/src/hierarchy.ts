// Browsing the ClickUp hierarchy (workspace → space → folder) and reading a folder's statuses, for onboarding.
// Ported from cards' cards_clickup/hierarchy.py, on top of the fork's client.
import type { Api, ClickUpStatus, Request } from "task-clickup/src/lib.ts";

export interface Node {
  id: string;
  name: string;
  // A space's colour (`#rrggbb`), when ClickUp sends one.
  color?: string;
}

export interface FolderNode extends Node {
  lists: Node[];
}

export interface FolderStatus {
  status: string;
  type?: string;
  color?: string;
  // The ids of the folder's lists that have this status.
  lists: string[];
}

export interface FolderStatuses {
  // In board order: each list's own order, merged.
  statuses: FolderStatus[];
  lists: Node[];
  // True when some lists lack some statuses: moving a card to a missing status fails.
  mismatched: boolean;
}

export function createHierarchy(request: Request, api: Api) {
  const teams = async (): Promise<Node[]> =>
    (await request<{ teams: Node[] }>("/team")).teams.map(({ id, name }) => ({ id: String(id), name }));

  const spaces = async (teamId: string): Promise<Node[]> =>
    (await request<{ spaces: Node[] }>(`/team/${teamId}/space?archived=false`)).spaces.map(({ id, name, color }) => ({
      id: String(id),
      name,
      // Its colour, where ClickUp sends one.
      ...(typeof color === "string" && /^#[0-9a-f]{6}$/i.test(color) ? { color } : {}),
    }));

  // Folders come with their lists inline.
  const folders = async (spaceId: string): Promise<FolderNode[]> =>
    (await request<{ folders: { id: string; name: string; lists?: Node[] }[] }>(`/space/${spaceId}/folder?archived=false`)).folders.map((f) => ({
      id: String(f.id),
      name: f.name,
      lists: (f.lists ?? []).map(({ id, name }) => ({ id: String(id), name })),
    }));

  // Every status used by the folder's lists (or by the given lists), in board order.
  async function folderStatuses(folderId: string, listIds?: string[]): Promise<FolderStatuses> {
    const lists = listIds?.length
      ? await Promise.all(listIds.map((id) => api.getList(id)))
      : await Promise.all((await api.getFolder(folderId)).lists.map((l) => api.getList(l.id)));
    const perList = lists.map((l) => ({ id: String(l.id), statuses: sortStatuses(l.statuses ?? []) }));
    const statuses = mergeStatuses(perList);
    return {
      statuses,
      lists: lists.map((l) => ({ id: String(l.id), name: l.name })),
      mismatched: statuses.some((s) => s.lists.length !== lists.length),
    };
  }

  return { teams, spaces, folders, folderStatuses };
}

export const sortStatuses = (statuses: ClickUpStatus[]): ClickUpStatus[] =>
  [...statuses].sort((a, b) => (a.orderindex ?? 0) - (b.orderindex ?? 0));

// Merges each list's ordered statuses into one order: a status first seen in a later list goes right after its
// predecessor in that list (like cards' merge_order). Names match case-insensitively.
export function mergeStatuses(perList: { id: string; statuses: ClickUpStatus[] }[]): FolderStatus[] {
  const merged: FolderStatus[] = [];
  const key = (s: string) => s.toLowerCase();
  for (const list of perList) {
    let after = -1;
    for (const s of list.statuses) {
      const at = merged.findIndex((m) => key(m.status) === key(s.status));
      if (at >= 0) {
        if (!merged[at]!.lists.includes(list.id)) merged[at]!.lists.push(list.id);
        after = at;
        continue;
      }
      merged.splice(after + 1, 0, { status: s.status, type: s.type, color: s.color, lists: [list.id] });
      after += 1;
    }
  }
  return merged;
}
