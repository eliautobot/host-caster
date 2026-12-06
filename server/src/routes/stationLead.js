// Only the account's saved station order decides who leads. Older apps with no context
// can still use included standard voices; they cannot accidentally spend a premium allowance.
export function isStationLead(app, userId, stationId, hostId) {
  if (typeof stationId !== 'string' || !stationId || typeof hostId !== 'string' || !hostId) return false;
  return Boolean(app.db.prepare(`
    SELECT 1 FROM sync_docs AS d, json_each(d.json, '$.stations') AS station
    WHERE d.user_id = ? AND station.type = 'object' AND station.value ->> '$.id' = ?
      AND station.value ->> '$.hostIds[0]' = ? LIMIT 1
  `).get(userId, stationId, hostId));
}
