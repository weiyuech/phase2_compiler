import { randomUUID } from 'node:crypto'
import { createRobotGateway, normalizeRobotInventory } from './runtime/robot-gateway.js'
import { registerRobotDeviceBindings } from './robot-device-bindings.js'
import { authenticateIssuedRobot, issuedRobotInventoryOverlaps, listIssuedRobots } from './robot-issuance.js'
import { createVendorRobotSource } from './runtime/vendor-robot-source.js'
import { createVendorPlayback } from './runtime/vendor-playback.js'
import { PlaybackCoordinator } from './runtime/playback-coordinator.js'
import { createBrowserOutput, browserId, isBrowser } from './runtime/browser-output.js'
import { liveRoomRoutes, liveRoomScope, roomMutationRoute } from './live-room-scope.js'
import { choice, fail, id, object } from './validation.js'
import { requireSet } from './profiles.js'
import { getProgram } from './programs.js'
import { readStationaryPlaylist } from './assets.js'
import { nextShortcutRecording, readShortcutRecordings, readShortcutSchedule } from './stationary-shortcut.js'
import { readStationaryBoardPoints } from './stationary-board-points.js'
import { SPEECH_SPEED_DEFAULT, validSpeechSpeed } from './speech-speed.js'

// A barrage reply is only useful while the comment is still on screen.
const BARRAGE_REPLY_TTL_MS = 90 * 1000

function nextRound(loop) {
  if (!loop.loop) return null
  const previous = loop.plan?.text ?? loop.plan?.sentences.join('') ?? ''
  return { plan: null, iteration: loop.iteration + 1, previousText: previous.slice(0, 2000) }
}

/** Device ownership comes from the installed inventory or a platform issuance.
 * Room binding is customer-managed and persisted with tenant RLS + uniqueness.
 * The queue serializes binding changes with the final transport write, while
 * synthesis runs outside it so new selections can abort old preparation. */
