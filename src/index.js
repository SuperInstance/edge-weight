/**
 * Edge Weight — adaptive thresholds at the Cloudflare edge.
 *
 * Extends WebClaw's adapt.js concept: instead of a browser-embedded model
 * adjusting confidence thresholds, this runs at the edge per-region.
 *
 * What it does:
 *   - Tracks request patterns (latency, error rate, payload size) per region
 *   - Adjusts "weight profiles" that downstream clients fetch
 *   - Profiles adapt over time: high-error regions get conservative weights,
 *     fast regions get aggressive weights
 *
 * Protocol:
 *   GET  /api/profile/:region   — get current weight profile for region
 *   POST /api/observe           — submit an observation (latency, status, region)
 *   GET  /api/stats             — view all regional stats
 *   GET  /                      — dashboard
 *
 * Weight profiles control:
 *   - reflexThreshold: how confident before skipping inference (0.0-1.0)
 *   - aggressiveness:  how willing to make autonomous decisions (0.0-1.0)
 *   - cooldownMs:      how long to back off after errors
 *
 * On the boat: ZeroClaw fetches its profile every 60s and adjusts locally.
 * The edge sees aggregate patterns the boat can't.
 */

// Default weight profile — the starting point for every region
const DEFAULT_PROFILE = {
  reflexThreshold: 0.72,
  aggressiveness: 0.65,
  cooldownMs: 5000,
  maxRetries: 2,
  confidenceFloor: 0.45,
};

// Regional overrides applied on top of the computed profile
const REGION_DEFAULTS = {
  // High-latency satellite connections (fishing boat)
  "satellite": { reflexThreshold: 0.85, aggressiveness: 0.3, cooldownMs: 15000 },
  // Low-latency cloud
  "datacenter": { reflexThreshold: 0.65, aggressiveness: 0.8, cooldownMs: 2000 },
};

// Sliding window size for observations per region
const WINDOW_SIZE = 50;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const cors = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: cors });
    }

    if (url.pathname === "/health") {
      return json({ ok: true, service: "edge-weight", version: "0.1.0" }, cors);
    }

    // Get profile for a region
    const profileMatch = url.pathname.match(/^\/api\/profile\/([^/]+)$/);
    if (profileMatch && request.method === "GET") {
      const region = profileMatch[1];
      const profile = await computeProfile(env, region);
      return json({ region, profile, ts: Date.now() }, cors);
    }

    // Submit observation
    if (url.pathname === "/api/observe" && request.method === "POST") {
      const body = await request.json().catch(() => null);
      if (!body || !body.region) {
        return json({ error: "Missing 'region'" }, cors, 400);
      }

      const obs = {
        region: body.region,
        latencyMs: body.latencyMs || 0,
        status: body.status || 200,
        ts: Date.now(),
      };

      // Append to sliding window
      const key = `obs:${obs.region}`;
      const window = JSON.parse(await env.WEIGHTS.get(key) || "[]");
      window.push(obs);
      if (window.length > WINDOW_SIZE) window.shift();
      await env.WEIGHTS.put(key, JSON.stringify(window));

      return json({ ok: true, windowSize: window.length }, cors);
    }

    // Stats
    if (url.pathname === "/api/stats" && request.method === "GET") {
      const index = JSON.parse(await env.WEIGHTS.get("regions") || "[]");
      const stats = {};
      for (const region of index) {
        const window = JSON.parse(await env.WEIGHTS.get(`obs:${region}`) || "[]");
        if (window.length === 0) continue;
        const latencies = window.map(o => o.latencyMs).filter(l => l > 0);
        const errors = window.filter(o => o.status >= 500).length;
        stats[region] = {
          samples: window.length,
          avgLatency: latencies.length ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length) : 0,
          errorRate: errors / window.length,
          lastSample: window[window.length - 1].ts,
        };
      }
      return json({ stats, regions: Object.keys(stats).length }, cors);
    }

    // Dashboard
    if (url.pathname === "/") {
      return new Response(DASHBOARD_HTML, {
        headers: { "Content-Type": "text/html; charset=utf-8", ...cors },
      });
    }

    return json({ error: "Not found" }, cors, 404);
  },
};

/**
 * Compute a weight profile for a region based on observed data.
 *
 * The algorithm:
 *   1. Start with region defaults (if known) or DEFAULT_PROFILE
 *   2. Look at the last N observations
 *   3. If error rate is high → raise reflexThreshold (be more cautious)
 *   4. If latency is high → lower aggressiveness (don't compound load)
 *   5. If everything is clean → relax thresholds (be aggressive)
 */
