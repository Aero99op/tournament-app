// VORTEX ESPORTS OS — CLIENT RUNTIME (CSP-STRICT, SERVER-VALIDATED RBAC)
(function initSecurityNotice() {
  if (typeof window === "undefined") return;
  try {
    console.info(
      "%cVORTEX ESPORTS OS — MOBILE OTP & SERVER RBAC ACTIVE\n" +
      "%cAll tournament mutations, OTP challenges, and sessions are validated server-side via signed HttpOnly cookies.",
      "color:#22d3ee; font-size:13px; font-weight:bold;",
      "color:#94a3b8; font-size:11px;"
    );
  } catch (e) {}
})();

let currentView = "view-landing";
let currentWsTab = "panel-ws-overview";
let activeTourneyId = null;
let activeMatchIdx = 0;
let editingTeamName = "";
let tempTeamScores = [];

let currentUser = {
  id: null,
  phone: "",
  maskedPhone: "",
  name: "Guest",
  uid: "",
  preferredGame: "Free Fire MAX",
  role: "guest",
  loggedIn: false
};

let authStep = "phone"; // 'phone' | 'otp' | 'profile'
let otpPendingPhone = "";
let otpResendCooldown = 0;
let otpResendTimer = null;

let activeArenaFilter = "all";
let activeArenaSearch = "";

let tournamentsDb = [];
let currentActiveRegTrCode = "";
let isCloudSyncLive = false;
let isInitialCloudLoading = true;
let backgroundPollTimer = null;

function isOrganizer() {
  return Boolean(currentUser && currentUser.loggedIn && currentUser.role === "organizer");
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function sanitizeHttpUrl(url) {
  if (!url || typeof url !== "string") return "";
  const trimmed = url.trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return "";
}

function compressImageToDataUrl(file, maxDim = 800, quality = 0.65) {
  return new Promise((resolve) => {
    try {
      const reader = new FileReader();
      reader.onerror = () => resolve("");
      reader.onload = (e) => {
        const rawUrl = e.target?.result;
        if (!rawUrl || typeof rawUrl !== "string") return resolve("");
        const img = new Image();
        img.onerror = () => resolve("");
        img.onload = () => {
          let w = img.width;
          let h = img.height;
          if (w > maxDim || h > maxDim) {
            if (w >= h) {
              h = Math.round((h * maxDim) / w);
              w = maxDim;
            } else {
              w = Math.round((w * maxDim) / h);
              h = maxDim;
            }
          }
          const canvas = document.createElement("canvas");
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext("2d");
          if (!ctx) return resolve(rawUrl.slice(0, 200000));
          ctx.drawImage(img, 0, 0, w, h);
          resolve(canvas.toDataURL("image/jpeg", quality));
        };
        img.src = rawUrl;
      };
      reader.readAsDataURL(file);
    } catch (err) {
      resolve("");
    }
  });
}

function updateSyncStatus(status, text) {
  const el = document.getElementById("db-sync-status");
  if (el) {
    el.className = "db-sync-badge " + status;
    const labelEl = el.querySelector(".sync-label");
    if (labelEl) {
      labelEl.textContent = text;
    } else {
      el.textContent = text;
    }
  }
}

function setRoleBadgeElement(el, role) {
  if (!el) return;
  if (role === "organizer") {
    el.className = "user-role-pill organizer";
    el.textContent = "ORGANIZER";
  } else if (role === "player") {
    el.className = "user-role-pill player";
    el.textContent = "PLAYER";
  } else {
    el.className = "user-role-pill guest";
    el.textContent = "GUEST";
  }
}

function updateHeaderAuthUI() {
  const profileBadge = document.getElementById("user-profile-badge");
  const guestBadge = document.getElementById("header-guest-status");
  const loginBtn = document.getElementById("btn-open-auth");
  const displayName = document.getElementById("display-user-name");
  const displayInitial = document.getElementById("display-user-initial");
  const displayStatusLine = document.getElementById("display-user-status-line");
  const headerRoleBadge = document.getElementById("display-user-role-badge");

  const mobUserName = document.getElementById("mob-user-name");
  const mobUserSub = document.getElementById("mob-user-status-sub");
  const mobRoleBadge = document.getElementById("mob-user-role-badge");
  const bnavAccLabel = document.getElementById("bnav-account-label");

  const loggedIn = Boolean(currentUser && currentUser.loggedIn);
  const org = isOrganizer();
  const roleKey = loggedIn ? (org ? "organizer" : "player") : "guest";

  if (loggedIn) {
    if (profileBadge) profileBadge.style.display = "flex";
    if (guestBadge) guestBadge.style.display = "none";
    if (loginBtn) loginBtn.style.display = "none";

    if (displayName) displayName.textContent = currentUser.name || "Member";
    if (displayInitial) displayInitial.textContent = (currentUser.name || "V").charAt(0).toUpperCase();
    if (displayStatusLine) displayStatusLine.textContent = currentUser.maskedPhone || "Verified Mobile";
    setRoleBadgeElement(headerRoleBadge, roleKey);

    if (mobUserName) mobUserName.textContent = currentUser.name || "Member";
    if (mobUserSub) mobUserSub.textContent = (currentUser.maskedPhone || "Verified Mobile") + (org ? " • Full Organizer Access" : " • Competitor Access");
    setRoleBadgeElement(mobRoleBadge, roleKey);
    if (bnavAccLabel) bnavAccLabel.textContent = org ? "Organizer" : "Player";
  } else {
    if (profileBadge) profileBadge.style.display = "none";
    if (guestBadge) guestBadge.style.display = "inline-flex";
    if (loginBtn) loginBtn.style.display = "inline-flex";

    if (mobUserName) mobUserName.textContent = "Guest Visitor";
    if (mobUserSub) mobUserSub.textContent = "Sign in with Mobile OTP to participate or host";
    setRoleBadgeElement(mobRoleBadge, "guest");
    if (bnavAccLabel) bnavAccLabel.textContent = "Sign In";
  }

  // Strict UI Role Isolation: Players NEVER see Organizer creation controls
  const hideCreateControls = loggedIn && !org;
  ["nav-create", "mob-nav-create", "bnav-create", "btn-manage-to-create"].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.style.display = hideCreateControls ? "none" : "";
  });

  const filterMinePill = document.getElementById("filter-pill-mine");
  if (filterMinePill) {
    filterMinePill.style.display = org ? "inline-flex" : "none";
    if (!org && activeArenaFilter === "mine") {
      activeArenaFilter = "all";
      document.querySelectorAll("#arena-filter-pills .filter-pill").forEach(p => {
        const filterVal = p.getAttribute("data-arena-filter") || p.getAttribute("data-filter");
        const isAll = filterVal === "all";
        p.classList.toggle("active", isAll);
        p.setAttribute("aria-pressed", isAll ? "true" : "false");
      });
    }
  }

  const heroPrimaryTitle = document.getElementById("hero-primary-title");
  const heroPrimarySub = document.getElementById("hero-primary-sub");
  if (heroPrimaryTitle && heroPrimarySub) {
    if (loggedIn && !org) {
      heroPrimaryTitle.textContent = "MY ACCOUNT & PASS";
      heroPrimarySub.textContent = "View Player status, UID & registered squads";
    } else if (org) {
      heroPrimaryTitle.textContent = "CREATE TOURNAMENT";
      heroPrimarySub.textContent = "Launch brackets, pools & custom scoring";
    } else {
      heroPrimaryTitle.textContent = "SIGN IN / HOST ARENA";
      heroPrimarySub.textContent = "Mobile OTP access for Organizers & Players";
    }
  }

  // Update view-create organizer guard
  const guardEl = document.getElementById("create-organizer-guard");
  const formContainerEl = document.getElementById("create-form-container");
  if (guardEl && formContainerEl) {
    if (org) {
      guardEl.style.display = "none";
      formContainerEl.style.display = "block";
    } else {
      guardEl.style.display = "block";
      formContainerEl.style.display = "none";
    }
  }
}

function setAuthModalStep(step, maskedPhone = "") {
  authStep = step;
  const stepPhone = document.getElementById("auth-step-phone");
  const stepOtp = document.getElementById("auth-step-otp");
  const stepProfile = document.getElementById("auth-step-profile");
  const dot1 = document.getElementById("otp-step-dot-1");
  const dot2 = document.getElementById("otp-step-dot-2");
  const dot3 = document.getElementById("otp-step-dot-3");
  const titleEl = document.getElementById("auth-modal-title");
  const subEl = document.getElementById("auth-modal-subtitle");
  const submitBtn = document.getElementById("btn-submit-auth");
  const errBox = document.getElementById("auth-error-msg");
  const succBox = document.getElementById("auth-success-msg");

  if (errBox) errBox.style.display = "none";
  if (succBox) succBox.style.display = "none";

  if (stepPhone) stepPhone.style.display = step === "phone" ? "block" : "none";
  if (stepOtp) stepOtp.style.display = step === "otp" ? "block" : "none";
  if (stepProfile) stepProfile.style.display = step === "profile" ? "block" : "none";

  if (dot1 && dot2 && dot3) {
    dot1.className = "otp-step " + (step === "phone" ? "active" : "done");
    dot2.className = "otp-step " + (step === "otp" ? "active" : (step === "profile" ? "done" : ""));
    dot3.className = "otp-step " + (step === "profile" ? "active" : "");
  }

  if (maskedPhone) {
    const maskedEl = document.getElementById("auth-masked-phone");
    const profPhoneEl = document.getElementById("auth-profile-phone");
    if (maskedEl) maskedEl.textContent = maskedPhone;
    if (profPhoneEl) profPhoneEl.textContent = maskedPhone;
  }

  if (step === "phone") {
    if (titleEl) titleEl.textContent = "MOBILE OTP SIGN IN";
    if (subEl) subEl.textContent = "Passwordless 6-digit SMS verification";
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = "SEND OTP →";
    }
    const devBanner = document.getElementById("auth-dev-otp-banner");
    if (devBanner) devBanner.style.display = "none";
  } else if (step === "otp") {
    if (titleEl) titleEl.textContent = "ENTER VERIFICATION CODE";
    if (subEl) subEl.textContent = "Expires in 5 minutes • Single-use code";
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = "VERIFY OTP →";
    }
    setTimeout(() => document.getElementById("auth-otp-input")?.focus(), 50);
  } else if (step === "profile") {
    if (titleEl) titleEl.textContent = "COMPLETE YOUR PROFILE";
    if (subEl) subEl.textContent = "Choose Organizer or Player access (permanent)";
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = "FINISH SETUP →";
    }
    setTimeout(() => document.getElementById("profile-display-name")?.focus(), 50);
  }
}

function openAuthModal(step = "phone", maskedPhone = "") {
  const modal = document.getElementById("modal-auth");
  setAuthModalStep(step, maskedPhone);
  if (modal) modal.classList.add("show");
}
window.vortexOpenAuthModal = openAuthModal;

function openAccountProfileModal() {
  if (!currentUser || !currentUser.loggedIn) {
    openAuthModal("phone");
    return;
  }
  const phoneEl = document.getElementById("acc-masked-phone");
  const roleBadge = document.getElementById("acc-role-badge");
  const nameIn = document.getElementById("acc-edit-name");
  const uidIn = document.getElementById("acc-edit-uid");
  const gameSel = document.getElementById("acc-edit-game");
  const noteEl = document.getElementById("acc-role-permissions-note");

  if (phoneEl) phoneEl.textContent = currentUser.maskedPhone || currentUser.phone || "Verified Mobile";
  setRoleBadgeElement(roleBadge, isOrganizer() ? "organizer" : "player");
  if (nameIn) nameIn.value = currentUser.name || "";
  if (uidIn) uidIn.value = currentUser.uid || "";
  if (gameSel && currentUser.preferredGame) gameSel.value = currentUser.preferredGame;
  if (noteEl) {
    noteEl.textContent = isOrganizer()
      ? "Organizer account: Full access to create tournaments, manage pools, verify payments, and publish scores."
      : "Player account: Verified to register squads, update your own roster before deadline, and view approved room IDs. Cannot edit organizer settings.";
  }

  document.getElementById("modal-account-profile")?.classList.add("show");
}

function setUserFromProfile(profile) {
  if (!profile || !profile.id) return;
  currentUser = {
    id: String(profile.id),
    phone: String(profile.phone || ""),
    maskedPhone: String(profile.maskedPhone || profile.phone || ""),
    name: String(profile.display_name || "Member"),
    uid: String(profile.gamer_uid || ""),
    preferredGame: String(profile.preferred_game || "Free Fire MAX"),
    role: profile.role === "organizer" ? "organizer" : "player",
    loggedIn: true
  };
  saveStateToStorage(false);
  updateHeaderAuthUI();
}

function clearUserSessionLocal() {
  currentUser = {
    id: null,
    phone: "",
    maskedPhone: "",
    name: "Guest",
    uid: "",
    preferredGame: "Free Fire MAX",
    role: "guest",
    loggedIn: false
  };
  saveStateToStorage(false);
  updateHeaderAuthUI();
}

async function initCloudPlatform() {
  updateSyncStatus("connecting", "SYNCING");
  try {
    const meRes = await fetch("/api/auth/me", { credentials: "include" });
    if (meRes.ok) {
      const meData = await meRes.json().catch(() => ({}));
      if (meData.authenticated && meData.user) {
        setUserFromProfile(meData.user);
      } else {
        clearUserSessionLocal();
        if (meData.needsProfile) {
          openAuthModal("profile", meData.maskedPhone || "");
        }
      }
    }
  } catch (e) {
    console.warn("Session check notice:", e.message);
  }

  await fetchTournamentsFromSupabase();

  if (backgroundPollTimer) clearInterval(backgroundPollTimer);
  backgroundPollTimer = setInterval(() => {
    if (typeof document !== "undefined" && !document.hidden) {
      fetchTournamentsFromSupabase(true);
    }
  }, 30000);
}

function parseSupabaseRow(row) {
  const pts = row.placement_points || {};
  const meta = pts._meta || {};
  return {
    id: row.id,
    _clientUid: meta.clientUid || null,
    _localOwnerId: meta.userId || null,
    title: row.title || "VORTEX TOURNAMENT",
    game: row.game || "Free Fire MAX",
    format: row.format || "SQUAD (BR)",
    maps: row.maps || "Bermuda",
    slots: Number(row.slots) || 12,
    prize: row.prize || "₹10,000",
    status: row.status || "LIVE",
    statusClass: row.status_class || row.statusClass || "live",
    killMultiplier: row.kill_multiplier !== undefined ? row.kill_multiplier : (row.killMultiplier || 1),
    placementPoints: pts,
    whatsappLink: row.whatsapp_link || meta.whatsappLink || "",
    discordLink: row.discord_link || meta.discordLink || "",
    registrationDeadline: row.registration_deadline || meta.registrationDeadline || "",
    entryType: row.entry_type || meta.entryType || "FREE",
    entryFee: row.entry_fee !== undefined ? row.entry_fee : (meta.entryFee || 0),
    upiId: row.upi_id || meta.upiId || "",
    upiName: row.upi_name || meta.upiName || "Tournament Organizer",
    pools: Array.isArray(row.pools) ? row.pools : (Array.isArray(meta.pools) ? meta.pools : []),
    verifiedAlerts: Array.isArray(row.verifiedAlerts) ? row.verifiedAlerts : (Array.isArray(meta.verifiedAlerts) ? meta.verifiedAlerts : []),
    user_id: row.user_id || meta.userId || null,
    creatorName: row.creator_name || meta.creatorName || "Organizer",
    teams: Array.isArray(row.teams) ? row.teams : [],
    matches: Array.isArray(row.matches) ? row.matches : [],
    checkpoints: Array.isArray(row.checkpoints) ? row.checkpoints : []
  };
}

function buildSupabasePayload(tourney) {
  const points = Object.assign({}, tourney.placementPoints || { "1":12,"2":9,"3":8,"4":7,"5":6,"6":5,"7":4,"8":3,"9":2,"10":1,"11":0,"12":0 });
  const existingMeta = points._meta || {};
  points._meta = {
    entryType: tourney.entryType || "FREE",
    entryFee: Number(tourney.entryFee) || 0,
    upiId: tourney.upiId || "",
    upiName: tourney.upiName || "Tournament Organizer",
    pools: Array.isArray(tourney.pools) ? tourney.pools : [],
    whatsappLink: tourney.whatsappLink || "",
    discordLink: tourney.discordLink || "",
    registrationDeadline: tourney.registrationDeadline || "",
    creatorName: tourney.creatorName || currentUser.name || "Organizer",
    userId: tourney.user_id || tourney._localOwnerId || null,
    clientUid: tourney._clientUid || existingMeta.clientUid || null,
    verifiedAlerts: Array.isArray(tourney.verifiedAlerts) ? tourney.verifiedAlerts : (Array.isArray(existingMeta.verifiedAlerts) ? existingMeta.verifiedAlerts : [])
  };

  return {
    title: tourney.title,
    game: tourney.game,
    format: tourney.format,
    maps: tourney.maps,
    slots: Number(tourney.slots) || 12,
    prize: tourney.prize || "₹10,000",
    status: tourney.status || "LIVE",
    status_class: tourney.statusClass || "live",
    kill_multiplier: tourney.killMultiplier !== undefined ? tourney.killMultiplier : 1,
    placement_points: points,
    teams: Array.isArray(tourney.teams) ? tourney.teams : [],
    matches: Array.isArray(tourney.matches) ? tourney.matches : [],
    checkpoints: Array.isArray(tourney.checkpoints) ? tourney.checkpoints : []
  };
}

async function fetchTournamentsFromSupabase(silent = false) {
  try {
    const apiRes = await fetch("/api/tournaments", {
      credentials: "include",
      headers: {
        "X-Squad-Tokens": JSON.stringify(getSquadTokensMap())
      }
    });

    if (!apiRes.ok) {
      if (!silent) updateSyncStatus("offline", "LOCAL CACHE");
      return;
    }

    const payload = await apiRes.json();
    if (Array.isArray(payload.tournaments)) {
      tournamentsDb = payload.tournaments.map(row => parseSupabaseRow(row));
      isInitialCloudLoading = false;
      saveStateToStorage(false);
      renderLandingFeatured();
      renderManageList();
      if (currentView === "view-workspace") {
        if (!tournamentsDb.some(t => String(t.id) === String(activeTourneyId))) {
          switchView("view-landing");
        } else {
          openWorkspaceWithId(activeTourneyId, true);
        }
      }
      if (!silent) handleUrlRouting();
      isCloudSyncLive = true;
      updateSyncStatus("online", "CLOUD LIVE");
    }
  } catch (err) {
    if (!silent) {
      console.warn("Cloud sync error:", err);
      updateSyncStatus("offline", "OFFLINE");
    }
  } finally {
    if (isInitialCloudLoading) {
      isInitialCloudLoading = false;
      renderLandingFeatured();
      renderManageList();
    }
  }
}

async function syncTourneyToSupabase(tourney) {
  if (!tourney || !isTourneyOwner(tourney)) return;
  try {
    const payload = buildSupabasePayload(tourney);
    const res = await fetch(`/api/tournaments?id=${encodeURIComponent(String(tourney.id))}`, {
      method: "PATCH",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      console.warn("Cloud update notice:", errData.error || res.status);
    }
  } catch (e) {
    console.warn("Cloud background sync notice:", e);
  }
}

async function insertNewTourneyToSupabase(newTourney) {
  try {
    const payload = buildSupabasePayload(newTourney);
    const res = await fetch("/api/tournaments", {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showToast("Error creating tournament: " + (data.error || res.status));
      return null;
    }

    if (data.tournament) {
      const created = parseSupabaseRow(data.tournament);
      const localIdx = tournamentsDb.findIndex(t => t._clientUid && t._clientUid === newTourney._clientUid);
      if (localIdx !== -1) {
        tournamentsDb[localIdx] = created;
      } else {
        tournamentsDb.unshift(created);
      }
      saveStateToStorage(false);
      renderLandingFeatured();
      renderManageList();
      return created.id;
    }
  } catch (e) {
    console.warn("Create tournament API exception:", e);
  }
  return null;
}

function saveStateToStorage(shouldSyncCloud = true) {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem("vortex_tournaments", JSON.stringify(tournamentsDb));
      localStorage.setItem("vortex_user", JSON.stringify(currentUser));
    }
  } catch (e) {
    console.warn("Storage save error:", e);
  }
  if (shouldSyncCloud) {
    const activeT = getActiveTourney();
    if (activeT) {
      syncTourneyToSupabase(activeT);
    }
  }
}

function loadStateFromStorage() {
  try {
    if (typeof localStorage !== "undefined") {
      const saved = localStorage.getItem("vortex_tournaments");
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) {
          tournamentsDb = parsed;
        }
      }
    }
  } catch (e) {
    console.warn("Storage load error:", e);
  }
  updateHeaderAuthUI();
}

let toastTimer = null;
let toastHideTimer = null;

function dismissToast(immediate = false) {
  const container = document.getElementById("toast-container");
  if (!container) return;
  if (toastTimer) {
    clearTimeout(toastTimer);
    toastTimer = null;
  }
  if (toastHideTimer) {
    clearTimeout(toastHideTimer);
    toastHideTimer = null;
  }
  if (immediate) {
    container.style.display = "none";
    container.innerHTML = "";
    return;
  }
  const currentItem = container.querySelector(".toast-item");
  if (currentItem) {
    currentItem.classList.add("is-leaving");
    toastHideTimer = setTimeout(() => {
      container.style.display = "none";
      container.innerHTML = "";
    }, 180);
  } else {
    container.style.display = "none";
    container.innerHTML = "";
  }
}

function showToast(message, type) {
  const container = document.getElementById("toast-container");
  if (!container) return;
  const msgText = String(message ?? "");

  let resolvedType = "info";
  if (type === "success" || type === "error" || type === "info") {
    resolvedType = type;
  } else if (type === undefined || type === null || type === "") {
    if (/(\berror\b|\bfailed\b|\bfailure\b|\bdenied\b|\brejected\b|\binvalid\b|\bnot found\b|\bduplicate\b|\bcannot\b|\bcould not\b|\bunable\b|\bmust be\b|(?:registration|roster)[^.!?\n]*closed|⛔|⚠️|❌)/i.test(msgText)) {
      resolvedType = "error";
    }
  }

  if (toastTimer) {
    clearTimeout(toastTimer);
    toastTimer = null;
  }
  if (toastHideTimer) {
    clearTimeout(toastHideTimer);
    toastHideTimer = null;
  }

  container.innerHTML = "";
  const item = document.createElement("div");
  item.className = "toast-item is-" + resolvedType;
  item.setAttribute("role", resolvedType === "error" ? "alert" : "status");

  const msgSpan = document.createElement("span");
  msgSpan.className = "toast-msg";
  msgSpan.textContent = msgText;
  item.appendChild(msgSpan);

  const dismissBtn = document.createElement("button");
  dismissBtn.type = "button";
  dismissBtn.className = "toast-dismiss-btn";
  dismissBtn.setAttribute("aria-label", "Dismiss notification");
  dismissBtn.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`;
  dismissBtn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    dismissToast(true);
  });
  item.appendChild(dismissBtn);

  container.appendChild(item);
  container.style.display = "block";
  toastTimer = setTimeout(() => dismissToast(false), resolvedType === "error" ? 4500 : 3200);
}

function getActiveTourney() {
  if (!tournamentsDb || tournamentsDb.length === 0) return null;
  if (activeTourneyId !== null && activeTourneyId !== undefined) {
    for (const t of tournamentsDb) {
      if (String(t.id) === String(activeTourneyId)) {
        return t;
      }
    }
  }
  return tournamentsDb[0];
}

function closeMobileDrawer(restoreFocus = false) {
  const drawer = document.getElementById("mobile-nav-drawer");
  const toggleBtn = document.getElementById("btn-mobile-menu-toggle");
  const wasOpen = Boolean(drawer && drawer.classList.contains("show"));
  if (drawer) drawer.classList.remove("show");
  if (toggleBtn) {
    toggleBtn.classList.remove("open");
    toggleBtn.setAttribute("aria-expanded", "false");
    if (restoreFocus && wasOpen) {
      toggleBtn.focus();
    }
  }
  return wasOpen;
}

function switchView(targetId) {
  currentView = targetId;
  const views = ["view-landing", "view-create", "view-manage", "view-workspace"];
  views.forEach(v => {
    const el = document.getElementById(v);
    if (el) {
      el.style.display = 'none';
      el.classList.remove('active');
    }
  });

  // Reset active & aria-current across Desktop Nav, Mobile Drawer, and Mobile Bottom Nav
  [
    "nav-landing", "nav-create", "nav-manage",
    "mob-nav-landing", "mob-nav-create", "mob-nav-manage",
    "bnav-home", "bnav-create", "bnav-manage", "bnav-account"
  ].forEach(id => {
    const el = document.getElementById(id);
    if (el) {
      el.classList.remove('active');
      el.removeAttribute('aria-current');
    }
  });

  const activeView = document.getElementById(targetId);
  if (activeView) {
    activeView.style.display = 'block';
    activeView.classList.add('active');
  }

  const activateNavIds = (ids) => {
    ids.forEach(id => {
      const el = document.getElementById(id);
      if (el) {
        el.classList.add('active');
        el.setAttribute('aria-current', 'page');
      }
    });
  };

  if (targetId === "view-landing") {
    activateNavIds(["nav-landing", "mob-nav-landing", "bnav-home"]);
    if (typeof window._vortexResumeHeroPhysics === "function") {
      window._vortexResumeHeroPhysics();
    }
  } else if (targetId === "view-create") {
    activateNavIds(["nav-create", "mob-nav-create", "bnav-create"]);
    renderCreateTourneySquads();
  } else if (targetId === "view-manage") {
    activateNavIds(["nav-manage", "mob-nav-manage", "bnav-manage"]);
  } else if (targetId === "view-workspace") {
    activateNavIds(["bnav-manage"]);
  }

  // Close mobile drawer on view switch
  closeMobileDrawer(false);

  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function initMobileNavigation() {
  const toggleBtn = document.getElementById("btn-mobile-menu-toggle");
  const drawer = document.getElementById("mobile-nav-drawer");

  if (toggleBtn && drawer) {
    toggleBtn.setAttribute('aria-expanded', drawer.classList.contains('show') ? 'true' : 'false');
    toggleBtn.addEventListener('click', () => {
      const isOpen = drawer.classList.toggle('show');
      toggleBtn.classList.toggle('open', isOpen);
      toggleBtn.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
    });
  }

  document.getElementById("mob-nav-landing")?.addEventListener('click', () => switchView("view-landing"));
  document.getElementById("mob-nav-create")?.addEventListener('click', () => window.vortexNavigateCreate());
  document.getElementById("mob-nav-manage")?.addEventListener('click', () => switchView("view-manage"));

  document.getElementById("bnav-home")?.addEventListener('click', () => switchView("view-landing"));
  document.getElementById("bnav-create")?.addEventListener('click', () => window.vortexNavigateCreate());
  document.getElementById("bnav-manage")?.addEventListener('click', () => switchView("view-manage"));
  document.getElementById("bnav-account")?.addEventListener('click', () => {
    if (currentUser && currentUser.loggedIn) {
      openAccountProfileModal();
    } else {
      openAuthModal("phone");
    }
  });
}

function switchWsTab(panelId) {
  currentWsTab = panelId;
  const panels = ["panel-ws-overview", "panel-ws-payments", "panel-ws-pools", "panel-ws-teams", "panel-ws-matches", "panel-ws-match-standings", "panel-ws-overall-standings", "panel-ws-points-rules", "panel-ws-exports"];
  const tabs = ["ws-tab-overview", "ws-tab-payments", "ws-tab-pools", "ws-tab-teams", "ws-tab-matches", "ws-tab-match-standings", "ws-tab-overall-standings", "ws-tab-points-rules", "ws-tab-exports"];

  panels.forEach(p => {
    const el = document.getElementById(p);
    if (el) {
      el.style.display = 'none';
      el.classList.remove('active');
    }
  });
  tabs.forEach(t => {
    const el = document.getElementById(t);
    if (el) el.classList.remove('active');
  });

  const activePanel = document.getElementById(panelId);
  if (activePanel) {
    activePanel.style.display = 'block';
    activePanel.classList.add('active');
  }
  const tabId = panelId.replace("panel-", "");
  const activeTab = document.getElementById(tabId);
  if (activeTab) activeTab.classList.add('active');

  if (panelId === "panel-ws-payments") {
    renderWorkspacePayments();
  }
  if (panelId === "panel-ws-pools") {
    renderWorkspacePools();
  }
  if (panelId === "panel-ws-exports") {
    renderExportsStudio();
  }
}

function isTourneyOwner(tourney) {
  if (!tourney || !isOrganizer()) return false;
  const ownerId = tourney.user_id || tourney._localOwnerId || null;
  if (!ownerId) return false;
  return String(currentUser.id) === String(ownerId);
}

function isDeadlinePassed(tourney) {
  if (!tourney || !tourney.registrationDeadline) return false;
  try {
    const deadline = new Date(tourney.registrationDeadline);
    return !isNaN(deadline.getTime()) && deadline.getTime() < Date.now();
  } catch (e) {
    return false;
  }
}

function formatDeadlineText(tourney) {
  if (!tourney || !tourney.registrationDeadline) return "Open";
  try {
    const deadline = new Date(tourney.registrationDeadline);
    if (isNaN(deadline.getTime())) return tourney.registrationDeadline;
    return deadline.toLocaleString('en-IN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  } catch (e) {
    return tourney.registrationDeadline;
  }
}

function getUserRegisteredSquads() {
  try {
    const raw = localStorage.getItem("vortex_registered_squads");
    return raw ? JSON.parse(raw) : [];
  } catch (e) {
    return [];
  }
}

function getSquadTokensMap() {
  const map = {};
  for (const r of getUserRegisteredSquads()) {
    if (r && r.tourneyId && r.editToken) {
      map[String(r.tourneyId)] = r.editToken;
    }
  }
  return map;
}

function saveUserRegisteredSquad(regInfo) {
  try {
    const existing = getUserRegisteredSquads().find(r => String(r.tourneyId) === String(regInfo.tourneyId));
    const merged = Object.assign({}, existing || {}, regInfo);
    const all = getUserRegisteredSquads().filter(r => String(r.tourneyId) !== String(regInfo.tourneyId));
    all.push(merged);
    localStorage.setItem("vortex_registered_squads", JSON.stringify(all));
  } catch (e) {}
}

function getUserRegisteredSquadForTourney(tourney) {
  if (!tourney || !Array.isArray(tourney.teams)) return null;

  const localList = getUserRegisteredSquads();
  const foundLocal = localList.find(r => String(r.tourneyId) === String(tourney.id));
  if (foundLocal) {
    const tIdx = tourney.teams.findIndex(t => t.name === foundLocal.squadName || (t.captain && foundLocal.leaderUID && t.captain.includes(foundLocal.leaderUID)));
    if (tIdx !== -1) {
      return { teamIdx: tIdx, squad: tourney.teams[tIdx] };
    }
  }

  if (currentUser && currentUser.loggedIn) {
    const userId = currentUser.id;
    const userUID = currentUser.uid;
    const userPhone = currentUser.phone;

    const tIdx = tourney.teams.findIndex(t => {
      const isUser = userId && t.registeredByUserId && String(t.registeredByUserId) === String(userId);
      const isCaptain = t.captain && (userUID && t.captain.includes(userUID));
      const hasPlayer = Array.isArray(t.players) && t.players.some(p => (userUID && p.uid === userUID) || (p.name && p.name === currentUser.name));
      const isPhone = userPhone && t.whatsapp === userPhone;
      return isUser || isCaptain || hasPlayer || isPhone;
    });

    if (tIdx !== -1) {
      return { teamIdx: tIdx, squad: tourney.teams[tIdx] };
    }
  }

  return null;
}

function generateShareUrl(tourneyId, action = 'register') {
  const base = window.location.origin + window.location.pathname;
  return `${base}?tourney=${tourneyId}&action=${action}`;
}

function openShareTourneyModal(tourneyId) {
  const tourney = tournamentsDb.find(t => String(t.id) === String(tourneyId)) || getActiveTourney();
  if (!tourney) return;

  const shareUrl = generateShareUrl(tourney.id, 'register');
  const inputEl = document.getElementById("share-link-input");
  if (inputEl) inputEl.value = shareUrl;

  const waBtn = document.getElementById("share-btn-wa");
  if (waBtn) {
    const text = `Register your squad for *${tourney.title}* (${tourney.game} • Prize: ${tourney.prize}): ${shareUrl}`;
    waBtn.href = `https://api.whatsapp.com/send?text=${encodeURIComponent(text)}`;
  }

  const nativeBtn = document.getElementById("btn-native-share");
  if (nativeBtn) {
    if (navigator.share) {
      nativeBtn.style.display = "block";
      nativeBtn.onclick = async () => {
        try {
          await navigator.share({
            title: tourney.title,
            text: `Register your squad for ${tourney.title} (Prize: ${tourney.prize})`,
            url: shareUrl
          });
        } catch (err) {}
      };
    } else {
      nativeBtn.style.display = "none";
    }
  }

  document.getElementById("modal-share-tourney")?.classList.add('show');
}
window.vortexShareTourney = openShareTourneyModal;

