// Shared by the desktop inbox and the cross-work counts. Avoid selecting
// unpublished proposal text, private messages, drafts or obsolete revisions.
export const pendingPlanUpdates = `SELECT p.work_id,p.message_id,p.revision,m.room,m.created_at,r.agent_id,
      json_extract(p.proposal_json,'$.kind') AS operation,json_extract(p.proposal_json,'$.step') AS step
      FROM plan_proposals p JOIN messages m
      ON m.work_id=p.work_id AND m.id=p.message_id JOIN runs r
      ON r.id=m.run_id AND r.work_id=p.work_id AND r.room=m.room AND r.agent_id=m.sender_id
      WHERE m.sender_kind='agent' AND r.status='completed' AND r.blind_group_id IS NULL AND p.status='pending'
      AND p.revision=coalesce((SELECT max(t.revision) FROM task_plan_events t WHERE t.work_id=p.work_id),0)
      AND coalesce(r.input_msg_range,'') NOT LIKE 'plan:%'`;
