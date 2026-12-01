export const LEGACY_FEATURE = 'legacy_ws_v1'
export const LEGACY_COMMAND_ACTIONS = Object.freeze([
  'get_map_list', 'get_path_list', 'switch_map', 'set_goal', 'cancel_goal',
])

const MAX_COMMAND_BYTES = 4096
const MAX_EVENT_BYTES = 8192
const MAX_LEGACY_BYTES = 64 * 1024
const actions = new Set(LEGACY_COMMAND_ACTIONS)
const eventTypes = new Set([
  'robot_state', 'maps', 'paths', 'goal_ack', 'arrived',
  'navigation_failed', 'switch_map_ack', 'error',
])
const robotStates = new Set(['READY', 'NOT_READY', 'UNKNOWN'])
const failureStates = new Set(['failed', 'faild'])

function protocolError(code, message) {
  return Object.assign(new Error(message), { code })
}

function object(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function onlyFields(value, allowed, required = []) {
  if (!object(value)) throw protocolError('LEGACY_INVALID', 'Expected an object')
  const keys = Object.keys(value)
  if (keys.some(key => !allowed.includes(key)) || required.some(key => !Object.hasOwn(value, key))) {
    throw protocolError('LEGACY_INVALID', 'Unexpected or missing protocol field')
  }
}

function text(value, name, max = 128, nullable = false) {
  if (nullable && value === null) return null
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) {
    throw protocolError('LEGACY_INVALID', `Invalid ${name}`)
  }
  return value
}

function optionalText(value, name, max = 128, nullable = false) {
  return value === undefined ? undefined : text(value, name, max, nullable)
}

function commandId(value) {
  return text(value, 'command_id', 128)
}

function goalId(value, { nullable = false, positive = false } = {}) {
  if (nullable && value === null) return null
  const normalized = typeof value === 'string' && /^\d{1,10}$/.test(value) ? Number(value) : value
  if (!Number.isSafeInteger(normalized) || normalized < (positive ? 1 : 0) || normalized > 2147483647) {
    throw protocolError('LEGACY_INVALID', 'Invalid goal_id')
  }
  return normalized
}

function boolean(value, name) {
  if (typeof value !== 'boolean') throw protocolError('LEGACY_INVALID', `Invalid ${name}`)
  return value
}

function boundedBytes(value, max, code = 'LEGACY_INVALID') {
  let size
  try { size = Buffer.byteLength(JSON.stringify(value)) } catch { throw protocolError(code, 'Invalid protocol payload') }
  if (size > max) throw protocolError(code, 'Protocol payload is too large')
}

function copyDefined(target, source, fields) {
  for (const field of fields) if (source[field] !== undefined) target[field] = source[field]
  return target
}

/** Validate the only cloud-to-connector command envelope. The returned object
 * contains no tenant, room, session, URL, or caller-supplied extra fields. */
export function validateLegacyCommand(message) {
  boundedBytes(message, MAX_COMMAND_BYTES)
  onlyFields(message,
    ['type', 'command_id', 'action', 'map_name', 'path_name', 'goal_id', 'goal_object'],
    ['command_id', 'action'])
  if (message.type !== undefined && message.type !== 'legacy_command') {
    throw protocolError('LEGACY_COMMAND_INVALID', 'Invalid legacy command type')
  }
  if (!actions.has(message.action)) throw protocolError('LEGACY_COMMAND_INVALID', 'Unsupported legacy action')
  const result = { command_id: commandId(message.command_id), action: message.action }
  const expected = {
    get_map_list: [],
    cancel_goal: [],
    get_path_list: ['map_name'],
    switch_map: ['map_name'],
    set_goal: ['map_name', 'path_name', 'goal_id', 'goal_object'],
  }[message.action]
  const allowed = ['type', 'command_id', 'action', ...expected]
  onlyFields(message, allowed, ['command_id', 'action', ...expected])
  if (expected.includes('map_name')) result.map_name = text(message.map_name, 'map_name')
  if (expected.includes('path_name')) result.path_name = text(message.path_name, 'path_name')
  if (expected.includes('goal_id')) result.goal_id = goalId(message.goal_id, { positive: true })
  if (expected.includes('goal_object')) result.goal_object = text(message.goal_object, 'goal_object', 128, true)
  return result
}