let pendingDeleteTourneyId = null;

function openDeleteTourneyModal(tourneyId) {
  if (!currentUser || !currentUser.loggedIn) {
    showToast("Please sign in with Mobile OTP first.");
    openAuthModal("phone");
    return;
  }
  const tourney = tournamentsDb.find(t => String(t.id) === String(tourneyId));
  if (!tourney) return;

  if (!isTourneyOwner(tourney)) {
    showToast("Permission denied: Only the organizing owner can delete this tournament.");
    return;
  }

  pendingDeleteTourneyId = tourney.id;
  const nameEl = document.getElementById("del-modal-tourney-name");
  if (nameEl) nameEl.textContent = tourney.title;
  document.getElementById("modal-delete-confirm")?.classList.add('show');
}

async function confirmDeleteTourney() {
  if (!pendingDeleteTourneyId) return;
  const tIdx = tournamentsDb.findIndex(t => String(t.id) === String(pendingDeleteTourneyId));
  if (tIdx === -1) return;

  const tourney = tournamentsDb[tIdx];
  if (!isTourneyOwner(tourney)) {
    showToast("Permission denied: Only the tournament owner can delete this tournament.");
    return;
  }

  const tourneyTitle = tourney.title;
  const deletedId = pendingDeleteTourneyId;

  try {
    const delRes = await fetch(`/api/tournaments?id=${encodeURIComponent(String(deletedId))}`, {
      method: "DELETE",
      credentials: "include"
    });
    if (!delRes.ok) {
      const errData = await delRes.json().catch(() => ({}));
      showToast("Delete rejected: " + (errData.error || delRes.status), "error");
      return;
    }
  } catch (e) {
    showToast("Network error deleting tournament: " + e.message, "error");
    return;
  }

  tournamentsDb.splice(tIdx, 1);
  saveStateToStorage(false);

  document.getElementById("modal-delete-confirm")?.classList.remove('show');
  pendingDeleteTourneyId = null;

  showToast("Tournament '" + tourneyTitle + "' deleted permanently.", "success");
  renderLandingFeatured();
  renderManageList();

  if (currentView === "view-workspace") {
    switchView("view-manage");
  }
}

function openSquadRegistrationModal(tourneyId, isEdit = false, teamIdx = -1) {
  if (!currentUser || !currentUser.loggedIn) {
    showToast("Please verify your mobile number via OTP to register a squad.", "info");
    openAuthModal("phone");
    return;
  }
  const tourney = tournamentsDb.find(t => String(t.id) === String(tourneyId)) || getActiveTourney();
  if (!tourney) return;

  if (isDeadlinePassed(tourney)) {
    showToast("Registration and roster edits are closed for this tournament.", "error");
    return;
  }

  if (!isEdit && tourney.teams.length >= tourney.slots) {
    showToast("Registration Closed: All " + tourney.slots + " squad slots are full.", "error");
    return;
  }

  if (isEdit) {
    const isOwner = isTourneyOwner(tourney);
    const regSquad = getUserRegisteredSquadForTourney(tourney);
    if (!isOwner && (!regSquad || regSquad.teamIdx !== teamIdx)) {
      showToast("Permission Denied: You can only edit your own registered squad.", "error");
      return;
    }
  }

  const idInput = document.getElementById("reg-target-tourney-id");
  if (idInput) idInput.value = tourney.id;

  const isEditInput = document.getElementById("reg-is-edit-mode");
  if (isEditInput) isEditInput.value = isEdit ? "1" : "0";

  const editIdxInput = document.getElementById("reg-edit-team-idx");
  if (editIdxInput) editIdxInput.value = String(teamIdx);

  const titleSub = document.getElementById("reg-modal-tourney-title");
  const submitBtn = document.getElementById("btn-submit-registration");

  if (isEdit && teamIdx >= 0 && tourney.teams[teamIdx]) {
    const existingTeam = tourney.teams[teamIdx];
    if (titleSub) titleSub.textContent = `EDIT SQUAD ROSTER • ${existingTeam.name} (Slot #${existingTeam.slot})`;
    if (submitBtn) submitBtn.textContent = "SAVE ROSTER CHANGES";

    const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v || ""; };
    setVal("reg-squad-name", existingTeam.name);
    setVal("reg-squad-tag", existingTeam.tag);
    setVal("reg-leader-name", existingTeam.captain ? existingTeam.captain.split(" (")[0] : "");
    setVal("reg-leader-ign", existingTeam.players?.[0]?.name);
    setVal("reg-leader-uid", existingTeam.players?.[0]?.uid);
    setVal("reg-leader-whatsapp", existingTeam.whatsapp || currentUser.phone);
    setVal("reg-leader-email", existingTeam.email);
    setVal("reg-p2-ign", existingTeam.players?.[1]?.name);
    setVal("reg-p2-uid", existingTeam.players?.[1]?.uid);
    setVal("reg-p3-ign", existingTeam.players?.[2]?.name);
    setVal("reg-p3-uid", existingTeam.players?.[2]?.uid);
    setVal("reg-p4-ign", existingTeam.players?.[3]?.name);
    setVal("reg-p4-uid", existingTeam.players?.[3]?.uid);
  } else {
    if (titleSub) titleSub.textContent = tourney.title + " • Open Slots: " + (tourney.slots - tourney.teams.length);
    if (submitBtn) submitBtn.textContent = "CONFIRM SQUAD REGISTRATION";

    const fields = ["reg-squad-name", "reg-squad-tag", "reg-leader-name", "reg-leader-ign", "reg-leader-uid", "reg-leader-whatsapp", "reg-leader-email", "reg-p2-ign", "reg-p2-uid", "reg-p3-ign", "reg-p3-uid", "reg-p4-ign", "reg-p4-uid", "reg-payment-utr", "reg-payment-screenshot"];
    fields.forEach(f => {
      const el = document.getElementById(f);
      if (el) el.value = "";
    });
    // Pre-fill verified user details neatly
    const waEl = document.getElementById("reg-leader-whatsapp");
    if (waEl && currentUser.phone) waEl.value = currentUser.phone;
    const lIgnEl = document.getElementById("reg-leader-ign");
    if (lIgnEl && currentUser.name) lIgnEl.value = currentUser.name;
    const lUidEl = document.getElementById("reg-leader-uid");
    if (lUidEl && currentUser.uid) lUidEl.value = currentUser.uid;
  }

  const paySection = document.getElementById("reg-payment-section");
  const isPaidTourney = tourney.entryType === "PAID" && Number(tourney.entryFee) > 0;

  if (paySection) {
    if (isPaidTourney && !isEdit) {
      paySection.style.display = "block";
      const amtBadge = document.getElementById("reg-pay-amt-badge");
      if (amtBadge) amtBadge.textContent = "₹" + tourney.entryFee + " / SQUAD";

      const upiId = tourney.upiId || "";
      const upiName = tourney.upiName || "Tournament Organizer";
      if (!upiId) {
        showToast("Organizer has not configured a UPI ID for this paid tournament.");
      }
      currentActiveRegTrCode = "VTX" + Math.floor(100000 + Math.random() * 900000);
      const uniqueTrCode = currentActiveRegTrCode;
      const upiIntentUrl = upiId
        ? "upi://pay?pa=" + encodeURIComponent(upiId) + "&pn=" + encodeURIComponent(upiName) + "&am=" + tourney.entryFee + "&cu=INR&tr=" + encodeURIComponent(uniqueTrCode) + "&tn=" + encodeURIComponent("Vortex " + uniqueTrCode)
        : "#";
      const payLinkBtn = document.getElementById("btn-upi-intent-pay");
      if (payLinkBtn) payLinkBtn.href = upiIntentUrl;

      const qrImg = document.getElementById("reg-upi-qr-img");
      if (qrImg) {
        qrImg.src = upiId
          ? "https://api.qrserver.com/v1/create-qr-code/?size=250x250&data=" + encodeURIComponent(upiIntentUrl)
          : "";
      }

      const utrInput = document.getElementById("reg-payment-utr");
      if (utrInput) utrInput.value = "";
      const proofInput = document.getElementById("reg-payment-screenshot");
      if (proofInput) proofInput.value = "";
    } else {
      paySection.style.display = "none";
    }
  }

  document.getElementById("modal-squad-registration")?.classList.add('show');
}

async function handleSquadRegistrationSubmit() {
  const tIdVal = (document.getElementById("reg-target-tourney-id") || {}).value || activeTourneyId;
  const tourney = tournamentsDb.find(t => String(t.id) === String(tIdVal));
  if (!tourney) {
    showToast("Tournament not found. Please refresh.");
    return;
  }

  const isEditMode = (document.getElementById("reg-is-edit-mode") || {}).value === "1";
  const editIdx = Number((document.getElementById("reg-edit-team-idx") || {}).value);

  if (isDeadlinePassed(tourney)) {
    showToast("Roster modification closed: Tournament registration deadline has passed.");
    return;
  }

  if (isEditMode) {
    if (editIdx < 0 || !tourney.teams[editIdx]) {
      showToast("Invalid squad edit target.");
      return;
    }
    const isOwner = isTourneyOwner(tourney);
    const regSquad = getUserRegisteredSquadForTourney(tourney);
    if (!isOwner && (!regSquad || regSquad.teamIdx !== editIdx)) {
      showToast("Permission Denied: You cannot modify another squad's roster.");
      return;
    }
  }

  if (!isEditMode && tourney.teams.length >= tourney.slots) {
    showToast("Registration Closed: All slots have been filled.");
    return;
  }

  const squadName = (document.getElementById("reg-squad-name") || {}).value?.trim() || "";
  const squadTag = (document.getElementById("reg-squad-tag") || {}).value?.trim() || squadName.slice(0, 4).toUpperCase();
  const leaderName = (document.getElementById("reg-leader-name") || {}).value?.trim() || "";
  const leaderIGN = (document.getElementById("reg-leader-ign") || {}).value?.trim() || "";
  const leaderUID = (document.getElementById("reg-leader-uid") || {}).value?.trim() || "";
  const whatsapp = (document.getElementById("reg-leader-whatsapp") || {}).value?.trim() || "";
  const email = (document.getElementById("reg-leader-email") || {}).value?.trim() || "";

  const p2IGN = (document.getElementById("reg-p2-ign") || {}).value?.trim() || "";
  const p2UID = (document.getElementById("reg-p2-uid") || {}).value?.trim() || "";
  const p3IGN = (document.getElementById("reg-p3-ign") || {}).value?.trim() || "";
  const p3UID = (document.getElementById("reg-p3-uid") || {}).value?.trim() || "";
  const p4IGN = (document.getElementById("reg-p4-ign") || {}).value?.trim() || "";
  const p4UID = (document.getElementById("reg-p4-uid") || {}).value?.trim() || "";

  if (!squadName || !leaderName || !leaderIGN || !leaderUID || !whatsapp) {
    showToast("Please fill in Squad Name, Captain Name, Captain IGN, Captain UID, and Contact Number.", "error");
    return;
  }

  const isSolo = String(tourney.format || "").toUpperCase().includes("SOLO");
  if (!isSolo && (!p2IGN || !p2UID)) {
    showToast("Please enter Player 2 IGN and Player 2 UID.", "error");
    return;
  }

  if (!currentUser || !currentUser.loggedIn) {
    showToast("Please sign in with Mobile OTP to register your squad.", "info");
    openAuthModal("phone");
    return;
  }

  const isPaidTourney = tourney.entryType === "PAID" && Number(tourney.entryFee) > 0;
  let paymentUtr = "";
  let paymentProof = "";

  if (isPaidTourney && !isEditMode) {
    paymentUtr = (document.getElementById("reg-payment-utr") || {}).value?.trim() || "";
    if (!/^[0-9]{12}$/.test(paymentUtr)) {
      showToast("Please enter a valid 12-digit numeric UPI UTR number.", "error");
      return;
    }

    const isDuplicateUtr = tournamentsDb.some(t => t.teams?.some(tm => tm.utr && String(tm.utr).trim() === paymentUtr));
    if (isDuplicateUtr) {
      showToast("Duplicate UTR: This Transaction ID has already been submitted.", "error");
      return;
    }

    const proofFile = document.getElementById("reg-payment-screenshot")?.files?.[0];
    if (proofFile) {
      paymentProof = await compressImageToDataUrl(proofFile, 800, 0.65);
    }
  }

  const playersList = [
    { name: leaderIGN, uid: leaderUID, role: "IGL (Captain)" }
  ];
  if (p2IGN) playersList.push({ name: p2IGN, uid: p2UID || "N/A", role: "Entry Fragger / Rusher" });
  if (p3IGN) playersList.push({ name: p3IGN, uid: p3UID || "N/A", role: "Support / Sniper" });
  if (p4IGN) playersList.push({ name: p4IGN, uid: p4UID || "N/A", role: "Support / Substitute" });

  const existingLocalSquad = getUserRegisteredSquads().find(r => String(r.tourneyId) === String(tourney.id));
  const payloadBody = {
    tourneyId: tourney.id,
    mode: isEditMode ? "edit" : "register",
    teamIdx: isEditMode ? editIdx : -1,
    editToken: existingLocalSquad?.editToken || "",
    squadName,
    squadTag,
    leaderName,
    leaderIGN,
    leaderUID,
    whatsapp,
    email,
    p2IGN,
    p2UID,
    p3IGN,
    p3UID,
    p4IGN,
    p4UID,
    utr: paymentUtr,
    paymentProof,
    trCode: currentActiveRegTrCode || ""
  };

  let apiResult = null;
  try {
    const res = await fetch("/api/register-squad", {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payloadBody)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showToast(data.error || "Registration failed (" + res.status + ")", "error");
      return;
    }
    apiResult = data;
  } catch (apiErr) {
    showToast("Registration network error: " + apiErr.message, "error");
    return;
  }

  if (isEditMode && editIdx >= 0 && tourney.teams[editIdx]) {
    tourney.teams[editIdx].name = squadName;
    tourney.teams[editIdx].tag = squadTag;
    tourney.teams[editIdx].captain = leaderName + " (" + leaderIGN + " / " + leaderUID + ")";
    tourney.teams[editIdx].whatsapp = whatsapp;
    tourney.teams[editIdx].email = email;
    tourney.teams[editIdx].players = playersList;

    saveUserRegisteredSquad({
      tourneyId: tourney.id,
      slot: tourney.teams[editIdx].slot,
      squadName: squadName,
      leaderUID: leaderUID,
      leaderPhone: whatsapp,
      captain: tourney.teams[editIdx].captain,
      editToken: existingLocalSquad?.editToken || ""
    });

    saveStateToStorage(false);
    document.getElementById("modal-squad-registration")?.classList.remove('show');
    showToast("Squad '" + squadName + "' roster details updated.", "success");
    renderLandingFeatured();
    renderManageList();
    if (currentView === "view-workspace" && String(activeTourneyId) === String(tourney.id)) {
      openWorkspaceWithId(tourney.id, true);
    }
    return;
  }

  const assignedSlot = apiResult?.slot || (tourney.teams.length + 1);
  const newRegisteredSquad = apiResult?.squad || {
    slot: assignedSlot,
    name: squadName,
    tag: squadTag,
    captain: leaderName + " (" + leaderIGN + " / " + leaderUID + ")",
    whatsapp: whatsapp,
    email: email,
    players: playersList,
    paymentStatus: isPaidTourney ? "PENDING" : "FREE",
    paymentAmount: isPaidTourney ? tourney.entryFee : 0,
    utr: paymentUtr,
    paymentProof: paymentProof
  };

  tourney.teams.push(newRegisteredSquad);
  saveUserRegisteredSquad({
    tourneyId: tourney.id,
    slot: assignedSlot,
    squadName: squadName,
    leaderUID: leaderUID,
    leaderPhone: whatsapp,
    captain: newRegisteredSquad.captain,
    editToken: apiResult?.editToken || existingLocalSquad?.editToken || ""
  });

  saveStateToStorage(false);
  document.getElementById("modal-squad-registration")?.classList.remove('show');

  const succSquad = document.getElementById("succ-squad-name");
  if (succSquad) succSquad.textContent = squadName;
  const succTourney = document.getElementById("succ-tourney-name");
  if (succTourney) succTourney.textContent = tourney.title;
  const succSlot = document.getElementById("succ-slot-tag");
  if (succSlot) succSlot.textContent = "SLOT #" + assignedSlot;

  const safeWaUrl = sanitizeHttpUrl(tourney.whatsappLink);
  const succWa = document.getElementById("succ-btn-whatsapp");
  if (succWa) {
    succWa.style.display = safeWaUrl ? "block" : "none";
    if (safeWaUrl) succWa.href = safeWaUrl;
  }

  const safeDcUrl = sanitizeHttpUrl(tourney.discordLink);
  const succDc = document.getElementById("succ-btn-discord");
  if (succDc) {
    succDc.style.display = safeDcUrl ? "block" : "none";
    if (safeDcUrl) succDc.href = safeDcUrl;
  }

  document.getElementById("modal-registration-success")?.classList.add('show');

  if (isPaidTourney) {
    showToast("UTR (" + paymentUtr + ") submitted. Live verification started.", "info");
    runLivePaymentVerificationCheck(tourney, newRegisteredSquad);
  } else {
    const card = document.getElementById("succ-payment-status-card");
    if (card) card.style.display = "none";
    showToast("Squad '" + squadName + "' registered for " + tourney.title + ".", "success");
  }
  renderLandingFeatured();
  renderManageList();
  if (currentView === "view-workspace" && String(activeTourneyId) === String(tourney.id)) {
    openWorkspaceWithId(tourney.id, true);
  }
}

let liveVerificationInterval = null;

async function runLivePaymentVerificationCheck(tourney, registeredSquad) {
  const card = document.getElementById("succ-payment-status-card");
  const pill = document.getElementById("succ-pay-status-pill");
  const msgEl = document.getElementById("succ-pay-status-msg");
  const utrEl = document.getElementById("succ-pay-utr-display");
  const timerTxt = document.getElementById("succ-pay-timer-txt");
  const emojiEl = document.getElementById("succ-modal-emoji");
  const headingEl = document.getElementById("succ-modal-heading");
  const recheckBtn = document.getElementById("btn-recheck-payment-now");

  if (!card) return;

  if (registeredSquad.paymentStatus === "FREE") {
    card.style.display = "none";
    if (emojiEl) emojiEl.textContent = "✓";
    if (headingEl) headingEl.textContent = "SQUAD REGISTERED";
    return;
  }

  card.style.display = "block";
  if (utrEl) utrEl.textContent = registeredSquad.utr || "N/A";

  let attempts = 0;
  const maxAttempts = 12;

  if (liveVerificationInterval) clearInterval(liveVerificationInterval);

  async function triggerInstantServerlessAutoVerify() {
    if (!registeredSquad.utr || !/^[0-9]{12}$/.test(registeredSquad.utr)) return false;
    try {
      const res = await fetch("/api/auto-verify-squad", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          tourneyId: tourney.id,
          utr: registeredSquad.utr,
          squadName: registeredSquad.name,
          amount: tourney.entryFee || 0
        })
      });
      if (!res.ok) return false;
      const data = await res.json();
      if (data && data.approved) {
        registeredSquad.paymentStatus = "APPROVED";
        registeredSquad.autoVerified = true;
        registeredSquad.verifiedAt = data.verifiedAt || new Date().toISOString();
        saveStateToStorage(false);
        return true;
      }
    } catch (e) {}
    return false;
  }

  async function checkOnce() {
    attempts++;
    if (registeredSquad.paymentStatus !== "APPROVED") {
      await triggerInstantServerlessAutoVerify();
    }

    if (registeredSquad.paymentStatus !== "APPROVED") {
      try {
        const res = await fetch(`/api/tournaments?id=${encodeURIComponent(String(tourney.id))}`, {
          credentials: "include",
          headers: { "X-Squad-Tokens": JSON.stringify(getSquadTokensMap()) }
        });
        if (res.ok) {
          const payload = await res.json();
          const tRow = payload.tournaments?.[0];
          const remoteSquad = tRow?.teams?.find(tm => tm.utr === registeredSquad.utr || tm.name === registeredSquad.name);
          if (remoteSquad && remoteSquad.paymentStatus === "APPROVED") {
            registeredSquad.paymentStatus = "APPROVED";
            registeredSquad.autoVerified = true;
          }
        }
      } catch (e) {}
    }

    const safeUtr = escapeHtml(registeredSquad.utr || "N/A");
    if (registeredSquad.paymentStatus === "APPROVED") {
      if (liveVerificationInterval) clearInterval(liveVerificationInterval);
      if (pill) {
        pill.textContent = "AUTO-APPROVED";
        pill.className = "user-role-pill player";
      }
      if (msgEl) {
        msgEl.innerHTML = `<strong>PAYMENT VERIFIED:</strong> ₹${Number(registeredSquad.paymentAmount || tourney.entryFee)} for UTR <strong style="color:#f59e0b;">${safeUtr}</strong> confirmed. Slot #${Number(registeredSquad.slot)} is locked.`;
      }
      if (emojiEl) emojiEl.textContent = "✓";
      if (headingEl) headingEl.textContent = "SQUAD APPROVED & LOCKED";
      if (recheckBtn) recheckBtn.style.display = "none";
      if (timerTxt) timerTxt.textContent = "Verified in real time";
      showToast("Payment verified: Squad '" + registeredSquad.name + "' is APPROVED.", "success");
      renderLandingFeatured();
      renderManageList();
      return true;
    } else {
      if (pill) {
        pill.textContent = "VERIFYING WITH BANK";
        pill.className = "user-role-pill organizer";
      }
      if (timerTxt) {
        timerTxt.textContent = `Polling live (${attempts * 3}s)...`;
      }
      if (attempts >= maxAttempts) {
        if (liveVerificationInterval) clearInterval(liveVerificationInterval);
        if (pill) {
          pill.textContent = "SLOT RESERVED (PENDING)";
        }
        if (msgEl) {
          msgEl.innerHTML = `UTR <strong style="color:#f59e0b;">${safeUtr}</strong> recorded. Slot #${Number(registeredSquad.slot)} is <strong>RESERVED</strong> pending organizer bank confirmation.`;
        }
        if (timerTxt) timerTxt.textContent = "Pending organizer confirmation";
      }
      return false;
    }
  }

  if (recheckBtn) {
    recheckBtn.onclick = async function() {
      showToast("Checking bank records for UTR " + registeredSquad.utr + "...");
      await triggerInstantServerlessAutoVerify();
      await checkOnce();
    };
  }

  const verifiedNow = await checkOnce();
  if (!verifiedNow) {
    liveVerificationInterval = setInterval(checkOnce, 3000);
  }
}

window.vortexOpenRegisterModal = openSquadRegistrationModal;
window.vortexOpenDeleteModal = openDeleteTourneyModal;

function filterTournamentsForDisplay(list) {
  if (!Array.isArray(list)) return [];
  const q = activeArenaSearch.trim().toLowerCase();
  return list.filter(t => {
    if (activeArenaFilter === "live" && String(t.status || "").toUpperCase() !== "LIVE") return false;
    if (activeArenaFilter === "free" && String(t.entryType || "FREE").toUpperCase() === "PAID") return false;
    if (activeArenaFilter === "paid" && String(t.entryType || "FREE").toUpperCase() !== "PAID") return false;
    if (activeArenaFilter === "mine" && !isTourneyOwner(t)) return false;

    if (q) {
      const haystack = [t.title, t.game, t.format, t.maps, t.creatorName].filter(Boolean).join(" ").toLowerCase();
      if (!haystack.includes(q)) return false;
    }
    return true;
  });
}

