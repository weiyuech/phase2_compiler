import test from 'node:test'
import assert from 'node:assert/strict'
import { programChangeScope } from '../server/programs.js'
import { configurationChangeAffects } from '../server/delivery-config.js'

test('program changes are scoped to the playback path they touch', () => {
  assert.equal(programChangeScope({ revision: 3 }), 'none')
  assert.equal(programChangeScope({ barrageNamed: false }), 'barrage')
  assert.equal(programChangeScope({ barrageReplyRules: { intervalMinutes: 1, limit: 2, honorAbove: null, fanAbove: null } }), 'barrage')
  assert.equal(programChangeScope({ barragePlaybackMode: 'interrupt' }), 'barrage')
  assert.equal(programChangeScope({ barrageKnowledge: '旧版资料' }), 'barrage')
  assert.equal(programChangeScope({ stationaryText: '新的定点资料' }), 'stationary')
  assert.equal(programChangeScope({ stationarySpeech: { route: 'mp3', playbackMode: 'repeat-one', audioAssetIds: [] } }), 'stationary')
  assert.equal(programChangeScope({ stationaryGroups: [] }), 'stationary')
  assert.equal(programChangeScope({ activeStationaryGroupId: 'group-a' }), 'stationary')
  // Switching the active flow can stop either a point or a stationary run.
  assert.equal(programChangeScope({ mode: 'stationary' }), 'all')
  assert.equal(programChangeScope({ tourTransitSpeech: { route: 'tts', playbackMode: 'once', audioAssetIds: [] } }), 'tour')
  assert.equal(programChangeScope({ barrageNamed: false, stationaryText: '新的定点资料' }), 'all')
  assert.equal(programChangeScope({ barrageNamed: false, revision: 4 }), 'barrage')
  assert.equal(programChangeScope({ unknownField: true }), 'all')
})

test('service profile changes are scoped by their playback path', () => {
  assert.equal(configurationChangeAffects('barrage'), 'barrage')
  // Cruise covers both point and stationary playback, so it must stop either one.
  assert.equal(configurationChangeAffects('cruise'), 'all')
  assert.equal(configurationChangeAffects('transit'), 'none')
  assert.equal(configurationChangeAffects(undefined), 'all')
  assert.equal(configurationChangeAffects('unknown'), 'all')
})