/** Convert a cloud command to the exact old Electron wire JSON. Cloud command
 * IDs and map_name are local correlation data and are never sent to firmware.
 * cancel_goal deliberately has no old wire representation or stop semantics. */
export function cloudCommandToLegacy(message) {
  const command = validateLegacyCommand(message)
  switch (command.action) {
    case 'get_map_list': return { get_map_list: 'all' }
    case 'get_path_list': return { get_path_list: command.map_name }
    case 'switch_map': return { set_switch_map: command.map_name }
    case 'set_goal': return { set_goal: {
      path_name: command.path_name,
      goal_id: command.goal_id,
      goal_object: command.goal_object,
    } }
    case 'cancel_goal': return null
    default: throw protocolError('LEGACY_COMMAND_INVALID', 'Unsupported legacy action')
  }
}

function stringList(value, name) {
  if (!Array.isArray(value) || value.length > 256) throw protocolError('LEGACY_MESSAGE_INVALID', `Invalid ${name}`)
  return value.map(item => text(item, name))
}

function legacyGoal(value) {
  if (!object(value)) throw protocolError('LEGACY_MESSAGE_INVALID', 'Invalid robot_goal')
  const result = {
    path_file: text(value.path_file, 'path_file'),
    goal_id: goalId(value.goal_id, { positive: true }),
    goal_check: value.goal_check === true || value.goal_check === 'true'
      ? true : value.goal_check === false || value.goal_check === 'false' ? false : null,
  }
  if (result.goal_check === null) throw protocolError('LEGACY_MESSAGE_INVALID', 'Invalid goal_check')
  if (value.map_name !== undefined) result.map_name = text(value.map_name, 'map_name')
  if (value.goal_object !== undefined) result.goal_object = text(value.goal_object, 'goal_object', 128, true)
  return result
}

function heartbeat(value) {
  if (!object(value.system) || !object(value.map) || !object(value.task)) {
    throw protocolError('LEGACY_MESSAGE_INVALID', 'Invalid heartbeat')
  }
  const result = {
    system: copyDefined({}, value.system, ['status', 'battery']),
    map: { name: text(value.map.name, 'map_name'), status: text(value.map.status, 'map_status', 64) },
    task: copyDefined({}, value.task, ['path_file', 'goal_id', 'goal_object', 'goal_status', 'object_status']),
  }
  if (result.system.status !== undefined) result.system.status = text(result.system.status, 'system_status', 64)
  if (result.system.battery !== undefined && (typeof result.system.battery !== 'number'
    || !Number.isFinite(result.system.battery) || result.system.battery < 0 || result.system.battery > 100)) {
    throw protocolError('LEGACY_MESSAGE_INVALID', 'Invalid battery')
  }
  if (result.task.path_file !== undefined) result.task.path_file = text(result.task.path_file, 'path_file', 128, true)
  if (result.task.goal_id !== undefined) result.task.goal_id = goalId(result.task.goal_id, { nullable: true })
  if (result.task.goal_object !== undefined) result.task.goal_object = text(result.task.goal_object, 'goal_object', 128, true)
  if (result.task.goal_status !== undefined) result.task.goal_status = text(result.task.goal_status, 'goal_status', 64, true)
  if (result.task.object_status !== undefined) result.task.object_status = text(result.task.object_status, 'object_status', 64, true)
  return result
}

/** Parse and bound a robot frame. Unknown old-protocol frames return null;
 * malformed frames of a recognized type throw and are never partially used. */