async function computeProfile(env, region) {
  let profile = { ...DEFAULT_PROFILE };

  // Apply region defaults
  const regionKey = region.toLowerCase();
  for (const [key, overrides] of Object.entries(REGION_DEFAULTS)) {
    if (regionKey.includes(key)) {
      profile = { ...profile, ...overrides };
    }
  }

  // Adjust based on observations
  const window = JSON.parse(await env.WEIGHTS.get(`obs:${region}`) || "[]");
  if (window.length >= 5) {
    const errors = window.filter(o => o.status >= 500).length;
    const errorRate = errors / window.length;
    const latencies = window.map(o => o.latencyMs).filter(l => l > 0);
    const avgLatency = latencies.length ? latencies.reduce((a, b) => a + b, 0) / latencies.length : 0;

    // High error rate → raise threshold (be cautious)
    if (errorRate > 0.1) {
      profile.reflexThreshold = Math.min(0.95, profile.reflexThreshold + 0.1);
      profile.aggressiveness = Math.max(0.1, profile.aggressiveness - 0.2);
      profile.cooldownMs = Math.min(30000, profile.cooldownMs * 2);
    }

    // High latency → reduce aggressiveness
    if (avgLatency > 2000) {
      profile.aggressiveness = Math.max(0.2, profile.aggressiveness - 0.15);
    }

    // Clean operation → relax (but never below defaults)
    if (errorRate < 0.02 && avgLatency < 500) {
      profile.reflexThreshold = Math.max(DEFAULT_PROFILE.reflexThreshold, profile.reflexThreshold - 0.02);
    }
  }

  // Track known regions
  const index = JSON.parse(await env.WEIGHTS.get("regions") || "[]");
  if (!index.includes(region)) {
    index.push(region);
    await env.WEIGHTS.put("regions", JSON.stringify(index));
  }

  return profile;
}

function json(data, extraHeaders = {}, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "Content-Type": "application/json", ...extraHeaders },
  });
}

const DASHBOARD_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Edge Weight — Adaptive Thresholds</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body { background: #0a0a0f; color: #c0c0d0; font-family: 'SF Mono', monospace; padding: 2rem; max-width: 900px; margin: 0 auto; }
    h1 { color: #e0e0f0; margin-bottom: 0.5rem; }
    .subtitle { color: #707080; margin-bottom: 2rem; }
    .panel { background: #13131a; border: 1px solid #2a2a35; border-radius: 8px; padding: 1.5rem; margin-bottom: 1rem; }
    label { color: #e0e0f0; font-size: 0.875rem; display: block; margin-bottom: 0.25rem; }
    .value { color: #79c0ff; font-size: 1.25rem; font-weight: bold; }
    .grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 1rem; margin-top: 1rem; }
    .stat { text-align: center; }
    .region { background: #13131a; border: 1px solid #2a2a35; border-radius: 8px; padding: 1rem 1.5rem; margin-bottom: 0.5rem; display: flex; justify-content: space-between; }
    .region-name { color: #e0e0f0; font-weight: bold; }
    .region-stat { color: #707080; font-size: 0.875rem; }
    .empty { text-align: center; color: #707080; padding: 2rem; }
    button { background: #2563eb; color: white; border: none; padding: 0.5rem 1rem; border-radius: 4px; cursor: pointer; font-size: 0.875rem; margin-top: 0.5rem; }
    pre { font-size: 0.75rem; overflow-x: auto; margin-top: 0.5rem; color: #505060; }
  </style>
</head>
<body>
  <h1>⚖️ Edge Weight</h1>
  <p class="subtitle">Adaptive thresholds at the Cloudflare edge</p>

  <div class="panel">
    <label>Default profile</label>
    <div class="grid">
      <div class="stat"><div class="value">0.72</div><label>reflexThreshold</label></div>
      <div class="stat"><div class="value">0.65</div><label>aggressiveness</label></div>
      <div class="stat"><div class="value">5000ms</div><label>cooldown</label></div>
    </div>
  </div>

  <div class="panel">
    <label>Regional stats</label>
    <div id="stats">Loading...</div>
  </div>

  <div class="panel">
    <label>Test a region profile</label>
    <select id="region" style="background:#0a0a0f;border:1px solid #2a2a35;color:#e0e0f0;padding:0.5rem;border-radius:4px;width:200px;">
      <option value="satellite">satellite (boat)</option>
      <option value="datacenter">datacenter (cloud)</option>
      <option value="edge-sjc">edge-sjc</option>
      <option value="mobile">mobile</option>
    </select>
    <button onclick="getProfile()">Get Profile</button>
    <pre id="profile"></pre>
  </div>

  <script>
    async function loadStats() {
      const res = await fetch('/api/stats');
      const data = await res.json();
      const el = document.getElementById('stats');
      if (data.regions === 0) {
        el.innerHTML = '<div class="empty">No observations yet. POST /api/observe to submit.</div>';
        return;
      }
      el.innerHTML = Object.entries(data.stats).map(([region, s]) =>
        '<div class="region"><div><span class="region-name">' + region + '</span></div><div><span class="region-stat">' + s.samples + ' samples · ' + s.avgLatency + 'ms avg · ' + (s.errorRate * 100).toFixed(1) + '% errors</span></div></div>'
      ).join('');
    }

    async function getProfile() {
      const region = document.getElementById('region').value;
      const res = await fetch('/api/profile/' + region);
      const data = await res.json();
      document.getElementById('profile').textContent = JSON.stringify(data, null, 2);
    }

    loadStats();
    getProfile();
  </script>
</body>
</html>`;
