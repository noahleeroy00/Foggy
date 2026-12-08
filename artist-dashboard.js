/* =========================================
   FOGGY ARTIST DASHBOARD
   ========================================= */

const artistDashboard = document.getElementById("artistDashboard");
const artistReleaseForm = document.getElementById("artistReleaseForm");
const artistTrackRows = document.getElementById("artistTrackRows");
const artistReleaseType = document.getElementById("artistReleaseType");
let artistPublicProfileUrl = "";

function artistHideDashboard() {
  if (artistDashboard) artistDashboard.hidden = true;
}

async function artistShowDashboard() {
  if (!artistDashboard || state.currentUser?.role !== "artist") return;

  artistDashboard.hidden = false;

  const name = document.getElementById("artistDashboardName");
  const email = document.getElementById("artistDashboardEmail");

  if (name) {
    name.textContent =
      state.currentUser.artist_name ||
      state.currentUser.name ||
      "Artist";
  }

  if (email) email.textContent = state.currentUser.email || "";

  if (!artistTrackRows.children.length) {
    artistAddTrackRow();
  }

  await artistLoadDashboard();
}

function artistSetMessage(message, isError = false) {
  const element = document.getElementById("artistDashboardMessage");
  if (!element) return;

  element.textContent = message;
  element.classList.toggle("error", isError);
}

function artistFormatMoney(cents) {
  return new Intl.NumberFormat("en-ZA", {
    style: "currency",
    currency: "ZAR"
  }).format((Number(cents) || 0) / 100);
}

async function artistLoadDashboard() {
  const list = document.getElementById("artistReleasesList");

  try {
    const result = await apiRequest("/artist/dashboard");
    const artist = result.artist || {};
    artistPublicProfileUrl = artist.id
      ? `${window.location.origin}/artist/${encodeURIComponent(artist.id)}`
      : "";
    const totals = result.totals || {};

    document.getElementById("artistDashboardName").textContent =
      artist.artist_name || "Artist";

    document.getElementById("artistDashboardEmail").textContent =
      state.currentUser?.email || "";

    document.getElementById("artistDashboardBio").textContent =
      artist.bio || "";

    document.getElementById("artistDashboardStatus").textContent =
      artist.status || "Artist account";

    document.getElementById("artistTotalReleases").textContent =
      totals.releases || 0;

    document.getElementById("artistTotalSales").textContent =
      totals.sales || 0;

    document.getElementById("artistTotalEarnings").textContent =
      artistFormatMoney(totals.earningsCents);

    artistRenderReleases(result.releases || []);
    await artistLoadWallet();
  } catch (error) {
    if (list) {
      list.textContent = "Could not load releases. Please refresh.";
    }
    console.error("FOGGY artist dashboard:", error);
  }
}


async function artistLoadWallet() {
  const message = document.getElementById("artistWalletMessage");
  const ledger = document.getElementById("artistWalletLedger");
  if (!message || !ledger) return;

  message.textContent = "Loading wallet...";
  try {
    const [summaryResponse, ledgerResponse] = await Promise.all([
      fetch("/api/artist/finance/summary", { credentials: "same-origin" }),
      fetch("/api/artist/finance/ledger?limit=10", { credentials: "same-origin" })
    ]);

    const summaryData = await summaryResponse.json();
    const ledgerData = await ledgerResponse.json();

    if (!summaryResponse.ok || !summaryData.success) {
      throw new Error(summaryData.message || "Wallet summary could not be loaded.");
    }
    if (!ledgerResponse.ok || !ledgerData.success) {
      throw new Error(ledgerData.message || "Wallet activity could not be loaded.");
    }

    const summary = summaryData.summary || {};
    const money = cents => artistFormatMoney(cents);

    document.getElementById("walletLifetime").textContent = money(summary.lifetimeBalanceCents);
    document.getElementById("walletAvailable").textContent = money(summary.availableCents);
    document.getElementById("walletPending").textContent = money(summary.pendingMaturityCents);
    document.getElementById("walletHeld").textContent = money(summary.heldCents);
    document.getElementById("walletReserved").textContent = money(summary.reservedCents);

    const entries = ledgerData.entries || [];
    ledger.replaceChildren();

    if (!entries.length) {
      const empty = document.createElement("p");
      empty.textContent = "No wallet transactions yet.";
      ledger.appendChild(empty);
    } else {
      for (const entry of entries) {
        const row = document.createElement("article");
        row.className = "artist-release-card";

        const title = document.createElement("strong");
        title.textContent = String(entry.description || entry.entry_type || "Wallet transaction");

        const amount = document.createElement("p");
        const debit = ["refund_debit", "withdrawal_debit", "adjustment_debit", "chargeback_debit"].includes(entry.entry_type);
        amount.textContent = `${debit ? "−" : "+"}${money(entry.amount_cents)}`;

        const date = document.createElement("small");
        date.textContent = entry.created_at ? new Date(entry.created_at + (entry.created_at.endsWith("Z") ? "" : "Z")).toLocaleString("en-ZA") : "";

        row.append(title, amount, date);
        ledger.appendChild(row);
      }
    }

    message.textContent = summary.withdrawalsEnabled
      ? "Wallet loaded."
      : "Wallet loaded. Withdrawals are not enabled yet.";
  } catch (error) {
    message.textContent = error.message || "Could not load your wallet.";
    ledger.textContent = "Wallet activity is temporarily unavailable.";
    console.error("FOGGY wallet:", error);
  }
}