export function parseLegacyMessage(input) {
  let message = input
  if (Buffer.isBuffer(input) || ArrayBuffer.isView(input)) {
    if (input.byteLength > MAX_LEGACY_BYTES) throw protocolError('LEGACY_MESSAGE_INVALID', 'Legacy frame is too large')
    input = Buffer.from(input.buffer, input.byteOffset, input.byteLength).toString('utf8')
  }
  if (typeof input === 'string') {
    if (Buffer.byteLength(input) > MAX_LEGACY_BYTES) throw protocolError('LEGACY_MESSAGE_INVALID', 'Legacy frame is too large')
    try { message = JSON.parse(input) } catch { throw protocolError('LEGACY_MESSAGE_INVALID', 'Invalid legacy JSON') }
  }
  if (!object(message)) throw protocolError('LEGACY_MESSAGE_INVALID', 'Invalid legacy message')
  boundedBytes(message, MAX_LEGACY_BYTES, 'LEGACY_MESSAGE_INVALID')
  const keys = Object.keys(message)
  if (keys.includes('system') || keys.includes('map') || keys.includes('task')) {
    if (!['system', 'map', 'task'].every(key => Object.hasOwn(message, key))) {
      throw protocolError('LEGACY_MESSAGE_INVALID', 'Incomplete heartbeat')
    }
    return heartbeat(message)
  }
  if (keys.length !== 1) return null
  switch (keys[0]) {
    case 'robot_map_list': return { robot_map_list: stringList(message.robot_map_list, 'map_name') }
    case 'robot_path_list': return { robot_path_list: stringList(message.robot_path_list, 'path_name') }
    case 'robot_switch_map': {
      const value = message.robot_switch_map
      if (![true, false, 'true', 'false'].includes(value)) throw protocolError('LEGACY_MESSAGE_INVALID', 'Invalid robot_switch_map')
      return { robot_switch_map: value === true || value === 'true' }
    }
    case 'robot_goal': return { robot_goal: legacyGoal(message.robot_goal) }
    default: return null
  }
}

const stateFields = [
  'system_status', 'battery', 'map_name', 'map_status', 'path_name', 'goal_id',
  'goal_object', 'goal_status', 'object_status', 'heartbeat_interval_ms', 'reason',
]
const navigationFields = ['map_name', 'path_name', 'goal_id', 'goal_object']

/** Validate and sanitize connector-to-cloud legacy_event payloads. This strict
 * allowlist is also used by the gateway before any application callback. */
export function validateLegacyEvent(event) {
  boundedBytes(event, MAX_EVENT_BYTES)
  if (!object(event) || !eventTypes.has(event.type)) throw protocolError('LEGACY_EVENT_INVALID', 'Unsupported legacy event')
  const common = ['type', 'command_id']
  let allowed, required, result = { type: event.type }
  switch (event.type) {
    case 'robot_state':
      allowed = [...common, 'ts', 'state', ...stateFields]
      required = ['type', 'ts', 'state']
      onlyFields(event, allowed, required)
      if (!Number.isSafeInteger(event.ts) || event.ts < 0 || !robotStates.has(event.state)) {
        throw protocolError('LEGACY_EVENT_INVALID', 'Invalid robot state')
      }
      result.ts = event.ts
      result.state = event.state
      copyDefined(result, event, stateFields)
      if (result.system_status !== undefined) result.system_status = text(result.system_status, 'system_status', 64, true)
      if (result.battery !== undefined && result.battery !== null && (typeof result.battery !== 'number'
        || !Number.isFinite(result.battery) || result.battery < 0 || result.battery > 100)) {
        throw protocolError('LEGACY_EVENT_INVALID', 'Invalid battery')
      }
      for (const [field, max] of [['map_name', 128], ['map_status', 64], ['path_name', 128],
        ['goal_object', 128], ['goal_status', 64], ['object_status', 64], ['reason', 128]]) {
        if (result[field] !== undefined) result[field] = text(result[field], field, max, field !== 'reason')
      }
      if (result.goal_id !== undefined) result.goal_id = goalId(result.goal_id, { nullable: true })
      if (result.heartbeat_interval_ms !== undefined && result.heartbeat_interval_ms !== null
        && (!Number.isFinite(result.heartbeat_interval_ms) || result.heartbeat_interval_ms < 0 || result.heartbeat_interval_ms > 60000)) {
        throw protocolError('LEGACY_EVENT_INVALID', 'Invalid heartbeat interval')
      }
      break
    case 'maps':
    case 'paths': {
      const listName = event.type
      allowed = [...common, listName, ...(event.type === 'paths' ? ['map_name'] : [])]
      required = ['type', 'command_id', listName, ...(event.type === 'paths' ? ['map_name'] : [])]
      onlyFields(event, allowed, required)
      result.command_id = commandId(event.command_id)
      result[listName] = stringList(event[listName], event.type === 'maps' ? 'map_name' : 'path_name')
      if (event.type === 'paths') result.map_name = text(event.map_name, 'map_name')
      break
    }
    case 'goal_ack':
      allowed = [...common, 'accepted', ...navigationFields]
      required = ['type', 'command_id', 'accepted', 'map_name', 'path_name', 'goal_id']
      onlyFields(event, allowed, required)
      result.command_id = commandId(event.command_id)
      result.accepted = boolean(event.accepted, 'accepted')
      addNavigationFields(result, event)
      break
    case 'arrived':
    case 'navigation_failed':
      allowed = [...common, ...navigationFields, ...(event.type === 'navigation_failed' ? ['reason', 'code'] : [])]
      required = ['type', 'command_id', 'map_name', 'path_name', 'goal_id',
        ...(event.type === 'navigation_failed' ? ['reason'] : [])]
      onlyFields(event, allowed, required)
      result.command_id = commandId(event.command_id)
      addNavigationFields(result, event)
      if (event.type === 'navigation_failed') {
        result.reason = text(event.reason, 'reason')
        if (event.code !== undefined) result.code = text(event.code, 'code', 64)
      }
      break
    case 'switch_map_ack':
      allowed = [...common, 'map_name', 'accepted']
      required = ['type', 'command_id', 'map_name', 'accepted']
      onlyFields(event, allowed, required)
      result.command_id = commandId(event.command_id)
      result.map_name = text(event.map_name, 'map_name')
      result.accepted = boolean(event.accepted, 'accepted')
      break
    case 'error':
      allowed = [...common, 'code', 'message', 'retryable', 'state']
      required = ['type', 'code', 'message']
      onlyFields(event, allowed, required)
      if (event.command_id !== undefined) result.command_id = commandId(event.command_id)
      result.code = text(event.code, 'code', 64)
      result.message = text(event.message, 'message', 200)
      if (event.retryable !== undefined) result.retryable = boolean(event.retryable, 'retryable')
      if (event.state !== undefined) {
        if (!robotStates.has(event.state)) throw protocolError('LEGACY_EVENT_INVALID', 'Invalid state')
        result.state = event.state
      }
      break
  }
  boundedBytes(result, MAX_EVENT_BYTES, 'LEGACY_EVENT_INVALID')
  return result
}

