
/* =========================================
   FOGGY — CLOUDFLARE WORKER BACKEND
   Database, static assets and real-time routing
   ========================================= */
import { handleAuth, getCurrentUser } from "./auth.js";
import { handleUploads } from "./uploads.js";
import { handleArtistDashboard } from "./artists.js";
import { handleAdmin } from "./admin.js";
import { handleFinance } from "./finance.js";
import { handlePayments } from "./payments.js";
import { handlePublicPages } from "./public-pages.js";

export { FoggyRealtime } from "./realtime.js";

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store"
    }
  });
}

async function handleHealth(env) {
  try {
    const result = await env.DB
      .prepare("SELECT 1 AS connected")
      .first();

    return jsonResponse({
      success: true,
      application: "FOGGY",
      database: result?.connected === 1 ? "connected" : "error",
      storage: env.MUSIC_BUCKET ? "connected" : "missing",
      realtime: env.FOGGY_REALTIME ? "connected" : "missing"
    });

  } catch (error) {
    console.error("FOGGY health check:", error);

    return jsonResponse({
      success: false,
      message: "Database connection failed."
    }, 500);
  }
}

async function getMusic(env) {
  try {
    const result = await env.DB
      .prepare(`
        SELECT
          music.id,
          music.title,
          music.artist_name AS artist,
          music.type,
          music.album,
          music.genre,
          music.price_cents,
          music.artwork_key
        FROM music
        INNER JOIN artists
          ON artists.id = music.artist_id
        WHERE music.status = 'published'
          AND music.verification_status = 'verified'
          AND artists.status = 'active'
        ORDER BY music.created_at DESC
      `)
      .all();

    const items = (result.results || []).map(item => ({
      id: item.id,
      title: item.title,
      artist: item.artist,
      type: item.type,
      album: item.album,
      genre: item.genre,
      price: item.price_cents / 100,
      artworkUrl: item.artwork_key
        ? `/api/artwork/${encodeURIComponent(item.id)}`
        : ""
    }));

    return jsonResponse(items);

  } catch (error) {
    console.error("FOGGY music catalogue:", error);

    return jsonResponse({
      success: false,
      message: "Unable to load the music catalogue."
    }, 500);
  }
}


async function getPublicArtwork(env, releaseId) {
  try {
    const release = await env.DB.prepare(`
      SELECT m.artwork_key
      FROM music m
      INNER JOIN artists a ON a.id = m.artist_id
      WHERE m.id = ?
        AND m.status = 'published'
        AND m.verification_status = 'verified'
        AND a.status = 'active'
      LIMIT 1
    `).bind(releaseId).first();

    if (!release?.artwork_key) {
      return new Response("Artwork not found.", { status: 404 });
    }

    const object = await env.MUSIC_BUCKET.get(release.artwork_key);

    if (!object) {
      return new Response("Artwork not found.", { status: 404 });
    }

    const contentType = object.httpMetadata?.contentType ||
      "application/octet-stream";

    const allowedTypes = [
      "image/jpeg",
      "image/png",
      "image/webp"
    ];

    if (!allowedTypes.includes(contentType)) {
      return new Response("Unsupported artwork format.", {
        status: 415
      });
    }

    return new Response(object.body, {
      headers: {
        "Content-Type": contentType,
        "Content-Length": String(object.size),
        "Cache-Control": "public, max-age=3600",
        "X-Content-Type-Options": "nosniff",
        "Content-Disposition": "inline"
      }
    });

  } catch (error) {
    console.error("FOGGY public artwork:", error);

    return new Response("Unable to load artwork.", {
      status: 500
    });
  }
}


