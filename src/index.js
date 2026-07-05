/**
 * PayHub MCP Server — Cloudflare Worker
 * Transport: Streamable HTTP (MCP spec §6.4, 2025-11-05 revision)
 *   POST /     → JSON-RPC 2.0 request → JSON or SSE stream response
 *   GET  /     → server info (human-readable + machine-readable JSON)
 *
 * No auth required: data is already public at {hub}.payhub.fyi/data/jobs.json
 * Cache: Cloudflare Cache API, 15-min TTL per hub
 */

const PROTOCOL_VERSION = "2024-11-05";
const SERVER_NAME = "payhub";
const SERVER_VERSION = "1.0.0";

const HUBS = {
  ny: { name: "New York",      url: "https://ny.payhub.fyi" },
  ca: { name: "California",    url: "https://ca.payhub.fyi" },
  wa: { name: "Washington",    url: "https://wa.payhub.fyi" },
  tx: { name: "Texas",         url: "https://tx.payhub.fyi" },
  il: { name: "Illinois",      url: "https://il.payhub.fyi" },
  co: { name: "Colorado",      url: "https://co.payhub.fyi" },
  ma: { name: "Massachusetts", url: "https://ma.payhub.fyi" },
  md: { name: "Maryland",      url: "https://md.payhub.fyi" },
  mn: { name: "Minnesota",     url: "https://mn.payhub.fyi" },
  nj: { name: "New Jersey",    url: "https://nj.payhub.fyi" },
  dc: { name: "Washington DC", url: "https://dc.payhub.fyi" },
  ct: { name: "Connecticut",   url: "https://ct.payhub.fyi" },
  or: { name: "Oregon",        url: "https://or.payhub.fyi" },
  nv: { name: "Nevada",        url: "https://nv.payhub.fyi" },
  hi: { name: "Hawaii",        url: "https://hi.payhub.fyi" },
  ri: { name: "Rhode Island",  url: "https://ri.payhub.fyi" },
  vt: { name: "Vermont",       url: "https://vt.payhub.fyi" },
  ab: { name: "Alberta",       url: "https://ab.payhub.fyi" },
  bc: { name: "British Columbia", url: "https://bc.payhub.fyi" },
  ontario: { name: "Ontario",  url: "https://ontariopayhub.fyi" },
};

const CACHE_TTL = 900; // 15 minutes

// ── Data fetching ─────────────────────────────────────────────────────────────

async function fetchJSON(url, cache) {
  const cacheKey = new Request(url, { method: "GET" });
  const cached = await cache.match(cacheKey);
  if (cached) return cached.json();

  const res = await fetch(url, {
    headers: { "User-Agent": "PayHub-MCP/1.0" },
    cf: { cacheTtl: CACHE_TTL },
  });
  if (!res.ok) throw new Error(`Fetch failed: ${url} → ${res.status}`);
  const data = await res.json();

  const toCache = new Response(JSON.stringify(data), {
    headers: { "Cache-Control": `max-age=${CACHE_TTL}`, "Content-Type": "application/json" },
  });
  cache.put(cacheKey, toCache);
  return data;
}

async function getHub(hubId, cache) {
  const hub = HUBS[hubId];
  if (!hub) throw new Error(`Unknown region: ${hubId}. Use list_regions to see valid IDs.`);
  const [jobsData, enrichData] = await Promise.all([
    fetchJSON(`${hub.url}/data/jobs.json`, cache),
    fetchJSON(`${hub.url}/data/job_enrichment.json`, cache).catch(() => ({})),
  ]);
  // enrichment JSON: {meta: {...}, jobs: {id/enrichId: {neighbors: [...]}}}
  const enrich = enrichData.jobs || enrichData;
  return { jobs: jobsData.jobs || [], enrich };
}

// ── Salary stats ──────────────────────────────────────────────────────────────

function midpoint(job) {
  const lo = job.min || 0;
  const hi = job.max || 0;
  return lo > 0 && hi > 0 ? Math.round((lo + hi) / 2) : 0;
}