function addNavigationFields(result, event) {
  result.map_name = text(event.map_name, 'map_name')
  result.path_name = text(event.path_name, 'path_name')
  result.goal_id = goalId(event.goal_id, { positive: true })
  if (event.goal_object !== undefined) result.goal_object = text(event.goal_object, 'goal_object', 128, true)
}

function sameValue(left, right) {
  return left !== undefined && right !== undefined && left !== null && right !== null && String(left) === String(right)
}

function sameObject(left, right) {
  return (left ?? '') === (right ?? '')
}

/** Stateful matching is local bookkeeping only. There is no legacy request ID.
 * A single outstanding command, exact target matching, post-ACK heartbeats and
 * timeout fencing prevent stale replies from advancing a different command. */
export class LegacyProtocolTracker {
  constructor({ now = () => Date.now(), commandTimeoutMs = 5000, ackTimeoutMs = 5000,
    arrivalTimeoutMs = 180000, heartbeatTimeoutMs = 10000 } = {}) {
    this.now = now
    this.commandTimeoutMs = commandTimeoutMs
    this.ackTimeoutMs = ackTimeoutMs
    this.arrivalTimeoutMs = arrivalTimeoutMs
    this.heartbeatTimeoutMs = heartbeatTimeoutMs
    this.state = 'UNKNOWN'
    this.pending = null
    this.lastHeartbeat = null
    this.lastHeartbeatAt = null
    this.heartbeatIntervalMs = null
    this.heartbeatSerial = 0
  }

  snapshot() {
    return {
      state: this.state,
      lastHeartbeatAt: this.lastHeartbeatAt,
      heartbeatIntervalMs: this.heartbeatIntervalMs,
      pending: this.pending ? {
        command: { ...this.pending.command }, accepted: this.pending.accepted,
        deadline: this.pending.deadline, heartbeatSerial: this.pending.heartbeatSerial,
      } : null,
    }
  }