function buildTourneyCardHtml(tourney, includeRoleMetric = false) {
  const isOwner = isTourneyOwner(tourney);
  const deadlinePassed = isDeadlinePassed(tourney);
  const regSquad = getUserRegisteredSquadForTourney(tourney);
  const totalSlots = Number(tourney.slots) || 12;
  const filledSlots = Array.isArray(tourney.teams) ? tourney.teams.length : 0;
  const isSlotsFull = filledSlots >= totalSlots;
  const safeId = escapeHtml(String(tourney.id));

  let regButtonHtml = '';
  if (regSquad) {
    if (deadlinePassed) {
      regButtonHtml = `<button type="button" class="btn-card-register" disabled>ROSTER LOCKED</button>`;
    } else {
      regButtonHtml = `<button type="button" class="btn-card-register" data-vtx-action="open-register" data-tourney-id="${safeId}" data-edit="1" data-team-idx="${Number(regSquad.teamIdx)}">EDIT ROSTER</button>`;
    }
  } else if (deadlinePassed) {
    regButtonHtml = `<button type="button" class="btn-card-register" disabled>CLOSED</button>`;
  } else if (isSlotsFull) {
    regButtonHtml = `<button type="button" class="btn-card-register" disabled>FULL (${filledSlots}/${totalSlots})</button>`;
  } else {
    regButtonHtml = `<button type="button" class="btn-card-register" data-vtx-action="open-register" data-tourney-id="${safeId}">REGISTER SQUAD</button>`;
  }

  const entryFeeBadge = tourney.entryType === "PAID" && Number(tourney.entryFee) > 0
    ? `<span class="badge-tag open">₹${Number(tourney.entryFee)} ENTRY</span>`
    : `<span class="badge-tag" style="color:#34d399; border-color:rgba(16,185,129,0.35);">FREE ENTRY</span>`;

  const fillPct = Math.min(100, Math.round((filledSlots / totalSlots) * 100));

  return `
    <div class="tourney-card-item" data-vtx-action="open-workspace" data-tourney-id="${safeId}">
      <div class="card-top-row">
        <span class="badge-tag ${escapeHtml(tourney.statusClass)}">${escapeHtml(tourney.status)}</span>
        <div style="display:flex; gap:6px; flex-wrap:wrap;">
          ${entryFeeBadge}
          ${isSlotsFull ? `<span class="badge-tag live">SLOTS FULL</span>` : (tourney.registrationDeadline ? `<span class="badge-tag open">${deadlinePassed ? "Closed" : escapeHtml(formatDeadlineText(tourney))}</span>` : '')}
          <span class="badge-tag">${escapeHtml(tourney.format)}</span>
        </div>
      </div>
      <div class="t-card-title">${escapeHtml(tourney.title)}</div>
      <div class="t-card-meta">${escapeHtml(tourney.game)} • Maps: ${escapeHtml(tourney.maps)}</div>

      <div class="t-card-metrics">
        <div class="t-metric"><span class="tm-label">PRIZE POOL</span><span class="tm-val highlight">${escapeHtml(tourney.prize)}</span></div>
        ${includeRoleMetric
          ? `<div class="t-metric"><span class="tm-label">YOUR ACCESS</span><span class="tm-val" style="color:${isOwner ? '#fbbf24' : (regSquad ? '#34d399' : '#94a3b8')};">${isOwner ? 'OWNER (ORGANIZER)' : (regSquad ? 'REGISTERED' : 'VIEWER')}</span></div>`
          : `<div class="t-metric"><span class="tm-label">MATCHES</span><span class="tm-val">${tourney.matches ? tourney.matches.length : 0} Scheduled</span></div>`}
        ${regSquad ? `<div class="t-metric" style="grid-column:1/-1;"><span class="tm-label">SQUAD STATUS</span><span class="tm-val" style="color:#34d399;">Confirmed — Slot #${Number(regSquad.squad.slot)}</span></div>` : ''}
      </div>

      <div style="margin-bottom:12px;">
        <div style="display:flex; justify-content:space-between; font-size:11px; margin-bottom:4px;">
          <span style="color:#94a3b8; font-weight:700;">SLOT CAPACITY</span>
          <span class="tabular-nums" style="color:${isSlotsFull ? '#fb7185' : '#22d3ee'}; font-weight:700;">${filledSlots} / ${totalSlots} (${fillPct}%)</span>
        </div>
        <div style="width:100%; height:6px; background:#141b2b; border-radius:4px; overflow:hidden;">
          <div style="height:100%; width:${fillPct}%; background:${isSlotsFull ? '#f43f5e' : '#22d3ee'}; border-radius:4px;"></div>
        </div>
      </div>

      <div class="card-action-btns-row">
        ${regButtonHtml}
        <button type="button" class="btn-card-share" data-vtx-action="share-tourney" data-tourney-id="${safeId}" title="Share Registration Link">SHARE</button>
        <button type="button" class="btn-action-primary-sm" style="flex:0.8;" data-vtx-action="open-workspace" data-tourney-id="${safeId}">${isOwner ? "MANAGE" : "VIEW"}</button>
        ${isOwner ? `<button type="button" class="btn-card-del-t" data-vtx-action="delete-tourney" data-tourney-id="${safeId}" title="Delete Tournament">DEL</button>` : ''}
      </div>
    </div>
  `;
}

function updateHeroStats() {
  const arenasEl = document.getElementById("hero-stat-arenas");
  const squadsEl = document.getElementById("hero-stat-squads");
  if (arenasEl) arenasEl.textContent = String(tournamentsDb.length || 0);
  if (squadsEl) {
    const totalTeams = tournamentsDb.reduce((sum, t) => sum + (Array.isArray(t.teams) ? t.teams.length : 0), 0);
    squadsEl.textContent = String(totalTeams);
  }
}

function buildSkeletonCardsHtml(count = 3) {
  let html = "";
  for (let i = 0; i < count; i++) {
    html += `
      <div class="vtx-skeleton-card" aria-hidden="true">
        <div class="vtx-skel-row">
          <span class="vtx-skel-pill"></span>
          <span class="vtx-skel-pill short"></span>
        </div>
        <div class="vtx-skel-line title"></div>
        <div class="vtx-skel-line sub"></div>
        <div class="vtx-skel-block"></div>
        <div class="vtx-skel-row">
          <span class="vtx-skel-btn"></span>
          <span class="vtx-skel-btn short"></span>
        </div>
      </div>
    `;
  }
  return html;
}

function renderLandingFeatured() {
  updateHeroStats();
  const landingGrid = document.getElementById("landing-tourney-grid");
  if (!landingGrid) return;

  if (isInitialCloudLoading && (!tournamentsDb || tournamentsDb.length === 0)) {
    landingGrid.setAttribute("aria-busy", "true");
    landingGrid.innerHTML = buildSkeletonCardsHtml(3);
    return;
  }
  landingGrid.removeAttribute("aria-busy");

  const hasActiveFilter = activeArenaSearch.trim() !== "" || activeArenaFilter !== "all";
  const filtered = filterTournamentsForDisplay(tournamentsDb);
  if ((!tournamentsDb || tournamentsDb.length === 0) && !hasActiveFilter) {
    landingGrid.innerHTML = `
      <div class="organizer-guard-card" style="grid-column:1/-1; margin:0; max-width:none;">
        <h3>No Active Tournaments</h3>
        <p>No competitions have been published yet.${isOrganizer() ? " Launch your first bracket using the Organizer Creator." : ""}</p>
        ${(!currentUser.loggedIn || isOrganizer()) ? `<button type="button" class="btn-action-primary" data-vtx-action="navigate-create">${isOrganizer() ? "+ CREATE FIRST TOURNAMENT" : "SIGN IN WITH MOBILE OTP"}</button>` : ""}
      </div>
    `;
    return;
  }

  if (filtered.length === 0) {
    landingGrid.innerHTML = `
      <div class="empty-state-box" style="grid-column:1/-1;">
        <div class="empty-state-icon" aria-hidden="true">
          <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/><line x1="8" y1="11" x2="14" y2="11"/></svg>
        </div>
        <h3 class="empty-state-title">No Matching Arenas</h3>
        <p class="empty-state-desc">No tournaments match your current search query or selected filter.</p>
        <button type="button" class="empty-state-reset-btn" data-vtx-action="reset-arena-filters">Clear filters</button>
      </div>
    `;
    return;
  }

  landingGrid.innerHTML = filtered.map(t => buildTourneyCardHtml(t, false)).join("");
}

function renderManageList() {
  const manageGrid = document.getElementById("manage-tournaments-grid");
  if (!manageGrid) return;

  const pageTitle = document.getElementById("manage-page-title");
  const pageSub = document.getElementById("manage-page-sub");
  if (pageTitle && pageSub) {
    if (isOrganizer()) {
      pageTitle.textContent = "TOURNAMENT MANAGEMENT HUB";
      pageSub.textContent = "Manage your hosted tournaments or view public arenas across the platform.";
    } else {
      pageTitle.textContent = "TOURNAMENT DIRECTORY";
      pageSub.textContent = "Browse arenas, register squads, inspect live standings, and unlock approved room IDs.";
    }
  }

  if (isInitialCloudLoading && (!tournamentsDb || tournamentsDb.length === 0)) {
    manageGrid.setAttribute("aria-busy", "true");
    manageGrid.innerHTML = buildSkeletonCardsHtml(3);
    return;
  }
  manageGrid.removeAttribute("aria-busy");

  if (!tournamentsDb || tournamentsDb.length === 0) {
    manageGrid.innerHTML = `
      <div class="organizer-guard-card" style="grid-column:1/-1; margin:0; max-width:none;">
        <h3>No Tournaments Found</h3>
        <p>No tournaments available right now.</p>
        ${(!currentUser.loggedIn || isOrganizer()) ? `<button type="button" class="btn-action-primary" data-vtx-action="navigate-create">${isOrganizer() ? "+ HOST TOURNAMENT" : "SIGN IN"}</button>` : ""}
      </div>
    `;
    return;
  }

  manageGrid.innerHTML = tournamentsDb.map(t => buildTourneyCardHtml(t, true)).join("");
}

function openWorkspaceWithId(tourneyId, preserveCurrentTab = false) {
  activeTourneyId = tourneyId;
  let activeT = tournamentsDb.find(t => String(t.id) === String(tourneyId));
  if (!activeT) return;

  const isOwner = isTourneyOwner(activeT);
  const deadlinePassed = isDeadlinePassed(activeT);
  const regSquad = getUserRegisteredSquadForTourney(activeT);

  const titleEl = document.getElementById("ws-tourney-title");
  if (titleEl) titleEl.textContent = activeT.title;

  const metaEl = document.getElementById("ws-game-meta");
  if (metaEl) metaEl.textContent = activeT.game + " • " + activeT.format + " • Prize: " + activeT.prize + " • Maps: " + activeT.maps;

  const statusBadge = document.getElementById("ws-status-badge");
  if (statusBadge) statusBadge.textContent = activeT.status;

  const dlBadge = document.getElementById("ws-deadline-badge");
  if (dlBadge) {
    if (activeT.registrationDeadline) {
      dlBadge.style.display = "inline-flex";
      dlBadge.textContent = deadlinePassed ? "Registration Closed" : ("Closes: " + formatDeadlineText(activeT));
    } else {
      dlBadge.style.display = "none";
    }
  }

  const safeWaUrl = sanitizeHttpUrl(activeT.whatsappLink);
  const waBtn = document.getElementById("ws-btn-whatsapp");
  if (waBtn) {
    waBtn.style.display = safeWaUrl ? "inline-flex" : "none";
    if (safeWaUrl) waBtn.href = safeWaUrl;
  }

  const safeDcUrl = sanitizeHttpUrl(activeT.discordLink);
  const dcBtn = document.getElementById("ws-btn-discord");
  if (dcBtn) {
    dcBtn.style.display = safeDcUrl ? "inline-flex" : "none";
    if (safeDcUrl) dcBtn.href = safeDcUrl;
  }

  const regBanner = document.getElementById("ws-user-registered-banner");
  const editRegBtn = document.getElementById("ws-btn-edit-registered-squad");
  const wsRegBtn = document.getElementById("ws-btn-register-squad");

  if (regSquad) {
    if (regBanner) regBanner.style.display = "flex";
    const squadNameSpan = document.getElementById("ws-reg-squad-name");
    if (squadNameSpan) squadNameSpan.textContent = regSquad.squad.name;
    const slotSpan = document.getElementById("ws-reg-slot-num");
    if (slotSpan) slotSpan.textContent = "Slot #" + regSquad.squad.slot;
    const capSpan = document.getElementById("ws-reg-captain-name");
    if (capSpan) capSpan.textContent = regSquad.squad.captain;

    if (editRegBtn) {
      if (deadlinePassed) {
        editRegBtn.disabled = true;
        editRegBtn.textContent = "ROSTER LOCKED";
        editRegBtn.onclick = null;
      } else {
        editRegBtn.disabled = false;
        editRegBtn.textContent = "EDIT MY ROSTER";
        editRegBtn.onclick = () => openSquadRegistrationModal(activeT.id, true, regSquad.teamIdx);
      }
    }
    if (wsRegBtn) wsRegBtn.style.display = "none";
  } else {
    if (regBanner) regBanner.style.display = "none";
    if (wsRegBtn) {
      const isSlotsFull = Array.isArray(activeT.teams) && activeT.teams.length >= (activeT.slots || 12);
      if (isOwner) {
        wsRegBtn.style.display = "none";
      } else if (deadlinePassed) {
        wsRegBtn.style.display = "inline-block";
        wsRegBtn.disabled = true;
        wsRegBtn.textContent = "REGISTRATION CLOSED";
      } else if (isSlotsFull) {
        wsRegBtn.style.display = "inline-block";
        wsRegBtn.disabled = true;
        wsRegBtn.textContent = "SLOTS FULL (" + activeT.teams.length + "/" + (activeT.slots || 12) + ")";
      } else {
        wsRegBtn.style.display = "inline-block";
        wsRegBtn.disabled = false;
        wsRegBtn.textContent = "REGISTER SQUAD";
        wsRegBtn.onclick = () => openSquadRegistrationModal(activeT.id);
      }
    }
  }

  const permBanner = document.getElementById("ws-permission-banner");
  const organizerControls = [
    "ws-btn-delete-tourney", "quick-act-add-team", "quick-act-new-match", "quick-act-edit-points",
    "btn-open-add-team-modal", "btn-open-add-match-modal", "btn-ws-save-point-rules",
    "btn-ws-create-checkpoint", "btn-ws-open-revert-modal", "btn-approve-all-pending",
    "btn-toggle-sms-bot-settings", "sms-bot-controls-card", "btn-auto-distribute-pools",
    "btn-shuffle-pools", "btn-open-create-pool-modal", "btn-ws-save-match-results",
    "btn-ws-publish-match"
  ];

  if (isOwner) {
    if (permBanner) permBanner.style.display = "none";
    organizerControls.forEach(id => {
      const el = document.getElementById(id);
      if (el) el.style.display = id === "sms-bot-controls-card" ? "block" : "inline-block";
    });
  } else {
    if (permBanner) {
      permBanner.style.display = "block";
      if (!currentUser.loggedIn) {
        permBanner.innerHTML = `<strong>GUEST READ-ONLY:</strong> Viewing public tournament info. <button type="button" class="btn-auth-pill" style="margin-left:8px; padding:4px 10px; font-size:11px;" data-vtx-action="open-auth">SIGN IN WITH MOBILE OTP</button>`;
      } else if (isOrganizer()) {
        permBanner.innerHTML = `<strong>VIEWING EXTERNAL ARENA:</strong> Hosted by <strong>${escapeHtml(activeT.creatorName || "Organizer")}</strong>. Organizer edit tools apply only to tournaments you own.`;
      } else {
        permBanner.innerHTML = `<strong>PLAYER MODE:</strong> Hosted by <strong>${escapeHtml(activeT.creatorName || "Organizer")}</strong>. Tournament settings, pools, scores, and payments are locked to the organizer.`;
      }
    }
    organizerControls.forEach(id => {
      const el = document.getElementById(id);
      if (el) el.style.display = "none";
    });
  }

  if (!preserveCurrentTab) activeMatchIdx = 0;
  renderWorkspaceOverview();
  renderWorkspacePayments();
  renderWorkspacePools();
  renderWorkspaceTeams();
  renderWorkspaceMatches();
  renderWorkspaceMatchStandings();
  renderWorkspaceOverallStandings();
  renderWorkspacePointRules();

  if (!preserveCurrentTab) {
    switchWsTab("panel-ws-overview");
    switchView("view-workspace");
  }
}

function renderWorkspaceOverview() {
  let activeT = getActiveTourney();
  if (!activeT) return;

  document.getElementById("stat-total-teams").textContent = (activeT.teams ? activeT.teams.length : 0) + " / " + activeT.slots;
  let completedMatches = 0;
  for (const m of (activeT.matches || [])) {
    if (m.status == "COMPLETED") completedMatches++;
  }
  document.getElementById("stat-matches-played").textContent = completedMatches + " / " + (activeT.matches ? activeT.matches.length : 0);
  document.getElementById("stat-prize-pool").textContent = activeT.prize;
  let overallList = computeOverallStandings(activeT);
  const leaderEl = document.getElementById("stat-table-leader");
  if (leaderEl) {
    leaderEl.textContent = overallList.length > 0
      ? (overallList[0].team + " (" + overallList[0].totalPts + " PTS)")
      : "—";
  }

  const isOwner = isTourneyOwner(activeT);
  let htmlBuffer = "";
  let rank = 1;
  for (const row of overallList) {
    let rankClass = "rank-badge";
    if (rank === 1) rankClass = "rank-badge rank-1";
    if (rank === 2) rankClass = "rank-badge rank-2";
    if (rank === 3) rankClass = "rank-badge rank-3";

    htmlBuffer += "<tr>";
    htmlBuffer += "<td><span class='" + rankClass + "'>#" + rank + "</span></td>";
    htmlBuffer += "<td><strong>" + escapeHtml(row.team) + "</strong></td>";
    htmlBuffer += "<td>" + row.played + "</td>";
    htmlBuffer += "<td>" + row.wwcd + "</td>";
    htmlBuffer += "<td>" + row.killPts + "</td>";
    htmlBuffer += "<td>" + row.placePts + "</td>";
    htmlBuffer += "<td><span class='total-pts-pill'>" + row.totalPts + " PTS</span></td>";
    htmlBuffer += "<td style='text-align:right;'>";
    if (isOwner) {
      htmlBuffer += `<button type="button" class="btn-secondary-sm" style="padding:4px 9px; font-size:11px;" data-vtx-action="edit-team-matches" data-team-name="${escapeHtml(row.team)}">EDIT MATCHES</button>`;
    } else {
      htmlBuffer += "<span style='color:#64748b; font-size:11px;'>Official Standing</span>";
    }
    htmlBuffer += "</td>";
    htmlBuffer += "</tr>";
    rank++;
  }
  document.getElementById("ws-overview-table-body").innerHTML = htmlBuffer;
}

function getTourneyPools(tourney) {
  if (!tourney) return [];
  if (!Array.isArray(tourney.pools)) tourney.pools = [];
  return tourney.pools;
}

function renderWorkspacePools() {
  const container = document.getElementById("ws-pools-container");
  if (!container) return;
  let activeT = getActiveTourney();
  if (!activeT) return;

  const isOwner = isTourneyOwner(activeT);
  const pools = getTourneyPools(activeT);
  const allTeams = activeT.teams || [];
  let htmlBuffer = "";

  if (pools.length === 0) {
    htmlBuffer += `
      <div class="organizer-guard-card" style="grid-column:1/-1; margin:0; max-width:none;">
        <h3>No Pools Configured</h3>
        <p>Divide 24+ squads into balanced groups (Group A, Group B, Grand Finals) for multi-lobby scheduling.</p>
        <div style="display:flex; gap:10px; justify-content:center; flex-wrap:wrap;">
          ${isOwner ? `
            <button type="button" class="btn-action-primary" data-vtx-action="quick-pools" data-count="2">AUTO-CREATE 2 GROUPS</button>
            <button type="button" class="btn-action-primary" data-vtx-action="quick-pools" data-count="4">AUTO-CREATE 4 GROUPS</button>
            <button type="button" class="btn-secondary-sm" data-vtx-action="open-create-pool">+ CUSTOM POOL</button>
          ` : `<span style="color:#64748b; font-size:12px;">All squads compete in a single general lobby.</span>`}
        </div>
      </div>
    `;
  } else {
    pools.forEach((pool) => {
      const poolTeams = allTeams.filter(t => t.poolId === pool.id);
      const maxSlots = pool.slots || 12;
      const isPoolFull = poolTeams.length >= maxSlots;
      const safeColor = escapeHtml(pool.color || '#22d3ee');

      htmlBuffer += `
        <div class="pool-card" style="border-top:3px solid ${safeColor};">
          <div class="pool-card-header">
            <div class="pool-card-title">
              <span style="color:${safeColor};">●</span> ${escapeHtml(pool.name)}
            </div>
            <div style="display:flex; align-items:center; gap:8px;">
              <span class="tabular-nums" style="font-size:11px; font-weight:700; color:${isPoolFull ? '#fb7185' : safeColor};">
                ${poolTeams.length} / ${maxSlots}
              </span>
              ${isOwner ? `<button type="button" class="btn-pool-del" data-vtx-action="delete-pool" data-pool-id="${escapeHtml(pool.id)}" title="Delete Pool">DEL</button>` : ''}
            </div>
          </div>
          <div class="pool-squad-list">
            ${poolTeams.length === 0 ? `
              <div style="text-align:center; padding:20px 10px; color:#64748b; font-size:12px;">No squads assigned yet.</div>
            ` : poolTeams.map((team, idx) => {
              const teamRealIdx = allTeams.findIndex(t => t.name === team.name);
              return `
                <div class="pool-squad-item">
                  <div style="display:flex; align-items:center; gap:8px;">
                    <span class="team-tag-pill">#${idx + 1}</span>
                    <strong>${escapeHtml(team.name)}</strong>
                    <span class="team-tag-pill">${escapeHtml(team.tag || 'SQD')}</span>
                  </div>
                  ${isOwner ? `<button type="button" class="btn-pool-squad-move" data-vtx-action="move-squad-pool" data-team-idx="${teamRealIdx}">MOVE</button>` : ''}
                </div>
              `;
            }).join('')}
          </div>
        </div>
      `;
    });

    const unassignedTeams = allTeams.filter(t => !t.poolId);
    htmlBuffer += `
      <div class="pool-card" style="border-top:3px solid #64748b;">
        <div class="pool-card-header">
          <div class="pool-card-title">UNASSIGNED SQUADS</div>
          <span class="tabular-nums" style="font-size:11px; color:#94a3b8; font-weight:700;">${unassignedTeams.length} PENDING</span>
        </div>
        <div class="pool-squad-list">
          ${unassignedTeams.length === 0 ? `
            <div style="text-align:center; padding:20px 10px; color:#34d399; font-size:12px; font-weight:700;">All squads assigned to pools.</div>
          ` : unassignedTeams.map((team) => {
            const teamRealIdx = allTeams.findIndex(t => t.name === team.name);
            return `
              <div class="pool-squad-item">
                <div style="display:flex; align-items:center; gap:8px;">
                  <span class="team-tag-pill">Slot ${Number(team.slot) || (teamRealIdx + 1)}</span>
                  <strong>${escapeHtml(team.name)}</strong>
                </div>
                ${isOwner ? `<button type="button" class="btn-pool-squad-move" data-vtx-action="move-squad-pool" data-team-idx="${teamRealIdx}">ASSIGN</button>` : ''}
              </div>
            `;
          }).join('')}
        </div>
      </div>
    `;
  }

  container.innerHTML = htmlBuffer;
}

window.vortexQuickInitStandardPools = function(numGroups) {
  let activeT = getActiveTourney();
  if (!activeT || !isTourneyOwner(activeT)) {
    showToast("⛔ Permission Denied: Only the organizer can manage pools.");
    return;
  }
  const defaultSlots = activeT.game.includes("BGMI") || activeT.game.includes("PUBG") ? 16 : 12;
  const colors = ["#00f0ff", "#ffd700", "#ff2d55", "#34d399", "#a855f7", "#ff6b35"];
  const groupNames = ["Alpha", "Bravo", "Charlie", "Delta", "Echo", "Foxtrot"];

  activeT.pools = [];
  for (let i = 0; i < numGroups; i++) {
    const letter = String.fromCharCode(65 + i);
    const phonetic = groupNames[i] || ("Group " + letter);
    activeT.pools.push({
      id: "pool_" + letter.toLowerCase(),
      name: "Pool " + letter + " (" + phonetic + ")",
      slots: defaultSlots,
      color: colors[i % colors.length]
    });
  }

  if (activeT.teams && activeT.teams.length > 0) {
    activeT.teams.forEach((team, idx) => {
      const assignedPool = activeT.pools[idx % activeT.pools.length];
      team.poolId = assignedPool.id;
    });
  }

  saveStateToStorage();
  renderWorkspacePools();
  renderWorkspaceTeams();
  showToast("🏊 Created " + numGroups + " tournament pools and placed registered squads!");
};

window.vortexOpenCreatePoolModal = function() {
  let activeT = getActiveTourney();
  if (!activeT || !isTourneyOwner(activeT)) {
    showToast("⛔ Permission Denied: Only organizer can create pools.");
    return;
  }
  const defaultSlots = activeT.game.includes("BGMI") || activeT.game.includes("PUBG") ? 16 : 12;
  const slotsInput = document.getElementById("new-pool-slots");
  if (slotsInput) slotsInput.value = defaultSlots;
  const nameInput = document.getElementById("new-pool-name");
  const pools = getTourneyPools(activeT);
  const nextLetter = String.fromCharCode(65 + pools.length);
  if (nameInput) nameInput.value = "Pool " + nextLetter + " (Group " + nextLetter + ")";

  const modal = document.getElementById("modal-create-pool");
  if (modal) modal.classList.add("show");
};

window.vortexDeletePool = function(poolId) {
  let activeT = getActiveTourney();
  if (!activeT || !isTourneyOwner(activeT)) {
    showToast("⛔ Permission Denied: Only organizer can delete pools.");
    return;
  }
  if (!confirm("Are you sure you want to delete this pool? Assigned squads will be moved to unassigned.")) return;

  activeT.pools = (activeT.pools || []).filter(p => p.id !== poolId);
  (activeT.teams || []).forEach(t => {
    if (t.poolId === poolId) t.poolId = null;
  });
  saveStateToStorage();
  renderWorkspacePools();
  renderWorkspaceTeams();
  showToast("🗑️ Pool removed. Squads returned to unassigned pool.");
};

window.vortexOpenMoveSquadPoolModal = function(teamIdx) {
  let activeT = getActiveTourney();
  if (!activeT || !isTourneyOwner(activeT)) {
    showToast("⛔ Permission Denied: Only organizer can place squads in pools.");
    return;
  }
  const team = activeT.teams[teamIdx];
  if (!team) return;

  const idxInput = document.getElementById("move-pool-team-idx");
  if (idxInput) idxInput.value = teamIdx;
  const nameEl = document.getElementById("move-pool-squad-name");
  if (nameEl) nameEl.textContent = team.name;

  const selectEl = document.getElementById("select-target-pool");
  if (selectEl) {
    const pools = getTourneyPools(activeT);
    let opts = `<option value="">⚪ Unassigned Pool</option>`;
    pools.forEach(p => {
      const count = (activeT.teams || []).filter(t => t.poolId === p.id).length;
      opts += `<option value="${p.id}" ${team.poolId === p.id ? 'selected' : ''}>● ${p.name} (${count}/${p.slots || 12} Squads)</option>`;
    });
    selectEl.innerHTML = opts;
  }

  const modal = document.getElementById("modal-move-squad-pool");
  if (modal) modal.classList.add("show");
};

let verifiedBankUtrsCache = [];

function loadVerifiedBankUtrs() {
  try {
    const raw = localStorage.getItem("vortex_verified_utrs");
    verifiedBankUtrsCache = raw ? JSON.parse(raw) : [];
  } catch (e) {
    verifiedBankUtrsCache = [];
  }
}

function saveVerifiedBankUtrs() {
  try {
    localStorage.setItem("vortex_verified_utrs", JSON.stringify(verifiedBankUtrsCache));
  } catch (e) {}
}

function processIncomingBankSms(rawSms, source = "Bank_SMS_Engine") {
  const activeT = getActiveTourney();
  if (!activeT || !isTourneyOwner(activeT)) {
    showToast("⛔ Permission Denied: Only the tournament organizer can run payment auto-matching.");
    return { success: false, error: "Permission denied" };
  }
  if (!rawSms || typeof rawSms !== "string") {
    showToast("⚠️ Empty SMS text received.");
    return { success: false, error: "Empty SMS" };
  }

  // 1. Extract 12-digit UTR
  const utrRegex = /(?:UPI(?:\s*Ref(?:\s*No|\s*ID)?|\/)|UTR(?:\s*No|\s*ID)?|Ref(?:\s*No|\s*ID)?|Txn(?:\s*ID|\s*No)?|Reference(?:\s*No)?)[ :\/#-]*([0-9]{12})/i;
  const generic12Digits = /\b([0-9]{12})\b/;

  const utrMatch = rawSms.match(utrRegex) || rawSms.match(generic12Digits);
  const utr = utrMatch ? utrMatch[1] : null;

  // 2. Extract Unique NPCI Transaction Reference Code (e.g. VTX-TR-829104 or VTX829104)
  const trRegex = /(?:VTX-?TR-?|VTX-?)([0-9]{5,8})/i;
  const trMatch = rawSms.match(trRegex);
  const trCode = trMatch ? ("VTX" + trMatch[1]) : null;

  // 3. Extract Amount
  const amtRegex = /(?:Rs\.?|INR|₹|credited\s*(?:by|with)?\s*(?:Rs\.?|INR|₹)?)\s*([0-9]+(?:\.[0-9]{1,2})?)/i;
  const amtMatch = rawSms.match(amtRegex);
  const amount = amtMatch ? parseFloat(amtMatch[1]) : 0;

  if (!utr && !trCode && amount <= 0) {
    showToast("⚠️ Could not find a valid UTR, Transaction Ref, or Amount in SMS.");
    return { success: false, error: "No identifiers found" };
  }

  if (utr) {
    loadVerifiedBankUtrs();
    if (!verifiedBankUtrsCache.includes(utr)) {
      verifiedBankUtrsCache.push(utr);
      saveVerifiedBankUtrs();
    }
  }

  // Search only across tournaments owned by the current organizer
  let matchedSquad = null;
  let targetTourney = null;

  for (const tourney of tournamentsDb) {
    if (!isTourneyOwner(tourney)) continue;
    if (Array.isArray(tourney.teams)) {
      // Priority 1: Match by Unique trCode
      if (trCode) {
        for (const team of tourney.teams) {
          if (team.trCode && String(team.trCode).toLowerCase().replace(/[^a-z0-9]/g, '') === String(trCode).toLowerCase().replace(/[^a-z0-9]/g, '')) {
            matchedSquad = team;
            targetTourney = tourney;
            break;
          }
        }
      }

      // Priority 2: Match by UTR
      if (!matchedSquad && utr) {
        for (const team of tourney.teams) {
          if (team.utr && team.utr.trim() === utr.trim()) {
            matchedSquad = team;
            targetTourney = tourney;
            break;
          }
        }
      }
    }
    if (matchedSquad) break;
  }

  if (matchedSquad) {
    matchedSquad.paymentStatus = "APPROVED";
    matchedSquad.autoVerified = true;
    matchedSquad.verifiedAt = new Date().toISOString();
    matchedSquad.verifiedAmount = amount || matchedSquad.paymentAmount || targetTourney?.entryFee || 0;
    if (utr && !matchedSquad.utr) matchedSquad.utr = utr;

    saveStateToStorage();
    renderWorkspacePayments();
    renderWorkspaceTeams();
    renderWorkspaceOverview();

    showToast("⚡ 🤖 AUTO-APPROVED! Matched: ₹" + matchedSquad.verifiedAmount + " for Squad '" + matchedSquad.name + "'!");
    return { success: true, matched: true, squad: matchedSquad.name, utr: utr, trCode: trCode, amount: amount };
  } else {
    showToast("📥 Alert Cached: " + (trCode || ("UTR " + utr)) + " (₹" + amount + "). Will auto-approve when squad submits!");
    return { success: true, matched: false, utr: utr, trCode: trCode, amount: amount };
  }
}

window.vortexProcessBankSms = processIncomingBankSms;

function renderWorkspacePayments() {
  const tbody = document.getElementById("ws-payments-tbody");
  if (!tbody) return;
  const activeT = getActiveTourney();
  if (!activeT) return;

  const isOwner = isTourneyOwner(activeT);
  const teams = activeT.teams || [];

  const webhookUrlEl = document.getElementById("sms-bot-webhook-url");
  if (webhookUrlEl) {
    webhookUrlEl.textContent = window.location.origin + "/api/verify-sms";
  }
  const payeeUpiEl = document.getElementById("ws-payments-payee-upi");
  if (payeeUpiEl) {
    payeeUpiEl.textContent = activeT.upiId || "Not configured";
  }

  if (teams.length === 0) {
    tbody.innerHTML = `<tr><td colspan="8" style="text-align:center; padding:32px; color:#64748b;">No squad registrations or payments recorded yet.</td></tr>`;
    return;
  }

  let htmlBuffer = "";
  teams.forEach((team, tIdx) => {
    const isApproved = team.paymentStatus === "APPROVED";
    const isPending = team.paymentStatus === "PENDING";
    const isRejected = team.paymentStatus === "REJECTED";

    let statusBadge = "";
    if (isApproved) {
      statusBadge = team.autoVerified
        ? `<span class="badge-tag" style="color:#34d399; border-color:rgba(16,185,129,0.4);">AUTO-APPROVED</span>`
        : `<span class="badge-tag" style="color:#34d399; border-color:rgba(16,185,129,0.4);">APPROVED</span>`;
    } else if (isPending) {
      statusBadge = `<span class="badge-tag open">RESERVED (PENDING)</span>`;
    } else if (isRejected) {
      statusBadge = `<span class="badge-tag live">REJECTED</span>`;
    } else {
      statusBadge = `<span class="badge-tag">FREE ENTRY</span>`;
    }

    const cleanPhone = (team.whatsapp || "").replace(/[^0-9]/g, "");
    const waLink = cleanPhone ? `https://wa.me/${cleanPhone}?text=${encodeURIComponent("Hi " + team.name + " Captain, your registration for " + activeT.title + " (UTR: " + (team.utr || "N/A") + ") status: " + (team.paymentStatus || "received")) }` : "#";
    const captainDisplay = (team.captain || "").split(" (")[0];

    htmlBuffer += `
      <tr>
        <td><strong class="rank-badge">#${Number(team.slot) || (tIdx + 1)}</strong></td>
        <td>
          <strong>${escapeHtml(team.name)}</strong>
          <span class="team-tag-pill" style="margin-left:4px;">${escapeHtml(team.tag || 'SQD')}</span>
        </td>
        <td>
          <div style="font-size:12px;">${escapeHtml(captainDisplay)}</div>
          ${cleanPhone && isOwner ? `<a href="${waLink}" target="_blank" rel="noopener noreferrer" style="color:#34d399; font-size:11px; text-decoration:none; font-weight:700;">${escapeHtml(team.whatsapp)}</a>` : `<span style="color:#64748b; font-size:11px;">${team.whatsapp ? escapeHtml(team.whatsapp) : "Hidden"}</span>`}
        </td>
        <td>
          ${team.utr ? `
            <div style="display:flex; align-items:center; gap:6px;">
              <span style="font-family:monospace; font-weight:700; color:#f59e0b;">${escapeHtml(team.utr)}</span>
              <button type="button" class="btn-secondary-sm" style="padding:2px 6px; font-size:10px;" data-vtx-action="copy-utr" data-utr="${escapeHtml(team.utr)}">COPY</button>
            </div>
          ` : `<span style="color:#64748b;">—</span>`}
        </td>
        <td class="tabular-nums"><strong style="color:#34d399;">₹${Number(team.paymentAmount || activeT.entryFee || 0)}</strong></td>
        <td>
          ${team.paymentProof ? `
            <button type="button" class="btn-secondary-sm" style="padding:3px 8px; font-size:11px;" data-vtx-action="preview-proof" data-team-idx="${tIdx}">VIEW PROOF</button>
          ` : `<span style="color:#64748b; font-size:11px;">UTR Only</span>`}
        </td>
        <td>${statusBadge}</td>
        <td style="text-align:right;">
          ${isOwner ? `
            <div style="display:flex; gap:5px; justify-content:flex-end;">
              ${!isApproved ? `<button type="button" class="btn-action-primary-sm" style="padding:4px 8px; font-size:11px;" data-vtx-action="approve-payment" data-team-idx="${tIdx}">APPROVE</button>` : ''}
              ${!isRejected ? `<button type="button" class="btn-row-del" style="padding:4px 8px; font-size:11px;" data-vtx-action="reject-payment" data-team-idx="${tIdx}">REJECT</button>` : ''}
            </div>
          ` : `<span style="color:#64748b; font-size:11px;">Organizer Only</span>`}
        </td>
      </tr>
    `;
  });

  tbody.innerHTML = htmlBuffer;
}