async function getMusicCharts(env) {
  try {
    const result = await env.DB
      .prepare(`
        SELECT
          m.id,
          m.type,
          m.title,
          m.artist_name AS artist,
          m.artwork_key,
          COUNT(p.id) AS total_sales
        FROM music m
        INNER JOIN artists a
          ON a.id = m.artist_id
        LEFT JOIN purchases p
          ON p.music_id = m.id
          AND p.payment_status = 'paid'
          AND p.refunded_at IS NULL
        WHERE m.status = 'published'
          AND m.verification_status = 'verified'
          AND a.status = 'active'
          AND m.type IN ('single', 'album')
        GROUP BY
          m.id,
          m.type,
          m.title,
          m.artist_name,
          m.artwork_key
        ORDER BY
          total_sales DESC,
          m.title COLLATE NOCASE ASC
      `)
      .all();

    const items = (result.results || []).map(item => ({
      id: item.id,
      type: item.type,
      title: item.title,
      artist: item.artist,
      artworkUrl: item.artwork_key
        ? `/api/artwork/${encodeURIComponent(item.id)}`
        : "",
      totalSales: Number(item.total_sales || 0)
    }));

    return jsonResponse({
      success: true,
      singles: items.filter(item => item.type === "single"),
      albums: items.filter(item => item.type === "album")
    });
  } catch (error) {
    console.error("FOGGY sales charts:", error);

    return jsonResponse({
      success: false,
      message: "Unable to load sales charts."
    }, 500);
  }
}
// Route browser WebSocket connections to one shared Durable Object.
async function handleRealtime(request, env) {
  const url = new URL(request.url);
  const origin = request.headers.get("Origin");

  // Only accept connections originating from this same website.
  if (!origin || origin !== url.origin) {
    return new Response("Forbidden origin", { status: 403 });
  }

  if (
    request.headers.get("Upgrade")?.toLowerCase() !== "websocket"
  ) {
    return new Response("WebSocket upgrade required", {
      status: 426
    });
  }

  const id = env.FOGGY_REALTIME.idFromName("public-catalogue");
  const realtime = env.FOGGY_REALTIME.get(id);

  return realtime.fetch(request);
}

// Internal helper for future catalogue-changing API routes.
// Call this after a successful database change.
async function broadcastMusicEvent(env, event) {
  const id = env.FOGGY_REALTIME.idFromName("public-catalogue");
  const realtime = env.FOGGY_REALTIME.get(id);

  return realtime.fetch(
    "https://foggy.internal/broadcast",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify(event)
    }
  );
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

// Health check
if (path === "/api/health" && request.method === "GET") {
  return handleHealth(env);
}

// Public artist profiles, singles and albums
const publicPageResponse = await handlePublicPages(request, env);
if (publicPageResponse) return publicPageResponse;

// Public release artwork
const artworkMatch = path.match(
  /^\/api\/artwork\/([0-9a-f-]{36})$/i
);

if (artworkMatch && request.method === "GET") {
  return getPublicArtwork(env, artworkMatch[1]);
}

// Authentication routes
const authResponse = await handleAuth(request, env);

if (authResponse) {
  return authResponse;
}

const paymentResponse = await handlePayments(request, env);
if (paymentResponse) {
  return paymentResponse;
}

const financeResponse = await handleFinance(request, env);
if (financeResponse) {
  return financeResponse;
}

const adminResponse = await handleAdmin(request, env);
if (adminResponse) {
  return adminResponse;
}

    const uploadResponse = await handleUploads(request, env);

if (uploadResponse) {
  return uploadResponse;
}

    const artistResponse = await handleArtistDashboard(request, env);

    if (artistResponse) {
      return artistResponse;
    }

if (path === "/api/music/charts" && request.method === "GET") {
  return getMusicCharts(env);
}
    if (path === "/api/music" && request.method === "GET") {
      return getMusic(env);
    }

    if (path === "/ws" && request.method === "GET") {
      return handleRealtime(request, env);
    }

    if (path.startsWith("/api/")) {
      return jsonResponse({
        success: false,
        message: "API endpoint not implemented yet."
      }, 404);
    }

    // Protect the private administrator page before serving static assets.
    if (path === "/admin.html") {
      if (request.method !== "GET") {
        return new Response("Not Found", { status: 404 });
      }

      try {
        const user = await getCurrentUser(request, env);

        if (!user || user.role !== "admin") {
          return new Response("Not Found", {
            status: 404,
            headers: { "Cache-Control": "no-store" }
          });
        }

        const page = await env.ASSETS.fetch(request);
        const headers = new Headers(page.headers);
        headers.set("Cache-Control", "no-store");

        return new Response(page.body, {
          status: page.status,
          statusText: page.statusText,
          headers
        });
      } catch {
        return new Response("Not Found", {
          status: 404,
          headers: { "Cache-Control": "no-store" }
        });
      }
    }

    // Serve the existing FOGGY frontend.
    return env.ASSETS.fetch(request);
  }
};