  start(input) {
    const command = validateLegacyCommand(input)
    if (command.action === 'cancel_goal') {
      const pending = this.pending?.command.action === 'set_goal' ? this.pending : null
      if (!pending) return { command, wire: null, events: [{ type: 'error', command_id: command.command_id,
        code: 'NO_PENDING_GOAL', message: 'No local goal wait is active', retryable: false }] }
      this.pending = null
      return { command, wire: null, events: [this.navigationEvent('navigation_failed', pending.command,
        'cancelled', 'GOAL_CANCELLED')] }
    }
    if (this.pending) throw protocolError('LEGACY_COMMAND_BUSY', 'A legacy command is still pending')
    if (command.action === 'set_goal') {
      const fresh = this.lastHeartbeatAt !== null && this.now() - this.lastHeartbeatAt <= this.heartbeatTimeoutMs
      if (this.state !== 'READY' || !fresh || this.lastHeartbeat?.map.name !== command.map_name) {
        throw protocolError('MAP_NOT_READY', 'A fresh ready heartbeat on the target map is required')
      }
    }
    const timeout = command.action === 'set_goal' ? this.ackTimeoutMs : this.commandTimeoutMs
    this.pending = { command, accepted: false, switchAck: false, startedAt: this.now(),
      deadline: this.now() + timeout, heartbeatSerial: this.heartbeatSerial, acceptedHeartbeatSerial: null }
    return { command, wire: cloudCommandToLegacy(command), events: [] }
  }

  handle(input) {
    const events = this.expire()
    const message = parseLegacyMessage(input)
    if (!message) return events
    if (message.system && message.map && message.task) return [...events, ...this.handleHeartbeat(message)]
    const pending = this.pending
    if (!pending) return events
    if (message.robot_map_list && pending.command.action === 'get_map_list') {
      this.pending = null
      events.push({ type: 'maps', command_id: pending.command.command_id, maps: message.robot_map_list })
    } else if (message.robot_path_list && pending.command.action === 'get_path_list') {
      this.pending = null
      events.push({ type: 'paths', command_id: pending.command.command_id,
        map_name: pending.command.map_name, paths: message.robot_path_list })
    } else if (message.robot_switch_map !== undefined && pending.command.action === 'switch_map') {
      if (!message.robot_switch_map) {
        this.pending = null
        events.push({ type: 'switch_map_ack', command_id: pending.command.command_id,
          map_name: pending.command.map_name, accepted: false })
      } else {
        // The ACK has no map name. Completion requires a later target-map ready heartbeat.
        pending.switchAck = true
      }
    } else if (message.robot_goal && pending.command.action === 'set_goal' && !pending.accepted) {
      this.handleGoalAck(pending, message.robot_goal, events)
    }
    return events.map(event => validateLegacyEvent(event))
  }

  handleGoalAck(pending, reply, events) {
    const command = pending.command
    const stateMatches = this.state === 'READY' && this.lastHeartbeat?.map.name === command.map_name
      && (reply.map_name === undefined || reply.map_name === command.map_name)
    if (!stateMatches || reply.path_file !== command.path_name || !sameValue(reply.goal_id, command.goal_id)
      || !sameObject(reply.goal_object, command.goal_object)) return
    events.push({ type: 'goal_ack', command_id: command.command_id, accepted: reply.goal_check,
      map_name: command.map_name, path_name: command.path_name, goal_id: command.goal_id,
      goal_object: command.goal_object })
    if (!reply.goal_check) {
      this.pending = null
      events.push(this.navigationEvent('navigation_failed', command, 'goal_rejected', 'GOAL_REJECTED'))
      return
    }
    pending.accepted = true
    pending.acceptedHeartbeatSerial = this.heartbeatSerial
    pending.deadline = this.now() + this.arrivalTimeoutMs
  }