window.vortexApprovePayment = function(teamIdx) {
  const activeT = getActiveTourney();
  if (!activeT || !isTourneyOwner(activeT)) {
    showToast("Permission Denied: Only the organizer can approve payments.", "error");
    return;
  }
  if (activeT.teams && activeT.teams[teamIdx]) {
    activeT.teams[teamIdx].paymentStatus = "APPROVED";
    activeT.teams[teamIdx].autoVerified = false;
    activeT.teams[teamIdx].verifiedAt = new Date().toISOString();
    saveStateToStorage(true);
    renderWorkspacePayments();
    renderWorkspaceTeams();
    renderWorkspaceOverview();
    showToast("Payment approved for squad '" + activeT.teams[teamIdx].name + "'.", "success");
  }
};

window.vortexRejectPayment = function(teamIdx) {
  const activeT = getActiveTourney();
  if (!activeT || !isTourneyOwner(activeT)) {
    showToast("Permission Denied: Only the organizer can reject payments.", "error");
    return;
  }
  if (activeT.teams && activeT.teams[teamIdx]) {
    activeT.teams[teamIdx].paymentStatus = "REJECTED";
    saveStateToStorage(true);
    renderWorkspacePayments();
    renderWorkspaceTeams();
    renderWorkspaceOverview();
    showToast("Payment rejected for squad '" + activeT.teams[teamIdx].name + "'.", "error");
  }
};

window.vortexApproveAllPending = function() {
  const activeT = getActiveTourney();
  if (!activeT || !isTourneyOwner(activeT)) {
    showToast("Permission Denied: Only the organizer can approve payments.", "error");
    return;
  }
  let approvedCount = 0;
  if (Array.isArray(activeT.teams)) {
    activeT.teams.forEach(tm => {
      if (tm.paymentStatus === "PENDING") {
        tm.paymentStatus = "APPROVED";
        tm.verifiedAt = new Date().toISOString();
        approvedCount++;
      }
    });
  }
  if (approvedCount === 0) {
    showToast("No pending squad payments to approve.", "info");
    return;
  }
  saveStateToStorage(true);
  renderWorkspacePayments();
  renderWorkspaceTeams();
  renderWorkspaceOverview();
  showToast("Approved " + approvedCount + " pending squad registrations.", "success");
};

window.vortexPreviewPaymentProof = function(teamIdx) {
  const activeT = getActiveTourney();
  if (!activeT || !activeT.teams[teamIdx]) return;
  const team = activeT.teams[teamIdx];
  const proof = team.paymentProof;
  if (!proof) {
    showToast("No screenshot receipt uploaded for this squad (UTR: " + (team.utr || "N/A") + ")");
    return;
  }
  const modal = document.getElementById("modal-view-receipt");
  if (modal) {
    const titleEl = document.getElementById("receipt-modal-title");
    const subEl = document.getElementById("receipt-modal-sub");
    const imgEl = document.getElementById("receipt-modal-img");
    const utrEl = document.getElementById("receipt-modal-utr");
    const approveBtn = document.getElementById("btn-receipt-approve-now");

    if (titleEl) titleEl.textContent = team.name + " (Slot #" + team.slot + ")";
    if (subEl) subEl.textContent = "Captain: " + team.captain;
    if (imgEl) imgEl.src = proof.startsWith("data:image/") ? proof : "";
    if (utrEl) utrEl.textContent = team.utr || "N/A";

    if (approveBtn) {
      approveBtn.style.display = isTourneyOwner(activeT) ? "inline-block" : "none";
      approveBtn.onclick = function() {
        window.vortexApprovePayment(teamIdx);
        modal.classList.remove("show");
      };
    }
    modal.classList.add("show");
  }
};

function renderWorkspaceTeams() {
  let activeT = getActiveTourney();
  if (!activeT) return;

  const isOwner = isTourneyOwner(activeT);
  if (!activeT.teams || activeT.teams.length == 0) {
    document.getElementById("ws-teams-container").innerHTML = "<div style='padding:32px; text-align:center; color:#64748b;'>No squads registered yet.</div>";
    return;
  }

  const pools = getTourneyPools(activeT);
  let htmlBuffer = "";
  let tIdx = 0;
  for (const team of activeT.teams) {
    const assignedPool = pools.find(p => p.id === team.poolId);
    const poolBadgeHtml = assignedPool
      ? `<span class="badge-tag" style="color:${escapeHtml(assignedPool.color)}; border-color:${escapeHtml(assignedPool.color)};">${escapeHtml(assignedPool.name)}</span>`
      : (pools.length > 0 ? `<span class="badge-tag">Unassigned Pool</span>` : '');

    let paymentBadgeHtml = "";
    if (activeT.entryType === "PAID") {
      if (team.paymentStatus === "APPROVED") {
        paymentBadgeHtml = `<span class="badge-tag" style="color:#34d399; border-color:rgba(16,185,129,0.4);">VERIFIED</span>`;
      } else if (team.paymentStatus === "PENDING") {
        paymentBadgeHtml = `<span class="badge-tag open">PAYMENT PENDING</span>`;
      } else if (team.paymentStatus === "REJECTED") {
        paymentBadgeHtml = `<span class="badge-tag live">PAYMENT REJECTED</span>`;
      }
    }

    htmlBuffer += "<div class='team-roster-card'>";
    htmlBuffer += "<div class='team-roster-header'>";
    htmlBuffer += "<div class='team-title-group'>";
    htmlBuffer += "<span class='team-slot-badge'>SLOT " + (Number(team.slot) || (tIdx + 1)) + "</span>";
    htmlBuffer += "<span class='team-name-text'>" + escapeHtml(team.name) + "</span>";
    htmlBuffer += "<span class='team-tag-pill'>" + escapeHtml(team.tag) + "</span>";
    htmlBuffer += poolBadgeHtml;
    htmlBuffer += paymentBadgeHtml;
    htmlBuffer += "<span style='font-size:12px; color:#94a3b8;'>Captain: " + escapeHtml(team.captain) + "</span>";
    htmlBuffer += "</div>";
    if (isOwner) {
      htmlBuffer += "<div class='team-actions-group'>";
      htmlBuffer += `<button type="button" class="btn-secondary-sm" data-vtx-action="edit-team-matches" data-team-name="${escapeHtml(team.name)}">EDIT MATCHES</button>`;
      htmlBuffer += `<button type="button" class="btn-secondary-sm" data-vtx-action="add-player" data-team-idx="${tIdx}">+ ADD PLAYER</button>`;
      htmlBuffer += `<button type="button" class="btn-secondary-sm" data-vtx-action="edit-team" data-team-idx="${tIdx}">EDIT SQUAD</button>`;
      htmlBuffer += `<button type="button" class="btn-row-del" data-vtx-action="delete-team" data-team-idx="${tIdx}">REMOVE</button>`;
      htmlBuffer += "</div>";
    }
    htmlBuffer += "</div>";
    htmlBuffer += "<div class='players-table-wrapper'>";
    htmlBuffer += "<table class='anime-table'>";
    htmlBuffer += "<thead><tr><th>PLAYER IGN</th><th>IN-GAME UID</th><th>ROLE</th>" + (isOwner ? "<th style='text-align:right;'>ACTIONS</th>" : "") + "</tr></thead>";
    htmlBuffer += "<tbody>";
    if (team.players == undefined || team.players.length == 0) {
      htmlBuffer += "<tr><td colspan='" + (isOwner ? "4" : "3") + "' style='color:#64748b; text-align:center;'>No players added yet.</td></tr>";
    } else {
      let pIdx = 0;
      for (const player of team.players) {
        htmlBuffer += "<tr>";
        htmlBuffer += "<td><strong>" + escapeHtml(player.name) + "</strong></td>";
        htmlBuffer += "<td style='font-family:monospace; color:#22d3ee;'>" + escapeHtml(player.uid) + "</td>";
        htmlBuffer += "<td><span class='player-role-badge'>" + escapeHtml(player.role) + "</span></td>";
        if (isOwner) {
          htmlBuffer += "<td style='text-align:right;'>";
          htmlBuffer += `<button type="button" class="btn-secondary-sm" style="padding:3px 8px; margin-right:4px;" data-vtx-action="edit-player" data-team-idx="${tIdx}" data-player-idx="${pIdx}">EDIT</button>`;
          htmlBuffer += `<button type="button" class="btn-row-del" style="padding:3px 8px;" data-vtx-action="delete-player" data-team-idx="${tIdx}" data-player-idx="${pIdx}">REMOVE</button>`;
          htmlBuffer += "</td>";
        }
        htmlBuffer += "</tr>";
        pIdx++;
      }
    }
    htmlBuffer += "</tbody></table></div></div>";
    tIdx++;
  }
  document.getElementById("ws-teams-container").innerHTML = htmlBuffer;
}

function renderWorkspaceMatches() {
  let activeT = getActiveTourney();
  if (activeT != null) {
    if (!activeT.matches || activeT.matches.length == 0) {
      document.getElementById("ws-matches-grid").innerHTML = "<div style='padding:32px; text-align:center; color:#64748b;'>No matches scheduled yet.</div>";
      return 0;
    }
    const isOwner = isTourneyOwner(activeT);
    const regSquad = getUserRegisteredSquadForTourney(activeT);
    const isPaid = activeT.entryType === "PAID" && Number(activeT.entryFee) > 0;
    const canViewRoom = isOwner || (regSquad && (!isPaid || regSquad.squad.paymentStatus === "APPROVED"));
    const pools = getTourneyPools(activeT);

    let htmlBuffer = "";
    for (const matchItem of activeT.matches) {
      let statusBadge = "open";
      if (matchItem.status == "LIVE") statusBadge = "live";
      if (matchItem.status == "COMPLETED") statusBadge = "completed";
      const matchPool = (matchItem.poolId && matchItem.poolId !== "all") ? pools.find(p => p.id === matchItem.poolId) : null;
      const roomIdText = canViewRoom ? escapeHtml(matchItem.roomId) : "Approved Squads Only";
      const roomPassText = canViewRoom ? escapeHtml(matchItem.roomPass) : (regSquad && isPaid ? "Pending Payment" : "Hidden");

      htmlBuffer += "<div class='tourney-card-item' style='cursor:default;'>";
      htmlBuffer += "<div class='card-top-row'>";
      htmlBuffer += "<span class='badge-tag " + statusBadge + "'>" + escapeHtml(matchItem.status) + "</span>";
      htmlBuffer += "<div style='display:flex; gap:6px; flex-wrap:wrap;'>";
      if (matchPool) {
        htmlBuffer += "<span class='badge-tag' style='color:" + escapeHtml(matchPool.color || "#22d3ee") + "; border-color:" + escapeHtml(matchPool.color || "#22d3ee") + ";'>" + escapeHtml(matchPool.name) + "</span>";
      }
      htmlBuffer += "<span class='badge-tag open'>" + escapeHtml(matchItem.map) + "</span>";
      htmlBuffer += "</div>";
      htmlBuffer += "</div>";
      htmlBuffer += "<div class='t-card-title'>" + escapeHtml(matchItem.title) + "</div>";
      htmlBuffer += "<div class='t-card-meta'>Scheduled Time: " + escapeHtml(matchItem.time) + "</div>";
      htmlBuffer += "<div class='t-card-metrics'>";
      htmlBuffer += "<div class='t-metric'><span class='tm-label'>CUSTOM ROOM ID</span><span class='tm-val highlight' style='letter-spacing:1px;'>" + roomIdText + "</span></div>";
      htmlBuffer += "<div class='t-metric'><span class='tm-label'>ROOM PASSWORD</span><span class='tm-val' style='letter-spacing:1px;'>" + roomPassText + "</span></div>";
      htmlBuffer += "</div>";
      if (isOwner) {
        htmlBuffer += `<button type="button" class="btn-secondary-sm" style="width:100%;" data-vtx-action="toggle-match-status" data-match-id="${Number(matchItem.id)}">TOGGLE STATUS (SCHEDULED / LIVE / DONE)</button>`;
      }
      htmlBuffer += "</div>";
    }
    document.getElementById("ws-matches-grid").innerHTML = htmlBuffer;
  }
}

function renderWorkspaceMatchStandings() {
  let activeT = getActiveTourney();
  if (activeT != null) {
    const isOwner = isTourneyOwner(activeT);
    const maxRank = Math.max(12, Number(activeT.slots) || 12);
    if (!Array.isArray(activeT.matches) || activeT.matches.length === 0) {
      document.getElementById("ws-match-select-dropdown").innerHTML = "";
      document.getElementById("ws-active-match-title").textContent = "No Matches Scheduled";
      document.getElementById("ws-active-match-status").textContent = "N/A";
      document.getElementById("ws-match-standings-tbody").innerHTML = "<tr><td colspan='10' style='text-align:center; padding:24px; color:#64748b;'>No matches scheduled yet.</td></tr>";
      return;
    }
    if (activeMatchIdx < 0 || activeMatchIdx >= activeT.matches.length) {
      activeMatchIdx = 0;
    }

    let optBuffer = "";
    let mIdx = 0;
    for (const m of activeT.matches) {
      let selectedAttr = mIdx == activeMatchIdx ? " selected" : "";
      optBuffer += "<option value='" + mIdx + "'" + selectedAttr + ">" + escapeHtml(m.title) + " (" + escapeHtml(m.status) + ")</option>";
      mIdx++;
    }
    document.getElementById("ws-match-select-dropdown").innerHTML = optBuffer;
    let activeMatch = activeT.matches[activeMatchIdx];
    if (activeMatch != undefined) {
      document.getElementById("ws-active-match-title").textContent = activeMatch.title;
      document.getElementById("ws-active-match-status").textContent = activeMatch.status;
      if (!Array.isArray(activeMatch.scores)) activeMatch.scores = [];
      if (activeMatch.scores.length == 0 && Array.isArray(activeT.teams)) {
        const eligibleTeams = (activeMatch.poolId && activeMatch.poolId !== "all")
          ? activeT.teams.filter(t => t.poolId === activeMatch.poolId)
          : activeT.teams;
        let initRank = 1;
        for (const teamItem of eligibleTeams) {
          activeMatch.scores.push({ team: teamItem.name, place: initRank, kills: 0, bonus: 0, penalty: 0 });
          initRank++;
        }
      }
      let htmlBuffer = "";
      let sIdx = 0;
      const disabledAttr = isOwner ? "" : " disabled";
      for (const scoreRow of activeMatch.scores) {
        let pKey = String(scoreRow.place);
        let placePts = 0;
        if (activeT.placementPoints && activeT.placementPoints[pKey] != undefined) {
          placePts = activeT.placementPoints[pKey];
        }
        let killPts = Number(scoreRow.kills) * Number(activeT.killMultiplier);
        let totalPts = placePts + killPts + Number(scoreRow.bonus) - Number(scoreRow.penalty);
        htmlBuffer += "<tr>";
        htmlBuffer += "<td><strong class='rank-badge'>#" + (sIdx + 1) + "</strong></td>";
        htmlBuffer += "<td><strong>" + escapeHtml(scoreRow.team) + "</strong></td>";
        htmlBuffer += `<td><input class="table-edit-input" type="number" min="1" max="${maxRank}" value="${Number(scoreRow.place)}"${disabledAttr} data-vtx-score-idx="${sIdx}" data-field="place"></td>`;
        htmlBuffer += `<td><input class="table-edit-input" type="number" min="0" max="50" value="${Number(scoreRow.kills)}"${disabledAttr} data-vtx-score-idx="${sIdx}" data-field="kills"></td>`;
        htmlBuffer += "<td>" + killPts + "</td>";
        htmlBuffer += "<td>" + placePts + "</td>";
        htmlBuffer += `<td><input class="table-edit-input" type="number" min="0" max="20" value="${Number(scoreRow.bonus)}"${disabledAttr} data-vtx-score-idx="${sIdx}" data-field="bonus"></td>`;
        htmlBuffer += `<td><input class="table-edit-input" type="number" min="0" max="20" value="${Number(scoreRow.penalty)}"${disabledAttr} data-vtx-score-idx="${sIdx}" data-field="penalty"></td>`;
        htmlBuffer += "<td><span class='total-pts-pill'>" + totalPts + " PTS</span></td>";
        htmlBuffer += "<td style='text-align:right;'>";
        if (isOwner) {
          htmlBuffer += `<button type="button" class="btn-secondary-sm" style="padding:3px 7px; margin-right:4px; font-size:10px;" data-vtx-action="edit-team-matches" data-team-name="${escapeHtml(scoreRow.team)}">ALL MATCHES</button>`;
          htmlBuffer += `<button type="button" class="btn-row-del" data-vtx-action="delete-match-row" data-score-idx="${sIdx}">DEL</button>`;
        } else {
          htmlBuffer += "<span style='color:#64748b; font-size:11px;'>Official</span>";
        }
        htmlBuffer += "</td>";
        htmlBuffer += "</tr>";
        sIdx++;
      }
      document.getElementById("ws-match-standings-tbody").innerHTML = htmlBuffer;
    }
  }
}

function computeOverallStandings(activeT) {
  let teamMap = {};
  for (const teamItem of (activeT.teams || [])) {
    teamMap[teamItem.name] = { team: teamItem.name, played: 0, wwcd: 0, kills: 0, killPts: 0, placePts: 0, totalPts: 0 };
  }
  for (const m of (activeT.matches || [])) {
    if (m.status == "COMPLETED" || m.status == "LIVE") {
      for (const sc of (m.scores || [])) {
        if (teamMap[sc.team] == undefined) {
          teamMap[sc.team] = { team: sc.team, played: 0, wwcd: 0, kills: 0, killPts: 0, placePts: 0, totalPts: 0 };
        }
        let record = teamMap[sc.team];
        record.played++;
        if (Number(sc.place) == 1) record.wwcd++;
        let pKey = String(sc.place);
        let pPts = 0;
        if (activeT.placementPoints && activeT.placementPoints[pKey] != undefined) {
          pPts = activeT.placementPoints[pKey];
        }
        let kPts = Number(sc.kills) * Number(activeT.killMultiplier);
        record.kills += Number(sc.kills);
        record.killPts += kPts;
        record.placePts += pPts;
        record.totalPts += pPts + kPts + Number(sc.bonus) - Number(sc.penalty);
      }
    }
  }
  let resultList = Object.keys(teamMap).map(k => teamMap[k]);
  resultList.sort(function(itemA, itemB) {
    return (itemB.totalPts - itemA.totalPts) ||
      (itemB.wwcd - itemA.wwcd) ||
      (itemB.kills - itemA.kills) ||
      (itemB.placePts - itemA.placePts);
  });
  return resultList;
}

function renderWorkspaceOverallStandings() {
  let activeT = getActiveTourney();
  if (activeT != null) {
    const isOwner = isTourneyOwner(activeT);
    let overallList = computeOverallStandings(activeT);
    let htmlBuffer = "";
    let rank = 1;
    for (const row of overallList) {
      let rankClass = "rank-badge";
      if (rank == 1) rankClass = "rank-badge rank-1";
      if (rank == 2) rankClass = "rank-badge rank-2";
      if (rank == 3) rankClass = "rank-badge rank-3";
      htmlBuffer += "<tr>";
      htmlBuffer += "<td><span class='" + rankClass + "'>#" + rank + "</span></td>";
      htmlBuffer += "<td><strong>" + escapeHtml(row.team) + "</strong></td>";
      htmlBuffer += "<td>" + row.played + "</td>";
      htmlBuffer += "<td>" + row.wwcd + "</td>";
      htmlBuffer += "<td>" + row.kills + "</td>";
      htmlBuffer += "<td>" + row.killPts + "</td>";
      htmlBuffer += "<td>" + row.placePts + "</td>";
      htmlBuffer += "<td><span class='total-pts-pill'>" + row.totalPts + " PTS</span></td>";
      if (isOwner) {
        htmlBuffer += `<td style="text-align:right;"><button type="button" class="btn-action-primary-sm" style="padding:4px 10px; font-size:11px;" data-vtx-action="edit-team-matches" data-team-name="${escapeHtml(row.team)}">EDIT ALL MATCHES</button></td>`;
      } else {
        htmlBuffer += "<td style='text-align:right;'><span style='color:#64748b; font-size:11px;'>Official Standing</span></td>";
      }
      htmlBuffer += "</tr>";
      rank++;
    }
    document.getElementById("ws-overall-standings-tbody").innerHTML = htmlBuffer;
  }
}

function openTeamMatchesModal(targetTeam) {
  let activeT = getActiveTourney();
  if (!activeT) return;
  if (!isTourneyOwner(activeT)) {
    showToast("Permission Denied: Only the tournament organizer can edit match scores.");
    return;
  }
  editingTeamName = targetTeam;
  tempTeamScores = [];
  const maxRank = Math.max(12, Number(activeT.slots) || 12);
  if (activeT != null) {
    document.getElementById("modal-team-matches-title").textContent = "EDIT ALL MATCH SCORES — " + targetTeam;
    let htmlBuffer = "";
    let mIdx = 0;
    for (const m of activeT.matches) {
      let placeVal = maxRank;
      let killsVal = 0;
      let bonusVal = 0;
      let penaltyVal = 0;
      for (const sc of m.scores) {
        if (sc.team == targetTeam) {
          placeVal = Number(sc.place);
          killsVal = Number(sc.kills);
          bonusVal = Number(sc.bonus);
          penaltyVal = Number(sc.penalty);
        }
      }
      tempTeamScores.push({ place: placeVal, kills: killsVal, bonus: bonusVal, penalty: penaltyVal });
      let pKey = String(placeVal);
      let placePts = (activeT.placementPoints && activeT.placementPoints[pKey] != undefined) ? activeT.placementPoints[pKey] : 0;
      let killPts = killsVal * Number(activeT.killMultiplier);
      let totalMatchPts = placePts + killPts + bonusVal - penaltyVal;
      let statusBadge = m.status == "LIVE" ? "live" : (m.status == "COMPLETED" ? "completed" : "open");

      htmlBuffer += "<tr>";
      htmlBuffer += "<td><strong>" + escapeHtml(m.title) + "</strong><br><span style='font-size:11px; color:#64748b;'>Map: " + escapeHtml(m.map) + "</span></td>";
      htmlBuffer += "<td><span class='badge-tag " + statusBadge + "'>" + escapeHtml(m.status) + "</span></td>";
      htmlBuffer += `<td><input type="number" min="1" max="${maxRank}" class="table-edit-input" value="${placeVal}" data-vtx-m-idx="${mIdx}" data-field="place"></td>`;
      htmlBuffer += `<td><input type="number" min="0" max="50" class="table-edit-input" value="${killsVal}" data-vtx-m-idx="${mIdx}" data-field="kills"></td>`;
      htmlBuffer += `<td><input type="number" min="0" max="20" class="table-edit-input" value="${bonusVal}" data-vtx-m-idx="${mIdx}" data-field="bonus"></td>`;
      htmlBuffer += `<td><input type="number" min="0" max="20" class="table-edit-input" value="${penaltyVal}" data-vtx-m-idx="${mIdx}" data-field="penalty"></td>`;
      htmlBuffer += "<td><span class='total-pts-pill' id='modal-m-pts-" + mIdx + "'>" + totalMatchPts + " PTS</span></td>";
      htmlBuffer += "</tr>";
      mIdx++;
    }
    document.getElementById("modal-team-matches-tbody").innerHTML = htmlBuffer;
    refreshTeamModalSummary();
    document.getElementById("modal-team-matches-edit").classList.add('show');
  }
}