async function artistSharePublicLink(link, title) {
  try {
    if (navigator.share) {
      await navigator.share({ title, text: `Listen on FOGGY: ${title}`, url: link });
      return;
    }

    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(link);
      artistSetMessage("Public link copied.");
      return;
    }

    window.prompt("Copy your FOGGY public link:", link);
  } catch (error) {
    if (error?.name !== "AbortError") {
      window.prompt("Copy your FOGGY public link:", link);
    }
  }
}

function artistShareProfile() {
  if (!artistPublicProfileUrl) {
    artistSetMessage("Your public profile link is not available yet.", true);
    return;
  }

  artistSharePublicLink(artistPublicProfileUrl, "FOGGY artist profile");
}

function artistRenderReleases(releases) {
  const list = document.getElementById("artistReleasesList");
  if (!list) return;

  list.replaceChildren();

  if (!releases.length) {
    const empty = document.createElement("p");
    empty.className = "artist-empty-releases";
    empty.textContent = "You have not submitted any releases yet.";
    list.appendChild(empty);
    return;
  }

  releases.forEach((release) => {
    const card = document.createElement("article");
    card.className = "artist-release-card";

    const heading = document.createElement("h4");
    heading.textContent = release.title || "Untitled release";

    const details = document.createElement("p");
    details.textContent =
      `${release.type || "Release"} · ${release.genre || "No genre"}`;

    const status = document.createElement("p");
    status.textContent =
      `Status: ${release.status || "Unknown"} · Verification: ${release.verification_status || "Pending"}`;

    const sales = document.createElement("p");
    sales.textContent =
      `Sales: ${release.total_sales || 0} · Earnings: ${artistFormatMoney(release.earnings_cents)}`;

    card.append(heading, details, status, sales);

    if (release.status === "published" && release.id) {
      const shareButton = document.createElement("button");
      shareButton.type = "button";
      shareButton.className = "artist-share-button";
      shareButton.textContent = "Share release";
      shareButton.addEventListener("click", () => {
        const route = release.type === "album" ? "album" : "music";
        const link = `${window.location.origin}/${route}/${encodeURIComponent(release.id)}`;
        artistSharePublicLink(link, release.title || "FOGGY release");
      });
      card.appendChild(shareButton);
    }

    if (release.rejection_reason) {
      const reason = document.createElement("p");
      reason.textContent = `Reason: ${release.rejection_reason}`;
      card.appendChild(reason);
    }

    list.appendChild(card);
  });
}

function artistAddTrackRow() {
  if (!artistTrackRows) return;

  const row = document.createElement("div");
  row.className = "artist-track-row";

  const titleLabel = document.createElement("label");
  titleLabel.textContent = "Track title";

  const titleInput = document.createElement("input");
  titleInput.type = "text";
  titleInput.name = "trackTitle";
  titleInput.maxLength = 120;
  titleInput.required = true;
  titleInput.placeholder = "Enter track title";
  titleLabel.appendChild(titleInput);

  const fileLabel = document.createElement("label");
  fileLabel.textContent = "WAV audio file";

  const fileInput = document.createElement("input");
  fileInput.type = "file";
  fileInput.name = "trackFile";
  fileInput.accept = ".wav,audio/wav";
  fileInput.required = true;
  fileLabel.appendChild(fileInput);

  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "artist-remove-track";
  remove.textContent = "×";
  remove.setAttribute("aria-label", "Remove track");

  remove.addEventListener("click", () => {
    if (artistTrackRows.children.length > 1) {
      row.remove();
      artistUpdateTrackRows();
    }
  });

  row.append(titleLabel, fileLabel, remove);
  artistTrackRows.appendChild(row);
  artistUpdateTrackRows();
}

