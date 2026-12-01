import { getCurrentUser } from "./auth.js";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store"
    }
  });
}

function validAdminOrigin(request) {
  const origin = request.headers.get("Origin");
  if (!origin) return request.method === "GET";
  return origin === new URL(request.url).origin;
}

async function requireAdmin(request, env) {
  const user = await getCurrentUser(request, env);
  return user && user.role === "admin" ? user : null;
}

async function listPending(env) {
  const result = await env.DB.prepare(`
    SELECT
      m.id, m.title, m.artist_name, m.type, m.album,
      m.genre, m.description, m.price_cents, m.artwork_key,
      m.status, m.verification_status, m.submitted_at,
      a.artist_name AS profile_artist_name,
      a.contact_phone, a.phone_verified,
      u.email AS artist_email
    FROM music m
    INNER JOIN artists a ON a.id = m.artist_id
    INNER JOIN users u ON u.id = a.user_id
    WHERE m.status = 'pending_verification'
      AND m.verification_status = 'pending'
    ORDER BY m.submitted_at ASC
  `).all();

  return json({
    success: true,
    releases: (result.results || []).map(release => {
      const { artwork_key, ...publicRelease } = release;
      return {
        ...publicRelease,
        price: Number(release.price_cents || 0) / 100,
        artworkUrl: artwork_key
          ? `/api/admin/releases/${encodeURIComponent(release.id)}/artwork`
          : null
      };
    })
  });
}

async function releaseDetails(env, releaseId) {
  const release = await env.DB.prepare(`
    SELECT
      m.id, m.artist_id, m.title, m.artist_name, m.type,
      m.album, m.genre, m.description, m.price_cents,
      m.artwork_key, m.status, m.verification_status,
      m.submitted_at, a.artist_name AS profile_artist_name,
      a.contact_phone, a.phone_verified, u.email AS artist_email
    FROM music m
    INNER JOIN artists a ON a.id = m.artist_id
    INNER JOIN users u ON u.id = a.user_id
    WHERE m.id = ?
  `).bind(releaseId).first();

  if (!release) return json({ success: false, message: "Release not found." }, 404);

  const tracks = await env.DB.prepare(`
    SELECT id, title, track_number, duration_seconds,
           metadata_json, audio_key
    FROM music_tracks
    WHERE music_id = ?
    ORDER BY track_number ASC
  `).bind(releaseId).all();

  return json({
    success: true,
    release: (() => {
      const { artwork_key, ...publicRelease } = release;
      return {
        ...publicRelease,
        price: Number(release.price_cents || 0) / 100,
        artworkUrl: artwork_key
          ? `/api/admin/releases/${encodeURIComponent(release.id)}/artwork`
          : null
      };
    })(),
    tracks: (tracks.results || []).map(track => ({
      id: track.id,
      title: track.title,
      trackNumber: track.track_number,
      durationSeconds: track.duration_seconds,
      metadata: track.metadata_json,
      previewUrl: `/api/admin/releases/${encodeURIComponent(release.id)}/tracks/${encodeURIComponent(track.id)}/audio`
    }))
  });
}

async function serveMedia(env, releaseId, kind, trackId = null) {
  let objectKey;
  let contentType;

  if (kind === "artwork") {
    const release = await env.DB.prepare(`
      SELECT artwork_key FROM music WHERE id = ?
    `).bind(releaseId).first();

    objectKey = release?.artwork_key;
  } else {
    const track = await env.DB.prepare(`
      SELECT audio_key FROM music_tracks
      WHERE id = ? AND music_id = ?
    `).bind(trackId, releaseId).first();

    objectKey = track?.audio_key;
  }

  if (!objectKey) {
    return json({ success: false, message: "Media not found." }, 404);
  }

  const object = await env.MUSIC_BUCKET.get(objectKey);

  if (!object) {
    return json({ success: false, message: "Stored media not found." }, 404);
  }

  contentType = object.httpMetadata?.contentType ||
    (kind === "artwork" ? "application/octet-stream" : "audio/wav");

  const allowed = kind === "artwork"
    ? ["image/jpeg", "image/png", "image/webp"]
    : ["audio/wav", "audio/x-wav"];

  if (!allowed.includes(contentType)) {
    return json({ success: false, message: "Unsupported media type." }, 415);
  }

  return new Response(object.body, {
    headers: {
      "Content-Type": contentType,
      "Content-Length": String(object.size),
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Disposition": "inline"
    }
  });
}