function updateTeamModalScore(mIdx, field, val) {
  if (tempTeamScores[mIdx] != undefined) {
    tempTeamScores[mIdx][field] = Number(val);
    refreshTeamModalSummary();
  }
}

function refreshTeamModalSummary() {
  let activeT = getActiveTourney();
  if (activeT != null) {
    let cumPlayed = 0;
    let cumWwcd = 0;
    let cumKills = 0;
    let cumKillPts = 0;
    let cumPlacePts = 0;
    let cumTotalPts = 0;
    let idx = 0;
    for (const sc of tempTeamScores) {
      let pKey = String(sc.place);
      let placePts = (activeT.placementPoints && activeT.placementPoints[pKey] != undefined) ? activeT.placementPoints[pKey] : 0;
      let killPts = Number(sc.kills) * Number(activeT.killMultiplier);
      let rowTotal = placePts + killPts + Number(sc.bonus) - Number(sc.penalty);
      let rowEl = document.getElementById("modal-m-pts-" + idx);
      if (rowEl != null) rowEl.textContent = rowTotal + " PTS";
      cumPlayed++;
      if (Number(sc.place) == 1) cumWwcd++;
      cumKills += Number(sc.kills);
      cumKillPts += killPts;
      cumPlacePts += placePts;
      cumTotalPts += rowTotal;
      idx++;
    }
    let sumHtml = "";
    sumHtml += "<div class='tm-stat-box'><span class='tm-stat-lbl'>MATCHES</span><span class='tm-stat-val'>" + cumPlayed + " / " + activeT.matches.length + "</span></div>";
    sumHtml += "<div class='tm-stat-box'><span class='tm-stat-lbl'>BOOYAH (WWCD)</span><span class='tm-stat-val highlight'>" + cumWwcd + "</span></div>";
    sumHtml += "<div class='tm-stat-box'><span class='tm-stat-lbl'>TOTAL KILLS</span><span class='tm-stat-val'>" + cumKills + " (" + cumKillPts + " PTS)</span></div>";
    sumHtml += "<div class='tm-stat-box'><span class='tm-stat-lbl'>PLACEMENT PTS</span><span class='tm-stat-val'>" + cumPlacePts + " PTS</span></div>";
    sumHtml += "<div class='tm-stat-box'><span class='tm-stat-lbl'>NEW OVERALL TOTAL</span><span class='tm-stat-val super'>" + cumTotalPts + " PTS</span></div>";
    document.getElementById("team-modal-stats-summary").innerHTML = sumHtml;
  }
}

function saveTeamAllMatches() {
  let activeT = getActiveTourney();
  if (!activeT) return;
  if (!isTourneyOwner(activeT)) {
    showToast("Permission Denied: Only the tournament organizer can edit match scores.");
    return;
  }
  if (editingTeamName != "") {
    let mIdx = 0;
    for (const sc of tempTeamScores) {
      if (activeT.matches[mIdx] != undefined) {
        let found = false;
        for (const matchScore of activeT.matches[mIdx].scores) {
          if (matchScore.team == editingTeamName) {
            matchScore.place = sc.place;
            matchScore.kills = sc.kills;
            matchScore.bonus = sc.bonus;
            matchScore.penalty = sc.penalty;
            found = true;
          }
        }
        if (!found) {
          activeT.matches[mIdx].scores.push({ team: editingTeamName, place: sc.place, kills: sc.kills, bonus: sc.bonus, penalty: sc.penalty });
        }
        activeT.matches[mIdx].scores.sort(function(itemA, itemB) { return itemA.place - itemB.place; });
      }
      mIdx++;
    }
    document.getElementById("modal-team-matches-edit").classList.remove('show');
    saveStateToStorage();
    renderWorkspaceOverview();
    renderWorkspaceMatches();
    renderWorkspaceMatchStandings();
    renderWorkspaceOverallStandings();
    showToast("Saved & recalculated all matches for " + editingTeamName + ".");
  }
}

function renderWorkspacePointRules() {
  let activeT = getActiveTourney();
  if (activeT != null) {
    document.getElementById("ws-rules-kill-pts").value = activeT.killMultiplier || 1;
    const slotsInput = document.getElementById("ws-rules-slots");
    if (slotsInput) slotsInput.value = activeT.slots || 12;
    const dlInput = document.getElementById("ws-rules-deadline");
    if (dlInput) dlInput.value = activeT.registrationDeadline || "";
    let htmlBuffer = "";
    const slotCount = Math.max(12, Number(activeT.slots) || 12);
    for (let r = 1; r <= slotCount; r++) {
      let val = (activeT.placementPoints && activeT.placementPoints[String(r)] != undefined) ? activeT.placementPoints[String(r)] : 0;
      htmlBuffer += "<div class='pt-box'>";
      htmlBuffer += "<span class='pt-lbl'>#" + r + " Rank</span>";
      htmlBuffer += "<input type='number' class='pt-input' id='ws-pt-rank-" + r + "' value='" + val + "'>";
      htmlBuffer += "</div>";
    }
    document.getElementById("ws-rules-pts-grid").innerHTML = htmlBuffer;
  }
}

function createStandingsCheckpoint(customTitle) {
  let activeT = getActiveTourney();
  if (!activeT) return;
  if (!isTourneyOwner(activeT)) {
    showToast("Permission Denied: Only the tournament organizer can save checkpoints.");
    return;
  }
  let overallSnapshot = computeOverallStandings(activeT);
  let titleText = customTitle || ("Manual Checkpoint #" + (activeT.checkpoints.length + 1));
  let timeStr = new Date().toLocaleTimeString();
  activeT.checkpoints.push({
    title: titleText,
    timestamp: timeStr,
    standings: JSON.parse(JSON.stringify(overallSnapshot)),
    matchesSnapshot: JSON.parse(JSON.stringify(activeT.matches || []))
  });
  saveStateToStorage();
  showToast("Checkpoint saved: " + titleText);
}

function renderRevertModalList() {
  let activeT = getActiveTourney();
  if (activeT != null) {
    if (!activeT.checkpoints || activeT.checkpoints.length == 0) {
      document.getElementById("revert-checkpoints-list").innerHTML = "<div style='color:#64748b; text-align:center; padding:16px;'>No checkpoints recorded yet.</div>";
      return 0;
    }
    let htmlBuffer = "";
    let cIdx = 0;
    for (const cp of activeT.checkpoints) {
      htmlBuffer += "<div class='checkpoint-item-row'>";
      htmlBuffer += "<div><strong>" + escapeHtml(cp.title) + "</strong><br><span style='font-size:11px; color:#64748b;'>Saved At: " + escapeHtml(cp.timestamp) + " (" + (cp.standings ? cp.standings.length : 0) + " Squads)</span></div>";
      htmlBuffer += `<button type="button" class="btn-revert-sm" data-vtx-action="apply-revert" data-cp-idx="${cIdx}">RESTORE</button>`;
      htmlBuffer += "</div>";
      cIdx++;
    }
    document.getElementById("revert-checkpoints-list").innerHTML = htmlBuffer;
  }
}

const ESPORTS_TEMPLATES = [
  // 5 Free Fire Minimalist Templates
  {
    id: "ff_crimson_blaze",
    name: "🔥 Crimson Blaze",
    game: "ff",
    gameTag: "FREE FIRE MAX",
    subTag: "BATTLE ROYALE TOURNAMENT",
    accent: "#ff2d55",
    subAccent: "#ff758c",
    bg1: "#0a0407",
    bg2: "#18050e",
    bg3: "#260815",
    cardBg: "rgba(255, 45, 85, 0.08)",
    border: "#ff2d55",
    previewGrad: "linear-gradient(135deg, #18050e, #ff2d55)"
  },
  {
    id: "ff_cyber_bermuda",
    name: "⚡ Cyber Bermuda",
    game: "ff",
    gameTag: "FREE FIRE MAX",
    subTag: "BERMUDA PRO LEAGUE",
    accent: "#00f0ff",
    subAccent: "#7000ff",
    bg1: "#030812",
    bg2: "#071626",
    bg3: "#0c243d",
    cardBg: "rgba(0, 240, 255, 0.08)",
    border: "#00f0ff",
    previewGrad: "linear-gradient(135deg, #071626, #00f0ff)"
  },
  {
    id: "ff_grandmasters_gold",
    name: "👑 Grandmasters Gold",
    game: "ff",
    gameTag: "FREE FIRE MAX",
    subTag: "GRANDMASTERS CHAMPIONSHIP",
    accent: "#ffd700",
    subAccent: "#ffae00",
    bg1: "#0a0903",
    bg2: "#161307",
    bg3: "#241e0a",
    cardBg: "rgba(255, 215, 0, 0.08)",
    border: "#ffd700",
    previewGrad: "linear-gradient(135deg, #161307, #ffd700)"
  },
  {
    id: "ff_kalahari_sunset",
    name: "🌋 Kalahari Sunset",
    game: "ff",
    gameTag: "FREE FIRE MAX",
    subTag: "KALAHARI CLASH ROYALE",
    accent: "#ff6b35",
    subAccent: "#f7c59f",
    bg1: "#100703",
    bg2: "#1f0c05",
    bg3: "#301307",
    cardBg: "rgba(255, 107, 53, 0.08)",
    border: "#ff6b35",
    previewGrad: "linear-gradient(135deg, #1f0c05, #ff6b35)"
  },
  {
    id: "ff_nebula_void",
    name: "🌌 Nebula Void",
    game: "ff",
    gameTag: "FREE FIRE MAX",
    subTag: "ELITE ESPORTS SERIES",
    accent: "#a855f7",
    subAccent: "#c084fc",
    bg1: "#0a0312",
    bg2: "#150826",
    bg3: "#230d3d",
    cardBg: "rgba(168, 85, 247, 0.08)",
    border: "#a855f7",
    previewGrad: "linear-gradient(135deg, #150826, #a855f7)"
  },
  // 5 BGMI Minimalist Templates
  {
    id: "bgmi_erangel_tactical",
    name: "🪖 Erangel Tactical",
    game: "bgmi",
    gameTag: "BATTLEGROUNDS MOBILE INDIA",
    subTag: "PRO SERIES INVITATIONAL",
    accent: "#4ade80",
    subAccent: "#22c55e",
    bg1: "#040d07",
    bg2: "#0a1c0e",
    bg3: "#102b16",
    cardBg: "rgba(74, 222, 128, 0.08)",
    border: "#4ade80",
    previewGrad: "linear-gradient(135deg, #0a1c0e, #4ade80)"
  },
  {
    id: "bgmi_champions_royale",
    name: "🏆 Champions Royale",
    game: "bgmi",
    gameTag: "BATTLEGROUNDS MOBILE INDIA",
    subTag: "CHAMPIONS CUP GRAND FINALS",
    accent: "#f59e0b",
    subAccent: "#fbbf24",
    bg1: "#0e0a03",
    bg2: "#1b1406",
    bg3: "#291e09",
    cardBg: "rgba(245, 158, 11, 0.08)",
    border: "#f59e0b",
    previewGrad: "linear-gradient(135deg, #1b1406, #f59e0b)"
  },
  {
    id: "bgmi_blue_zone",
    name: "⚡ Blue Zone Cyber",
    game: "bgmi",
    gameTag: "BATTLEGROUNDS MOBILE INDIA",
    subTag: "MASTERS TOURNAMENT",
    accent: "#38bdf8",
    subAccent: "#0284c7",
    bg1: "#030c16",
    bg2: "#07182b",
    bg3: "#0b2440",
    cardBg: "rgba(56, 189, 248, 0.08)",
    border: "#38bdf8",
    previewGrad: "linear-gradient(135deg, #07182b, #38bdf8)"
  },
  {
    id: "bgmi_miramar_mirage",
    name: "🏜️ Miramar Mirage",
    game: "bgmi",
    gameTag: "BATTLEGROUNDS MOBILE INDIA",
    subTag: "DESERT CLASH ROYALE",
    accent: "#fbbf24",
    subAccent: "#d97706",
    bg1: "#100c03",
    bg2: "#1f1706",
    bg3: "#2e2209",
    cardBg: "rgba(251, 191, 36, 0.08)",
    border: "#fbbf24",
    previewGrad: "linear-gradient(135deg, #1f1706, #fbbf24)"
  },
  {
    id: "bgmi_shadow_stealth",
    name: "🥷 Shadow Stealth",
    game: "bgmi",
    gameTag: "BATTLEGROUNDS MOBILE INDIA",
    subTag: "SHADOW WAR SCRIMS",
    accent: "#e11d48",
    subAccent: "#9f1239",
    bg1: "#050508",
    bg2: "#0c0c12",
    bg3: "#14141e",
    cardBg: "rgba(225, 29, 72, 0.08)",
    border: "#e11d48",
    previewGrad: "linear-gradient(135deg, #0c0c12, #e11d48)"
  }
];

let activeExportTheme = "ff_crimson_blaze";
let activeExportTarget = "overall";
let activeTemplateFilter = "all";

function renderExportsStudio() {
  renderExportTargetDropdown();
  renderTemplateSelectorGrid();
  renderEsportsStandingsCanvas();
}

function renderExportTargetDropdown() {
  const targetSelect = document.getElementById("export-target-select");
  if (!targetSelect) return;
  const activeT = getActiveTourney();
  if (!activeT) return;

  let html = "<option value='overall'" + (activeExportTarget === 'overall' ? ' selected' : '') + ">🏆 Overall Cumulative Standings (16 Squads)</option>";
  let mIdx = 0;
  for (const m of activeT.matches) {
    const val = "match_" + mIdx;
    const isSel = activeExportTarget === val ? " selected" : "";
    html += "<option value='" + val + "'" + isSel + ">🎯 Match " + (mIdx + 1) + ": " + m.title + " (" + m.map + ")</option>";
    mIdx++;
  }
  targetSelect.innerHTML = html;
}

function renderTemplateSelectorGrid() {
  const grid = document.getElementById("templates-grid-selector");
  if (!grid) return;

  const filtered = ESPORTS_TEMPLATES.filter(t => {
    if (activeTemplateFilter === "all") return true;
    return t.game === activeTemplateFilter;
  });

  let html = "";
  for (const t of filtered) {
    const isAct = t.id === activeExportTheme ? " active" : "";
    html += "<div class='template-card-choice" + isAct + "' data-vtx-action='select-export-theme' data-theme-id='" + escapeHtml(t.id) + "'>";
    html += "<div class='tc-preview-box' style='background:" + escapeHtml(t.previewGrad) + "; color:#fff; text-shadow:0 1px 4px #000;'>16 TEAMS</div>";
    html += "<div class='tc-title'>" + escapeHtml(t.name) + "</div>";
    html += "<span class='tc-game-badge " + escapeHtml(t.game) + "'>" + (t.game === 'ff' ? 'FREE FIRE' : 'BGMI') + "</span>";
    html += "</div>";
  }
  grid.innerHTML = html;
}

window.vortexSelectExportTheme = function(themeId) {
  activeExportTheme = themeId;
  renderTemplateSelectorGrid();
  renderEsportsStandingsCanvas();
};

function renderEsportsStandingsCanvas() {
  const canvas = document.getElementById("esports-standings-canvas");
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  const activeT = getActiveTourney();
  if (!activeT) return;

  const theme = ESPORTS_TEMPLATES.find(t => t.id === activeExportTheme) || ESPORTS_TEMPLATES[0];

  const titleEl = document.getElementById("canvas-preview-theme-title");
  if (titleEl) titleEl.textContent = theme.name.toUpperCase();

  // Canvas size: 1920x1080 Full HD
  const W = 1920;
  const H = 1080;

  // 1. Background Gradient
  const bgGrad = ctx.createLinearGradient(0, 0, W, H);
  bgGrad.addColorStop(0, theme.bg1);
  bgGrad.addColorStop(0.5, theme.bg2);
  bgGrad.addColorStop(1, theme.bg3);
  ctx.fillStyle = bgGrad;
  ctx.fillRect(0, 0, W, H);

  // 2. Cyber Grid & Diagonal Accents
  ctx.strokeStyle = "rgba(255, 255, 255, 0.03)";
  ctx.lineWidth = 1;
  for (let x = 0; x < W; x += 60) {
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, H);
    ctx.stroke();
  }
  for (let y = 0; y < H; y += 60) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(W, y);
    ctx.stroke();
  }

  // Laser speed stripes
  ctx.save();
  ctx.strokeStyle = theme.accent;
  ctx.globalAlpha = 0.08;
  ctx.lineWidth = 3;
  for (let i = -W; i < W * 2; i += 180) {
    ctx.beginPath();
    ctx.moveTo(i, 0);
    ctx.lineTo(i + 500, H);
    ctx.stroke();
  }
  ctx.restore();

  // 3. Top Outer Laser Frame
  ctx.strokeStyle = theme.border;
  ctx.lineWidth = 2;
  ctx.strokeRect(30, 30, W - 60, H - 60);

  // Corner Accent Brackets
  const cornerLen = 40;
  ctx.lineWidth = 6;
  ctx.strokeStyle = theme.accent;
  // Top-Left
  ctx.beginPath(); ctx.moveTo(25, 25 + cornerLen); ctx.lineTo(25, 25); ctx.lineTo(25 + cornerLen, 25); ctx.stroke();
  // Top-Right
  ctx.beginPath(); ctx.moveTo(W - 25 - cornerLen, 25); ctx.lineTo(W - 25, 25); ctx.lineTo(W - 25, 25 + cornerLen); ctx.stroke();
  // Bottom-Left
  ctx.beginPath(); ctx.moveTo(25, H - 25 - cornerLen); ctx.lineTo(25, H - 25); ctx.lineTo(25 + cornerLen, H - 25); ctx.stroke();
  // Bottom-Right
  ctx.beginPath(); ctx.moveTo(W - 25 - cornerLen, H - 25); ctx.lineTo(W - 25, H - 25); ctx.lineTo(W - 25, H - 25 - cornerLen); ctx.stroke();

  // 4. Header Block
  // Capsule Badge
  ctx.fillStyle = theme.accent;
  ctx.beginPath();
  ctx.roundRect(W / 2 - 180, 50, 360, 32, 16);
  ctx.fill();

  ctx.fillStyle = "#000000";
  ctx.font = "900 13px 'Space Grotesk', sans-serif";
  ctx.textAlign = "center";
  ctx.letterSpacing = "2px";
  ctx.fillText(theme.gameTag + " • " + (activeT.format || "SQUAD BR"), W / 2, 71);

  // Tournament Title
  ctx.fillStyle = "#ffffff";
  ctx.font = "900 44px 'Space Grotesk', sans-serif";
  ctx.shadowColor = theme.accent;
  ctx.shadowBlur = 18;
  ctx.fillText(activeT.title.toUpperCase(), W / 2, 128);
  ctx.shadowBlur = 0;

  // Subtitle / Scope
  let subText = "OFFICIAL OVERALL STANDINGS • 16 SQUADS";
  if (activeExportTarget.startsWith("match_")) {
    const mIdx = parseInt(activeExportTarget.split("_")[1], 10);
    const m = activeT.matches[mIdx];
    if (m) {
      subText = "MATCH " + (mIdx + 1) + ": " + m.title.toUpperCase() + " (" + m.map.toUpperCase() + ") • LIVE SCORESHEET";
    }
  }
  ctx.fillStyle = theme.subAccent || theme.accent;
  ctx.font = "800 15px 'Space Grotesk', sans-serif";
  ctx.letterSpacing = "3px";
  ctx.fillText(subText, W / 2, 160);
  ctx.letterSpacing = "0px";

  // Left & Right Header Meta Badges
  // Prize Pool (Left)
  ctx.fillStyle = "rgba(255, 255, 255, 0.05)";
  ctx.strokeStyle = "rgba(255, 255, 255, 0.15)";
  ctx.lineWidth = 1;
  ctx.beginPath(); ctx.roundRect(60, 60, 220, 75, 10); ctx.fill(); ctx.stroke();
  ctx.fillStyle = "#94a3b8";
  ctx.font = "700 11px 'Space Grotesk', sans-serif";
  ctx.textAlign = "left";
  ctx.fillText("TOTAL PRIZE POOL", 78, 86);
  ctx.fillStyle = "#ffd700";
  ctx.font = "900 24px 'Space Grotesk', sans-serif";
  ctx.fillText(activeT.prize || "₹25,000", 78, 118);

  // Status & Map (Right)
  ctx.fillStyle = "rgba(255, 255, 255, 0.05)";
  ctx.beginPath(); ctx.roundRect(W - 280, 60, 220, 75, 10); ctx.fill(); ctx.stroke();
  ctx.fillStyle = "#94a3b8";
  ctx.font = "700 11px 'Space Grotesk', sans-serif";
  ctx.fillText("MAP ROTATION", W - 262, 86);
  ctx.fillStyle = theme.accent;
  ctx.font = "900 18px 'Space Grotesk', sans-serif";
  const mapStr = (activeT.maps || "Bermuda, Purgatory").split(",")[0];
  ctx.fillText(mapStr.toUpperCase(), W - 262, 116);

  // 5. Gather 16 Squad Rows Data
  let rawStandings = [];
  if (activeExportTarget.startsWith("match_")) {
    const mIdx = parseInt(activeExportTarget.split("_")[1], 10);
    const m = activeT.matches[mIdx];
    if (m && m.scores) {
      rawStandings = m.scores.map(s => {
        const pKey = String(s.place);
        const pPts = activeT.placementPoints[pKey] || 0;
        const kPts = Number(s.kills || 0) * Number(activeT.killMultiplier || 1);
        const tot = pPts + kPts + Number(s.bonus || 0) - Number(s.penalty || 0);
        return {
          team: s.team,
          place: Number(s.place),
          wins: Number(s.place) === 1 ? 1 : 0,
          elims: Number(s.kills || 0),
          positionPts: pPts,
          totalPts: tot
        };
      });
      rawStandings.sort((a, b) => b.totalPts - a.totalPts || a.place - b.place);
    }
  } else {
    rawStandings = computeOverallStandings(activeT).map(s => ({
      team: s.team,
      wins: s.wwcd,
      elims: s.kills,
      positionPts: s.placePts,
      totalPts: s.totalPts
    }));
  }

  // Ensure full 16 slots
  const full16 = [];
  for (let i = 0; i < 16; i++) {
    if (rawStandings[i]) {
      full16.push({ rank: i + 1, ...rawStandings[i] });
    } else {
      full16.push({
        rank: i + 1,
        team: "Slot #" + (i + 1),
        wins: 0,
        elims: 0,
        positionPts: 0,
        totalPts: 0
      });
    }
  }

  // 6. Draw 16 Squad Rows in 2 Equal Columns (Left 8, Right 8)
  const colWidth = 860;
  const colLeftX = 65;
  const colRightX = 995;
  const startY = 205;
  const rowHeight = 84;
  const rowGap = 10;

  function drawColumn(items, startRank, startX) {
    // Column Sub-Header
    ctx.fillStyle = "rgba(255, 255, 255, 0.08)";
    ctx.beginPath();
    ctx.roundRect(startX, startY, colWidth, 32, 6);
    ctx.fill();

    ctx.fillStyle = "#94a3b8";
    ctx.font = "800 11px 'Space Grotesk', sans-serif";
    ctx.textAlign = "left";
    ctx.fillText("RANK", startX + 14, startY + 20);
    ctx.fillText("TEAM NAME", startX + 75, startY + 20);
    ctx.textAlign = "center";
    ctx.fillText("WINS", startX + 410, startY + 20);
    ctx.fillText("ELIMS", startX + 510, startY + 20);
    ctx.fillText("POSITION PTS", startX + 630, startY + 20);
    ctx.textAlign = "right";
    ctx.fillText("TOTAL PTS", startX + colWidth - 20, startY + 20);

    let currentY = startY + 42;
    for (const item of items) {
      const isTop1 = item.rank === 1;
      const isTop2 = item.rank === 2;
      const isTop3 = item.rank === 3;

      // Row Background Card
      ctx.fillStyle = isTop1 ? "rgba(255, 215, 0, 0.12)" : (isTop2 ? "rgba(226, 232, 240, 0.08)" : (isTop3 ? "rgba(217, 119, 6, 0.08)" : theme.cardBg));
      ctx.strokeStyle = isTop1 ? "#ffd700" : (isTop2 ? "#cbd5e1" : (isTop3 ? "#d97706" : "rgba(255, 255, 255, 0.08)"));
      ctx.lineWidth = isTop1 ? 2 : 1;
      ctx.beginPath();
      ctx.roundRect(startX, currentY, colWidth, rowHeight, 10);
      ctx.fill();
      ctx.stroke();

      // Rank Badge
      const badgeW = 46;
      const badgeH = 46;
      const badgeX = startX + 12;
      const badgeY = currentY + (rowHeight - badgeH) / 2;

      ctx.fillStyle = isTop1 ? "#ffd700" : (isTop2 ? "#e2e8f0" : (isTop3 ? "#d97706" : "#181826"));
      ctx.beginPath();
      ctx.roundRect(badgeX, badgeY, badgeW, badgeH, 8);
      ctx.fill();

      ctx.fillStyle = isTop1 || isTop2 ? "#000000" : "#ffffff";
      ctx.font = "900 18px 'Space Grotesk', sans-serif";
      ctx.textAlign = "center";
      ctx.fillText((isTop1 ? "👑" : "") + item.rank, badgeX + badgeW / 2, badgeY + 29);

      // Team Name
      ctx.textAlign = "left";
      ctx.fillStyle = "#ffffff";
      ctx.font = "900 21px 'Space Grotesk', sans-serif";
      let displayTeam = item.team;
      if (displayTeam.length > 18) displayTeam = displayTeam.slice(0, 17) + "…";
      ctx.fillText(displayTeam, startX + 75, currentY + 36);

      // Sub-label
      ctx.fillStyle = "#94a3b8";
      ctx.font = "700 12px 'Space Grotesk', sans-serif";
      ctx.fillText("Slot #" + item.rank + " Squad", startX + 75, currentY + 60);

      // Wins (Center)
      ctx.textAlign = "center";
      ctx.fillStyle = isTop1 ? "#ffd700" : theme.accent;
      ctx.font = "900 20px 'Space Grotesk', sans-serif";
      ctx.fillText(String(item.wins || 0), startX + 410, currentY + 48);

      // Elims (Center)
      ctx.fillStyle = "#ffffff";
      ctx.font = "900 20px 'Space Grotesk', sans-serif";
      ctx.fillText(String(item.elims || 0), startX + 510, currentY + 48);

      // Position Pts (Center)
      ctx.fillStyle = "#cbd5e1";
      ctx.font = "900 20px 'Space Grotesk', sans-serif";
      ctx.fillText(String(item.positionPts || 0), startX + 630, currentY + 48);

      // Total PTS Pill (Right)
      const pillW = 108;
      const pillH = 46;
      const pillX = startX + colWidth - pillW - 14;
      const pillY = currentY + (rowHeight - pillH) / 2;

      ctx.fillStyle = isTop1 ? "#ffd700" : theme.accent;
      ctx.beginPath();
      ctx.roundRect(pillX, pillY, pillW, pillH, 8);
      ctx.fill();

      ctx.fillStyle = "#000000";
      ctx.font = "900 20px 'Space Grotesk', sans-serif";
      ctx.textAlign = "center";
      ctx.fillText(item.totalPts + " PTS", pillX + pillW / 2, pillY + 30);

      currentY += rowHeight + rowGap;
    }
  }

  // Draw Left (1-8) & Right (9-16)
  drawColumn(full16.slice(0, 8), 1, colLeftX);
  drawColumn(full16.slice(8, 16), 9, colRightX);

  // 7. Footer Banner
  ctx.strokeStyle = "rgba(255, 255, 255, 0.1)";
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(60, H - 70);
  ctx.lineTo(W - 60, H - 70);
  ctx.stroke();

  ctx.fillStyle = "#64748b";
  ctx.font = "700 12px 'Space Grotesk', sans-serif";
  ctx.textAlign = "left";
  ctx.fillText("⚡ POWERED BY VORTEX ESPORTS OS • OFFICIAL CLOUD VERIFIED SCORESHEET", 65, H - 45);

  ctx.textAlign = "right";
  const nowStr = new Date().toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
  ctx.fillText("GENERATED: " + nowStr + " • 16 SQUADS", W - 65, H - 45);
}

