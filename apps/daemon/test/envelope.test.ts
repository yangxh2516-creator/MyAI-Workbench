import { expect, it } from "vitest";
import { Store } from "../src/db/store.ts";
import { buildEnvelope } from "../src/orchestrator/envelope.ts";

it("selects active rules and accurately describes changes since the injected version", () => {
  const db = new Store(":memory:");
  try {
    const work = db.createWork({ title: "讨论" });
    const key = { work_id: work.id, room: "main", agent_id: "codex" } as const;
    const create = (id: string) => db.createBoardItem({ work_id: work.id, column_kind: "goal_redline",
      source_sender_id: "human", id, content: id });
    create("old"); create("gone");
    const session = db.saveSession(key, { provider_session_ref: "ref", last_injected_board_version: 2 });
    const board = () => ({ work: db.getWork(work.id)!, items: db.listBoardItems(work.id), changes: db.boardChanges(work.id) });
    expect(buildEnvelope(board(), "main", false, session).suffix).toBe("黑板 v2 未变化，继续遵守");
    for (const full of [buildEnvelope(board(), "main", true, session), buildEnvelope(board(), "main", false),
      buildEnvelope(board(), "main", false, { ...session, turns_since_full_board: 6 })]) {
      expect(full.full).toBe(true);
      for (const term of ["目标与红线", "角色与分工", "踩坑演进", "语言", "pushback", "没有单间上下文", "ask_peer", "派到对方单间"]) expect(full.prefix + full.suffix).toContain(term);
    }
    db.updateBoardItem(work.id, "old", { content: "修订" });
    db.deleteBoardItem(work.id, "gone");
    create("new");
    db.createBoardItem({ work_id: work.id, column_kind: "role_division", source_sender_id: "codex", content: "暂不公开" });
    const withSkill = buildEnvelope(board(), "main", true, session, true, true, true, undefined, "Skill: review");
    expect(withSkill.prefix).toContain("Skill: review");
    expect(withSkill.suffix).not.toContain("Skill: review");
    const full = buildEnvelope(board(), "main", false, session);
    expect(full.prefix + full.suffix).toContain("修改 R1、归档 R2、新增 R2");
    expect(full.prefix + full.suffix).not.toContain("暂不公开");
    db.updateWork(work.id, { rigor_level: "L0" });
    expect(buildEnvelope(board(), "main", true, session).suffix).toBe("");
  } finally { db.close(); }
});
