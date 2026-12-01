async function call(method, path, body, headers = {}) {
  const init = { method, headers: { ...headers } }
  if (body instanceof Blob) {
    init.body = body
  } else if (body !== undefined) {
    init.body = JSON.stringify(body)
    init.headers['Content-Type'] = 'application/json'
  }
  const res = await fetch(path, init)
  const data = res.headers.get('Content-Type')?.startsWith('application/json') ? await res.json() : null
  if (!res.ok) {
    const error = new Error(data?.error ?? `request failed (${res.status})`)
    error.status = res.status
    error.data = data
    throw error
  }
  return data
}

const p = (id) => `/api/projects/${id}`

export const api = {
  status: () => call('GET', '/api/status'),
  settings: () => call('GET', '/api/settings'),
  saveCalibration: (calibration) => call('PUT', '/api/calibration', calibration),
  projects: () => call('GET', '/api/projects'),
  createProject: (body) => call('POST', '/api/projects', body),
  // Opening also finishes abandoned recordings and removes unused take files (D6); reading doesn't.
  openProject: (id) => call('POST', `${p(id)}/open`),
  project: (id) => call('GET', p(id)),
  duplicateProject: (id) => call('POST', `${p(id)}/duplicate`),
  discardProject: (id) => call('POST', `${p(id)}/discard`),
  discardUrl: (id, { later = false } = {}) => `${p(id)}/discard${later ? '?later=1' : ''}`,
  thumbnailUrl: (id) => `${p(id)}/thumbnail`,
  saveProject: (id, body) => call('PUT', p(id), body),
  deleteProject: (id) => call('DELETE', p(id)),
  startTake: (id, body) => call('POST', `${p(id)}/takes`, body),
  appendPart: (id, takeId, part, at, blob) =>
    call('POST', `${p(id)}/takes/${takeId}/append/${part}?at=${at}`, blob, {
      'Content-Type': 'application/octet-stream',
    }),
  finishTake: (id, takeId) => call('POST', `${p(id)}/takes/${takeId}/finish`),
  copyTake: (id, takeId) => call('POST', `${p(id)}/takes/${takeId}/copy`),
  take: (id, takeId) => call('GET', `${p(id)}/takes/${takeId}`),
  calibrate: (times, wav) =>
    call('POST', `/api/calibrate?times=${times.map((t) => t.toFixed(6)).join(',')}`, wav, {
      'Content-Type': 'audio/wav',
    }),
  export: (id, body) => call('POST', `${p(id)}/export`, body),
  exportJob: (id, jobId) => call('GET', `${p(id)}/export/${jobId}`),
  cancelExport: (id, jobId) => call('DELETE', `${p(id)}/export/${jobId}`),
  exports: (id) => call('GET', `${p(id)}/exports`),
  importAudio: (id, trackId, file) =>
    call('POST', `${p(id)}/import?name=${encodeURIComponent(file.name)}&trackId=${trackId}`, file, {
      'Content-Type': 'application/octet-stream',
    }),
  takeUrl: (id, takeId, kind) => `${p(id)}/takes/${takeId}/${kind}`,
}