function downloadCanvasPoster() {
  const canvas = document.getElementById("esports-standings-canvas");
  if (!canvas) return;
  const activeT = getActiveTourney();
  const titleSlug = activeT ? activeT.title.replaceAll(" ", "_") : "Tournament";
  const scopeSlug = activeExportTarget === "overall" ? "Overall_16Teams" : activeExportTarget;

  const dataUrl = canvas.toDataURL("image/png");
  const link = document.createElement("a");
  link.download = titleSlug + "_" + scopeSlug + "_Poster.png";
  link.href = dataUrl;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  showToast("📸 High-Res 1080p Esports Standings Poster Downloaded!");
}

async function copyCanvasPosterToClipboard() {
  const canvas = document.getElementById("esports-standings-canvas");
  if (!canvas) return;
  try {
    canvas.toBlob(async blob => {
      if (blob && navigator.clipboard && navigator.clipboard.write) {
        await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
        showToast("📋 Esports Poster copied to clipboard! (Ready to paste in Discord/WhatsApp)");
      } else {
        downloadCanvasPoster();
      }
    });
  } catch (err) {
    downloadCanvasPoster();
  }
}

function downloadTournamentCSV(targetType = 'overall') {
  let activeT = getActiveTourney();
  if (activeT != null) {
    let csvContent = "\uFEFF"; // UTF-8 BOM for flawless Excel & Google Sheets opening
    let fileName = "";

    if (targetType === 'match') {
      const activeMatch = activeT.matches[activeMatchIdx] || activeT.matches[0];
      if (!activeMatch) {
        showToast("⚠️ No match found to export.");
        return;
      }
      fileName = activeT.title.replaceAll(" ", "_") + "_Match_" + (activeMatchIdx + 1) + "_Scores.csv";
      csvContent += "Match_Title,Map,Status,Room_ID,Room_Password\n";
      csvContent += '"' + activeMatch.title + '","' + activeMatch.map + '","' + activeMatch.status + '","' + activeMatch.roomId + '","' + activeMatch.roomPass + '"\n\n';
      csvContent += "Rank,Team_Name,Wins,Elims,Position_Points,Bonus_Points,Penalty_Points,Total_Points\n";

      let rank = 1;
      for (const s of (activeMatch.scores || [])) {
        const pKey = String(s.place);
        const pPts = activeT.placementPoints[pKey] || 0;
        const kPts = Number(s.kills || 0) * Number(activeT.killMultiplier || 1);
        const tot = pPts + kPts + Number(s.bonus || 0) - Number(s.penalty || 0);
        const wins = Number(s.place) === 1 ? 1 : 0;
        csvContent += rank + ',"' + s.team.replaceAll('"', '""') + '",' + wins + ',' + (s.kills || 0) + ',' + pPts + ',' + (s.bonus || 0) + ',' + (s.penalty || 0) + ',' + tot + "\n";
        rank++;
      }
    } else {
      // Overall cumulative standings
      fileName = activeT.title.replaceAll(" ", "_") + "_Overall_16Teams_Standings.csv";
      csvContent += "Tournament_Title,Game,Format,Prize_Pool,Total_Matches\n";
      csvContent += '"' + activeT.title + '","' + activeT.game + '","' + activeT.format + '","' + (activeT.prize || "") + '",' + activeT.matches.length + "\n\n";
      csvContent += "Rank,Team_Name,Wins,Elims,Position_Points,Total_Points\n";

      let overallList = computeOverallStandings(activeT);
      let rank = 1;
      for (const row of overallList) {
        csvContent += rank + ',"' + row.team.replaceAll('"', '""') + '",' + row.wwcd + ',' + row.kills + ',' + row.placePts + ',' + row.totalPts + "\n";
        rank++;
      }
    }

    let blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
    let blobUrl = URL.createObjectURL(blob);
    let downloadLink = document.createElement("a");
    downloadLink.href = blobUrl;
    downloadLink.download = fileName;
    document.body.appendChild(downloadLink);
    downloadLink.click();
    document.body.removeChild(downloadLink);
    showToast("📥 CSV Exported: " + fileName);
  }
}

function copyTextLeaderboardReport() {
  let activeT = getActiveTourney();
  if (activeT != null) {
    let overallList = computeOverallStandings(activeT);
    let report = "🏆 " + activeT.title + " 🏆\n";
    report += "🎮 " + activeT.game + " • Format: " + activeT.format + " • Prize: " + activeT.prize + "\n";
    report += "═══════════════════════════════════════════════════\n";
    report += "RANK | TEAM NAME | WINS | ELIMS | POSITION PTS | TOTAL\n";
    report += "═══════════════════════════════════════════════════\n";
    let rank = 1;
    for (const row of overallList) {
      report += "#" + rank + " " + row.team + " | Wins: " + row.wwcd + " | Elims: " + row.kills + " | Pos Pts: " + row.placePts + " | Total: " + row.totalPts + " PTS\n";
      rank++;
    }
    report += "═══════════════════════════════════════════════════\nGenerated via Vortex Esports OS";
    navigator.clipboard.writeText(report);
    showToast("📋 Formatted Text Report copied to clipboard!");
  }
}

function editTeamModal(teamIdx) {
  let activeT = getActiveTourney();
  if (!activeT) return;
  if (!isTourneyOwner(activeT)) {
    showToast("⛔ Permission Denied: Only the tournament organizer can edit squad details.");
    return;
  }
  if (activeT.teams[teamIdx] != undefined) {
    let sq = activeT.teams[teamIdx];
    document.getElementById("edit-team-idx").value = teamIdx;
    document.getElementById("team-input-slot").value = sq.slot;
    document.getElementById("team-input-tag").value = sq.tag;
    document.getElementById("team-input-name").value = sq.name;
    document.getElementById("team-input-captain").value = sq.captain;

    const poolSelect = document.getElementById("team-input-pool");
    if (poolSelect) {
      const pools = getTourneyPools(activeT);
      let opts = `<option value="">⚪ Unassigned / General Pool</option>`;
      pools.forEach(p => {
        opts += `<option value="${p.id}" ${sq.poolId === p.id ? 'selected' : ''}>● ${p.name}</option>`;
      });
      poolSelect.innerHTML = opts;
    }

    document.getElementById("modal-team-title").textContent = "EDIT SQUAD DETAILS";
    document.getElementById("modal-team-edit").classList.add('show');
  }
}

function deleteTeam(teamIdx) {
  let activeT = getActiveTourney();
  if (!activeT) return;
  if (!isTourneyOwner(activeT)) {
    showToast("⛔ Permission Denied: Only the tournament organizer can delete squads.");
    return;
  }
  if (activeT.teams && activeT.teams[teamIdx] !== undefined) {
    let name = activeT.teams[teamIdx].name;
    activeT.teams.splice(teamIdx, 1);
    // Re-index remaining squad slots
    activeT.teams.forEach((t, i) => {
      t.slot = i + 1;
    });
    // Remove ghost scores for the deleted squad across matches
    if (Array.isArray(activeT.matches)) {
      activeT.matches.forEach(m => {
        if (Array.isArray(m.scores)) {
          m.scores = m.scores.filter(sc => sc.team !== name);
        }
      });
    }
    saveStateToStorage(true);
    renderWorkspaceOverview();
    renderWorkspacePools();
    renderWorkspaceTeams();
    renderWorkspacePayments();
    renderWorkspaceMatchStandings();
    renderWorkspaceOverallStandings();
    renderLandingFeatured();
    renderManageList();
    showToast("🗑️ Squad '" + name + "' removed. Slots & standings updated!");
  }
}

function openAddPlayerModal(teamIdx) {
  let activeT = getActiveTourney();
  if (!activeT) return;
  if (!isTourneyOwner(activeT)) {
    showToast("⛔ Permission Denied: Only the tournament organizer can add players.");
    return;
  }
  document.getElementById("edit-player-team-idx").value = teamIdx;
  document.getElementById("edit-player-idx").value = "-1";
  document.getElementById("player-input-name").value = "";
  document.getElementById("player-input-uid").value = "";
  document.getElementById("modal-player-title").textContent = "ADD PLAYER TO SQUAD";
  document.getElementById("modal-player-edit").classList.add('show');
}

function editPlayerModal(teamIdx, playerIdx) {
  let activeT = getActiveTourney();
  if (!activeT) return;
  if (!isTourneyOwner(activeT)) {
    showToast("⛔ Permission Denied: Only the tournament organizer can edit players.");
    return;
  }
  if (activeT.teams[teamIdx] != undefined) {
    let p = activeT.teams[teamIdx].players[playerIdx];
    if (p != undefined) {
      document.getElementById("edit-player-team-idx").value = teamIdx;
      document.getElementById("edit-player-idx").value = playerIdx;
      document.getElementById("player-input-name").value = p.name;
      document.getElementById("player-input-uid").value = p.uid;
      document.getElementById("player-input-role").value = p.role;
      document.getElementById("modal-player-title").textContent = "EDIT PLAYER ROSTER";
      document.getElementById("modal-player-edit").classList.add('show');
    }
  }
}

function deletePlayer(teamIdx, playerIdx) {
  let activeT = getActiveTourney();
  if (!activeT) return;
  if (!isTourneyOwner(activeT)) {
    showToast("⛔ Permission Denied: Only the tournament organizer can delete players.");
    return;
  }
  if (activeT.teams[teamIdx] != undefined) {
    let pName = activeT.teams[teamIdx].players[playerIdx].name;
    activeT.teams[teamIdx].players.splice(playerIdx, 1);
    saveStateToStorage();
    renderWorkspaceTeams();
    showToast("Removed player '" + pName + "' from squad.");
  }
}

function toggleMatchStatus(matchId) {
  let activeT = getActiveTourney();
  if (!activeT) return;
  if (!isTourneyOwner(activeT)) {
    showToast("⛔ Permission Denied: Only the tournament organizer can change match status.");
    return;
  }
  for (const m of activeT.matches) {
    if (m.id == matchId) {
      if (m.status == "SCHEDULED") {
        m.status = "LIVE";
      } else if (m.status == "LIVE") {
        m.status = "COMPLETED";
      } else {
        m.status = "SCHEDULED";
      }
      saveStateToStorage();
      renderWorkspaceOverview();
      renderWorkspaceMatches();
      renderWorkspaceMatchStandings();
      renderWorkspaceOverallStandings();
      showToast(m.title + " status changed to: " + m.status);
    }
  }
}

function updateMatchScore(scoreIdx, field, val) {
  let activeT = getActiveTourney();
  if (!activeT) return;
  if (!isTourneyOwner(activeT)) {
    showToast("⛔ Permission Denied: Only the tournament organizer can update match scores.");
    return;
  }
  if (activeT.matches[activeMatchIdx] != undefined) {
    let row = activeT.matches[activeMatchIdx].scores[scoreIdx];
    if (row != undefined) {
      row[field] = Number(val);
      activeT.matches[activeMatchIdx].scores.sort(function(itemA, itemB) { return itemA.place - itemB.place; });
      saveStateToStorage();
      renderWorkspaceOverview();
      renderWorkspaceMatchStandings();
      renderWorkspaceOverallStandings();
      showToast("✓ Updated " + row.team + " " + field + " to " + val);
    }
  }
}

function deleteMatchRow(scoreIdx) {
  let activeT = getActiveTourney();
  if (!activeT) return;
  if (!isTourneyOwner(activeT)) {
    showToast("⛔ Permission Denied: Only the tournament organizer can delete match rows.");
    return;
  }
  if (activeT.matches[activeMatchIdx] != undefined) {
    activeT.matches[activeMatchIdx].scores.splice(scoreIdx, 1);
    saveStateToStorage();
    renderWorkspaceMatchStandings();
    renderWorkspaceOverallStandings();
    showToast("Removed squad score row.");
  }
}

function applyRevert(checkpointIdx) {
  let activeT = getActiveTourney();
  if (!activeT) return;
  if (!isTourneyOwner(activeT)) {
    showToast("⛔ Permission Denied: Only the tournament organizer can restore checkpoints.");
    return;
  }
  if (activeT.checkpoints[checkpointIdx] != undefined) {
    let cp = activeT.checkpoints[checkpointIdx];
    if (Array.isArray(cp.matchesSnapshot)) {
      activeT.matches = JSON.parse(JSON.stringify(cp.matchesSnapshot));
      activeMatchIdx = 0;
      saveStateToStorage(true);
      renderWorkspaceOverview();
      renderWorkspaceMatches();
      renderWorkspaceMatchStandings();
      renderWorkspaceOverallStandings();
      document.getElementById("modal-revert-standings").classList.remove('show');
      showToast("⏪ Successfully reverted match scores & standings to: " + cp.title);
      return;
    }

    // Legacy snapshot fallback (display-only when matchesSnapshot was not recorded)
    let htmlBuffer = "";
    let rank = 1;
    for (const row of cp.standings) {
      htmlBuffer = htmlBuffer + "<tr>";
      htmlBuffer = htmlBuffer + "<td><strong class='rank-badge'>#" + rank + "</strong></td>";
      htmlBuffer = htmlBuffer + "<td><strong>" + escapeHtml(row.team) + "</strong></td>";
      htmlBuffer = htmlBuffer + "<td>" + row.played + "</td>";
      htmlBuffer = htmlBuffer + "<td>" + row.wwcd + "</td>";
      htmlBuffer = htmlBuffer + "<td>" + row.kills + "</td>";
      htmlBuffer = htmlBuffer + "<td>" + row.killPts + "</td>";
      htmlBuffer = htmlBuffer + "<td>" + row.placePts + "</td>";
      htmlBuffer = htmlBuffer + "<td><span class='total-pts-pill'>" + row.totalPts + " PTS</span></td>";
      htmlBuffer = htmlBuffer + "<td style='text-align:right;'><button class='btn-action-primary-sm' style='padding:4px 10px; font-size:11px;' data-vtx-action='open-team-matches' data-team-name='" + escapeHtml(row.team) + "'>EDIT ALL MATCHES</button></td>";
      htmlBuffer = htmlBuffer + "</tr>";
      rank = rank + 1;
    }
    document.getElementById("ws-overall-standings-tbody").innerHTML = htmlBuffer;
    document.getElementById("modal-revert-standings").classList.remove('show');
    showToast("⏪ Restored snapshot view: " + cp.title);
  }
}

window.vortexOpenWorkspace = function ( id ) { openWorkspaceWithId ( id ) };

window.vortexEditTeamModal = function ( idx ) { editTeamModal ( idx ) };

window.vortexDeleteTeam = function ( idx ) { deleteTeam ( idx ) };

window.vortexOpenAddPlayerModal = function ( idx ) { openAddPlayerModal ( idx ) };

window.vortexEditPlayerModal = function ( tIdx , pIdx ) { editPlayerModal ( tIdx , pIdx ) };

window.vortexDeletePlayer = function ( tIdx , pIdx ) { deletePlayer ( tIdx , pIdx ) };

window.vortexToggleMatchStatus = function ( id ) { toggleMatchStatus ( id ) };

window.vortexUpdateMatchScore = function ( sIdx , fld , val ) { updateMatchScore ( sIdx , fld , val ) };

window.vortexDeleteMatchRow = function ( sIdx ) { deleteMatchRow ( sIdx ) };

window.vortexApplyRevert = function ( idx ) { applyRevert ( idx ) };

window.vortexOpenTeamMatchesModal = function ( team ) { openTeamMatchesModal ( team ) };

window.vortexUpdateTeamScore = function ( mIdx , fld , val ) { updateTeamModalScore ( mIdx , fld , val ) };

(function() {
  const targetEl = document.getElementById("btn-nav-brand");
  if (targetEl != null) {
    targetEl.addEventListener('click', function(event) {
      switchView("view-landing");
    });
  }
})();

(function() {
  const targetEl = document.getElementById("nav-landing");
  if (targetEl != null) {
    targetEl.addEventListener('click', function(event) {
      switchView("view-landing");
    });
  }
})();

window.vortexNavigateCreate = function() {
  if (!currentUser || !currentUser.loggedIn) {
    showToast("Sign in with your Mobile Number & OTP to host or manage arenas.");
    openAuthModal("phone");
    return;
  }
  if (!isOrganizer()) {
    openAccountProfileModal();
    return;
  }
  switchView("view-create");
};

(function() {
  const targetEl = document.getElementById("nav-create");
  if (targetEl != null) {
    targetEl.addEventListener('click', function(event) {
      window.vortexNavigateCreate();
    });
  }
})();

(function() {
  const targetEl = document.getElementById("nav-manage");
  if (targetEl != null) {
    targetEl.addEventListener('click', function(event) {
      switchView("view-manage");
    });
  }
})();

(function() {
  const targetEl = document.getElementById("card-act-create");
  if (targetEl != null) {
    targetEl.addEventListener('click', function(event) {
      window.vortexNavigateCreate();
    });
  }
})();

(function() {
  const targetEl = document.getElementById("card-act-manage");
  if (targetEl != null) {
    targetEl.addEventListener('click', function(event) {
      switchView("view-manage");
    });
  }
})();

(function() {
  const targetEl = document.getElementById("btn-landing-view-all");
  if (targetEl != null) {
    targetEl.addEventListener('click', function(event) {
      switchView("view-manage");
    });
  }
})();

(function() {
  const targetEl = document.getElementById("btn-manage-to-create");
  if (targetEl != null) {
    targetEl.addEventListener('click', function(event) {
      window.vortexNavigateCreate();
    });
  }
})();

(function() {
  const targetEl = document.getElementById("btn-back-create-landing");
  if (targetEl != null) {
    targetEl.addEventListener('click', function(event) {
      switchView("view-landing");
    });
  }
})();

(function() {
  const targetEl = document.getElementById("btn-ws-back-to-manage");
  if (targetEl != null) {
    targetEl.addEventListener('click', function(event) {
      switchView("view-manage");
    });
  }
})();

function showAuthError(msg) {
  const errBox = document.getElementById("auth-error-msg");
  const succBox = document.getElementById("auth-success-msg");
  if (succBox) succBox.style.display = "none";
  if (errBox) {
    errBox.textContent = msg;
    errBox.style.display = "block";
  }
}

function showAuthSuccess(msg) {
  const errBox = document.getElementById("auth-error-msg");
  const succBox = document.getElementById("auth-success-msg");
  if (errBox) errBox.style.display = "none";
  if (succBox) {
    succBox.textContent = msg;
    succBox.style.display = "block";
  }
}

function startOtpResendCountdown(seconds = 30) {
  if (otpResendTimer) clearInterval(otpResendTimer);
  otpResendCooldown = Math.max(1, Number(seconds) || 30);
  const btn = document.getElementById("btn-resend-otp");
  const updateBtn = () => {
    if (!btn) return;
    if (otpResendCooldown > 0) {
      btn.disabled = true;
      btn.textContent = `Resend OTP (${otpResendCooldown}s)`;
    } else {
      btn.disabled = false;
      btn.textContent = "Resend OTP";
    }
  };
  updateBtn();
  otpResendTimer = setInterval(() => {
    otpResendCooldown -= 1;
    updateBtn();
    if (otpResendCooldown <= 0) {
      clearInterval(otpResendTimer);
      otpResendTimer = null;
    }
  }, 1000);
}

async function sendMobileOtp(phoneInputVal) {
  const phone = String(phoneInputVal || "").trim();
  if (!phone || phone.replace(/\D/g, "").length < 8) {
    showAuthError("Please enter a valid mobile number (10 digits or +country code).");
    return false;
  }

  const submitBtn = document.getElementById("btn-submit-auth");
  const resendBtn = document.getElementById("btn-resend-otp");
  if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = "SENDING OTP..."; }
  if (resendBtn) resendBtn.disabled = true;

  try {
    const res = await fetch("/api/auth/otp-send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ phone })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showAuthError(data.error || "Unable to send verification code.");
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = authStep === "otp" ? "VERIFY OTP →" : "SEND OTP →";
      }
      if (resendBtn && otpResendCooldown <= 0) resendBtn.disabled = false;
      return false;
    }

    otpPendingPhone = phone;
    setAuthModalStep("otp", data.maskedPhone || phone);
    startOtpResendCountdown(data.cooldownSeconds || 30);

    const devBanner = document.getElementById("auth-dev-otp-banner");
    const devCode = document.getElementById("auth-dev-otp-code");
    if (data.devOtp && devBanner && devCode) {
      devCode.textContent = String(data.devOtp);
      devBanner.style.display = "flex";
    } else if (devBanner) {
      devBanner.style.display = "none";
    }
    showAuthSuccess(`Verification code sent to ${data.maskedPhone || "your mobile"}.`);
    return true;
  } catch (err) {
    showAuthError("Network error sending OTP: " + err.message);
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = authStep === "otp" ? "VERIFY OTP →" : "SEND OTP →";
    }
    return false;
  }
}

async function handleAuthSubmit() {
  const errBox = document.getElementById("auth-error-msg");
  const succBox = document.getElementById("auth-success-msg");
  const submitBtn = document.getElementById("btn-submit-auth");
  if (errBox) errBox.style.display = "none";
  if (succBox) succBox.style.display = "none";

  if (authStep === "phone") {
    const phone = document.getElementById("auth-phone-input")?.value || "";
    await sendMobileOtp(phone);
    return;
  }

  if (authStep === "otp") {
    const otpCode = (document.getElementById("auth-otp-input")?.value || "").replace(/\D/g, "");
    if (!/^\d{6}$/.test(otpCode)) {
      showAuthError("Please enter the 6-digit verification code.");
      return;
    }
    if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = "VERIFYING..."; }

    try {
      const res = await fetch("/api/auth/otp-verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ phone: otpPendingPhone, otp: otpCode })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        showAuthError(data.error || "Invalid or expired verification code.");
        if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = "VERIFY OTP →"; }
        return;
      }

      if (otpResendTimer) {
        clearInterval(otpResendTimer);
        otpResendTimer = null;
      }

      if (data.needsProfile) {
        setAuthModalStep("profile", data.maskedPhone || "");
        showAuthSuccess("Mobile verified! Create your permanent Organizer or Player profile below.");
        return;
      }

      if (data.user) {
        setUserFromProfile(data.user);
        document.getElementById("modal-auth")?.classList.remove("show");
        document.getElementById("auth-otp-input").value = "";
        showToast(`Verified as ${currentUser.name} (${isOrganizer() ? "ORGANIZER" : "PLAYER"})`, "success");
        await fetchTournamentsFromSupabase();
        renderLandingFeatured();
        renderManageList();
        if (activeTourneyId) renderActiveWorkspace();
      }
    } catch (err) {
      showAuthError("Verification failed: " + err.message);
      if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = "VERIFY OTP →"; }
    }
    return;
  }

  if (authStep === "profile") {
    const displayName = (document.getElementById("profile-display-name")?.value || "").trim();
    const gamerUid = (document.getElementById("profile-gamer-uid")?.value || "").trim();
    const preferredGame = document.getElementById("profile-preferred-game")?.value || "Free Fire MAX";
    const selectedRole = document.getElementById("profile-selected-role")?.value === "organizer" ? "organizer" : "player";

    if (displayName.length < 2) {
      showAuthError("Display Name must be at least 2 characters.");
      return;
    }
    if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = "SAVING PROFILE..."; }

    try {
      const res = await fetch("/api/auth/complete-profile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          display_name: displayName,
          gamer_uid: gamerUid,
          preferred_game: preferredGame,
          role: selectedRole
        })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        showAuthError(data.error || "Failed to save profile.");
        if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = "FINISH SETUP →"; }
        return;
      }

      if (data.user) {
        setUserFromProfile(data.user);
        document.getElementById("modal-auth")?.classList.remove("show");
        showToast(`Welcome ${currentUser.name}! ${isOrganizer() ? "ORGANIZER" : "PLAYER"} badge active.`, "success");
        await fetchTournamentsFromSupabase();
        renderLandingFeatured();
        renderManageList();
        if (activeTourneyId) renderActiveWorkspace();
      }
    } catch (err) {
      showAuthError("Profile setup error: " + err.message);
      if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = "FINISH SETUP →"; }
    }
  }
}

function renderActiveWorkspace() {
  if (!activeTourneyId) return;
  openWorkspaceWithId(activeTourneyId, true);
}

async function handleSaveAccountProfile() {
  const name = (document.getElementById("acc-edit-name")?.value || "").trim();
  const uid = (document.getElementById("acc-edit-uid")?.value || "").trim();
  const game = document.getElementById("acc-edit-game")?.value || "Free Fire MAX";
  const saveBtn = document.getElementById("btn-save-account-profile");

  if (name.length < 2) {
    showToast("Display Name must be at least 2 characters.", "error");
    return;
  }

  if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = "SAVING..."; }
  try {
    const res = await fetch("/api/auth/complete-profile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify({
        display_name: name,
        gamer_uid: uid,
        preferred_game: game
      })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showToast(data.error || "Could not update profile.", "error");
    } else if (data.user) {
      setUserFromProfile(data.user);
      document.getElementById("modal-account-profile")?.classList.remove("show");
      showToast("Account profile updated.", "success");
    }
  } catch (err) {
    showToast("Network error updating profile.", "error");
  } finally {
    if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = "SAVE PROFILE"; }
  }
}

async function handleLogout() {
  try {
    await fetch("/api/auth/logout", {
      method: "POST",
      credentials: "include"
    });
  } catch (e) {
    console.warn("Logout request warning:", e.message);
  }
  clearUserSessionLocal();
  document.getElementById("modal-account-profile")?.classList.remove("show");
  await fetchTournamentsFromSupabase(true);
  renderLandingFeatured();
  renderManageList();
  if (activeTourneyId) renderActiveWorkspace();
  if (currentView === "view-create") switchView("view-landing");
  showToast("Signed out securely.", "info");
}

(function initAuthAndExplorerListeners() {
  document.getElementById("btn-open-auth")?.addEventListener("click", () => openAuthModal("phone"));
  document.getElementById("btn-open-profile-modal")?.addEventListener("click", () => openAccountProfileModal());
  document.getElementById("btn-close-auth-modal")?.addEventListener("click", () => {
    document.getElementById("modal-auth")?.classList.remove("show");
  });
  document.getElementById("btn-cancel-auth")?.addEventListener("click", () => {
    document.getElementById("modal-auth")?.classList.remove("show");
  });
  document.getElementById("btn-submit-auth")?.addEventListener("click", () => handleAuthSubmit());
  document.getElementById("btn-logout-act")?.addEventListener("click", () => handleLogout());
  document.getElementById("btn-acc-logout")?.addEventListener("click", () => handleLogout());

  document.getElementById("btn-close-account-modal")?.addEventListener("click", () => {
    document.getElementById("modal-account-profile")?.classList.remove("show");
  });
  document.getElementById("btn-cancel-account-modal")?.addEventListener("click", () => {
    document.getElementById("modal-account-profile")?.classList.remove("show");
  });
  document.getElementById("btn-save-account-profile")?.addEventListener("click", () => handleSaveAccountProfile());
  document.getElementById("btn-guard-back-home")?.addEventListener("click", () => switchView("view-landing"));

  document.getElementById("btn-change-otp-phone")?.addEventListener("click", () => {
    setAuthModalStep("phone");
  });
  document.getElementById("btn-resend-otp")?.addEventListener("click", () => {
    if (otpResendCooldown <= 0 && otpPendingPhone) {
      sendMobileOtp(otpPendingPhone);
    }
  });

  // Role selector cards during mandatory onboarding
  document.getElementById("profile-role-selector")?.addEventListener("click", (ev) => {
    const card = ev.target.closest(".role-option-card[data-role]");
    if (!card) return;
    const chosenRole = card.getAttribute("data-role") === "organizer" ? "organizer" : "player";
    const hiddenInput = document.getElementById("profile-selected-role");
    if (hiddenInput) hiddenInput.value = chosenRole;
    document.querySelectorAll("#profile-role-selector .role-option-card").forEach(btn => {
      btn.classList.toggle("active", btn === card);
    });
  });

  // Submit OTP / phone / profile with Enter key
  ["auth-phone-input", "auth-otp-input", "profile-display-name"].forEach(id => {
    document.getElementById(id)?.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        handleAuthSubmit();
      }
    });
  });

  // Arena Explorer Search & Filter Pills
  document.getElementById("arena-search-input")?.addEventListener("input", (ev) => {
    activeArenaSearch = ev.target.value || "";
    renderLandingFeatured();
  });
  document.getElementById("arena-filter-pills")?.addEventListener("click", (ev) => {
    const pill = ev.target.closest(".filter-pill[data-arena-filter], .filter-pill[data-filter]");
    if (!pill) return;
    activeArenaFilter = pill.getAttribute("data-arena-filter") || pill.getAttribute("data-filter") || "all";
    document.querySelectorAll("#arena-filter-pills .filter-pill").forEach(p => {
      const isSelected = p === pill;
      p.classList.toggle("active", isSelected);
      p.setAttribute("aria-pressed", isSelected ? "true" : "false");
    });
    renderLandingFeatured();
  });
})();

(function() {
  const targetEl = document.getElementById("ws-tab-overview");
  if (targetEl != null) {
    targetEl.addEventListener('click', function(event) {
      switchWsTab("panel-ws-overview");
    });
  }
})();

(function() {
  const targetEl = document.getElementById("ws-tab-teams");
  if (targetEl != null) {
    targetEl.addEventListener('click', function(event) {
      switchWsTab("panel-ws-teams");
    });
  }
})();

(function() {
  const targetEl = document.getElementById("ws-tab-matches");
  if (targetEl != null) {
    targetEl.addEventListener('click', function(event) {
      switchWsTab("panel-ws-matches");
    });
  }
})();