export async function registerRobotDevices(app, { inventory = [], production = false,
  tlsProxyAddresses = [], vendorRobotStateUrl, vendorRobotFetch, vendorPlaybackSocket, prepareAudio, verifyOwnership = async () => {}, probeService,
  robotSentenceInsertEnabled = false, robotSentenceInsertTrialScope = null } = {}) {
  inventory = normalizeRobotInventory(inventory)
  if (inventory.length && await issuedRobotInventoryOverlaps(app.database, inventory)) {
    throw new Error('Installed robot inventory conflicts with previously issued devices')
  }
  const queues = new Map(), loops = new Map(), pendingBarrage = new Map(), pendingStarts = new Map(), startEpochs = new Map(), listeners = new Set()
  const pendingTourBoundaries = new Map(), pendingTourStarts = new Map(), completionBasis = new Map()
  const startKey = ({ tenantId, roomId }) => JSON.stringify([tenantId, roomId])
  const archiveWarnings = new Map()
  const shortcuts = new Map()
  async function prepareForOutput(input, loop) {
    const audio = await prepareAudio(input)
    if (loop && loops.get(loop.deviceId) === loop && audio.archive?.warning) {
      const key = startKey(loop), code = audio.archive.warning
      const skipped = (archiveWarnings.get(key)?.skipped || 0) + 1
      archiveWarnings.delete(key)
      archiveWarnings.set(key, { code, skipped, message: code === 'ROOM_AUDIO_POOL_FULL'
        ? '音频库已满，请清理音频后继续保存。' : '音频保存失败，请检查音频存储服务。' })
      if (archiveWarnings.size > 256) archiveWarnings.delete(archiveWarnings.keys().next().value)
    }
    return audio
  }
  const notify = event => { for (const listener of listeners) { try { Promise.resolve(listener(event)).catch(() => {}) } catch {} } }
  const cancelBarrage = deviceId => {
    const queue = pendingBarrage.get(deviceId) || []
    pendingBarrage.delete(deviceId)
    const claim = browser.get(deviceId)
    if (claim?.pendingInsertion) browser.setInsertion(claim, null)
    for (const context of queue) context.controller.abort()
  }
  const activePlayback = state => ['preparing', 'dispatching', 'dispatched', 'playing'].includes(state.status)
  const byId = new Map(inventory.map(device => [device.deviceId, device]))
  const vendorScopes = new Map()
  const scoped = (tenantId, fn) => app.database.withTenant(tenantId, fn)
  const serial = (tenantId, fn) => {
    const next = (queues.get(tenantId) || Promise.resolve()).then(fn)
    const tail = next.catch(() => {})
    queues.set(tenantId, tail)
    tail.finally(() => { if (queues.get(tenantId) === tail) queues.delete(tenantId) })
    return next
  }
  const findNative = (tenantId, deviceId) => byId.get(deviceId) ||
    scoped(tenantId, async tx => (await listIssuedRobots(tx, tenantId, deviceId))[0])
  const hasNative = async (tx, tenantId) => inventory.some(device => device.tenantId === tenantId) ||
    (await tx.query('SELECT EXISTS(SELECT 1 FROM issued_robot_devices WHERE tenant_id=$1) AS present', [tenantId])).rows[0].present
  const owned = async (tenantId, deviceId) => {
    const identity = await findNative(tenantId, deviceId)
    if (!identity || identity.tenantId !== tenantId) fail(404, '设备尚未分配给当前账号，请联系平台完成设备登记')
    return identity
  }
  async function nativeBinding(tx, tenantId, deviceId) {
    const { rows } = await tx.query(`SELECT b.room_id,b.tenant_id,b.vendor_assignment_id,r.name,
      coalesce(b.device_id,a.device_id) AS device_id FROM robot_room_bindings b
      JOIN rooms r ON r.tenant_id=b.tenant_id AND r.id=b.room_id
      LEFT JOIN vendor_robot_assignments a ON a.tenant_id=b.tenant_id AND a.id=b.vendor_assignment_id AND a.matched
      WHERE b.tenant_id=$1 AND (b.device_id=$2 OR a.device_id=$2)`, [tenantId, deviceId])
    return rows.length === 1 ? rows[0] : null
  }
  const binding = (tenantId, deviceId) => scoped(tenantId, tx => nativeBinding(tx, tenantId, deviceId))
  const preferNative = native => gateway.online(native.deviceId) || !vendor.configured
  async function roomBinding(tenantId, roomId, forPlayback = false) {
    const pair = await scoped(tenantId, async tx => {
      await requireSet(tx, tenantId, roomId)
      return (await tx.query(`SELECT b.*,a.device_id AS vendor_device_id,a.matched,a.device_code FROM robot_room_bindings b
        LEFT JOIN vendor_robot_assignments a ON a.tenant_id=b.tenant_id AND a.id=b.vendor_assignment_id
        WHERE b.tenant_id=$1 AND b.room_id=$2`, [tenantId, roomId])).rows[0]
    })
    if (!pair?.vendor_assignment_id) return pair || null
    const native = pair.vendor_device_id && await findNative(tenantId, pair.vendor_device_id)
    if (pair.matched && native?.tenantId === tenantId && preferNative(native)) {
      return { ...pair, device_id: native.deviceId, native }
    }
    if (forPlayback && !vendor.configured) fail(409, '厂商播放服务尚未启用，目前仅支持查看连接状态')
    if (!pair.matched || !pair.vendor_device_id || (native && native.tenantId !== tenantId)) {
      if (forPlayback) fail(409, '请先核对并绑定机器人的完整设备编号')
      return null
    }
    vendorScopes.set(pair.vendor_device_id, { tenantId, roomId, deviceId: pair.vendor_device_id })
    await vendor.refresh()
    return { ...pair, device_id: pair.vendor_device_id }
  }
  const room = (tenantId, roomId) => scoped(tenantId, tx => requireSet(tx, tenantId, roomId))
  const selectedBinding = async (tenantId, roomId, forPlayback = false) => {
    const selected = await room(tenantId, roomId)
    return selected.output_target === 'browser'
      ? { room_id: selected.id, device_id: browserId(selected.id) }
      : roomBinding(tenantId, selected.id, forPlayback)
  }
  const bindingTransport = pair => isBrowser(pair.device_id) ? 'browser' : pair.vendor_assignment_id && !pair.native ? 'vendor' : 'native'
  const outputIdentity = (tenantId, pair) => bindingTransport(pair) === 'native'
    ? pair.native || owned(tenantId, pair.device_id) : { tenantId, deviceId: pair.device_id }
  const transport = kind => kind === 'vendor' ? vendor : gateway
  const session = (deviceId, kind) => isBrowser(deviceId) ? browser.get(deviceId)?.claimId : transport(kind).sessionId(deviceId)
  const online = (deviceId, kind) => isBrowser(deviceId) ? !!browser.get(deviceId) :
    kind === 'vendor' ? !!vendor.sessionId(deviceId) : gateway.online(deviceId)
  const cancelStart = scope => {
    const key = startKey(scope)
    startEpochs.set(key, (startEpochs.get(key) || 0) + 1)
    pendingStarts.get(key)?.abort()
    pendingStarts.delete(key)
  }
  function clearLoop(deviceId) {
    const loop = loops.get(deviceId)
    const activeClaim = browser.get(deviceId)
    if (activeClaim?.pendingInsertion) browser.setInsertion(activeClaim, null)
    for (const slot of loop?.upcoming || []) slot.controller.abort()
    const paused = loop?.paused
    if (paused) {
      const claim = browser.get(deviceId)
      if (claim) browser.cancelPaused(claim, paused.state.streamId)
      coordinator._retire(paused.state)
      paused.state.suspended = false
      paused.state.controller.abort()
      paused.state.externalCleanup?.()
    }
    loops.delete(deviceId)
  }
  const browser = createBrowserOutput(claim => {
    cancelStart(claim)
    clearLoop(claim.deviceId)
    cancelBarrage(claim.deviceId)
    void coordinator.stop(claim).catch(() => {})
    notify({ type: 'browser-disconnected', tenantId: claim.tenantId, roomId: claim.roomId })
  })
  async function restoreTrack(loop) {
    const paused = loop?.paused
    if (!paused) return false
    const claim = browser.get(loop.deviceId)
    if (!claim) return false
    if (!paused.reason && !await coordinator.resumeBilling(paused.state)) { clearLoop(loop.deviceId); return true }
    if (loops.get(loop.deviceId) !== loop || loop.paused !== paused || paused.state.controller.signal.aborted) return true
    delete loop.paused
    coordinator.restore(paused.state)
    if (paused.reason) {
      void coordinator.receiptAsync({ ...loop, streamId: paused.state.streamId, type: 'audio_finished', reason: paused.reason, playedMs: paused.playedMs }).catch(() => {})
    } else {
      browser.setCommand(claim, { ...paused.command, resume: true })
    }
    return true
  }
  async function sync(identity, { force = false } = {}) {
    const data = await scoped(identity.tenantId, async tx => {
      const pair = await nativeBinding(tx, identity.tenantId, identity.deviceId)
      const points = pair ? await readStationaryBoardPoints(tx, identity.tenantId, pair.room_id) : []
      return { pair, points }
    })
    return gateway.sync(identity, data.pair, data.points, { force }) ? data : null
  }
  function refreshBoardPoints({ tenantId, roomId }) {
    const devices = gateway.connectedIdentities(roomId.toLowerCase()).filter(device => device.tenantId === tenantId.toLowerCase())
    if (!devices.length) return
    return serial(tenantId.toLowerCase(), async () => {
      for (const identity of devices) await sync(identity)
    }).catch(() => app.log.warn('Unable to refresh robot stationary groups'))
  }
  const gateway = createRobotGateway({ server: app.server, inventory, production, tlsProxyAddresses,
    robotSentenceInsertEnabled, robotSentenceInsertTrialScope,
    authenticateIssued: (deviceId, tokenHash) => authenticateIssuedRobot(app.database, deviceId, tokenHash),
    onHello: identity => serial(identity.tenantId, async () => {
      const synced = await sync(identity)
      if (!synced) return
      forgetShortcut(identity)
      const { pair, points } = synced
      const diagnostic = { event: 'robot_hello_sync', boardLast4: identity.deviceId.slice(-4),
        roomId: pair?.room_id || null, bound: !!pair, pointCount: points.length,
        advertisedFeatures: identity.advertisedFeatures, sentenceInsertEnabled: robotSentenceInsertEnabled === true,
        sentenceInsertTrialOverride: gateway.sentenceInsertTrialOverride({ tenantId: identity.tenantId, deviceId: identity.deviceId,
          roomId: pair?.room_id, sessionId: identity.sessionId }),
        sentenceInsertMatched: gateway.supportsSentenceInsert({ tenantId: identity.tenantId, deviceId: identity.deviceId,
          roomId: pair?.room_id, sessionId: identity.sessionId }) }
      if (production) console.info(JSON.stringify(diagnostic))
      else app.log.info(diagnostic)
      if (!pair) return
      const previous = vendorScopes.get(identity.deviceId)
      if (previous?.tenantId === identity.tenantId) {
        vendorScopes.delete(identity.deviceId)
        cancelStart(previous)
      }
      notify({ type: 'reconnected', tenantId: identity.tenantId, deviceId: identity.deviceId, roomId: pair.room_id })
      // Reconnect never resumes a prior preparation or continuous program.
      clearLoop(identity.deviceId)
      cancelBarrage(identity.deviceId)
      if (previous?.tenantId === identity.tenantId) await coordinator.stop(identity)
      else coordinator.disconnect(identity)
    }),
    onSelect: input => serial(input.tenantId, () => startShortcut(input)),
    onLegacyEvent: input => app.legacyTourRuntime?.handleLegacyEvent(input),
    onStopRequested: input => serial(input.tenantId, async () => {
      const run = shortcuts.get(input.deviceId)
      if (!run || run.sessionId !== input.sessionId || run.pointId !== input.pointId || run.roomId !== input.roomId
        || gateway.sessionId(input.deviceId) !== run.sessionId) return
      if ((await binding(input.tenantId, input.deviceId))?.room_id === run.roomId) await stopDevice(run, input)
    }),
    onReceipt: receipt => serial(receipt.tenantId, () => {
      if (gateway.sessionId(receipt.deviceId) !== receipt.sessionId) return
      if (receipt.type === 'audio_finished') {
        completionBasis.set(receipt.streamId, receipt.completionBasis === 'estimated' ? 'estimated' : 'device')
        if (completionBasis.size > 1000) completionBasis.delete(completionBasis.keys().next().value)
      }
      const run = shortcuts.get(receipt.deviceId)
      if (receipt.type === 'audio_finished' && ['completed','stopped','failed'].includes(receipt.reason)
        && run?.sessionId === receipt.sessionId && run.activeStreamId === receipt.streamId) run.activeStreamId = null
      return coordinator.receiptAsync({ ...receipt, sessionId: receipt.replay ? undefined : receipt.sessionId, transport: 'native' })
    }).catch(() => {}),
    onInsertReceipt: receipt => serial(receipt.tenantId, async () => {
      if (gateway.sessionId(receipt.deviceId) !== receipt.sessionId) return
      const result = await coordinator.nativeInsert.receipt({ ...receipt, transport: 'native' })
      if (result.status === 'invalid' || result.status === 'stale') coordinator._diagnostic('robot_insert_receipt_rejected', receipt,
        { receiptType: receipt.type, rejection: result.status })
      if (!coordinator.nativeInsert.get(receipt)) dispatchBarrage(receipt)
    }).catch(() => {}),
    onDisconnect: identity => serial(identity.tenantId, async () => {
      if (!identity.ready && vendorScopes.has(identity.deviceId)) return
      void app.legacyTourRuntime?.disconnect(identity)?.catch?.(() => {})
      cancelPendingTour(identity.deviceId)
      if (gateway.sessionId(identity.deviceId)) return
      forgetShortcut(identity)
      if (!await binding(identity.tenantId, identity.deviceId)) return
      notify({ type: 'disconnected', tenantId: identity.tenantId, deviceId: identity.deviceId, roomId: coordinator.snapshot(identity).roomId })
      clearLoop(identity.deviceId)
      cancelBarrage(identity.deviceId)
      coordinator.disconnect(identity)
    }).catch(() => {}),
  })
  const vendor = createVendorPlayback({ socketPath: vendorPlaybackSocket,
    onDisconnect(deviceId) {
      const scope = vendorScopes.get(deviceId)
      if (!scope || gateway.online(deviceId)) return
      cancelStart(scope)
      clearLoop(deviceId)
      cancelBarrage(deviceId)
      coordinator.disconnect(scope)
      notify({ ...scope, type: 'disconnected' })
    },
    onReceipt({ deviceId, sessionId, streamId, type, reason, playedMs }) {
      const scope = vendorScopes.get(deviceId)
      if (scope && coordinator.snapshot(scope).streamId === streamId) {
        return serial(scope.tenantId, () => coordinator.receiptAsync({ ...scope, transport: 'vendor', sessionId, streamId, type, reason, playedMs })).catch(() => {})
      }
    },
  })
  // Vendor playback starts with the signed URL; native firmware needs the same
  // compact MP3 URL the vendor bridge would obtain from its signed HEAD.
  async function publishForOutput(audio, transport) {
    const published = await audio.publishForPlayback?.() ?? audio
    return transport === 'native' && published.deviceUrl ? { ...published, url: published.deviceUrl } : published
  }
  // Until the board reports its own preload time, keep a boundary 3s ahead:
  // measured send -> board processing was ~2.4s on 2026-11-17.
  const coordinator = new PlaybackCoordinator({ billing: app.billing, robotSentenceInsertEnabled,
    insertDefaultLeadMs: 3000, prepareAudio: async input => {
      if (input.preparedAudio) {
        input.preparedContext.guard = input.isCurrent
        input.signal.addEventListener('abort', () => input.preparedContext.controller.abort(), { once: true })
        input.signal.throwIfAborted()
        return publishForOutput(input.preparedAudio, input.transport)
      }
      if (!prepareAudio) throw new Error('ROBOT_AUDIO_NOT_CONFIGURED')
      let audio
      if (input.upcoming) {
        const slot = input.upcoming
        slot.guard = input.isCurrent
        input.signal.addEventListener('abort', () => slot.controller.abort(), { once: true })
        input.signal.throwIfAborted()
        const result = await slot.result
        // A failed speculative preparation never sent anything to the board.
        // Give this block its normal foreground attempt once its turn arrives.
        if (result.error && !['ROBOT_AUDIO_BUSY', 'ROBOT_AUDIO_TEMPORARILY_UNAVAILABLE'].includes(result.error.message)) throw result.error
        audio = result.audio
        if (audio?.expiresAt <= Date.now() + 1000) {
          // A long barrage may outlive a prepared URL. Keep the rewrite and
          // refresh the whole round with a fresh bearer URL.
          input.stationaryPlan = audio.stationaryPlan
          slot.controller.abort()
          audio = null
        }
      }
      audio ||= await prepareForOutput(input, input.stationarySession)
      const loop = loops.get(input.deviceId)
      if (input.source === 'stationary' && loop === input.stationarySession && input.isCurrent()) {
        loop.route = audio.route || 'tts'
        loop.plan = audio.stationaryPlan
        loop.fingerprint ||= audio.stationaryPlan?.fingerprint
      }
      return publishForOutput(audio, input.transport)
    },
    gateway: {
      play: input => serial(input.tenantId, async () => {
        // A room that drives an old robot over its own WS link has no issued
        // device, so the device/session handshake below does not apply. The
        // coordinator has already prepared, billed, and selected the stream; all
        // that is left is to write the audio to that socket.
        const legacy = app.directLegacyRuntime
        // Only the dispatch call carries a prepared URL; the earlier enqueue
        // calls for stationary/barrage must fall through untouched.
        if (input.message?.url && legacy?.hasLink?.({ tenantId: input.tenantId, roomId: input.roomId })
          && !isBrowser(input.deviceId)) {
          const startedAt = Date.now()
          await legacy.playPreparedUrl({
            tenantId: input.tenantId, roomId: input.roomId, deviceId: input.deviceId,
            url: input.message.url, streamId: input.message.stream_id,
            boundaries: input.message.sentence_end_ms, source: input.source,
            signal: input.signal, isCurrent: input.isCurrent,
            onFinish: status => {
              const reason = status === 'completed' ? 'completed' : status === 'preempted' ? 'stopped' : 'failed'
              void coordinator.receiptAsync({ tenantId: input.tenantId, roomId: input.roomId,
                deviceId: input.deviceId, streamId: input.message.stream_id, type: 'audio_finished',
                reason, playedMs: Math.max(0, Date.now() - startedAt), transport: input.transport,
                sessionId: input.sessionId }).catch(() => {})
            },
          })
          return
        }
        const run = input.source === 'shortcut' && shortcuts.get(input.deviceId)
        const pair = run ? await binding(input.tenantId, input.deviceId) : await selectedBinding(input.tenantId, input.roomId)
        if (!input.isCurrent() || pair?.device_id !== input.deviceId || pair.room_id !== input.roomId
          || (!run && bindingTransport(pair) !== input.transport)
          || session(input.deviceId, input.transport) !== input.sessionId) throw new Error('ROBOT_BINDING_OR_SESSION_CHANGED')
        await verifyOwnership()
        await input.validateForPlayback?.()
        if (isBrowser(input.deviceId)) browser.play(input, loops.get(input.deviceId)?.paused?.state.streamId)
        else await transport(input.transport).play(input)
        if (run && input.isCurrent()) run.activeStreamId = input.message.stream_id
      }),
      stop: input => isBrowser(input.deviceId) ? browser.stop(input) : transport(input.transport).stop(input),
      supportsSentenceInsert: input => gateway.supportsSentenceInsert(input),
      supportsSentenceBoundaries: input => gateway.supportsSentenceBoundaries?.(input) === true,
      insert: input => serial(input.tenantId, async () => {
        try {
          const pair = await selectedBinding(input.tenantId, input.roomId)
          if (!input.isCurrent() || pair?.device_id !== input.deviceId || pair.room_id !== input.roomId
            || bindingTransport(pair) !== 'native' || gateway.sessionId(input.deviceId) !== input.sessionId) {
            throw new Error('ROBOT_BINDING_OR_SESSION_CHANGED')
          }
          await verifyOwnership()
          await input.validateForPlayback?.()
          input.signal?.throwIfAborted()
          if (!input.isCurrent()) throw new Error('ROBOT_INSERT_CANCELLED')
        } catch (cause) {
          // All checks above precede the gateway write. This failure proves
          // there is no board insertion to cancel or main audio to stop.
          throw Object.assign(new Error('ROBOT_INSERT_NOT_SENT', { cause }), { code: 'ROBOT_INSERT_NOT_SENT' })
        }
        return gateway.insert(input)
      }),
      stopInsert: input => gateway.stopInsert(input),
    },
    diagnose: diagnostic => {
      const entry = { ...diagnostic, timestamp: new Date().toISOString() }
      if (production) console.info(JSON.stringify(entry))
      else app.log.info(entry)
    },
    emit: event => {
      if (event.nativeInsertion) { notify(event); return }
      if (production && event.error === 'ROBOT_PLAYBACK_FAILED' && event.status === 'failed') {
        const { durationMs, playedMs, audioStarted, mediaAccess } = event.diagnostics
        console.info(JSON.stringify({ event: 'robot_playback_failed', timestamp: new Date().toISOString(),
          boardLast4: event.deviceId.slice(-4), streamId: event.streamId, source: event.source,
          durationMs, playedMs, audioStarted, mediaAccess }))
      }
      if (event.source === 'shortcut' && ['failed', 'unknown', 'abandoned', 'stopped'].includes(event.status)) {
        const run = shortcuts.get(event.deviceId)
        if (run && coordinator.snapshot(run).generation === event.generation) {
          shortcuts.delete(run.deviceId)
          run.cancellation.abort()
          if (event.status !== 'stopped') {
            gateway.businessError(run, 4006, event.error === 'BILLING_INSUFFICIENT' ? '余额不足或尚未充值，请充值后继续' : '定点录音无法播放，请检查录音和设备')
            void gateway.stop({ ...run, message: shortcutStopMessage(run) })
            void serial(run.tenantId, () => sync(run, { force: true })).catch(() => {})
          }
        }
      }
      if (event.source === 'stationary' && ['playing', 'dispatched'].includes(event.status)) {
        const loop = loops.get(event.deviceId)
        if (loop) prefetchRound(loop, event.generation)
      }
      if ((isBrowser(event.deviceId) || robotSentenceInsertEnabled) && event.source === 'stationary' && ['playing', 'dispatched'].includes(event.status)) {
        if (pendingBarrage.has(event.deviceId)) void serial(event.tenantId, () => dispatchBarrage(event)).catch(() => {})
      }
      if (['unknown', 'failed', 'abandoned', 'stopped'].includes(event.status)) {
        const zeroPlayed = event.error === 'ROBOT_ZERO_PLAYED'
        if (event.source === 'stationary' && loops.has(event.deviceId)) {
          const diagnostic = { event: 'robot_stationary_disabled', timestamp: new Date().toISOString(),
            boardLast4: event.deviceId.slice(-4), streamId: event.streamId, status: event.status, error: event.error }
          if (production) console.info(JSON.stringify(diagnostic))
          else app.log.info(diagnostic)
        }
        if (event.source === 'stationary' || event.status === 'unknown' || zeroPlayed || event.error?.startsWith('BILLING_')) clearLoop(event.deviceId)
        if (event.status === 'unknown' || zeroPlayed || event.error?.startsWith('BILLING_') || (event.source === 'stationary' && event.streamId &&
            ['failed', 'abandoned'].includes(event.status))) cancelBarrage(event.deviceId)
        // A failed rewrite/synthesis never started an audible stream. Ready
        // replies from the independent listener can use the available output.
        const noStationaryAudio = event.source === 'stationary' && event.status === 'failed' && !event.streamId
        const endedReply = event.source === 'barrage' && ['failed', 'stopped'].includes(event.status)
        if ((noStationaryAudio || endedReply) && !event.error?.startsWith('BILLING_') && !zeroPlayed && online(event.deviceId,
          vendorScopes.get(event.deviceId)?.tenantId === event.tenantId ? 'vendor' : 'native')) void coordinator.settled(event).then(() => advance(event)).catch(() => {})
      }
      if (['tour', 'transit'].includes(event.source) && ['unknown', 'failed', 'abandoned', 'stopped'].includes(event.status)) {
        completionBasis.delete(event.streamId)
        void app.legacyTourRuntime?.handlePlaybackAdvance(event)?.catch?.(() => {})
        if (event.status !== 'unknown') void serial(event.tenantId, () => dispatchBarrage(event)).catch(() => {})
      }
      if (isBrowser(event.deviceId) && event.status === 'unknown') {
        const claim = browser.get(event.deviceId)
        if (claim) browser.drop(claim)
      }
      notify(event)
    },
    onAdvance: advance,
  })
  // Button events, receipts and writes enter the same tenant queue. Release
  // that queue before preparing media so a board stop can cancel the first
  // track or the next track without waiting for audio preparation.
  async function startShortcut(input) {
    const { tenantId, roomId, deviceId, sessionId } = input
    if (gateway.sessionId(deviceId) !== sessionId) return
    const pair = await binding(tenantId, deviceId)
    if (pair?.room_id !== roomId) {
      gateway.businessError(input, 4006, '设备绑定已改变，请重新选点')
      return sync(input, { force: true })
    }
    if (shortcuts.has(deviceId) || loops.has(deviceId) || pendingBarrage.has(deviceId) || activePlayback(coordinator.snapshot(input))) {
      gateway.businessError(input, 4002, '机器人正在播报，请先停止当前播放')
      return
    }
    const schedule = await scoped(tenantId, tx => readShortcutSchedule(tx, input))
    const run = { ...input, transport: 'native', source: 'shortcut', schedule, played: new Set(),
      cancellation: new AbortController(), activeStreamId: null }
    shortcuts.set(deviceId, run)
    await startShortcutTrack(run)
  }
  async function startShortcutTrack(run) {
    try {
      const recordings = await scoped(run.tenantId, tx => readShortcutRecordings(tx, run))
      if (shortcuts.get(run.deviceId) !== run || gateway.sessionId(run.deviceId) !== run.sessionId) return
      const shortcutAssetId = nextShortcutRecording(run, recordings)
      if (!shortcutAssetId) throw new Error('No recording for this shortcut')
      void coordinator.select({ ...run, shortcutAssetId, force: true, signal: run.cancellation.signal,
        isCurrent: () => shortcuts.get(run.deviceId) === run && gateway.sessionId(run.deviceId) === run.sessionId
      }).catch(() => serial(run.tenantId, () => rejectShortcut(run))).catch(() => {})
    } catch {
      await rejectShortcut(run)
    }
  }
  async function rejectShortcut(run) {
    if (shortcuts.get(run.deviceId) !== run) return
    gateway.businessError(run, 4006, '该定点没有可播放的录音，请刷新后重试')
    await stopDevice(run)
    await sync(run, { force: true })
  }
  function shortcutStopMessage(run) {
    return { type: 'stop_audio', point_id: run.pointId, reason: 'user_cancel',
      ...(run.activeStreamId && { stream_id: run.activeStreamId }) }
  }
  async function stopDevice(identity, boardRequest) {
    const run = shortcuts.get(identity.deviceId)
    if (!run || run.tenantId !== identity.tenantId) return coordinator.stop(identity)
    shortcuts.delete(run.deviceId)
    run.cancellation.abort()
    const state = coordinator.snapshot(identity)
    const stopped = state.source === 'shortcut' ? await coordinator.stop(identity, { sendStop: false }) : state
    // A board stop has already unlocked its point and stopped the named track.
    // If another track was dispatched in transit, that specific stream still needs stopping.
    if (!boardRequest || (run.activeStreamId && run.activeStreamId !== boardRequest.streamId)) {
      await gateway.stop({ ...run, message: shortcutStopMessage(run) })
    }
    return stopped
  }
  function forgetShortcut(identity) {
    const run = shortcuts.get(identity.deviceId)
    if (run?.tenantId === identity.tenantId && gateway.sessionId(identity.deviceId) !== run.sessionId) {
      shortcuts.delete(identity.deviceId)
      run.cancellation.abort()
      coordinator.disconnect(run)
    }
  }
  function prefetchRound(loop, generation) {
    if (loop.dispatchedGeneration === generation) return
    loop.dispatchedGeneration = generation
    const next = nextRound(loop)
    if (!next) return
    if (!loop.upcoming.length) prepareRound(loop, next)
  }
  function prepareRound(loop, next) {
    const sessionId = session(loop.deviceId, loop.transport)
    const slot = { controller: new AbortController(), guard: null }
    loop.upcoming.push(slot)
    // The item belongs to the loop across a barrage. Once selected, only its
    // own coordinator stream can access the prepared file.
    const isCurrent = () => !slot.controller.signal.aborted && loops.get(loop.deviceId) === loop &&
      session(loop.deviceId, loop.transport) === sessionId && (slot.guard ? slot.guard() : loop.upcoming.includes(slot))
    slot.result = Promise.resolve().then(() => {
      slot.controller.signal.throwIfAborted()
      return prepareForOutput({ tenantId: loop.tenantId, roomId: loop.roomId, deviceId: loop.deviceId,
        source: 'stationary', pointId: 'stationary', stationaryPlan: next.plan,
        iteration: next.iteration, previousText: next.previousText || '', configurationFingerprint: loop.fingerprint,
        speculative: true, deferPublication: true, signal: slot.controller.signal, isCurrent }, loop)
    }).then(audio => ({ audio }), error => ({ error }))
    return slot
  }
  async function continueStationary(loop, generation) {
    const upcoming = loop.upcoming[0]
    // Keep the completed stream selected while synthesis finishes, so a
    // prepared barrage can take this boundary immediately.
    if (upcoming && !loop.paused) await upcoming.result
    return play({ ...loop, expectedLoop: loop, expectedGeneration: generation, upcoming, force: true })
  }
  function cancelPendingTour(deviceId, source) {
    const waiting = pendingTourStarts.get(deviceId)
    if (waiting && (!source || waiting.input.source === source)) {
      pendingTourStarts.delete(deviceId)
      waiting.input.signal?.removeEventListener('abort', waiting.abort)
      waiting.resolve({ status: 'abandoned' })
    }
    const boundary = pendingTourBoundaries.get(deviceId)
    if (boundary && (!source || boundary.source === source)) pendingTourBoundaries.delete(deviceId)
  }

  function queueTourStart(input) {
    if (pendingTourStarts.has(input.deviceId)) return Promise.resolve({ status: 'busy' })
    return new Promise(resolve => {
      const waiting = { input, resolve, abort: null }
      waiting.abort = () => cancelPendingTour(input.deviceId, input.source)
      pendingTourStarts.set(input.deviceId, waiting)
      input.signal?.addEventListener('abort', waiting.abort, { once: true })
    })
  }

  async function advance(state) {
    if (['tour', 'transit'].includes(state.source)) {
      const boundary = { ...state, completionBasis: completionBasis.get(state.streamId) || 'device' }
      completionBasis.delete(state.streamId)
      const ready = await serial(state.tenantId, async () => {
        const current = coordinator.snapshot(state)
        if (current.generation === state.generation) {
          if (dispatchBarrage(state)) {
            pendingTourBoundaries.set(state.deviceId, boundary)
            return null
          }
          return boundary
        }
        if (current.source === 'barrage' && activePlayback(current)) {
          pendingTourBoundaries.set(state.deviceId, boundary)
        }
        return null
      })
      if (ready) return app.legacyTourRuntime?.handlePlaybackAdvance(ready)
      return
    }
    if (state.source === 'barrage') {
      const waiting = await serial(state.tenantId, async () => {
        if (coordinator.snapshot(state).generation !== state.generation) return { handled: true }
        if (dispatchBarrage(state)) return { handled: true }
        const boundary = pendingTourBoundaries.get(state.deviceId)
        if (boundary) {
          pendingTourBoundaries.delete(state.deviceId)
          return { boundary }
        }
        const start = pendingTourStarts.get(state.deviceId)
        if (start) {
          pendingTourStarts.delete(state.deviceId)
          return { start }
        }
        return null
      })
      if (waiting?.handled) return
      if (waiting?.boundary) return app.legacyTourRuntime?.handlePlaybackAdvance(waiting.boundary)
      if (waiting?.start) {
        const { input, resolve, abort } = waiting.start
        input.signal?.removeEventListener('abort', abort)
        return resolve(coordinator.select(input))
      }
    }
    if (state.source === 'shortcut') {
      return serial(state.tenantId, async () => {
        const run = shortcuts.get(state.deviceId)
        if (run && coordinator.snapshot(run).generation === state.generation) await startShortcutTrack(run)
      })
    }
    const next = await serial(state.tenantId, async () => {
      if (coordinator.snapshot(state).generation !== state.generation) return null
      const loop = loops.get(state.deviceId)
      if (loop && state.source === 'stationary') {
        const cursor = nextRound(loop)
        if (cursor) {
          Object.assign(loop, cursor)
          loop.completedGeneration = state.generation
        } else clearLoop(state.deviceId)
      }
      if (dispatchBarrage(state)) return null
      const currentLoop = loops.get(state.deviceId)
      return currentLoop && currentLoop.tenantId === state.tenantId && currentLoop.roomId === state.roomId ? currentLoop : null
    })
    if (next) return continueStationary(next, state.generation)
  }

  function removeBarrage(deviceId, context) {
    const claim = browser.get(deviceId)
    if (claim?.pendingInsertion?.id === context.id) browser.setInsertion(claim, null)
    const queue = pendingBarrage.get(deviceId)
    if (!queue) return
    const index = queue.indexOf(context)
    if (index !== -1) queue.splice(index, 1)
    if (!queue.length) pendingBarrage.delete(deviceId)
  }

  // The tenant queue serializes every boundary decision and coordinator selection.
  // The first ready reply claims the speaker independently of subsequent synthesis.
  function dispatchBarrage(identity) {
    if (coordinator.nativeInsert.get(identity)) return false
    const queue = pendingBarrage.get(identity.deviceId)
    let context = queue?.[0]
    while (context) {
      if (context.input.tenantId !== identity.tenantId || (identity.roomId && identity.roomId !== context.input.roomId)) return false
      // Speaking a reply the audience stopped waiting for is worse than silence.
      if (context.audioAt && Date.now() - context.audioAt > BARRAGE_REPLY_TTL_MS) {
        context.controller.abort()
        removeBarrage(identity.deviceId, context)
        context = queue[0]
        continue
      }
      if (context.isCurrent() && !(context.audio?.expiresAt <= Date.now() + 1000)) break
      context.controller.abort()
      removeBarrage(identity.deviceId, context)
      context = queue[0]
    }
    if (!context?.audio) return false
    const current = coordinator.snapshot(identity)
    const loop = loops.get(identity.deviceId)
    if (current.source === 'barrage' && activePlayback(current)) return false
    if (['tour', 'transit'].includes(current.source) && activePlayback(current)) return false
    if (current.source === 'stationary') {
      if (current.status === 'completed' && loop && loop.completedGeneration !== current.generation) return false
      if (activePlayback(current)) {
        if (context.input.transport === 'native' && context.input.barragePlaybackMode === 'interrupt'
          && coordinator.nativeInsert.canInsert(context.input)) {
          clearTimeout(context.deadline)
          const pending = coordinator.nativeInsert.insert({ ...context.input, signal: context.controller.signal,
            preparedAudio: context.audio, preparedContext: context })
          removeBarrage(identity.deviceId, context)
          context.resolve(pending)
          return true
        }
        const claim = isBrowser(identity.deviceId) && browser.get(identity.deviceId)
        if (context.input.barragePlaybackMode !== 'interrupt' || !loop || !claim?.command || claim.command.stream_id !== current.streamId) return false
        // Keep the selected stream and its meter active until the browser
        // confirms an actual pause at a reliable sentence boundary.
        if (!claim.command.sentence_end_ms?.length) return false
        if (claim.pendingInsertion?.id !== context.id) browser.setInsertion(claim, {
          id: context.id, target_stream_id: current.streamId, url: context.audio.url,
        })
        return false
      }
    }
    clearTimeout(context.deadline)
    const pending = coordinator.select({ ...context.input, signal: context.controller.signal, force: true,
      preparedAudio: context.audio, preparedContext: context })
    removeBarrage(identity.deviceId, context)
    context.resolve(pending)
    return true
  }

  function enqueueBarrage(input) {
    const { tenantId, deviceId, sessionId } = input
    const queue = pendingBarrage.get(deviceId) || []
    // A collection window issues at most ten selections. Manual calls cannot
    // evict or multiply pending replies while the listener is preparing them.
    if (queue.length >= 10 || (!input.onPrepared && queue.length)) return Promise.resolve({ status: 'busy' })
    const context = { id: randomUUID(), input, controller: new AbortController() }
    const { signal } = context.controller
    context.isCurrent = () => !signal.aborted && session(deviceId, input.transport) === sessionId && (!input.isCurrent || input.isCurrent()) &&
      (context.guard ? context.guard() : queue.includes(context))
    const result = new Promise(resolve => { context.resolve = resolve })
    const abort = () => context.controller.abort()
    signal.addEventListener('abort', () => context.resolve({ status: 'abandoned' }), { once: true })
    if (input.signal?.aborted) return Promise.resolve({ status: 'abandoned' })
    input.signal?.addEventListener('abort', abort, { once: true })
    pendingBarrage.set(deviceId, queue)
    queue.push(context)
    void (async () => {
      try {
        let audio = await prepareAudio({ ...input, deferPublication: true, speculative: true, signal, isCurrent: context.isCurrent })
        if (isBrowser(deviceId)) {
          audio = await publishForOutput(audio, input.transport)
          // The preload and eventual play command must identify the same bytes.
          audio = { ...audio, publishForPlayback: undefined }
        }
        await serial(tenantId, () => {
          if (!context.isCurrent() || audio.expiresAt <= Date.now() + 1000) { abort(); return }
          context.audio = audio
          // The clock starts when the reply is ready, not when it was requested:
          // synthesis time is not the audience's time.
          context.audioAt = Date.now()
          // Production clips acquire their media URL only on dispatch. Honor
          // finite leases for providers that publish a URL during preparation.
          if (Number.isFinite(audio.expiresAt)) {
            context.deadline = setTimeout(abort, Math.max(0, audio.expiresAt - Date.now() - 1000))
            context.deadline.unref?.()
          }
          dispatchBarrage(input)
          input.onPrepared?.()
        })
      } catch (error) {
        const status = signal.aborted ? 'abandoned' : error?.code === 'ROBOT_AUDIO_FILTERED' ? 'skipped' :
          error?.message === 'ROBOT_AUDIO_BUSY' ? 'busy' : 'failed'
        context.resolve(status === 'failed' ? { status, error: 'PLAYBACK_FAILED' } : { status })
        abort()
      }
    })()
    return result.finally(() => {
      clearTimeout(context.deadline)
      input.signal?.removeEventListener('abort', abort)
      removeBarrage(deviceId, context)
    })
  }

  async function play(input) {
    input.signal?.throwIfAborted()
    await app.billing?.assertCanPlay({ tenantId: input.tenantId })
    const { tenantId } = input
    if (!input.roomId && input.deviceId) {
      const pair = await binding(tenantId, input.deviceId)
      if (!pair) fail(409, '直播间尚未绑定机器人')
      input.roomId = pair.room_id
    }
    input.roomId = id(input.roomId).toLowerCase()
    if (input.source === 'stationary' && input.startEpoch === undefined) input.startEpoch = startEpochs.get(startKey(input)) || 0
    if (input.source === 'stationary' && !input.expectedLoop && probeService) {
      const pair = await selectedBinding(tenantId, input.roomId, true)
      if (!pair || !online(pair.device_id, bindingTransport(pair))) fail(409, isBrowser(pair?.device_id) ? '请先在本间连接网页播放器' : '请先绑定并连接机器人')
      input.deviceId = pair.device_id
      input.transport = bindingTransport(pair)
      input.sessionId = session(pair.device_id, input.transport)
      if (!loops.has(pair.device_id)) {
        await scoped(tenantId, async tx => {
          const program = await getProgram(tx, tenantId, input.roomId, { allGroups: false })
          if (program.stationarySpeech.route === 'mp3') {
            await readStationaryPlaylist(tx, tenantId, input.roomId, program.stationarySpeech.playbackMode)
          } else if (!program.stationaryText.trim()) fail(409, '请先填写定点讲解资料；资料留空时可单独开启弹幕')
        })
        const key = startKey(input)
        if (input.startEpoch !== (startEpochs.get(key) || 0)) return { status: 'abandoned' }
        if (pendingStarts.has(key)) fail(409, '定点播报正在检查，请稍后重试')
        const controller = new AbortController()
        const cancel = () => controller.abort()
        input.signal?.addEventListener('abort', cancel, { once: true })
        pendingStarts.set(key, controller)
        try {
          await probeService({ tenantId, roomId: input.roomId, kind: 'cruise', signal: controller.signal })
          if (controller.signal.aborted || pendingStarts.get(key) !== controller) return { status: 'abandoned' }
        } finally {
          if (pendingStarts.get(key) === controller) pendingStarts.delete(key)
          input.signal?.removeEventListener('abort', cancel)
        }
      }
    }
    const started = await serial(tenantId, async () => {
      if (input.startEpoch !== undefined && input.startEpoch !== (startEpochs.get(startKey(input)) || 0)) return { pending: Promise.resolve({ status: 'abandoned' }) }
      input.signal?.throwIfAborted()
      if (input.isCurrent && !(await input.isCurrent())) return { pending: Promise.resolve({ status: 'abandoned' }) }
      const pair = await selectedBinding(tenantId, input.roomId, true)
      if (!pair || (input.deviceId && pair.device_id !== input.deviceId)) fail(409, '本次播放输出已改变或房间未绑定设备')
      const identity = await outputIdentity(tenantId, pair)
      const kind = bindingTransport(pair)
      const sessionId = session(identity.deviceId, kind)
      if (!online(identity.deviceId, kind) || (input.transport && input.transport !== kind)
        || (input.sessionId && input.sessionId !== sessionId)) {
        fail(409, isBrowser(identity.deviceId) ? '网页播放器未连接或连接已改变' : '机器人离线或连接已变化')
      }
      if (shortcuts.has(identity.deviceId)) {
        if (input.source === 'barrage') return { pending: Promise.resolve({ status: 'busy' }) }
        fail(409, '机器人正在播放显示板定点，请先停止')
      }
      if (input.expectedLoop && loops.get(identity.deviceId) !== input.expectedLoop) return { pending: Promise.resolve({ status: 'abandoned' }) }
      if (input.expectedGeneration && coordinator.snapshot(identity).generation !== input.expectedGeneration) return { pending: Promise.resolve({ status: 'abandoned' }) }
      if (input.expectedLoop && !input.expectedGeneration && activePlayback(coordinator.snapshot(identity))) return { pending: Promise.resolve({ status: 'abandoned' }) }
      const source = input.source || 'point'
      if (!['point', 'stationary', 'barrage', 'tour', 'transit'].includes(source)) fail(400, '不支持的机器人播报来源')
      let pointId = ['point', 'tour'].includes(source) ? id(input.pointId) : source
      if (source === 'point') {
        const point = await scoped(tenantId, async tx => (await tx.query('SELECT id FROM points WHERE tenant_id=$1 AND room_id=$2 AND id=$3 AND enabled=true', [tenantId, pair.room_id, pointId])).rows[0])
        if (!point) fail(404, '点位不存在或已停用')
      }
      if (source === 'tour') {
        const point = await scoped(tenantId, async tx => (await tx.query(`SELECT id FROM legacy_tour_points
          WHERE tenant_id=$1 AND room_id=$2 AND id=$3 AND verified=true`, [tenantId, pair.room_id, pointId])).rows[0])
        if (!point) fail(404, '巡游点位不存在或尚未核验')
      }
      if (source === 'transit') {
        const program = await scoped(tenantId, tx => getProgram(tx, tenantId, pair.room_id, { allGroups: false }))
        if (!program.tourTransitSpeech.enabled) fail(409, '巡游过渡播报尚未启用')
      }
      if (source === 'barrage' && (typeof input.text !== 'string' || !input.text.trim() || input.text.length > 2000)) fail(400, '弹幕问题须为 1–2000 字')
      if (source === 'stationary') {
        let loop = loops.get(identity.deviceId)
        if (!input.expectedLoop) {
          if (loop) return { pending: Promise.resolve({ ...coordinator.snapshot(identity), stationaryEnabled: true }) }
          loop = { tenantId, deviceId: identity.deviceId, roomId: pair.room_id, source: 'stationary', transport: kind,
            loop: input.loop !== false, iteration: 1, plan: null, route: null, upcoming: [] }
          archiveWarnings.delete(startKey(loop))
          loops.set(identity.deviceId, loop)
          const current = coordinator.snapshot(identity)
          if (current.source === 'barrage' && activePlayback(current)) {
            prepareRound(loop, loop)
            return { pending: Promise.resolve({ ...current, stationaryEnabled: true }) }
          }
        }
        if (input.expectedLoop && dispatchBarrage(identity)) return { pending: Promise.resolve(coordinator.snapshot(identity)) }
        if (await restoreTrack(loop)) return { pending: Promise.resolve(coordinator.snapshot(identity)) }
        if (input.upcoming) {
          if (loop.upcoming[0] !== input.upcoming) return { pending: Promise.resolve({ status: 'abandoned' }) }
          loop.upcoming.shift()
        }
        input.stationarySession = loop
        input.stationaryPlan = loop.plan
        input.previousText = loop.previousText || ''
        input.iteration = loop.iteration
        input.configurationFingerprint = loop.fingerprint
      } else if (source === 'point') {
        clearLoop(identity.deviceId)
        cancelBarrage(identity.deviceId)
      }
      if (source === 'barrage') {
        if (!input.onPrepared && isBrowser(identity.deviceId)) {
          const current = coordinator.snapshot(identity)
          if (current.source === 'barrage' && activePlayback(current)) return { pending: Promise.resolve({ status: 'busy' }) }
        }
        const nativeInsertion = robotSentenceInsertEnabled === true && kind === 'native'
          && gateway.supportsSentenceInsert({ tenantId, deviceId: identity.deviceId, roomId: pair.room_id, sessionId })
        const barragePlaybackMode = kind === 'browser' || nativeInsertion
          ? (await scoped(tenantId, tx => getProgram(tx, tenantId, pair.room_id, { allGroups: false }))).barragePlaybackMode
          : 'sequential'
        return { pending: enqueueBarrage({ ...input, roomId: pair.room_id, deviceId: identity.deviceId, source, pointId, sessionId, transport: kind, barragePlaybackMode }) }
      }
      const selection = { tenantId, deviceId: identity.deviceId, roomId: pair.room_id, pointId, transport: kind,
        source, stationarySession: input.stationarySession, stationaryPlan: input.stationaryPlan, upcoming: input.upcoming,
        configurationFingerprint: input.configurationFingerprint, previousText: input.previousText, iteration: input.iteration,
        text: input.text, nickname: input.nickname, named: input.named, playbackMode: input.playbackMode, signal: input.signal, isCurrent: input.isCurrent, sessionId, force: input.force || source !== 'point' }
      const current = coordinator.snapshot(identity)
      if (['tour', 'transit'].includes(source) && current.source === 'barrage' && activePlayback(current)) {
        return { pending: queueTourStart(selection) }
      }
      const pending = coordinator.select(selection)
      return { pending }
    })
    return started.pending
  }
  async function stop({ tenantId, roomId, source, preserveShortcut = false }) {
    if (source !== undefined && !['stationary', 'barrage', 'tour', 'transit'].includes(source)) fail(400, '不支持的停止来源')
    roomId = id(roomId).toLowerCase()
    if (!source || source === 'stationary') cancelStart({ tenantId, roomId })
    const result = await serial(tenantId, async () => {
      const pair = await selectedBinding(tenantId, roomId)
      if (!pair) return { playback: { status: 'idle' } }
      const identity = await outputIdentity(tenantId, pair)
      if (!source || ['tour', 'transit'].includes(source)) cancelPendingTour(pair.device_id, source)
      if (!source || source === 'stationary') clearLoop(pair.device_id)
      if (!source || source === 'barrage') cancelBarrage(pair.device_id)
      if (source === 'barrage') await coordinator.nativeInsert.cancel(identity)
      const current = coordinator.snapshot(identity)
      const shortcut = shortcuts.get(pair.device_id)
      const stopCurrent = shortcut ? !preserveShortcut && source !== 'barrage' : !source || current.source === source
      const playback = stopCurrent ? await stopDevice(identity) : current
      if (!source) notify({ type: 'stopped', tenantId, roomId, deviceId: pair.device_id })
      // Select the surviving feature outside the tenant lock.
      if (source === 'stationary' || (['tour', 'transit'].includes(source) && current.source === source)) dispatchBarrage(identity)
      const loop = loops.get(pair.device_id)
      return { playback,
        resume: source === 'barrage' && current.source === 'barrage' && loop ? loop : null }
    })
    if (result.resume) await continueStationary(result.resume)
    return result.playback
  }

  const publicDevice = (identity, pair) => {
    const online = gateway.online(identity.deviceId)
    return { source: 'native', matchStatus: 'matched', deviceId: identity.deviceId, deviceCode: identity.deviceCode,
      name: identity.name, roomId: pair?.room_id || null, online, playbackAvailable: !!(pair?.room_id && online && prepareAudio),
      playback: coordinator.snapshot(identity) }
  }
  const capabilitiesFor = native => ({ browser: !!prepareAudio, protocolVersion: 1, gateway: native, point: native && !!prepareAudio,
    vendorPlayback: vendor.configured, stationary: (native || vendor.configured) && !!prepareAudio,
    barrage: (native || vendor.configured) && !!prepareAudio,
    audioTransport: 'http-url', receiptRequired: true, stationaryTtsBoundary: 'round', stationaryMp3Boundary: 'track', exactPositionResume: false })
  app.decorate('robotRuntime', { play, stop, refreshBoardPoints, capabilities: capabilitiesFor(gateway.enabled), hasNative,
    legacyCommand: input => gateway.legacyCommand(input),
    legacyStatus({ tenantId, roomId, deviceId }) {
      const identity = gateway.connectedIdentities(roomId).find(device => device.tenantId === tenantId && device.deviceId === deviceId)
      return { online: !!identity && gateway.online(deviceId), sessionId: identity?.sessionId ?? null }
    },
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    async status({ tenantId, roomId }) {
      const selected = await room(tenantId, roomId)
      const target = selected.output_target, web = target === 'browser'
      let barragePlaybackMode = web
        ? (await scoped(tenantId, tx => getProgram(tx, tenantId, selected.id, { allGroups: false }))).barragePlaybackMode
        : 'sequential'
      const pair = web ? { device_id: browserId(selected.id), room_id: selected.id } : await roomBinding(tenantId, selected.id)
      const kind = pair && bindingTransport(pair)
      const identity = pair && (kind === 'native' ? pair.native || await findNative(tenantId, pair.device_id) : outputIdentity(tenantId, pair))
      const sentenceInsertion = robotSentenceInsertEnabled === true && kind === 'native' && identity?.tenantId === tenantId
        && gateway.supportsSentenceInsert({ tenantId, deviceId: pair.device_id, roomId: selected.id, sessionId: gateway.sessionId(pair.device_id) })
      if (sentenceInsertion) barragePlaybackMode = (await scoped(tenantId, tx => getProgram(tx, tenantId, selected.id, { allGroups: false }))).barragePlaybackMode
      const stationary = identity?.tenantId === tenantId ? loops.get(identity.deviceId) : null
      const barrage = identity?.tenantId === tenantId ? pendingBarrage.get(identity.deviceId)?.[0] : null
      const capabilities = capabilitiesFor(await scoped(tenantId, tx => hasNative(tx, tenantId)))
      const enabled = web ? !!prepareAudio : kind === 'vendor' ? vendor.available : capabilities.gateway
      const device = kind === 'vendor' ? { deviceId: identity.deviceId, deviceCode: pair.device_code,
        name: pair.device_code, roomId: pair.room_id, source: 'vendor', matchStatus: 'matched',
        online: online(identity.deviceId, 'vendor'), playback: coordinator.snapshot(identity) } :
        !web && identity?.tenantId === tenantId ? publicDevice(identity, pair) : null
      return { target, barragePlaybackMode, browser: { connected: web && online(pair.device_id) }, enabled,
        capabilities: web ? { ...capabilities, stationary: !!prepareAudio, barrage: !!prepareAudio, exactPositionResume: true,
          stationaryTtsBoundary: barragePlaybackMode === 'interrupt' ? 'pause-resume' : 'round',
          stationaryMp3Boundary: barragePlaybackMode === 'interrupt' ? 'pause-resume' : 'track' } : { ...capabilities,
          sentenceInsertion: !!sentenceInsertion, exactPositionResume: !!sentenceInsertion,
          stationaryTtsBoundary: sentenceInsertion && barragePlaybackMode === 'interrupt' ? 'sentence' : 'round',
          stationary: enabled && !!prepareAudio, barrage: enabled && !!prepareAudio }, stationaryEnabled: !!stationary,
        stationary: { enabled: !!stationary, route: stationary?.route || null,
          archiveWarning: archiveWarnings.get(startKey({ tenantId, roomId: selected.id })) || null,
          resumeMode: (sentenceInsertion || web) && barragePlaybackMode === 'interrupt' ? 'exact-position' : stationary?.route === 'mp3' ? 'track-boundary' : 'round-boundary' },
        nativeInsertion: identity?.tenantId === tenantId ? coordinator.nativeInsert.snapshot(identity) : null,
        lastStop: identity?.tenantId === tenantId ? coordinator.lastStop({ ...identity, roomId: selected.id }) : null,
        pendingBarrage: barrage ? (barrage.audio ? 'waiting-for-boundary' : 'preparing') : null,
        device,
        playback: identity?.tenantId === tenantId ? coordinator.snapshot(identity) : { status: 'idle' } }
    },
  })
  registerRobotDeviceBindings(app, { inventory, readVendor: createVendorRobotSource(vendorRobotStateUrl, vendorRobotFetch),
    capabilitiesFor, preferNative, publicNative: publicDevice, refreshPlayback: vendor.refresh, serial, vendorPlayback(row) {
      return { playbackAvailable: !!(row.matched && row.room_id && vendor.sessionId(row.device_id)),
        playback: coordinator.snapshot({ tenantId: row.tenant_id, deviceId: row.device_id }) }
    }, async bindingChanged(tenantId, deviceId, roomId, type) {
      const device = await findNative(tenantId, deviceId)
      if (device && device.tenantId !== tenantId) return
      const previous = vendorScopes.get(deviceId)
      if (previous?.tenantId === tenantId) { cancelStart(previous); vendorScopes.delete(deviceId) }
      clearLoop(deviceId)
      cancelBarrage(deviceId)
      cancelPendingTour(deviceId)
      await app.legacyTourRuntime?.bindingChanged({ tenantId, deviceId, roomId })?.catch(() => {})
      notify({ type, tenantId, deviceId, roomId })
      await stopDevice({ tenantId, deviceId })
      if (device?.tenantId === tenantId) await sync(device)
    } })
  async function outputStatus(scope) {
    const selected = await room(scope.tenantId, scope.roomId)
    const speechSpeed = await scoped(scope.tenantId, async tx => (await tx.query(
      'SELECT speech_speed FROM room_programs WHERE tenant_id=$1 AND room_id=$2',
      [scope.tenantId, scope.roomId])).rows[0]?.speech_speed ?? SPEECH_SPEED_DEFAULT)
    return { target: selected.output_target, speechSpeed,
      browser: { connected: selected.output_target === 'browser' && online(browserId(selected.id)) } }
  }
  async function changeSpeechSpeed(scope, speechSpeed, request) {
    const { tenantId, roomId } = scope
    const eventType = request.params.tenantId ? 'admin.configuration_updated' : 'configuration.updated'
    await app.audit.prepare({ tenantId, eventType })
    return serial(tenantId, async () => scoped(tenantId, async tx => {
      await requireSet(tx, tenantId, roomId, { lock: true })
      // Speed is a program field, so the running round's fingerprint notices it
      // and the next round is synthesized at the new pace. It is deliberately
      // not part of the program editor's revision lock.
      await tx.query(`INSERT INTO room_programs(tenant_id,room_id,speech_speed) VALUES($1,$2,$3)
        ON CONFLICT(tenant_id,room_id) DO UPDATE SET speech_speed=EXCLUDED.speech_speed`,
      [tenantId, roomId, speechSpeed])
      await app.audit.recordWithinTenant(tx, { tenantId, actorUserId: request.auth.userId, targetId: roomId, eventType, outcome: 'success' })
      return { speechSpeed }
    }))
  }
  async function changeOutput(scope, target, request) {
    const { tenantId, roomId } = scope
    const changed = await serial(tenantId, async () => {
      const old = await scoped(tenantId, async tx => {
        const previous = await requireSet(tx, tenantId, roomId, { lock: true })
        if (previous.output_target !== target) {
          await tx.query('UPDATE rooms SET output_target=$1,updated_at=now() WHERE tenant_id=$2 AND id=$3', [target, tenantId, roomId])
          await app.audit.recordWithinTenant(tx, { tenantId, actorUserId: request.auth.userId,
            eventType: request.params.tenantId ? 'admin.configuration_updated' : 'configuration.updated', targetId: roomId, outcome: 'success' })
        }
        return previous.output_target
      })
      if (old === target) return false
      cancelStart(scope)
      const claim = browser.get(browserId(roomId))
      if (claim) browser.drop(claim)
      const pair = await roomBinding(tenantId, roomId)
      if (pair) {
        clearLoop(pair.device_id)
        cancelBarrage(pair.device_id)
        await stopDevice({ tenantId, deviceId: pair.device_id })
      }
      // Invalidate collector starts before releasing the output lock. Its stop
      // may reenter this queue, so await it only after the lock is released.
      return { stopping: app.barrageRuntime?.stopRoom({ ...scope, reason: 'output-changed' }) }
    })
    if (changed) await changed.stopping
    return outputStatus(scope)
  }
  for (const prefix of liveRoomRoutes) {
    app.get(prefix + '/output', async request => outputStatus(await liveRoomScope(app, request)))
    app.put(prefix + '/output', async request => {
      object(request.body, ['target'], ['target'])
      const target = choice(request.body.target, ['robot', 'browser'], '播放输出')
      const scope = await liveRoomScope(app, request)
      await app.audit.prepare({ tenantId: scope.tenantId, eventType: request.params.tenantId ? 'admin.configuration_updated' : 'configuration.updated' })
      return changeOutput(scope, target, request)
    })
    app.put(prefix + '/speech-speed', async request => {
      object(request.body, ['speechSpeed'], ['speechSpeed'])
      if (!validSpeechSpeed(request.body.speechSpeed)) fail(400, '语速须为 80 至 120 之间的整数')
      return changeSpeechSpeed(await liveRoomScope(app, request), request.body.speechSpeed, request)
    })
    app.post(prefix + '/browser/claim', async (request, reply) => {
      object(request.body, [])
      const scope = await liveRoomScope(app, request)
      reply.header('Cache-Control', 'private, no-store')
      return serial(scope.tenantId, async () => {
        if ((await room(scope.tenantId, scope.roomId)).output_target !== 'browser') fail(409, '请先将播放输出切换至网页')
        if (!prepareAudio) fail(409, '网页音频服务尚未启用')
        await verifyOwnership()
        return browser.claim(scope, request.authSession.tokenHash)
      })
    })
    for (const operation of ['poll', 'ack', 'release']) {
      app.post(prefix + '/browser/' + operation, async (request, reply) => {
        const fields = operation === 'ack' ? ['claimId', 'streamId', 'type', 'reason', 'playedMs', 'insertionId'] :
          operation === 'poll' ? ['claimId', 'afterRevision'] : ['claimId']
        object(request.body, fields, operation === 'ack' ? ['claimId', 'streamId', 'type'] : ['claimId'])
        const scope = await liveRoomScope(app, request)
        reply.header('Cache-Control', 'private, no-store')
        if (operation === 'poll') {
          const { claimId, afterRevision } = request.body
          if (afterRevision !== undefined && (!Number.isSafeInteger(afterRevision) || afterRevision < 0)) fail(400, '无效的播放版本')
          // The tenant queue must stay free for the play/stop that wakes this poll.
          const claim = browser.authenticate(scope, request.authSession.tokenHash, claimId)
          return browser.poll(claim, afterRevision)
        }
        return serial(scope.tenantId, async () => {
          // The session cookie and CSRF check are enforced by the shared auth hook.
          const claim = browser.authenticate(scope, request.authSession.tokenHash, request.body.claimId)
          if (operation === 'release') { browser.drop(claim); return { ok: true } }
          const { streamId, type, reason, playedMs, insertionId } = request.body
          choice(type, ['started', 'finished', 'progress', 'paused', 'insertion_failed'], '播放回执')
          if (type === 'finished') choice(reason, ['completed', 'failed', 'stopped'], '播放结束状态')
          if (typeof streamId !== 'string' || !streamId.length || streamId.length > 128) fail(400, '无效的播放标识')
          if (playedMs !== undefined && (!Number.isSafeInteger(playedMs) || playedMs < 0 || playedMs > 86400000)) fail(400, '无效的已播放时长')
          if (['progress', 'paused'].includes(type) && playedMs === undefined) fail(400, '缺少已播放时长')
          if (type === 'paused' || type === 'insertion_failed') {
            const rejectedPause = () => ({ status: 'stale', resume: claim.command?.type === 'play_audio'
              && claim.command.stream_id === streamId && coordinator.snapshot(claim).streamId === streamId
              && !coordinator.snapshot(claim).error && activePlayback(coordinator.snapshot(claim)) })
            const context = pendingBarrage.get(claim.deviceId)?.[0]
            const insertion = claim.pendingInsertion
            const loop = loops.get(claim.deviceId)
            if (!context?.isCurrent() || context.id !== insertionId || insertion?.id !== insertionId
              || insertion.target_stream_id !== streamId || !loop || claim.command?.stream_id !== streamId) return rejectedPause()
            if (type === 'insertion_failed') {
              context.controller.abort()
              removeBarrage(claim.deviceId, context)
              return { status: 'cancelled' }
            }
            const active = coordinator.snapshot(claim)
            if (active.streamId !== streamId || !['playing', 'dispatched'].includes(active.status)) return rejectedPause()
            if (playedMs > (active.durationMs ?? 86400000) + 1000) fail(400, '已播放时长超出音频范围')
            const metered = await coordinator.receiptAsync({ ...scope, deviceId: claim.deviceId, streamId, transport: 'browser',
              sessionId: claim.claimId, type: 'audio_progress', playedMs })
            if (metered.status === 'invalid') return rejectedPause()
            if (!context.isCurrent() || loops.get(claim.deviceId) !== loop || coordinator.snapshot(claim).error) return rejectedPause()
            const state = coordinator.suspend(claim)
            if (!state) return rejectedPause()
            loop.paused = { state, command: claim.command }
            browser.setInsertion(claim, null)
            // Selection starts after the meter has settled; its transport write
            // is queued separately so this acknowledgement cannot deadlock it.
            clearTimeout(context.deadline)
            const pending = coordinator.select({ ...context.input, signal: context.controller.signal, force: true,
              preparedAudio: context.audio, preparedContext: context })
            removeBarrage(claim.deviceId, context)
            context.resolve(pending)
            return { status: 'paused' }
          }
          const paused = loops.get(claim.deviceId)?.paused
          const active = coordinator.devices.get(JSON.stringify([scope.tenantId, claim.deviceId]))
          const matching = paused?.state.streamId === streamId ? paused.state : active?.streamId === streamId ? active : coordinator.retired.get(streamId)
          if (matching?.tenantId !== scope.tenantId || matching?.deviceId !== claim.deviceId || matching?.sessionId !== claim.claimId) return { status: 'stale' }
          if (playedMs !== undefined && matching.durationMs !== undefined && playedMs > matching.durationMs + 1000) fail(400, '已播放时长超出音频范围')
          if (paused?.state.streamId === streamId) {
            if (type === 'finished') { paused.reason ||= reason; paused.playedMs = playedMs }
            return coordinator.pausedReceipt(paused.state, { ...scope, deviceId: claim.deviceId, sessionId: claim.claimId,
              streamId, type: type === 'finished' ? 'audio_finished' : 'audio_progress', playedMs, reason })
          }
          // The player already knows this stream ended. Keep its poll waiting
          // for the next actionable command instead of waking it with null.
          if (type === 'finished' && claim.command?.stream_id === streamId) claim.command = null
          return coordinator.receiptAsync({ ...scope, deviceId: claim.deviceId, streamId, transport: 'browser', sessionId: claim.claimId,
            type: type === 'finished' ? 'audio_finished' : type === 'progress' ? 'audio_progress' : 'audio_started', reason, playedMs })
        })
      })
    }
    app.get(prefix + '/playback', async request => app.robotRuntime.status(await liveRoomScope(app, request)))
    app.post(prefix + '/playback', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async request => {
      object(request.body, ['pointId', 'source', 'text', 'loop'])
      if (request.body.loop !== undefined && typeof request.body.loop !== 'boolean') fail(400, '循环标记须为布尔值')
      const playback = await play({ ...request.body, ...await liveRoomScope(app, request) })
      if (playback.status === 'failed') fail(422, playback.detail || '播报准备失败，请检查本间资料、模型与语音配置后重试')
      return { playback }
    })
    app.post(prefix + '/playback/stop', async request => {
      object(request.body, ['source'])
      return { playback: await stop({ ...await liveRoomScope(app, request), source: request.body.source }) }
    })
  }
  app.addHook('onResponse', async (request, reply) => {
    if (!request.auth || reply.statusCode >= 400 || !['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method)) return
    if (request.url.split('?')[0] === '/api/v1/auth/logout') browser.logout(request.authSession.tokenHash)
    const { path, tenantId } = roomMutationRoute(request)
    const match = /^\/api\/v1\/rooms\/([0-9a-f-]+)(?:\/(points|program|configuration|profiles)(?:\/|$)|$)/i.exec(path)
    if (!match) return
    // Both customer/admin root PATCH routes edit only name and live URL.
    // Neither changes narration, its prepared next round, or its output claim.
    if (request.method === 'PATCH' && !match[2]) return
    // A handler that declared its change scope has already stopped the affected
    // playback path. Keep this fallback for mutations that did not declare one.
    if (request.roomProgramAffects) return
    const roomId = match[1].toLowerCase()
    await app.legacyTourRuntime?.configurationChanged({ tenantId, roomId })?.catch(() => {})
    const key = startKey({ tenantId, roomId })
    startEpochs.set(key, (startEpochs.get(key) || 0) + 1)
    pendingStarts.get(key)?.abort()
    await serial(tenantId, async () => {
      const claim = browser.get(browserId(roomId))
      if (claim?.tenantId === tenantId) {
        if (request.method === 'DELETE' && !match[2]) browser.drop(claim)
        else {
          clearLoop(claim.deviceId)
          cancelBarrage(claim.deviceId)
          await coordinator.stop(claim)
        }
      }
      for (const scope of vendorScopes.values()) {
        if (scope.tenantId !== tenantId || scope.roomId !== roomId) continue
        clearLoop(scope.deviceId)
        cancelBarrage(scope.deviceId)
        notify({ ...scope, type: 'configuration_changed' })
        await coordinator.stop(scope)
        if (request.method === 'DELETE' && !match[2]) vendorScopes.delete(scope.deviceId)
      }
      const native = new Map(gateway.connectedIdentities().filter(device => device.tenantId === tenantId)
        .map(identity => [identity.deviceId, identity]))
      // A disconnected device can still have an unsettled stream for this room.
      for (const state of coordinator.devices.values()) {
        if (state.transport === 'native' && state.tenantId === tenantId && state.roomId === roomId && !native.has(state.deviceId)) {
          native.set(state.deviceId, state)
        }
      }
      for (const identity of native.values()) {
        if (vendorScopes.has(identity.deviceId)) continue
        const state = coordinator.snapshot(identity)
        const pair = await binding(tenantId, identity.deviceId)
        const deletingRoom = request.method === 'DELETE' && !match[2]
        if ((state.source !== 'shortcut' || deletingRoom) &&
          (state.roomId === roomId || (pair?.room_id === roomId && pendingBarrage.has(identity.deviceId)))) {
          clearLoop(identity.deviceId); cancelBarrage(identity.deviceId)
          notify({ type: 'configuration_changed', tenantId, roomId, deviceId: identity.deviceId })
          await stopDevice(identity)
        }
        if (pair?.room_id === roomId || state.roomId === roomId || (!pair && !match[2])) await sync(identity)
      }
    }).catch(() => {})
  })
  const expiryTimer = setInterval(() => coordinator.expire(), 15000)
  expiryTimer.unref()
  app.addHook('preClose', async () => {
    clearInterval(expiryTimer)
    browser.close()
    for (const controller of pendingStarts.values()) controller.abort()
    pendingStarts.clear()
    startEpochs.clear()
    for (const run of shortcuts.values()) run.cancellation.abort()
    shortcuts.clear()
    for (const deviceId of loops.keys()) clearLoop(deviceId)
    for (const deviceId of pendingBarrage.keys()) cancelBarrage(deviceId)
    for (const deviceId of pendingTourStarts.keys()) cancelPendingTour(deviceId)
    pendingTourBoundaries.clear()
    completionBasis.clear()
    listeners.clear()
    for (const scope of vendorScopes.values()) coordinator.disconnect(scope)
    vendorScopes.clear()
    vendor.close()
    for (const state of coordinator.devices.values()) if (state.transport === 'native') coordinator.disconnect(state)
    gateway.close()
  })
}
