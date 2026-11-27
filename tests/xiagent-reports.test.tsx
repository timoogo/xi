import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { renderToStaticMarkup } from "react-dom/server";
import { ReportList } from "../src/components/xiagents/report-list";
import { agentReports, deleteAgentReport, saveAgentReport } from "../src/lib/xiagents/reports";

test("reports survive retries, stay owner scoped, and cannot reappear after manual deletion", () => {
  const db = new Database(":memory:");
  try {
    const report = { id: "job-1", owner: "alice", agentId: "agent", publicationId: "publication", createdAt: 1,
      data: { summary: "Analyse terminée", sources: [{ title: "Source", publisher: "Journal", url: "https://example.org", claims: ["Citation exacte"] }] } };
    saveAgentReport(db, report);
    saveAgentReport(db, report);
    assert.equal(agentReports(db, "alice", "agent").length, 1);
    assert.deepEqual(agentReports(db, "bob", "agent"), []);
    assert.equal(deleteAgentReport(db, "bob", "agent", report.id), false);
    const html = renderToStaticMarkup(<ReportList agentId="agent" initial={agentReports(db, "alice", "agent")} />);
    assert.match(html, /Analyse terminée/);
    assert.match(html, /Citation exacte/);
    assert.match(html, /Supprimer le rapport/);
    assert.equal(deleteAgentReport(db, "alice", "agent", report.id), true);
    assert.equal((db.prepare("SELECT data FROM xiagent_report WHERE id = ?").get(report.id) as { data: string | null }).data, null);
    saveAgentReport(db, report);
    assert.deepEqual(agentReports(db, "alice", "agent"), []);
  } finally { db.close(); }
});
