import type {DatabaseSync} from "node:sqlite";
import type {RecoveryItem} from "@myai/shared/contracts";

// Includes old databases where no pre-interruption phase was recorded.
export const pendingRecovery=`SELECT r.work_id,COUNT(*) AS n,MAX(r.ended_at) AS at
  FROM runs r LEFT JOIN run_recovery c ON c.run_id=r.id
  WHERE r.status='failed' AND r.error_text='daemon_restart' AND coalesce(c.decision,'pending')='pending'
  GROUP BY r.work_id`;

export function recoveryItems(db:DatabaseSync,work:string,run?:string):RecoveryItem[]{
  const rows=db.prepare(`SELECT r.id AS run_id,r.room,r.agent_id,r.access_mode,r.started_at,
    r.ended_at AS interrupted_at,coalesce(c.phase,'unknown') AS phase,coalesce(c.decision,'pending') AS decision,
    coalesce(c.revision,0) AS revision,c.checked_at,t.id AS trigger,
    CASE WHEN r.blind_group_id IS NULL THEN (SELECT m.id FROM messages m WHERE m.work_id=r.work_id AND
      m.room=r.room AND m.sender_kind='agent' AND m.sender_id=r.agent_id AND m.run_id=r.id ORDER BY m.id DESC LIMIT 1)
      END AS reply,
    CASE WHEN s.post_tree_ref IS NOT NULL THEN json_array_length(s.changed_files_json) END AS changes,
    (s.post_tree_ref IS NOT NULL AND s.pruned_at IS NULL) AS has_snapshot,
    (r.blind_group_id IS NOT NULL) AS blind
    FROM runs r LEFT JOIN run_recovery c ON c.run_id=r.id
    LEFT JOIN messages t ON t.id=r.trigger_msg_id AND t.work_id=r.work_id AND t.room=r.room
    LEFT JOIN run_snapshots s ON s.work_id=r.work_id AND s.run_id=r.id
    WHERE r.work_id=? AND r.status='failed' AND r.error_text='daemon_restart'`+
    (run?" AND r.id=?":"")+" ORDER BY (coalesce(c.decision,'pending')='pending') DESC,r.ended_at DESC,r.rowid DESC")
    .all(work,...(run?[run]:[]));
  return rows.map(row=>({
    run_id:String(row.run_id),room:String(row.room),agent_id:String(row.agent_id),
    access_mode:row.access_mode as RecoveryItem["access_mode"],phase:row.phase as RecoveryItem["phase"],
    decision:row.decision as RecoveryItem["decision"],revision:Number(row.revision),
    started_at:Number(row.started_at),interrupted_at:Number(row.interrupted_at??row.started_at),
    checked_at:row.checked_at as number|null,trigger:row.trigger as number|null,reply:row.reply as number|null,
    changes:row.changes as number|null,has_snapshot:!!row.has_snapshot,blind:!!row.blind,
  }));
}