async function decideRelease(request, env, admin, releaseId, decision) {
  let body;

  try {
    body = await request.json();
  } catch {
    return json({ success: false, message: "Invalid JSON body." }, 400);
  }

  const contactMethod = String(body.contactMethod || "").trim();
  const contactOutcome = String(body.contactOutcome || "").trim();
  const notes = String(body.notes || "").trim();
  const reason = String(body.reason || "").trim();

  if (contactMethod.length > 80 || contactOutcome.length > 300 || notes.length > 2000) {
    return json({ success: false, message: "Verification details are too long." }, 400);
  }

  if (decision === "rejected" && (reason.length < 10 || reason.length > 1000)) {
    return json({
      success: false,
      message: "A rejection reason of 10 to 1000 characters is required."
    }, 400);
  }

  const release = await env.DB.prepare(`
    SELECT id, title, artist_name
    FROM music
    WHERE id = ?
      AND status = 'pending_verification'
      AND verification_status = 'pending'
  `).bind(releaseId).first();

  if (!release) {
    return json({
      success: false,
      message: "This release is no longer awaiting verification. Refresh the list."
    }, 409);
  }

  const now = new Date().toISOString();
  const newStatus = decision === "approved" ? "published" : "rejected";
  const verificationStatus = decision === "approved" ? "verified" : "rejected";
  const adminNotes = [
    notes,
    contactMethod ? `Contact method: ${contactMethod}` : "",
    contactOutcome ? `Contact outcome: ${contactOutcome}` : ""
  ].filter(Boolean).join("\n");

  const verificationId = crypto.randomUUID();
  const auditId = crypto.randomUUID();

  try {
    const results = await env.DB.batch([
      env.DB.prepare(`
        UPDATE music
        SET status = ?,
            verification_status = ?,
            verified_at = ?,
            verified_by = ?,
            admin_notes = ?,
            rejection_reason = ?,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
          AND status = 'pending_verification'
          AND verification_status = 'pending'
      `).bind(
        newStatus,
        verificationStatus,
        now,
        admin.id,
        adminNotes || null,
        decision === "rejected" ? reason : null,
        releaseId
      ),

      env.DB.prepare(`
        INSERT INTO release_verifications (
          id, music_id, admin_id, action,
          contact_method, contact_outcome, notes
        )
        SELECT ?, ?, ?, ?, ?, ?, ?
        WHERE EXISTS (
          SELECT 1 FROM music
          WHERE id = ?
            AND status = ?
            AND verification_status = ?
            AND verified_by = ?
            AND verified_at = ?
        )
      `).bind(
        verificationId,
        releaseId,
        admin.id,
        decision,
        contactMethod || null,
        contactOutcome || null,
        [notes, decision === "rejected" ? `Rejection reason: ${reason}` : ""]
          .filter(Boolean).join("\n") || null,
        releaseId,
        newStatus,
        verificationStatus,
        admin.id,
        now
      ),

      env.DB.prepare(`
        INSERT INTO admin_audit_logs (
          id, admin_id, action, target_type, target_id, details_json
        )
        SELECT ?, ?, ?, 'music_release', ?, ?
        WHERE EXISTS (
          SELECT 1 FROM music
          WHERE id = ?
            AND status = ?
            AND verification_status = ?
            AND verified_by = ?
            AND verified_at = ?
        )
      `).bind(
        auditId,
        admin.id,
        `release.${decision}`,
        releaseId,
        JSON.stringify({
          title: release.title,
          artist: release.artist_name,
          contactMethod,
          contactOutcome,
          notes,
          reason: decision === "rejected" ? reason : null
        }),
        releaseId,
        newStatus,
        verificationStatus,
        admin.id,
        now
      )
    ]);

    if (!results[0]?.meta?.changes) {
      return json({
        success: false,
        message: "The release has already been reviewed."
      }, 409);
    }
  } catch (error) {
    console.error("FOGGY atomic release verification:", error);
    return json({
      success: false,
      message: "The decision and verification records could not be saved."
    }, 500);
  }

  return json({
    success: true,
    message: decision === "approved"
      ? "Release approved and published."
      : "Release rejected.",
    status: newStatus,
    verificationStatus
  });
}

export async function handleAdmin(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;

  if (!path.startsWith("/api/admin/")) return null;

  if (!validAdminOrigin(request)) {
    return json({ success: false, message: "Invalid request origin." }, 403);
  }

  const admin = await requireAdmin(request, env);

  if (!admin) {
    return json({ success: false, message: "Administrator sign-in required." }, 401);
  }

  try {
    if (path === "/api/admin/releases" && request.method === "GET") {
      return await listPending(env);
    }

    const mediaMatch = path.match(
      /^\/api\/admin\/releases\/([0-9a-f-]{36})(?:\/artwork|\/tracks\/([0-9a-f-]{36})\/audio)$/
    );

    if (mediaMatch && request.method === "GET") {
      const kind = path.endsWith("/artwork") ? "artwork" : "audio";
      return await serveMedia(env, mediaMatch[1], kind, mediaMatch[2] || null);
    }

    const actionMatch = path.match(
      /^\/api\/admin\/releases\/([0-9a-f-]{36})\/(approve|reject)$/
    );

    if (actionMatch && request.method === "POST") {
      return await decideRelease(
        request,
        env,
        admin,
        actionMatch[1],
        actionMatch[2] === "approve" ? "approved" : "rejected"
      );
    }

    const detailMatch = path.match(
      /^\/api\/admin\/releases\/([0-9a-f-]{36})$/
    );

    if (detailMatch && request.method === "GET") {
      return await releaseDetails(env, detailMatch[1]);
    }

    return json({ success: false, message: "Admin endpoint not found." }, 404);
  } catch (error) {
    console.error("FOGGY admin API:", error);
    return json({ success: false, message: "Admin service error." }, 500);
  }
}