function artistUpdateTrackRows() {
  if (!artistTrackRows) return;

  const rows = [...artistTrackRows.children];
  rows.forEach((row) => {
    const remove = row.querySelector("button");
    if (remove) remove.disabled = rows.length === 1;
  });

  const addButton = document.getElementById("artistAddTrack");
  if (addButton) {
    addButton.hidden = artistReleaseType.value !== "album";
  }
}

if (document.getElementById("artistAddTrack")) {
  document.getElementById("artistAddTrack").addEventListener(
    "click",
    artistAddTrackRow
  );
}

if (artistReleaseType) {
  artistReleaseType.addEventListener("change", artistUpdateTrackRows);
}

const artistRefreshButton =
  document.getElementById("artistRefreshDashboard");

if (artistRefreshButton) {
  artistRefreshButton.addEventListener("click", artistLoadDashboard);
}

/* =========================================
   ARTIST MULTIPART UPLOADS
   ========================================= */

const ARTIST_PART_SIZE = 10 * 1024 * 1024;
const ARTIST_MAX_AUDIO_SIZE = 5 * 1024 * 1024 * 1024;
const ARTIST_MAX_ARTWORK_SIZE = 20 * 1024 * 1024;

function artistSetProgress(done, total, label) {
  const panel = document.getElementById("artistUploadProgress");
  const text = document.getElementById("artistProgressLabel");
  const percent = document.getElementById("artistProgressPercent");
  const bar = document.getElementById("artistProgressBar");

  const value = total > 0
    ? Math.min(100, Math.round((done / total) * 100))
    : 0;

  panel.hidden = false;
  text.textContent = label;
  percent.textContent = `${value}%`;
  bar.style.width = `${value}%`;
}

async function artistUploadFile(file, purpose, onBytes) {
  const artwork = purpose === "artwork";

  if (!file || !file.size) {
    throw new Error("Please select a valid file.");
  }

  if (artwork && file.size > ARTIST_MAX_ARTWORK_SIZE) {
    throw new Error("Artwork must not exceed 20 MB.");
  }

  if (!artwork && file.size > ARTIST_MAX_AUDIO_SIZE) {
    throw new Error("Audio files must not exceed 5 GB.");
  }

  const extension = file.name.split(".").pop().toLowerCase();

  let contentType;

  if (artwork) {
    const types = {
      jpg: "image/jpeg",
      jpeg: "image/jpeg",
      png: "image/png",
      webp: "image/webp"
    };

    contentType = types[extension];

    if (!contentType) {
      throw new Error("Artwork must be JPEG, PNG or WebP.");
    }
  } else {
    if (extension !== "wav") {
      throw new Error("Only WAV audio files are accepted.");
    }

    contentType = "audio/wav";
  }

  const created = await apiRequest("/uploads/create", {
    method: "POST",
    body: JSON.stringify({
      purpose,
      filename: file.name,
      contentType,
      fileSize: file.size
    })
  });

  const upload = created.upload;

  if (!upload?.id || !upload.partSize) {
    throw new Error("The upload session could not be created.");
  }

  const parts = [];
  const totalParts = upload.totalParts ||
    Math.ceil(file.size / upload.partSize);

  for (let number = 1; number <= totalParts; number++) {
    const start = (number - 1) * upload.partSize;
    const end = Math.min(start + upload.partSize, file.size);
    const chunk = file.slice(start, end);

    const response = await fetch(
      `${FOGGY_CONFIG.API_BASE}/uploads/${upload.id}/parts/${number}`,
      {
        method: "PUT",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/octet-stream"
        },
        body: chunk
      }
    );

    let result = {};
    try {
      result = await response.json();
    } catch {
      result = {};
    }

    if (!response.ok || !result.etag) {
      throw new Error(
        result.message || result.error ||
        `Upload failed at part ${number}.`
      );
    }

    parts.push({
      partNumber: number,
      etag: result.etag
    });

    onBytes(chunk.size);
  }

  const completed = await apiRequest(
    `/uploads/${upload.id}/complete`,
    {
      method: "POST",
      body: JSON.stringify({ parts })
    }
  );

  if (!completed.success) {
    throw new Error("The file upload could not be completed.");
  }

  return upload.id;
}