(function() {
  const targetEl = document.getElementById("ws-tab-match-standings");
  if (targetEl != null) {
    targetEl.addEventListener('click', function(event) {
      switchWsTab("panel-ws-match-standings");
    });
  }
})();

(function() {
  const targetEl = document.getElementById("ws-tab-overall-standings");
  if (targetEl != null) {
    targetEl.addEventListener('click', function(event) {
      switchWsTab("panel-ws-overall-standings");
    });
  }
})();

(function() {
  const targetEl = document.getElementById("ws-tab-points-rules");
  if (targetEl != null) {
    targetEl.addEventListener('click', function(event) {
      switchWsTab("panel-ws-points-rules");
    });
  }
})();

(function() {
  const targetEl = document.getElementById("ws-tab-exports");
  if (targetEl != null) {
    targetEl.addEventListener('click', function(event) {
      switchWsTab("panel-ws-exports");
    });
  }
})();

(function() {
  const targetEl = document.getElementById("link-view-full-overall");
  if (targetEl != null) {
    targetEl.addEventListener('click', function(event) {
      switchWsTab("panel-ws-overall-standings");
    });
  }
})();

(function() {
  const targetEl = document.getElementById("quick-act-add-team");
  if (targetEl != null) {
    targetEl.addEventListener('click', function(event) {
      const activeT = getActiveTourney();
      if (!activeT || !isTourneyOwner(activeT)) {
        showToast("⛔ Permission Denied: Only the tournament organizer can add squads.");
        return;
      }
      currentTeamModalContext = "workspace";
      switchWsTab("panel-ws-teams");
      document.getElementById("edit-team-idx").value = "-1";
      document.getElementById("team-input-slot").value = String(activeT.teams.length + 1);
      document.getElementById("team-input-tag").value = "";
      document.getElementById("team-input-name").value = "";
      document.getElementById("team-input-captain").value = "";
      const poolSelect = document.getElementById("team-input-pool");
      if (poolSelect) {
        const pools = getTourneyPools(activeT);
        let opts = `<option value="">⚪ Unassigned / General Pool</option>`;
        pools.forEach(p => {
          opts += `<option value="${escapeHtml(p.id)}">● ${escapeHtml(p.name)}</option>`;
        });
        poolSelect.innerHTML = opts;
      }
      document.getElementById("modal-team-title").textContent = "ADD NEW SQUAD";
      document.getElementById("modal-team-edit").classList.add('show');
    });
  }
})();

(function() {
  const targetEl = document.getElementById("quick-act-new-match");
  if (targetEl != null) {
    targetEl.addEventListener('click', function(event) {
      switchWsTab("panel-ws-matches");
      document.getElementById("modal-match-edit").classList.add('show');
    });
  }
})();

(function() {
  const targetEl = document.getElementById("quick-act-edit-points");
  if (targetEl != null) {
    targetEl.addEventListener('click', function(event) {
      switchWsTab("panel-ws-match-standings");
    });
  }
})();

(function() {
  const targetEl = document.getElementById("quick-act-download-csv");
  if (targetEl != null) {
    targetEl.addEventListener('click', function(event) {
      downloadTournamentCSV('overall');
    });
  }
})();

(function() {
  const targetEl = document.getElementById("btn-export-full-csv");
  if (targetEl != null) {
    targetEl.addEventListener('click', function(event) {
      downloadTournamentCSV('overall');
    });
  }
})();

(function() {
  const targetEl = document.getElementById("btn-export-match-csv");
  if (targetEl != null) {
    targetEl.addEventListener('click', function(event) {
      downloadTournamentCSV('match');
    });
  }
})();

(function() {
  const targetEl = document.getElementById("btn-export-text-report");
  if (targetEl != null) {
    targetEl.addEventListener('click', function(event) {
      copyTextLeaderboardReport();
    });
  }
})();

(function() {
  const targetEl = document.getElementById("btn-download-canvas-img");
  if (targetEl != null) {
    targetEl.addEventListener('click', function(event) {
      downloadCanvasPoster();
    });
  }
})();

(function() {
  const targetEl = document.getElementById("btn-copy-canvas-img");
  if (targetEl != null) {
    targetEl.addEventListener('click', function(event) {
      copyCanvasPosterToClipboard();
    });
  }
})();

(function() {
  const targetEl = document.getElementById("export-target-select");
  if (targetEl != null) {
    targetEl.addEventListener('change', function(event) {
      activeExportTarget = this.value;
      renderEsportsStandingsCanvas();
    });
  }
})();

(function() {
  const filterPills = document.getElementById("template-filter-pills");
  if (filterPills != null) {
    filterPills.addEventListener('click', function(event) {
      const btn = event.target.closest('.pill-btn');
      if (btn && btn.dataset.filter) {
        filterPills.querySelectorAll('.pill-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        activeTemplateFilter = btn.dataset.filter;
        renderTemplateSelectorGrid();
      }
    });
  }
})();

let newTourneyInitialSquads = [
  { slot: 1, name: "Shadow Ninjas", tag: "SNE", captain: "Kiryu_FF (UID: 77489210)", players: [{ name: "Kiryu_FF", uid: "77489210", role: "IGL" }] },
  { slot: 2, name: "Aero Esports", tag: "AERO", captain: "Aero_Alpha (UID: 66120101)", players: [{ name: "Aero_Alpha", uid: "66120101", role: "IGL" }] }
];
let currentTeamModalContext = "workspace"; // 'workspace' or 'create'

function renderCreateTourneySquads() {
  const container = document.getElementById("create-squads-preview-list");
  if (!container) return;

  if (newTourneyInitialSquads.length === 0) {
    container.innerHTML = `<div style="padding:16px; text-align:center; color:#94a3b8; font-size:12px; font-weight:700;">No initial squads registered yet. Click '+ ADD INITIAL SQUAD' above to add teams.</div>`;
    return;
  }

  let html = "";
  newTourneyInitialSquads.forEach((sq, idx) => {
    html += `
      <div class="squad-item-row" style="display:flex; justify-content:space-between; align-items:center; gap:12px;">
        <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap;">
          <span class="squad-slot-tag">SLOT ${Number(sq.slot) || (idx + 1)}</span>
          <span class="squad-name-tag">${escapeHtml(sq.name)} (Tag: ${escapeHtml(sq.tag || "N/A")})</span>
          <span class="squad-roster-summary">${escapeHtml(sq.captain || "Captain TBD")}</span>
        </div>
        <button type="button" class="btn-row-del" data-vtx-action="remove-draft-squad" data-idx="${idx}" title="Remove Squad">REMOVE</button>
      </div>
    `;
  });
  container.innerHTML = html;
}

window.removeInitialSquadFromDraft = function(idx) {
  if (idx >= 0 && idx < newTourneyInitialSquads.length) {
    const removed = newTourneyInitialSquads.splice(idx, 1);
    renderCreateTourneySquads();
    showToast("🗑️ Removed initial squad '" + (removed[0]?.name || "") + "'");
  }
};

(function() {
  const targetEl = document.getElementById("btn-add-quick-team");
  if (targetEl != null) {
    targetEl.addEventListener('click', function(event) {
      currentTeamModalContext = "create";
      document.getElementById("edit-team-idx").value = "-999";
      document.getElementById("team-input-slot").value = String(newTourneyInitialSquads.length + 1);
      document.getElementById("team-input-tag").value = "";
      document.getElementById("team-input-name").value = "";
      document.getElementById("team-input-captain").value = "";
      document.getElementById("modal-team-title").textContent = "ADD INITIAL SQUAD (CREATOR)";
      document.getElementById("modal-team-edit").classList.add('show');
    });
  }
})();

(function() {
  const targetEl = document.getElementById("btn-open-add-team-modal");
  if (targetEl != null) {
    targetEl.addEventListener('click', function(event) {
      currentTeamModalContext = "workspace";
      const activeT = getActiveTourney();
      document.getElementById("edit-team-idx").value = "-1";
      document.getElementById("team-input-slot").value = String(activeT ? activeT.teams.length + 1 : 1);
      document.getElementById("team-input-tag").value = "";
      document.getElementById("team-input-name").value = "";
      document.getElementById("team-input-captain").value = "";

      const poolSelect = document.getElementById("team-input-pool");
      if (poolSelect && activeT) {
        const pools = getTourneyPools(activeT);
        let opts = `<option value="">⚪ Unassigned / General Pool</option>`;
        pools.forEach(p => {
          opts += `<option value="${p.id}">● ${p.name}</option>`;
        });
        poolSelect.innerHTML = opts;
      }

      document.getElementById("modal-team-title").textContent = "ADD NEW SQUAD";
      document.getElementById("modal-team-edit").classList.add('show');
    });
  }
})();

(function() {
  const targetEl = document.getElementById("btn-close-team-modal");
  if (targetEl != null) {
    targetEl.addEventListener('click', function(event) {
      document.getElementById("modal-team-edit").classList.remove('show');
    });
  }
})();

(function() {
  const targetEl = document.getElementById("btn-cancel-team");
  if (targetEl != null) {
    targetEl.addEventListener('click', function(event) {
      document.getElementById("modal-team-edit").classList.remove('show');
    });
  }
})();

(function() {
  const targetEl = document.getElementById("btn-save-team");
  if (targetEl != null) {
    targetEl.addEventListener('click', function(event) {
      let editIdx = Number((document.getElementById("edit-team-idx") || {}).value);
      let slotVal = Number((document.getElementById("team-input-slot") || {}).value) || 1;
      let tagVal = (document.getElementById("team-input-tag") || {}).value?.trim() || "";
      let nameVal = (document.getElementById("team-input-name") || {}).value?.trim() || "";
      let capVal = (document.getElementById("team-input-captain") || {}).value?.trim() || "";
      let poolVal = (document.getElementById("team-input-pool") || {}).value || null;

      if (!nameVal) nameVal = "Squad #" + slotVal;
      if (!tagVal) tagVal = nameVal.substring(0, 4).toUpperCase();
      if (!capVal) capVal = "Captain " + nameVal;

      if (currentTeamModalContext === "create" || editIdx === -999) {
        newTourneyInitialSquads.push({
          slot: slotVal,
          tag: tagVal,
          name: nameVal,
          captain: capVal,
          poolId: poolVal,
          players: [{ name: capVal.split(" ")[0] || nameVal, uid: String(Math.floor(10000000 + Math.random() * 90000000)), role: "IGL" }]
        });
        renderCreateTourneySquads();
        showToast("✓ Squad '" + nameVal + "' added to initial roster!");
        document.getElementById("modal-team-edit").classList.remove('show');
        return;
      }

      let activeT = getActiveTourney();
      if (!activeT) return;
      if (!isTourneyOwner(activeT)) {
        showToast("⛔ Permission Denied: Only the tournament organizer can add or edit squads.");
        return;
      }

      if (editIdx >= 0 && activeT.teams[editIdx]) {
        activeT.teams[editIdx].slot = slotVal;
        activeT.teams[editIdx].tag = tagVal;
        activeT.teams[editIdx].name = nameVal;
        activeT.teams[editIdx].captain = capVal;
        activeT.teams[editIdx].poolId = poolVal;
        showToast("✓ Squad " + nameVal + " updated!");
      } else {
        activeT.teams.push({
          slot: slotVal,
          tag: tagVal,
          name: nameVal,
          captain: capVal,
          poolId: poolVal,
          players: [{ name: capVal.split(" ")[0] || nameVal, uid: String(Math.floor(10000000 + Math.random() * 90000000)), role: "IGL" }]
        });
        showToast("✓ Squad " + nameVal + " added to Slot " + slotVal + "!");
      }
      saveStateToStorage();
      renderWorkspaceOverview();
      renderWorkspacePools();
      renderWorkspaceTeams();
      renderWorkspaceMatchStandings();
      renderWorkspaceOverallStandings();
      document.getElementById("modal-team-edit").classList.remove('show');
    });
  }
})();

(function() {
  const targetEl = document.getElementById("btn-close-player-modal");
  if (targetEl != null) {
    targetEl.addEventListener('click', function(event) {
      document.getElementById("modal-player-edit").classList.remove('show');
    });
  }
})();

(function() {
  const targetEl = document.getElementById("btn-cancel-player");
  if (targetEl != null) {
    targetEl.addEventListener('click', function(event) {
      document.getElementById("modal-player-edit").classList.remove('show');
    });
  }
})();

(function() {
  const targetEl = document.getElementById("btn-save-player");
  if (targetEl != null) {
    targetEl.addEventListener('click', function(event) {
      let activeT = getActiveTourney();
      if (!activeT) return;
      if (!isTourneyOwner(activeT)) {
        showToast("⛔ Permission Denied: Only the tournament organizer can edit players.");
        return;
      }
      let tIdx = Number(document.getElementById("edit-player-team-idx").value);
      let pIdx = Number(document.getElementById("edit-player-idx").value);
      let pName = document.getElementById("player-input-name").value;
      let pUid = document.getElementById("player-input-uid").value;
      let pRole = document.getElementById("player-input-role").value;
      if (pName == "") {
        pName = "Striker_99";
      }
      if (pUid == "") {
        pUid = String(Math.floor(10000000 + Math.random() * 90000000));
      }
      if (activeT.teams[tIdx] != undefined) {
        if (pIdx >= 0) {
          activeT.teams[tIdx].players[pIdx].name = pName;
          activeT.teams[tIdx].players[pIdx].uid = pUid;
          activeT.teams[tIdx].players[pIdx].role = pRole;
          showToast("✓ Player " + pName + " updated!");
        } else {
          activeT.teams[tIdx].players.push({ name: pName, uid: pUid, role: pRole });
          showToast("✓ Added " + pName + " to " + activeT.teams[tIdx].name + " roster!");
        }
        saveStateToStorage();
        renderWorkspaceTeams();
        document.getElementById("modal-player-edit").classList.remove('show');
      }
    });
  }
})();

(function() {
  const targetEl = document.getElementById("btn-open-add-match-modal");
  if (targetEl != null) {
    targetEl.addEventListener('click', function(event) {
      let activeT = getActiveTourney();
      if (!activeT || !isTourneyOwner(activeT)) {
        showToast("⛔ Permission Denied: Only the tournament organizer can add matches.");
        return;
      }

      const matchPoolSelect = document.getElementById("match-input-pool");
      if (matchPoolSelect && activeT) {
        const pools = getTourneyPools(activeT);
        let opts = `<option value="all">All Squads / General Lobby</option>`;
        pools.forEach(p => {
          opts += `<option value="${p.id}">● ${p.name}</option>`;
        });
        matchPoolSelect.innerHTML = opts;
      }

      document.getElementById("modal-match-edit").classList.add('show');
    });
  }
})();

(function() {
  const targetEl = document.getElementById("btn-close-match-modal");
  if (targetEl != null) {
    targetEl.addEventListener('click', function(event) {
      document.getElementById("modal-match-edit").classList.remove('show');
    });
  }
})();

(function() {
  const targetEl = document.getElementById("btn-cancel-match");
  if (targetEl != null) {
    targetEl.addEventListener('click', function(event) {
      document.getElementById("modal-match-edit").classList.remove('show');
    });
  }
})();

(function() {
  const targetEl = document.getElementById("btn-save-match");
  if (targetEl != null) {
    targetEl.addEventListener('click', function(event) {
      let activeT = getActiveTourney();
      if (!activeT) return;
      if (!isTourneyOwner(activeT)) {
        showToast("⛔ Permission Denied: Only the tournament organizer can create matches.");
        return;
      }
      let mTitle = document.getElementById("match-input-title").value;
      let mMap = document.getElementById("match-input-map").value;
      let mTime = document.getElementById("match-input-time").value;
      let mRoomId = document.getElementById("match-input-room-id").value;
      let mPass = document.getElementById("match-input-room-pass").value;
      let mPool = (document.getElementById("match-input-pool") || {}).value || "all";

      if (mTitle == "") {
        mTitle = "Match " + (activeT.matches.length + 1) + " - " + mMap;
      }
      if (mRoomId == "") {
        mRoomId = String(Math.floor(1000000 + Math.random() * 9000000));
      }
      if (mPass == "") {
        mPass = "VORTEX2026";
      }
      const nextMatchId = activeT.matches.length > 0
        ? Math.max(...activeT.matches.map(m => Number(m.id) || 0)) + 1
        : 1;
      activeT.matches.push({
        id: nextMatchId,
        title: mTitle,
        map: mMap,
        time: mTime,
        roomId: mRoomId,
        roomPass: mPass,
        poolId: mPool,
        status: "SCHEDULED",
        scores: []
      });
      saveStateToStorage();
      renderWorkspaceOverview();
      renderWorkspaceMatches();
      renderWorkspaceMatchStandings();
      document.getElementById("modal-match-edit").classList.remove('show');
      showToast("🎮 Custom Match scheduled & Room ID " + mRoomId + " generated!");
    });
  }
})();

(function() {
  const targetEl = document.getElementById("btn-close-team-matches-modal");
  if (targetEl != null) {
    targetEl.addEventListener('click', function(event) {
      document.getElementById("modal-team-matches-edit").classList.remove('show');
    });
  }
})();

(function() {
  const targetEl = document.getElementById("btn-cancel-team-matches");
  if (targetEl != null) {
    targetEl.addEventListener('click', function(event) {
      document.getElementById("modal-team-matches-edit").classList.remove('show');
    });
  }
})();

(function() {
  const targetEl = document.getElementById("btn-save-team-matches");
  if (targetEl != null) {
    targetEl.addEventListener('click', function(event) {
      saveTeamAllMatches();
    });
  }
})();

(function() {
  const targetEl = document.getElementById("btn-ws-save-match-results");
  if (targetEl != null) {
    targetEl.addEventListener('click', function(event) {
      let activeT = getActiveTourney();
      if (!activeT) return;
      if (!isTourneyOwner(activeT)) {
        showToast("⛔ Permission Denied: Only the tournament organizer can save match scores.");
        return;
      }
      saveStateToStorage(true);
      renderWorkspaceOverallStandings();
      renderWorkspaceOverview();
      showToast("💾 Match scores saved and synced to cloud!");
    });
  }
})();

(function() {
  const targetEl = document.getElementById("btn-ws-publish-match");
  if (targetEl != null) {
    targetEl.addEventListener('click', function(event) {
      let activeT = getActiveTourney();
      if (!activeT) return;
      if (!isTourneyOwner(activeT)) {
        showToast("⛔ Permission Denied: Only the tournament organizer can publish matches.");
        return;
      }
      if (activeT.matches[activeMatchIdx] != undefined) {
        activeT.matches[activeMatchIdx].status = "COMPLETED";
        createStandingsCheckpoint("Snapshot After " + activeT.matches[activeMatchIdx].title);
        saveStateToStorage();
        renderWorkspaceOverview();
        renderWorkspaceMatches();
        renderWorkspaceMatchStandings();
        renderWorkspaceOverallStandings();
        showToast("📢 Match published and official standings checkpoint created!");
      }
    });
  }
})();

(function() {
  const targetEl = document.getElementById("btn-ws-create-checkpoint");
  if (targetEl != null) {
    targetEl.addEventListener('click', function(event) {
      createStandingsCheckpoint("Manual Standings Checkpoint");
    });
  }
})();

(function() {
  const targetEl = document.getElementById("btn-ws-open-revert-modal");
  if (targetEl != null) {
    targetEl.addEventListener('click', function(event) {
      let activeT = getActiveTourney();
      if (!activeT || !isTourneyOwner(activeT)) {
        showToast("⛔ Permission Denied: Only the tournament organizer can restore checkpoints.");
        return;
      }
      renderRevertModalList();
      document.getElementById("modal-revert-standings").classList.add('show');
    });
  }
})();

(function() {
  const targetEl = document.getElementById("btn-close-revert-modal");
  if (targetEl != null) {
    targetEl.addEventListener('click', function(event) {
      document.getElementById("modal-revert-standings").classList.remove('show');
    });
  }
})();

(function() {
  const targetEl = document.getElementById("btn-cancel-revert");
  if (targetEl != null) {
    targetEl.addEventListener('click', function(event) {
      document.getElementById("modal-revert-standings").classList.remove('show');
    });
  }
})();

(function() {
  const targetEl = document.getElementById("btn-ws-save-point-rules");
  if (targetEl != null) {
    targetEl.addEventListener('click', function(event) {
      let activeT = getActiveTourney();
      if (!activeT) return;
      if (!isTourneyOwner(activeT)) {
        showToast("⛔ Permission Denied: Only the tournament organizer can change point rules.");
        return;
      }
      activeT.killMultiplier = Number(document.getElementById("ws-rules-kill-pts").value) || 1;
      const newSlots = Number((document.getElementById("ws-rules-slots") || {}).value);
      if (newSlots && newSlots >= 2) {
        activeT.slots = newSlots;
      }
      const dlVal = (document.getElementById("ws-rules-deadline") || {}).value;
      if (dlVal !== undefined) {
        activeT.registrationDeadline = dlVal || "";
      }
      const slotCount = Math.max(12, Number(activeT.slots) || 12);
      const newPlacement = {};
      for (let r = 1; r <= slotCount; r++) {
        const inp = document.getElementById("ws-pt-rank-" + r);
        newPlacement[String(r)] = inp ? (Number(inp.value) || 0) : (activeT.placementPoints?.[String(r)] || 0);
      }
      activeT.placementPoints = newPlacement;
      saveStateToStorage();
      renderWorkspaceOverview();
      renderWorkspaceTeams();
      renderWorkspaceMatchStandings();
      renderWorkspaceOverallStandings();
      renderLandingFeatured();
      renderManageList();
      showToast("✓ Point system rules & max " + activeT.slots + " slots updated!", "success");
    });
  }
})();

(function() {
  const targetEl = document.getElementById("btn-submit-create-tourney");
  if (targetEl != null) {
    targetEl.addEventListener('click', async function(event) {
      if (!currentUser || !currentUser.loggedIn) {
        showToast("Please sign in with your Mobile Number & OTP first.", "info");
        openAuthModal("phone");
        return;
      }
      if (!isOrganizer()) {
        showToast("Permission Denied: Only verified Organizer accounts can create tournaments.", "error");
        updateHeaderAuthUI();
        return;
      }

      let tTitle = document.getElementById("new-tourney-title").value?.trim();
      let tGame = document.getElementById("new-tourney-game").value;
      let tFormat = document.getElementById("new-tourney-format").value;
      let tSlots = Math.min(64, Math.max(2, Number(document.getElementById("new-tourney-slots").value) || 12));
      let tPrize = document.getElementById("new-tourney-prize").value?.trim();
      let tMaps = document.getElementById("new-tourney-maps").value?.trim();
      let tWhatsapp = document.getElementById("new-tourney-whatsapp")?.value?.trim() || "";
      let tDiscord = document.getElementById("new-tourney-discord")?.value?.trim() || "";
      let tDeadline = document.getElementById("new-tourney-deadline")?.value || "";
      let tEntryType = document.getElementById("new-tourney-entry-type")?.value === "PAID" ? "PAID" : "FREE";
      let tEntryFee = Number(document.getElementById("new-tourney-fee")?.value) || 0;
      let tUpiId = document.getElementById("new-tourney-upi-id")?.value?.trim() || "";
      let tUpiName = document.getElementById("new-tourney-upi-name")?.value?.trim() || "VORTEX ESPORTS";
      let tKillMultiplier = Number(document.getElementById("new-pts-kill").value) || 1;
      let customPlacementMap = {
        "1": Number(document.getElementById("pt-rank-1").value) || 12,
        "2": Number(document.getElementById("pt-rank-2").value) || 9,
        "3": Number(document.getElementById("pt-rank-3").value) || 8,
        "4": Number(document.getElementById("pt-rank-4").value) || 7,
        "5": Number(document.getElementById("pt-rank-5").value) || 6,
        "6": Number(document.getElementById("pt-rank-6").value) || 5,
        "7": Number(document.getElementById("pt-rank-7").value) || 4,
        "8": Number(document.getElementById("pt-rank-8").value) || 3,
        "9": Number(document.getElementById("pt-rank-9").value) || 2,
        "10": Number(document.getElementById("pt-rank-10").value) || 1,
        "11": Number(document.getElementById("pt-rank-11").value) || 0,
        "12": Number(document.getElementById("pt-rank-12").value) || 0
      };

      if (!tTitle) tTitle = "VORTEX CLASH TOURNAMENT S1";
      if (!tPrize) tPrize = "₹15,000";
      if (!tMaps) tMaps = "Bermuda, Purgatory, Kalahari";

      if (tEntryType === "PAID") {
        if (!tEntryFee || tEntryFee < 1) {
          showToast("Please enter a valid entry fee amount for a paid tournament.", "error");
          return;
        }
        if (!tUpiId || !/^[a-zA-Z0-9._-]{2,}@[a-zA-Z0-9.-]{2,}$/.test(tUpiId)) {
          showToast("Please enter a valid Organizer UPI ID (e.g. yourname@upi).", "error");
          return;
        }
      }

      const clientUid = "c_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8);
      const initialTeams = Array.isArray(newTourneyInitialSquads) && newTourneyInitialSquads.length > 0
        ? JSON.parse(JSON.stringify(newTourneyInitialSquads))
        : [];

      const draftTourney = {
        id: "pending_" + clientUid,
        _clientUid: clientUid,
        _localOwnerId: currentUser.id,
        title: tTitle,
        game: tGame,
        format: tFormat,
        maps: tMaps,
        slots: tSlots,
        prize: tPrize,
        entryType: tEntryType,
        entryFee: tEntryType === "PAID" ? tEntryFee : 0,
        upiId: tEntryType === "PAID" ? tUpiId : "",
        upiName: tUpiName,
        status: "LIVE",
        statusClass: "live",
        killMultiplier: tKillMultiplier,
        placementPoints: customPlacementMap,
        whatsappLink: tWhatsapp,
        discordLink: tDiscord,
        registrationDeadline: tDeadline,
        user_id: currentUser.id,
        creatorName: currentUser.name || "Organizer",
        teams: initialTeams,
        matches: [{
          id: 1,
          title: "Match 1 - " + (tMaps.split(",")[0] || "Bermuda").trim(),
          map: (tMaps.split(",")[0] || "Bermuda").trim(),
          time: "8:00 PM IST",
          roomId: String(Math.floor(1000000 + Math.random() * 9000000)),
          roomPass: "VORTEX2026",
          status: "SCHEDULED",
          scores: []
        }],
        checkpoints: []
      };

      const origText = targetEl.textContent;
      targetEl.disabled = true;
      targetEl.textContent = "PUBLISHING...";
      try {
        tournamentsDb.unshift(draftTourney);
        const insertedId = await insertNewTourneyToSupabase(draftTourney);
        if (!insertedId) {
          tournamentsDb = tournamentsDb.filter(t => t !== draftTourney);
          saveStateToStorage(false);
          return;
        }
        saveStateToStorage(false);
        renderLandingFeatured();
        renderManageList();
        openWorkspaceWithId(insertedId);
        showToast("Tournament '" + tTitle + "' published with " + initialTeams.length + " initial squads.", "success");
      } finally {
        targetEl.disabled = false;
        targetEl.textContent = origText;
      }
    });
  }
})();

function updateGmailConnectionUI() {
  const email = (typeof localStorage !== "undefined") ? localStorage.getItem("vortex_gmail_connected") : null;
  const txtEl = document.getElementById("cloud-connected-email-txt");
  const badge = document.getElementById("cloud-bot-status-badge");
  const btn = document.getElementById("btn-cloud-connect-google");
  if (email && txtEl) {
    txtEl.innerHTML = `Connected Account: <strong style="color:#38bdf8;">${escapeHtml(email)}</strong> (24/7 Cloud Sync Active)`;
    if (badge) {
      badge.textContent = "🟢 CLOUD AUTO-VERIFY ACTIVE";
      badge.style.background = "#052e16";
      badge.style.color = "#34d399";
    }
    if (btn) btn.textContent = "✓ GMAIL CONNECTED";
  } else if (txtEl) {
    txtEl.textContent = "Sync Bank & PhonePe credit alerts directly via Cloud";
    if (badge) {
      badge.textContent = "🟢 24/7 CLOUD READY";
      badge.style.background = "#052e16";
      badge.style.color = "#34d399";
    }
    if (btn) btn.textContent = "⚡ CONNECT GMAIL";
  }
}

function handleUrlRouting() {
  try {
    updateGmailConnectionUI();
    if (typeof window === "undefined" || !window.location.search) return;
    const params = new URLSearchParams(window.location.search);
    const tourneyParam = params.get("tourney");
    const actionParam = params.get("action");

    if (actionParam === "gmail_connected") {
      const rawEmail = params.get("email") || (currentUser?.email || "");
      const safeEmail = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(rawEmail) ? rawEmail : "connected_organizer@gmail.com";
      localStorage.setItem("vortex_gmail_connected", safeEmail);
      updateGmailConnectionUI();
      showToast("🟢 Google Account (" + safeEmail + ") connected! 24/7 Cloud Auto-Verify is active.");
    } else if (actionParam === "gmail_error") {
      const errDetail = params.get("error") || "Authorization failed";
      showToast("⚠️ Gmail connection failed: " + errDetail);
    }

    if (tourneyParam) {
      const tourney = tournamentsDb.find(t => String(t.id) === String(tourneyParam));
      if (tourney) {
        openWorkspaceWithId(tourney.id);

        const regSquad = getUserRegisteredSquadForTourney(tourney);
        const deadlinePassed = isDeadlinePassed(tourney);

        if (actionParam === "register") {
          if (regSquad) {
            showToast("👋 Welcome back! You are registered in " + tourney.title + " (Slot #" + regSquad.squad.slot + ")");
          } else if (deadlinePassed) {
            showToast("🔒 Registration Closed: The deadline for this tournament has passed.");
          } else if (tourney.teams.length >= tourney.slots) {
            showToast("⚠️ Registration Closed: All " + tourney.slots + " squad slots are filled!");
          } else {
            openSquadRegistrationModal(tourney.id);
            showToast("📝 Enter your squad details to register for " + tourney.title);
          }
        }
      }
    }
  } catch (err) {
    console.warn("URL routing notice:", err);
  }
}

// Wire Registration Modals & Share Modal
(function() {
  const regBtn = document.getElementById("btn-submit-registration");
  if (regBtn) regBtn.addEventListener('click', handleSquadRegistrationSubmit);

  const closeRegBtn = document.getElementById("btn-close-reg-modal");
  if (closeRegBtn) closeRegBtn.addEventListener('click', () => document.getElementById("modal-squad-registration").classList.remove('show'));

  const cancelRegBtn = document.getElementById("btn-cancel-reg");
  if (cancelRegBtn) cancelRegBtn.addEventListener('click', () => document.getElementById("modal-squad-registration").classList.remove('show'));

  const closeSuccBtn = document.getElementById("btn-close-succ-modal");
  if (closeSuccBtn) closeSuccBtn.addEventListener('click', () => {
    document.getElementById("modal-registration-success").classList.remove('show');
    const targetId = (document.getElementById("reg-target-tourney-id") || {}).value || activeTourneyId;
    openWorkspaceWithId(targetId);
  });

  const wsRegBtn = document.getElementById("ws-btn-register-squad");
  if (wsRegBtn) wsRegBtn.addEventListener('click', () => openSquadRegistrationModal(activeTourneyId));

  // Wire Share Modals
  const wsShareBtn = document.getElementById("ws-btn-share-tourney");
  if (wsShareBtn) wsShareBtn.addEventListener('click', () => openShareTourneyModal(activeTourneyId));

  const copyShareBtn = document.getElementById("btn-copy-share-link");
  if (copyShareBtn) {
    copyShareBtn.addEventListener('click', function() {
      const inputEl = document.getElementById("share-link-input");
      if (inputEl) {
        inputEl.select();
        inputEl.setSelectionRange(0, 99999);
        navigator.clipboard.writeText(inputEl.value).then(() => {
          showToast("📋 Tournament registration link copied to clipboard!", "success");
        }).catch(() => {
          document.execCommand('copy');
          showToast("📋 Tournament link copied!", "success");
        });
      }
    });
  }

  const closeShareBtn = document.getElementById("btn-close-share-modal");
  if (closeShareBtn) closeShareBtn.addEventListener('click', () => document.getElementById("modal-share-tourney").classList.remove('show'));

  // Wire Delete Modals
  const wsDelBtn = document.getElementById("ws-btn-delete-tourney");
  if (wsDelBtn) wsDelBtn.addEventListener('click', () => openDeleteTourneyModal(activeTourneyId));

  const confirmDelBtn = document.getElementById("btn-confirm-delete-tourney");
  if (confirmDelBtn) confirmDelBtn.addEventListener('click', confirmDeleteTourney);

  const closeDelBtn = document.getElementById("btn-close-del-modal");
  if (closeDelBtn) closeDelBtn.addEventListener('click', () => document.getElementById("modal-delete-confirm").classList.remove('show'));

  const cancelDelBtn = document.getElementById("btn-cancel-del");
  if (cancelDelBtn) cancelDelBtn.addEventListener('click', () => document.getElementById("modal-delete-confirm").classList.remove('show'));

  // Wire Pool & Group System Listeners
  const wsTabPoolsBtn = document.getElementById("ws-tab-pools");
  if (wsTabPoolsBtn) {
    wsTabPoolsBtn.addEventListener('click', () => {
      switchWsTab("panel-ws-pools");
    });
  }

  const openCreatePoolBtn = document.getElementById("btn-open-create-pool-modal");
  if (openCreatePoolBtn) {
    openCreatePoolBtn.addEventListener('click', () => {
      window.vortexOpenCreatePoolModal();
    });
  }

  const closePoolBtn = document.getElementById("btn-close-pool-modal");
  if (closePoolBtn) {
    closePoolBtn.addEventListener('click', () => {
      document.getElementById("modal-create-pool").classList.remove("show");
    });
  }

  const cancelPoolBtn = document.getElementById("btn-cancel-pool");
  if (cancelPoolBtn) {
    cancelPoolBtn.addEventListener('click', () => {
      document.getElementById("modal-create-pool").classList.remove("show");
    });
  }

  const submitCreatePoolBtn = document.getElementById("btn-submit-create-pool");
  if (submitCreatePoolBtn) {
    submitCreatePoolBtn.addEventListener('click', () => {
      const activeT = getActiveTourney();
      if (!activeT || !isTourneyOwner(activeT)) {
        showToast("⛔ Permission Denied: Only organizer can create pools.");
        return;
      }
      const name = (document.getElementById("new-pool-name") || {}).value?.trim();
      const slots = Number((document.getElementById("new-pool-slots") || {}).value) || 12;
      const color = (document.getElementById("new-pool-color") || {}).value || "#00f0ff";

      if (!name) {
        showToast("⚠️ Please enter a valid pool name (e.g. Pool A, Semi-Finals).");
        return;
      }

      if (!Array.isArray(activeT.pools)) activeT.pools = [];
      const newPoolId = "pool_" + Date.now();
      activeT.pools.push({
        id: newPoolId,
        name: name,
        slots: slots,
        color: color
      });

      saveStateToStorage();
      renderWorkspacePools();
      renderWorkspaceTeams();
      document.getElementById("modal-create-pool").classList.remove("show");
      showToast("🏊 Pool '" + name + "' created successfully!");
    });
  }

  const autoDistributeBtn = document.getElementById("btn-auto-distribute-pools");
  if (autoDistributeBtn) {
    autoDistributeBtn.addEventListener('click', () => {
      autoDistributeSquadsAcrossPools();
    });
  }

  const shufflePoolsBtn = document.getElementById("btn-shuffle-pools");
  if (shufflePoolsBtn) {
    shufflePoolsBtn.addEventListener('click', () => {
      shuffleSquadsAcrossPools();
    });
  }

  const closeMovePoolBtn = document.getElementById("btn-close-move-pool-modal");
  if (closeMovePoolBtn) {
    closeMovePoolBtn.addEventListener('click', () => {
      document.getElementById("modal-move-squad-pool").classList.remove("show");
    });
  }

  const cancelMovePoolBtn = document.getElementById("btn-cancel-move-pool");
  if (cancelMovePoolBtn) {
    cancelMovePoolBtn.addEventListener('click', () => {
      document.getElementById("modal-move-squad-pool").classList.remove("show");
    });
  }

  const confirmMovePoolBtn = document.getElementById("btn-confirm-move-pool");
  if (confirmMovePoolBtn) {
    confirmMovePoolBtn.addEventListener('click', () => {
      const activeT = getActiveTourney();
      if (!activeT || !isTourneyOwner(activeT)) {
        showToast("⛔ Permission Denied: Only organizer can assign squads.");
        return;
      }
      const teamIdx = Number((document.getElementById("move-pool-team-idx") || {}).value);
      const targetPoolId = (document.getElementById("select-target-pool") || {}).value || null;

      if (teamIdx >= 0 && activeT.teams[teamIdx]) {
        activeT.teams[teamIdx].poolId = targetPoolId;
        const pools = getTourneyPools(activeT);
        const targetPool = pools.find(p => p.id === targetPoolId);
        const poolName = targetPool ? targetPool.name : "Unassigned";
        saveStateToStorage();
        renderWorkspacePools();
        renderWorkspaceTeams();
        document.getElementById("modal-move-squad-pool").classList.remove("show");
        showToast("🎯 Squad '" + activeT.teams[teamIdx].name + "' moved to " + poolName + "!");
      }
    });
  }

  // Wire Paid Entry & UTR Verification Listeners
  const wsTabPaymentsBtn = document.getElementById("ws-tab-payments");
  if (wsTabPaymentsBtn) {
    wsTabPaymentsBtn.addEventListener('click', () => {
      switchWsTab("panel-ws-payments");
    });
  }

  const refreshPaymentsBtn = document.getElementById("btn-refresh-payments");
  if (refreshPaymentsBtn) {
    refreshPaymentsBtn.addEventListener('click', () => {
      renderWorkspacePayments();
      showToast("🔄 Payments list refreshed!");
    });
  }

  const entryTypeSelect = document.getElementById("new-tourney-entry-type");
  if (entryTypeSelect) {
    entryTypeSelect.addEventListener("change", function() {
      const isPaid = entryTypeSelect.value === "PAID";
      const feeGroup = document.getElementById("group-entry-fee-amt");
      const upiGroup = document.getElementById("group-paid-upi-details");
      if (feeGroup) feeGroup.style.display = isPaid ? "block" : "none";
      if (upiGroup) upiGroup.style.display = isPaid ? "block" : "none";
    });
  }

  // Wire Point Table Type Preset Dropdown in Create Form
  const ptsTypeSelect = document.getElementById("new-pts-type");
  if (ptsTypeSelect) {
    ptsTypeSelect.addEventListener("change", function() {
      const val = ptsTypeSelect.value;
      const killInput = document.getElementById("new-pts-kill");
      let presets = null;
      if (val.startsWith("Official Esports")) {
        presets = [12, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0, 0];
        if (killInput) killInput.value = "1";
      } else if (val.startsWith("Standard BR")) {
        presets = [15, 12, 10, 8, 6, 4, 2, 1, 0, 0, 0, 0];
        if (killInput) killInput.value = "1";
      } else if (val.startsWith("Kill Heavy")) {
        presets = [10, 6, 5, 4, 3, 2, 1, 0, 0, 0, 0, 0];
        if (killInput) killInput.value = "2";
      }
      if (presets) {
        for (let r = 1; r <= 12; r++) {
          const el = document.getElementById("pt-rank-" + r);
          if (el) el.value = String(presets[r - 1] ?? 0);
        }
      }
    });
  }

  // Wire Match Selector Dropdown in Match-Wise Results
  const matchSelectDropdown = document.getElementById("ws-match-select-dropdown");
  if (matchSelectDropdown) {
    matchSelectDropdown.addEventListener("change", function() {
      const idx = parseInt(this.value, 10);
      if (!isNaN(idx) && idx >= 0) {
        activeMatchIdx = idx;
        renderWorkspaceMatchStandings();
      }
    });
  }

  // Wire SMS Auto-Bot Engine Controls
  const toggleBotBtn = document.getElementById("btn-toggle-sms-bot-settings");
  if (toggleBotBtn) {
    toggleBotBtn.addEventListener('click', () => {
      const card = document.getElementById("sms-bot-controls-card");
      if (card) {
        card.style.display = card.style.display === "none" ? "block" : "none";
      }
    });
  }

  const copyWebhookBtn = document.getElementById("btn-copy-webhook-url");
  if (copyWebhookBtn) {
    copyWebhookBtn.addEventListener('click', () => {
      const url = window.location.origin + "/api/verify-sms";
      navigator.clipboard.writeText(url);
      showToast("📋 Webhook URL copied: " + url);
    });
  }

  // Wire Batch Approve All Pending
  const approveAllBtn = document.getElementById("btn-approve-all-pending");
  if (approveAllBtn) {
    approveAllBtn.addEventListener('click', () => window.vortexApproveAllPending());
  }

  // Wire 1-Click Cloud Gmail Connect
  const cloudConnectBtn = document.getElementById("btn-cloud-connect-google");
  if (cloudConnectBtn) {
    cloudConnectBtn.addEventListener('click', async () => {
      const activeT = getActiveTourney();
      if (!activeT || !isTourneyOwner(activeT)) {
        showToast("⛔ Permission Denied: Only the tournament organizer can connect Gmail.");
        return;
      }
      showToast("⏳ Connecting to Google Cloud for payment alerts...");
      try {
        const orgParam = encodeURIComponent(currentUser?.id || "vortex_org");
        const res = await fetch(`/api/auth/google?format=json&organizer_id=${orgParam}`);
        const data = await res.json();
        if (res.ok && data.clientIdConfigured && data.authUrl) {
          window.location.href = data.authUrl;
          return;
        }
        showToast("⚠️ Google OAuth is not configured on the server.");
      } catch (e) {
        showToast("⚠️ Unable to reach OAuth endpoint: " + e.message);
      }
    });
  }

  // Wire Scan Gmail Now Button
  const scanGmailBtn = document.getElementById("btn-scan-gmail-now");
  if (scanGmailBtn) {
    scanGmailBtn.addEventListener('click', async () => {
      const activeT = getActiveTourney();
      if (!activeT || !isTourneyOwner(activeT)) {
        showToast("⛔ Permission Denied: Only the tournament organizer can scan Gmail.");
        return;
      }
      showToast("🔄 Scanning Gmail for latest Bank & PhonePe credit alerts...");
      try {
        const res = await fetch("/api/scan-gmail-payments", {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ organizer_id: currentUser?.id || "" })
        });
        const data = await res.json();
        if (res.status === 401 || data.needsAuth) {
          localStorage.removeItem("vortex_gmail_connected");
          updateGmailConnectionUI();
          showToast("🔑 Please click CONNECT GMAIL first to authorize payment alert scanning.");
          return;
        }
        if (!res.ok) {
          showToast("⚠️ Gmail scan failed: " + (data.error || res.status));
          return;
        }
        await fetchTournamentsFromSupabase();
        renderWorkspacePayments();
        if (data.approvedSquadsCount > 0) {
          showToast("⚡ Auto-Approved " + data.approvedSquadsCount + " squads from Gmail payment alerts!");
        } else {
          showToast("✓ Gmail scan complete (" + (data.scannedAlertsCount || 0) + " alerts checked): No new matches.");
        }
      } catch (err) {
        showToast("⚠️ Gmail scan notice: " + err.message);
      }
    });
  }

  // Wire Close Receipt Modal
  const closeReceiptBtn = document.getElementById("btn-close-receipt-modal");
  if (closeReceiptBtn) {
    closeReceiptBtn.addEventListener('click', () => {
      document.getElementById("modal-view-receipt")?.classList.remove('show');
    });
  }

  const simulateSmsBtn = document.getElementById("btn-simulate-sms-verify");
  if (simulateSmsBtn) {
    simulateSmsBtn.addEventListener('click', () => {
      const text = (document.getElementById("input-test-bank-sms") || {}).value?.trim();
      if (!text) {
        showToast("⚠️ Please enter a payment alert to simulate.");
        return;
      }
      processIncomingBankSms(text, "Simulated_Payment_Alert");
    });
  }
})();