function calcStats(values) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const median = s[Math.floor(s.length / 2)];
  const p25 = s[Math.floor(s.length * 0.25)];
  const p75 = s[Math.floor(s.length * 0.75)];
  const mean = Math.round(s.reduce((a, b) => a + b, 0) / s.length);
  return { count: s.length, median, p25, p75, mean, min: s[0], max: s[s.length - 1] };
}

// ── Simple keyword search ─────────────────────────────────────────────────────

function normalize(s) {
  return String(s || "").toLowerCase().replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
}

function scoreJob(job, query) {
  const q = normalize(query);
  const role = normalize(job.role || "");
  const company = normalize(job.company || "");
  const cat = normalize(job.category || "");
  if (role.includes(q)) return 100;
  if (cat.includes(q)) return 60;
  if (company.includes(q)) return 40;
  const tokens = q.split(" ").filter(t => t.length >= 2);
  if (tokens.length > 1 && tokens.every(t => role.includes(t))) return 70;
  return 0;
}

// ── Tool handlers ─────────────────────────────────────────────────────────────

function handleListRegions() {
  const regions = Object.entries(HUBS).map(([id, h]) => ({
    id,
    name: h.name,
    url: h.url,
  }));
  return {
    content: [{ type: "text", text: JSON.stringify(regions, null, 2) }],
  };
}

async function handleSearchJobs({ region, query, limit = 20 }, cache) {
  if (!region) throw new Error("region is required");
  if (!query) throw new Error("query is required");
  const cap = Math.min(Number(limit) || 20, 50);
  const { jobs } = await getHub(region, cache);

  const scored = jobs
    .filter(j => j.status === "active")
    .map(j => ({ job: j, score: scoreJob(j, query) }))
    .filter(x => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, cap);

  const results = scored.map(({ job: j }) => ({
    id: j.id,
    title: j.role,
    company: j.company,
    location: j.location_display || j.location,
    salary_min: j.min,
    salary_max: j.max,
    midpoint: midpoint(j),
    currency: j.currency || "USD",
    posted: j.posted || j.date_added,
    category: j.category,
    work_mode: j.work_mode,
  }));

  return {
    content: [{
      type: "text",
      text: JSON.stringify({ region, query, total: results.length, jobs: results }, null, 2),
    }],
  };
}

async function handleSalaryStats({ region, query }, cache) {
  if (!region) throw new Error("region is required");
  if (!query) throw new Error("query is required");
  const { jobs } = await getHub(region, cache);

  const active = jobs.filter(j => j.status === "active");
  const matched = query ? active.filter(j => scoreJob(j, query) > 0) : active;
  const mids = matched.map(midpoint).filter(m => m > 0);
  const stats = calcStats(mids);

  const currency = jobs.find(j => j.currency)?.currency || "USD";

  return {
    content: [{
      type: "text",
      text: JSON.stringify({
        region,
        query,
        currency,
        active_jobs: active.length,
        matched_jobs: matched.length,
        jobs_with_salary: mids.length,
        salary_stats: stats,
        note: "All figures are midpoints of disclosed salary bands.",
      }, null, 2),
    }],
  };
}

async function handleSimilarJobs({ region, job_id, limit = 5 }, cache) {
  if (!region) throw new Error("region is required");
  if (!job_id) throw new Error("job_id is required");
  const cap = Math.min(Number(limit) || 5, 20);
  const { jobs, enrich } = await getHub(region, cache);

  // Find the target job (handles both slug enrichId and numeric id)
  const target = jobs.find(j => String(j.id) === String(job_id));
  if (!target) throw new Error(`Job not found: ${job_id}. Use search_jobs to get valid IDs.`);

  // enrichment key: numeric string for Ontario, enrichId slug for standard hubs
  const key = String(target.id);
  const enrichEntry = enrich[key] || {};
  const neighbors = (enrichEntry.neighbors || []).slice(0, cap);

  const similar = neighbors.map(n => {
    // neighbors.id is either enrichId slug (standard) or numeric string (Ontario)
    const j = jobs.find(x => String(x.id) === String(n.id));
    if (!j) return null;
    return {
      id: j.id,
      title: j.role,
      company: j.company,
      location: j.location_display || j.location,
      similarity: Math.round(n.sim * 100) + "%",
      midpoint: midpoint(j),
      currency: j.currency || "USD",
    };
  }).filter(Boolean);

  return {
    content: [{
      type: "text",
      text: JSON.stringify({
        region,
        source_job: { id: target.id || target.enrichId, title: target.title || target.role, company: target.company },
        similar_roles: similar,
      }, null, 2),
    }],
  };
}

