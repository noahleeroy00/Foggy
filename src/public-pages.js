function escapeHTML(value = "") {
  return String(value).replace(/[&<>"']/g, char => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[char]);
}

function pageResponse(content, status = 200) {
  return new Response(content, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "strict-origin-when-cross-origin"
    }
  });
}

function renderPage({
  title,
  description,
  image,
  canonical,
  content
}) {
  const safeTitle = escapeHTML(title);
  const safeDescription = escapeHTML(description);
  const safeImage = escapeHTML(image);
  const safeCanonical = escapeHTML(canonical);

  return pageResponse(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safeTitle}</title>
<meta name="description" content="${safeDescription}">
<link rel="canonical" href="${safeCanonical}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="FOGGY">
<meta property="og:title" content="${safeTitle}">
<meta property="og:description" content="${safeDescription}">
<meta property="og:url" content="${safeCanonical}">
${safeImage ? `<meta property="og:image" content="${safeImage}">` : ""}
<meta name="twitter:card" content="${safeImage ? "summary_large_image" : "summary"}">
<meta name="twitter:title" content="${safeTitle}">
<meta name="twitter:description" content="${safeDescription}">
${safeImage ? `<meta name="twitter:image" content="${safeImage}">` : ""}
<style>
*{box-sizing:border-box}
body{margin:0;background:#101010;color:#f5f2eb;font-family:Arial,sans-serif}
main{width:min(760px,calc(100% - 32px));margin:55px auto}
.brand{color:#c89b3c;font-weight:bold;letter-spacing:4px}
.panel{margin-top:24px;padding:24px;background:#171717;border:1px solid #393025;border-radius:12px}
.cover{width:100%;max-width:360px;aspect-ratio:1;object-fit:cover;border-radius:8px;background:#252525}
h1{font-size:clamp(26px,5vw,40px);margin:20px 0 8px}
p{color:#bbb;line-height:1.6}
a,button{display:inline-block;margin:8px 8px 0 0;padding:12px 18px;border-radius:6px;border:1px solid #c89b3c;background:#c89b3c;color:#111;text-decoration:none;font-weight:bold;cursor:pointer}
.track{padding:12px 0;border-bottom:1px solid #333}
footer{margin-top:35px;color:#777;font-size:12px}
</style>
</head>
<body>
<main>
<div class="brand">FOGGY</div>
${content}
<footer>Music, yours to keep. <a href="/">Explore FOGGY</a></footer>
</main>
</body>
</html>`);
}

function artworkURL(origin, id, hasArtwork) {
  return hasArtwork
    ? `${origin}/api/artwork/${encodeURIComponent(id)}`
    : "";
}

function notFound() {
  return pageResponse(
    "<!DOCTYPE html><html><head><title>Not found — FOGGY</title></head><body><h1>Page not found</h1><a href='/'>Explore FOGGY</a></body></html>",
    404
  );
}

export async function handlePublicPages(request, env) {
  const url = new URL(request.url);
  const match = url.pathname.match(/^\/(artist|music|album)\/([0-9a-f-]{36})\/?$/i);

  if (!match) return null;
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method Not Allowed", { status: 405 });
  }

  const [, kind, id] = match;
  const origin = url.origin;

  try {
    if (kind.toLowerCase() === "artist") {
      const artist = await env.DB.prepare(`
        SELECT id, artist_name, bio
        FROM artists
        WHERE id = ? AND status = 'active'
      `).bind(id).first();

      if (!artist) return notFound();

      const result = await env.DB.prepare(`
        SELECT id, title, type, genre, artwork_key
        FROM music
        WHERE artist_id = ? AND status = 'published'
        ORDER BY created_at DESC
      `).bind(id).all();

      const releases = result.results || [];
      const description = artist.bio ||
        `Discover published music by ${artist.artist_name} on FOGGY.`;

      const cards = releases.map(release => {
        const route = release.type === "album" ? "album" : "music";
        return `<div class="track">
          <strong>${escapeHTML(release.title)}</strong>
          <p>${escapeHTML(release.type)} · ${escapeHTML(release.genre || "Music")}</p>
          <a href="/${route}/${encodeURIComponent(release.id)}">View release</a>
        </div>`;
      }).join("");

      const content = `<section class="panel">
        <h1>${escapeHTML(artist.artist_name)}</h1>
        <p>${escapeHTML(description)}</p>
        <h2>Published music</h2>
        ${cards || "<p>No published releases yet.</p>"}
      </section>`;

      return renderPage({
        title: `${artist.artist_name} | FOGGY`,
        description,
        canonical: `${origin}/artist/${encodeURIComponent(id)}`,
        content
      });
    }

    const expectedType = kind.toLowerCase() === "album" ? "album" : "single";

    const release = await env.DB.prepare(`
      SELECT
        m.id, m.title, m.type, m.album, m.genre,
        m.description, m.price_cents, m.artwork_key,
        m.artist_name, a.id AS artist_id
      FROM music m
      INNER JOIN artists a ON a.id = m.artist_id
      WHERE m.id = ?
        AND m.type = ?
        AND m.status = 'published'
        AND a.status = 'active'
    `).bind(id, expectedType).first();

    if (!release) return notFound();

    let tracksHTML = "";

    if (expectedType === "album") {
      const tracks = await env.DB.prepare(`
        SELECT title, track_number
        FROM music_tracks
        WHERE music_id = ?
        ORDER BY track_number ASC
      `).bind(id).all();

      tracksHTML = (tracks.results || []).map(track =>
        `<div class="track">${Number(track.track_number)}. ${escapeHTML(track.title)}</div>`
      ).join("");
    }

    const description = release.description ||
      `${release.title} by ${release.artist_name} on FOGGY.`;

    const image = artworkURL(origin, release.id, Boolean(release.artwork_key));
    const route = `/artist/${encodeURIComponent(release.artist_id)}`;

    const content = `<section class="panel">
      ${image ? `<img class="cover" src="${image}" alt="Cover artwork">` : ""}
      <h1>${escapeHTML(release.title)}</h1>
      <p>By <a href="${route}">${escapeHTML(release.artist_name)}</a></p>
      <p>${escapeHTML(release.genre || "Music")} · ${expectedType}</p>
      <p>${escapeHTML(description)}</p>
      <p>R${(Number(release.price_cents || 0) / 100).toFixed(2)}</p>
      ${expectedType === "album" ? `<h2>Tracklist</h2>${tracksHTML}` : ""}
      <a href="/">Explore FOGGY</a>
    </section>`;

    return renderPage({
      title: `${release.title} by ${release.artist_name} | FOGGY`,
      description,
      image,
      canonical: `${origin}/${expectedType === "album" ? "album" : "music"}/${encodeURIComponent(id)}`,
      content
    });
  } catch (error) {
    console.error("FOGGY public page:", error);
    return pageResponse("Unable to load this FOGGY page.", 500);
  }
}
