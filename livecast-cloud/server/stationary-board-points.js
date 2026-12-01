// The archive FK ties a recording to a group. Require its room library entry
// as well so the button and the player agree on which files are available.
export const stationaryGroupRecordings = `FROM audio_assets a
  JOIN room_audio_assets r ON r.tenant_id=a.tenant_id AND r.asset_id=a.id AND r.room_id=a.stationary_room_id`

export async function readStationaryBoardPoints(tx, tenantId, roomId) {
  const { rows } = await tx.query(`SELECT g.id,g.name,g.position+1 AS sort,
    EXISTS (SELECT 1 ${stationaryGroupRecordings}
      WHERE a.tenant_id=g.tenant_id AND a.stationary_room_id=g.room_id AND a.stationary_group_id=g.id) AS enabled
    FROM room_stationary_groups g WHERE g.tenant_id=$1 AND g.room_id=$2 ORDER BY g.position`, [tenantId, roomId])
  return rows
}