// ── MCP protocol ──────────────────────────────────────────────────────────────

const TOOLS = [
  {
    name: "list_regions",
    description: "List all 20 available regions with their IDs and URLs. Always call this first to discover valid region IDs.",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "search_jobs",
    description: "Search for jobs in a region by keyword. Returns matching jobs with salary data.",
    inputSchema: {
      type: "object",
      properties: {
        region: { type: "string", description: "Region ID from list_regions (e.g. 'ny', 'ca', 'ontario')" },
        query: { type: "string", description: "Search keyword (role title, skill, company name)" },
        limit: { type: "number", description: "Max results to return (default 20, max 50)" },
      },
      required: ["region", "query"],
    },
  },
  {
    name: "salary_stats",
    description: "Get salary statistics (median, p25, p75, mean) for jobs matching a query in a region.",
    inputSchema: {
      type: "object",
      properties: {
        region: { type: "string", description: "Region ID from list_regions" },
        query: { type: "string", description: "Job title or keyword to filter by" },
      },
      required: ["region", "query"],
    },
  },
  {
    name: "similar_jobs",
    description: "Find vector-similar jobs to a given job ID using precomputed KNN neighbors.",
    inputSchema: {
      type: "object",
      properties: {
        region: { type: "string", description: "Region ID from list_regions" },
        job_id: { type: "string", description: "Job ID from search_jobs results" },
        limit: { type: "number", description: "Number of similar jobs to return (default 5, max 20)" },
      },
      required: ["region", "job_id"],
    },
  },
];

async function handleRPC(body, cache) {
  const { jsonrpc, id, method, params = {} } = body;
  if (jsonrpc !== "2.0") return rpcError(id, -32600, "Invalid JSON-RPC version");

  try {
    switch (method) {
      case "initialize":
        return rpcOk(id, {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          instructions: "PayHub MCP gives you access to real disclosed salary data across 20 regions. Start with list_regions to see available IDs, then use search_jobs or salary_stats.",
        });

      case "notifications/initialized":
        return null; // fire-and-forget, no response

      case "tools/list":
        return rpcOk(id, { tools: TOOLS });

      case "tools/call": {
        const { name, arguments: args = {} } = params;
        let result;
        switch (name) {
          case "list_regions":    result = handleListRegions(); break;
          case "search_jobs":     result = await handleSearchJobs(args, cache); break;
          case "salary_stats":    result = await handleSalaryStats(args, cache); break;
          case "similar_jobs":    result = await handleSimilarJobs(args, cache); break;
          default: return rpcError(id, -32602, `Unknown tool: ${name}`);
        }
        return rpcOk(id, result);
      }

      case "ping":
        return rpcOk(id, {});

      default:
        return rpcError(id, -32601, `Method not found: ${method}`);
    }
  } catch (err) {
    return rpcOk(id, {
      content: [{ type: "text", text: `Error: ${err.message}` }],
      isError: true,
    });
  }
}

function rpcOk(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function rpcError(id, code, message) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

// ── CORS headers ──────────────────────────────────────────────────────────────

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Accept, Authorization",
};

