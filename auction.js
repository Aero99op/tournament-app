// Vortex Mega Auction Room — CSP-Strict Client Runtime
// Supports Management (Password-Protected Full Admin), Owner (Claimed by Team Password), & Audience Live View.

(() => {
  const PORTAL_MODE = (document.body?.getAttribute('data-portal') || 'audience').toLowerCase();
  let currentAuction = null;
  let globalViewerRole = 'audience';
  let auctionSummaries = [];
  let hasMasterEnvPassword = false;
  let activePoolTab = 'QUEUE';
  let activeMgmtTab = 'tab-mgmt-hammer';
  let mgmtModalMode = 'unlock';
  let lockModalMode = 'unlock';
  let pollTimer = null;
  let clockTimer = null;
  let timerExpirySyncedForLot = '';
  let rulesFormPopulatedId = '';
  let soundEnabled = true;
  let audioCtx = null;
  let trackedAuctionId = '';
  let prevLotPlayerId = '';
  let prevBidSig = '';
  let prevPhase = '';
  let prevPlayerStatuses = new Map();
  let seenReactionIds = new Set();
  let gavelOverlayTimer = null;
  let lastCountdownTickSec = -1;

  function escapeHtml(val) {
    return String(val ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function fmtPts(n) {
    return Number(n || 0).toLocaleString() + ' PTS';
  }

  function showToast(msg) {
    const container = document.getElementById('auc-toast-container');
    if (!container) return;
    const el = document.createElement('div');
    el.className = 'auc-toast';
    el.textContent = msg;
    container.appendChild(el);
    setTimeout(() => {
      el.remove();
    }, 3600);
  }

  function getUrlAuctionId() {
    try {
      const params = new URLSearchParams(window.location.search);
      return params.get('id') || '';
    } catch (e) {
      return '';
    }
  }

  function setUrlAuctionId(id) {
    if (!id) return;
    try {
      const url = new URL(window.location.href);
      url.searchParams.set('id', id);
      window.history.replaceState({}, '', url.toString());
    } catch (e) {}
  }

  async function apiGetAuction(id = '') {
    const query = id ? `?id=${encodeURIComponent(id)}` : '';
    const res = await fetch(`/api/auction${query}`, { credentials: 'include' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `Failed to load auction (${res.status})`);
    }
    return data;
  }

  async function apiPostAuction(payload) {
    const res = await fetch('/api/auction', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (data.auction) {
        currentAuction = data.auction;
        renderAll();
      }
      throw new Error(data.error || `Request failed (${res.status})`);
    }
    if (data.auction) {
      currentAuction = data.auction;
    }
    return data;
  }

  async function refreshAuctionState(silent = false) {
    try {
      const targetId = currentAuction?.id || getUrlAuctionId();
      const data = await apiGetAuction(targetId);
      auctionSummaries = Array.isArray(data.auctions) ? data.auctions : [];
      hasMasterEnvPassword = Boolean(data.hasMasterEnvPassword);
      if (data.auction) {
        currentAuction = data.auction;
        globalViewerRole = data.auction.viewerRole || data.viewerRole || 'audience';
        setUrlAuctionId(currentAuction.id);
      } else {
        currentAuction = null;
        globalViewerRole = data.viewerRole || 'audience';
      }
      renderAll();
    } catch (err) {
      if (!silent) showToast(err.message);
    }
  }

  function isMgmtUnlocked() {
    return globalViewerRole === 'management' || currentAuction?.viewerRole === 'management';
  }

  function renderHeader() {
    const titleEl = document.getElementById('auc-header-title');
    const selector = document.getElementById('auc-room-selector');
    const statusPill = document.getElementById('auc-status-pill');
    const roleBadge = document.getElementById('auc-role-badge');
    const logoutBtn = document.getElementById('btn-auc-logout');
    const copyBtn = document.getElementById('btn-copy-auc-link');

    const lockScreen = document.getElementById('mgmt-lock-screen');
    const mgmtTools = document.getElementById('mgmt-header-tools');
    const openMgmtBtn = document.getElementById('btn-open-mgmt-modal');
    const lockRoomSel = document.getElementById('lock-room-select');
    const ownerGate = document.getElementById('owner-claim-gate');
    const gateTeamSel = document.getElementById('gate-owner-team');

    if (selector) {
      if (auctionSummaries.length === 0) {
        selector.innerHTML = '<option value="">No Auctions</option>';
      } else {
        selector.innerHTML = auctionSummaries
          .map(
            (a) =>
              `<option value="${escapeHtml(a.id)}"${currentAuction && a.id === currentAuction.id ? ' selected' : ''}>${escapeHtml(a.title)} (${escapeHtml(a.status)})</option>`
          )
          .join('');
      }
    }

    if (lockRoomSel) {
      lockRoomSel.innerHTML =
        '<option value="">Master Password (Any / All Auctions)</option>' +
        auctionSummaries.map((a) => `<option value="${escapeHtml(a.id)}">${escapeHtml(a.title)} (${escapeHtml(a.status)})</option>`).join('');
      if (currentAuction && auctionSummaries.some((a) => a.id === currentAuction.id)) {
        lockRoomSel.value = currentAuction.id;
      }
    }

    // MANAGEMENT PORTAL PASSWORD GATE
    if (PORTAL_MODE === 'management') {
      const unlocked = isMgmtUnlocked();
      if (lockScreen) lockScreen.style.display = unlocked ? 'none' : 'flex';
      if (mgmtTools) mgmtTools.style.display = unlocked && currentAuction ? 'flex' : 'none';
      if (openMgmtBtn) openMgmtBtn.style.display = unlocked ? 'inline-flex' : 'none';
      if (logoutBtn) logoutBtn.style.display = unlocked ? 'inline-flex' : 'none';

      const lblLockCreatePass = document.getElementById('lbl-lock-create-pass');
      const lockCreatePass = document.getElementById('lock-create-pass');
      if (lblLockCreatePass && lockCreatePass) {
        if (hasMasterEnvPassword) {
          lblLockCreatePass.textContent = 'Master Management Password (AUCTION_ADMIN_PASSWORD) *';
          lockCreatePass.placeholder = 'Enter exact AUCTION_ADMIN_PASSWORD from Vercel';
        } else {
          lblLockCreatePass.textContent = 'Set Management Password * (Min 6 chars)';
          lockCreatePass.placeholder = 'Set password to protect this auction';
        }
      }

      if (!unlocked) {
        if (titleEl) titleEl.textContent = 'VORTEX MANAGEMENT';
        if (roleBadge) {
          roleBadge.className = 'auc-role-badge management';
          roleBadge.textContent = 'LOCKED';
        }
        return;
      }
    }

    if (!currentAuction) {
      if (titleEl) {
        titleEl.textContent = PORTAL_MODE === 'owner' ? 'VORTEX OWNER CONSOLE' : PORTAL_MODE === 'management' ? 'VORTEX MANAGEMENT' : 'VORTEX MEGA AUCTION';
      }
      if (statusPill) {
        statusPill.className = 'auc-status-pill setup';
        statusPill.textContent = 'NO ROOM';
      }
      if (roleBadge) {
        if (PORTAL_MODE === 'management' && isMgmtUnlocked()) {
          roleBadge.className = 'auc-role-badge management';
          roleBadge.textContent = 'MANAGEMENT';
        } else if (PORTAL_MODE === 'owner') {
          roleBadge.className = 'auc-role-badge audience';
          roleBadge.textContent = 'UNCLAIMED';
        } else {
          roleBadge.className = 'auc-role-badge audience';
          roleBadge.textContent = 'AUDIENCE';
        }
      }
      if (logoutBtn && PORTAL_MODE !== 'management') logoutBtn.style.display = 'none';
      if (copyBtn) copyBtn.style.display = 'none';
      if (ownerGate) ownerGate.style.display = 'none';
      return;
    }

    if (titleEl) titleEl.textContent = currentAuction.title || 'VORTEX MEGA AUCTION';
    if (copyBtn) copyBtn.style.display = 'inline-flex';
    if (statusPill) {
      const st = String(currentAuction.status || 'SETUP').toLowerCase();
      statusPill.className = 'auc-status-pill ' + st;
      statusPill.textContent = String(currentAuction.status || 'SETUP').replace('_', ' ');
    }

    const serverRole = currentAuction.viewerRole || 'audience';
    if (PORTAL_MODE === 'audience') {
      if (roleBadge) {
        roleBadge.className = 'auc-role-badge audience';
        roleBadge.textContent = 'AUDIENCE';
      }
      if (logoutBtn) logoutBtn.style.display = 'none';
    } else if (PORTAL_MODE === 'owner') {
      const isOwnerClaimed = serverRole === 'owner' && currentAuction.claimedTeamId;
      if (ownerGate) ownerGate.style.display = isOwnerClaimed ? 'none' : 'block';
      if (gateTeamSel && !isOwnerClaimed) {
        const teams = currentAuction.teams || [];
        const prev = gateTeamSel.value;
        gateTeamSel.innerHTML =
          teams.length === 0
            ? '<option value="">No franchises created yet</option>'
            : teams.map((t) => `<option value="${escapeHtml(t.id)}">${escapeHtml(t.name)} (${escapeHtml(t.tag)})</option>`).join('');
        if (prev && teams.some((t) => t.id === prev)) gateTeamSel.value = prev;
      }
      if (roleBadge) {
        if (isOwnerClaimed) {
          const claimed = (currentAuction.teams || []).find((t) => t.id === currentAuction.claimedTeamId);
          roleBadge.className = 'auc-role-badge owner';
          roleBadge.textContent = claimed ? `OWNER • ${claimed.name}` : 'TEAM OWNER';
        } else {
          roleBadge.className = 'auc-role-badge audience';
          roleBadge.textContent = 'UNCLAIMED';
        }
      }
      if (logoutBtn) logoutBtn.style.display = isOwnerClaimed ? 'inline-flex' : 'none';
    } else if (PORTAL_MODE === 'management') {
      if (roleBadge) {
        roleBadge.className = 'auc-role-badge management';
        roleBadge.textContent = 'MANAGEMENT';
      }
    }
  }

  function ensureAudioCtx() {
    if (!soundEnabled || typeof window === 'undefined') return null;
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return null;
    if (!audioCtx) {
      try {
        audioCtx = new Ctx();
      } catch (e) {
        return null;
      }
    }
    if (audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }
    return audioCtx;
  }

  function playTone(ctx, freq, startOffset, duration, type = 'sine', peakGain = 0.08, endFreq = null) {
    try {
      const now = ctx.currentTime + startOffset;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, now);
      if (endFreq !== null) {
        osc.frequency.exponentialRampToValueAtTime(Math.max(30, endFreq), now + duration);
      }
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.linearRampToValueAtTime(peakGain, now + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + duration + 0.02);
    } catch (e) {}
  }

  function playAuctionSound(kind) {
    if (!soundEnabled) return;
    const ctx = ensureAudioCtx();
    if (!ctx) return;

    if (kind === 'present') {
      // Classy ascending broadcast chord
      playTone(ctx, 440, 0, 0.16, 'triangle', 0.07);
      playTone(ctx, 554.37, 0.07, 0.18, 'triangle', 0.07);
      playTone(ctx, 659.25, 0.14, 0.28, 'sine', 0.085);
    } else if (kind === 'bid') {
      // Crisp wooden paddle tap + chime
      playTone(ctx, 210, 0, 0.06, 'triangle', 0.09, 95);
      playTone(ctx, 880, 0.02, 0.14, 'sine', 0.065);
    } else if (kind === 'tick') {
      playTone(ctx, 740, 0, 0.045, 'sine', 0.035);
    } else if (kind === 'rtm') {
      playTone(ctx, 523.25, 0, 0.16, 'sawtooth', 0.045);
      playTone(ctx, 783.99, 0.12, 0.28, 'triangle', 0.07);
    } else if (kind === 'sold') {
      // Heavy double gavel knock + triumphant gold chord
      playTone(ctx, 160, 0, 0.11, 'triangle', 0.14, 58);
      playTone(ctx, 150, 0.16, 0.13, 'triangle', 0.16, 52);
      playTone(ctx, 523.25, 0.2, 0.42, 'sine', 0.075);
      playTone(ctx, 659.25, 0.24, 0.44, 'sine', 0.075);
      playTone(ctx, 783.99, 0.28, 0.52, 'sine', 0.08);
    } else if (kind === 'unsold') {
      playTone(ctx, 180, 0, 0.14, 'triangle', 0.09, 85);
      playTone(ctx, 220, 0.1, 0.22, 'sine', 0.045, 165);
    }
  }

  function spawnFloatingEmoji(emoji) {
    const layer = document.getElementById('auc-floating-reactions');
    if (!layer) return;
    const node = document.createElement('span');
    node.className = 'auc-float-emoji';
    node.textContent = emoji;
    const leftPct = 10 + Math.random() * 80;
    node.style.left = `${leftPct.toFixed(1)}%`;
    layer.appendChild(node);
    setTimeout(() => node.remove(), 2500);
  }

  function showGavelStamp(isSold, title, subtitle, badgeText) {
    const overlay = document.getElementById('auc-gavel-overlay');
    const card = document.getElementById('auc-gavel-card');
    const badge = document.getElementById('auc-gavel-badge');
    const titleEl = document.getElementById('auc-gavel-title');
    const subEl = document.getElementById('auc-gavel-sub');
    if (!overlay || !card) return;

    card.classList.toggle('unsold', !isSold);
    if (badge) badge.textContent = badgeText || (isSold ? 'HAMMER SOLD' : 'UNSOLD');
    if (titleEl) titleEl.textContent = title || '';
    if (subEl) subEl.textContent = subtitle || '';

    overlay.classList.add('show');
    if (gavelOverlayTimer) clearTimeout(gavelOverlayTimer);
    gavelOverlayTimer = setTimeout(() => {
      overlay.classList.remove('show');
    }, 2700);
  }

  function triggerAnimClass(el, clsName) {
    if (!el) return;
    el.classList.remove(clsName);
    void el.offsetWidth;
    el.classList.add(clsName);
  }

  function renderTableSeats() {
    const leftBox = document.getElementById('auc-table-seats-left');
    const rightBox = document.getElementById('auc-table-seats-right');
    if (!leftBox || !rightBox || !currentAuction) return;

    const teams = currentAuction.teams || [];
    const cfg = currentAuction.config || {};
    const live = currentAuction.liveState || {};

    if (teams.length === 0) {
      leftBox.innerHTML = '<div class="auc-seat-pod"><span style="font-size:11px; color:#64748b;">Waiting for franchises...</span></div>';
      rightBox.innerHTML = '<div class="auc-seat-pod"><span style="font-size:11px; color:#64748b;">No seats occupied</span></div>';
      return;
    }

    const leftTeams = [];
    const rightTeams = [];
    teams.forEach((t, idx) => {
      if (idx % 2 === 0) leftTeams.push(t);
      else rightTeams.push(t);
    });

    const buildSeatHtml = (t) => {
      const isActiveBidder = live.highestTeamId === t.id && (live.phase === 'BIDDING' || live.phase === 'RTM_PENDING' || live.phase === 'RTM_COUNTER' || live.phase === 'RTM_FINAL');
      const isYours = currentAuction.viewerRole === 'owner' && currentAuction.claimedTeamId === t.id;
      const isFull = Number(t.openSlots) <= 0;
      const cls = ['auc-seat-pod', isActiveBidder ? 'active-bidder' : '', isYours ? 'is-yours' : '', isFull ? 'is-full' : '']
        .filter(Boolean)
        .join(' ');

      return `
        <div class="${cls}">
          <div class="auc-seat-top">
            <div class="auc-seat-tag-wrap">
              <span class="auc-seat-dot" style="background:${escapeHtml(t.color || '#22d3ee')};"></span>
              <span class="auc-seat-name" title="${escapeHtml(t.name)}">${escapeHtml(t.name)}</span>
            </div>
            <span class="auc-pill-muted" style="padding:2px 6px; font-size:9px;">${escapeHtml(t.tag)}</span>
          </div>
          <div class="auc-seat-meta">
            <strong>${Number(t.purseRemaining || 0).toLocaleString()}</strong>
            <span>${t.filledSlots}/${Number(cfg.squadSize)} • ${t.rtmCardsRemaining} RTM</span>
          </div>
          <div class="auc-seat-paddle">PADDLE UP • ${fmtPts(live.currentBid)}</div>
        </div>`;
    };

    leftBox.innerHTML = leftTeams.map(buildSeatHtml).join('');
    rightBox.innerHTML = rightTeams.map(buildSeatHtml).join('');
  }

  function processBroadcastEffects() {
    if (!currentAuction) return;
    const live = currentAuction.liveState || {};
    const players = currentAuction.players || [];
    const curId = live.currentPlayerId || '';
    const bidSig = `${curId}:${live.currentBid || 0}:${live.highestTeamId || ''}`;
    const phase = live.phase || 'IDLE';

    // First snapshot for this auction room — initialize baselines silently
    if (trackedAuctionId !== currentAuction.id) {
      trackedAuctionId = currentAuction.id;
      prevLotPlayerId = curId;
      prevBidSig = bidSig;
      prevPhase = phase;
      prevPlayerStatuses = new Map(players.map((p) => [p.id, p.status]));
      seenReactionIds = new Set((live.reactions || []).map((r) => r.id));
      return;
    }

    // 1. Detect SOLD or UNSOLD transitions for players previously ON_BLOCK (or BIDDING)
    for (const p of players) {
      const prevSt = prevPlayerStatuses.get(p.id);
      if (prevSt === 'ON_BLOCK' && (p.status === 'SOLD' || p.status === 'UNSOLD' || p.status === 'UNSOLD_FINAL')) {
        if (p.status === 'SOLD') {
          showGavelStamp(
            true,
            p.name,
            `Acquired by ${p.soldToTeamName} for ${fmtPts(p.soldPrice)}`,
            p.viaRtm ? 'SOLD VIA RTM CARD' : 'HAMMER SOLD'
          );
          playAuctionSound('sold');
        } else {
          showGavelStamp(false, p.name, 'Moved to Unsold Re-Entry Pool', 'UNSOLD');
          playAuctionSound('unsold');
        }
      }
    }
    prevPlayerStatuses = new Map(players.map((p) => [p.id, p.status]));

    // 2. Detect New Player Presented to the Table
    if (curId && curId !== prevLotPlayerId) {
      triggerAnimClass(document.getElementById('auc-spotlight-active'), 'auc-anim-present');
      playAuctionSound('present');
    }
    prevLotPlayerId = curId;

    // 3. Detect Bid Increase
    if (curId && live.highestTeamId && bidSig !== prevBidSig && (phase === 'BIDDING' || phase === 'RTM_FINAL')) {
      triggerAnimClass(document.getElementById('auc-bid-highlight-box'), 'auc-anim-bid-pop');
      playAuctionSound('bid');
    }
    prevBidSig = bidSig;

    // 4. Detect RTM Prompt Entry
    if (phase !== prevPhase && (phase === 'RTM_PENDING' || phase === 'RTM_COUNTER')) {
      playAuctionSound('rtm');
    }
    prevPhase = phase;

    // 5. Render newly arrived shared emoji reactions
    for (const rx of live.reactions || []) {
      if (rx && rx.id && !seenReactionIds.has(rx.id)) {
        seenReactionIds.add(rx.id);
        spawnFloatingEmoji(rx.emoji);
      }
    }
  }

  function updateCountdownDisplay() {
    const timerValEl = document.getElementById('auc-timer-seconds');
    const timerBarEl = document.getElementById('auc-timer-bar');
    if (!timerValEl || !timerBarEl || !currentAuction) return;

    const live = currentAuction.liveState || {};
    const cfg = currentAuction.config || {};
    const totalSec = Math.max(5, Number(cfg.lotDurationSec) || 20);

    if (live.phase === 'PAUSED') {
      const rem = Math.max(0, Number(live.pausedRemainingSec) || 0);
      timerValEl.textContent = `${rem}s (PAUSED)`;
      timerValEl.classList.remove('urgent');
      timerBarEl.style.width = `${Math.min(100, (rem / totalSec) * 100)}%`;
      return;
    }

    if (live.phase !== 'BIDDING' || !live.roundEndsAt) {
      timerValEl.textContent = live.phase === 'RTM_PENDING' || live.phase === 'RTM_COUNTER' || live.phase === 'RTM_FINAL' ? 'RTM' : '--s';
      timerValEl.classList.remove('urgent');
      timerBarEl.style.width = '0%';
      lastCountdownTickSec = -1;
      return;
    }

    const msLeft = Math.max(0, new Date(live.roundEndsAt).getTime() - Date.now());
    const secLeft = Math.ceil(msLeft / 1000);
    timerValEl.textContent = `${secLeft}s`;
    timerValEl.classList.toggle('urgent', secLeft <= 5);
    timerBarEl.style.width = `${Math.min(100, (msLeft / (totalSec * 1000)) * 100)}%`;

    if (secLeft >= 1 && secLeft <= 5 && secLeft !== lastCountdownTickSec) {
      lastCountdownTickSec = secLeft;
      playAuctionSound('tick');
    }

    const lotSig = `${live.currentPlayerId}:${live.roundEndsAt}`;
    if (msLeft <= 0 && timerExpirySyncedForLot !== lotSig) {
      timerExpirySyncedForLot = lotSig;
      refreshAuctionState(true);
    }
  }

  function renderStageAndOwnerDeck() {
    const emptyEl = document.getElementById('auc-empty-state');
    const workEl = document.getElementById('auc-live-workspace');
    if (PORTAL_MODE === 'management' && !isMgmtUnlocked()) {
      if (emptyEl) emptyEl.style.display = 'none';
      if (workEl) workEl.style.display = 'none';
      return;
    }
    if (!currentAuction) {
      if (emptyEl) emptyEl.style.display = 'flex';
      if (workEl) workEl.style.display = 'none';
      return;
    }
    if (emptyEl) emptyEl.style.display = 'none';
    if (workEl) workEl.style.display = 'block';

    const live = currentAuction.liveState || {};
    const cfg = currentAuction.config || {};
    const players = currentAuction.players || [];
    const teams = currentAuction.teams || [];
    const curPlayer = currentAuction.currentPlayer || null;

    // Round & Queue Badges
    const roundPill = document.getElementById('auc-round-type-pill');
    const qCounter = document.getElementById('auc-queue-counter');
    if (roundPill) {
      roundPill.textContent = live.roundType === 'UNSOLD' ? 'UNSOLD POOL RE-ENTRY' : 'MAIN AUCTION POOL';
    }
    if (qCounter) {
      const mainLeft = players.filter((p) => p.status === 'POOL').length;
      const unsoldLeft = players.filter((p) => p.status === 'UNSOLD' || p.status === 'UNSOLD_QUEUE').length;
      qCounter.textContent = `${mainLeft} Main Queued • ${unsoldLeft} Unsold List`;
    }

    // Spotlight Idle vs Active
    const idleBox = document.getElementById('auc-spotlight-idle');
    const actBox = document.getElementById('auc-spotlight-active');
    if (!curPlayer) {
      if (idleBox) idleBox.style.display = 'block';
      if (actBox) actBox.style.display = 'none';
      const h = document.getElementById('auc-idle-heading');
      const s = document.getElementById('auc-idle-sub');
      if (h && s) {
        if (currentAuction.status === 'COMPLETED') {
          h.textContent = 'Mega Auction Completed';
          s.textContent = 'All queued and unsold players have been processed. Review finalized franchise rosters below.';
        } else {
          h.textContent = 'Ready at the Bidding Table';
          s.textContent = 'Management will start presenting players from the pool shortly.';
        }
      }
    } else {
      if (idleBox) idleBox.style.display = 'none';
      if (actBox) actBox.style.display = 'block';
      document.getElementById('auc-cur-avatar').textContent = (curPlayer.name || 'P').charAt(0).toUpperCase();
      document.getElementById('auc-cur-role').textContent = curPlayer.role || 'FLEX';
      document.getElementById('auc-cur-name').textContent = curPlayer.name || 'Unknown';
      document.getElementById('auc-cur-uid').textContent = curPlayer.uid || '-';
      document.getElementById('auc-cur-skill').textContent = curPlayer.activeSkill || 'Any';
      document.getElementById('auc-cur-loadout').textContent = curPlayer.loadout || 'Standard';

      const prevTeam = teams.find((t) => t.id === curPlayer.previousTeamId);
      const rtmTag = document.getElementById('auc-cur-rtm-tag');
      const prevEl = document.getElementById('auc-cur-prev-team');
      if (prevTeam) {
        const prevEligible = prevTeam.rtmCardsRemaining > 0;
        if (rtmTag) rtmTag.style.display = prevEligible ? 'inline-block' : 'none';
        if (prevEl) {
          prevEl.style.display = 'block';
          prevEl.textContent = `Released by ${prevTeam.name} (Prev Season: ${fmtPts(curPlayer.previousPrice)}) ${prevEligible ? '• RTM Eligible' : '• RTM Used'}`;
        }
      } else {
        if (rtmTag) rtmTag.style.display = 'none';
        if (prevEl) prevEl.style.display = 'none';
      }

      document.getElementById('auc-cur-base').textContent = fmtPts(live.basePrice);
      document.getElementById('auc-cur-bid').textContent = fmtPts(live.currentBid);
      document.getElementById('auc-cur-bid-label').textContent = live.highestTeamId ? 'CURRENT HIGHEST BID' : 'OPENING BASE PRICE';
      document.getElementById('auc-cur-leader').textContent = live.highestTeamId
        ? `Leading: ${live.highestTeamName}`
        : 'Waiting for opening bid';
      document.getElementById('auc-cur-next-bid').textContent = fmtPts(live.nextBidAmount);
      document.getElementById('auc-cur-slab-note').textContent = live.isOpeningBid
        ? 'Opening at Base Price'
        : `+${Number(live.nextBidIncrement || 0).toLocaleString()} PTS Slab Increment`;
    }

    // Event Ticker
    const eventEl = document.getElementById('auc-last-event-msg');
    if (eventEl) eventEl.textContent = live.lastEventMsg || '';

    // Interactive RTM Banner
    renderRtmBanner(live);

    // Owner Bidding Deck (Visible to Claimed Owner or Management Override)
    renderOwnerDeck(live, teams);

    // Live Bid Feed
    const feedEl = document.getElementById('auc-bid-feed');
    if (feedEl) {
      const history = Array.isArray(live.bidHistory) ? live.bidHistory : [];
      if (history.length === 0) {
        feedEl.innerHTML = '<div class="auc-muted-empty">No bids placed in this lot yet.</div>';
      } else {
        feedEl.innerHTML = history
          .map(
            (b) => `
          <div class="auc-bid-item" style="border-left-color:${escapeHtml(b.teamColor || '#22d3ee')};">
            <div>
              <strong>${escapeHtml(b.teamName)}</strong>
              ${b.note ? `<span class="auc-pill-muted" style="margin-left:6px; font-size:10px;">${escapeHtml(b.note)}</span>` : ''}
            </div>
            <strong>${fmtPts(b.amount)}</strong>
          </div>`
          )
          .join('');
      }
    }

    // Active Rules Summary
    document.getElementById('auc-rules-preset-badge').textContent = cfg.presetName || 'Custom';
    const rulesBox = document.getElementById('auc-rules-summary');
    if (rulesBox) {
      const slabsStr = (cfg.bidSlabs || [])
        .map((s) => `&lt;${Number(s.upTo).toLocaleString()}: +${Number(s.increment).toLocaleString()}`)
        .join(' | ');
      rulesBox.innerHTML = `
        <div class="auc-rule-row"><span>Total Purse Cap</span><strong>${fmtPts(cfg.purseCap)}</strong></div>
        <div class="auc-rule-row"><span>Squad Size</span><strong>${Number(cfg.squadSize)} Players</strong></div>
        <div class="auc-rule-row"><span>Main / Unsold Base</span><strong>${Number(cfg.stdBasePrice).toLocaleString()} / ${Number(cfg.unsoldBasePrice).toLocaleString()} PTS</strong></div>
        <div class="auc-rule-row"><span>Mandatory Reserve / Slot</span><strong>${fmtPts(cfg.reservePerSlot)}</strong></div>
        <div class="auc-rule-row"><span>Max Retentions / RTM</span><strong>${Number(cfg.maxRetentions)} Retain / ${Number(cfg.maxRtmCards)} RTM</strong></div>
        <div class="auc-rule-row"><span>Bid Slabs</span><strong>${slabsStr}</strong></div>
      `;
    }

    updateCountdownDisplay();
  }

  function renderRtmBanner(live) {
    const banner = document.getElementById('auc-rtm-banner');
    const headline = document.getElementById('auc-rtm-headline');
    const desc = document.getElementById('auc-rtm-desc');
    const controls = document.getElementById('auc-rtm-controls');
    if (!banner || !controls) return;

    if (live.phase !== 'RTM_PENDING' && live.phase !== 'RTM_COUNTER' && live.phase !== 'RTM_FINAL') {
      banner.style.display = 'none';
      return;
    }

    banner.style.display = 'block';
    const role = currentAuction.viewerRole;
    const claimedTeamId = currentAuction.claimedTeamId;
    const isMgmt = PORTAL_MODE === 'management' && role === 'management';
    const isRtmOwner = PORTAL_MODE === 'owner' && role === 'owner' && claimedTeamId === live.rtmTeamId;
    const isBidderOwner = PORTAL_MODE === 'owner' && role === 'owner' && claimedTeamId === live.highestTeamId;

    if (live.phase === 'RTM_PENDING') {
      headline.textContent = `${live.rtmTeamName} RTM Decision (${fmtPts(live.currentBid)})`;
      desc.textContent = `${live.rtmTeamName} may exercise their RTM Card to match ${live.highestTeamName}'s winning bid of ${fmtPts(live.currentBid)}.`;
      if (isMgmt || isRtmOwner) {
        controls.innerHTML = `
          <button type="button" class="auc-btn-gold" data-auc-action="rtm-decision" data-decision="MATCH">Exercise RTM Card (${fmtPts(live.currentBid)})</button>
          <button type="button" class="auc-btn-outline" data-auc-action="rtm-decision" data-decision="DECLINE">Decline RTM</button>
        `;
      } else {
        controls.innerHTML = `<span class="auc-pill-muted">Waiting for ${escapeHtml(live.rtmTeamName)} Owner / Management decision...</span>`;
      }
    } else if (live.phase === 'RTM_COUNTER') {
      headline.textContent = `${live.highestTeamName} Final Counter-Bid Chance`;
      desc.textContent = `${live.rtmTeamName} exercised RTM! Under IPL RTM rules, ${live.highestTeamName} gets ONE chance to raise above ${fmtPts(live.currentBid)} or pass.`;
      if (isMgmt || isBidderOwner) {
        const minRaise = Number(live.currentBid) + Math.max(100, Number(live.nextBidIncrement) || 500);
        controls.innerHTML = `
          <input type="number" class="auc-input" id="input-rtm-counter-amt" style="max-width:170px;" value="${minRaise}" min="${Number(live.currentBid) + 1}">
          <button type="button" class="auc-btn-primary" data-auc-action="rtm-counter-submit">Submit Final Raise</button>
          <button type="button" class="auc-btn-outline" data-auc-action="rtm-counter-pass">Pass (Let RTM Match)</button>
        `;
      } else {
        controls.innerHTML = `<span class="auc-pill-muted">Waiting for ${escapeHtml(live.highestTeamName)} final raise decision...</span>`;
      }
    } else if (live.phase === 'RTM_FINAL') {
      headline.textContent = `${live.rtmTeamName} Final RTM Confirmation`;
      desc.textContent = `${live.highestTeamName} raised to ${fmtPts(live.currentBid)}. ${live.rtmTeamName} can accept via RTM or decline.`;
      if (isMgmt || isRtmOwner) {
        controls.innerHTML = `
          <button type="button" class="auc-btn-gold" data-auc-action="rtm-decision" data-decision="ACCEPT">Accept &amp; Buy via RTM (${fmtPts(live.currentBid)})</button>
          <button type="button" class="auc-btn-outline" data-auc-action="rtm-decision" data-decision="DECLINE">Decline (Sell to ${escapeHtml(live.highestTeamName)})</button>
        `;
      } else {
        controls.innerHTML = `<span class="auc-pill-muted">Waiting for ${escapeHtml(live.rtmTeamName)} final confirmation...</span>`;
      }
    }
  }

  function renderOwnerDeck(live, teams) {
    const deck = document.getElementById('auc-owner-deck');
    const pickerWrap = document.getElementById('auc-mgmt-bid-picker');
    const teamSelect = document.getElementById('auc-mgmt-team-select');
    if (!deck) return;

    const role = currentAuction.viewerRole;
    const allowOwner = PORTAL_MODE === 'owner' && role === 'owner';
    const allowMgmt = PORTAL_MODE === 'management' && role === 'management';
    if (!allowOwner && !allowMgmt) {
      deck.style.display = 'none';
      return;
    }

    if (teams.length === 0) {
      deck.style.display = 'none';
      return;
    }

    deck.style.display = 'block';
    let activeTeam = null;

    if (role === 'owner') {
      if (pickerWrap) pickerWrap.style.display = 'none';
      activeTeam = teams.find((t) => t.id === currentAuction.claimedTeamId) || null;
      document.getElementById('auc-deck-kicker').textContent = 'VERIFIED TEAM OWNER CONSOLE';
    } else {
      if (pickerWrap) pickerWrap.style.display = 'flex';
      document.getElementById('auc-deck-kicker').textContent = 'MANAGEMENT OVERRIDE BIDDER';
      if (teamSelect) {
        const prevVal = teamSelect.value;
        teamSelect.innerHTML = teams
          .map((t) => `<option value="${escapeHtml(t.id)}">${escapeHtml(t.name)} (${fmtPts(t.maxPermittedBid)} max)</option>`)
          .join('');
        if (prevVal && teams.some((t) => t.id === prevVal)) {
          teamSelect.value = prevVal;
        }
        activeTeam = teams.find((t) => t.id === teamSelect.value) || teams[0];
      }
    }

    if (!activeTeam) {
      deck.style.display = 'none';
      return;
    }

    const cfg = currentAuction.config || {};
    document.getElementById('auc-deck-team-name').textContent = activeTeam.name;
    document.getElementById('auc-deck-purse').textContent = fmtPts(activeTeam.purseRemaining);
    document.getElementById('auc-deck-slots').textContent = `${activeTeam.openSlots} / ${cfg.squadSize} OPEN`;
    document.getElementById('auc-deck-reserve').textContent = fmtPts(activeTeam.reserveHeld);
    document.getElementById('auc-deck-max-bid').textContent = fmtPts(activeTeam.maxPermittedBid);
    document.getElementById('auc-deck-rtm').textContent = `${activeTeam.rtmCardsRemaining} LEFT`;

    const bidBtn = document.getElementById('btn-place-bid');
    const customIn = document.getElementById('input-custom-bid');
    const customBtn = document.getElementById('btn-place-custom-bid');
    const guardEl = document.getElementById('auc-bid-guard-msg');
    const nextBid = Number(live.nextBidAmount) || 0;

    let guardReason = '';
    if (live.phase !== 'BIDDING' || !currentAuction.currentPlayer) {
      guardReason = live.phase === 'PAUSED' ? 'Auction is paused.' : 'Waiting for active bidding lot.';
    } else if (live.highestTeamId === activeTeam.id) {
      guardReason = 'Your team already holds the highest bid.';
    } else if (activeTeam.openSlots <= 0) {
      guardReason = `Squad complete (${cfg.squadSize}/${cfg.squadSize} slots filled).`;
    } else if (nextBid > activeTeam.maxPermittedBid) {
      guardReason = `Exceeds Max Permitted Bid (${fmtPts(activeTeam.maxPermittedBid)} after ${fmtPts(activeTeam.reserveHeld)} mandatory reserve).`;
    }

    if (bidBtn) {
      bidBtn.disabled = Boolean(guardReason);
      bidBtn.textContent = live.isOpeningBid
        ? `BID BASE (${fmtPts(nextBid)})`
        : `+${Number(live.nextBidIncrement || 0).toLocaleString()} → ${fmtPts(nextBid)}`;
    }
    if (customIn) {
      customIn.min = String(nextBid);
      customIn.max = String(activeTeam.maxPermittedBid);
      customIn.placeholder = `Min ${Number(nextBid).toLocaleString()} PTS`;
      customIn.disabled = Boolean(guardReason);
    }
    if (customBtn) {
      customBtn.disabled = Boolean(guardReason);
    }
    if (guardEl) {
      guardEl.textContent = guardReason;
    }
  }

  function renderTeamsBoard() {
    const grid = document.getElementById('auc-teams-grid');
    if (!grid || !currentAuction) return;

    const teams = currentAuction.teams || [];
    const cfg = currentAuction.config || {};
    const live = currentAuction.liveState || {};

    if (teams.length === 0) {
      grid.innerHTML = '<div class="auc-panel auc-muted-empty" style="grid-column:1/-1;">Management has not created any franchises yet.</div>';
      return;
    }

    grid.innerHTML = teams
      .map((t) => {
        const isClaimed = PORTAL_MODE === 'owner' && currentAuction.viewerRole === 'owner' && currentAuction.claimedTeamId === t.id;
        const isLeading = live.highestTeamId === t.id;
        const rosterHtml =
          t.roster && t.roster.length > 0
            ? t.roster
                .map(
                  (p) => `
                <div class="auc-tc-player">
                  <div>
                    <strong>${escapeHtml(p.name)}</strong>
                    <span style="color:#94a3b8; font-size:11px;">(${escapeHtml(p.role)}${p.activeSkill ? ' • ' + escapeHtml(p.activeSkill) : ''})</span>
                  </div>
                  <div>
                    ${p.status === 'RETAINED' ? '<span class="auc-pill-info" style="font-size:9px; margin-right:4px;">RETAIN</span>' : ''}
                    ${p.viaRtm ? '<span class="auc-tag-rtm" style="font-size:9px; margin-right:4px;">RTM</span>' : ''}
                    <strong>${fmtPts(p.soldPrice)}</strong>
                  </div>
                </div>`
                )
                .join('')
            : '<div class="auc-muted-empty" style="padding:6px 0;">No players signed yet</div>';

        return `
          <div class="auc-team-card${isClaimed ? ' claimed' : ''}${isLeading ? ' leading' : ''}">
            <div class="auc-tc-head">
              <div class="auc-tc-name-wrap">
                <span class="auc-tc-dot" style="background:${escapeHtml(t.color || '#22d3ee')};"></span>
                <div>
                  <strong>${escapeHtml(t.name)}</strong>
                  <span class="auc-pill-muted" style="font-size:10px; margin-left:4px;">${escapeHtml(t.tag)}</span>
                </div>
              </div>
              <div style="display:flex; gap:6px; align-items:center;">
                ${isClaimed ? '<span class="auc-role-badge owner" style="font-size:9px;">YOUR TEAM</span>' : ''}
                ${isLeading ? '<span class="auc-role-badge management" style="font-size:9px;">LEADING</span>' : ''}
                ${PORTAL_MODE === 'owner' && !isClaimed && t.hasOwnerPassword ? `<button type="button" class="auc-btn-ghost" data-auc-action="quick-claim-team" data-team-id="${escapeHtml(t.id)}">Claim</button>` : ''}
              </div>
            </div>
            ${t.hasDuplicateSkill ? '<span class="auc-warn-pill">Part III Notice: Duplicate Active Skill on roster</span>' : ''}
            <div class="auc-tc-stats">
              <div class="auc-tc-stat"><span>REMAINING PURSE</span><strong>${fmtPts(t.purseRemaining)}</strong></div>
              <div class="auc-tc-stat"><span>MAX PERMITTED BID</span><strong>${fmtPts(t.maxPermittedBid)}</strong></div>
              <div class="auc-tc-stat"><span>SLOTS FILLED</span><strong>${t.filledSlots} / ${Number(cfg.squadSize)} (${t.openSlots} open)</strong></div>
              <div class="auc-tc-stat"><span>RESERVE / RTM</span><strong>${Number(t.reserveHeld).toLocaleString()} • ${t.rtmCardsRemaining} RTM</strong></div>
            </div>
            <div class="auc-tc-roster">${rosterHtml}</div>
          </div>`;
      })
      .join('');
  }

  function renderPoolTable() {
    const tbody = document.getElementById('auc-pool-tbody');
    const actTh = document.getElementById('auc-pool-actions-th');
    if (!tbody || !currentAuction) return;

    const isMgmt = PORTAL_MODE === 'management' && currentAuction.viewerRole === 'management';
    if (actTh) actTh.style.display = isMgmt ? 'table-cell' : 'none';

    const players = currentAuction.players || [];
    const queueList = players.filter((p) => p.status === 'POOL' || p.status === 'ON_BLOCK');
    const unsoldList = players.filter((p) => p.status === 'UNSOLD' || p.status === 'UNSOLD_QUEUE' || p.status === 'UNSOLD_FINAL');
    const soldList = players.filter((p) => p.status === 'SOLD' || p.status === 'RETAINED');

    document.getElementById('cnt-queue').textContent = String(queueList.length);
    document.getElementById('cnt-unsold').textContent = String(unsoldList.length);
    document.getElementById('cnt-sold').textContent = String(soldList.length);

    let list = queueList;
    if (activePoolTab === 'UNSOLD') list = unsoldList;
    if (activePoolTab === 'SOLD') list = soldList;

    if (list.length === 0) {
      tbody.innerHTML = `<tr><td colspan="${isMgmt ? 6 : 5}" class="auc-muted-empty">No players in this list yet.</td></tr>`;
      return;
    }

    tbody.innerHTML = list
      .map((p, idx) => {
        const statusHtml =
          p.status === 'SOLD'
            ? `<span class="auc-role-badge owner">SOLD → ${escapeHtml(p.soldToTeamName)} (${fmtPts(p.soldPrice)})${p.viaRtm ? ' RTM' : ''}</span>`
            : p.status === 'RETAINED'
            ? `<span class="auc-role-badge management">RETAINED → ${escapeHtml(p.soldToTeamName)} (${fmtPts(p.soldPrice)})</span>`
            : p.status === 'ON_BLOCK'
            ? `<span class="auc-pill-info">ON BIDDING TABLE</span>`
            : `<span class="auc-pill-muted">${escapeHtml(p.status.replace('_', ' '))}</span>`;

        const mgmtCols = isMgmt
          ? `<td style="text-align:right; white-space:nowrap;">
              <button type="button" class="auc-btn-ghost" data-auc-action="jump-player" data-player-id="${escapeHtml(p.id)}">To Table</button>
              <button type="button" class="auc-btn-ghost" data-auc-action="open-edit-player" data-player-id="${escapeHtml(p.id)}">Edit / Retain</button>
              <button type="button" class="auc-btn-danger-sm" style="padding:4px 8px; font-size:11px;" data-auc-action="delete-player" data-player-id="${escapeHtml(p.id)}">Del</button>
            </td>`
          : '';

        return `
          <tr>
            <td>${idx + 1}</td>
            <td><strong>${escapeHtml(p.name)}</strong><div style="font-size:11px; color:#94a3b8;">UID: ${escapeHtml(p.uid || '-')}</div></td>
            <td><strong>${escapeHtml(p.role)}</strong><div style="font-size:11px; color:#94a3b8;">${escapeHtml(p.activeSkill || '-')} &bull; ${escapeHtml(p.loadout || '-')}</div></td>
            <td><strong>${fmtPts(p.effectiveBasePrice)}</strong>${p.previousTeamName ? `<div style="font-size:11px; color:#fbbf24;">Prev: ${escapeHtml(p.previousTeamName)} (${fmtPts(p.previousPrice)})</div>` : ''}</td>
            <td>${statusHtml}</td>
            ${mgmtCols}
          </tr>`;
      })
      .join('');
  }

  function renderManagementDock() {
    const dock = document.getElementById('auc-mgmt-dock');
    if (!dock) return;
    if (PORTAL_MODE !== 'management' || !currentAuction || currentAuction.viewerRole !== 'management') {
      dock.style.display = 'none';
      return;
    }
    dock.style.display = 'block';

    const teams = currentAuction.teams || [];
    const cfg = currentAuction.config || {};

    // Populate team dropdown in Add Single Player
    const prevSel = document.getElementById('mgmt-pl-prev-team');
    if (prevSel) {
      const old = prevSel.value;
      prevSel.innerHTML =
        '<option value="">None (Fresh Entry)</option>' +
        teams.map((t) => `<option value="${escapeHtml(t.id)}">${escapeHtml(t.name)}</option>`).join('');
      if (old) prevSel.value = old;
    }

    // Management Teams List
    const teamsListEl = document.getElementById('auc-mgmt-teams-list');
    if (teamsListEl) {
      teamsListEl.innerHTML =
        teams.length === 0
          ? '<div class="auc-muted-empty">No franchises created yet. Use the form above to build teams and assign Owner Passwords.</div>'
          : teams
              .map(
                (t) => `
              <div class="auc-mgmt-team-row">
                <div>
                  <strong>${escapeHtml(t.name)}</strong> (${escapeHtml(t.tag)})
                  <div style="font-size:11px; color:#94a3b8;">Purse: ${fmtPts(t.purseRemaining)} &bull; RTM: ${t.rtmCardsRemaining} &bull; ${t.hasOwnerPassword ? 'Password Protected' : 'No Password'}</div>
                </div>
                <div style="display:flex; gap:6px;">
                  <button type="button" class="auc-btn-ghost" data-auc-action="edit-team" data-team-id="${escapeHtml(t.id)}">Edit</button>
                  <button type="button" class="auc-btn-danger-sm" style="padding:4px 8px; font-size:11px;" data-auc-action="delete-team" data-team-id="${escapeHtml(t.id)}">Del</button>
                </div>
              </div>`
              )
              .join('');
    }

    // Populate Rules Form once per auction selection (or after reset)
    const sig = `${currentAuction.id}:${currentAuction.updatedAt}`;
    if (rulesFormPopulatedId !== sig && document.activeElement?.closest('#tab-mgmt-rules') === null) {
      rulesFormPopulatedId = sig;
      document.getElementById('rule-title').value = currentAuction.title || '';
      document.getElementById('rule-purse-cap').value = cfg.purseCap ?? 60000;
      document.getElementById('rule-squad-size').value = cfg.squadSize ?? 4;
      document.getElementById('rule-std-base').value = cfg.stdBasePrice ?? 2000;
      document.getElementById('rule-unsold-base').value = cfg.unsoldBasePrice ?? 1000;
      document.getElementById('rule-reserve-slot').value = cfg.reservePerSlot ?? 2000;
      document.getElementById('rule-max-retentions').value = cfg.maxRetentions ?? 1;
      document.getElementById('rule-max-rtm').value = cfg.maxRtmCards ?? 1;
      document.getElementById('rule-lot-sec').value = cfg.lotDurationSec ?? 20;
      document.getElementById('rule-reset-sec').value = cfg.bidIncrementResetSec ?? 12;
      document.getElementById('rule-slabs-text').value = (cfg.bidSlabs || [])
        .map((s) => `${s.upTo}, ${s.increment}, ${s.label || ''}`)
        .join('\n');
    }
  }

  function renderAll() {
    renderHeader();
    renderStageAndOwnerDeck();
    renderTableSeats();
    processBroadcastEffects();
    renderTeamsBoard();
    renderPoolTable();
    renderManagementDock();
  }

  // MODALS HELPERS
  function openMgmtModal(mode = 'unlock') {
    mgmtModalMode = mode;
    const modal = document.getElementById('modal-mgmt-auth');
    const errEl = document.getElementById('mgmt-auth-error');
    if (errEl) errEl.style.display = 'none';

    document.querySelectorAll('#mgmt-modal-mode-tabs .auc-tab-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute('data-mgmt-mode') === mode);
    });
    document.getElementById('mgmt-mode-unlock').style.display = mode === 'unlock' ? 'block' : 'none';
    document.getElementById('mgmt-mode-create').style.display = mode === 'create' ? 'block' : 'none';

    const lblPass = document.getElementById('lbl-create-pass');
    const passIn = document.getElementById('input-create-pass');
    if (lblPass && passIn) {
      if (globalViewerRole === 'management' || currentAuction?.viewerRole === 'management') {
        lblPass.textContent = 'Set Room Management Password (Optional)';
        passIn.placeholder = 'Optional room passcode (Master password already unlocked)';
      } else if (hasMasterEnvPassword) {
        lblPass.textContent = 'Master Management Password (AUCTION_ADMIN_PASSWORD) *';
        passIn.placeholder = 'Enter exact AUCTION_ADMIN_PASSWORD from Vercel';
      } else {
        lblPass.textContent = 'Set Management Password * (Min 6 chars)';
        passIn.placeholder = 'Protects this auction from unauthorized edits';
      }
    }

    document.getElementById('btn-submit-mgmt-auth').textContent =
      mode === 'unlock' ? 'Unlock Management' : 'Create & Enter Auction';
    if (modal) modal.classList.add('show');
  }

  function openOwnerModal(preselectTeamId = '') {
    if (!currentAuction) {
      showToast('No active auction selected.');
      return;
    }
    const sel = document.getElementById('select-owner-team');
    const err = document.getElementById('owner-auth-error');
    if (err) err.style.display = 'none';
    document.getElementById('input-owner-password').value = '';

    const teams = currentAuction.teams || [];
    if (sel) {
      if (teams.length === 0) {
        sel.innerHTML = '<option value="">Management has not added franchises yet</option>';
      } else {
        sel.innerHTML = teams
          .map(
            (t) =>
              `<option value="${escapeHtml(t.id)}"${preselectTeamId === t.id ? ' selected' : ''}>${escapeHtml(t.name)} (${escapeHtml(t.tag)})</option>`
          )
          .join('');
      }
    }
    document.getElementById('modal-owner-auth')?.classList.add('show');
  }

  function openEditPlayerModal(playerId) {
    if (!currentAuction) return;
    const p = (currentAuction.players || []).find((x) => x.id === playerId);
    if (!p) return;

    const teams = currentAuction.teams || [];
    const prevSel = document.getElementById('edit-pl-prev-team');
    const targetSel = document.getElementById('edit-pl-target-team');
    const teamOpts = '<option value="">None</option>' + teams.map((t) => `<option value="${escapeHtml(t.id)}">${escapeHtml(t.name)}</option>`).join('');
    if (prevSel) prevSel.innerHTML = teamOpts;
    if (targetSel) targetSel.innerHTML = teamOpts;

    document.getElementById('edit-pl-id').value = p.id;
    document.getElementById('edit-pl-name').value = p.name || '';
    document.getElementById('edit-pl-uid').value = p.uid || '';
    document.getElementById('edit-pl-role').value = p.role || 'Flex';
    document.getElementById('edit-pl-skill').value = p.activeSkill || '';
    document.getElementById('edit-pl-loadout').value = p.loadout || '';
    document.getElementById('edit-pl-base').value = p.customBasePrice ?? '';
    if (prevSel) prevSel.value = p.previousTeamId || '';
    document.getElementById('edit-pl-prev-price').value = p.previousPrice || 0;
    document.getElementById('edit-pl-action-mode').value = 'KEEP';
    if (targetSel) targetSel.value = p.soldToTeamId || p.previousTeamId || '';
    document.getElementById('edit-pl-override-price').value = p.soldPrice || p.previousPrice || currentAuction.config?.stdBasePrice || 2000;
    document.getElementById('edit-player-error').style.display = 'none';
    document.getElementById('modal-edit-player')?.classList.add('show');
  }

  function exportCsvResults() {
    if (!currentAuction) return;
    const rows = [['Name', 'UID', 'Role', 'ActiveSkill', 'Loadout', 'Status', 'Team', 'FinalPrice', 'ViaRTM']];
    for (const p of currentAuction.players || []) {
      rows.push([
        p.name || '',
        p.uid || '',
        p.role || '',
        p.activeSkill || '',
        p.loadout || '',
        p.status || '',
        p.soldToTeamName || '',
        String(p.soldPrice || 0),
        p.viaRtm ? 'YES' : 'NO'
      ]);
    }
    const csv = rows.map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(',')).join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${(currentAuction.title || 'auction').replace(/[^a-z0-9]/gi, '_')}_results.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  // EVENT LISTENERS (100% CSP DELEGATED)
  function bindEvents() {
    document.addEventListener('pointerdown', () => {
      if (soundEnabled) ensureAudioCtx();
    }, { once: true });

    document.getElementById('btn-toggle-sound')?.addEventListener('click', () => {
      soundEnabled = !soundEnabled;
      const btn = document.getElementById('btn-toggle-sound');
      if (btn) {
        btn.textContent = soundEnabled ? 'Sound: ON' : 'Sound: OFF';
        btn.setAttribute('aria-pressed', soundEnabled ? 'true' : 'false');
      }
      if (soundEnabled) playAuctionSound('bid');
    });

    document.getElementById('auc-reactions-bar')?.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-auc-reaction]');
      if (!btn || !currentAuction) return;
      const emoji = btn.getAttribute('data-auc-reaction');
      if (!emoji) return;
      spawnFloatingEmoji(emoji);
      try {
        const res = await apiPostAuction({
          action: 'send-reaction',
          auctionId: currentAuction.id,
          emoji
        });
        const rxList = res?.auction?.liveState?.reactions || [];
        for (const r of rxList) {
          if (r && r.id) seenReactionIds.add(r.id);
        }
      } catch (err) {}
    });

    document.getElementById('auc-room-selector')?.addEventListener('change', async (e) => {
      const id = e.target.value;
      if (!id) return;
      const data = await apiGetAuction(id);
      if (data.auction) {
        currentAuction = data.auction;
        setUrlAuctionId(id);
        renderAll();
      }
    });

    document.getElementById('btn-copy-auc-link')?.addEventListener('click', () => {
      if (!currentAuction) return;
      const url = new URL('/auction', window.location.origin);
      url.searchParams.set('id', currentAuction.id);
      navigator.clipboard?.writeText(url.toString()).then(() => {
        showToast('Audience live broadcast link copied.');
      });
    });

    document.getElementById('btn-copy-audience-link')?.addEventListener('click', () => {
      if (!currentAuction) return;
      const url = new URL('/auction', window.location.origin);
      url.searchParams.set('id', currentAuction.id);
      navigator.clipboard?.writeText(url.toString()).then(() => {
        showToast('Audience broadcast link (/auction) copied!');
      });
    });

    document.getElementById('btn-copy-owner-link')?.addEventListener('click', () => {
      if (!currentAuction) return;
      const url = new URL('/auction-owner', window.location.origin);
      url.searchParams.set('id', currentAuction.id);
      navigator.clipboard?.writeText(url.toString()).then(() => {
        showToast('Team Owner portal link (/auction-owner) copied!');
      });
    });

    document.getElementById('btn-gate-claim-owner')?.addEventListener('click', async () => {
      if (!currentAuction) return;
      const errBox = document.getElementById('gate-owner-error');
      if (errBox) errBox.style.display = 'none';
      try {
        const teamId = document.getElementById('gate-owner-team')?.value || '';
        const password = document.getElementById('gate-owner-password')?.value || '';
        const data = await apiPostAuction({
          action: 'unlock-owner',
          auctionId: currentAuction.id,
          teamId,
          password,
          switchRole: true
        });
        document.getElementById('gate-owner-password').value = '';
        renderAll();
        showToast(`Unlocked Owner Access: ${data.claimedTeamName}`);
      } catch (err) {
        if (errBox) {
          errBox.textContent = err.message;
          errBox.style.display = 'block';
        }
      }
    });

    document.getElementById('lock-mode-tabs')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-lock-mode]');
      if (!btn) return;
      lockModalMode = btn.getAttribute('data-lock-mode') || 'unlock';
      document.querySelectorAll('#lock-mode-tabs .auc-tab-btn').forEach((b) => {
        b.classList.toggle('active', b.getAttribute('data-lock-mode') === lockModalMode);
      });
      document.getElementById('lock-panel-unlock').style.display = lockModalMode === 'unlock' ? 'block' : 'none';
      document.getElementById('lock-panel-create').style.display = lockModalMode === 'create' ? 'block' : 'none';
      document.getElementById('lock-screen-error').style.display = 'none';
      document.getElementById('btn-lock-submit').textContent =
        lockModalMode === 'unlock' ? 'Unlock Management Console' : 'Create & Enter Management Console';
    });

    document.getElementById('btn-lock-submit')?.addEventListener('click', async () => {
      const errBox = document.getElementById('lock-screen-error');
      errBox.style.display = 'none';
      try {
        if (lockModalMode === 'unlock') {
          const auctionId = document.getElementById('lock-room-select')?.value || currentAuction?.id || '';
          const password = document.getElementById('lock-mgmt-password')?.value || '';
          await apiPostAuction({
            action: 'unlock-management',
            auctionId,
            password
          });
          document.getElementById('lock-mgmt-password').value = '';
          globalViewerRole = 'management';
          await refreshAuctionState(true);
          showToast('Management Command Center unlocked.');
        } else {
          const title = document.getElementById('lock-create-title')?.value.trim() || '';
          const managementPassword = document.getElementById('lock-create-pass')?.value || '';
          const useCplPreset = Boolean(document.getElementById('lock-create-cpl-preset')?.checked);
          const data = await apiPostAuction({
            action: 'create-auction',
            title,
            managementPassword,
            useCplPreset
          });
          document.getElementById('lock-create-title').value = '';
          document.getElementById('lock-create-pass').value = '';
          globalViewerRole = 'management';
          if (data.auction) {
            currentAuction = data.auction;
            setUrlAuctionId(currentAuction.id);
          }
          await refreshAuctionState(true);
          showToast('Auction room created & Management unlocked.');
        }
      } catch (err) {
        errBox.textContent = err.message;
        errBox.style.display = 'block';
      }
    });

    document.getElementById('btn-open-mgmt-modal')?.addEventListener('click', () => openMgmtModal('create'));
    document.getElementById('btn-empty-create-auc')?.addEventListener('click', () => openMgmtModal('create'));
    document.getElementById('btn-mgmt-new-auction')?.addEventListener('click', () => openMgmtModal('create'));
    document.getElementById('btn-open-owner-modal')?.addEventListener('click', () => openOwnerModal());

    document.getElementById('btn-close-mgmt-modal')?.addEventListener('click', () => document.getElementById('modal-mgmt-auth')?.classList.remove('show'));
    document.getElementById('btn-cancel-mgmt-modal')?.addEventListener('click', () => document.getElementById('modal-mgmt-auth')?.classList.remove('show'));
    document.getElementById('btn-close-owner-modal')?.addEventListener('click', () => document.getElementById('modal-owner-auth')?.classList.remove('show'));
    document.getElementById('btn-cancel-owner-modal')?.addEventListener('click', () => document.getElementById('modal-owner-auth')?.classList.remove('show'));
    document.getElementById('btn-close-edit-player')?.addEventListener('click', () => document.getElementById('modal-edit-player')?.classList.remove('show'));
    document.getElementById('btn-cancel-edit-player')?.addEventListener('click', () => document.getElementById('modal-edit-player')?.classList.remove('show'));

    document.getElementById('mgmt-modal-mode-tabs')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-mgmt-mode]');
      if (!btn) return;
      openMgmtModal(btn.getAttribute('data-mgmt-mode'));
    });

    document.getElementById('btn-submit-mgmt-auth')?.addEventListener('click', async () => {
      const errBox = document.getElementById('mgmt-auth-error');
      errBox.style.display = 'none';
      try {
        if (mgmtModalMode === 'unlock') {
          const password = document.getElementById('input-mgmt-password').value;
          await apiPostAuction({
            action: 'unlock-management',
            auctionId: currentAuction?.id || '',
            password
          });
          document.getElementById('input-mgmt-password').value = '';
          document.getElementById('modal-mgmt-auth')?.classList.remove('show');
          globalViewerRole = 'management';
          await refreshAuctionState(true);
          showToast('Management access unlocked.');
        } else {
          const title = document.getElementById('input-create-title').value.trim();
          const managementPassword = document.getElementById('input-create-pass').value;
          const useCplPreset = document.getElementById('input-create-cpl-preset').checked;
          const data = await apiPostAuction({
            action: 'create-auction',
            title,
            managementPassword,
            useCplPreset
          });
          document.getElementById('input-create-title').value = '';
          document.getElementById('input-create-pass').value = '';
          document.getElementById('modal-mgmt-auth')?.classList.remove('show');
          globalViewerRole = 'management';
          if (data.auction) {
            currentAuction = data.auction;
            setUrlAuctionId(currentAuction.id);
          }
          await refreshAuctionState(true);
          showToast('Auction room created & Management unlocked.');
        }
      } catch (err) {
        errBox.textContent = err.message;
        errBox.style.display = 'block';
      }
    });

    document.getElementById('btn-submit-owner-auth')?.addEventListener('click', async () => {
      const errBox = document.getElementById('owner-auth-error');
      errBox.style.display = 'none';
      try {
        const teamId = document.getElementById('select-owner-team').value;
        const password = document.getElementById('input-owner-password').value;
        const data = await apiPostAuction({
          action: 'unlock-owner',
          auctionId: currentAuction.id,
          teamId,
          password,
          switchRole: true
        });
        document.getElementById('modal-owner-auth')?.classList.remove('show');
        renderAll();
        showToast(`Unlocked Owner Access: ${data.claimedTeamName}`);
      } catch (err) {
        errBox.textContent = err.message;
        errBox.style.display = 'block';
      }
    });

    document.getElementById('btn-auc-logout')?.addEventListener('click', async () => {
      try {
        await apiPostAuction({ action: 'logout-role' });
        globalViewerRole = 'audience';
        await refreshAuctionState(true);
        showToast(PORTAL_MODE === 'management' ? 'Management Console locked.' : 'Team ownership released.');
      } catch (err) {
        showToast(err.message);
      }
    });

    // Place Standard or Custom Bid
    const submitTeamBid = async (useCustom = false) => {
      if (!currentAuction) return;
      const role = currentAuction.viewerRole;
      const teamId =
        role === 'owner'
          ? currentAuction.claimedTeamId
          : document.getElementById('auc-mgmt-team-select')?.value || '';
      const payload = {
        action: 'place-bid',
        auctionId: currentAuction.id,
        teamId
      };
      if (useCustom) {
        const raw = document.getElementById('input-custom-bid')?.value;
        if (raw === undefined || String(raw).trim() === '') {
          showToast('Enter a custom bid amount first.');
          return;
        }
        payload.customAmount = Number(raw);
      }
      try {
        await apiPostAuction(payload);
        if (useCustom) {
          const inp = document.getElementById('input-custom-bid');
          if (inp) inp.value = '';
        }
        renderAll();
      } catch (err) {
        showToast(err.message);
      }
    };

    document.getElementById('btn-place-bid')?.addEventListener('click', () => submitTeamBid(false));
    document.getElementById('btn-place-custom-bid')?.addEventListener('click', () => submitTeamBid(true));
    document.getElementById('input-custom-bid')?.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        submitTeamBid(true);
      }
    });

    document.getElementById('auc-mgmt-team-select')?.addEventListener('change', () => {
      if (currentAuction) renderOwnerDeck(currentAuction.liveState || {}, currentAuction.teams || []);
    });

    // RTM Delegated Controls
    document.getElementById('auc-rtm-controls')?.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-auc-action]');
      if (!btn || !currentAuction) return;
      const act = btn.getAttribute('data-auc-action');
      try {
        if (act === 'rtm-decision') {
          await apiPostAuction({
            action: 'rtm-decision',
            auctionId: currentAuction.id,
            decision: btn.getAttribute('data-decision')
          });
        } else if (act === 'rtm-counter-submit') {
          const counterAmount = document.getElementById('input-rtm-counter-amt')?.value;
          await apiPostAuction({
            action: 'rtm-counter-bid',
            auctionId: currentAuction.id,
            counterAmount
          });
        } else if (act === 'rtm-counter-pass') {
          await apiPostAuction({
            action: 'rtm-counter-bid',
            auctionId: currentAuction.id,
            pass: true
          });
        }
        renderAll();
      } catch (err) {
        showToast(err.message);
      }
    });

    // Franchise Cards Quick Claim
    document.getElementById('auc-teams-grid')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-auc-action="quick-claim-team"]');
      if (btn) openOwnerModal(btn.getAttribute('data-team-id') || '');
    });

    // Pool Ledger Tabs & Management Actions
    document.getElementById('auc-pool-tabs')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-pool-tab]');
      if (!btn) return;
      activePoolTab = btn.getAttribute('data-pool-tab');
      document.querySelectorAll('#auc-pool-tabs .auc-tab-btn').forEach((b) => b.classList.toggle('active', b === btn));
      renderPoolTable();
    });

    document.getElementById('auc-pool-tbody')?.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-auc-action]');
      if (!btn || !currentAuction) return;
      const act = btn.getAttribute('data-auc-action');
      const pid = btn.getAttribute('data-player-id');
      try {
        if (act === 'jump-player') {
          await apiPostAuction({ action: 'control-auction', auctionId: currentAuction.id, command: 'JUMP_PLAYER', playerId: pid });
          renderAll();
          showToast('Player presented to the Bidding Table.');
        } else if (act === 'open-edit-player') {
          openEditPlayerModal(pid);
        } else if (act === 'delete-player') {
          await apiPostAuction({ action: 'delete-player', auctionId: currentAuction.id, playerId: pid });
          renderAll();
          showToast('Player removed.');
        }
      } catch (err) {
        showToast(err.message);
      }
    });

    // Management Tabs
    document.getElementById('auc-mgmt-tabs')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-mgmt-tab]');
      if (!btn) return;
      activeMgmtTab = btn.getAttribute('data-mgmt-tab');
      document.querySelectorAll('#auc-mgmt-tabs .auc-tab-btn').forEach((b) => b.classList.toggle('active', b === btn));
      document.querySelectorAll('.auc-mgmt-tab-panel').forEach((p) => p.classList.toggle('active', p.id === activeMgmtTab));
    });

    // Hammer Commands
    document.getElementById('tab-mgmt-hammer')?.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-auc-cmd]');
      if (!btn || !currentAuction) return;
      const cmd = btn.getAttribute('data-auc-cmd');
      if (cmd === 'RESET_AUCTION' && !window.confirm('Reset all sold prices, purses, and return every player to the pool?')) {
        return;
      }
      try {
        await apiPostAuction({ action: 'control-auction', auctionId: currentAuction.id, command: cmd });
        renderAll();
        showToast(`Command executed: ${cmd.replace('_', ' ')}`);
      } catch (err) {
        showToast(err.message);
      }
    });

    document.getElementById('btn-mgmt-export-csv')?.addEventListener('click', exportCsvResults);

    document.getElementById('btn-mgmt-delete-auction')?.addEventListener('click', async () => {
      if (!currentAuction) return;
      if (!window.confirm(`Permanently delete "${currentAuction.title}"?`)) return;
      try {
        await apiPostAuction({ action: 'delete-auction', auctionId: currentAuction.id });
        currentAuction = null;
        await refreshAuctionState(true);
        showToast('Auction deleted.');
      } catch (err) {
        showToast(err.message);
      }
    });

    // Save / Edit Team
    document.getElementById('btn-mgmt-save-team')?.addEventListener('click', async () => {
      if (!currentAuction) return;
      try {
        await apiPostAuction({
          action: 'upsert-team',
          auctionId: currentAuction.id,
          teamId: document.getElementById('mgmt-team-edit-id').value,
          name: document.getElementById('mgmt-team-name').value.trim(),
          tag: document.getElementById('mgmt-team-tag').value.trim(),
          color: document.getElementById('mgmt-team-color').value,
          ownerPassword: document.getElementById('mgmt-team-pass').value,
          purseTotal: document.getElementById('mgmt-team-purse').value,
          purseRemaining: document.getElementById('mgmt-team-purse-rem').value,
          rtmCardsRemaining: document.getElementById('mgmt-team-rtm').value
        });
        document.getElementById('mgmt-team-edit-id').value = '';
        document.getElementById('mgmt-team-name').value = '';
        document.getElementById('mgmt-team-tag').value = '';
        document.getElementById('mgmt-team-pass').value = '';
        document.getElementById('mgmt-team-purse').value = '';
        document.getElementById('mgmt-team-purse-rem').value = '';
        document.getElementById('mgmt-team-rtm').value = '';
        document.getElementById('btn-mgmt-cancel-team').style.display = 'none';
        renderAll();
        showToast('Franchise saved.');
      } catch (err) {
        showToast(err.message);
      }
    });

    document.getElementById('btn-mgmt-cancel-team')?.addEventListener('click', () => {
      document.getElementById('mgmt-team-edit-id').value = '';
      document.getElementById('mgmt-team-name').value = '';
      document.getElementById('mgmt-team-tag').value = '';
      document.getElementById('mgmt-team-pass').value = '';
      document.getElementById('mgmt-team-purse').value = '';
      document.getElementById('mgmt-team-purse-rem').value = '';
      document.getElementById('mgmt-team-rtm').value = '';
      document.getElementById('btn-mgmt-cancel-team').style.display = 'none';
    });

    document.getElementById('auc-mgmt-teams-list')?.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-auc-action]');
      if (!btn || !currentAuction) return;
      const tid = btn.getAttribute('data-team-id');
      const act = btn.getAttribute('data-auc-action');
      if (act === 'edit-team') {
        const tm = (currentAuction.teams || []).find((t) => t.id === tid);
        if (!tm) return;
        document.getElementById('mgmt-team-edit-id').value = tm.id;
        document.getElementById('mgmt-team-name').value = tm.name || '';
        document.getElementById('mgmt-team-tag').value = tm.tag || '';
        document.getElementById('mgmt-team-color').value = tm.color || '#22d3ee';
        document.getElementById('mgmt-team-pass').value = '';
        document.getElementById('mgmt-team-purse').value = tm.purseTotal ?? '';
        document.getElementById('mgmt-team-purse-rem').value = tm.purseRemaining ?? '';
        document.getElementById('mgmt-team-rtm').value = tm.rtmCardsRemaining ?? '';
        document.getElementById('btn-mgmt-cancel-team').style.display = 'inline-flex';
      } else if (act === 'delete-team') {
        if (!window.confirm('Delete this franchise? Its players will return to the pool.')) return;
        try {
          await apiPostAuction({ action: 'delete-team', auctionId: currentAuction.id, teamId: tid });
          renderAll();
          showToast('Franchise deleted.');
        } catch (err) {
          showToast(err.message);
        }
      }
    });

    // Add Single / Bulk Players
    document.getElementById('btn-mgmt-add-player')?.addEventListener('click', async () => {
      if (!currentAuction) return;
      try {
        await apiPostAuction({
          action: 'add-players',
          auctionId: currentAuction.id,
          player: {
            name: document.getElementById('mgmt-pl-name').value.trim(),
            uid: document.getElementById('mgmt-pl-uid').value.trim(),
            role: document.getElementById('mgmt-pl-role').value,
            activeSkill: document.getElementById('mgmt-pl-skill').value.trim(),
            loadout: document.getElementById('mgmt-pl-loadout').value.trim(),
            customBasePrice: document.getElementById('mgmt-pl-base').value,
            previousTeamId: document.getElementById('mgmt-pl-prev-team').value,
            previousPrice: document.getElementById('mgmt-pl-prev-price').value
          }
        });
        document.getElementById('mgmt-pl-name').value = '';
        document.getElementById('mgmt-pl-uid').value = '';
        document.getElementById('mgmt-pl-skill').value = '';
        document.getElementById('mgmt-pl-loadout').value = '';
        document.getElementById('mgmt-pl-base').value = '';
        document.getElementById('mgmt-pl-prev-price').value = '';
        renderAll();
        showToast('Player added to auction pool.');
      } catch (err) {
        showToast(err.message);
      }
    });

    document.getElementById('btn-mgmt-import-bulk')?.addEventListener('click', async () => {
      if (!currentAuction) return;
      const bulkText = document.getElementById('mgmt-pl-bulk').value;
      try {
        await apiPostAuction({
          action: 'add-players',
          auctionId: currentAuction.id,
          bulkText
        });
        document.getElementById('mgmt-pl-bulk').value = '';
        renderAll();
        showToast('Bulk players imported cleanly.');
      } catch (err) {
        showToast(err.message);
      }
    });

    // Edit Player Modal Save
    document.getElementById('btn-save-edit-player')?.addEventListener('click', async () => {
      if (!currentAuction) return;
      const errEl = document.getElementById('edit-player-error');
      errEl.style.display = 'none';
      const mode = document.getElementById('edit-pl-action-mode').value;
      const targetTeamId = document.getElementById('edit-pl-target-team').value;
      const overridePrice = document.getElementById('edit-pl-override-price').value;

      const payload = {
        action: 'edit-player',
        auctionId: currentAuction.id,
        playerId: document.getElementById('edit-pl-id').value,
        name: document.getElementById('edit-pl-name').value.trim(),
        uid: document.getElementById('edit-pl-uid').value.trim(),
        role: document.getElementById('edit-pl-role').value,
        activeSkill: document.getElementById('edit-pl-skill').value.trim(),
        loadout: document.getElementById('edit-pl-loadout').value.trim(),
        customBasePrice: document.getElementById('edit-pl-base').value,
        previousTeamId: document.getElementById('edit-pl-prev-team').value,
        previousPrice: document.getElementById('edit-pl-prev-price').value
      };

      if (mode === 'POOL' || mode === 'UNSOLD') {
        payload.manualStatus = mode;
      } else if (mode === 'RETAIN') {
        payload.retainForTeamId = targetTeamId;
        payload.retainCost = overridePrice;
      } else if (mode === 'MANUAL_SOLD') {
        payload.manualSoldTeamId = targetTeamId;
        payload.manualSoldPrice = overridePrice;
      }

      try {
        await apiPostAuction(payload);
        document.getElementById('modal-edit-player')?.classList.remove('show');
        renderAll();
        showToast('Player updated.');
      } catch (err) {
        errEl.textContent = err.message;
        errEl.style.display = 'block';
      }
    });

    // Rules & Pricing Save + Load CPL Preset
    document.getElementById('btn-mgmt-load-cpl')?.addEventListener('click', async () => {
      if (!currentAuction) return;
      try {
        await apiPostAuction({
          action: 'update-config',
          auctionId: currentAuction.id,
          useCplPreset: true,
          syncTeamsToConfig: document.getElementById('rule-sync-teams').checked
        });
        rulesFormPopulatedId = '';
        renderAll();
        showToast('CPL Rulebook Preset loaded (still 100% editable).');
      } catch (err) {
        showToast(err.message);
      }
    });

    document.getElementById('btn-mgmt-save-rules')?.addEventListener('click', async () => {
      if (!currentAuction) return;
      const slabLines = document.getElementById('rule-slabs-text').value
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const bidSlabs = slabLines.map((line) => {
        const [upTo, inc, ...lbl] = line.split(',').map((s) => s.trim());
        return {
          upTo: Number(upTo) || 100000,
          increment: Number(inc) || 500,
          label: lbl.join(', ')
        };
      });

      try {
        await apiPostAuction({
          action: 'update-config',
          auctionId: currentAuction.id,
          title: document.getElementById('rule-title').value.trim(),
          newManagementPassword: document.getElementById('rule-new-mgmt-pass').value,
          syncTeamsToConfig: document.getElementById('rule-sync-teams').checked,
          config: {
            presetName: 'Custom Management Rules',
            purseCap: document.getElementById('rule-purse-cap').value,
            squadSize: document.getElementById('rule-squad-size').value,
            stdBasePrice: document.getElementById('rule-std-base').value,
            unsoldBasePrice: document.getElementById('rule-unsold-base').value,
            reservePerSlot: document.getElementById('rule-reserve-slot').value,
            maxRetentions: document.getElementById('rule-max-retentions').value,
            maxRtmCards: document.getElementById('rule-max-rtm').value,
            lotDurationSec: document.getElementById('rule-lot-sec').value,
            bidIncrementResetSec: document.getElementById('rule-reset-sec').value,
            bidSlabs
          }
        });
        document.getElementById('rule-new-mgmt-pass').value = '';
        rulesFormPopulatedId = '';
        renderAll();
        showToast('Auction pricing & rules saved.');
      } catch (err) {
        showToast(err.message);
      }
    });
  }

  // BOOT
  bindEvents();
  refreshAuctionState(false);

  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(() => {
    if (!document.hidden && currentAuction) {
      refreshAuctionState(true);
    }
  }, 2000);

  if (clockTimer) clearInterval(clockTimer);
  clockTimer = setInterval(updateCountdownDisplay, 250);
})();
