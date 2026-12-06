// Vortex Mega Auction Room — CSP-Strict Client Runtime
// Supports Management (Password-Protected Full Admin), Owner (Claimed by Team Password), & Audience Live View.

(() => {
  const PORTAL_MODE = (document.body?.getAttribute('data-portal') || 'audience').toLowerCase();
  const CHAT_NAME_STORAGE_KEY = 'vortex_chat_name';
  let currentAuction = null;
  let globalViewerRole = 'audience';
  let auctionSummaries = [];
  let hasMasterEnvPassword = false;
  let activePoolTab = PORTAL_MODE === 'audience' ? 'SOLD' : 'QUEUE';
  let poolSearchQuery = '';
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
  let isBidSubmitting = false;
  let activeBidSubmitMode = '';
  let syncInFlight = false;
  let pendingRefresh = false;
  let pendingRefreshNeedMedia = false;
  let pendingRefreshSkipSince = false;
  let mutationEpoch = 0;
  let syncChannel = null;
  let serverClockOffsetMs = 0;
  let lastRtmControlsSig = '';

  // Millisecond Realtime WebSocket + Client Media Cache State
  let rtConfig = null;
  let rtSocket = null;
  let rtTopic = '';
  let rtJoinRef = '';
  let rtRefSeq = 1;
  let rtConnected = false;
  let rtHeartbeatTimer = null;
  let rtReconnectTimer = null;
  let rtBackoffMs = 500;
  let pollTimeoutTimer = null;
  let lastSyncedUpdatedAt = '';
  let lastPoolVersion = '';
  let lastMediaVersion = '';
  const playerPhotoCache = new Map();
  const teamLogoCache = new Map();
  let cplLogoCache = { hash: '', url: '' };
  const photoFetchInFlight = new Set();
  let lastSeatsSig = '';
  let lastTeamsBoardSig = '';
  let lastPoolTableSig = '';
  let lastMgmtSig = '';

  function syncServerClock(serverNow, reqStartMs) {
    const srv = Number(serverNow);
    if (!Number.isFinite(srv) || srv <= 0) return;
    const now = Date.now();
    const estLocal = Number.isFinite(reqStartMs) ? Math.round((reqStartMs + now) / 2) : now;
    serverClockOffsetMs = srv - estLocal;
  }

  function getSyncedNowMs() {
    return Date.now() + serverClockOffsetMs;
  }

  // Player & Branding Image Upload State
  let pendingAddPlayerPhoto = '';
  let pendingEditPlayerPhoto = null;
  let pendingTeamLogo = null;
  let pendingCplLogo = null;
  let brandingFormPopulatedSig = '';
  let appliedBrandingSig = '';
  let pendingImportFilePlayers = null;
  let pendingImportFileName = '';
  let draftTeamPreAddedPlayers = [];
  let lastRenderedFinalRostersSig = '';

  // Live Auction Chat State
  let chatSending = false;
  let lastRenderedChatSig = '';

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

  function setElText(id, text) {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  }

  function setElVal(id, value) {
    const el = document.getElementById(id);
    if (el) el.value = value;
  }

  function setElDisplay(id, displayVal) {
    const el = document.getElementById(id);
    if (el) el.style.display = displayVal;
  }

  function loadSavedChatName() {
    try {
      return String(window.localStorage?.getItem(CHAT_NAME_STORAGE_KEY) || '').trim().slice(0, 28);
    } catch (e) {
      return '';
    }
  }

  function saveChatName(name) {
    try {
      const trimmed = String(name || '').trim().slice(0, 28);
      if (trimmed) {
        window.localStorage?.setItem(CHAT_NAME_STORAGE_KEY, trimmed);
      } else {
        window.localStorage?.removeItem(CHAT_NAME_STORAGE_KEY);
      }
    } catch (e) {}
  }

  function showToast(msg, type) {
    const container = document.getElementById('auc-toast-container');
    if (!container) return;
    const text = String(msg ?? '');
    let resolvedType = type;
    if (resolvedType !== 'success' && resolvedType !== 'error' && resolvedType !== 'info') {
      if (/(fail|error|denied|invalid|blocked|unavailable|exceeds|cannot|unable|wrong|not found|not initialized|not supported|enter a |must be)/i.test(text)) {
        resolvedType = 'error';
      } else if (/(copied|unlocked|saved|added|imported|updated|created|joined|completed|loaded|executed|presented|sold)/i.test(text)) {
        resolvedType = 'success';
      } else {
        resolvedType = 'info';
      }
    }
    const el = document.createElement('div');
    el.className = `auc-toast ${resolvedType}`;
    el.setAttribute('role', resolvedType === 'error' ? 'alert' : 'status');
    el.textContent = text;
    container.appendChild(el);
    setTimeout(() => {
      el.remove();
    }, 3600);
  }

  function setSyncPillState(state = 'live', text = 'LIVE SYNC') {
    const pill = document.getElementById('auc-sync-pill');
    if (!pill) return;
    pill.classList.toggle('reconnecting', state === 'reconnecting');
    pill.textContent = text;
  }

  function compareIsoTs(a, b) {
    if (!a && !b) return 0;
    if (!a) return -1;
    if (!b) return 1;
    const ta = Date.parse(a);
    const tb = Date.parse(b);
    if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) {
      return ta > tb ? 1 : -1;
    }
    return a === b ? 0 : a > b ? 1 : -1;
  }

  function broadcastSyncPing(auctionId = '') {
    const payload = {
      type: 'auction-updated',
      auctionId: auctionId || currentAuction?.id || '',
      at: Date.now()
    };
    try {
      if (!syncChannel && typeof BroadcastChannel === 'function') {
        syncChannel = new BroadcastChannel('vortex_auction_sync');
      }
      syncChannel?.postMessage(payload);
    } catch (e) {}
    try {
      localStorage.setItem('vtx_auc_sync_ping', JSON.stringify(payload));
    } catch (e) {}
  }

  function getCachedCurPhotoHash() {
    const cp = currentAuction?.currentPlayer;
    if (!cp) return '';
    return cp.photoHash || playerPhotoCache.get(cp.id)?.hash || '';
  }

  async function fetchSinglePlayerPhoto(auctionId, playerId, expectedHash = '') {
    if (!auctionId || !playerId) return;
    const inflightKey = `${auctionId}:${playerId}:${expectedHash}`;
    if (photoFetchInFlight.has(inflightKey)) return;
    photoFetchInFlight.add(inflightKey);
    try {
      const params = new URLSearchParams({
        id: auctionId,
        photoFor: playerId,
        portal: PORTAL_MODE,
        _ts: String(Date.now())
      });
      const res = await fetch(`/api/auction?${params.toString()}`, {
        credentials: 'include',
        cache: 'no-store'
      });
      if (!res.ok) return;
      const data = await res.json().catch(() => ({}));
      const url = typeof data.photoUrl === 'string' ? data.photoUrl : '';
      const hash = data.photoHash || expectedHash || '';
      if (url && url.startsWith('data:image/')) {
        playerPhotoCache.set(playerId, { hash, url });
        if (currentAuction && currentAuction.id === auctionId) {
          if (currentAuction.currentPlayer && currentAuction.currentPlayer.id === playerId) {
            currentAuction.currentPlayer.photoUrl = url;
            currentAuction.currentPlayer.photoHash = hash;
          }
          const matchedP = (currentAuction.players || []).find((p) => p.id === playerId);
          if (matchedP) {
            matchedP.photoUrl = url;
            matchedP.photoHash = hash;
          }
          if (typeof renderStageAndOwnerDeck === 'function') {
            renderStageAndOwnerDeck();
          }
        }
      }
    } catch (e) {
    } finally {
      photoFetchInFlight.delete(inflightKey);
    }
  }

  function hydrateAuctionMedia(auction) {
    if (!auction || typeof auction !== 'object') return auction;
    let needFullMedia = false;

    if (Array.isArray(auction.teams)) {
      auction.teams.forEach((t) => {
        if (!t) return;
        if (typeof t.logoUrl === 'string' && t.logoUrl.startsWith('data:image/')) {
          teamLogoCache.set(t.id, { hash: t.logoHash || '', url: t.logoUrl });
        } else if (t.hasLogo) {
          const cached = teamLogoCache.get(t.id);
          if (cached && (!t.logoHash || cached.hash === t.logoHash)) {
            t.logoUrl = cached.url;
          } else if (auction.mediaStripped) {
            needFullMedia = true;
          }
        } else {
          teamLogoCache.delete(t.id);
        }
      });
    }

    const br = auction.config?.branding;
    if (br) {
      if (typeof br.cplLogoUrl === 'string' && br.cplLogoUrl.startsWith('data:image/')) {
        cplLogoCache = { hash: br.cplLogoHash || '', url: br.cplLogoUrl };
      } else if (br.hasCplLogo) {
        if (cplLogoCache.url && (!br.cplLogoHash || cplLogoCache.hash === br.cplLogoHash)) {
          br.cplLogoUrl = cplLogoCache.url;
        } else if (auction.mediaStripped) {
          needFullMedia = true;
        }
      } else {
        cplLogoCache = { hash: '', url: '' };
      }
    }

    if (Array.isArray(auction.players)) {
      auction.players.forEach((p) => {
        if (!p) return;
        if (typeof p.photoUrl === 'string' && p.photoUrl.startsWith('data:image/')) {
          playerPhotoCache.set(p.id, { hash: p.photoHash || '', url: p.photoUrl });
        } else if (p.hasPhoto) {
          const cached = playerPhotoCache.get(p.id);
          if (cached && (!p.photoHash || cached.hash === p.photoHash)) {
            p.photoUrl = cached.url;
          }
        }
      });
    }

    if (Array.isArray(auction.teams)) {
      auction.teams.forEach((t) => {
        if (!t || !Array.isArray(t.roster)) return;
        t.roster.forEach((rp) => {
          if (!rp) return;
          if (typeof rp.photoUrl === 'string' && rp.photoUrl.startsWith('data:image/')) {
            playerPhotoCache.set(rp.id, { hash: rp.photoHash || '', url: rp.photoUrl });
          } else if (rp.hasPhoto) {
            const cached = playerPhotoCache.get(rp.id);
            if (cached && (!rp.photoHash || cached.hash === rp.photoHash)) {
              rp.photoUrl = cached.url;
            }
          }
        });
      });
    }

    const cp = auction.currentPlayer;
    if (cp) {
      if (typeof cp.photoUrl === 'string' && cp.photoUrl.startsWith('data:image/')) {
        playerPhotoCache.set(cp.id, { hash: cp.photoHash || '', url: cp.photoUrl });
      } else if (cp.hasPhoto) {
        const cached = playerPhotoCache.get(cp.id);
        if (cached && (!cp.photoHash || cached.hash === cp.photoHash)) {
          cp.photoUrl = cached.url;
        } else if (auction.id) {
          fetchSinglePlayerPhoto(auction.id, cp.id, cp.photoHash || '');
        }
      }
    }

    if (needFullMedia && auction.id) {
      setTimeout(() => refreshAuctionState(true, false, { forceMedia: true }), 0);
    }
    return auction;
  }

  function scheduleNextPoll() {
    if (pollTimeoutTimer) {
      clearTimeout(pollTimeoutTimer);
      pollTimeoutTimer = null;
    }
    if (document.hidden) return;
    const delayMs = rtConnected ? 3000 : 600;
    pollTimeoutTimer = setTimeout(() => {
      refreshAuctionState(true).finally(() => {
        scheduleNextPoll();
      });
    }, delayMs);
  }

  function sendRealtimeNudge(auction) {
    if (!rtSocket || rtSocket.readyState !== 1 || !rtTopic || !auction?.id) return;
    try {
      const ref = String(++rtRefSeq);
      rtSocket.send(
        JSON.stringify({
          topic: rtTopic,
          event: 'broadcast',
          payload: {
            type: 'broadcast',
            event: 'auction_nudge',
            payload: { v: auction.updatedAt || new Date().toISOString() }
          },
          ref,
          join_ref: rtJoinRef
        })
      );
    } catch (e) {}
  }

  function applyRealtimeBroadcastDelta(delta) {
    if (!delta || !delta.v || !currentAuction) {
      if (!currentAuction) refreshAuctionState(true);
      return;
    }
    if (compareIsoTs(delta.v, currentAuction.updatedAt) <= 0) {
      return;
    }
    syncServerClock(delta.serverNow);
    currentAuction.updatedAt = delta.v;
    lastSyncedUpdatedAt = delta.v;
    if (delta.status) currentAuction.status = delta.status;
    if (delta.title) currentAuction.title = delta.title;
    if (delta.liveState) {
      const prevChat = currentAuction.liveState?.chatMessages;
      currentAuction.liveState = {
        ...delta.liveState,
        chatMessages: Array.isArray(delta.liveState.chatMessages) ? delta.liveState.chatMessages : prevChat || []
      };
    }

    if (delta.currentPlayer) {
      const cp = { ...delta.currentPlayer };
      if (cp.hasPhoto) {
        const cached = playerPhotoCache.get(cp.id);
        if (cached && (!cp.photoHash || cached.hash === cp.photoHash)) {
          cp.photoUrl = cached.url;
        } else {
          fetchSinglePlayerPhoto(currentAuction.id, cp.id, cp.photoHash || '');
        }
      }
      currentAuction.currentPlayer = cp;
      if (Array.isArray(currentAuction.players)) {
        const idx = currentAuction.players.findIndex((p) => p && p.id === cp.id);
        if (idx >= 0) {
          currentAuction.players[idx] = {
            ...currentAuction.players[idx],
            ...cp,
            photoUrl: cp.photoUrl || currentAuction.players[idx].photoUrl || ''
          };
        } else {
          currentAuction.players.push(cp);
        }
      }
    } else {
      currentAuction.currentPlayer = null;
    }

    if (Array.isArray(delta.teams) && delta.teams.length > 0 && Array.isArray(currentAuction.teams)) {
      const existingById = new Map(currentAuction.teams.map((t) => [t.id, t]));
      currentAuction.teams = delta.teams.map((dt) => {
        const prev = existingById.get(dt.id) || {};
        return {
          ...prev,
          ...dt,
          logoUrl: prev.logoUrl || teamLogoCache.get(dt.id)?.url || '',
          roster: prev.roster || [],
          preAddedPlayers: prev.preAddedPlayers || []
        };
      });
    }

    setSyncPillState('live', 'LIVE SYNC');
    renderAll();

    const poolChanged = Boolean(delta.poolVersion && delta.poolVersion !== lastPoolVersion);
    const mediaChanged = Boolean(delta.mediaVersion && delta.mediaVersion !== lastMediaVersion);
    if (poolChanged || mediaChanged) {
      refreshAuctionState(true, false, { forceMedia: mediaChanged, skipSince: true });
    }
  }

  function closeRealtimeSocket() {
    rtConnected = false;
    if (rtHeartbeatTimer) {
      clearInterval(rtHeartbeatTimer);
      rtHeartbeatTimer = null;
    }
    if (rtReconnectTimer) {
      clearTimeout(rtReconnectTimer);
      rtReconnectTimer = null;
    }
    if (rtSocket) {
      try {
        rtSocket.onopen = null;
        rtSocket.onmessage = null;
        rtSocket.onerror = null;
        rtSocket.onclose = null;
        rtSocket.close();
      } catch (e) {}
      rtSocket = null;
    }
    rtTopic = '';
  }

  function connectRealtimeSocket(auctionId) {
    if (!auctionId || !rtConfig?.url || !rtConfig?.apikey) return;
    if (typeof WebSocket !== 'function') return;
    const nextTopic = `realtime:auction:${auctionId}`;
    if (rtSocket && rtTopic === nextTopic && (rtSocket.readyState === 0 || rtSocket.readyState === 1)) {
      return;
    }
    closeRealtimeSocket();
    rtTopic = nextTopic;

    let wsUrl = '';
    try {
      const u = new URL(rtConfig.url);
      const proto = u.protocol === 'http:' ? 'ws:' : 'wss:';
      wsUrl = `${proto}//${u.host}/realtime/v1/websocket?apikey=${encodeURIComponent(rtConfig.apikey)}&vsn=1.0.0`;
    } catch (e) {
      return;
    }

    let ws;
    try {
      ws = new WebSocket(wsUrl);
    } catch (e) {
      return;
    }
    rtSocket = ws;

    ws.onopen = () => {
      if (rtSocket !== ws) return;
      rtJoinRef = String(++rtRefSeq);
      try {
        ws.send(
          JSON.stringify({
            topic: nextTopic,
            event: 'phx_join',
            payload: {
              config: {
                broadcast: { ack: false, self: false },
                presence: { enabled: false },
                private: false
              }
            },
            ref: rtJoinRef,
            join_ref: rtJoinRef
          })
        );
      } catch (e) {}
      if (rtHeartbeatTimer) clearInterval(rtHeartbeatTimer);
      rtHeartbeatTimer = setInterval(() => {
        if (rtSocket === ws && ws.readyState === 1) {
          try {
            ws.send(JSON.stringify({ topic: 'phoenix', event: 'heartbeat', payload: {}, ref: String(++rtRefSeq) }));
          } catch (e) {}
        }
      }, 25000);
    };

    ws.onmessage = (ev) => {
      if (rtSocket !== ws) return;
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch (e) {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      if (msg.event === 'phx_reply' && String(msg.ref) === String(rtJoinRef)) {
        if (msg.payload?.status === 'ok') {
          rtConnected = true;
          rtBackoffMs = 500;
          scheduleNextPoll();
          refreshAuctionState(true);
        }
        return;
      }
      if (msg.event === 'broadcast') {
        const inner = msg.payload || {};
        const bEvent = inner.event || '';
        const bPayload = inner.payload || inner;
        if (bEvent === 'auction_sync') {
          applyRealtimeBroadcastDelta(bPayload);
        } else if (bEvent === 'auction_nudge') {
          if (!currentAuction || (bPayload?.v && compareIsoTs(bPayload.v, currentAuction.updatedAt) > 0)) {
            refreshAuctionState(true);
          }
        }
      }
    };

    const handleDisconnect = () => {
      if (rtSocket !== ws) return;
      rtConnected = false;
      if (rtHeartbeatTimer) {
        clearInterval(rtHeartbeatTimer);
        rtHeartbeatTimer = null;
      }
      rtSocket = null;
      scheduleNextPoll();
      const targetAuc = currentAuction?.id;
      if (!document.hidden && targetAuc && rtReconnectTimer === null) {
        const wait = rtBackoffMs;
        rtBackoffMs = Math.min(5000, rtBackoffMs * 2);
        rtReconnectTimer = setTimeout(() => {
          rtReconnectTimer = null;
          if (!document.hidden && currentAuction?.id === targetAuc) {
            connectRealtimeSocket(targetAuc);
          }
        }, wait);
      }
    };

    ws.onerror = handleDisconnect;
    ws.onclose = handleDisconnect;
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
      if (url.searchParams.get('id') === id) return;
      url.searchParams.set('id', id);
      window.history.replaceState({}, '', url.toString());
    } catch (e) {}
  }

  function clearUrlAuctionId() {
    try {
      const url = new URL(window.location.href);
      if (!url.searchParams.has('id')) return;
      url.searchParams.delete('id');
      window.history.replaceState({}, '', url.toString());
    } catch (e) {}
  }

  async function apiGetAuction(id = '', opts = {}) {
    const params = new URLSearchParams();
    if (id) params.set('id', id);
    params.set('portal', PORTAL_MODE);
    if (opts.lite) params.set('lite', '1');
    if (opts.since) params.set('since', opts.since);
    if (opts.media === false) params.set('media', '0');
    if (opts.includeList) params.set('includeList', '1');
    if (opts.curPhotoHash) params.set('curPhotoHash', opts.curPhotoHash);
    params.set('_ts', String(Date.now()));

    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timeoutId = controller ? setTimeout(() => controller.abort(), 6500) : null;
    const reqStartMs = Date.now();
    try {
      const res = await fetch(`/api/auction?${params.toString()}`, {
        credentials: 'include',
        cache: 'no-store',
        ...(controller ? { signal: controller.signal } : {})
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const err = new Error(data.error || `Failed to load auction (${res.status})`);
        err.status = res.status;
        throw err;
      }
      syncServerClock(data?.auction?.serverNow ?? data?.serverNow, reqStartMs);
      return data;
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
    }
  }

  async function apiPostAuction(payload) {
    mutationEpoch += 1;
    const actionName = String(payload?.action || '');
    const heavyActions = new Set(['update-branding', 'upsert-team', 'add-players', 'edit-player', 'create-auction']);
    const useLiteResp = Boolean(currentAuction?.id && !heavyActions.has(actionName));
    const bodyWithPortal = {
      ...(payload || {}),
      portal: payload?.portal || PORTAL_MODE,
      ...(useLiteResp ? { liteResponse: true, curPhotoHash: getCachedCurPhotoHash() } : {})
    };
    const reqStartMs = Date.now();
    const res = await fetch('/api/auction', {
      method: 'POST',
      credentials: 'include',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(bodyWithPortal)
    });
    const data = await res.json().catch(() => ({}));
    syncServerClock(data?.auction?.serverNow, reqStartMs);
    if (!res.ok) {
      if (data.auction) {
        hydrateAuctionMedia(data.auction);
        currentAuction = data.auction;
        if (data.auction.updatedAt) lastSyncedUpdatedAt = data.auction.updatedAt;
        if (data.auction.poolVersion) lastPoolVersion = data.auction.poolVersion;
        if (data.auction.mediaVersion) lastMediaVersion = data.auction.mediaVersion;
        renderAll();
      }
      throw new Error(data.error || `Request failed (${res.status})`);
    }
    if (data.auction) {
      hydrateAuctionMedia(data.auction);
      currentAuction = data.auction;
      if (data.auction.updatedAt) lastSyncedUpdatedAt = data.auction.updatedAt;
      if (data.auction.poolVersion) lastPoolVersion = data.auction.poolVersion;
      if (data.auction.mediaVersion) lastMediaVersion = data.auction.mediaVersion;
      sendRealtimeNudge(currentAuction);
    }
    broadcastSyncPing(currentAuction?.id || bodyWithPortal.auctionId || '');
    return data;
  }

  async function refreshAuctionState(silent = false, force = false, opts = {}) {
    if (syncInFlight && !force) {
      pendingRefresh = true;
      if (opts.forceMedia) pendingRefreshNeedMedia = true;
      if (opts.skipSince) pendingRefreshSkipSince = true;
      return;
    }
    syncInFlight = true;
    const startEpoch = mutationEpoch;
    try {
      const urlId = getUrlAuctionId();
      const targetId = PORTAL_MODE === 'management' ? (currentAuction?.id || urlId) : (urlId || currentAuction?.id);
      const isSameLoadedRoom = Boolean(targetId && currentAuction && currentAuction.id === targetId);
      const needMedia = Boolean(opts.forceMedia) || !isSameLoadedRoom;
      const getOpts = isSameLoadedRoom
        ? {
            lite: true,
            since: force || opts.skipSince || opts.forceMedia ? '' : lastSyncedUpdatedAt,
            media: needMedia,
            curPhotoHash: getCachedCurPhotoHash(),
            includeList: PORTAL_MODE === 'management' && auctionSummaries.length === 0
          }
        : {};

      let data;
      try {
        data = await apiGetAuction(targetId, getOpts);
      } catch (err) {
        if (err && err.status === 404 && targetId) {
          if (PORTAL_MODE !== 'management' && urlId) {
            currentAuction = null;
            lastSyncedUpdatedAt = '';
            globalViewerRole = 'audience';
            renderAll();
            setSyncPillState('reconnecting', 'ROOM NOT FOUND');
            if (!silent) showToast('This auction link is invalid or has been deleted.', 'error');
            return;
          }
          clearUrlAuctionId();
          currentAuction = null;
          lastSyncedUpdatedAt = '';
          data = await apiGetAuction('');
        } else {
          throw err;
        }
      }
      if (mutationEpoch !== startEpoch && !force) {
        return;
      }
      if (data.realtime) {
        rtConfig = data.realtime;
      }
      if (data.unchanged) {
        setSyncPillState('live', 'LIVE SYNC');
        return;
      }
      if (Array.isArray(data.auctions)) {
        auctionSummaries = data.auctions;
      }
      hasMasterEnvPassword = Boolean(data.hasMasterEnvPassword);
      if (data.auction) {
        if (
          !force &&
          currentAuction &&
          currentAuction.id === data.auction.id &&
          data.auction.updatedAt &&
          currentAuction.updatedAt &&
          compareIsoTs(data.auction.updatedAt, currentAuction.updatedAt) < 0
        ) {
          return;
        }
        hydrateAuctionMedia(data.auction);
        currentAuction = data.auction;
        lastSyncedUpdatedAt = data.auction.updatedAt || '';
        lastPoolVersion = data.auction.poolVersion || '';
        lastMediaVersion = data.auction.mediaVersion || '';
        globalViewerRole = data.auction.viewerRole || data.viewerRole || 'audience';
        setUrlAuctionId(currentAuction.id);
        connectRealtimeSocket(currentAuction.id);
      } else {
        currentAuction = null;
        lastSyncedUpdatedAt = '';
        globalViewerRole = data.viewerRole || 'audience';
      }
      setSyncPillState('live', 'LIVE SYNC');
      renderAll();
    } catch (err) {
      setSyncPillState('reconnecting', 'RECONNECTING');
      if (!silent) showToast(err.message, 'error');
    } finally {
      syncInFlight = false;
      if (pendingRefresh) {
        const queuedMedia = pendingRefreshNeedMedia;
        const queuedSkipSince = pendingRefreshSkipSince;
        pendingRefresh = false;
        pendingRefreshNeedMedia = false;
        pendingRefreshSkipSince = false;
        setTimeout(() => refreshAuctionState(true, false, { forceMedia: queuedMedia, skipSince: queuedSkipSince }), 0);
      }
    }
  }

  function isMgmtUnlocked() {
    return globalViewerRole === 'management' || currentAuction?.viewerRole === 'management';
  }

  function setUploadPreview(imgId, clearBtnId, dataUrl) {
    const imgEl = document.getElementById(imgId);
    const clearBtn = document.getElementById(clearBtnId);
    const hasImg = typeof dataUrl === 'string' && dataUrl.startsWith('data:image/');
    if (imgEl) {
      if (hasImg) {
        imgEl.src = dataUrl;
        imgEl.style.display = 'block';
      } else {
        imgEl.removeAttribute('src');
        imgEl.style.display = 'none';
      }
    }
    if (clearBtn) {
      clearBtn.style.display = hasImg ? 'inline-flex' : 'none';
    }
  }

  async function compressPlayerPhotoToDataUrl(file) {
    if (!file) return '';
    const mime = String(file.type || '').toLowerCase();
    if (!mime.startsWith('image/') || mime === 'image/svg+xml') {
      throw new Error('Please upload a PNG, JPEG, or WebP image file (SVG is not allowed).');
    }
    if (file.size > 12 * 1024 * 1024) {
      throw new Error('Image file is too large. Please pick an image under 12MB.');
    }

    const sourceDataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
      reader.onerror = () => reject(new Error('Could not read the selected image file.'));
      reader.readAsDataURL(file);
    });
    if (!sourceDataUrl) {
      throw new Error('Could not read the selected image file.');
    }

    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Could not decode the selected image file.'));
      el.src = sourceDataUrl;
    });

    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Browser canvas is unavailable for image processing.');

    let maxW = 480;
    let maxH = 600;
    const encodeAttempt = (wCap, hCap, format, quality) => {
      const scale = Math.min(1, wCap / (img.naturalWidth || img.width || 1), hCap / (img.naturalHeight || img.height || 1));
      canvas.width = Math.max(1, Math.round((img.naturalWidth || img.width || 1) * scale));
      canvas.height = Math.max(1, Math.round((img.naturalHeight || img.height || 1) * scale));
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      return canvas.toDataURL(format, quality);
    };

    let best = encodeAttempt(maxW, maxH, 'image/webp', 0.84);
    if (!best.startsWith('data:image/webp')) {
      best = encodeAttempt(maxW, maxH, 'image/jpeg', 0.84);
    }
    const qualities = [0.72, 0.58, 0.45];
    for (const q of qualities) {
      if (best.length <= 185000) break;
      const fmt = best.startsWith('data:image/webp') ? 'image/webp' : 'image/jpeg';
      best = encodeAttempt(maxW, maxH, fmt, q);
    }
    if (best.length > 210000) {
      best = encodeAttempt(260, 320, 'image/jpeg', 0.62);
    }
    if (!/^data:image\/(png|jpeg|jpg|webp);base64,/i.test(best) || best.length > 218000) {
      throw new Error('Compressed image still exceeded upload size limit. Please pick a simpler image.');
    }
    return best;
  }

  function normalizeBrandHex(raw, fallback) {
    const s = String(raw || '').trim();
    return /^#[0-9a-f]{6}$/i.test(s) ? s.toLowerCase() : fallback;
  }

  function hexToRgbTriplet(hex, fallback = '245, 158, 11') {
    const clean = normalizeBrandHex(hex, '');
    if (!clean) return fallback;
    const r = parseInt(clean.slice(1, 3), 16);
    const g = parseInt(clean.slice(3, 5), 16);
    const b = parseInt(clean.slice(5, 7), 16);
    return `${r}, ${g}, ${b}`;
  }

  function rgbToHex(r, g, b) {
    const clampByte = (v) => Math.max(0, Math.min(255, Math.round(v)));
    return '#' + [clampByte(r), clampByte(g), clampByte(b)].map((v) => v.toString(16).padStart(2, '0')).join('');
  }

  async function compressLogoToDataUrl(file, maxDim = 220) {
    if (!file) return '';
    const mime = String(file.type || '').toLowerCase();
    if (!mime.startsWith('image/') || mime === 'image/svg+xml') {
      throw new Error('Please upload a PNG, JPEG, or WebP logo file (SVG is not allowed).');
    }
    if (file.size > 12 * 1024 * 1024) {
      throw new Error('Logo file is too large. Please pick an image under 12MB.');
    }

    const sourceDataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('Could not read logo file.'));
      reader.readAsDataURL(file);
    });

    const img = await new Promise((resolve, reject) => {
      const imageEl = new Image();
      imageEl.onload = () => resolve(imageEl);
      imageEl.onerror = () => reject(new Error('Invalid or corrupt logo image.'));
      imageEl.src = sourceDataUrl;
    });

    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Browser canvas is unavailable for logo processing.');

    const encodeLogo = (cap, fmt, quality) => {
      const scale = Math.min(1, cap / (img.naturalWidth || img.width || 1), cap / (img.naturalHeight || img.height || 1));
      canvas.width = Math.max(1, Math.round((img.naturalWidth || img.width || 1) * scale));
      canvas.height = Math.max(1, Math.round((img.naturalHeight || img.height || 1) * scale));
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      return canvas.toDataURL(fmt, quality);
    };

    const dimSteps = [maxDim, 160, 128];
    const qualitySteps = [0.9, 0.78, 0.64];
    let best = '';
    for (const dim of dimSteps) {
      for (const q of qualitySteps) {
        let candidate = encodeLogo(dim, 'image/webp', q);
        if (!candidate.startsWith('data:image/webp')) {
          candidate = encodeLogo(dim, 'image/png');
        }
        best = candidate;
        if (best.length <= 150000) break;
      }
      if (best.length <= 150000) break;
    }

    if (!/^data:image\/(png|jpeg|jpg|webp);base64,/i.test(best) || best.length > 155000) {
      throw new Error('Compressed logo still exceeded 150KB limit. Please pick a simpler icon.');
    }
    return best;
  }

  async function extractPaletteFromLogoDataUrl(dataUrl) {
    if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) {
      return {
        themePrimary: '#f59e0b',
        themeSecondary: '#22d3ee',
        themeBgHex: '#06080d',
        note: 'Using default studio arena colors.'
      };
    }

    const img = await new Promise((resolve, reject) => {
      const imageEl = new Image();
      imageEl.onload = () => resolve(imageEl);
      imageEl.onerror = () => reject(new Error('Could not decode logo image for color extraction.'));
      imageEl.src = dataUrl;
    });

    const sampleSize = 48;
    const canvas = document.createElement('canvas');
    canvas.width = sampleSize;
    canvas.height = sampleSize;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) {
      return {
        themePrimary: '#f59e0b',
        themeSecondary: '#22d3ee',
        themeBgHex: '#06080d',
        note: 'Canvas color sampling unavailable.'
      };
    }

    ctx.clearRect(0, 0, sampleSize, sampleSize);
    ctx.drawImage(img, 0, 0, sampleSize, sampleSize);
    const data = ctx.getImageData(0, 0, sampleSize, sampleSize).data;

    const vividBuckets = new Map();
    const neutralBuckets = new Map();
    let totalOpaque = 0;
    let totalVivid = 0;
    for (let i = 0; i < data.length; i += 4) {
      const a = data[i + 3];
      if (a < 120) continue;
      totalOpaque += 1;
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const maxC = Math.max(r, g, b);
      const minC = Math.min(r, g, b);
      const chroma = maxC - minC;
      const sat = maxC > 0 ? chroma / maxC : 0;
      const key = `${r >> 4}_${g >> 4}_${b >> 4}`;
      const isExtremeBW = (r > 245 && g > 245 && b > 245) || (r < 18 && g < 18 && b < 18);
      if (!isExtremeBW && sat >= 0.22 && chroma >= 24) {
        totalVivid += 1;
        const prev = vividBuckets.get(key) || { count: 0, rSum: 0, gSum: 0, bSum: 0, satSum: 0 };
        prev.count += 1;
        prev.rSum += r;
        prev.gSum += g;
        prev.bSum += b;
        prev.satSum += sat;
        vividBuckets.set(key, prev);
      } else {
        const prev = neutralBuckets.get(key) || { count: 0, rSum: 0, gSum: 0, bSum: 0, satSum: 0 };
        prev.count += 1;
        prev.rSum += r;
        prev.gSum += g;
        prev.bSum += b;
        prev.satSum += sat;
        neutralBuckets.set(key, prev);
      }
    }

    if (totalOpaque === 0) {
      return {
        themePrimary: '#f59e0b',
        themeSecondary: '#22d3ee',
        themeBgHex: '#06080d',
        note: 'Logo pixels were transparent; using studio defaults.'
      };
    }

    const hasColorfulPixels = vividBuckets.size > 0 && totalVivid >= Math.max(12, Math.round(totalOpaque * 0.025));
    if (!hasColorfulPixels) {
      return {
        themePrimary: '#e2e8f0',
        themeSecondary: '#94a3b8',
        themeBgHex: '#1b202b',
        note: 'Monochrome / metallic CPL logo detected • Applied Platinum Slate Studio Theme (adjust colors below anytime)'
      };
    }

    const toEntries = (map) =>
      Array.from(map.values())
        .map((entry) => {
          const r = entry.rSum / entry.count;
          const g = entry.gSum / entry.count;
          const b = entry.bSum / entry.count;
          const avgSat = entry.satSum / entry.count;
          const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
          const lumBoost = lum >= 0.25 && lum <= 0.85 ? 1.25 : 0.9;
          const score = entry.count * (0.45 + avgSat * 2.2) * lumBoost;
          return { r, g, b, avgSat, count: entry.count, score };
        })
        .sort((x, y) => y.score - x.score);

    const sorted = toEntries(vividBuckets);
    const primaryEntry = sorted[0];
    let pr = primaryEntry.r;
    let pg = primaryEntry.g;
    let pb = primaryEntry.b;
    const primaryLum = (0.299 * pr + 0.587 * pg + 0.114 * pb) / 255;
    if (primaryLum < 0.30) {
      const lift = 0.30 / Math.max(0.05, primaryLum);
      pr = Math.min(245, pr * lift + 28);
      pg = Math.min(245, pg * lift + 28);
      pb = Math.min(245, pb * lift + 28);
    }
    const themePrimary = rgbToHex(pr, pg, pb);

    let secondaryEntry = null;
    for (let i = 1; i < sorted.length; i++) {
      const cand = sorted[i];
      const dist = Math.hypot(cand.r - primaryEntry.r, cand.g - primaryEntry.g, cand.b - primaryEntry.b);
      if (dist >= 68) {
        secondaryEntry = cand;
        break;
      }
    }
    let themeSecondary;
    if (secondaryEntry) {
      let sr = secondaryEntry.r;
      let sg = secondaryEntry.g;
      let sb = secondaryEntry.b;
      const sLum = (0.299 * sr + 0.587 * sg + 0.114 * sb) / 255;
      if (sLum < 0.28) {
        const lift = 0.28 / Math.max(0.05, sLum);
        sr = Math.min(245, sr * lift + 24);
        sg = Math.min(245, sg * lift + 24);
        sb = Math.min(245, sb * lift + 24);
      }
      themeSecondary = rgbToHex(sr, sg, sb);
    } else {
      // Crisp bright tint derived from primary when logo uses one hue
      themeSecondary = rgbToHex(
        Math.min(255, Math.round(pr + (255 - pr) * 0.42)),
        Math.min(255, Math.round(pg + (255 - pg) * 0.42)),
        Math.min(255, Math.round(pb + (255 - pb) * 0.42))
      );
    }

    // Richly hue-matched dark studio backdrop preserving >= 7:1 white-text contrast
    const normMax = Math.max(1, primaryEntry.r, primaryEntry.g, primaryEntry.b);
    const themeBgHex = rgbToHex(
      Math.round(10 + (primaryEntry.r / normMax) * 58),
      Math.round(10 + (primaryEntry.g / normMax) * 52),
      Math.round(14 + (primaryEntry.b / normMax) * 58)
    );

    return {
      themePrimary,
      themeSecondary,
      themeBgHex,
      note: `Extracted Primary ${themePrimary.toUpperCase()} • Accent ${themeSecondary.toUpperCase()} • Backdrop ${themeBgHex.toUpperCase()}`
    };
  }

  function updateDynamicFavicon(logoUrl) {
    let iconLink = document.getElementById('auc-dynamic-favicon');
    if (typeof logoUrl === 'string' && logoUrl.startsWith('data:image/')) {
      if (!iconLink) {
        iconLink = document.createElement('link');
        iconLink.id = 'auc-dynamic-favicon';
        iconLink.rel = 'icon';
        document.head.appendChild(iconLink);
      }
      if (iconLink.getAttribute('href') !== logoUrl) {
        iconLink.setAttribute('href', logoUrl);
      }
    } else if (iconLink) {
      iconLink.remove();
    }
  }

  function renderBrandingPreviewCard(branding) {
    const b = branding || {};
    const primary = normalizeBrandHex(b.themePrimary, '#f59e0b');
    const secondary = normalizeBrandHex(b.themeSecondary, '#22d3ee');
    const bgHex = normalizeBrandHex(b.themeBgHex, '#06080d');
    const logoUrl = typeof b.cplLogoUrl === 'string' && b.cplLogoUrl.startsWith('data:image/') ? b.cplLogoUrl : '';
    const card = document.getElementById('mgmt-branding-preview-card');
    if (card) {
      card.style.setProperty('--preview-primary-rgb', hexToRgbTriplet(primary, '245, 158, 11'));
      card.style.setProperty('--preview-secondary-rgb', hexToRgbTriplet(secondary, '34, 211, 238'));
      card.style.setProperty('--preview-bg-base', bgHex);
      card.style.borderColor = `rgba(${hexToRgbTriplet(primary, '245, 158, 11')}, 0.45)`;
    }
    const imgEl = document.getElementById('mgmt-branding-preview-img');
    const fallbackEl = document.getElementById('mgmt-branding-preview-fallback');
    if (imgEl && fallbackEl) {
      if (logoUrl) {
        imgEl.src = logoUrl;
        imgEl.style.display = 'block';
        fallbackEl.style.display = 'none';
      } else {
        imgEl.removeAttribute('src');
        imgEl.style.display = 'none';
        fallbackEl.style.display = 'inline';
      }
    }
    const swP = document.getElementById('mgmt-swatch-primary');
    const swS = document.getElementById('mgmt-swatch-secondary');
    const swB = document.getElementById('mgmt-swatch-bg');
    if (swP) {
      swP.textContent = `Primary ${primary.toUpperCase()}`;
      swP.style.borderColor = primary;
    }
    if (swS) {
      swS.textContent = `Accent ${secondary.toUpperCase()}`;
      swS.style.borderColor = secondary;
    }
    if (swB) {
      swB.textContent = `Backdrop ${bgHex.toUpperCase()}`;
      swB.style.background = bgHex;
    }
  }

  function applyAuctionBranding(overrideBranding = null) {
    const raw = overrideBranding || currentAuction?.config?.branding || {};
    const cplLogoUrl = typeof raw.cplLogoUrl === 'string' && raw.cplLogoUrl.startsWith('data:image/') ? raw.cplLogoUrl : '';
    const themePrimary = normalizeBrandHex(raw.themePrimary, '#f59e0b');
    const themeSecondary = normalizeBrandHex(raw.themeSecondary, '#22d3ee');
    const themeBgHex = normalizeBrandHex(raw.themeBgHex, '#06080d');
    const useLogoBackdrop = raw.useLogoBackdrop !== false;

    const sig = `${cplLogoUrl.length}:${cplLogoUrl.slice(0, 48)}:${themePrimary}:${themeSecondary}:${themeBgHex}:${useLogoBackdrop}`;
    if (sig !== appliedBrandingSig) {
      appliedBrandingSig = sig;
      const rootStyle = document.documentElement.style;
      rootStyle.setProperty('--brand-primary', themePrimary);
      rootStyle.setProperty('--brand-primary-rgb', hexToRgbTriplet(themePrimary, '245, 158, 11'));
      rootStyle.setProperty('--brand-secondary', themeSecondary);
      rootStyle.setProperty('--brand-secondary-rgb', hexToRgbTriplet(themeSecondary, '34, 211, 238'));
      rootStyle.setProperty('--brand-bg-base', themeBgHex);
      rootStyle.setProperty('--brand-bg-rgb', hexToRgbTriplet(themeBgHex, '6, 8, 13'));

      const hasCustomTheme = Boolean(cplLogoUrl) || themePrimary !== '#f59e0b' || themeSecondary !== '#22d3ee' || themeBgHex !== '#06080d';
      const showStageLogo = Boolean(cplLogoUrl && useLogoBackdrop);
      document.body.classList.toggle('has-cpl-branding', hasCustomTheme);
      document.body.classList.toggle('has-cpl-backdrop-img', showStageLogo);

      const arenaBgImg = document.getElementById('auc-arena-bg-img');
      if (arenaBgImg) {
        if (showStageLogo) {
          arenaBgImg.src = cplLogoUrl;
          arenaBgImg.style.display = 'block';
        } else {
          arenaBgImg.removeAttribute('src');
          arenaBgImg.style.display = 'none';
        }
      }

      const crestImg = document.getElementById('auc-brand-logo-img');
      const crestSvg = document.getElementById('auc-brand-crest-svg');
      if (crestImg) {
        if (cplLogoUrl) {
          crestImg.src = cplLogoUrl;
          crestImg.style.display = 'block';
        } else {
          crestImg.removeAttribute('src');
          crestImg.style.display = 'none';
        }
      }
      if (crestSvg) {
        crestSvg.style.display = cplLogoUrl ? 'none' : 'block';
      }

      const pedestalImg = document.getElementById('auc-pedestal-logo-img');
      if (pedestalImg) {
        if (showStageLogo) {
          pedestalImg.src = cplLogoUrl;
          pedestalImg.style.display = 'block';
        } else {
          pedestalImg.removeAttribute('src');
          pedestalImg.style.display = 'none';
        }
      }

      const watermarkImg = document.getElementById('auc-stage-watermark-img');
      if (watermarkImg) {
        if (showStageLogo) {
          watermarkImg.src = cplLogoUrl;
          watermarkImg.style.display = 'block';
        } else {
          watermarkImg.removeAttribute('src');
          watermarkImg.style.display = 'none';
        }
      }

      updateDynamicFavicon(cplLogoUrl);
    }

    renderBrandingPreviewCard({
      cplLogoUrl,
      themePrimary,
      themeSecondary,
      themeBgHex,
      useLogoBackdrop
    });
  }

  function formatChatTime(isoStr) {
    if (!isoStr) return '';
    const d = new Date(isoStr);
    if (Number.isNaN(d.getTime())) return '';
    try {
      return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    } catch (e) {
      return '';
    }
  }

  function renderLiveChatUI(forceScroll = false) {
    const msgs = Array.isArray(currentAuction?.liveState?.chatMessages)
      ? currentAuction.liveState.chatMessages
      : [];
    const canModerate = PORTAL_MODE === 'management' && isMgmtUnlocked();

    const hdrCount = document.getElementById('hdr-chat-count');
    if (hdrCount) hdrCount.textContent = String(msgs.length);

    const pillEl = document.getElementById('auc-chat-count-pill');
    if (pillEl) {
      pillEl.textContent = `${msgs.length} ${msgs.length === 1 ? 'Message' : 'Messages'}`;
    }

    const clearBtn = document.getElementById('btn-chat-clear');
    if (clearBtn) {
      clearBtn.style.display = canModerate && msgs.length > 0 ? '' : 'none';
    }

    const roleHintEl = document.getElementById('auc-chat-role-hint');
    if (roleHintEl) {
      if (isMgmtUnlocked()) {
        roleHintEl.textContent = 'Host';
      } else if (currentAuction?.viewerRole === 'owner') {
        const ownerTag = currentAuction.viewerTeamTag || currentAuction.viewerTeamName || 'Team Owner';
        roleHintEl.textContent = ownerTag;
      } else {
        roleHintEl.textContent = 'Visitor';
      }
    }

    const nameInput = document.getElementById('input-chat-name');
    if (nameInput && !nameInput.value && document.activeElement !== nameInput) {
      const savedName = loadSavedChatName();
      if (savedName) {
        nameInput.value = savedName;
      } else if (currentAuction?.viewerRole === 'owner' && currentAuction?.viewerTeamName) {
        nameInput.placeholder = `${currentAuction.viewerTeamName} (or custom name)...`;
      } else if (isMgmtUnlocked()) {
        nameInput.placeholder = 'Auction Host (or custom name)...';
      }
    }

    const listEl = document.getElementById('auc-chat-messages');
    if (!listEl) return;

    const sig = `${currentAuction?.id || ''}|${canModerate ? '1' : '0'}|${msgs.map((m) => `${m.id}:${m.at}`).join(',')}`;
    if (sig === lastRenderedChatSig) {
      if (forceScroll) {
        listEl.scrollTop = listEl.scrollHeight;
      }
      return;
    }

    const wasNearBottom = !lastRenderedChatSig || (listEl.scrollHeight - listEl.scrollTop - listEl.clientHeight < 48);
    lastRenderedChatSig = sig;

    if (!msgs.length) {
      listEl.innerHTML = '<div class="auc-muted-empty">No messages yet. Say hi or cheer for your franchise!</div>';
      return;
    }

    listEl.innerHTML = msgs
      .map((m) => {
        const isMgmt = m.role === 'management';
        const isOwner = m.role === 'owner';
        const rowCls = isMgmt ? 'auc-chat-msg is-mgmt' : isOwner ? 'auc-chat-msg' : 'auc-chat-msg is-audience';
        const safeColor = /^#[0-9a-fA-F]{6}$/.test(String(m.teamColor || '')) ? m.teamColor : '';
        const borderStyle = isOwner && safeColor ? ` style="border-left-color: ${safeColor};"` : '';
        const badgeCls = isMgmt ? 'auc-chat-badge mgmt' : 'auc-chat-badge';
        const badgeLabel = isMgmt ? 'HOST' : isOwner ? (m.teamTag || m.teamName || 'OWNER') : 'FAN';
        const badgeStyle = isOwner && safeColor
          ? ` style="border-color: ${safeColor}; color: ${safeColor}; background: rgba(15, 23, 42, 0.72);"`
          : '';
        const timeStr = formatChatTime(m.at);
        const delHtml = canModerate && m.id
          ? `<button type="button" class="auc-chat-del-btn" data-auc-action="chat-delete" data-msg-id="${escapeHtml(m.id)}" title="Delete message" aria-label="Delete message">&times;</button>`
          : '';
        return `
          <div class="${rowCls}"${borderStyle}>
            <div class="auc-chat-msg-head">
              <div class="auc-chat-author-wrap">
                <span class="${badgeCls}"${badgeStyle}>${escapeHtml(badgeLabel)}</span>
                <span class="auc-chat-author">${escapeHtml(m.displayName || 'Participant')}</span>
              </div>
              <div class="auc-chat-meta-right">
                ${timeStr ? `<span class="auc-chat-time">${escapeHtml(timeStr)}</span>` : ''}
                ${delHtml}
              </div>
            </div>
            <div class="auc-chat-body">${escapeHtml(m.text || '')}</div>
          </div>`;
      })
      .join('');

    if (forceScroll || wasNearBottom) {
      listEl.scrollTop = listEl.scrollHeight;
    }
  }

  async function sendLiveChatMessage() {
    if (!currentAuction || chatSending) return;
    const msgInput = document.getElementById('input-chat-msg');
    const nameInput = document.getElementById('input-chat-name');
    const sendBtn = document.getElementById('btn-chat-send');
    const text = String(msgInput?.value || '').trim().slice(0, 220);
    if (!text) {
      msgInput?.focus();
      return;
    }
    const displayName = String(nameInput?.value || '').trim().slice(0, 28);
    if (displayName) {
      saveChatName(displayName);
    }

    chatSending = true;
    if (sendBtn) {
      sendBtn.disabled = true;
      sendBtn.textContent = '...';
    }
    try {
      const data = await apiPostAuction({
        action: 'send-chat',
        auctionId: currentAuction.id,
        displayName,
        message: text
      });
      if (msgInput) msgInput.value = '';
      if (data.auction) {
        currentAuction = data.auction;
        renderLiveChatUI(true);
      } else {
        await refreshAuctionState(true, true);
      }
    } catch (err) {
      showToast(err.message || 'Could not send message.', 'error');
    } finally {
      chatSending = false;
      if (sendBtn) {
        sendBtn.disabled = false;
        sendBtn.textContent = 'Send';
      }
      msgInput?.focus();
    }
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

    if (PORTAL_MODE === 'management' && selector && document.activeElement !== selector) {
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

    if (lockRoomSel && document.activeElement !== lockRoomSel) {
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
      if (gateTeamSel && !isOwnerClaimed && document.activeElement !== gateTeamSel) {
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

    const seatsSig = [
      currentAuction.id,
      PORTAL_MODE,
      currentAuction.viewerRole,
      currentAuction.claimedTeamId || '',
      live.phase || '',
      live.highestTeamId || '',
      live.currentBid || 0,
      cfg.purseCap || 0,
      cfg.squadSize || 0,
      teams
        .map((t) => [
          t.id,
          t.name,
          t.tag,
          t.color || '',
          typeof t.logoUrl === 'string' && t.logoUrl.startsWith('data:image/') ? t.logoHash || '1' : '0',
          t.purseRemaining || 0,
          t.filledSlots || 0,
          t.openSlots || 0,
          t.rtmCardsRemaining || 0,
          t.isBidLocked ? 1 : 0
        ].join(','))
        .join('|')
    ].join('::');

    if (seatsSig === lastSeatsSig) return;
    lastSeatsSig = seatsSig;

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
      const isLocked = Number(t.openSlots) <= 0 || Number(t.purseRemaining) <= 0 || Boolean(t.isBidLocked);
      const lockLabel = Number(t.openSlots) <= 0 ? 'FULL' : '0 PTS';
      const cls = ['auc-seat-pod', isActiveBidder ? 'active-bidder' : '', isYours ? 'is-yours' : '', isLocked ? 'is-full' : '']
        .filter(Boolean)
        .join(' ');
      const purseCap = Math.max(1, Number(cfg.purseCap) || Number(t.purseTotal) || 1);
      const purseRem = Math.max(0, Number(t.purseRemaining) || 0);
      const pursePct = Math.max(0, Math.min(100, Math.round((purseRem / purseCap) * 100)));
      const purseFillTone = pursePct <= 15 ? ' critical' : pursePct <= 35 ? ' low' : '';

      const hasLogo = typeof t.logoUrl === 'string' && t.logoUrl.startsWith('data:image/');
      return `
        <div class="${cls}">
          <div class="auc-seat-top">
            <div class="auc-seat-tag-wrap">
              ${
                hasLogo
                  ? `<img class="auc-seat-logo" src="${escapeHtml(t.logoUrl)}" alt="${escapeHtml(t.tag)} logo">`
                  : `<span class="auc-seat-dot" style="background:${escapeHtml(t.color || '#22d3ee')};"></span>`
              }
              <span class="auc-seat-name" title="${escapeHtml(t.name)}">${escapeHtml(t.name)}</span>
            </div>
            <div style="display:flex; align-items:center; gap:4px; flex-shrink:0;">
              ${isLocked ? `<span class="auc-seat-lock-pill">${lockLabel}</span>` : ''}
              <span class="auc-pill-muted" style="padding:2px 6px; font-size:9px;">${escapeHtml(t.tag)}</span>
            </div>
          </div>
          <div class="auc-seat-meta">
            <strong>${purseRem.toLocaleString()}</strong>
            <span>${t.filledSlots}/${Number(cfg.squadSize)} • ${t.rtmCardsRemaining} RTM</span>
          </div>
          <div class="auc-seat-purse-bar" role="progressbar" aria-label="${escapeHtml(t.name)} purse remaining" aria-valuenow="${pursePct}" aria-valuemin="0" aria-valuemax="100" title="${pursePct}% of purse cap remaining">
            <div class="auc-seat-purse-fill${purseFillTone}" style="width:${pursePct}%;"></div>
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
      triggerAnimClass(document.getElementById('auc-timer-box'), 'auc-timer-reset-flash');
      lastCountdownTickSec = -1;
      playAuctionSound('bid');
    }
    prevBidSig = bidSig;

    // 4. Detect RTM Prompt Entry (Call / Counter / Final Confirm)
    if (phase !== prevPhase && (phase === 'RTM_PENDING' || phase === 'RTM_COUNTER' || phase === 'RTM_FINAL')) {
      playAuctionSound('rtm');
      const role = currentAuction.viewerRole;
      const cid = currentAuction.claimedTeamId;
      const myRtmTurn =
        (PORTAL_MODE === 'management' && role === 'management') ||
        (PORTAL_MODE === 'owner' && role === 'owner' && (
          (phase === 'RTM_PENDING' && cid === live.rtmTeamId) ||
          ((phase === 'RTM_FINAL' || phase === 'RTM_COUNTER') && cid === live.highestTeamId)
        ));
      if (myRtmTurn) {
        document.getElementById('auc-rtm-banner')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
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

  function formatTimerSeconds(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const lotDuration = Number(currentAuction?.config?.lotDurationSec) || 60;
    if (s >= 60 || lotDuration >= 60) {
      const m = Math.floor(s / 60);
      const rem = s % 60;
      return `${m}:${String(rem).padStart(2, '0')}`;
    }
    return `${s}s`;
  }

  function updateCountdownDisplay() {
    const timerValEl = document.getElementById('auc-timer-seconds');
    const timerBarEl = document.getElementById('auc-timer-bar');
    if (!timerValEl || !timerBarEl || !currentAuction) return;

    const live = currentAuction.liveState || {};
    const cfg = currentAuction.config || {};
    const totalSec = Math.max(5, Number(cfg.lotDurationSec) || 60);

    if (live.phase === 'PAUSED') {
      const rem = Math.max(0, Number(live.pausedRemainingSec) || 0);
      timerValEl.textContent = `${formatTimerSeconds(rem)} (PAUSED)`;
      timerValEl.classList.remove('urgent');
      timerBarEl.style.width = `${Math.min(100, (rem / totalSec) * 100)}%`;
      return;
    }

    if (live.phase !== 'BIDDING' || !live.roundEndsAt) {
      timerValEl.textContent = live.phase === 'RTM_PENDING' || live.phase === 'RTM_COUNTER' || live.phase === 'RTM_FINAL' ? 'RTM' : '--:--';
      timerValEl.classList.remove('urgent');
      timerBarEl.style.width = '0%';
      lastCountdownTickSec = -1;
      return;
    }

    const syncedNow = getSyncedNowMs();
    const endMs = new Date(live.roundEndsAt).getTime();
    const msLeft = Math.max(0, endMs - syncedNow);
    const secLeft = Math.ceil(msLeft / 1000);
    timerValEl.textContent = formatTimerSeconds(secLeft);
    timerValEl.classList.toggle('urgent', secLeft <= 10);
    timerBarEl.style.width = `${Math.min(100, (msLeft / (totalSec * 1000)) * 100)}%`;

    if (secLeft >= 1 && secLeft <= 5 && secLeft !== lastCountdownTickSec) {
      lastCountdownTickSec = secLeft;
      playAuctionSound('tick');
    }

    const lotSig = `${live.currentPlayerId}:${live.roundEndsAt}`;
    if (syncedNow >= endMs + 120 && timerExpirySyncedForLot !== lotSig) {
      timerExpirySyncedForLot = lotSig;
      refreshAuctionState(true, true);
    }
  }

  async function copyFinalRostersText() {
    if (!currentAuction) return;
    const teams = currentAuction.teams || [];
    const lines = [`${currentAuction.title || 'Auction'} — Final Teams & Players`, ''];
    teams.forEach((t, idx) => {
      const roster = Array.isArray(t.roster) ? t.roster : [];
      const playerLines = roster.map((pl) => {
        const tag = pl.status === 'PRE_ADDED' ? 'Pre-Added' : pl.status === 'RETAINED' ? 'Retained' : pl.viaRtm ? 'RTM' : 'Sold';
        const priceNote = Number(pl.soldPrice) > 0 ? ` - ${fmtPts(pl.soldPrice)}` : '';
        return `  - ${pl.name} (${tag}${priceNote})`;
      });
      if (Number(t.preFilledSlots) > 0) {
        playerLines.push(`  - [${t.preFilledSlots} Pre-Retained Slot(s)]`);
      }
      lines.push(`${idx + 1}. ${t.name} (${t.tag || ''}) | Slots: ${t.filledSlots}/${currentAuction.config?.squadSize || 4} | Purse Left: ${fmtPts(t.purseRemaining)}`);
      if (playerLines.length > 0) {
        lines.push(...playerLines);
      } else {
        lines.push('  - No players acquired');
      }
      lines.push('');
    });
    const text = lines.join('\n').trim();
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text);
      } else {
        throw new Error('Clipboard unavailable');
      }
    } catch (e) {
      const tmp = document.createElement('textarea');
      tmp.value = text;
      tmp.style.position = 'fixed';
      tmp.style.opacity = '0';
      document.body.appendChild(tmp);
      tmp.focus();
      tmp.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(tmp);
      if (!ok) {
        showToast('Could not copy final teams list.', 'error');
        return;
      }
    }
    showToast('Final teams & players list copied to clipboard!', 'success');
  }

  function renderCompletedRostersSummary() {
    const box = document.getElementById('auc-completed-rosters');
    const idleBox = document.getElementById('auc-spotlight-idle');
    if (!box || !currentAuction) return;

    const isDone = currentAuction.status === 'COMPLETED' || currentAuction.liveState?.phase === 'COMPLETED';
    if (idleBox) idleBox.classList.toggle('is-completed', isDone);
    if (!isDone) {
      box.style.display = 'none';
      return;
    }

    box.style.display = 'block';
    const teams = currentAuction.teams || [];
    const cfg = currentAuction.config || {};
    const sig = JSON.stringify(
      teams.map((t) => [
        t.id,
        t.name,
        t.tag,
        t.color,
        t.filledSlots,
        t.purseRemaining,
        t.preFilledSlots,
        (t.roster || []).map((pl) => `${pl.id}:${pl.name}:${pl.status}:${pl.soldPrice}:${pl.viaRtm ? 1 : 0}`)
      ])
    );
    if (sig === lastRenderedFinalRostersSig && box.innerHTML) {
      return;
    }
    lastRenderedFinalRostersSig = sig;

    if (teams.length === 0) {
      box.innerHTML = '<div class="auc-muted-empty">No franchises participated in this auction.</div>';
      return;
    }

    const cardsHtml = teams
      .map((t) => {
        const roster = Array.isArray(t.roster) ? t.roster : [];
        const logoHtml =
          typeof t.logoUrl === 'string' && t.logoUrl.startsWith('data:image/')
            ? `<img class="auc-tc-logo" src="${escapeHtml(t.logoUrl)}" alt="${escapeHtml(t.tag)} logo">`
            : `<span class="auc-tc-dot" style="background:${escapeHtml(t.color || '#22d3ee')};"></span>`;

        const itemsHtml = roster
          .map((pl, idx) => {
            const isPre = pl.status === 'PRE_ADDED';
            const tagLabel = isPre ? 'PRE-ADDED' : pl.status === 'RETAINED' ? 'RETAIN' : pl.viaRtm ? 'RTM' : 'SOLD';
            const tagCls = isPre ? 'auc-final-player-tag pre' : 'auc-final-player-tag';
            const priceTxt = Number(pl.soldPrice) > 0 ? fmtPts(pl.soldPrice) : isPre ? 'Pre-Squad' : fmtPts(0);
            return `
              <li class="auc-final-player-item">
                <span class="auc-final-player-name">${idx + 1}. <span>${escapeHtml(pl.name)}</span></span>
                <span style="display:flex; align-items:center; gap:5px; flex-shrink:0;">
                  <span class="${tagCls}">${tagLabel}</span>
                  <span class="auc-final-player-price">${escapeHtml(priceTxt)}</span>
                </span>
              </li>`;
          })
          .join('');

        const preSlotsHtml =
          Number(t.preFilledSlots) > 0
            ? `<li class="auc-final-player-item"><span class="auc-final-player-name"><span>${t.preFilledSlots} Pre-Retained Slot${t.preFilledSlots > 1 ? 's' : ''}</span></span><span class="auc-final-player-tag pre">PRESET</span></li>`
            : '';

        const listContent =
          itemsHtml || preSlotsHtml
            ? itemsHtml + preSlotsHtml
            : '<li class="auc-muted-empty" style="padding:6px 4px; font-size:11px;">No players acquired</li>';

        return `
          <div class="auc-final-team-card">
            <div class="auc-final-team-head">
              <div class="auc-final-team-title">
                ${logoHtml}
                <strong>${escapeHtml(t.name)}</strong>
              </div>
              <span class="auc-final-team-meta">${t.filledSlots}/${cfg.squadSize || 4} &bull; ${fmtPts(t.purseRemaining)}</span>
            </div>
            <ul class="auc-final-player-list">${listContent}</ul>
          </div>`;
      })
      .join('');

    box.innerHTML = `
      <div class="auc-final-rosters-head">
        <strong>Final Teams &amp; Player Rosters</strong>
        <button type="button" class="auc-btn-ghost" data-auc-action="copy-final-rosters">Copy Final Teams List</button>
      </div>
      <div class="auc-final-rosters-grid">${cardsHtml}</div>`;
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
        if (currentAuction.status === 'COMPLETED' || live.phase === 'COMPLETED') {
          h.textContent = 'Mega Auction Completed — Final Squads';
          s.textContent = 'All teams and their finalized players are listed below.';
        } else if (currentAuction.status === 'LIVE' || currentAuction.status === 'UNSOLD_ROUND') {
          h.textContent = 'Auction is LIVE — Waiting for Next Player';
          s.textContent =
            PORTAL_MODE === 'management'
              ? 'Select a player from Live Hammer or the Player Pool to present to the Bidding Table.'
              : 'Management is selecting the next player to present to the Bidding Table.';
        } else {
          h.textContent = 'Ready at the Bidding Table';
          s.textContent =
            PORTAL_MODE === 'management'
              ? 'Use "Start Auction Floor" below, then select any player to present to the Bidding Table.'
              : 'Management will select and present players manually shortly.';
        }
      }
      renderCompletedRostersSummary();
    } else {
      if (idleBox) {
        idleBox.style.display = 'none';
        idleBox.classList.remove('is-completed');
      }
      const rostersBox = document.getElementById('auc-completed-rosters');
      if (rostersBox) rostersBox.style.display = 'none';
      if (actBox) actBox.style.display = 'block';

      const cardEl = document.getElementById('auc-trump-card');
      const bidAmt = Number(live.currentBid || live.basePrice || 0);
      const tierClass = bidAmt >= 15000 ? 'tier-marquee' : bidAmt >= 6000 ? 'tier-mid' : 'tier-base';
      if (cardEl) cardEl.className = 'auc-trump-card ' + tierClass;

      const lotBadgeEl = document.getElementById('auc-cur-lot-badge');
      if (lotBadgeEl) {
        const lotNum = Number(curPlayer.orderIndex);
        const fallbackIdx = players.findIndex((p) => p.id === curPlayer.id);
        const displayNum = Number.isFinite(lotNum) ? lotNum + 1 : Math.max(1, fallbackIdx + 1);
        lotBadgeEl.textContent = `LOT #${String(displayNum).padStart(2, '0')}`;
      }

      const photoEl = document.getElementById('auc-cur-photo-img');
      const avatarEl = document.getElementById('auc-cur-avatar');
      const hasPhoto = typeof curPlayer.photoUrl === 'string' && curPlayer.photoUrl.startsWith('data:image/');
      if (hasPhoto && photoEl) {
        if (photoEl.getAttribute('src') !== curPlayer.photoUrl) {
          photoEl.src = curPlayer.photoUrl;
        }
        photoEl.alt = curPlayer.name || 'Player Portrait';
        photoEl.dataset.playerName = curPlayer.name || 'Player';
        photoEl.title = 'Click to view full photo';
        photoEl.style.display = 'block';
        if (avatarEl) avatarEl.style.display = 'none';
      } else {
        if (photoEl) {
          photoEl.removeAttribute('src');
          photoEl.removeAttribute('data-player-name');
          photoEl.removeAttribute('title');
          photoEl.style.display = 'none';
        }
        if (avatarEl) {
          avatarEl.textContent = (curPlayer.name || 'P').charAt(0).toUpperCase();
          avatarEl.style.display = 'flex';
        }
      }

      setElText('auc-cur-role', curPlayer.role || 'FLEX');
      setElText('auc-cur-name', curPlayer.name || 'Unknown');
      setElText('auc-cur-uid', curPlayer.uid || '-');
      setElText('auc-cur-skill', curPlayer.activeSkill || 'Any');
      setElText('auc-cur-loadout', curPlayer.loadout || 'Standard');

      const cardBaseEl = document.getElementById('auc-cur-card-base');
      if (cardBaseEl) cardBaseEl.textContent = Number(live.basePrice || 0).toLocaleString();

      const prevTeam = teams.find((t) => t.id === curPlayer.previousTeamId);
      const prevStatEl = document.getElementById('auc-cur-prev-stat');
      if (prevStatEl) prevStatEl.textContent = prevTeam ? prevTeam.name : 'Fresh';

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

      setElText('auc-cur-base', fmtPts(live.basePrice));
      setElText('auc-cur-bid', fmtPts(live.currentBid));
      let bidLabel = live.highestTeamId ? 'CURRENT HIGHEST BID' : 'OPENING BASE PRICE';
      let leaderLabel = live.highestTeamId ? `Leading: ${live.highestTeamName}` : 'Waiting for opening bid';
      if (live.phase === 'RTM_PENDING') {
        bidLabel = 'WINNING BID (RTM ACTIVE)';
        leaderLabel = `Buyer: ${live.highestTeamName} • ${live.rtmTeamName} RTM`;
      } else if (live.phase === 'RTM_FINAL' || live.phase === 'RTM_COUNTER') {
        bidLabel = 'RTM CUSTOM OFFER';
        leaderLabel = `RTM Offer by ${live.rtmTeamName} • ${live.highestTeamName} YES / NO`;
      }
      setElText('auc-cur-bid-label', bidLabel);
      setElText('auc-cur-leader', leaderLabel);
      const leaderLogoEl = document.getElementById('auc-cur-leader-logo');
      const leaderDotEl = document.getElementById('auc-cur-leader-dot');
      if (leaderLogoEl && leaderDotEl) {
        const leaderTeam = live.highestTeamId ? teams.find((t) => t.id === live.highestTeamId) : null;
        if (leaderTeam && typeof leaderTeam.logoUrl === 'string' && leaderTeam.logoUrl.startsWith('data:image/')) {
          leaderLogoEl.src = leaderTeam.logoUrl;
          leaderLogoEl.alt = `${leaderTeam.name} logo`;
          leaderLogoEl.style.display = 'block';
          leaderDotEl.style.display = 'none';
        } else if (leaderTeam) {
          leaderLogoEl.removeAttribute('src');
          leaderLogoEl.style.display = 'none';
          leaderDotEl.style.background = leaderTeam.color || '#22d3ee';
          leaderDotEl.style.display = 'inline-block';
        } else {
          leaderLogoEl.removeAttribute('src');
          leaderLogoEl.style.display = 'none';
          leaderDotEl.style.display = 'none';
        }
      }
      setElText('auc-cur-next-bid', fmtPts(live.nextBidAmount));
      setElText('auc-cur-slab-note', live.isOpeningBid
        ? 'Opening at Base Price'
        : `+${Number(live.nextBidIncrement || 0).toLocaleString()} PTS • ${live.nextBidTierLabel || 'Slab Increment'}`);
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
        const teamLogoById = new Map((currentAuction.teams || []).map((t) => [t.id, t.logoUrl || '']));
        feedEl.innerHTML = history
          .map((b) => {
            const feedLogo = teamLogoById.get(b.teamId) || '';
            return `
          <div class="auc-bid-item" style="border-left-color:${escapeHtml(b.teamColor || '#22d3ee')};">
            <div style="display:flex; align-items:center; gap:7px; min-width:0;">
              ${feedLogo.startsWith('data:image/') ? `<img class="auc-feed-team-logo" src="${escapeHtml(feedLogo)}" alt="">` : ''}
              <strong style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(b.teamName)}</strong>
              ${b.note ? `<span class="auc-pill-muted" style="margin-left:2px; font-size:10px; flex-shrink:0;">${escapeHtml(b.note)}</span>` : ''}
            </div>
            <strong>${fmtPts(b.amount)}</strong>
          </div>`;
          })
          .join('');
      }
    }

    // Active Rules Summary
    setElText('auc-rules-preset-badge', cfg.presetName || 'Custom');
    const rulesBox = document.getElementById('auc-rules-summary');
    if (rulesBox) {
      const fmtSlabNum = (n) => {
        const v = Number(n) || 0;
        if (v >= 1000 && v % 100 === 0) return `${v / 1000}k`;
        return v.toLocaleString();
      };
      const sortedSlabs = Array.isArray(cfg.bidSlabs) ? [...cfg.bidSlabs].sort((a, b) => a.upTo - b.upTo) : [];
      const slabsStr = sortedSlabs
        .map((s, idx) => {
          const fromVal = idx === 0 ? (Number(cfg.stdBasePrice) || 2000) : Number(sortedSlabs[idx - 1].upTo);
          return `${fmtSlabNum(fromVal)}–${fmtSlabNum(s.upTo)}: +${fmtSlabNum(s.increment)}`;
        })
        .join(' | ');
      rulesBox.innerHTML = `
        <div class="auc-rule-row"><span>Total Purse Cap</span><strong>${fmtPts(cfg.purseCap)}</strong></div>
        <div class="auc-rule-row"><span>Squad Size</span><strong>${Number(cfg.squadSize)} Players</strong></div>
        <div class="auc-rule-row"><span>Base Price (Main &amp; Unsold)</span><strong>${fmtPts(cfg.stdBasePrice)}</strong></div>
        <div class="auc-rule-row"><span>Mandatory Reserve / Slot</span><strong>${fmtPts(cfg.reservePerSlot)}</strong></div>
        <div class="auc-rule-row"><span>Max Retentions / RTM</span><strong>${Number(cfg.maxRetentions)} Retain / ${Number(cfg.maxRtmCards)} RTM</strong></div>
        <div class="auc-rule-row"><span>RTM Rule</span><strong>RTM Team Custom Offer → Buyer YES / NO</strong></div>
        <div class="auc-rule-row"><span>Custom Bid</span><strong>RTM Custom Offer Only</strong></div>
        <div class="auc-rule-row"><span>Bid Slabs</span><strong>${slabsStr}</strong></div>
      `;
    }

    updateCountdownDisplay();
  }

  function renderRtmBanner(live) {
    const banner = document.getElementById('auc-rtm-banner');
    const pill = document.getElementById('auc-rtm-pill');
    const headline = document.getElementById('auc-rtm-headline');
    const stepper = document.getElementById('auc-rtm-stepper');
    const meta = document.getElementById('auc-rtm-meta');
    const desc = document.getElementById('auc-rtm-desc');
    const controls = document.getElementById('auc-rtm-controls');
    if (!banner || !controls) return;

    const isRtmPhase = live.phase === 'RTM_PENDING' || live.phase === 'RTM_COUNTER' || live.phase === 'RTM_FINAL';
    document.body.classList.toggle('is-rtm-active', isRtmPhase);

    if (!isRtmPhase) {
      banner.style.display = 'none';
      banner.classList.remove('is-my-turn');
      lastRtmControlsSig = '';
      return;
    }

    banner.style.display = 'block';
    const role = currentAuction.viewerRole;
    const claimedTeamId = currentAuction.claimedTeamId;
    const teams = currentAuction.teams || [];
    const rtmTeam = teams.find((t) => t.id === live.rtmTeamId) || null;
    const bidderTeam = teams.find((t) => t.id === live.highestTeamId) || null;
    const origBid = Number(live.rtmOriginalBid || live.currentBid || 0);
    const curBid = Number(live.currentBid || 0);

    const isMgmt = PORTAL_MODE === 'management' && role === 'management';
    const isRtmOwner = PORTAL_MODE === 'owner' && role === 'owner' && claimedTeamId === live.rtmTeamId;
    const isBidderOwner = PORTAL_MODE === 'owner' && role === 'owner' && claimedTeamId === live.highestTeamId;
    const isMyTurn =
      isMgmt ||
      (isRtmOwner && live.phase === 'RTM_PENDING') ||
      (isBidderOwner && (live.phase === 'RTM_FINAL' || live.phase === 'RTM_COUNTER'));

    banner.classList.toggle('is-my-turn', Boolean(isMyTurn));
    if (pill) {
      pill.textContent = isMyTurn ? 'ACTION REQUIRED • RTM' : 'RIGHT TO MATCH (RTM)';
    }

    const stepIdx = live.phase === 'RTM_PENDING' ? 1 : 2;
    if (stepper) {
      const steps = ['1. RTM Card & Custom Price', '2. Buyer YES / NO'];
      stepper.innerHTML = steps
        .map((label, idx) => {
          const n = idx + 1;
          const cls = n < stepIdx ? 'auc-rtm-step done' : n === stepIdx ? 'auc-rtm-step active' : 'auc-rtm-step';
          return `<div class="${cls}">${label}</div>`;
        })
        .join('');
    }

    if (meta) {
      const delta = curBid - origBid;
      const bidDeltaStr = delta > 0 ? ` (+${delta.toLocaleString()})` : '';
      const rtmCards = Number(rtmTeam?.rtmCardsRemaining ?? 0);
      meta.innerHTML = `
        <div class="auc-rtm-meta-chip">
          <span>Original Winning Bid</span>
          <strong>${fmtPts(origBid)}</strong>
        </div>
        <div class="auc-rtm-meta-chip">
          <span>${live.phase === 'RTM_PENDING' ? 'Winning Bid' : 'RTM Custom Price'}</span>
          <strong>${fmtPts(curBid)}${escapeHtml(bidDeltaStr)}</strong>
        </div>
        <div class="auc-rtm-meta-chip">
          <span>RTM Franchise (${rtmCards} Card${rtmCards === 1 ? '' : 's'})</span>
          <strong>${escapeHtml(live.rtmTeamName || 'Previous Team')} • Max ${fmtPts(rtmTeam?.maxPermittedBid ?? 0)}</strong>
        </div>
        <div class="auc-rtm-meta-chip">
          <span>Winning Buyer</span>
          <strong>${escapeHtml(live.highestTeamName || 'Buyer')} • Max ${fmtPts(bidderTeam?.maxPermittedBid ?? 0)}</strong>
        </div>
      `;
    }

    const controlsSig = [
      live.phase,
      live.currentPlayerId || '',
      curBid,
      live.rtmTeamId || '',
      live.highestTeamId || '',
      role,
      claimedTeamId || '',
      bidderTeam?.maxPermittedBid ?? '',
      rtmTeam?.maxPermittedBid ?? ''
    ].join('|');

    if (live.phase === 'RTM_PENDING') {
      if (headline) headline.textContent = `${live.rtmTeamName} — RTM Card & Custom Amount (${fmtPts(curBid)})`;
      if (desc) {
        desc.textContent = `${live.highestTeamName} won open bidding at ${fmtPts(curBid)}. ${live.rtmTeamName} can apply its RTM Card with a custom price (>= ${fmtPts(curBid)}), then ONLY ${live.highestTeamName} chooses YES (keep player) or NO (${live.rtmTeamName} signs player via RTM).`;
      }
      if (controlsSig !== lastRtmControlsSig && document.activeElement?.id !== 'input-rtm-offer-amt') {
        lastRtmControlsSig = controlsSig;
        if (isMgmt || isRtmOwner) {
          const maxPermitted = Math.max(curBid, Number(rtmTeam?.maxPermittedBid || 0));
          const defaultOffer = Math.min(maxPermitted, curBid + Math.max(100, Number(live.nextBidIncrement) || 500));
          const chips = [500, 1000, 2500, 5000]
            .map((step) => {
              const nextAmt = curBid + step;
              const disabled = nextAmt > maxPermitted ? ' disabled' : '';
              return `<button type="button" class="auc-rtm-quick-chip" data-auc-action="rtm-offer-quick" data-raise="${step}"${disabled}>+${step.toLocaleString()}</button>`;
            })
            .join('');
          const mgmtTag = isMgmt
            ? `<div class="auc-rtm-acting-tag">ADMIN OVERRIDE • Acting for <strong>${escapeHtml(live.rtmTeamName)}</strong> (On Owner Portal, only ${escapeHtml(live.rtmTeamName)} sees these RTM Card controls)</div>`
            : '';
          controls.innerHTML = `
            ${mgmtTag}
            <div class="auc-rtm-quick-chips">${chips}</div>
            <input type="number" class="auc-input" id="input-rtm-offer-amt" style="max-width:170px;" value="${defaultOffer}" min="${curBid}" max="${maxPermitted}" step="100">
            <button type="button" class="auc-btn-gold" data-auc-action="rtm-offer-submit">Use RTM Card &amp; Send Price to ${escapeHtml(live.highestTeamName)}</button>
            <button type="button" class="auc-btn-outline" data-auc-action="rtm-decision" data-decision="DECLINE">Decline RTM — Keep Card (${escapeHtml(live.highestTeamName)} keeps at ${fmtPts(curBid)})</button>
          `;
        } else {
          controls.innerHTML = `<span class="auc-pill-muted">Waiting for ${escapeHtml(live.rtmTeamName)} to apply RTM Card with a custom amount or Decline...</span>`;
        }
      }
    } else if (live.phase === 'RTM_FINAL' || live.phase === 'RTM_COUNTER') {
      if (headline) headline.textContent = `${live.highestTeamName} — YES or NO (${fmtPts(curBid)})`;
      if (desc) {
        desc.textContent = `${live.rtmTeamName} used its RTM Card with ${fmtPts(curBid)}! Only ${live.highestTeamName} (buyer) chooses: YES = Keep player at ${fmtPts(curBid)} (RTM card preserved), or NO = Player goes to ${live.rtmTeamName} at ${fmtPts(curBid)} (uses 1 RTM Card).`;
      }
      if (controlsSig !== lastRtmControlsSig) {
        lastRtmControlsSig = controlsSig;
        if (isMgmt || isBidderOwner) {
          const mgmtTag = isMgmt
            ? `<div class="auc-rtm-acting-tag is-bidder">ADMIN OVERRIDE • Acting for Buyer <strong>${escapeHtml(live.highestTeamName)}</strong> (On Owner Portal, ONLY ${escapeHtml(live.highestTeamName)} sees YES / NO — ${escapeHtml(live.rtmTeamName)} waits)</div>`
            : '';
          controls.innerHTML = `
            ${mgmtTag}
            <button type="button" class="auc-btn-gold" data-auc-action="rtm-decision" data-decision="YES">YES — Keep Player for ${escapeHtml(live.highestTeamName)} (${fmtPts(curBid)})</button>
            <button type="button" class="auc-btn-outline" data-auc-action="rtm-decision" data-decision="NO">NO — Sell to ${escapeHtml(live.rtmTeamName)} via RTM (${fmtPts(curBid)})</button>
          `;
        } else {
          controls.innerHTML = `<span class="auc-pill-muted">Waiting for ${escapeHtml(live.highestTeamName)} (Buyer) to choose YES or NO at ${fmtPts(curBid)}...</span>`;
        }
      }
    }
  }

  function getActiveDeckTeam(teams) {
    if (!currentAuction || !Array.isArray(teams) || teams.length === 0) return null;
    const role = currentAuction.viewerRole;
    if (role === 'owner') {
      return teams.find((t) => t.id === currentAuction.claimedTeamId) || null;
    }
    if (role === 'management') {
      const selId = document.getElementById('auc-mgmt-team-select')?.value || '';
      return teams.find((t) => t.id === selId) || teams[0] || null;
    }
    return null;
  }

  function getBidGuardReason(live, activeTeam, cfg) {
    const nextBid = Number(live?.nextBidAmount) || 0;
    if (!activeTeam) {
      if (!live || live.phase !== 'BIDDING' || !currentAuction?.currentPlayer) {
        if (live && (live.phase === 'RTM_PENDING' || live.phase === 'RTM_COUNTER' || live.phase === 'RTM_FINAL')) {
          return 'RTM decision in progress — waiting for franchise response...';
        }
        return live?.phase === 'PAUSED' ? 'Auction is paused.' : 'Waiting for active bidding lot.';
      }
      return 'Select or claim a franchise to bid.';
    }
    if (Number(activeTeam.openSlots) <= 0) {
      return `Bidding Locked — Squad is full (${activeTeam.filledSlots}/${cfg?.squadSize || 4} slots filled).`;
    }
    if (Number(activeTeam.purseRemaining) <= 0) {
      return 'Bidding Locked — Purse is empty (0 PTS left).';
    }
    if (live && (live.phase === 'RTM_PENDING' || live.phase === 'RTM_COUNTER' || live.phase === 'RTM_FINAL')) {
      const myRtmTurn =
        (activeTeam.id === live.rtmTeamId && live.phase === 'RTM_PENDING') ||
        (activeTeam.id === live.highestTeamId && (live.phase === 'RTM_FINAL' || live.phase === 'RTM_COUNTER'));
      return myRtmTurn
        ? 'YOUR TURN — Respond to the RTM prompt above!'
        : 'RTM decision in progress — waiting for franchise response...';
    }
    if (!live || live.phase !== 'BIDDING' || !currentAuction?.currentPlayer) {
      return live?.phase === 'PAUSED' ? 'Auction is paused.' : 'Waiting for active bidding lot.';
    }
    if (live.highestTeamId === activeTeam.id) {
      return 'Your team already holds the highest bid.';
    }
    if (nextBid > Number(activeTeam.maxPermittedBid || 0)) {
      return `Exceeds Max Permitted Bid (${fmtPts(activeTeam.maxPermittedBid)} after ${fmtPts(activeTeam.reserveHeld)} mandatory reserve).`;
    }
    return '';
  }

  function renderOwnerDeck(live, teams) {
    const deck = document.getElementById('auc-owner-deck');
    const pickerWrap = document.getElementById('auc-mgmt-bid-picker');
    const teamSelect = document.getElementById('auc-mgmt-team-select');
    const unclaimedPrompt = document.getElementById('auc-owner-unclaimed-prompt');
    const claimedControls = document.getElementById('auc-owner-claimed-controls');
    if (!deck) return;

    const role = currentAuction.viewerRole;
    const allowOwner = PORTAL_MODE === 'owner' && role === 'owner';
    const allowMgmt = PORTAL_MODE === 'management' && role === 'management';

    if (PORTAL_MODE === 'owner') {
      const activeOwnerTeam = allowOwner
        ? teams.find((t) => t.id === currentAuction.claimedTeamId) || null
        : null;
      deck.style.display = 'block';
      if (!activeOwnerTeam) {
        deck.classList.remove('is-locked');
        if (unclaimedPrompt) unclaimedPrompt.style.display = 'flex';
        if (claimedControls) claimedControls.style.display = 'none';
        setElText(
          'auc-unclaimed-prompt-text',
          teams.length === 0
            ? 'Waiting for Management to add franchises — auto-syncing live...'
            : 'Select and claim your franchise to unlock live bidding & RTM controls.'
        );
        const openClaimBtn = document.getElementById('btn-deck-open-claim');
        if (openClaimBtn) openClaimBtn.disabled = teams.length === 0;
        return;
      }
      if (unclaimedPrompt) unclaimedPrompt.style.display = 'none';
      if (claimedControls) claimedControls.style.display = 'block';
    } else if (!allowMgmt || teams.length === 0) {
      deck.style.display = 'none';
      deck.classList.remove('is-locked');
      return;
    }

    deck.style.display = 'block';
    let activeTeam = null;

    if (PORTAL_MODE === 'owner') {
      if (pickerWrap) pickerWrap.style.display = 'none';
      activeTeam = teams.find((t) => t.id === currentAuction.claimedTeamId) || null;
      setElText('auc-deck-kicker', 'VERIFIED TEAM OWNER CONSOLE');
    } else {
      if (pickerWrap) pickerWrap.style.display = 'flex';
      setElText('auc-deck-kicker', 'MANAGEMENT OVERRIDE BIDDER');
      if (teamSelect) {
        if (document.activeElement !== teamSelect) {
          const prevVal = teamSelect.value;
          teamSelect.innerHTML = teams
            .map((t) => `<option value="${escapeHtml(t.id)}">${escapeHtml(t.name)} (${fmtPts(t.maxPermittedBid)} max)</option>`)
            .join('');
          if (prevVal && teams.some((t) => t.id === prevVal)) {
            teamSelect.value = prevVal;
          }
        }
        activeTeam = teams.find((t) => t.id === teamSelect.value) || teams[0];
      }
    }

    if (!activeTeam) {
      deck.style.display = 'none';
      deck.classList.remove('is-locked');
      return;
    }

    const cfg = currentAuction.config || {};
    const deckLogoEl = document.getElementById('auc-deck-team-logo');
    if (deckLogoEl) {
      if (typeof activeTeam.logoUrl === 'string' && activeTeam.logoUrl.startsWith('data:image/')) {
        deckLogoEl.src = activeTeam.logoUrl;
        deckLogoEl.alt = `${activeTeam.name} logo`;
        deckLogoEl.style.display = 'block';
      } else {
        deckLogoEl.removeAttribute('src');
        deckLogoEl.style.display = 'none';
      }
    }
    setElText('auc-deck-team-name', activeTeam.name);
    setElText('auc-deck-purse', fmtPts(activeTeam.purseRemaining));
    setElText('auc-deck-slots', `${activeTeam.filledSlots}/${cfg.squadSize} (${activeTeam.openSlots} OPEN)`);
    setElText('auc-deck-reserve', fmtPts(activeTeam.reserveHeld));
    setElText('auc-deck-max-bid', fmtPts(activeTeam.maxPermittedBid));
    setElText('auc-deck-rtm', `${activeTeam.rtmCardsRemaining} LEFT`);

    const bidBtn = document.getElementById('btn-place-bid');
    const slabStrip = document.getElementById('auc-deck-slab-strip');
    const guardEl = document.getElementById('auc-bid-guard-msg');
    const nextBid = Number(live.nextBidAmount) || 0;

    const isTeamLocked = Number(activeTeam.openSlots) <= 0 || Number(activeTeam.purseRemaining) <= 0 || Boolean(activeTeam.isBidLocked);
    deck.classList.toggle('is-locked', isTeamLocked);

    const guardReason = getBidGuardReason(live, activeTeam, cfg);
    const blocked = Boolean(guardReason) || isTeamLocked || isBidSubmitting;

    if (bidBtn) {
      bidBtn.disabled = blocked;
      bidBtn.classList.toggle('auc-btn-loading', isBidSubmitting && activeBidSubmitMode === 'standard');
      const labelText = isTeamLocked
        ? 'BIDDING LOCKED'
        : live.isOpeningBid
        ? `BID BASE (${fmtPts(nextBid)})`
        : `+${Number(live.nextBidIncrement || 0).toLocaleString()} → ${fmtPts(nextBid)}`;
      const labelEl = bidBtn.querySelector('#btn-place-bid-label');
      if (labelEl) {
        labelEl.textContent = labelText;
        const kbdEl = bidBtn.querySelector('.auc-kbd-hint');
        if (kbdEl) kbdEl.style.display = isTeamLocked ? 'none' : '';
      } else if (PORTAL_MODE === 'owner') {
        bidBtn.innerHTML = `<span id="btn-place-bid-label">${escapeHtml(labelText)}</span><kbd class="auc-kbd-hint" aria-hidden="true"${isTeamLocked ? ' style="display:none;"' : ''}>B</kbd>`;
      } else {
        bidBtn.textContent = labelText;
      }
    }

    if (slabStrip) {
      const fmtSlabNum = (n) => {
        const v = Number(n) || 0;
        if (v >= 1000 && v % 100 === 0) return `${v / 1000}k`;
        return v.toLocaleString();
      };
      const sortedSlabs = Array.isArray(cfg.bidSlabs) ? [...cfg.bidSlabs].sort((a, b) => a.upTo - b.upTo) : [];
      const curBid = Math.max(0, Number(live.currentBid) || 0);
      let activeIdx = Math.max(0, sortedSlabs.length - 1);
      for (let i = 0; i < sortedSlabs.length; i++) {
        if (curBid < Number(sortedSlabs[i].upTo)) {
          activeIdx = i;
          break;
        }
      }
      const pillsHtml = sortedSlabs
        .map((s, idx) => {
          const fromVal = idx === 0 ? (Number(cfg.stdBasePrice) || 2000) : Number(sortedSlabs[idx - 1].upTo);
          const activeCls = idx === activeIdx ? ' active' : '';
          const title = s.label ? ` title="${escapeHtml(s.label)}"` : '';
          return `<span class="auc-slab-pill${activeCls}"${title}>${fmtSlabNum(fromVal)}–${fmtSlabNum(s.upTo)}: <strong>+${fmtSlabNum(s.increment)}</strong></span>`;
        })
        .join('');
      slabStrip.innerHTML = `${pillsHtml}<span class="auc-slab-rtm-note">Custom: RTM Only</span>`;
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

    const teamsBoardSig = [
      currentAuction.id,
      PORTAL_MODE,
      currentAuction.viewerRole,
      currentAuction.claimedTeamId || '',
      live.highestTeamId || '',
      cfg.purseCap || 0,
      cfg.squadSize || 0,
      teams
        .map((t) =>
          [
            t.id,
            t.name,
            t.tag,
            t.color || '',
            typeof t.logoUrl === 'string' && t.logoUrl.startsWith('data:image/') ? t.logoHash || '1' : '0',
            t.purseRemaining || 0,
            t.maxPermittedBid || 0,
            t.filledSlots || 0,
            t.openSlots || 0,
            t.preFilledSlots || 0,
            t.reserveHeld || 0,
            t.rtmCardsRemaining || 0,
            t.hasDuplicateSkill ? 1 : 0,
            t.isBidLocked ? 1 : 0,
            t.hasOwnerPassword ? 1 : 0,
            (t.roster || [])
              .map((p) => `${p.id}:${p.name}:${p.role}:${p.activeSkill || ''}:${p.status}:${p.soldPrice}:${p.viaRtm ? 1 : 0}:${p.photoHash || (p.photoUrl ? '1' : '0')}`)
              .join(';')
          ].join(',')
        )
        .join('|')
    ].join('::');

    if (teamsBoardSig === lastTeamsBoardSig) return;
    lastTeamsBoardSig = teamsBoardSig;

    if (teams.length === 0) {
      grid.innerHTML = '<div class="auc-panel auc-muted-empty" style="grid-column:1/-1;">Management has not created any franchises yet.</div>';
      return;
    }

    grid.innerHTML = teams
      .map((t) => {
        const isClaimed = PORTAL_MODE === 'owner' && currentAuction.viewerRole === 'owner' && currentAuction.claimedTeamId === t.id;
        const isLeading = live.highestTeamId === t.id;
        const isLocked = Number(t.openSlots) <= 0 || Number(t.purseRemaining) <= 0 || Boolean(t.isBidLocked);
        const preRetainCount = Math.max(0, Number(t.preFilledSlots) || 0);
        const preRetainRow =
          preRetainCount > 0
            ? `<div class="auc-tc-preretain"><span>${preRetainCount} Pre-Retained Slot${preRetainCount > 1 ? 's' : ''} (Set by Management)</span><strong>Pre-Filled</strong></div>`
            : '';
        const signedHtml =
          t.roster && t.roster.length > 0
            ? t.roster
                .map(
                  (p) => {
                    const thumbHtml =
                      typeof p.photoUrl === 'string' && p.photoUrl.startsWith('data:image/')
                        ? `<img class="auc-pool-thumb" style="width:24px;height:24px;border-radius:5px;" src="${escapeHtml(p.photoUrl)}" alt="">`
                        : '';
                    return `
                <div class="auc-tc-player">
                  <div class="auc-pool-player-cell">
                    ${thumbHtml}
                    <div>
                      <strong>${escapeHtml(p.name)}</strong>
                      <span style="color:#94a3b8; font-size:11px;">(${escapeHtml(p.role)}${p.activeSkill ? ' • ' + escapeHtml(p.activeSkill) : ''})</span>
                    </div>
                  </div>
                  <div>
                    ${p.status === 'PRE_ADDED' ? '<span class="auc-pill-info" style="font-size:9px; margin-right:4px;">PRE-ADDED</span>' : ''}
                    ${p.status === 'RETAINED' ? '<span class="auc-pill-info" style="font-size:9px; margin-right:4px;">RETAIN</span>' : ''}
                    ${p.viaRtm ? '<span class="auc-tag-rtm" style="font-size:9px; margin-right:4px;">RTM</span>' : ''}
                    <strong>${p.status === 'PRE_ADDED' && !(Number(p.soldPrice) > 0) ? 'Pre-Squad' : fmtPts(p.soldPrice)}</strong>
                  </div>
                </div>`;
                  }
                )
                .join('')
            : '';
        const rosterHtml =
          preRetainRow || signedHtml
            ? preRetainRow + signedHtml
            : '<div class="auc-muted-empty" style="padding:6px 0;">No players signed yet</div>';

        const tCap = Math.max(1, Number(cfg.purseCap) || Number(t.purseTotal) || 1);
        const tRem = Math.max(0, Number(t.purseRemaining) || 0);
        const tPct = Math.max(0, Math.min(100, Math.round((tRem / tCap) * 100)));
        const tTone = tPct <= 15 ? ' critical' : tPct <= 35 ? ' low' : '';

        return `
          <div class="auc-team-card${isClaimed ? ' claimed' : ''}${isLeading ? ' leading' : ''}">
            <div class="auc-tc-head">
              <div class="auc-tc-name-wrap">
                ${
                  typeof t.logoUrl === 'string' && t.logoUrl.startsWith('data:image/')
                    ? `<img class="auc-tc-logo" src="${escapeHtml(t.logoUrl)}" alt="${escapeHtml(t.name)} logo">`
                    : `<span class="auc-tc-dot" style="background:${escapeHtml(t.color || '#22d3ee')};"></span>`
                }
                <div>
                  <strong>${escapeHtml(t.name)}</strong>
                  <span class="auc-pill-muted" style="font-size:10px; margin-left:4px;">${escapeHtml(t.tag)}</span>
                </div>
              </div>
              <div style="display:flex; gap:6px; align-items:center;">
                ${isLocked ? '<span class="auc-pill-muted" style="font-size:9px; color:#fda4af; border:1px solid rgba(244,63,94,0.35);">LOCKED</span>' : ''}
                ${isClaimed ? '<span class="auc-role-badge owner" style="font-size:9px;">YOUR TEAM</span>' : ''}
                ${isLeading ? '<span class="auc-role-badge management" style="font-size:9px;">LEADING</span>' : ''}
                ${PORTAL_MODE === 'owner' && !isClaimed && t.hasOwnerPassword ? `<button type="button" class="auc-btn-ghost" data-auc-action="quick-claim-team" data-team-id="${escapeHtml(t.id)}">Claim</button>` : ''}
              </div>
            </div>
            <div class="auc-tc-purse-bar" role="progressbar" aria-label="${escapeHtml(t.name)} remaining purse" aria-valuenow="${tPct}" aria-valuemin="0" aria-valuemax="100" title="${tPct}% of purse remaining">
              <div class="auc-tc-purse-fill${tTone}" style="width:${tPct}%;"></div>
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

    if (PORTAL_MODE === 'audience' && activePoolTab === 'QUEUE') {
      activePoolTab = 'SOLD';
      document.querySelectorAll('#auc-pool-tabs [data-pool-tab]').forEach((b) => {
        b.classList.toggle('active', b.getAttribute('data-pool-tab') === activePoolTab);
      });
    }

    const players = currentAuction.players || [];
    const queueRaw = players.filter((p) => p.status === 'POOL' || p.status === 'ON_BLOCK');
    const queueList = queueRaw.filter((p) => p.status === 'ON_BLOCK' || String(p.name || '').trim() !== '');
    const hiddenPoolCount = queueRaw.length - queueList.length;
    const unsoldList = players.filter((p) => p.status === 'UNSOLD' || p.status === 'UNSOLD_QUEUE' || p.status === 'UNSOLD_FINAL');
    const soldList = players.filter((p) => p.status === 'SOLD' || p.status === 'RETAINED');

    setElText('cnt-queue', String(queueRaw.length));
    setElText('cnt-unsold', String(unsoldList.length));
    setElText('cnt-sold', String(soldList.length));

    let list = queueList;
    if (activePoolTab === 'UNSOLD') list = unsoldList;
    if (activePoolTab === 'SOLD') list = soldList;

    const rawQuery = poolSearchQuery.trim();
    const q = rawQuery.toLowerCase();
    const filteredList = q
      ? list.filter((p) => {
          const fields = [p.name, p.uid, p.role, p.activeSkill, p.loadout, p.soldToTeamName];
          return fields.some((f) => String(f || '').toLowerCase().includes(q));
        })
      : list;

    const poolSig = [
      currentAuction.id,
      isMgmt ? 1 : 0,
      activePoolTab,
      q,
      hiddenPoolCount,
      filteredList
        .map((p) =>
          [
            p.id,
            p.name || '',
            p.uid || '',
            p.role || '',
            p.activeSkill || '',
            p.loadout || '',
            p.effectiveBasePrice || 0,
            p.previousTeamName || '',
            p.previousPrice || 0,
            p.status || '',
            p.soldToTeamName || '',
            p.soldPrice || 0,
            p.viaRtm ? 1 : 0,
            p.photoHash || (p.photoUrl ? '1' : '0')
          ].join(',')
        )
        .join('|')
    ].join('::');

    if (poolSig === lastPoolTableSig) return;
    lastPoolTableSig = poolSig;

    if (filteredList.length === 0) {
      if (q) {
        const tabLabel = activePoolTab === 'UNSOLD' ? 'Unsold List' : activePoolTab === 'SOLD' ? 'Sold & Retained' : 'Upcoming Queue';
        tbody.innerHTML = `<tr><td colspan="${isMgmt ? 6 : 5}" class="auc-muted-empty">No players match &ldquo;${escapeHtml(rawQuery)}&rdquo; in ${tabLabel}. <button type="button" class="auc-btn-ghost" style="margin-left:8px;" data-auc-action="clear-pool-search">Clear Search</button></td></tr>`;
      } else if (activePoolTab === 'QUEUE' && hiddenPoolCount > 0) {
        tbody.innerHTML = `<tr><td colspan="${isMgmt ? 6 : 5}" class="auc-muted-empty">Upcoming player queue (${hiddenPoolCount} remaining) is hidden for suspense — unlock your franchise team above to view.</td></tr>`;
      } else {
        tbody.innerHTML = `<tr><td colspan="${isMgmt ? 6 : 5}" class="auc-muted-empty">No players in this list yet.</td></tr>`;
      }
      return;
    }

    tbody.innerHTML = filteredList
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

        const poolThumbHtml =
          typeof p.photoUrl === 'string' && p.photoUrl.startsWith('data:image/')
            ? `<img class="auc-pool-thumb" src="${escapeHtml(p.photoUrl)}" alt="">`
            : '';

        return `
          <tr>
            <td>${idx + 1}</td>
            <td>
              <div class="auc-pool-player-cell">
                ${poolThumbHtml}
                <div>
                  <strong>${escapeHtml(p.name)}</strong>
                  <div style="font-size:11px; color:#94a3b8;">UID: ${escapeHtml(p.uid || '-')}</div>
                </div>
              </div>
            </td>
            <td><strong>${escapeHtml(p.role)}</strong><div style="font-size:11px; color:#94a3b8;">${escapeHtml(p.activeSkill || '-')} &bull; ${escapeHtml(p.loadout || '-')}</div></td>
            <td><strong>${fmtPts(p.effectiveBasePrice)}</strong>${p.previousTeamName ? `<div style="font-size:11px; color:#fbbf24;">Prev: ${escapeHtml(p.previousTeamName)} (${fmtPts(p.previousPrice)})</div>` : ''}</td>
            <td>${statusHtml}</td>
            ${mgmtCols}
          </tr>`;
      })
      .join('');
  }

  function renderTeamEditPreAddedList() {
    const listEl = document.getElementById('mgmt-team-preadded-list');
    if (!listEl) return;
    const editId = document.getElementById('mgmt-team-edit-id')?.value || '';
    let preList = draftTeamPreAddedPlayers;
    if (editId && currentAuction) {
      const tm = (currentAuction.teams || []).find((t) => t.id === editId);
      preList = Array.isArray(tm?.preAddedPlayers) ? tm.preAddedPlayers : [];
    }
    if (!preList.length) {
      listEl.innerHTML = '<div class="auc-muted-empty" style="padding:6px 4px; font-size:11.5px;">No manual pre-added players on this franchise yet.</div>';
      return;
    }
    listEl.innerHTML = preList
      .map((pl) => {
        const metaParts = [pl.role || 'Flex'];
        if (pl.activeSkill) metaParts.push(pl.activeSkill);
        if (pl.uid) metaParts.push(`UID: ${pl.uid}`);
        const priceNum = Math.max(0, Number(pl.price ?? pl.soldPrice) || 0);
        const priceLabel = priceNum > 0 ? fmtPts(priceNum) : 'Pre-Squad (0 PTS)';
        return `
          <div class="auc-preadd-chip">
            <div class="auc-preadd-chip-info">
              <strong>${escapeHtml(pl.name)}</strong>
              <span class="auc-pill-muted">${escapeHtml(metaParts.join(' • '))}</span>
              <span style="font-size:11px; color:#34d399;">${escapeHtml(priceLabel)}</span>
            </div>
            <button type="button" class="auc-btn-danger-sm" style="padding:3px 9px; font-size:11px;" data-auc-action="remove-pre-player" data-pre-id="${escapeHtml(pl.id)}">Remove</button>
          </div>`;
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

    const allowedBuysInput = document.getElementById('mgmt-team-allowed-buys');
    if (allowedBuysInput) {
      allowedBuysInput.max = String(cfg.squadSize ?? 30);
    }

    // Strict Manual Presentation Controls
    const manualPill = document.getElementById('mgmt-manual-mode-pill');
    if (manualPill) {
      manualPill.textContent = 'Manual Presentation Only';
    }
    const livePhase = currentAuction.liveState?.phase || 'IDLE';
    const isFloorLive =
      currentAuction.status === 'LIVE' ||
      currentAuction.status === 'UNSOLD_ROUND' ||
      livePhase === 'BIDDING' ||
      livePhase === 'PAUSED' ||
      livePhase === 'RTM_PENDING' ||
      livePhase === 'RTM_COUNTER' ||
      livePhase === 'RTM_FINAL';
    const startManualBtn = document.getElementById('btn-mgmt-start-manual');
    if (startManualBtn) {
      startManualBtn.disabled = isFloorLive;
      startManualBtn.textContent = isFloorLive ? 'Auction Floor Live' : 'Start Auction Floor';
    }

    const allPlayers = currentAuction.players || [];
    const mainAvail = allPlayers.filter((p) => p.status === 'POOL');
    const unsoldAvail = allPlayers.filter((p) => p.status === 'UNSOLD' || p.status === 'UNSOLD_QUEUE');

    const mgmtSig = [
      currentAuction.id,
      cfg.squadSize ?? 4,
      teams
        .map((t) =>
          [
            t.id,
            t.name,
            t.tag,
            t.color || '',
            typeof t.logoUrl === 'string' && t.logoUrl.startsWith('data:image/') ? t.logoHash || '1' : '0',
            t.purseRemaining || 0,
            t.filledSlots || 0,
            t.openSlots || 0,
            t.preAddedCount || 0,
            t.preFilledSlots || 0,
            t.rtmCardsRemaining || 0,
            t.hasOwnerPassword ? 1 : 0
          ].join(',')
        )
        .join('|'),
      mainAvail.map((p) => `${p.id}:${p.name}:${p.role || ''}:${p.effectiveBasePrice || 0}`).join('|'),
      unsoldAvail.map((p) => `${p.id}:${p.name}:${p.role || ''}:${p.effectiveBasePrice || 0}`).join('|')
    ].join('::');

    if (mgmtSig !== lastMgmtSig) {
      lastMgmtSig = mgmtSig;

      // Populate team dropdown in Add Single Player
      const prevSel = document.getElementById('mgmt-pl-prev-team');
      if (prevSel) {
        const old = prevSel.value;
        prevSel.innerHTML =
          '<option value="">None (Fresh Entry)</option>' +
          teams.map((t) => `<option value="${escapeHtml(t.id)}">${escapeHtml(t.name)}</option>`).join('');
        if (old) prevSel.value = old;
      }

      const presentSel = document.getElementById('mgmt-present-player-select');
      if (presentSel) {
        const prevVal = presentSel.value;
        let optHtml = '<option value="">Select a player from pool...</option>';
        if (mainAvail.length > 0) {
          optHtml +=
            '<optgroup label="Main Auction Pool">' +
            mainAvail
              .map(
                (p) =>
                  `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)} (${escapeHtml(p.role || 'Flex')} • ${fmtPts(p.effectiveBasePrice)})</option>`
              )
              .join('') +
            '</optgroup>';
        }
        if (unsoldAvail.length > 0) {
          optHtml +=
            '<optgroup label="Unsold Pool">' +
            unsoldAvail
              .map(
                (p) =>
                  `<option value="${escapeHtml(p.id)}">[Unsold] ${escapeHtml(p.name)} (${escapeHtml(p.role || 'Flex')} • ${fmtPts(p.effectiveBasePrice)})</option>`
              )
              .join('') +
            '</optgroup>';
        }
        presentSel.innerHTML = optHtml;
        if (prevVal && (mainAvail.some((p) => p.id === prevVal) || unsoldAvail.some((p) => p.id === prevVal))) {
          presentSel.value = prevVal;
        }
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
                <div class="auc-mgmt-team-main">
                  ${
                    typeof t.logoUrl === 'string' && t.logoUrl.startsWith('data:image/')
                      ? `<img class="auc-mgmt-team-logo" src="${escapeHtml(t.logoUrl)}" alt="${escapeHtml(t.tag)} logo">`
                      : `<span class="auc-mgmt-team-dot" style="background:${escapeHtml(t.color || '#22d3ee')};"></span>`
                  }
                  <div>
                    <strong>${escapeHtml(t.name)}</strong> (${escapeHtml(t.tag)})
                    <div style="font-size:11px; color:#94a3b8;">Purse: ${fmtPts(t.purseRemaining)} &bull; Slots: ${t.filledSlots}/${cfg.squadSize} (${t.openSlots} buys left${t.preAddedCount > 0 ? ` • ${t.preAddedCount} Pre-Added` : ''}${t.preFilledSlots > 0 ? ` • ${t.preFilledSlots} Pre-Retained` : ''}) &bull; RTM: ${t.rtmCardsRemaining} &bull; ${t.hasOwnerPassword ? 'Password Protected' : 'No Password'}</div>
                  </div>
                </div>
                <div style="display:flex; gap:6px;">
                  <button type="button" class="auc-btn-ghost" data-auc-action="edit-team" data-team-id="${escapeHtml(t.id)}">Edit</button>
                  <button type="button" class="auc-btn-danger-sm" style="padding:4px 8px; font-size:11px;" data-auc-action="delete-team" data-team-id="${escapeHtml(t.id)}">Del</button>
                </div>
              </div>`
                )
                .join('');
      }
    }
    renderTeamEditPreAddedList();

    // Populate Rules Form once per auction selection (or after reset)
    const sig = `${currentAuction.id}:${currentAuction.updatedAt}`;
    if (rulesFormPopulatedId !== sig && document.activeElement?.closest('#tab-mgmt-rules') === null) {
      rulesFormPopulatedId = sig;
      setElVal('rule-title', currentAuction.title || '');
      setElVal('rule-purse-cap', cfg.purseCap ?? 60000);
      setElVal('rule-squad-size', cfg.squadSize ?? 4);
      setElVal('rule-std-base', cfg.stdBasePrice ?? 2000);
      setElVal('rule-unsold-base', cfg.unsoldBasePrice ?? cfg.stdBasePrice ?? 2000);
      setElVal('rule-reserve-slot', cfg.reservePerSlot ?? 2000);
      setElVal('rule-max-retentions', cfg.maxRetentions ?? 1);
      setElVal('rule-max-rtm', cfg.maxRtmCards ?? 1);
      setElVal('rule-lot-sec', cfg.lotDurationSec ?? 60);
      setElVal('rule-slabs-text', (cfg.bidSlabs || [])
        .map((s) => `${s.upTo}, ${s.increment}, ${s.label || ''}`)
        .join('\n'));
    }

    // Populate Branding Form when switching auctions or after server branding save
    const brandingTab = document.getElementById('tab-mgmt-branding');
    const brandingData = cfg.branding || {};
    if (brandingTab && brandingTab.dataset.auctionId !== currentAuction.id) {
      delete brandingTab.dataset.dirty;
      pendingCplLogo = null;
      brandingTab.dataset.auctionId = currentAuction.id;
      const cplInput = document.getElementById('mgmt-cpl-logo');
      if (cplInput) cplInput.value = '';
    }
    const isDirtyBranding = brandingTab?.dataset.dirty === '1';
    if (!isDirtyBranding && brandingFormPopulatedSig !== sig && document.activeElement?.closest('#tab-mgmt-branding') === null) {
      brandingFormPopulatedSig = sig;
      setElVal('mgmt-theme-primary', normalizeBrandHex(brandingData.themePrimary, '#f59e0b'));
      setElVal('mgmt-theme-secondary', normalizeBrandHex(brandingData.themeSecondary, '#22d3ee'));
      setElVal('mgmt-theme-bg', normalizeBrandHex(brandingData.themeBgHex, '#06080d'));
      const bdCheck = document.getElementById('mgmt-theme-logo-backdrop');
      if (bdCheck) bdCheck.checked = brandingData.useLogoBackdrop !== false;
      setUploadPreview('mgmt-cpl-logo-preview', 'btn-mgmt-cpl-logo-clear', brandingData.cplLogoUrl || '');
      const statusEl = document.getElementById('mgmt-cpl-palette-status');
      if (statusEl) {
        statusEl.textContent = brandingData.cplLogoUrl
          ? `Active Theme: Primary ${normalizeBrandHex(brandingData.themePrimary, '#f59e0b').toUpperCase()} • Accent ${normalizeBrandHex(brandingData.themeSecondary, '#22d3ee').toUpperCase()} • Backdrop ${normalizeBrandHex(brandingData.themeBgHex, '#06080d').toUpperCase()}`
          : 'Upload a CPL logo image to auto-extract its color palette.';
      }
      renderBrandingPreviewCard(brandingData);
    }

    if (pendingImportFilePlayers || document.getElementById('mgmt-pl-bulk')?.value?.trim()) {
      updateBulkImportPreview();
    }
  }

  function readBrandingFormDraft() {
    const serverBranding = currentAuction?.config?.branding || {};
    const activeLogo = pendingCplLogo !== null ? pendingCplLogo : (serverBranding.cplLogoUrl || '');
    return {
      cplLogoUrl: activeLogo,
      themePrimary: normalizeBrandHex(document.getElementById('mgmt-theme-primary')?.value, serverBranding.themePrimary || '#f59e0b'),
      themeSecondary: normalizeBrandHex(document.getElementById('mgmt-theme-secondary')?.value, serverBranding.themeSecondary || '#22d3ee'),
      themeBgHex: normalizeBrandHex(document.getElementById('mgmt-theme-bg')?.value, serverBranding.themeBgHex || '#06080d'),
      useLogoBackdrop: document.getElementById('mgmt-theme-logo-backdrop')?.checked !== false
    };
  }

  function renderAudienceEnhancements() {
    if (PORTAL_MODE !== 'audience' || !currentAuction) return;
    const players = currentAuction.players || [];
    const teams = currentAuction.teams || [];
    const cfg = currentAuction.config || {};
    const live = currentAuction.liveState || {};

    const soldPlayers = players.filter((p) => p.status === 'SOLD' || p.status === 'RETAINED');
    const remCount = players.filter(
      (p) => p.status === 'POOL' || p.status === 'UNSOLD' || p.status === 'UNSOLD_QUEUE' || p.status === 'ON_BLOCK'
    ).length;
    const totalSpent = soldPlayers.reduce((sum, p) => sum + (Number(p.soldPrice) || 0), 0);
    const sortedByPrice = [...soldPlayers].sort((a, b) => (Number(b.soldPrice) || 0) - (Number(a.soldPrice) || 0));
    const topSale = sortedByPrice[0] || null;

    setElText('aud-stat-sold', `${soldPlayers.length} / ${players.length}`);
    setElText('aud-stat-remaining', String(remCount));
    setElText(
      'aud-stat-top-buy',
      topSale && Number(topSale.soldPrice) > 0 ? `${topSale.name} (${fmtPts(topSale.soldPrice)})` : '—'
    );
    setElText('aud-stat-spent', fmtPts(totalSpent));

    const purseK = Math.round((Number(cfg.purseCap) || 60000) / 1000);
    setElText(
      'aud-rules-inline-brief',
      `${purseK}k Purse • ${cfg.squadSize || 4} Slots • ${Number(cfg.stdBasePrice || 2000).toLocaleString()} Base`
    );

    const teamMap = new Map(teams.map((t) => [t.id, t]));

    const recentEl = document.getElementById('auc-aud-recent-sales');
    if (recentEl) {
      const recent = [...soldPlayers]
        .sort(
          (a, b) =>
            (new Date(b.soldAt || 0).getTime() || 0) - (new Date(a.soldAt || 0).getTime() || 0) ||
            (Number(b.orderIndex) || 0) - (Number(a.orderIndex) || 0)
        )
        .slice(0, 4);

      if (recent.length === 0) {
        recentEl.innerHTML = '<div class="auc-muted-empty" style="padding:10px 4px;">Waiting for the first hammer sale...</div>';
      } else {
        recentEl.innerHTML = recent
          .map((p) => {
            const buyerTeam = p.soldToTeamId ? teamMap.get(p.soldToTeamId) : null;
            const buyerName = p.soldToTeamName || buyerTeam?.name || 'Franchise';
            const buyerLogo = buyerTeam && typeof buyerTeam.logoUrl === 'string' && buyerTeam.logoUrl.startsWith('data:image/')
              ? buyerTeam.logoUrl
              : '';
            const badge =
              p.status === 'RETAINED'
                ? '<span class="auc-pill-info" style="font-size:9px;">RETAIN</span>'
                : p.viaRtm
                ? '<span class="auc-tag-rtm" style="font-size:9px;">RTM</span>'
                : '';
            return `
              <div class="auc-aud-mini-row">
                <div class="auc-aud-mini-main">
                  ${
                    buyerLogo
                      ? `<img class="auc-feed-team-logo" src="${escapeHtml(buyerLogo)}" alt="">`
                      : `<span class="auc-leader-dot" style="background:${escapeHtml(buyerTeam?.color || '#22d3ee')};"></span>`
                  }
                  <div class="auc-aud-mini-text">
                    <strong>${escapeHtml(p.name)}</strong>
                    <span class="auc-aud-mini-sub">→ ${escapeHtml(buyerName)}</span>
                  </div>
                </div>
                <div class="auc-aud-mini-meta">
                  ${badge}
                  <span class="auc-aud-mini-price">${fmtPts(p.soldPrice)}</span>
                </div>
              </div>`;
          })
          .join('');
      }
    }
  }

  function renderAll() {
    const brandingTab = document.getElementById('tab-mgmt-branding');
    if (PORTAL_MODE === 'management' && brandingTab?.dataset.dirty === '1' && brandingTab?.dataset.auctionId === currentAuction?.id) {
      applyAuctionBranding(readBrandingFormDraft());
    } else {
      applyAuctionBranding();
    }
    renderHeader();
    renderStageAndOwnerDeck();
    renderTableSeats();
    processBroadcastEffects();
    renderTeamsBoard();
    renderPoolTable();
    renderAudienceEnhancements();
    renderManagementDock();
    renderLiveChatUI();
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
    setElDisplay('mgmt-mode-unlock', mode === 'unlock' ? 'block' : 'none');
    setElDisplay('mgmt-mode-create', mode === 'create' ? 'block' : 'none');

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

    setElText('btn-submit-mgmt-auth', mode === 'unlock' ? 'Unlock Management' : 'Create & Enter Auction');
    if (modal) modal.classList.add('show');
  }

  function openOwnerModal(preselectTeamId = '') {
    if (!currentAuction) {
      showToast('No active auction selected.', 'error');
      return;
    }
    const sel = document.getElementById('select-owner-team');
    const err = document.getElementById('owner-auth-error');
    if (err) err.style.display = 'none';
    setElVal('input-owner-password', '');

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

    setElVal('edit-pl-id', p.id);
    setElVal('edit-pl-name', p.name || '');
    setElVal('edit-pl-uid', p.uid || '');
    const roleSel = document.getElementById('edit-pl-role');
    if (roleSel) {
      const targetRole = String(p.role || 'Flex').trim() || 'Flex';
      const existingOpt = Array.from(roleSel.options).find(
        (opt) => opt.value.toLowerCase() === targetRole.toLowerCase()
      );
      if (existingOpt) {
        roleSel.value = existingOpt.value;
      } else {
        const customOpt = document.createElement('option');
        customOpt.value = targetRole;
        customOpt.textContent = targetRole;
        roleSel.appendChild(customOpt);
        roleSel.value = targetRole;
      }
    }
    setElVal('edit-pl-skill', p.activeSkill || '');
    setElVal('edit-pl-loadout', p.loadout || '');
    setElVal('edit-pl-base', p.customBasePrice ?? '');
    if (prevSel) prevSel.value = p.previousTeamId || '';
    setElVal('edit-pl-prev-price', p.previousPrice || 0);
    setElVal('edit-pl-action-mode', 'KEEP');
    if (targetSel) targetSel.value = p.soldToTeamId || p.previousTeamId || '';
    setElVal('edit-pl-override-price', p.soldPrice || p.previousPrice || currentAuction.config?.stdBasePrice || 2000);
    pendingEditPlayerPhoto = null;
    const editPhotoIn = document.getElementById('edit-pl-photo');
    if (editPhotoIn) editPhotoIn.value = '';
    setUploadPreview('edit-pl-photo-preview', 'btn-edit-pl-photo-clear', p.photoUrl || '');
    setElDisplay('edit-player-error', 'none');
    document.getElementById('modal-edit-player')?.classList.add('show');
  }

  function csvEscapeCell(val) {
    const s = String(val ?? '');
    if (/[",\r\n]/.test(s) || /^\s|\s$/.test(s)) {
      return `"${s.replace(/"/g, '""')}"`;
    }
    return s;
  }

  function getOrderedPoolPlayers() {
    const list = Array.isArray(currentAuction?.players) ? currentAuction.players : [];
    return list
      .map((p, idx) => ({ p, idx }))
      .sort((a, b) => {
        const oa = Number.isFinite(Number(a.p?.orderIndex)) ? Number(a.p.orderIndex) : a.idx;
        const ob = Number.isFinite(Number(b.p?.orderIndex)) ? Number(b.p.orderIndex) : b.idx;
        return oa !== ob ? oa - ob : a.idx - b.idx;
      })
      .map((entry) => entry.p);
  }

  function buildExportPlayerObjects() {
    const teams = Array.isArray(currentAuction?.teams) ? currentAuction.teams : [];
    const teamById = new Map(teams.map((t) => [t.id, t]));
    return getOrderedPoolPlayers().map((p) => {
      const matchedPrev = p.previousTeamId ? teamById.get(p.previousTeamId) : null;
      const customRaw =
        p.customBasePrice !== null && p.customBasePrice !== undefined && p.customBasePrice !== ''
          ? Math.max(0, Math.floor(Number(p.customBasePrice)))
          : null;
      return {
        name: String(p.name || '').trim(),
        uid: String(p.uid || '').trim(),
        role: String(p.role || 'Flex').trim() || 'Flex',
        activeSkill: String(p.activeSkill || '').trim(),
        loadout: String(p.loadout || '').trim(),
        customBasePrice: customRaw !== null && Number.isFinite(customRaw) ? customRaw : null,
        previousTeamName: matchedPrev ? matchedPrev.name : String(p.previousTeamName || '').trim(),
        previousTeamTag: matchedPrev ? (matchedPrev.tag || '') : '',
        previousPrice: Math.max(0, Math.floor(Number(p.previousPrice) || 0)),
        photoUrl: typeof p.photoUrl === 'string' ? p.photoUrl : ''
      };
    });
  }

  function formatPlayersAsImportCsv(playerList, includeHeader = true) {
    const header = ['Name', 'UID', 'Role', 'ActiveSkill', 'Loadout', 'CustomBasePrice', 'PrevTeam', 'PrevPrice'];
    const rows = includeHeader ? [header] : [];
    for (const p of playerList || []) {
      const baseCell =
        p.customBasePrice !== null && p.customBasePrice !== undefined && p.customBasePrice !== ''
          ? String(p.customBasePrice)
          : '';
      const prevTeamCell = p.previousTeamName || p.previousTeamRef || p.previousTeamTag || '';
      const prevPriceCell =
        p.previousPrice !== null && p.previousPrice !== undefined && p.previousPrice !== ''
          ? String(p.previousPrice)
          : '0';
      rows.push([
        p.name || '',
        p.uid || '',
        p.role || 'Flex',
        p.activeSkill || '',
        p.loadout || '',
        baseCell,
        prevTeamCell,
        prevPriceCell
      ]);
    }
    return rows.map((r) => r.map(csvEscapeCell).join(',')).join('\n');
  }

  function triggerFileDownload(content, mimeType, fileName) {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function exportPlayersCsv() {
    if (!currentAuction) return;
    const list = buildExportPlayerObjects();
    if (!list.length) {
      showToast('Add at least 1 player to the pool before exporting.', 'error');
      return;
    }
    const csv = '\uFEFF' + formatPlayersAsImportCsv(list, true);
    const safeTitle = (currentAuction.title || 'auction').replace(/[^a-z0-9]/gi, '_');
    triggerFileDownload(csv, 'text/csv;charset=utf-8;', `${safeTitle}_players.csv`);
    showToast(`Exported ${list.length} player(s) as import-ready CSV.`, 'success');
  }

  function exportPlayersJson() {
    if (!currentAuction) return;
    const list = buildExportPlayerObjects();
    if (!list.length) {
      showToast('Add at least 1 player to the pool before exporting.', 'error');
      return;
    }
    const photoCount = list.filter((p) => p.photoUrl && p.photoUrl.startsWith('data:image/')).length;
    const payload = {
      format: 'vortex-auction-players',
      version: 1,
      exportedAt: new Date().toISOString(),
      sourceAuctionTitle: currentAuction.title || '',
      playerCount: list.length,
      players: list
    };
    const safeTitle = (currentAuction.title || 'auction').replace(/[^a-z0-9]/gi, '_');
    triggerFileDownload(JSON.stringify(payload, null, 2), 'application/json;charset=utf-8;', `${safeTitle}_players.json`);
    showToast(`Exported ${list.length} player(s) JSON (${photoCount} with photos).`, 'success');
  }

  async function copyPlayersCsv() {
    if (!currentAuction) return;
    const list = buildExportPlayerObjects();
    if (!list.length) {
      showToast('No players in pool to copy.', 'error');
      return;
    }
    const csvText = formatPlayersAsImportCsv(list, true);
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(csvText);
      } else {
        throw new Error('Clipboard API unavailable');
      }
    } catch (e) {
      const tmp = document.createElement('textarea');
      tmp.value = csvText;
      tmp.style.position = 'fixed';
      tmp.style.opacity = '0';
      document.body.appendChild(tmp);
      tmp.focus();
      tmp.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(tmp);
      if (!ok) {
        showToast('Could not copy CSV to clipboard.', 'error');
        return;
      }
    }
    showToast(`Copied ${list.length} player(s) CSV to clipboard.`, 'success');
  }

  function parseClientFlexibleNonNegInt(raw, allowNull = false) {
    if (raw === null || raw === undefined) return allowNull ? null : 0;
    const cleaned = String(raw).replace(/[,\s]/g, '');
    if (!cleaned) return allowNull ? null : 0;
    const num = Math.floor(Number(cleaned));
    if (Number.isFinite(num) && num >= 0) return num;
    return allowNull ? null : 0;
  }

  function parseClientCsvRows(rawText) {
    const input = String(rawText || '').replace(/^\uFEFF/, '');
    const rows = [];
    let row = [];
    let cell = '';
    let inQuotes = false;

    for (let i = 0; i < input.length; i++) {
      const ch = input[i];
      if (inQuotes) {
        if (ch === '"') {
          if (input[i + 1] === '"') {
            cell += '"';
            i++;
          } else {
            inQuotes = false;
          }
        } else {
          cell += ch;
        }
        continue;
      }

      if (ch === '"') {
        if (!cell.trim()) {
          cell = '';
          inQuotes = true;
        } else {
          cell += ch;
        }
      } else if (ch === ',') {
        row.push(cell.trim());
        cell = '';
      } else if (ch === '\r' || ch === '\n') {
        if (ch === '\r' && input[i + 1] === '\n') i++;
        row.push(cell.trim());
        if (row.some(Boolean)) rows.push(row);
        row = [];
        cell = '';
      } else {
        cell += ch;
      }
    }

    row.push(cell.trim());
    if (row.some(Boolean)) rows.push(row);
    return rows;
  }

  const CLIENT_CSV_HEADER_ALIASES = {
    name: 'name',
    player: 'name',
    playername: 'name',
    ign: 'name',
    uid: 'uid',
    ingameuid: 'uid',
    playerid: 'uid',
    id: 'uid',
    gameid: 'uid',
    role: 'role',
    playerrole: 'role',
    position: 'role',
    activeskill: 'activeSkill',
    skill: 'activeSkill',
    character: 'activeSkill',
    characterskill: 'activeSkill',
    loadout: 'loadout',
    loadoutitem: 'loadout',
    item: 'loadout',
    custombaseprice: 'customBasePrice',
    baseprice: 'customBasePrice',
    custombase: 'customBasePrice',
    base: 'customBasePrice',
    prevteam: 'previousTeamRef',
    previousteam: 'previousTeamRef',
    previousteamname: 'previousTeamRef',
    prevfranchise: 'previousTeamRef',
    previousfranchise: 'previousTeamRef',
    rtmteam: 'previousTeamRef',
    team: 'previousTeamRef',
    prevteamtag: 'previousTeamTag',
    previousteamtag: 'previousTeamTag',
    prevprice: 'previousPrice',
    previousprice: 'previousPrice',
    prevseasonprice: 'previousPrice',
    previousseasonprice: 'previousPrice',
    finalprice: 'previousPrice',
    photourl: 'photoUrl',
    photo: 'photoUrl',
    avatar: 'photoUrl'
  };

  function normalizeClientCsvHeader(cell) {
    const k = String(cell || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    return CLIENT_CSV_HEADER_ALIASES[k] || null;
  }

  function parseClientImportPlayers(rawText, fileName = '') {
    const trimmed = String(rawText || '').replace(/^\uFEFF/, '').trim();
    if (!trimmed) return { players: [], format: 'empty', error: '' };

    const looksJson = trimmed.startsWith('{') || trimmed.startsWith('[') || /\.json$/i.test(String(fileName || ''));
    if (trimmed.startsWith('{') || trimmed.startsWith('[') || (looksJson && !trimmed.includes('\n') && !trimmed.includes(','))) {
      try {
        const parsed = JSON.parse(trimmed);
        const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.players) ? parsed.players : null;
        if (!arr) {
          return { players: [], format: 'json', error: 'JSON must be a players array or { players: [...] } object.' };
        }
        const players = arr
          .filter((item) => item && typeof item === 'object')
          .map((item) => ({
            name: String(item.name || item.playerName || '').trim().slice(0, 50),
            uid: String(item.uid || item.id || '').trim().slice(0, 32),
            role: String(item.role || 'Flex').trim().slice(0, 32) || 'Flex',
            activeSkill: String(item.activeSkill || item.skill || '').trim().slice(0, 40),
            loadout: String(item.loadout || '').trim().slice(0, 40),
            customBasePrice: parseClientFlexibleNonNegInt(item.customBasePrice ?? item.basePrice, true),
            previousTeamId: String(item.previousTeamId || '').trim().slice(0, 64),
            previousTeamRef: String(item.previousTeamRef || item.previousTeamName || item.prevTeam || '').trim().slice(0, 50),
            previousTeamName: String(item.previousTeamName || item.prevTeam || '').trim().slice(0, 50),
            previousTeamTag: String(item.previousTeamTag || item.prevTeamTag || '').trim().slice(0, 16),
            previousPrice: parseClientFlexibleNonNegInt(item.previousPrice ?? item.prevPrice, false),
            photoUrl: typeof item.photoUrl === 'string' ? item.photoUrl : ''
          }))
          .filter((item) => Boolean(item.name));
        return { players, format: 'json', error: '' };
      } catch (e) {
        return { players: [], format: 'json', error: 'Invalid JSON syntax. Please check the exported JSON file.' };
      }
    }

    const rows = parseClientCsvRows(trimmed);
    if (!rows.length) return { players: [], format: 'csv', error: '' };

    const firstMapped = rows[0].map(normalizeClientCsvHeader);
    const hasNameCol = firstMapped.includes('name');
    const recognizedCount = firstMapped.filter(Boolean).length;
    const isHeaderRow = hasNameCol && (recognizedCount >= 2 || rows[0].length === 1);
    const dataRows = isHeaderRow ? rows.slice(1) : rows;
    const posKeys = ['name', 'uid', 'role', 'activeSkill', 'loadout', 'customBasePrice', 'previousTeamRef', 'previousPrice', 'photoUrl'];

    const players = [];
    for (const cols of dataRows) {
      const raw = {};
      if (isHeaderRow) {
        firstMapped.forEach((key, idx) => {
          if (!key) return;
          if (raw[key] === undefined || raw[key] === '') {
            raw[key] = cols[idx] ?? '';
          }
        });
      } else {
        posKeys.forEach((key, idx) => {
          if (cols[idx] !== undefined) raw[key] = cols[idx];
        });
      }
      const name = String(raw.name || '').trim().slice(0, 50);
      if (!name || name.toLowerCase() === 'name') continue;

      const prevRef = String(raw.previousTeamRef || '').trim().slice(0, 50);
      const prevTag = String(raw.previousTeamTag || '').trim().slice(0, 16);
      players.push({
        name,
        uid: String(raw.uid || '').trim().slice(0, 32),
        role: String(raw.role || 'Flex').trim().slice(0, 32) || 'Flex',
        activeSkill: String(raw.activeSkill || '').trim().slice(0, 40),
        loadout: String(raw.loadout || '').trim().slice(0, 40),
        customBasePrice: parseClientFlexibleNonNegInt(raw.customBasePrice, true),
        previousTeamId: '',
        previousTeamRef: prevRef,
        previousTeamName: prevRef,
        previousTeamTag: prevTag,
        previousPrice: parseClientFlexibleNonNegInt(raw.previousPrice, false),
        photoUrl: typeof raw.photoUrl === 'string' ? raw.photoUrl : ''
      });
    }
    return { players, format: 'csv', error: '' };
  }

  function clearPendingImportFile() {
    pendingImportFilePlayers = null;
    pendingImportFileName = '';
    const fileIn = document.getElementById('mgmt-pl-import-file');
    if (fileIn) fileIn.value = '';
    setElDisplay('btn-mgmt-import-file-clear', 'none');
  }

  function updateBulkImportPreview() {
    const previewEl = document.getElementById('mgmt-pl-import-preview');
    const bulkEl = document.getElementById('mgmt-pl-bulk');
    if (!previewEl) return;

    const rawText = String(bulkEl?.value || '');
    const hasFile = Array.isArray(pendingImportFilePlayers);
    if (!hasFile && !rawText.trim()) {
      previewEl.style.display = 'none';
      previewEl.classList.remove('is-error');
      previewEl.innerHTML = '';
      return;
    }

    const parsed = hasFile
      ? { players: pendingImportFilePlayers, format: pendingImportFileName.toLowerCase().endsWith('.json') ? 'json' : 'csv', error: '' }
      : parseClientImportPlayers(rawText);

    if (parsed.error) {
      previewEl.style.display = 'block';
      previewEl.classList.add('is-error');
      previewEl.innerHTML = `<div class="auc-pl-preview-head"><span>${escapeHtml(parsed.error)}</span></div>`;
      return;
    }

    const list = parsed.players || [];
    if (!list.length) {
      previewEl.style.display = 'none';
      previewEl.classList.remove('is-error');
      previewEl.innerHTML = '';
      return;
    }

    previewEl.classList.remove('is-error');
    previewEl.style.display = 'block';

    const photoCount = list.filter((p) => p.photoUrl && p.photoUrl.startsWith('data:image/')).length;
    const prevCount = list.filter((p) => p.previousTeamName || p.previousTeamRef || p.previousTeamTag).length;
    const customBaseCount = list.filter((p) => p.customBasePrice !== null && p.customBasePrice !== undefined && p.customBasePrice !== '').length;

    const teams = Array.isArray(currentAuction?.teams) ? currentAuction.teams : [];
    const unmatchedTeams = [];
    const seenUnmatched = new Set();
    for (const item of list) {
      const refs = [item.previousTeamId, item.previousTeamRef, item.previousTeamName, item.previousTeamTag]
        .map((v) => String(v || '').trim())
        .filter(Boolean);
      if (!refs.length) continue;
      const matched = refs.some((ref) => {
        const low = ref.toLowerCase();
        return teams.some(
          (t) =>
            t.id === ref ||
            String(t.name || '').trim().toLowerCase() === low ||
            String(t.tag || '').trim().toLowerCase() === low
        );
      });
      if (!matched) {
        const label = item.previousTeamName || item.previousTeamRef || item.previousTeamTag;
        const key = label.toLowerCase();
        if (!seenUnmatched.has(key)) {
          seenUnmatched.add(key);
          unmatchedTeams.push(label);
        }
      }
    }

    const sourceTag = hasFile && pendingImportFileName
      ? `from ${pendingImportFileName}`
      : parsed.format === 'json'
      ? 'JSON detected'
      : 'CSV auto-parsed';
    const metaParts = [sourceTag];
    if (photoCount > 0) metaParts.push(`${photoCount} with photos`);
    if (prevCount > 0) metaParts.push(`${prevCount} with RTM PrevTeam`);
    if (customBaseCount > 0) metaParts.push(`${customBaseCount} custom base`);

    const warnHtml = unmatchedTeams.length
      ? `<div class="auc-pl-preview-warn">Unmatched Previous Franchise(s): <strong>${escapeHtml(unmatchedTeams.join(', '))}</strong>. Create those franchise(s) in <em>Teams &amp; Passwords</em> before importing to auto-link RTM rights.</div>`
      : '';

    const shownRows = list.slice(0, 5).map((p) => {
      const baseBadge = p.customBasePrice !== null && p.customBasePrice !== undefined ? `Base: ${Number(p.customBasePrice).toLocaleString()}` : 'Rule Base';
      const prevTeam = p.previousTeamName || p.previousTeamRef || p.previousTeamTag || '';
      const hasPhoto = Boolean(p.photoUrl && p.photoUrl.startsWith('data:image/'));
      return `
        <div class="auc-pl-preview-row">
          <div class="auc-pl-preview-main">
            <strong>${escapeHtml(p.name)}</strong>
            ${p.uid ? `<span class="auc-pill-muted">UID: ${escapeHtml(p.uid)}</span>` : ''}
            <span class="auc-pill-muted">${escapeHtml(p.role || 'Flex')}</span>
          </div>
          <div class="auc-pl-preview-sub">
            ${p.activeSkill || p.loadout ? `<span>${escapeHtml([p.activeSkill, p.loadout].filter(Boolean).join(' • '))}</span>` : ''}
            <span>${escapeHtml(baseBadge)}</span>
            ${prevTeam ? `<span>Prev: ${escapeHtml(prevTeam)}${p.previousPrice ? ` (${Number(p.previousPrice).toLocaleString()})` : ''}</span>` : ''}
            ${hasPhoto ? '<span class="auc-pill-muted">Photo Ready</span>' : ''}
          </div>
        </div>`;
    }).join('');

    const moreHtml = list.length > 5
      ? `<div class="auc-pl-preview-meta" style="margin-top:5px;">+ ${list.length - 5} more player(s) ready in queue</div>`
      : '';

    previewEl.innerHTML = `
      <div class="auc-pl-preview-head">
        <span>Ready to import: ${list.length} player(s)</span>
        <span class="auc-pl-preview-meta">${escapeHtml(metaParts.join(' • '))}</span>
      </div>
      ${warnHtml}
      <div class="auc-pl-preview-list">${shownRows}</div>
      ${moreHtml}
    `;
  }

  function exportCsvResults() {
    if (!currentAuction) return;
    const rows = [['Name', 'UID', 'Role', 'ActiveSkill', 'Loadout', 'Status', 'Team', 'FinalPrice', 'ViaRTM']];
    for (const tm of currentAuction.teams || []) {
      for (const pre of tm.preAddedPlayers || []) {
        rows.push([
          pre.name || '',
          pre.uid || '',
          pre.role || '',
          pre.activeSkill || '',
          pre.loadout || '',
          'PRE_ADDED',
          tm.name || '',
          String(pre.price ?? pre.soldPrice ?? 0),
          'NO'
        ]);
      }
    }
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
    const csv = rows.map((r) => r.map(csvEscapeCell).join(',')).join('\n');
    const safeTitle = (currentAuction.title || 'auction').replace(/[^a-z0-9]/gi, '_');
    triggerFileDownload('\uFEFF' + csv, 'text/csv;charset=utf-8;', `${safeTitle}_results.csv`);
  }

  // EVENT LISTENERS (100% CSP DELEGATED)
  function bindEvents() {
    document.addEventListener('pointerdown', () => {
      if (soundEnabled) ensureAudioCtx();
    }, { once: true });

    // Place Standard Bid Following Configured Bid Slabs (with in-flight double-bid lock)
    async function submitTeamBid() {
      if (!currentAuction || isBidSubmitting) return;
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

      isBidSubmitting = true;
      activeBidSubmitMode = 'standard';
      renderOwnerDeck(currentAuction.liveState || {}, currentAuction.teams || []);

      try {
        await apiPostAuction(payload);
        isBidSubmitting = false;
        activeBidSubmitMode = '';
        renderAll();
      } catch (err) {
        showToast(err.message, 'error');
      } finally {
        isBidSubmitting = false;
        activeBidSubmitMode = '';
        document.getElementById('btn-place-bid')?.classList.remove('auc-btn-loading');
        if (currentAuction) {
          renderOwnerDeck(currentAuction.liveState || {}, currentAuction.teams || []);
        }
      }
    }

    // Modal Backdrop Dismiss
    document.querySelectorAll('.auc-modal-overlay').forEach((overlay) => {
      overlay.addEventListener('click', (e) => {
        if (e.target === overlay) {
          overlay.classList.remove('show');
        }
      });
    });

    // Global Keyboard Shortcuts: Escape closes modals; 'B' places standard Owner bid on desktop
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        const openModals = document.querySelectorAll('.auc-modal-overlay.show');
        if (openModals.length > 0) {
          e.preventDefault();
          openModals.forEach((m) => m.classList.remove('show'));
        }
        return;
      }

      if (PORTAL_MODE !== 'owner') return;
      if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
      if (e.key !== 'b' && e.key !== 'B') return;

      const target = e.target;
      if (target && target.closest && target.closest('input, textarea, select, [contenteditable]')) {
        return;
      }
      if (document.querySelector('.auc-modal-overlay.show')) return;

      const deck = document.getElementById('auc-owner-deck');
      const bidBtn = document.getElementById('btn-place-bid');
      if (!deck || deck.style.display === 'none' || !bidBtn || bidBtn.disabled || bidBtn.getClientRects().length === 0 || isBidSubmitting) {
        return;
      }
      e.preventDefault();
      submitTeamBid(false);
    });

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
      if (PORTAL_MODE !== 'management') return;
      const id = e.target.value;
      if (!id) return;
      try {
        const data = await apiGetAuction(id);
        if (data.auction) {
          currentAuction = data.auction;
          lastRenderedChatSig = '';
          lastRenderedFinalRostersSig = '';
          draftTeamPreAddedPlayers = [];
          setUrlAuctionId(id);
          renderAll();
        }
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    document.getElementById('btn-copy-auc-link')?.addEventListener('click', () => {
      if (!currentAuction) return;
      const url = new URL('/auction', window.location.origin);
      url.searchParams.set('id', currentAuction.id);
      navigator.clipboard?.writeText(url.toString()).then(
        () => showToast('Audience live broadcast link copied.', 'success'),
        () => showToast('Unable to copy link automatically.', 'error')
      );
    });

    document.getElementById('btn-copy-audience-link')?.addEventListener('click', () => {
      if (!currentAuction) return;
      const url = new URL('/auction', window.location.origin);
      url.searchParams.set('id', currentAuction.id);
      navigator.clipboard?.writeText(url.toString()).then(
        () => showToast('Audience broadcast link (/auction) copied!', 'success'),
        () => showToast('Unable to copy link automatically.', 'error')
      );
    });

    document.getElementById('btn-copy-owner-link')?.addEventListener('click', () => {
      if (!currentAuction) return;
      const url = new URL('/auction-owner', window.location.origin);
      url.searchParams.set('id', currentAuction.id);
      navigator.clipboard?.writeText(url.toString()).then(
        () => showToast('Team Owner portal link (/auction-owner) copied!', 'success'),
        () => showToast('Unable to copy link automatically.', 'error')
      );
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
          password
        });
        setElVal('gate-owner-password', '');
        renderAll();
        showToast(`Unlocked Owner Access: ${data.claimedTeamName}`, 'success');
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
      setElDisplay('lock-panel-unlock', lockModalMode === 'unlock' ? 'block' : 'none');
      setElDisplay('lock-panel-create', lockModalMode === 'create' ? 'block' : 'none');
      setElDisplay('lock-screen-error', 'none');
      setElText('btn-lock-submit', lockModalMode === 'unlock' ? 'Unlock Management Console' : 'Create & Enter Management Console');
    });

    document.getElementById('btn-lock-submit')?.addEventListener('click', async () => {
      const errBox = document.getElementById('lock-screen-error');
      if (errBox) errBox.style.display = 'none';
      try {
        if (lockModalMode === 'unlock') {
          const auctionId = document.getElementById('lock-room-select')?.value || currentAuction?.id || '';
          const password = document.getElementById('lock-mgmt-password')?.value || '';
          await apiPostAuction({
            action: 'unlock-management',
            auctionId,
            password
          });
          setElVal('lock-mgmt-password', '');
          globalViewerRole = 'management';
          await refreshAuctionState(true, true);
          showToast('Management Command Center unlocked.', 'success');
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
          setElVal('lock-create-title', '');
          setElVal('lock-create-pass', '');
          globalViewerRole = 'management';
          if (data.auction) {
            currentAuction = data.auction;
            setUrlAuctionId(currentAuction.id);
          }
          await refreshAuctionState(true, true);
          showToast('Auction room created & Management unlocked.', 'success');
        }
      } catch (err) {
        if (errBox) {
          errBox.textContent = err.message;
          errBox.style.display = 'block';
        }
      }
    });

    document.getElementById('btn-open-mgmt-modal')?.addEventListener('click', () => openMgmtModal('create'));
    document.getElementById('btn-empty-create-auc')?.addEventListener('click', () => openMgmtModal('create'));
    document.getElementById('btn-mgmt-new-auction')?.addEventListener('click', () => openMgmtModal('create'));
    document.getElementById('btn-open-owner-modal')?.addEventListener('click', () => openOwnerModal());
    document.getElementById('btn-deck-open-claim')?.addEventListener('click', () => openOwnerModal());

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
      if (errBox) errBox.style.display = 'none';
      try {
        if (mgmtModalMode === 'unlock') {
          const password = document.getElementById('input-mgmt-password')?.value || '';
          await apiPostAuction({
            action: 'unlock-management',
            auctionId: currentAuction?.id || '',
            password
          });
          setElVal('input-mgmt-password', '');
          document.getElementById('modal-mgmt-auth')?.classList.remove('show');
          globalViewerRole = 'management';
          await refreshAuctionState(true);
          showToast('Management access unlocked.', 'success');
        } else {
          const title = document.getElementById('input-create-title')?.value.trim() || '';
          const managementPassword = document.getElementById('input-create-pass')?.value || '';
          const useCplPreset = Boolean(document.getElementById('input-create-cpl-preset')?.checked);
          const data = await apiPostAuction({
            action: 'create-auction',
            title,
            managementPassword,
            useCplPreset
          });
          setElVal('input-create-title', '');
          setElVal('input-create-pass', '');
          document.getElementById('modal-mgmt-auth')?.classList.remove('show');
          globalViewerRole = 'management';
          if (data.auction) {
            currentAuction = data.auction;
            setUrlAuctionId(currentAuction.id);
          }
          await refreshAuctionState(true);
          showToast('Auction room created & Management unlocked.', 'success');
        }
      } catch (err) {
        if (errBox) {
          errBox.textContent = err.message;
          errBox.style.display = 'block';
        }
      }
    });

    document.getElementById('btn-submit-owner-auth')?.addEventListener('click', async () => {
      if (!currentAuction) return;
      const errBox = document.getElementById('owner-auth-error');
      if (errBox) errBox.style.display = 'none';
      try {
        const teamId = document.getElementById('select-owner-team')?.value || '';
        const password = document.getElementById('input-owner-password')?.value || '';
        const data = await apiPostAuction({
          action: 'unlock-owner',
          auctionId: currentAuction.id,
          teamId,
          password
        });
        document.getElementById('modal-owner-auth')?.classList.remove('show');
        renderAll();
        showToast(`Unlocked Owner Access: ${data.claimedTeamName}`, 'success');
      } catch (err) {
        if (errBox) {
          errBox.textContent = err.message;
          errBox.style.display = 'block';
        }
      }
    });

    document.getElementById('btn-auc-logout')?.addEventListener('click', async () => {
      try {
        await apiPostAuction({ action: 'logout-role', scope: PORTAL_MODE });
        globalViewerRole = 'audience';
        lastRenderedChatSig = '';
        await refreshAuctionState(true, true);
        showToast(PORTAL_MODE === 'management' ? 'Management Console locked.' : 'Team ownership released.', 'info');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    document.getElementById('btn-place-bid')?.addEventListener('click', () => submitTeamBid());

    document.getElementById('auc-mgmt-team-select')?.addEventListener('change', () => {
      if (currentAuction) renderOwnerDeck(currentAuction.liveState || {}, currentAuction.teams || []);
    });

    // RTM Delegated Controls
    document.getElementById('auc-rtm-controls')?.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-auc-action]');
      if (!btn || btn.disabled || !currentAuction) return;
      const act = btn.getAttribute('data-auc-action');

      if (act === 'rtm-offer-quick') {
        const live = currentAuction.liveState || {};
        const teams = currentAuction.teams || [];
        const rtmTeam = teams.find((t) => t.id === live.rtmTeamId) || null;
        const curBid = Number(live.currentBid || 0);
        const maxPermitted = Math.max(curBid, Number(rtmTeam?.maxPermittedBid || 0));
        const raise = Number(btn.getAttribute('data-raise')) || 500;
        const targetAmt = Math.min(maxPermitted, curBid + raise);
        const inp = document.getElementById('input-rtm-offer-amt');
        if (inp) {
          inp.value = String(targetAmt);
          inp.focus({ preventScroll: true });
        }
        return;
      }

      btn.disabled = true;
      try {
        if (act === 'rtm-offer-submit') {
          const customAmount = document.getElementById('input-rtm-offer-amt')?.value;
          await apiPostAuction({
            action: 'rtm-decision',
            auctionId: currentAuction.id,
            decision: 'EXERCISE',
            customAmount
          });
        } else if (act === 'rtm-decision') {
          await apiPostAuction({
            action: 'rtm-decision',
            auctionId: currentAuction.id,
            decision: btn.getAttribute('data-decision')
          });
        }
        renderAll();
      } catch (err) {
        showToast(err.message, 'error');
      } finally {
        if (btn.isConnected) btn.disabled = false;
      }
    });

    // Franchise Cards Quick Claim
    document.getElementById('auc-teams-grid')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-auc-action="quick-claim-team"]');
      if (btn) openOwnerModal(btn.getAttribute('data-team-id') || '');
    });

    // Pool Search Filter & Ledger Tabs + Management Actions
    const poolSearchInput = document.getElementById('auc-pool-search');
    if (poolSearchInput) {
      const handlePoolSearch = () => {
        poolSearchQuery = poolSearchInput.value || '';
        renderPoolTable();
      };
      poolSearchInput.addEventListener('input', handlePoolSearch);
      poolSearchInput.addEventListener('search', handlePoolSearch);
    }

    document.getElementById('auc-pool-tabs')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-pool-tab]');
      if (!btn) return;
      activePoolTab = btn.getAttribute('data-pool-tab');
      document.querySelectorAll('#auc-pool-tabs .auc-tab-btn').forEach((b) => b.classList.toggle('active', b === btn));
      renderPoolTable();
    });

    document.getElementById('auc-pool-tbody')?.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-auc-action]');
      if (!btn) return;
      const act = btn.getAttribute('data-auc-action');
      if (act === 'clear-pool-search') {
        poolSearchQuery = '';
        const searchEl = document.getElementById('auc-pool-search');
        if (searchEl) {
          searchEl.value = '';
          searchEl.focus();
        }
        renderPoolTable();
        return;
      }
      if (!currentAuction) return;
      const pid = btn.getAttribute('data-player-id');
      try {
        if (act === 'jump-player') {
          await apiPostAuction({ action: 'control-auction', auctionId: currentAuction.id, command: 'JUMP_PLAYER', playerId: pid });
          renderAll();
          showToast('Player presented to the Bidding Table.', 'success');
        } else if (act === 'open-edit-player') {
          openEditPlayerModal(pid);
        } else if (act === 'delete-player') {
          await apiPostAuction({ action: 'delete-player', auctionId: currentAuction.id, playerId: pid });
          renderAll();
          showToast('Player removed.', 'info');
        }
      } catch (err) {
        showToast(err.message, 'error');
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

    // Completed Final Teams Copy Button
    document.getElementById('auc-completed-rosters')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-auc-action="copy-final-rosters"]');
      if (btn) copyFinalRostersText();
    });

    // Click-to-zoom Full Portrait Lightbox & Present Selected Player Controls
    const closePhotoLightbox = () => {
      const lb = document.getElementById('auc-photo-lightbox');
      if (lb) lb.classList.remove('show');
    };
    const openPhotoLightbox = (src, title) => {
      if (!src) return;
      let lb = document.getElementById('auc-photo-lightbox');
      if (!lb) {
        lb = document.createElement('div');
        lb.id = 'auc-photo-lightbox';
        lb.className = 'auc-photo-lightbox';
        lb.setAttribute('role', 'dialog');
        lb.setAttribute('aria-modal', 'true');
        lb.setAttribute('aria-label', 'Full Player Photo');
        const card = document.createElement('div');
        card.className = 'auc-photo-lightbox-card';
        const img = document.createElement('img');
        img.className = 'auc-photo-lightbox-img';
        const bar = document.createElement('div');
        bar.className = 'auc-photo-lightbox-bar';
        const titleEl = document.createElement('span');
        titleEl.className = 'auc-photo-lightbox-title';
        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'auc-btn-ghost';
        closeBtn.textContent = 'Close';
        closeBtn.addEventListener('click', closePhotoLightbox);
        bar.appendChild(titleEl);
        bar.appendChild(closeBtn);
        card.appendChild(img);
        card.appendChild(bar);
        lb.appendChild(card);
        lb.addEventListener('click', (ev) => {
          if (ev.target === lb) closePhotoLightbox();
        });
        document.body.appendChild(lb);
      }
      const imgEl = lb.querySelector('.auc-photo-lightbox-img');
      const titleEl = lb.querySelector('.auc-photo-lightbox-title');
      if (imgEl) {
        imgEl.src = src;
        imgEl.alt = title || 'Player Portrait';
      }
      if (titleEl) {
        titleEl.textContent = title || 'Player Portrait';
      }
      lb.classList.add('show');
    };
    document.getElementById('auc-cur-photo-img')?.addEventListener('click', () => {
      const imgEl = document.getElementById('auc-cur-photo-img');
      const src = imgEl?.getAttribute('src') || '';
      if (src) {
        openPhotoLightbox(src, imgEl.dataset.playerName || imgEl.alt || 'Player Portrait');
      }
    });
    document.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') closePhotoLightbox();
    });

    document.getElementById('btn-mgmt-present-selected')?.addEventListener('click', async () => {
      if (!currentAuction) return;
      const pid = document.getElementById('mgmt-present-player-select')?.value || '';
      if (!pid) {
        showToast('Please select a player from the dropdown first.', 'error');
        return;
      }
      try {
        await apiPostAuction({
          action: 'control-auction',
          auctionId: currentAuction.id,
          command: 'JUMP_PLAYER',
          playerId: pid
        });
        renderAll();
        showToast('Player presented to the Bidding Table!', 'success');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    // Hammer Commands
    document.getElementById('tab-mgmt-hammer')?.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-auc-cmd]');
      if (!btn || !currentAuction) return;
      const cmd = btn.getAttribute('data-auc-cmd');
      if (cmd === 'RESET_AUCTION' && !window.confirm('Reset all sold prices, purses, and return every pool player to the queue? (Manual pre-added team players stay intact.)')) {
        return;
      }
      if (cmd === 'COMPLETE' && !window.confirm('End the auction now and show the finalized Teams & Players list across all portals?')) {
        return;
      }
      try {
        await apiPostAuction({ action: 'control-auction', auctionId: currentAuction.id, command: cmd });
        renderAll();
        showToast(`Command executed: ${cmd.replace(/_/g, ' ')}`, 'success');
      } catch (err) {
        showToast(err.message, 'error');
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
        showToast('Auction deleted.', 'info');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    // Save / Edit Team
    document.getElementById('mgmt-team-logo')?.addEventListener('change', async (e) => {
      const inputEl = e.target;
      const file = inputEl?.files?.[0];
      if (!file) return;
      try {
        pendingTeamLogo = await compressLogoToDataUrl(file, 220);
        setUploadPreview('mgmt-team-logo-preview', 'btn-mgmt-team-logo-clear', pendingTeamLogo);
      } catch (err) {
        pendingTeamLogo = null;
        if (inputEl) inputEl.value = '';
        setUploadPreview('mgmt-team-logo-preview', 'btn-mgmt-team-logo-clear', '');
        showToast(err?.message || 'Could not process team logo.', 'error');
      }
    });

    document.getElementById('btn-mgmt-team-logo-clear')?.addEventListener('click', () => {
      pendingTeamLogo = '';
      const inputEl = document.getElementById('mgmt-team-logo');
      if (inputEl) inputEl.value = '';
      setUploadPreview('mgmt-team-logo-preview', 'btn-mgmt-team-logo-clear', '');
    });

    document.getElementById('btn-mgmt-save-team')?.addEventListener('click', async () => {
      if (!currentAuction) return;
      try {
        const teamPayload = {
          action: 'upsert-team',
          auctionId: currentAuction.id,
          teamId: document.getElementById('mgmt-team-edit-id')?.value || '',
          name: document.getElementById('mgmt-team-name')?.value.trim() || '',
          tag: document.getElementById('mgmt-team-tag')?.value.trim() || '',
          color: document.getElementById('mgmt-team-color')?.value || '#f59e0b',
          ownerPassword: document.getElementById('mgmt-team-pass')?.value || '',
          purseTotal: document.getElementById('mgmt-team-purse')?.value || '',
          purseRemaining: document.getElementById('mgmt-team-purse-rem')?.value || '',
          rtmCardsRemaining: document.getElementById('mgmt-team-rtm')?.value || '',
          allowedBuys: document.getElementById('mgmt-team-allowed-buys')?.value ?? ''
        };
        if (pendingTeamLogo !== null) {
          teamPayload.logoUrl = pendingTeamLogo;
        }
        if (!teamPayload.teamId && draftTeamPreAddedPlayers.length > 0) {
          teamPayload.preAddedPlayers = draftTeamPreAddedPlayers;
        }
        await apiPostAuction(teamPayload);
        pendingTeamLogo = null;
        draftTeamPreAddedPlayers = [];
        const logoInput = document.getElementById('mgmt-team-logo');
        if (logoInput) logoInput.value = '';
        setUploadPreview('mgmt-team-logo-preview', 'btn-mgmt-team-logo-clear', '');
        setElVal('mgmt-team-edit-id', '');
        setElVal('mgmt-team-name', '');
        setElVal('mgmt-team-tag', '');
        setElVal('mgmt-team-pass', '');
        setElVal('mgmt-team-purse', '');
        setElVal('mgmt-team-purse-rem', '');
        setElVal('mgmt-team-rtm', '');
        setElVal('mgmt-team-allowed-buys', '');
        setElDisplay('btn-mgmt-cancel-team', 'none');
        renderTeamEditPreAddedList();
        renderAll();
        showToast('Franchise saved.', 'success');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    document.getElementById('btn-mgmt-pre-add-player')?.addEventListener('click', async () => {
      if (!currentAuction) return;
      const name = document.getElementById('mgmt-pre-pl-name')?.value.trim() || '';
      if (!name) {
        showToast('Enter player name before pre-adding.', 'error');
        return;
      }
      const role = document.getElementById('mgmt-pre-pl-role')?.value || 'Flex';
      const activeSkill = document.getElementById('mgmt-pre-pl-skill')?.value.trim() || '';
      const uid = document.getElementById('mgmt-pre-pl-uid')?.value.trim() || '';
      const rawPrice = document.getElementById('mgmt-pre-pl-price')?.value || '';
      const price = rawPrice !== '' ? Math.max(0, Math.floor(Number(rawPrice) || 0)) : 0;
      const editTeamId = document.getElementById('mgmt-team-edit-id')?.value || '';

      if (!editTeamId) {
        const squadCap = Math.max(1, Number(currentAuction.config?.squadSize) || 4);
        if (draftTeamPreAddedPlayers.length >= squadCap) {
          showToast(`Cannot pre-add more than squad size (${squadCap}).`, 'error');
          return;
        }
        draftTeamPreAddedPlayers.push({
          id: 'draft_' + Date.now() + '_' + Math.floor(Math.random() * 1000),
          name,
          role,
          activeSkill,
          uid,
          price
        });
        setElVal('mgmt-pre-pl-name', '');
        setElVal('mgmt-pre-pl-skill', '');
        setElVal('mgmt-pre-pl-uid', '');
        setElVal('mgmt-pre-pl-price', '');
        renderTeamEditPreAddedList();
        showToast(`Staged ${name} — click Save Franchise to create team with player.`, 'info');
        return;
      }

      try {
        const res = await apiPostAuction({
          action: 'add-team-pre-player',
          auctionId: currentAuction.id,
          teamId: editTeamId,
          name,
          role,
          activeSkill,
          uid,
          price
        });
        setElVal('mgmt-pre-pl-name', '');
        setElVal('mgmt-pre-pl-skill', '');
        setElVal('mgmt-pre-pl-uid', '');
        setElVal('mgmt-pre-pl-price', '');
        const updatedTm = (res?.auction?.teams || []).find((t) => t.id === editTeamId);
        if (updatedTm) {
          setElVal('mgmt-team-purse-rem', updatedTm.purseRemaining ?? '');
        }
        renderAll();
        showToast(`${name} pre-added directly to franchise.`, 'success');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    document.getElementById('mgmt-team-preadded-list')?.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-auc-action="remove-pre-player"]');
      if (!btn || !currentAuction) return;
      const preId = btn.getAttribute('data-pre-id');
      if (!preId) return;
      const editTeamId = document.getElementById('mgmt-team-edit-id')?.value || '';
      if (!editTeamId) {
        draftTeamPreAddedPlayers = draftTeamPreAddedPlayers.filter((pl) => pl.id !== preId);
        renderTeamEditPreAddedList();
        return;
      }
      try {
        const res = await apiPostAuction({
          action: 'remove-team-pre-player',
          auctionId: currentAuction.id,
          teamId: editTeamId,
          playerId: preId
        });
        const updatedTm = (res?.auction?.teams || []).find((t) => t.id === editTeamId);
        if (updatedTm) {
          setElVal('mgmt-team-purse-rem', updatedTm.purseRemaining ?? '');
        }
        renderAll();
        showToast('Pre-added player removed from franchise.', 'info');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    document.getElementById('btn-mgmt-cancel-team')?.addEventListener('click', () => {
      pendingTeamLogo = null;
      draftTeamPreAddedPlayers = [];
      const logoInput = document.getElementById('mgmt-team-logo');
      if (logoInput) logoInput.value = '';
      setUploadPreview('mgmt-team-logo-preview', 'btn-mgmt-team-logo-clear', '');
      setElVal('mgmt-team-edit-id', '');
      setElVal('mgmt-team-name', '');
      setElVal('mgmt-team-tag', '');
      setElVal('mgmt-team-pass', '');
      setElVal('mgmt-team-purse', '');
      setElVal('mgmt-team-purse-rem', '');
      setElVal('mgmt-team-rtm', '');
      setElVal('mgmt-team-allowed-buys', '');
      setElDisplay('btn-mgmt-cancel-team', 'none');
      renderTeamEditPreAddedList();
    });

    document.getElementById('auc-mgmt-teams-list')?.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-auc-action]');
      if (!btn || !currentAuction) return;
      const tid = btn.getAttribute('data-team-id');
      const act = btn.getAttribute('data-auc-action');
      if (act === 'edit-team') {
        const tm = (currentAuction.teams || []).find((t) => t.id === tid);
        if (!tm) return;
        pendingTeamLogo = null;
        draftTeamPreAddedPlayers = [];
        const logoInput = document.getElementById('mgmt-team-logo');
        if (logoInput) logoInput.value = '';
        setUploadPreview('mgmt-team-logo-preview', 'btn-mgmt-team-logo-clear', tm.logoUrl || '');
        setElVal('mgmt-team-edit-id', tm.id);
        setElVal('mgmt-team-name', tm.name || '');
        setElVal('mgmt-team-tag', tm.tag || '');
        setElVal('mgmt-team-color', tm.color || '#22d3ee');
        setElVal('mgmt-team-pass', '');
        setElVal('mgmt-team-purse', tm.purseTotal ?? '');
        setElVal('mgmt-team-purse-rem', tm.purseRemaining ?? '');
        setElVal('mgmt-team-rtm', tm.rtmCardsRemaining ?? '');
        setElVal('mgmt-team-allowed-buys', tm.allowedBuys ?? '');
        setElDisplay('btn-mgmt-cancel-team', 'inline-flex');
        renderTeamEditPreAddedList();
      } else if (act === 'delete-team') {
        if (!window.confirm('Delete this franchise? Its players will return to the pool.')) return;
        try {
          await apiPostAuction({ action: 'delete-team', auctionId: currentAuction.id, teamId: tid });
          renderAll();
          showToast('Franchise deleted.', 'info');
        } catch (err) {
          showToast(err.message, 'error');
        }
      }
    });

    // Player Device Image Upload & Compression (Add & Edit)
    document.getElementById('mgmt-pl-photo')?.addEventListener('change', async (e) => {
      const inputEl = e.target;
      const file = inputEl?.files?.[0];
      if (!file) return;
      try {
        pendingAddPlayerPhoto = await compressPlayerPhotoToDataUrl(file);
        setUploadPreview('mgmt-pl-photo-preview', 'btn-mgmt-pl-photo-clear', pendingAddPlayerPhoto);
      } catch (err) {
        pendingAddPlayerPhoto = '';
        if (inputEl) inputEl.value = '';
        setUploadPreview('mgmt-pl-photo-preview', 'btn-mgmt-pl-photo-clear', '');
        showToast(err?.message || 'Could not process selected photo.', 'error');
      }
    });

    document.getElementById('btn-mgmt-pl-photo-clear')?.addEventListener('click', () => {
      pendingAddPlayerPhoto = '';
      const inputEl = document.getElementById('mgmt-pl-photo');
      if (inputEl) inputEl.value = '';
      setUploadPreview('mgmt-pl-photo-preview', 'btn-mgmt-pl-photo-clear', '');
    });

    document.getElementById('edit-pl-photo')?.addEventListener('change', async (e) => {
      const inputEl = e.target;
      const file = inputEl?.files?.[0];
      if (!file) return;
      try {
        pendingEditPlayerPhoto = await compressPlayerPhotoToDataUrl(file);
        setUploadPreview('edit-pl-photo-preview', 'btn-edit-pl-photo-clear', pendingEditPlayerPhoto);
      } catch (err) {
        if (inputEl) inputEl.value = '';
        showToast(err?.message || 'Could not process selected photo.', 'error');
      }
    });

    document.getElementById('btn-edit-pl-photo-clear')?.addEventListener('click', () => {
      pendingEditPlayerPhoto = '';
      const inputEl = document.getElementById('edit-pl-photo');
      if (inputEl) inputEl.value = '';
      setUploadPreview('edit-pl-photo-preview', 'btn-edit-pl-photo-clear', '');
    });

    // Add Single / Bulk Players
    document.getElementById('btn-mgmt-add-player')?.addEventListener('click', async () => {
      if (!currentAuction) return;
      try {
        await apiPostAuction({
          action: 'add-players',
          auctionId: currentAuction.id,
          player: {
            name: document.getElementById('mgmt-pl-name')?.value.trim() || '',
            uid: document.getElementById('mgmt-pl-uid')?.value.trim() || '',
            role: document.getElementById('mgmt-pl-role')?.value || 'Flex',
            activeSkill: document.getElementById('mgmt-pl-skill')?.value.trim() || '',
            loadout: document.getElementById('mgmt-pl-loadout')?.value.trim() || '',
            photoUrl: pendingAddPlayerPhoto,
            customBasePrice: document.getElementById('mgmt-pl-base')?.value || '',
            previousTeamId: document.getElementById('mgmt-pl-prev-team')?.value || '',
            previousPrice: document.getElementById('mgmt-pl-prev-price')?.value || ''
          }
        });
        setElVal('mgmt-pl-name', '');
        setElVal('mgmt-pl-uid', '');
        setElVal('mgmt-pl-skill', '');
        setElVal('mgmt-pl-loadout', '');
        setElVal('mgmt-pl-base', '');
        setElVal('mgmt-pl-prev-price', '');
        pendingAddPlayerPhoto = '';
        const mgmtPhotoIn = document.getElementById('mgmt-pl-photo');
        if (mgmtPhotoIn) mgmtPhotoIn.value = '';
        setUploadPreview('mgmt-pl-photo-preview', 'btn-mgmt-pl-photo-clear', '');
        renderAll();
        showToast('Player added to auction pool.', 'success');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    document.getElementById('btn-mgmt-export-players-csv')?.addEventListener('click', exportPlayersCsv);
    document.getElementById('btn-mgmt-export-players-json')?.addEventListener('click', exportPlayersJson);
    document.getElementById('btn-mgmt-copy-players-csv')?.addEventListener('click', copyPlayersCsv);

    document.getElementById('mgmt-pl-import-file')?.addEventListener('change', async (e) => {
      const inputEl = e.target;
      const file = inputEl?.files?.[0];
      if (!file) return;
      const isJsonFile = /\.json$/i.test(file.name) || String(file.type || '').toLowerCase().includes('json');
      const maxBytes = isJsonFile ? 15 * 1024 * 1024 : 2 * 1024 * 1024;
      if (file.size > maxBytes) {
        inputEl.value = '';
        showToast(
          isJsonFile ? 'JSON file exceeds 15 MB limit.' : 'CSV/TXT file exceeds 2 MB limit.',
          'error'
        );
        return;
      }
      try {
        const text = typeof file.text === 'function'
          ? await file.text()
          : await new Promise((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () => resolve(String(reader.result || ''));
              reader.onerror = () => reject(new Error('Could not read the selected file.'));
              reader.readAsText(file);
            });
        const parsed = parseClientImportPlayers(text, file.name);
        if (parsed.error) {
          clearPendingImportFile();
          showToast(parsed.error, 'error');
          updateBulkImportPreview();
          return;
        }
        if (!parsed.players.length) {
          clearPendingImportFile();
          showToast('No valid players found in the selected file.', 'error');
          updateBulkImportPreview();
          return;
        }
        setElVal('mgmt-pl-bulk', formatPlayersAsImportCsv(parsed.players, true));
        pendingImportFilePlayers = parsed.players;
        pendingImportFileName = file.name;
        setElDisplay('btn-mgmt-import-file-clear', 'inline-flex');
        updateBulkImportPreview();
        const photoNote = parsed.players.some((p) => p.photoUrl && p.photoUrl.startsWith('data:image/'))
          ? ' (photos preserved from JSON)'
          : '';
        showToast(`Loaded ${parsed.players.length} player(s) from ${file.name}${photoNote} — click Import Players to add.`, 'success');
      } catch (err) {
        clearPendingImportFile();
        showToast(err?.message || 'Could not read selected player file.', 'error');
        updateBulkImportPreview();
      }
    });

    document.getElementById('btn-mgmt-import-file-clear')?.addEventListener('click', () => {
      clearPendingImportFile();
      setElVal('mgmt-pl-bulk', '');
      updateBulkImportPreview();
    });

    document.getElementById('mgmt-pl-bulk')?.addEventListener('input', () => {
      if (pendingImportFilePlayers) {
        clearPendingImportFile();
      }
      updateBulkImportPreview();
    });

    document.getElementById('btn-mgmt-import-bulk')?.addEventListener('click', async () => {
      if (!currentAuction) return;
      const skipDuplicates = Boolean(document.getElementById('mgmt-pl-skip-duplicates')?.checked);
      const rawBulk = document.getElementById('mgmt-pl-bulk')?.value || '';
      let listToImport = null;
      if (Array.isArray(pendingImportFilePlayers)) {
        listToImport = pendingImportFilePlayers;
      } else {
        const parsed = parseClientImportPlayers(rawBulk);
        if (parsed.error) {
          showToast(parsed.error, 'error');
          return;
        }
        listToImport = parsed.players;
      }

      if (!listToImport || !listToImport.length) {
        showToast('Upload a CSV/JSON file or paste player lines before importing.', 'error');
        return;
      }

      const chunks = [];
      let curChunk = [];
      let curBytes = 0;
      for (const item of listToImport) {
        const itemBytes = JSON.stringify(item).length + 2;
        if (curChunk.length > 0 && (curChunk.length >= 100 || curBytes + itemBytes > 2200000)) {
          chunks.push(curChunk);
          curChunk = [];
          curBytes = 0;
        }
        curChunk.push(item);
        curBytes += itemBytes;
      }
      if (curChunk.length > 0) chunks.push(curChunk);

      const importBtn = document.getElementById('btn-mgmt-import-bulk');
      if (importBtn) {
        importBtn.disabled = true;
        importBtn.textContent = 'Importing...';
      }

      let totalAdded = 0;
      let totalSkipped = 0;
      try {
        for (const chunk of chunks) {
          const res = await apiPostAuction({
            action: 'add-players',
            auctionId: currentAuction.id,
            players: chunk,
            skipDuplicates
          });
          totalAdded += Number(res?.addedCount ?? chunk.length);
          totalSkipped += Number(res?.skippedCount || 0);
        }
        setElVal('mgmt-pl-bulk', '');
        clearPendingImportFile();
        updateBulkImportPreview();
        renderAll();
        if (totalAdded === 0 && totalSkipped > 0) {
          showToast(`All ${totalSkipped} player(s) already exist in this pool (0 added).`, 'info');
        } else {
          const dupNote = totalSkipped > 0 ? ` (${totalSkipped} duplicate(s) skipped)` : '';
          showToast(`Imported ${totalAdded} player(s) cleanly${dupNote}.`, 'success');
        }
      } catch (err) {
        showToast(err.message, 'error');
      } finally {
        if (importBtn) {
          importBtn.disabled = false;
          importBtn.textContent = 'Import Players';
        }
      }
    });

    // Edit Player Modal Save
    document.getElementById('btn-save-edit-player')?.addEventListener('click', async () => {
      if (!currentAuction) return;
      const errEl = document.getElementById('edit-player-error');
      if (errEl) errEl.style.display = 'none';
      const mode = document.getElementById('edit-pl-action-mode')?.value || 'KEEP';
      const targetTeamId = document.getElementById('edit-pl-target-team')?.value || '';
      const overridePrice = document.getElementById('edit-pl-override-price')?.value || '';

      const payload = {
        action: 'edit-player',
        auctionId: currentAuction.id,
        playerId: document.getElementById('edit-pl-id')?.value || '',
        name: document.getElementById('edit-pl-name')?.value.trim() || '',
        uid: document.getElementById('edit-pl-uid')?.value.trim() || '',
        role: document.getElementById('edit-pl-role')?.value || 'Flex',
        activeSkill: document.getElementById('edit-pl-skill')?.value.trim() || '',
        loadout: document.getElementById('edit-pl-loadout')?.value.trim() || '',
        customBasePrice: document.getElementById('edit-pl-base')?.value || '',
        previousTeamId: document.getElementById('edit-pl-prev-team')?.value || '',
        previousPrice: document.getElementById('edit-pl-prev-price')?.value || ''
      };

      if (pendingEditPlayerPhoto !== null) {
        payload.photoUrl = pendingEditPlayerPhoto;
      }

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
        pendingEditPlayerPhoto = null;
        document.getElementById('modal-edit-player')?.classList.remove('show');
        renderAll();
        showToast('Player updated.', 'success');
      } catch (err) {
        if (errEl) {
          errEl.textContent = err.message;
          errEl.style.display = 'block';
        }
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
          syncTeamsToConfig: Boolean(document.getElementById('rule-sync-teams')?.checked)
        });
        rulesFormPopulatedId = '';
        renderAll();
        showToast('CPL Rulebook Preset loaded (still 100% editable).', 'success');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    document.getElementById('btn-mgmt-save-rules')?.addEventListener('click', async () => {
      if (!currentAuction) return;
      const slabLines = (document.getElementById('rule-slabs-text')?.value || '')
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
          title: document.getElementById('rule-title')?.value.trim() || '',
          newManagementPassword: document.getElementById('rule-new-mgmt-pass')?.value || '',
          syncTeamsToConfig: Boolean(document.getElementById('rule-sync-teams')?.checked),
          config: {
            presetName: 'Custom Management Rules',
            purseCap: document.getElementById('rule-purse-cap')?.value,
            squadSize: document.getElementById('rule-squad-size')?.value,
            stdBasePrice: document.getElementById('rule-std-base')?.value,
            unsoldBasePrice: document.getElementById('rule-unsold-base')?.value,
            reservePerSlot: document.getElementById('rule-reserve-slot')?.value,
            maxRetentions: document.getElementById('rule-max-retentions')?.value,
            maxRtmCards: document.getElementById('rule-max-rtm')?.value,
            lotDurationSec: document.getElementById('rule-lot-sec')?.value,
            bidIncrementResetSec: document.getElementById('rule-lot-sec')?.value,
            timerResetMode: 'full_lot',
            bidSlabs
          }
        });
        setElVal('rule-new-mgmt-pass', '');
        rulesFormPopulatedId = '';
        renderAll();
        showToast('Auction pricing & rules saved.', 'success');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    // Branding, CPL Official Logo Upload & Auto-Matched Arena Theme
    const markBrandingDirtyAndPreview = () => {
      const brandingTab = document.getElementById('tab-mgmt-branding');
      if (brandingTab) {
        brandingTab.dataset.dirty = '1';
        if (currentAuction?.id) {
          brandingTab.dataset.auctionId = currentAuction.id;
        }
      }
      const draft = readBrandingFormDraft();
      const statusEl = document.getElementById('mgmt-cpl-palette-status');
      if (statusEl && draft) {
        statusEl.textContent = `Previewing: Primary ${draft.themePrimary.toUpperCase()} • Accent ${draft.themeSecondary.toUpperCase()} • Backdrop ${draft.themeBgHex.toUpperCase()}`;
      }
      applyAuctionBranding(draft);
    };

    const runPaletteExtractionAndApply = async (logoUrl) => {
      if (!logoUrl) {
        showToast('Upload a CPL official icon logo first to auto-match colors.', 'error');
        return;
      }
      const palette = await extractPaletteFromLogoDataUrl(logoUrl);
      setElVal('mgmt-theme-primary', palette.themePrimary);
      setElVal('mgmt-theme-secondary', palette.themeSecondary);
      setElVal('mgmt-theme-bg', palette.themeBgHex);
      const brandingTab = document.getElementById('tab-mgmt-branding');
      if (brandingTab) {
        brandingTab.dataset.dirty = '1';
        if (currentAuction?.id) {
          brandingTab.dataset.auctionId = currentAuction.id;
        }
      }
      const statusEl = document.getElementById('mgmt-cpl-palette-status');
      if (statusEl) {
        statusEl.textContent = palette.note;
      }
      applyAuctionBranding(readBrandingFormDraft());
    };

    document.getElementById('mgmt-cpl-logo')?.addEventListener('change', async (e) => {
      const inputEl = e.target;
      const file = inputEl?.files?.[0];
      if (!file) return;
      try {
        pendingCplLogo = await compressLogoToDataUrl(file, 240);
        setUploadPreview('mgmt-cpl-logo-preview', 'btn-mgmt-cpl-logo-clear', pendingCplLogo);
        await runPaletteExtractionAndApply(pendingCplLogo);
        showToast('CPL logo loaded & arena theme auto-matched! Click Save to sync all portals.', 'info');
      } catch (err) {
        pendingCplLogo = null;
        if (inputEl) inputEl.value = '';
        setUploadPreview('mgmt-cpl-logo-preview', 'btn-mgmt-cpl-logo-clear', currentAuction?.config?.branding?.cplLogoUrl || '');
        showToast(err?.message || 'Could not process CPL logo.', 'error');
      }
    });

    document.getElementById('btn-mgmt-cpl-logo-clear')?.addEventListener('click', () => {
      pendingCplLogo = '';
      const inputEl = document.getElementById('mgmt-cpl-logo');
      if (inputEl) inputEl.value = '';
      setUploadPreview('mgmt-cpl-logo-preview', 'btn-mgmt-cpl-logo-clear', '');
      markBrandingDirtyAndPreview();
    });

    document.getElementById('btn-mgmt-reextract-theme')?.addEventListener('click', async () => {
      try {
        const activeLogo = pendingCplLogo !== null ? pendingCplLogo : (currentAuction?.config?.branding?.cplLogoUrl || '');
        await runPaletteExtractionAndApply(activeLogo);
        showToast('Arena palette re-matched from CPL logo colors!', 'success');
      } catch (err) {
        showToast(err?.message || 'Could not extract colors from logo.', 'error');
      }
    });

    ['mgmt-theme-primary', 'mgmt-theme-secondary', 'mgmt-theme-bg'].forEach((id) => {
      document.getElementById(id)?.addEventListener('input', markBrandingDirtyAndPreview);
    });
    document.getElementById('mgmt-theme-logo-backdrop')?.addEventListener('change', markBrandingDirtyAndPreview);

    document.getElementById('btn-mgmt-save-branding')?.addEventListener('click', async () => {
      if (!currentAuction) return;
      try {
        const draft = readBrandingFormDraft();
        await apiPostAuction({
          action: 'update-branding',
          auctionId: currentAuction.id,
          cplLogoUrl: pendingCplLogo !== null ? pendingCplLogo : draft.cplLogoUrl,
          themePrimary: draft.themePrimary,
          themeSecondary: draft.themeSecondary,
          themeBgHex: draft.themeBgHex,
          useLogoBackdrop: draft.useLogoBackdrop
        });
        pendingCplLogo = null;
        const inputEl = document.getElementById('mgmt-cpl-logo');
        if (inputEl) inputEl.value = '';
        const brandingTab = document.getElementById('tab-mgmt-branding');
        if (brandingTab) delete brandingTab.dataset.dirty;
        brandingFormPopulatedSig = '';
        appliedBrandingSig = '';
        renderAll();
        showToast('CPL branding & arena theme synced across all portals!', 'success');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    document.getElementById('btn-mgmt-reset-branding')?.addEventListener('click', async () => {
      if (!currentAuction) return;
      try {
        await apiPostAuction({
          action: 'update-branding',
          auctionId: currentAuction.id,
          reset: true
        });
        pendingCplLogo = null;
        const inputEl = document.getElementById('mgmt-cpl-logo');
        if (inputEl) inputEl.value = '';
        const brandingTab = document.getElementById('tab-mgmt-branding');
        if (brandingTab) delete brandingTab.dataset.dirty;
        brandingFormPopulatedSig = '';
        appliedBrandingSig = '';
        renderAll();
        showToast('Branding reset to default Vortex Arena theme.', 'info');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    // Live Auction Chat Event Listeners + Display Name Persistence
    const chatNameInput = document.getElementById('input-chat-name');
    if (chatNameInput) {
      const savedChatName = loadSavedChatName();
      if (savedChatName && !chatNameInput.value) {
        chatNameInput.value = savedChatName;
      }
      chatNameInput.addEventListener('input', () => {
        saveChatName(chatNameInput.value);
      });
    }

    document.getElementById('btn-header-chat-jump')?.addEventListener('click', () => {
      const panel = document.getElementById('auc-chat-panel');
      if (panel) {
        panel.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
      document.getElementById('input-chat-msg')?.focus();
    });

    document.getElementById('btn-chat-send')?.addEventListener('click', () => sendLiveChatMessage());
    document.getElementById('input-chat-msg')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        sendLiveChatMessage();
      }
    });

    document.getElementById('auc-chat-messages')?.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-auc-action="chat-delete"]');
      if (!btn || !currentAuction) return;
      const messageId = btn.getAttribute('data-msg-id');
      if (!messageId) return;
      try {
        const data = await apiPostAuction({
          action: 'delete-chat',
          auctionId: currentAuction.id,
          messageId
        });
        if (data.auction) {
          currentAuction = data.auction;
          renderLiveChatUI();
        } else {
          await refreshAuctionState(true, true);
        }
        showToast('Chat message removed.', 'info');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    document.getElementById('btn-chat-clear')?.addEventListener('click', async () => {
      if (!currentAuction) return;
      try {
        const data = await apiPostAuction({
          action: 'clear-chat',
          auctionId: currentAuction.id
        });
        if (data.auction) {
          currentAuction = data.auction;
          renderLiveChatUI();
        } else {
          await refreshAuctionState(true, true);
        }
        showToast('Live chat cleared.', 'info');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    document.getElementById('auc-aud-nav')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-aud-jump]');
      if (!btn) return;
      const targetId = btn.getAttribute('data-aud-jump');
      const targetEl = targetId ? document.getElementById(targetId) : null;
      document.querySelectorAll('#auc-aud-nav .auc-aud-nav-btn').forEach((b) => {
        b.classList.toggle('active', b === btn);
      });
      if (targetEl) {
        targetEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    });

    document.getElementById('btn-audience-theater')?.addEventListener('click', (e) => {
      const active = document.body.classList.toggle('aud-focus-mode');
      const btn = e.currentTarget;
      if (btn) {
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
        btn.textContent = active ? 'Exit Focus' : 'Focus';
      }
    });

  }

  // BOOT & REAL-TIME CROSS-PORTAL SYNC
  bindEvents();
  refreshAuctionState(false);

  try {
    if (typeof BroadcastChannel === 'function') {
      syncChannel = new BroadcastChannel('vortex_auction_sync');
      syncChannel.addEventListener('message', (ev) => {
        if (ev?.data?.type === 'auction-updated' && !document.hidden) {
          refreshAuctionState(true);
        }
      });
    }
  } catch (e) {}

  window.addEventListener('storage', (ev) => {
    if (ev.key === 'vtx_auc_sync_ping' && ev.newValue && !document.hidden) {
      refreshAuctionState(true);
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      if (currentAuction?.id) connectRealtimeSocket(currentAuction.id);
      refreshAuctionState(true);
    }
    scheduleNextPoll();
  });

  window.addEventListener('focus', () => {
    if (!document.hidden) {
      if (currentAuction?.id && !rtConnected) connectRealtimeSocket(currentAuction.id);
      refreshAuctionState(true);
      scheduleNextPoll();
    }
  });

  window.addEventListener('online', () => {
    if (currentAuction?.id) connectRealtimeSocket(currentAuction.id);
    refreshAuctionState(true);
    scheduleNextPoll();
  });

  scheduleNextPoll();

  if (clockTimer) clearInterval(clockTimer);
  clockTimer = setInterval(updateCountdownDisplay, 250);
})();
