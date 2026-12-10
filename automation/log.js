// Shared audit-trail writer — every agent calls this so run_log stays consistent.

export async function logRun(env, agent, topicId, status, message) {
  await env.DB
    .prepare(`INSERT INTO run_log (agent, topic_id, status, message) VALUES (?, ?, ?, ?)`)
    .bind(agent, topicId, status, message)
    .run();
}
