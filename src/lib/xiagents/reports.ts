import type Database from "better-sqlite3";

/** Reports are durable records, independent of the temporary job and run tables. */
export function migrateAgentReports(db: Database.Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS xiagent_report (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, agent_id TEXT NOT NULL, publication_id TEXT,
    created_at INTEGER NOT NULL, data TEXT, deleted_at INTEGER
  ); CREATE INDEX IF NOT EXISTS xiagent_report_owner ON xiagent_report(owner, agent_id, created_at);`);
}

export type AgentReport = { id: string; publicationId: string | null; createdAt: number; data: { summary: string; sources: { title: string; url: string | null; publisher: string | null; claims: string[] }[] } };

/** Replaying a job never recreates a report the owner deliberately removed. */
export function saveAgentReport(db: Database.Database, report: AgentReport & { owner: string; agentId: string }) {
  migrateAgentReports(db);
  db.prepare("INSERT OR IGNORE INTO xiagent_report (id, owner, agent_id, publication_id, created_at, data) VALUES (?, ?, ?, ?, ?, ?)")
    .run(report.id, report.owner, report.agentId, report.publicationId, report.createdAt, JSON.stringify(report.data));
}

export function agentReports(db: Database.Database, owner: string, agentId: string): AgentReport[] {
  migrateAgentReports(db);
  const rows = db.prepare<[string, string], { id: string; publication_id: string | null; created_at: number; data: string }>("SELECT id, publication_id, created_at, data FROM xiagent_report WHERE owner = ? AND agent_id = ? AND deleted_at IS NULL ORDER BY created_at DESC, id DESC").all(owner, agentId);
  return rows.map(row => ({ id: row.id, publicationId: row.publication_id, createdAt: row.created_at, data: JSON.parse(row.data) as AgentReport["data"] }));
}

/** Clear report content but retain its id as an idempotency tombstone. */
export function deleteAgentReport(db: Database.Database, owner: string, agentId: string, id: string, now = Date.now()): boolean {
  migrateAgentReports(db);
  return db.prepare("UPDATE xiagent_report SET data = NULL, publication_id = NULL, deleted_at = ? WHERE owner = ? AND agent_id = ? AND id = ? AND deleted_at IS NULL").run(now, owner, agentId, id).changes === 1;
}
