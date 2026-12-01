(() => {
  "use strict";

  const $ = id => document.getElementById(id);
  const state = { releases: [], selected: null };

  function escapeHTML(value) {
    return String(value ?? "").replace(/[&<>"']/g, ch => ({
      "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;"
    }[ch]));
  }

  function message(target, text, type = "") {
    target.textContent = text;
    target.className = "notice" + (type ? " " + type : "");
    target.classList.remove("hidden");
  }

  async function api(path, options = {}) {
    const response = await fetch(path, {
      credentials: "same-origin",
      ...options,
      headers: {
        ...(options.headers || {}),
        ...(options.body ? { "Content-Type": "application/json" } : {})
      }
    });

    const contentType = response.headers.get("content-type") || "";
    if (!contentType.includes("application/json")) {
      throw new Error("Unexpected server response. Please refresh and try again.");
    }

    const data = await response.json();
    if (!response.ok || data.success === false) {
      throw new Error(data.message || `Request failed (${response.status}).`);
    }
    return data;
  }

  function showDashboard() {
    $("loginView").classList.add("hidden");
    $("dashboardView").classList.remove("hidden");
    $("logoutBtn").classList.remove("hidden");
  }

  function showLogin() {
    $("dashboardView").classList.add("hidden");
    $("loginView").classList.remove("hidden");
    $("logoutBtn").classList.add("hidden");
    $("detailPanel").classList.add("hidden");
  }

  function renderReleases() {
    const host = $("releaseList");
    $("pendingCount").textContent =
      `${state.releases.length} pending release${state.releases.length === 1 ? "" : "s"}`;

    if (!state.releases.length) {
      host.innerHTML = '<div class="panel"><h2>Queue is clear</h2><p class="muted">There are no releases awaiting verification.</p></div>';
      return;
    }

    host.innerHTML = state.releases.map(r => `
      <article class="release">
        ${r.artworkUrl ? `<img src="${escapeHTML(r.artworkUrl)}" alt="Release artwork" loading="lazy">` : ""}
        <div style="margin-top:12px"><span class="tag">${escapeHTML(r.type || "release")}</span></div>
        <h3>${escapeHTML(r.title)}</h3>
        <div class="muted">${escapeHTML(r.artist_name)}</div>
        <p class="muted">${escapeHTML(r.genre || "Genre not supplied")} · ${escapeHTML(r.album || "No album name")}</p>
        <p>Artist account: ${escapeHTML(r.artist_email)}</p>
        <p>Submitted: ${escapeHTML(r.submitted_at || "Not recorded")}</p>
        <button class="primary reviewBtn" data-id="${escapeHTML(r.id)}">Review release</button>
      </article>
    `).join("");

    host.querySelectorAll(".reviewBtn").forEach(button => {
      button.addEventListener("click", () => openRelease(button.dataset.id));
    });
  }

  async function loadQueue() {
    $("detailPanel").classList.add("hidden");
    $("releaseList").innerHTML = '<div class="panel">Loading submissions…</div>';
    try {
      const data = await api("/api/admin/releases");
      state.releases = data.releases || [];
      renderReleases();
      $("pageMessage").classList.add("hidden");
    } catch (error) {
      $("releaseList").innerHTML = "";
      message($("pageMessage"), error.message, "error");
      if (/sign-in|required|unauthorized/i.test(error.message)) showLogin();
    }
  }

  async function openRelease(id) {
    const panel = $("detailPanel");
    panel.classList.remove("hidden");
    panel.innerHTML = "<h2>Loading release details…</h2>";
    panel.scrollIntoView({ behavior: "smooth", block: "start" });

    try {
      const data = await api(`/api/admin/releases/${encodeURIComponent(id)}`);
      const r = data.release;
      state.selected = r;

      const tracks = (data.tracks || []).map(track => `
        <div class="track">
          <strong>${escapeHTML(track.trackNumber)}. ${escapeHTML(track.title)}</strong>
          <div class="muted">${track.durationSeconds ? `${escapeHTML(track.durationSeconds)} seconds` : "Duration unavailable"}</div>
          <audio controls preload="none" src="${escapeHTML(track.previewUrl)}"></audio>
        </div>
      `).join("");

      panel.innerHTML = `
        <h2>${escapeHTML(r.title)}</h2>
        <span class="tag">${escapeHTML(r.type)}</span>
        <p class="muted">${escapeHTML(r.artist_name)} · ${escapeHTML(r.genre || "Genre not supplied")}</p>
        ${r.artworkUrl ? `<img src="${escapeHTML(r.artworkUrl)}" alt="Release artwork" style="width:min(100%,360px);max-height:300px;object-fit:contain;background:#090a0c;border-radius:10px">` : "<p class='muted'>No artwork supplied.</p>"}
        <div class="two">
          <div><p><b>Artist email</b><br>${escapeHTML(r.artist_email)}</p><p><b>Contact number</b><br>${escapeHTML(r.contact_phone || "Not supplied")}</p></div>
          <div><p><b>Artist profile</b><br>${escapeHTML(r.profile_artist_name || r.artist_name)}</p><p><b>Phone verified</b><br>${r.phone_verified ? "Yes" : "No"}</p></div>
        </div>
        <p><b>Description</b><br>${escapeHTML(r.description || "No description supplied.")}</p>
        <p><b>Release price</b><br>R ${Number(r.price || 0).toFixed(2)}</p>
        <h2>Tracks</h2>
        ${tracks || "<p class='muted'>No tracks were returned for this release.</p>"}
        <hr style="border-color:#292c33;margin:22px 0">
        <h2>Verification record</h2>
        <div class="two">
          <label class="field">Contact method
            <select id="contactMethod"><option value="">Not contacted</option><option>Email</option><option>Phone</option><option>Other</option></select>
          </label>
          <label class="field">Contact outcome
            <input id="contactOutcome" maxlength="300" placeholder="e.g. Artist confirmed ownership">
          </label>
        </div>
        <label class="field">Admin notes
          <textarea id="adminNotes" maxlength="2000" placeholder="Verification notes"></textarea>
        </label>
        <div class="actions">
          <button id="approveBtn" class="primary">Approve & publish</button>
          <button id="rejectBtn" class="danger">Reject release</button>
        </div>
        <p class="muted">Approval publishes this release. Rejection requires a reason.</p>
      `;

      $("approveBtn").addEventListener("click", () => decide(id, "approve"));
      $("rejectBtn").addEventListener("click", () => decide(id, "reject"));
    } catch (error) {
      panel.innerHTML = "";
      message($("pageMessage"), error.message, "error");
    }
  }

  async function decide(id, action) {
    let reason = "";
    if (action === "reject") {
      reason = prompt("Enter the rejection reason (at least 10 characters):") || "";
      if (reason.trim().length < 10) {
        alert("Please enter a rejection reason of at least 10 characters.");
        return;
      }
    }

    const verb = action === "approve" ? "approve and publish" : "reject";
    if (!confirm(`Are you sure you want to ${verb} this release?`)) return;

    const buttons = ["approveBtn", "rejectBtn"];
    buttons.forEach(id => { const b = $(id); if (b) b.disabled = true; });

    try {
      const body = {
        contactMethod: $("contactMethod")?.value || "",
        contactOutcome: $("contactOutcome")?.value || "",
        notes: $("adminNotes")?.value || "",
        reason
      };

      const data = await api(`/api/admin/releases/${encodeURIComponent(id)}/${action}`, {
        method: "POST",
        body: JSON.stringify(body)
      });

      message($("pageMessage"), data.message, "success");
      state.selected = null;
      await loadQueue();
    } catch (error) {
      message($("pageMessage"), error.message, "error");
      buttons.forEach(id => { const b = $(id); if (b) b.disabled = false; });
    }
  }

  $("loginForm").addEventListener("submit", async event => {
    event.preventDefault();
    const button = $("loginForm").querySelector("button[type=submit]");
    button.disabled = true;
    $("loginMessage").classList.add("hidden");

    try {
      await api("/api/auth/admin/login", {
        method: "POST",
        body: JSON.stringify({
          email: $("email").value.trim(),
          password: $("password").value
        })
      });
      $("password").value = "";
      showDashboard();
      await loadQueue();
    } catch (error) {
      message($("loginMessage"), error.message, "error");
    } finally {
      button.disabled = false;
    }
  });

  $("refreshBtn").addEventListener("click", loadQueue);

  $("logoutBtn").addEventListener("click", async () => {
    try {
      await api("/api/auth/logout", { method: "POST", body: "{}" });
    } catch (error) {
      console.warn("Logout request:", error.message);
    }
    state.releases = [];
    showLogin();
  });

  // Check whether an administrator session already exists.
  api("/api/auth/me")
    .then(data => {
      if (data.user?.role === "admin") {
        showDashboard();
        return loadQueue();
      }
      showLogin();
    })
    .catch(() => showLogin());
})();
