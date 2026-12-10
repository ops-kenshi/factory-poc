import type { Database } from "bun:sqlite";
import type { NewProject, Project } from "@factory/core";

type Row = { id: string; name: string; repo_path: string; repo_url: string | null; created_at: number };

const toProject = (r: Row): Project => ({
  id: r.id,
  name: r.name,
  repoPath: r.repo_path,
  repoUrl: r.repo_url,
  createdAt: r.created_at,
});

export function projectsRepo(sqlite: Database) {
  return {
    create(p: NewProject, now = Date.now()): Project {
      const row: Row = { id: Bun.randomUUIDv7(), name: p.name, repo_path: p.repoPath, repo_url: p.repoUrl ?? null, created_at: now };
      sqlite
        .query("INSERT INTO projects(id, name, repo_path, repo_url, created_at) VALUES ($id, $name, $repo_path, $repo_url, $created_at)")
        .run(row);
      return toProject(row);
    },

    get(id: string): Project | null {
      const r = sqlite.query<Row, [string]>("SELECT * FROM projects WHERE id = ?").get(id);
      return r ? toProject(r) : null;
    },

    list(): Project[] {
      return sqlite.query<Row, []>("SELECT * FROM projects ORDER BY created_at").all().map(toProject);
    },
  };
}
