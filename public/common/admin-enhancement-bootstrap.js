let bootstrap = null;
let loading = null;

function readWindowBootstrap() {
  if (typeof window === 'undefined') return null;
  return window.__reactusAdminBootstrap || null;
}

function publishBootstrap(data) {
  bootstrap = data;
  if (typeof window !== 'undefined') {
    window.__reactusAdminBootstrap = data;
  }
  if (typeof document !== 'undefined' && typeof CustomEvent === 'function') {
    document.dispatchEvent(new CustomEvent('reactus:bootstrap-updated', { detail: data }));
  }
}

async function fetchBootstrap() {
  const response = await fetch('/api/admin/bootstrap', { credentials: 'same-origin' });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}

export async function loadEnhancementBootstrap({ force = false } = {}) {
  if (!force && !bootstrap) {
    const shared = readWindowBootstrap();
    if (shared) bootstrap = shared;
  }
  if (!force && bootstrap) return bootstrap;
  if (loading) {
    await loading;
    if (!force && bootstrap) return bootstrap;
  }

  const request = fetchBootstrap();
  loading = request;
  try {
    const fresh = await request;
    publishBootstrap(fresh);
    return bootstrap;
  } finally {
    if (loading === request) loading = null;
  }
}

export function currentEnhancementBootstrap() {
  if (!bootstrap) {
    const shared = readWindowBootstrap();
    if (shared) bootstrap = shared;
  }
  return bootstrap;
}