/* =========================================
   SUBMIT ARTIST RELEASE
   ========================================= */

if (artistReleaseForm) {
  artistReleaseForm.addEventListener("submit", async (event) => {
    event.preventDefault();

    if (state.currentUser?.role !== "artist") {
      artistSetMessage("Please sign in with your artist account.", true);
      return;
    }

    const submitButton =
      document.getElementById("artistSubmitRelease");

    const title = artistReleaseForm.elements.namedItem("title").value.trim();
    const type = artistReleaseForm.elements.namedItem("type").value;
    const genre = artistReleaseForm.elements.namedItem("genre").value.trim();
    const description =
      artistReleaseForm.elements.namedItem("description").value.trim();

    const price = Number(
      artistReleaseForm.elements.namedItem("price").value
    );

    const artwork = artistReleaseForm.elements.namedItem("artwork").files[0];

    const rows = [...artistTrackRows.querySelectorAll(".artist-track-row")];

    const tracks = rows.map((row) => ({
      title: row.querySelector('[name="trackTitle"]').value.trim(),
      file: row.querySelector('[name="trackFile"]').files[0]
    }));

    if (!title || !artwork || !tracks.length) {
      artistSetMessage("Complete all required fields and select your files.", true);
      return;
    }

    if (!Number.isFinite(price) || price < 0) {
      artistSetMessage("Enter a valid release price.", true);
      return;
    }

    if (type === "single" && tracks.length !== 1) {
      artistSetMessage("A single must contain exactly one track.", true);
      return;
    }

    if (tracks.some((track) => !track.title || !track.file)) {
      artistSetMessage("Every track needs a title and WAV file.", true);
      return;
    }

    const totalBytes =
      artwork.size + tracks.reduce((sum, track) => sum + track.file.size, 0);

    let uploadedBytes = 0;

    submitButton.disabled = true;
    artistSetMessage("Preparing your release...");

    try {
      artistSetProgress(0, totalBytes, "Uploading cover artwork...");

      const artworkUploadId = await artistUploadFile(
        artwork,
        "artwork",
        (bytes) => {
          uploadedBytes += bytes;
          artistSetProgress(
            uploadedBytes,
            totalBytes,
            "Uploading cover artwork..."
          );
        }
      );

      const uploadedTracks = [];

      for (let i = 0; i < tracks.length; i++) {
        artistSetProgress(
          uploadedBytes,
          totalBytes,
          `Uploading track ${i + 1} of ${tracks.length}...`
        );

        const uploadId = await artistUploadFile(
          tracks[i].file,
          "audio",
          (bytes) => {
            uploadedBytes += bytes;
            artistSetProgress(
              uploadedBytes,
              totalBytes,
              `Uploading track ${i + 1} of ${tracks.length}...`
            );
          }
        );

        uploadedTracks.push({
          title: tracks[i].title,
          uploadId
        });
      }

      artistSetProgress(totalBytes, totalBytes, "Submitting release...");

      const result = await apiRequest("/artist/releases", {
        method: "POST",
        body: JSON.stringify({
          title,
          type,
          genre,
          description,
          priceCents: Math.round(price * 100),
          artworkUploadId,
          tracks: uploadedTracks
        })
      });

      artistReleaseForm.reset();
      artistTrackRows.replaceChildren();
      artistAddTrackRow();
      artistUpdateTrackRows();

      artistSetMessage(
        result.message || "Your release has been submitted for verification."
      );

      artistSetProgress(totalBytes, totalBytes, "Upload complete.");

      await artistLoadDashboard();

    } catch (error) {
      artistSetMessage(error.message || "Release submission failed.", true);
      console.error("FOGGY release submission:", error);
    } finally {
      submitButton.disabled = false;
    }
  });
}

document.getElementById("artistWalletRefresh")?.addEventListener("click", artistLoadWallet);