function autoDistributeSquadsAcrossPools() {
  const activeT = getActiveTourney();
  if (!activeT || !isTourneyOwner(activeT)) {
    showToast("⛔ Permission Denied: Only organizer can distribute squads.");
    return;
  }
  const pools = getTourneyPools(activeT);
  if (pools.length === 0) {
    showToast("⚠️ Please create at least 1 pool first!");
    window.vortexOpenCreatePoolModal();
    return;
  }
  const teams = activeT.teams || [];
  teams.forEach((t, idx) => {
    const pool = pools[idx % pools.length];
    t.poolId = pool.id;
  });
  saveStateToStorage();
  renderWorkspacePools();
  renderWorkspaceTeams();
  showToast("⚡ Distributed " + teams.length + " squads evenly across " + pools.length + " pools!");
}

function shuffleSquadsAcrossPools() {
  const activeT = getActiveTourney();
  if (!activeT || !isTourneyOwner(activeT)) {
    showToast("⛔ Permission Denied: Only organizer can shuffle pools.");
    return;
  }
  const pools = getTourneyPools(activeT);
  if (pools.length === 0) {
    showToast("⚠️ Please create at least 1 pool first!");
    return;
  }
  const teams = activeT.teams || [];
  for (let i = teams.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [teams[i], teams[j]] = [teams[j], teams[i]];
  }
  teams.forEach((t, idx) => {
    const pool = pools[idx % pools.length];
    t.poolId = pool.id;
    t.slot = idx + 1;
  });
  saveStateToStorage();
  renderWorkspacePools();
  renderWorkspaceTeams();
  renderWorkspacePayments();
  showToast("🔀 Shuffled and re-allocated squads across pools!");
}

function initSlotPresetButtons() {
  const container = document.getElementById("create-slot-presets");
  const slotsInput = document.getElementById("new-tourney-slots");
  const gameSelect = document.getElementById("new-tourney-game");

  if (container && slotsInput) {
    const buttons = container.querySelectorAll(".btn-slot-preset");
    buttons.forEach(btn => {
      btn.addEventListener("click", () => {
        buttons.forEach(b => b.classList.remove("active"));
        btn.classList.add("active");
        const val = btn.getAttribute("data-slots");
        if (val === "custom") {
          slotsInput.focus();
          slotsInput.select();
        } else {
          slotsInput.value = val;
        }
      });
    });

    slotsInput.addEventListener("input", () => {
      const currentVal = slotsInput.value;
      let matched = false;
      buttons.forEach(b => {
        if (b.getAttribute("data-slots") === currentVal) {
          b.classList.add("active");
          matched = true;
        } else {
          b.classList.remove("active");
        }
      });
      if (!matched) {
        const customBtn = container.querySelector('[data-slots="custom"]');
        if (customBtn) customBtn.classList.add("active");
      }
    });
  }

  if (gameSelect && slotsInput) {
    gameSelect.addEventListener("change", () => {
      const g = gameSelect.value;
      if (g.includes("Free Fire")) {
        slotsInput.value = "12";
      } else if (g.includes("BGMI") || g.includes("PUBG")) {
        slotsInput.value = "16";
      }
      slotsInput.dispatchEvent(new Event("input"));
    });
  }
}

function applyTheme(isLight) {
  const deskBtn = document.getElementById("btn-theme-toggle");
  const mobBtn = document.getElementById("mob-btn-theme-toggle");
  if (isLight) {
    document.body.classList.add("theme-anime-sketch");
    document.documentElement.setAttribute("data-theme", "sketch");
    if (deskBtn) deskBtn.textContent = "DARK";
    if (mobBtn) mobBtn.textContent = "SWITCH TO DARK THEME";
  } else {
    document.body.classList.remove("theme-anime-sketch");
    document.documentElement.setAttribute("data-theme", "dark");
    if (deskBtn) deskBtn.textContent = "LIGHT";
    if (mobBtn) mobBtn.textContent = "SWITCH TO LIGHT THEME";
  }
}

function initThemeToggle() {
  const savedTheme = localStorage.getItem("vortex_theme");
  const isLight = savedTheme === "anime-sketch" || savedTheme === "light";
  applyTheme(isLight);

  const deskBtn = document.getElementById("btn-theme-toggle");
  const mobBtn = document.getElementById("mob-btn-theme-toggle");

  const toggleHandler = (e) => {
    e.stopPropagation();
    const currentlyLight = document.body.classList.contains("theme-anime-sketch");
    const nextLight = !currentlyLight;
    localStorage.setItem("vortex_theme", nextLight ? "light" : "dark");
    applyTheme(nextLight);
    showToast(nextLight ? "Light theme enabled." : "Obsidian dark theme enabled.");
  };

  if (deskBtn) deskBtn.addEventListener("click", toggleHandler);
  if (mobBtn) mobBtn.addEventListener("click", toggleHandler);
}

function resetArenaFilters() {
  activeArenaSearch = "";
  activeArenaFilter = "all";
  const searchInput = document.getElementById("arena-search-input");
  if (searchInput) searchInput.value = "";
  document.querySelectorAll("#arena-filter-pills .filter-pill").forEach(p => {
    const filterVal = p.getAttribute("data-arena-filter") || p.getAttribute("data-filter");
    const isAll = filterVal === "all";
    p.classList.toggle("active", isAll);
    p.setAttribute("aria-pressed", isAll ? "true" : "false");
  });
  renderLandingFeatured();
}

function closeModalOverlay(modalEl) {
  if (!modalEl) return;
  modalEl.classList.remove("show");
  if (modalEl.id === "modal-delete-confirm") {
    pendingDeleteTourneyId = null;
  }
}

function initKeyboardAndBackdropErgonomics() {
  document.querySelectorAll(".modal-overlay").forEach(modal => {
    modal.addEventListener("click", (ev) => {
      if (ev.target === modal) {
        closeModalOverlay(modal);
      }
    });
  });

  const brandLogo = document.getElementById("btn-nav-brand");
  if (brandLogo) {
    brandLogo.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        switchView("view-landing");
      }
    });
  }

  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") {
      const openModals = Array.from(document.querySelectorAll(".modal-overlay.show"));
      if (openModals.length > 0) {
        ev.preventDefault();
        closeModalOverlay(openModals[openModals.length - 1]);
        return;
      }
      const drawer = document.getElementById("mobile-nav-drawer");
      if (drawer && drawer.classList.contains("show")) {
        ev.preventDefault();
        closeMobileDrawer(true);
      }
      return;
    }

    if (ev.key === "/" && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
      const activeEl = document.activeElement;
      const activeTag = activeEl ? activeEl.tagName : "";
      if (activeTag === "INPUT" || activeTag === "TEXTAREA" || activeTag === "SELECT" || activeEl?.isContentEditable) {
        return;
      }
      if (document.querySelector(".modal-overlay.show")) {
        return;
      }
      const searchInput = document.getElementById("arena-search-input");
      if (searchInput && currentView === "view-landing") {
        ev.preventDefault();
        searchInput.scrollIntoView?.({ behavior: "smooth", block: "center" });
        searchInput.focus();
      }
    }
  });
}

function setupDelegatedEventListeners() {
  const clickContainers = [
    "landing-tourney-grid",
    "manage-tournaments-grid",
    "ws-permission-banner",
    "ws-overview-table-body",
    "ws-pools-container",
    "ws-payments-tbody",
    "ws-teams-container",
    "ws-matches-grid",
    "ws-match-standings-tbody",
    "ws-overall-standings-tbody",
    "modal-team-matches-tbody",
    "revert-checkpoints-list",
    "templates-grid-selector",
    "create-squads-preview-list"
  ];

  const handleDelegatedClick = (ev) => {
    const resetBtn = ev.target.closest(".empty-state-reset-btn");
    if (resetBtn) {
      ev.stopPropagation();
      resetArenaFilters();
      return;
    }

    const actionEl = ev.target.closest("[data-vtx-action]");
    if (!actionEl) return;
    const action = actionEl.getAttribute("data-vtx-action");
    if (!action) return;

    if (action === "reset-arena-filters") {
      ev.stopPropagation();
      resetArenaFilters();
    } else if (action === "open-register") {
      ev.stopPropagation();
      const tid = actionEl.getAttribute("data-tourney-id");
      const isEdit = actionEl.getAttribute("data-edit") === "1";
      const teamIdx = Number(actionEl.getAttribute("data-team-idx"));
      openSquadRegistrationModal(tid, isEdit, Number.isFinite(teamIdx) ? teamIdx : -1);
    } else if (action === "open-workspace") {
      const tid = actionEl.getAttribute("data-tourney-id");
      if (tid) openWorkspaceWithId(tid);
    } else if (action === "share-tourney") {
      ev.stopPropagation();
      const tid = actionEl.getAttribute("data-tourney-id");
      if (tid) openShareTourneyModal(tid);
    } else if (action === "delete-tourney") {
      ev.stopPropagation();
      const tid = actionEl.getAttribute("data-tourney-id");
      if (tid) openDeleteTourneyModal(tid);
    } else if (action === "navigate-create") {
      window.vortexNavigateCreate();
    } else if (action === "open-auth") {
      openAuthModal("phone");
    } else if (action === "edit-team-matches" || action === "open-team-matches") {
      const teamName = actionEl.getAttribute("data-team-name");
      if (teamName) openTeamMatchesModal(teamName);
    } else if (action === "quick-pools") {
      const count = Number(actionEl.getAttribute("data-count")) || 2;
      window.vortexQuickInitStandardPools(count);
    } else if (action === "open-create-pool") {
      window.vortexOpenCreatePoolModal();
    } else if (action === "delete-pool") {
      const poolId = actionEl.getAttribute("data-pool-id");
      if (poolId) window.vortexDeletePool(poolId);
    } else if (action === "move-squad-pool") {
      const teamIdx = Number(actionEl.getAttribute("data-team-idx"));
      if (Number.isFinite(teamIdx)) window.vortexOpenMoveSquadPoolModal(teamIdx);
    } else if (action === "copy-utr") {
      const utr = actionEl.getAttribute("data-utr") || "";
      if (utr && navigator.clipboard) {
        navigator.clipboard.writeText(utr).then(() => showToast("UTR copied: " + utr, "success")).catch(() => {});
      }
    } else if (action === "preview-proof") {
      const teamIdx = Number(actionEl.getAttribute("data-team-idx"));
      if (Number.isFinite(teamIdx)) window.vortexPreviewPaymentProof(teamIdx);
    } else if (action === "approve-payment") {
      const teamIdx = Number(actionEl.getAttribute("data-team-idx"));
      if (Number.isFinite(teamIdx)) window.vortexApprovePayment(teamIdx);
    } else if (action === "reject-payment") {
      const teamIdx = Number(actionEl.getAttribute("data-team-idx"));
      if (Number.isFinite(teamIdx)) window.vortexRejectPayment(teamIdx);
    } else if (action === "add-player") {
      const teamIdx = Number(actionEl.getAttribute("data-team-idx"));
      if (Number.isFinite(teamIdx)) openAddPlayerModal(teamIdx);
    } else if (action === "edit-team") {
      const teamIdx = Number(actionEl.getAttribute("data-team-idx"));
      if (Number.isFinite(teamIdx)) editTeamModal(teamIdx);
    } else if (action === "delete-team") {
      const teamIdx = Number(actionEl.getAttribute("data-team-idx"));
      if (Number.isFinite(teamIdx)) deleteTeam(teamIdx);
    } else if (action === "edit-player") {
      const teamIdx = Number(actionEl.getAttribute("data-team-idx"));
      const pIdx = Number(actionEl.getAttribute("data-player-idx"));
      if (Number.isFinite(teamIdx) && Number.isFinite(pIdx)) editPlayerModal(teamIdx, pIdx);
    } else if (action === "delete-player") {
      const teamIdx = Number(actionEl.getAttribute("data-team-idx"));
      const pIdx = Number(actionEl.getAttribute("data-player-idx"));
      if (Number.isFinite(teamIdx) && Number.isFinite(pIdx)) deletePlayer(teamIdx, pIdx);
    } else if (action === "toggle-match-status") {
      const mId = Number(actionEl.getAttribute("data-match-id"));
      if (Number.isFinite(mId)) toggleMatchStatus(mId);
    } else if (action === "delete-match-row") {
      const sIdx = Number(actionEl.getAttribute("data-score-idx"));
      if (Number.isFinite(sIdx)) deleteMatchRow(sIdx);
    } else if (action === "apply-revert") {
      const cpIdx = Number(actionEl.getAttribute("data-cp-idx"));
      if (Number.isFinite(cpIdx)) applyRevert(cpIdx);
    } else if (action === "select-export-theme") {
      const themeId = actionEl.getAttribute("data-theme-id");
      if (themeId) window.vortexSelectExportTheme(themeId);
    } else if (action === "remove-draft-squad") {
      const idx = Number(actionEl.getAttribute("data-idx"));
      if (Number.isFinite(idx)) window.removeInitialSquadFromDraft(idx);
    }
  };

  clickContainers.forEach(id => {
    const el = document.getElementById(id);
    if (el) el.addEventListener("click", handleDelegatedClick);
  });

  document.getElementById("ws-match-standings-tbody")?.addEventListener("change", (ev) => {
    const inp = ev.target.closest("input[data-vtx-score-idx]");
    if (!inp) return;
    const sIdx = Number(inp.getAttribute("data-vtx-score-idx"));
    const field = inp.getAttribute("data-field");
    if (Number.isFinite(sIdx) && field) {
      updateMatchScore(sIdx, field, inp.value);
    }
  });

  document.getElementById("modal-team-matches-tbody")?.addEventListener("change", (ev) => {
    const inp = ev.target.closest("input[data-vtx-m-idx]");
    if (!inp) return;
    const mIdx = Number(inp.getAttribute("data-vtx-m-idx"));
    const field = inp.getAttribute("data-field");
    if (Number.isFinite(mIdx) && field) {
      updateTeamModalScore(mIdx, field, inp.value);
    }
  });
}

setupDelegatedEventListeners();
initKeyboardAndBackdropErgonomics();
initSlotPresetButtons();
initThemeToggle();
initMobileNavigation();
loadStateFromStorage();
initCloudPlatform();

renderLandingFeatured();
renderManageList();
switchView("view-landing");
handleUrlRouting();
