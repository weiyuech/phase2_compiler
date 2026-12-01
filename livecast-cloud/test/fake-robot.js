import { WebSocketServer } from 'ws'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/**
 * A protocol-faithful stand-in for an old robot. It speaks exactly what the
 * firmware speaks: heartbeats shaped {system,map,task}, the four reply frames,
 * and it counts the PCM frames the cloud pushes at it.
 *
 * This exists because no physical robot is available; every claim about the
 * legacy transport has to be provable against something that answers.
 */
export function createFakeRobot(options = {}) {
  const config = {
    map: 'F1',
    paths: ['P1'],
    battery: 88,
    heartbeatMs: 200,
    arrivalMs: 500,
    refuseGoal: false,
    silent: false,
    ...options,
  }

  const state = {
    url: null,
    connections: 0,
    sockets: new Set(),
    commands: [],
    heartbeats: 0,
    pcmFrames: 0,
    pcmBytes: 0,
    pcm: [],
    audioMessages: [],
    task: null,
    mapName: config.map,
    mapStatus: 'ready',
    systemStatus: 'ready',
    battery: config.battery,
  }

  let server, timer, closed = false

  function heartbeat() {
    if (closed) return
    const task = state.task
      ? { path_file: state.task.path_file, goal_id: state.task.goal_id,
        goal_status: state.task.goal_status, object_status: 'aligned' }
      : { path_file: null, goal_id: null, goal_status: null, object_status: 'aligned' }
    const frame = JSON.stringify({
      system: { status: state.systemStatus, battery: state.battery },
      map: { name: state.mapName, status: state.mapStatus },
      task,
    })
    for (const socket of state.sockets) { try { socket.send(frame) } catch { /* socket already gone */ } }
    state.heartbeats += 1
  }

  const reply = (socket, payload) => { try { socket.send(JSON.stringify(payload)) } catch { /* socket already gone */ } }

  function handle(socket, raw) {
    let message
    try { message = JSON.parse(raw.toString('utf8')) } catch { return }
    if (!message || typeof message !== 'object') return

    if (message.audio) {
      state.pcmFrames += 1
      if (state.audioMessages.length < 3) state.audioMessages.push(message)
      const data = message.audio.data
      if (typeof data === 'string') {
        const bytes = Buffer.from(data, 'base64')
        state.pcmBytes += bytes.length
        if (state.pcm.length < 4096) state.pcm.push(bytes)
      }
      return
    }

    state.commands.push(message)
    if ('get_map_list' in message) return reply(socket, { robot_map_list: [config.map] })
    if ('get_path_list' in message) return reply(socket, { robot_path_list: config.paths })
    if ('set_switch_map' in message) {
      state.mapName = message.set_switch_map
      return reply(socket, { robot_switch_map: true })
    }
    if ('set_goal' in message) {
      const goal = message.set_goal || {}
      if (config.refuseGoal) {
        state.task = null
        return reply(socket, { robot_goal: { path_file: goal.path_name, goal_id: goal.goal_id, goal_check: false } })
      }
      state.task = { path_file: goal.path_name, goal_id: goal.goal_id, goal_status: 'moving' }
      reply(socket, { robot_goal: { path_file: goal.path_name, goal_id: goal.goal_id, goal_check: true } })
      const task = state.task
      const arrival = setTimeout(() => { if (state.task === task) task.goal_status = 'done' }, config.arrivalMs)
      arrival.unref?.()
      return
    }
  }

  async function start() {
    server = new WebSocketServer({ host: '127.0.0.1', port: config.port || 0 })
    await new Promise((resolve, reject) => {
      server.once('listening', resolve)
      server.once('error', reject)
    })
    state.url = `ws://127.0.0.1:${server.address().port}/robot`
    server.on('connection', socket => {
      state.connections += 1
      state.sockets.add(socket)
      socket.on('message', raw => handle(socket, raw))
      socket.on('close', () => state.sockets.delete(socket))
      socket.on('error', () => {})
      if (!config.silent) heartbeat()
    })
    if (!config.silent) {
      timer = setInterval(heartbeat, config.heartbeatMs)
      timer.unref?.()
    }
    return state.url
  }

  async function stop() {
    closed = true
    clearInterval(timer)
    for (const socket of state.sockets) { try { socket.terminate() } catch { /* already closed */ } }
    state.sockets.clear()
    if (server) await new Promise(resolve => server.close(resolve))
  }

  async function waitFor(predicate, timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (predicate(state)) return true
      await sleep(20)
    }
    return false
  }

  return { config, state, start, stop, waitFor, heartbeat, get url() { return state.url } }
}
