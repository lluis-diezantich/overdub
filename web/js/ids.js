// The same 12-character ids the server uses for projects, tracks, takes and pieces.
export function newId() {
  return [...crypto.getRandomValues(new Uint8Array(6))].map((b) => b.toString(16).padStart(2, '0')).join('')
}