// ── Worker entry ──────────────────────────────────────────────────────────────

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // CORS preflight
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS });
    }

    // Human-readable landing page
    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "")) {
      const info = {
        name: "PayHub MCP Server",
        description: "Real disclosed salary data for 20 regions via Model Context Protocol",
        transport: "Streamable HTTP (MCP 2024-11-05)",
        endpoint: request.url.replace(/\/$/, ""),
        tools: TOOLS.map(t => ({ name: t.name, description: t.description })),
        regions: Object.keys(HUBS),
        usage: {
          claude_desktop: {
            mcpServers: {
              payhub: {
                type: "streamable-http",
                url: request.url.replace(/\/$/, ""),
              },
            },
          },
          claude_ai_web: `Settings → Integrations → Add MCP Server → ${request.url.replace(/\/$/, "")}`,
        },
        source: "https://payhub.fyi",
      };
      const accept = request.headers.get("Accept") || "";
      if (accept.includes("text/html")) {
        const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>PayHub MCP</title>
<style>body{font-family:system-ui,sans-serif;max-width:720px;margin:60px auto;padding:0 20px;color:#111}
h1{font-size:1.6rem}pre{background:#f4f4f4;border-radius:6px;padding:16px;overflow-x:auto;font-size:0.85rem}
a{color:#c0392b}.badge{display:inline-block;background:#111;color:#fff;border-radius:4px;padding:2px 8px;font-size:0.75rem;font-family:monospace}</style>
</head><body>
<h1>PayHub MCP Server <span class="badge">MCP</span></h1>
<p>Real disclosed salary data for 20 regions, queryable by any MCP-compatible AI assistant.</p>
<h2>Connect in Claude Desktop</h2>
<pre>${JSON.stringify({ mcpServers: { payhub: { type: "streamable-http", url: request.url.replace(/\/$/, "") } } }, null, 2)}</pre>
<h2>Connect in Claude.ai (web)</h2>
<p>Settings → Integrations → Add MCP Server → paste: <code>${request.url.replace(/\/$/, "")}</code></p>
<h2>Tools</h2>
<ul>${TOOLS.map(t => `<li><strong>${t.name}</strong> — ${t.description}</li>`).join("")}</ul>
<h2>Regions (${Object.keys(HUBS).length})</h2>
<p>${Object.entries(HUBS).map(([id, h]) => `<code>${id}</code> ${h.name}`).join(" · ")}</p>
<hr><p>Data source: <a href="https://payhub.fyi">payhub.fyi</a> — public pay transparency postings</p>
</body></html>`;
        return new Response(html, { headers: { ...CORS, "Content-Type": "text/html;charset=utf-8" } });
      }
      return new Response(JSON.stringify(info, null, 2), {
        headers: { ...CORS, "Content-Type": "application/json" },
      });
    }

    // MCP endpoint — POST only
    if (request.method !== "POST") {
      return new Response("Method Not Allowed", { status: 405, headers: CORS });
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return new Response(
        JSON.stringify(rpcError(null, -32700, "Parse error")),
        { status: 400, headers: { ...CORS, "Content-Type": "application/json" } }
      );
    }

    const cache = caches.default;

    // Batch requests
    if (Array.isArray(body)) {
      const responses = await Promise.all(body.map(req => handleRPC(req, cache)));
      const filtered = responses.filter(Boolean);
      return new Response(JSON.stringify(filtered), {
        headers: { ...CORS, "Content-Type": "application/json" },
      });
    }

    // Single request
    const response = await handleRPC(body, cache);
    if (!response) {
      // notification — no content
      return new Response(null, { status: 202, headers: CORS });
    }

    // Check if client wants SSE streaming (for future streaming tools)
    const accept = request.headers.get("Accept") || "";
    if (accept.includes("text/event-stream")) {
      const { readable, writable } = new TransformStream();
      const writer = writable.getWriter();
      const enc = new TextEncoder();
      ctx.waitUntil((async () => {
        await writer.write(enc.encode(`data: ${JSON.stringify(response)}\n\n`));
        await writer.close();
      })());
      return new Response(readable, {
        headers: { ...CORS, "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
      });
    }

    return new Response(JSON.stringify(response), {
      headers: { ...CORS, "Content-Type": "application/json" },
    });
  },
};
