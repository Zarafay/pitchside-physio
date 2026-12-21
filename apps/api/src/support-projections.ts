// Own-account export is intentionally narrower than staff case history.
export const supportCaseExportSQL = `select id,conversation_id,status,version,response_phase,response_due_at,response_hours,response_policy_version,created_at,updated_at from private.support_cases where requester_id=$1 order by created_at,id`;
export const supportStatusExportSQL = `select t.id,t.case_id,t.status,t.to_version version,t.created_at from private.support_case_transitions t join private.support_cases c on c.id=t.case_id where c.requester_id=$1 and t.action='status' order by t.created_at,t.id`;
