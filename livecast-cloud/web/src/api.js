let csrfToken = ''
let workspaceUser = ''
let generation = 0
const active = new Set()
let onUnauthorized = () => {}

export function configureUnauthorized(handler) { onUnauthorized = handler }
export function setCsrfToken(value) { csrfToken = typeof value === 'string' ? value : '' }
export function setWorkspaceUser(value) { workspaceUser = typeof value === 'string' ? value : '' }
export function resetSession() {
  generation += 1
  csrfToken = ''
  workspaceUser = ''
  for (const controller of active) controller.abort()
  active.clear()
}

export async function api(path, { method = 'GET', body, formData, allowUnauthorized = false, updateCsrf = true, signal: externalSignal } = {}) {
  const current = generation
  const controller = new AbortController()
  const abortExternal = () => controller.abort()
  if (externalSignal?.aborted) controller.abort()
  else externalSignal?.addEventListener('abort', abortExternal, { once: true })
  active.add(controller)
  try {
    const response = await fetch(`/api/v1${path}`, {
      method, credentials: 'same-origin', cache: 'no-store', signal: controller.signal,
      headers: {
        Accept: 'application/json',
        ...(workspaceUser && !['/auth/me','/auth/login','/auth/register'].includes(path) ? {'X-Workspace-User':workspaceUser} : {}),
        ...(method !== 'GET' ? { ...(!formData ? { 'Content-Type': 'application/json' } : {}), 'X-Livecast-Request': '1', ...(csrfToken ? { 'X-CSRF-Token': csrfToken } : {}) } : {}),
      },
      ...(formData ? { body: formData } : body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const data = response.status === 204 ? {} : await response.json().catch(() => ({}))
    if (current !== generation) throw new DOMException('Session changed', 'AbortError')
    if (!response.ok) {
      if (response.status === 401 && !allowUnauthorized) onUnauthorized()
      const error = new Error((typeof data.error === 'object' ? data.error?.message : data.error || data.message) || '操作暂时未完成，请稍后重试。')
      error.status = response.status
      error.code = data.error?.code
      throw error
    }
    if (updateCsrf && data.csrfToken) setCsrfToken(data.csrfToken)
    return data
  } finally { active.delete(controller); externalSignal?.removeEventListener('abort', abortExternal) }
}

export function apiUpload(path, formData) { return api(path, { method: 'POST', formData }) }
