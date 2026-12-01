import { randomInt } from 'node:crypto'
import { stationaryGroupRecordings } from './stationary-board-points.js'

export async function readShortcutRecordings(tx, { tenantId, roomId, pointId }) {
  return (await tx.query(`SELECT a.id ${stationaryGroupRecordings}
    WHERE a.tenant_id=$1 AND a.stationary_room_id=$2 AND a.stationary_group_id=$3
    ORDER BY a.created_at DESC,a.id`, [tenantId, roomId, pointId])).rows.map(row => row.id)
}

export async function readShortcutSchedule(tx, { tenantId, roomId }) {
  const { rows } = await tx.query(`SELECT r.playback_mode,(SELECT f.asset_id FROM room_flow_audio f
    WHERE f.tenant_id=r.tenant_id AND f.room_id=r.room_id AND f.flow=r.flow AND f.scene=r.scene
    ORDER BY f.position LIMIT 1) AS selected
    FROM room_flow_routes r WHERE r.tenant_id=$1 AND r.room_id=$2 AND r.flow='stationary' AND r.scene='speech'`,
  [tenantId, roomId])
  return rows[0] || { playback_mode: 'repeat-one', selected: null }
}

export function nextShortcutRecording(run, recordings) {
  if (!recordings.length) return null
  if (run.schedule.playback_mode !== 'shuffle') {
    run.repeatId ??= recordings.includes(run.schedule.selected) ? run.schedule.selected : recordings[0]
    return recordings.includes(run.repeatId) ? run.repeatId : null
  }
  let remaining = recordings.filter(id => !run.played.has(id))
  if (!remaining.length) {
    run.played.clear()
    remaining = recordings
  }
  const id = remaining[randomInt(remaining.length)]
  run.played.add(id)
  return id
}