  handleHeartbeat(message) {
    const now = this.now()
    if (this.lastHeartbeatAt !== null) this.heartbeatIntervalMs = Math.max(0, now - this.lastHeartbeatAt)
    this.lastHeartbeatAt = now
    this.lastHeartbeat = message
    this.heartbeatSerial++
    const systemReady = message.system.status === undefined || message.system.status === 'ready'
    this.state = systemReady && message.map.status === 'ready' ? 'READY' : 'NOT_READY'
    const events = [this.stateEvent()]
    const pending = this.pending
    if (!pending) return events.map(event => validateLegacyEvent(event))
    const command = pending.command
    if (command.action === 'switch_map') {
      if (message.map.name === command.map_name && failureStates.has(message.map.status)) {
        this.pending = null
        events.push({ type: 'error', command_id: command.command_id, code: 'MAP_SWITCH_FAILED',
          message: 'Robot reported map switch failure', retryable: false, state: this.state })
      } else if (pending.switchAck && message.map.name === command.map_name && message.map.status === 'ready') {
        this.pending = null
        events.push({ type: 'switch_map_ack', command_id: command.command_id,
          map_name: command.map_name, accepted: true })
      }
    } else if (command.action === 'set_goal') {
      if (message.map.name !== command.map_name || message.map.status !== 'ready') {
        this.pending = null
        events.push(this.navigationEvent('navigation_failed', command, 'map_not_ready', 'MAP_NOT_READY'))
      } else if (pending.accepted && this.heartbeatSerial > pending.acceptedHeartbeatSerial
        && message.task.path_file === command.path_name && sameValue(message.task.goal_id, command.goal_id)
        && (message.task.goal_object === undefined || sameObject(message.task.goal_object, command.goal_object))) {
        if (message.task.goal_status === 'done') {
          this.pending = null
          events.push(this.navigationEvent('arrived', command))
        } else if (failureStates.has(message.task.goal_status)) {
          this.pending = null
          events.push(this.navigationEvent('navigation_failed', command, 'navigation_failed', 'NAVIGATION_FAILED'))
        }
      }
    }
    return events.map(event => validateLegacyEvent(event))
  }

  navigationEvent(type, command, reason, code) {
    return validateLegacyEvent({ type, command_id: command.command_id,
      map_name: command.map_name, path_name: command.path_name, goal_id: command.goal_id,
      goal_object: command.goal_object, ...(reason ? { reason } : {}), ...(code ? { code } : {}) })
  }

  stateEvent(reason) {
    const heartbeat = this.lastHeartbeat
    return {
      type: 'robot_state', ts: this.now(), state: this.state,
      system_status: heartbeat?.system.status ?? null,
      battery: heartbeat?.system.battery ?? null,
      map_name: heartbeat?.map.name ?? null,
      map_status: heartbeat?.map.status ?? null,
      path_name: heartbeat?.task.path_file ?? null,
      goal_id: heartbeat?.task.goal_id ?? null,
      goal_object: heartbeat?.task.goal_object ?? null,
      goal_status: heartbeat?.task.goal_status ?? null,
      object_status: heartbeat?.task.object_status ?? null,
      heartbeat_interval_ms: this.heartbeatIntervalMs,
      ...(reason ? { reason } : {}),
    }
  }

  expire() {
    const events = []
    const heartbeatStale = this.lastHeartbeatAt !== null && this.now() - this.lastHeartbeatAt > this.heartbeatTimeoutMs
    if (heartbeatStale && this.state !== 'UNKNOWN') {
      this.state = 'UNKNOWN'
      events.push(this.stateEvent('heartbeat_timeout'))
    }
    const pending = this.pending
    if (pending && this.now() >= pending.deadline) {
      this.pending = null
      this.state = 'UNKNOWN'
      const code = pending.command.action === 'set_goal'
        ? pending.accepted ? 'GOAL_ARRIVAL_TIMEOUT' : 'GOAL_ACK_TIMEOUT'
        : 'LEGACY_COMMAND_TIMEOUT'
      if (!events.length) events.push(this.stateEvent('command_timeout'))
      events.push({ type: 'error', command_id: pending.command.command_id, code,
        message: 'Legacy command timed out; no motion command was retried', retryable: false, state: 'UNKNOWN' })
    }
    return events.map(event => validateLegacyEvent(event))
  }

  reset(reason = 'transport_closed') {
    const pending = this.pending
    this.pending = null
    this.state = 'UNKNOWN'
    this.lastHeartbeat = null
    this.lastHeartbeatAt = null
    this.heartbeatIntervalMs = null
    const events = [this.stateEvent(reason)]
    if (pending) events.push({ type: 'error', command_id: pending.command.command_id,
      code: 'LEGACY_TRANSPORT_CLOSED', message: 'Legacy transport closed; local wait cancelled',
      retryable: false, state: 'UNKNOWN' })
    return events.map(event => validateLegacyEvent(event))
  }
}
