/** Ask our server to do something. Errors come back as sentences that can be shown to people. */
export async function api(action, data = {}) {
  let res;
  try {
    res = await fetch('/api', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ do: action, ...data }) });
  } catch { throw new Error('Can’t reach the app’s server. Check your connection.'); }
  const result = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(result.error || `Request failed (${res.status}).`);
  return result;
}
