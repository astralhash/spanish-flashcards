/* VocabES UI layer — vanilla JS, zero dependencies, ~60fps-friendly. */
'use strict';
(function () {
  var C = window.Core;
  if (!C) throw new Error('core missing');
  var CJ = window.Conj || null;    /* conjugation engine — may be absent in stub builds */

  var DAY = C.DAY;
  var LS_KEY = 'vocabes.v1';

  var $ = function (s) { return document.querySelector(s); };
  var $$ = function (s) { return Array.prototype.slice.call(document.querySelectorAll(s)); };
  function el(tag, cls, text) { var n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; }
  var SVGNS = 'http://www.w3.org/2000/svg';
  /* inline-SVG icon referencing the sprite in the template (<use href="#i-…">) */
  function svgIcon(id, cls) {
    var s = document.createElementNS(SVGNS, 'svg');
    s.setAttribute('class', 'ic' + (cls ? ' ' + cls : ''));
    s.setAttribute('aria-hidden', 'true');
    var u = document.createElementNS(SVGNS, 'use');
    u.setAttribute('href', '#' + id);
    s.appendChild(u);
    return s;
  }

  /* ---------------- state ---------------- */
  var settings = loadSettings();
  var state = loadState() || C.defaultState();
  var ENTS = null;                 /* cached combined entry list */
  var sess = null;                 /* running review session */
  var challenge = null;            /* running cluster challenge */
  var saveTimer = null;

  function entries() { return ENTS || (ENTS = C.withIds(VOCAB, state.custom)); }

  function defaultSettings() {
    return {
      levels: ['b1', 'b2'], dir: 'auto', newPerDay: 20, sound: true, theme: null,
      ans: 'type', pretest: true, tts: true,
      /* speech: system-voice override ('' = auto-pick best), speed multiplier,
         and optional Kokoro HD neural voice (src/tts.js).
         autoSpeak: pronounce each word as it is revealed (off = only on demand
         via 🔊 buttons or the S key). */
      voiceURI: '', rate: 0.92, hd: false, hdVoice: 'kokoro-ef_dora',
      autoSpeak: true, conjFull: false
    };
  }
  function loadSettings() {
    try {
      var s = JSON.parse(localStorage.getItem(LS_KEY + '.set') || '{}');
      var merged = Object.assign(defaultSettings(), s);
      delete merged.hdEngine;
      if (window.NeuralTTS && !NeuralTTS.voices[merged.hdVoice]) {
        merged.hdVoice = 'kokoro-ef_dora';
      }
      return merged;
    } catch (e) { return defaultSettings(); }
  }
  function saveSettings() { try { localStorage.setItem(LS_KEY + '.set', JSON.stringify(settings)); } catch (e) {} }
  function loadState() {
    try { var s = JSON.parse(localStorage.getItem(LS_KEY + '.state') || 'null'); return s; } catch (e) { return null; }
  }
  var syncCfg = loadSyncCfg();
  var syncPushTimer = null;
  var syncInFlight = false;
  var localRev = 0;
  var storageWarned = false;
  function loadSyncCfg() {
    try {
      var s = JSON.parse(localStorage.getItem(LS_KEY + '.sync') || '{}');
      return {
        token: s.token || '',
        gistId: s.gistId || '',
        auto: !!s.auto,
        lastSync: Number(s.lastSync) || 0,
        localUpdatedAt: Number(s.localUpdatedAt) || 0
      };
    } catch (e) { return { token: '', gistId: '', auto: false, lastSync: 0, localUpdatedAt: 0 }; }
  }
  function saveSyncCfg() {
    try { localStorage.setItem(LS_KEY + '.sync', JSON.stringify(syncCfg)); } catch (e) {}
  }
  function writeStateNow() {
    try {
      localStorage.setItem(LS_KEY + '.state', JSON.stringify(state));
      saveSyncCfg();
      return true;
    } catch (e) {
      if (!storageWarned) {
        storageWarned = true;
        toast('⚠ Could not save progress locally (storage full or blocked)');
      }
      return false;
    }
  }
  function flushSaveState() {
    if (!saveTimer) return;
    clearTimeout(saveTimer);
    saveTimer = null;
    writeStateNow();
    scheduleAutoPush();
  }
  function hasLocalProgress() {
    if (state.xp || state.total || state.correct) return true;
    if (state.cards && Object.keys(state.cards).length > 0) return true;
    if (state.custom && state.custom.length > 0) return true;
    return false;
  }
  var lastQrUrl = '';
  function buildSyncShareUrl() {
    if (!syncCfg.token || !syncCfg.gistId) return '';
    var params = new URLSearchParams();
    params.set('t', syncCfg.token);
    params.set('g', syncCfg.gistId);
    if (syncCfg.auto) params.set('a', '1');
    var base = String(location.href || '').split('#')[0];
    return base + '#sync=' + params.toString();
  }
  function renderSyncQr() {
    var wrap = $('#syncQrWrap');
    var box = $('#syncQrCode');
    if (!wrap || !box) return;
    var url = buildSyncShareUrl();
    if (!url || !window.QR) {
      wrap.hidden = true;
      if (lastQrUrl) { box.innerHTML = ''; lastQrUrl = ''; }
      return;
    }
    if (url !== lastQrUrl) {
      try {
        box.innerHTML = window.QR.toSvg(url, { quiet: 4 });
        lastQrUrl = url;
      } catch (e) {
        wrap.hidden = true;
        box.innerHTML = '';
        lastQrUrl = '';
        return;
      }
    }
    wrap.hidden = false;
  }
  function importSyncFromHash() {
    var hash = String(location.hash || '');
    if (hash.indexOf('#sync=') !== 0) return false;
    var raw = hash.slice(6);
    /* Remove token from address bar / history immediately */
    try {
      history.replaceState(null, '', (location.pathname || '') + (location.search || ''));
    } catch (e) {
      try { location.hash = ''; } catch (e2) {}
    }
    var p;
    try { p = new URLSearchParams(raw); } catch (e) { return false; }
    var t = (p.get('t') || '').trim();
    var g = (p.get('g') || '').trim();
    var a = p.get('a') === '1';
    if (!t || !g) return false;
    var hasDifferent = (syncCfg.token && syncCfg.token !== t) || (syncCfg.gistId && syncCfg.gistId !== g);
    if (hasDifferent && typeof confirm === 'function') {
      if (!confirm('Replace existing GitHub sync settings with the scanned QR code?')) return false;
    }
    var gistChanged = syncCfg.gistId !== g;
    syncCfg.token = t;
    syncCfg.gistId = g;
    syncCfg.auto = a;
    if (gistChanged) syncCfg.lastSync = 0;
    saveSyncCfg();
    return true;
  }
  function syncStatus(msg) {
    var n = $('#syncMsg');
    if (n) n.textContent = msg;
  }
  function fillSyncUI() {
    if (!$('#syncToken')) return;
    $('#syncToken').value = syncCfg.token || '';
    $('#syncGistId').value = syncCfg.gistId || '';
    $('#syncAuto').checked = !!syncCfg.auto;
    if (syncCfg.lastSync) {
      syncStatus('Last synced: ' + new Date(syncCfg.lastSync).toLocaleString());
    }
    renderSyncQr();
  }
  function readSyncInputs() {
    if ($('#syncToken')) syncCfg.token = $('#syncToken').value.trim();
    if ($('#syncGistId')) syncCfg.gistId = $('#syncGistId').value.trim();
    if ($('#syncAuto')) syncCfg.auto = $('#syncAuto').checked;
    saveSyncCfg();
    renderSyncQr();
  }
  function syncHeaders() {
    return {
      'Authorization': 'token ' + syncCfg.token,
      'Accept': 'application/vnd.github+json',
      'Content-Type': 'application/json'
    };
  }
  function applyBackupData(data, fromSync) {
    if (!data || typeof data !== 'object' || !data.state || typeof data.state.cards !== 'object') {
      throw new Error('not a valid VocabES backup');
    }
    clearTimeout(saveTimer); saveTimer = null;
    clearTimeout(syncPushTimer); syncPushTimer = null;
    state = Object.assign(C.defaultState(), data.state);
    if (data.settings && typeof data.settings === 'object') {
      settings = Object.assign(defaultSettings(), data.settings);
      delete settings.hdEngine;
      if (window.NeuralTTS && !NeuralTTS.voices[settings.hdVoice]) settings.hdVoice = 'kokoro-ef_dora';
      saveSettings();
    }
    if (data.alts && typeof data.alts === 'object') {
      alts = data.alts;
      saveAlts();
    }
    ENTS = null;
    if (fromSync) {
      var ts = Number(data.updatedAt) || Date.now();
      syncCfg.lastSync = ts;
      syncCfg.localUpdatedAt = ts;
    } else {
      localRev++;
      syncCfg.localUpdatedAt = Date.now();
    }
    writeStateNow();
    refreshPills();
    renderStart();
    fillVoiceUI();
    applyTheme(settings.theme);
  }
  function makeBackupPayload() {
    return {
      app: 'VocabES',
      v: 1,
      updatedAt: Date.now(),
      exportedAt: new Date().toISOString(),
      state: state,
      settings: settings,
      alts: alts
    };
  }
  function syncPush(quiet) {
    if (!quiet) readSyncInputs();
    if (!syncCfg.token) { if (!quiet) syncStatus('⚠ Paste your GitHub token first.'); return Promise.resolve(); }
    if (syncInFlight && quiet) return Promise.resolve();
    clearTimeout(syncPushTimer); syncPushTimer = null;
    if (!quiet) syncStatus('Pushing…');
    syncInFlight = true;
    var pushRev = localRev;
    var payload = makeBackupPayload();
    var files = { 'vocabes-sync.json': { content: JSON.stringify(payload, null, 2) } };
    var url = syncCfg.gistId
      ? 'https://api.github.com/gists/' + encodeURIComponent(syncCfg.gistId)
      : 'https://api.github.com/gists';
    var method = syncCfg.gistId ? 'PATCH' : 'POST';
    var body = syncCfg.gistId
      ? { files: files }
      : { description: 'VocabES progress sync (private)', public: false, files: files };
    return fetch(url, { method: method, headers: syncHeaders(), body: JSON.stringify(body) })
      .then(function (res) {
        if (!res.ok) throw new Error('GitHub HTTP ' + res.status);
        return res.json();
      })
      .then(function (g) {
        if (g && g.id) {
          syncCfg.gistId = g.id;
          if ($('#syncGistId')) $('#syncGistId').value = g.id;
        }
        syncCfg.lastSync = payload.updatedAt;
        if (localRev === pushRev) {
          syncCfg.localUpdatedAt = payload.updatedAt;
        }
        saveSyncCfg();
        renderSyncQr();
        syncStatus('✓ Pushed · ' + new Date(syncCfg.lastSync).toLocaleTimeString());
        if (localRev !== pushRev) scheduleAutoPush();
      })
      .catch(function (err) {
        syncStatus('⚠ Push failed: ' + ((err && err.message) || err));
      })
      .then(function () { syncInFlight = false; });
  }
  function syncPull(quiet) {
    if (!quiet) readSyncInputs();
    if (!syncCfg.token || !syncCfg.gistId) {
      if (!quiet) syncStatus('⚠ Enter both your GitHub token and Gist ID to pull.');
      return Promise.resolve();
    }
    if (!quiet) syncStatus('Pulling…');
    syncInFlight = true;
    return fetch('https://api.github.com/gists/' + encodeURIComponent(syncCfg.gistId), {
      cache: 'no-store',
      headers: { 'Authorization': 'token ' + syncCfg.token, 'Accept': 'application/vnd.github+json' }
    })
      .then(function (res) {
        if (!res.ok) throw new Error('GitHub HTTP ' + res.status);
        return res.json();
      })
      .then(function (g) {
        var f = g && g.files && g.files['vocabes-sync.json'];
        if (!f || !f.content) throw new Error('vocabes-sync.json not found in Gist');
        var data = JSON.parse(f.content);
        applyBackupData(data, true);
        syncStatus('✓ Pulled · ' + new Date(syncCfg.lastSync).toLocaleTimeString());
      })
      .catch(function (err) {
        syncStatus('⚠ Pull failed: ' + ((err && err.message) || err));
      })
      .then(function () { syncInFlight = false; });
  }
  function syncSmart(quiet) {
    if (!quiet) readSyncInputs();
    if (!syncCfg.token) { if (!quiet) syncStatus('⚠ Paste your GitHub token first.'); return Promise.resolve(); }
    if (!syncCfg.gistId) return syncPush(quiet);
    if (quiet && (syncInFlight || syncPushTimer)) return Promise.resolve();
    if (!quiet) syncStatus('Syncing…');
    syncInFlight = true;
    var startRev = localRev;
    return fetch('https://api.github.com/gists/' + encodeURIComponent(syncCfg.gistId), {
      cache: 'no-store',
      headers: { 'Authorization': 'token ' + syncCfg.token, 'Accept': 'application/vnd.github+json' }
    })
      .then(function (res) {
        if (!res.ok) throw new Error('GitHub HTTP ' + res.status);
        return res.json();
      })
      .then(function (g) {
        var f = g && g.files && g.files['vocabes-sync.json'];
        if (!f || !f.content) { syncInFlight = false; return syncPush(quiet); }
        var data = JSON.parse(f.content);
        var remoteTs = Number(data.updatedAt) || 0;
        var lastSync = Number(syncCfg.lastSync) || 0;
        var localTs = Number(syncCfg.localUpdatedAt) || 0;
        var hasLocal = localTs > lastSync || (lastSync === 0 && hasLocalProgress());
        var hasRemote = remoteTs > lastSync;
        if (quiet && localRev !== startRev) {
          scheduleAutoPush();
          return;
        }
        if (hasLocal && hasRemote) {
          syncStatus('⚠ Both local and remote changed — click Push or Pull to resolve.');
          return;
        }
        if (hasRemote && !hasLocal) {
          if (quiet && (sess || challenge)) {
            syncStatus('Remote update available — sync after finishing this round.');
            return;
          }
          applyBackupData(data, true);
          syncStatus('✓ Synced (pulled newer) · ' + new Date(syncCfg.lastSync).toLocaleTimeString());
          return;
        }
        if (hasLocal && !hasRemote) {
          syncInFlight = false;
          return syncPush(quiet);
        }
        if (!quiet) {
          syncStatus(syncCfg.lastSync
            ? '✓ Up to date · ' + new Date(syncCfg.lastSync).toLocaleTimeString()
            : '✓ Up to date');
        }
      })
      .catch(function (err) {
        syncStatus('⚠ Sync failed: ' + ((err && err.message) || err));
      })
      .then(function () { syncInFlight = false; });
  }
  function scheduleAutoPush() {
    if (!syncCfg.auto || !syncCfg.token || !syncCfg.gistId) return;
    clearTimeout(syncPushTimer);
    syncPushTimer = setTimeout(function () { syncPushTimer = null; syncPush(true); }, 3500);
  }

  function saveState() {
    localRev++;
    syncCfg.localUpdatedAt = Date.now();
    clearTimeout(saveTimer);
    saveTimer = setTimeout(function () {
      saveTimer = null;
      writeStateNow();
      scheduleAutoPush();
    }, 220);
  }

  /* ---- vetted answer alternatives ---- */
  /* When the learner overrules a marked-wrong typed answer ("✋ my answer was
     right"), the guess is remembered locally as a correct alternative for that
     target word and accepted by typedMatch from then on. Keyed by the
     normalized target, so both directions and challenges benefit. */
  var alts = loadAlts();
  function loadAlts() {
    try { var a = JSON.parse(localStorage.getItem(LS_KEY + '.alt') || '{}'); return a && typeof a === 'object' ? a : {}; } catch (e) { return {}; }
  }
  function saveAlts() { try { localStorage.setItem(LS_KEY + '.alt', JSON.stringify(alts)); } catch (e) {} }
  function addAlt(target, guess) {
    var k = C.normalizeAnswer(target);
    var g = C.normalizeAnswer(guess);
    if (!k || !g) return;
    if (!alts[k]) alts[k] = [];
    if (alts[k].indexOf(g) === -1) { alts[k].push(g); saveAlts(); }
  }
  function altMatch(target, guess) {
    var list = alts[C.normalizeAnswer(target)];
    return !!list && list.indexOf(C.normalizeAnswer(guess)) !== -1;
  }

  /* ---------------- helpers ---------------- */
  function entryById(id) {
    var all = entries();
    for (var i = 0; i < all.length; i++) if (all[i].id === id) return all[i];
    return null;
  }
  /* the entry the running review session is currently showing (or null) */
  function curEntry() {
    return (sess && sess.ids) ? entryById(sess.ids[sess.i]) : null;
  }
  function show(id) {
    $$('.screen').forEach(function (s) { s.hidden = s.id !== id; });
  }
  function dirOf(card) {
    if (settings.dir === 'auto') {
      return (card && card.r > 0 && !C.inSteps(card)) ? 'en-es' : 'es-en';
    }
    if (settings.dir === 'mix') return Math.random() < 0.5 ? 'es-en' : 'en-es';
    return settings.dir;
  }

  /* Gender-colored articles for Spanish words. */
  var ART_RE = /^((?:el|la|los|las|lo|un|una|unos|unas|der|die|das)\s+)(.*)$/i;
  function renderWord(node, txt, isEs, noTag) {
    node.textContent = '';
    /* mark Spanish verbs: hovering them shows a live conjugation card */
    if (isEs && CJ && !noTag) {
      var cj = CJ.analyze(txt);
      if (cj) { node.dataset.conj = txt; node.classList.add('verbal'); hideConj(); }
      else { node.removeAttribute('data-conj'); node.classList.remove('verbal'); }
    } else {
      node.removeAttribute('data-conj');
      node.classList.remove('verbal');
    }
    var m = String(txt).match(ART_RE);
    if (m) {
      var art = m[1].trim().toLowerCase();
      var artSpan = el('span', 'art');
      if (art === 'el' || art === 'los' || art === 'un' || art === 'unos' || art === 'der') artSpan.classList.add('m');
      else if (art === 'la' || art === 'las' || art === 'una' || art === 'unas' || art === 'die') artSpan.classList.add('f');
      else artSpan.classList.add('n');
      artSpan.textContent = m[1];
      node.appendChild(artSpan);
      node.appendChild(document.createTextNode(m[2]));
    } else {
      node.textContent = txt;
    }
    /* speak button on Spanish words when pronunciation is enabled */
    if (isEs && settings.tts) node.appendChild(sayBtn(txt));
  }

  /* ---------------- conjugation hover card ---------------- */
  var conjCard = null;          /* DOM node */
  var conjKey = null;           /* phrase currently shown */
  var conjCache = {};           /* phrase → parsed table object */
  var conjTouch = 0;            /* timestamp when a touch long-press shown the card */

  function conjEl() {
    if (!conjCard) {
      conjCard = el('div', 'conj-card');
      conjCard.id = 'conjCard';
      conjCard.setAttribute('role', 'tooltip');
      document.body.appendChild(conjCard);
    }
    return conjCard;
  }

  function conjTable(phrase) {
    if (conjCache[phrase]) return conjCache[phrase];
    return (conjCache[phrase] = CJ.table(phrase) || false);
  }

  function cellText(verb, form) {
    return form + (verb.suffix || '');
  }

  /* classify verb regularity and extract compact spotlight anchor forms */
  function isIrregVerb(t) {
    if (!t || !t.base) return false;
    if (CJ && CJ.IRREG && CJ.IRREG[t.base]) return true;
    var b = t.base.replace(/se$/, '');
    var m = b.match(/(ar|er|ir|ír)$/);
    if (!m) return false;
    var stem = b.slice(0, -m[1].length);
    var end = m[1] === 'ír' ? 'ir' : m[1];
    var expPresYo = stem + 'o';
    var expPretYo = stem + (end === 'ar' ? 'é' : 'í');
    var expPart = stem + (end === 'ar' ? 'ado' : 'ido');
    var presYo = t.tenses && t.tenses[0] && t.tenses[0].rows[0] ? t.tenses[0].rows[0][1] : '';
    var pretYo = t.tenses && t.tenses[1] && t.tenses[1].rows[0] ? t.tenses[1].rows[0][1] : '';
    var part = t.participle || '';
    return (presYo && presYo !== '—' && presYo !== expPresYo) ||
           (pretYo && pretYo !== '—' && pretYo !== expPretYo) ||
           (part && part !== '—' && part !== expPart);
  }
  function conjAnchors(t) {
    var out = [];
    var add = function (lbl, val) {
      if (val && val !== '—') out.push([lbl, cellText(t, val)]);
    };
    if (t.tenses && t.tenses[0] && t.tenses[0].rows) {
      add('yo', t.tenses[0].rows[0] && t.tenses[0].rows[0][1]);
      add('nos', t.tenses[0].rows[3] && t.tenses[0].rows[3][1]);
    }
    if (t.tenses && t.tenses[1] && t.tenses[1].rows) {
      add('pret', t.tenses[1].rows[0] && t.tenses[1].rows[0][1]);
    }
    add('part', t.participle);
    return out;
  }
  function setConjRevealHint(node, es) {
    if (!node) return;
    if (!CJ || !es) { node.hidden = true; node.textContent = ''; return; }
    var t = conjTable(es);
    if (!t) { node.hidden = true; node.textContent = ''; return; }
    var anchors = conjAnchors(t);
    if (!anchors.length) { node.hidden = true; node.textContent = ''; return; }
    node.textContent = '';
    if (isIrregVerb(t)) node.appendChild(el('span', 'conj-tag', 'irregular'));
    node.appendChild(el('b', '', anchors.map(function (a) { return a[1]; }).join(' · ')));
    node.hidden = false;
  }

  var conjLastPos = { x: 0, y: 0 };
  function toggleConjMode() {
    settings.conjFull = !settings.conjFull;
    saveSettings();
    if (!conjKey || !conjCard || !conjCard.classList.contains('show')) return;
    var t = conjTable(conjKey);
    if (!t) return;
    conjCard.textContent = '';
    conjCard.appendChild(buildConjDom(t));
    positionConj(conjLastPos.x, conjLastPos.y);
  }

  function buildConjDom(t) {
    var card = el('div', 'conj-inner');
    var irreg = isIrregVerb(t);
    var m = (t.base || '').match(/(ar|er|ir|ír)$/);
    var kind = irreg ? 'irregular' : (m ? 'regular -' + (m[1] === 'ír' ? 'ir' : m[1]) : 'verb');

    var head = el('div', 'conj-head');
    var meta = el('div', 'conj-head-meta');
    meta.appendChild(el('div', 'conj-word', t.phrase));
    var sub = kind;
    if (t.reflex) sub += ' · reflexive';
    if (t.defective && t.note) sub += ' · ' + t.note;
    meta.appendChild(el('div', 'conj-sub', sub));
    head.appendChild(meta);

    var toggle = el('button', 'conj-toggle', settings.conjFull ? 'Compact' : 'Full table');
    toggle.type = 'button';
    toggle.addEventListener('click', function (ev) {
      ev.stopPropagation();
      toggleConjMode();
    });
    head.appendChild(toggle);
    card.appendChild(head);

    if (!settings.conjFull) {
      var strip = el('div', 'conj-compact');
      conjAnchors(t).forEach(function (a) {
        var chip = el('span', 'conj-anchor');
        chip.appendChild(el('small', '', a[0]));
        chip.appendChild(document.createTextNode(a[1]));
        strip.appendChild(chip);
      });
      card.appendChild(strip);
      return card;
    }

    var grid = el('div', 'conj-grid');
    t.tenses.forEach(function (tm) {
      var b = el('div', 'conj-tense');
      b.appendChild(el('div', 'conj-tense-name', tm.label));
      tm.rows.forEach(function (r) {
        var row = el('div', 'conj-row');
        row.appendChild(el('span', 'conj-pron', r[0]));
        row.appendChild(el('span', 'conj-form', cellText(t, r[1])));
        b.appendChild(row);
      });
      grid.appendChild(b);
    });
    card.appendChild(grid);

    if (t.imperative) {
      var imp = el('div', 'conj-tense');
      imp.appendChild(el('div', 'conj-tense-name', 'Imperative'));
      [['tú', t.imperative.tu], ['usted', t.imperative.usted], ['nosotros', t.imperative.nosotros],
       ['vosotros', t.imperative.vosotros], ['ustedes', t.imperative.ustedes]].forEach(function (p) {
        var row = el('div', 'conj-row');
        row.appendChild(el('span', 'conj-pron', p[0]));
        row.appendChild(el('span', 'conj-form', cellText(t, p[1])));
        imp.appendChild(row);
      });
      grid.appendChild(imp);
    }

    var foot = el('div', 'conj-foot');
    var ge = t.reflex && t.gerundSe ? t.gerundSe : t.gerund;
    foot.appendChild(el('span', 'conj-chip', 'Gerund: ' + cellText(t, ge)));
    foot.appendChild(el('span', 'conj-chip', 'Participle: ' + cellText(t, t.participle)));
    card.appendChild(foot);

    return card;
  }

  function positionConj(x, y) {
    conjLastPos.x = x; conjLastPos.y = y;
    var c = conjEl();
    var pad = 14, margin = 8;
    var vw = window.innerWidth || document.documentElement.clientWidth;
    var vh = window.innerHeight || document.documentElement.clientHeight;
    var w = c.offsetWidth, h = c.offsetHeight;
    var left = x + pad, top = y + pad;
    if (left + w > vw - margin) left = x - w - pad;
    if (top + h > vh - margin) top = y - h - pad;
    if (top < margin) top = margin;
    c.style.left = Math.max(margin, left) + 'px';
    c.style.top = top + 'px';
  }

  function showConj(phrase, x, y) {
    if (!CJ) return;
    var t = conjTable(phrase);
    if (!t) return;
    var c = conjEl();
    if (conjKey !== phrase) {
      conjKey = phrase;
      c.textContent = '';
      c.appendChild(buildConjDom(t));
    }
    c.classList.add('show');
    positionConj(x, y);
  }

  function hideConj() {
    conjKey = null;
    if (conjCard) conjCard.classList.remove('show');
  }

  function toast(msg) {
    var t = $('#toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(t._h);
    t._h = setTimeout(function () { t.classList.remove('show'); }, 1900);
  }

  /* tiny WebAudio blips — no assets needed */
  var actx = null;
  function beep(freq, dur, type, gain, when) {
    try {
      actx = actx || new (window.AudioContext || window.webkitAudioContext)();
      if (actx.state === 'suspended') actx.resume();
      var o = actx.createOscillator(), g = actx.createGain();
      o.type = type || 'sine'; o.frequency.value = freq;
      var t0 = actx.currentTime + (when || 0);
      g.gain.setValueAtTime(gain || 0.07, t0);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      o.connect(g); g.connect(actx.destination);
      o.start(t0); o.stop(t0 + dur);
    } catch (e) { /* audio unavailable — stay silent */ }
  }
  function sndGood() { if (settings.sound) { beep(620, .08); beep(880, .12, 'sine', .06, .07); } }
  function sndBad() { if (settings.sound) beep(190, .2, 'triangle', .08); }
  function sndTic() { if (settings.sound) beep(440, .045, 'sine', .04); }

   /* ---- speech (text-to-speech) + production prompts ---- */
   /* The production effect: saying words aloud (or at least hearing them right
      after a recall attempt) strengthens memory for the spoken form.
      Two options in one voice picker:
        1. Kokoro HD neural voice (src/tts.js) — ~90 MB q8 model, cached
           offline after first download. When selected it is HD or silence:
           never degrades to a lower-quality browser voice.
        2. Browser built-in voices via Web Speech API — instant, zero download;
           ranked best-first because getVoices() order is arbitrary. */
  var esVoices = [];
  var esVoice = null;
  function scoreVoice(v) {
    var n = String(v.name || '').toLowerCase();
    var lang = String(v.lang || '').toLowerCase().replace('_', '-');
    var s = 0;
    if (/natural|neural/.test(n)) s += 45;                    /* Edge/Win11 neural */
    if (/\bgoogle\b/.test(n)) s += 50;                        /* Chrome network voices */
    if (/premium|enhanced|mejorada|extend/.test(n)) s += 25;  /* macOS/Win high tiers */
    if (/mónica|monica|marisol|jorge|nelida|luciana|isidora|dalia|elvira/.test(n)) s += 18;
    if (/es-es/.test(lang)) s += 10;                          /* European Spanish bias… */
    else if (/^es([-$]|$)/.test(lang)) s += 6;                /* …but good MX beats bad ES */
    if (v.localService === false) s += 6;                     /* network voices tend to sound better */
    if (/compact|eloquence|espeak|pico|festival|novelty|robosoft/.test(n)) s -= 30;
    return s;
  }
  function refreshVoices() {
    try {
      if (!window.speechSynthesis) { esVoices = []; esVoice = null; return; }
      var vs = window.speechSynthesis.getVoices() || [];
      esVoices = vs.filter(function (v) { return String(v.lang || '').toLowerCase().indexOf('es') === 0; })
        .sort(function (a, b) { return scoreVoice(b) - scoreVoice(a); });
      esVoice = esVoices[0] || null;
    } catch (e) { esVoices = []; esVoice = null; }
    if (!$('#modal').hidden) fillVoiceUI();
  }
  function pickSystemVoice() {
    if (!esVoices.length) refreshVoices();
    if (settings.voiceURI) {
      for (var i = 0; i < esVoices.length; i++) {
        if (esVoices[i].voiceURI === settings.voiceURI) return esVoices[i];
      }
    }
    return esVoice;
  }
  if (typeof window !== 'undefined' && window.speechSynthesis && window.speechSynthesis.onvoiceschanged !== undefined) {
    window.speechSynthesis.onvoiceschanged = refreshVoices;
  }
  refreshVoices();

  /* App-initiated HD speak jobs in flight (synthesizing or playing). */
  var hdWanted = 0;
  function hdPlay(text) {
    hdWanted++;
    var done = function (v) { hdWanted--; return v; };
    return NeuralTTS.speak(text, { voice: settings.hdVoice, rate: settings.rate })
      .then(done, function (e) { done(); throw e; });
  }
  function speak(text) {
    if (!settings.tts) return;
    text = String(text);
    if (!settings.hd) { speakSystem(text); return; }
    /* HD selected: HD or silence — no system-voice fallback. */
    if (window.NeuralTTS) {
      hdPlay(text)
        .catch(function () { /* stay silent; status line in settings explains */ });
    }
  }
  function speakSystem(text) {
    try {
      if (!window.speechSynthesis) return;
      var u = new SpeechSynthesisUtterance(text);
      u.lang = 'es-ES';
      u.rate = Math.max(0.5, Math.min(1.5, Number(settings.rate) || 0.92));
      var v = pickSystemVoice();
      if (v) u.voice = v;
      /* system voices expose no audio tap, so the orb gets a gentle CSS pulse */
      u.onstart = function () { sysSpeaking = true; voiceShowOrb(false); };
      var endSys = function () { if (sysSpeaking) { sysSpeaking = false; voiceSync(); } };
      u.onend = endSys; u.onerror = endSys;
      window.speechSynthesis.cancel();
      window.speechSynthesis.speak(u);
    } catch (e) { /* speech unavailable */ }
  }
  /* stop ongoing narration — used when a new card/question renders, so audio
     from the previous word never bleeds over the current one */
  function stopSpeech() {
    sysSpeaking = false;
    try { if (window.speechSynthesis) window.speechSynthesis.cancel(); } catch (e) {}
    try { if (window.NeuralTTS) NeuralTTS.stop(); } catch (e) {}   /* emits audio 'stop' → orb hides */
    voiceSync();
  }
  /* ---- voice activity orb: only visible while speech is actively playing,
     docked bottom-center of the active card (header is the fallback home).
     HD amplitude comes from a WebAudio analyser tapped off the live <audio>
     element (NeuralTTS.onAudio); system voices have no tap → CSS pulse. */
  var voiceOrb = null, hdPlaying = false, sysSpeaking = false;
  var voiceAC = null, voiceAn = null, voiceSrc = null, voiceBuf = null, voiceRaf = 0;
  function orbEl() { if (!voiceOrb) voiceOrb = $('#voiceOrb'); return voiceOrb; }
  function voiceAnalyserStop() {
    if (voiceRaf) { try { cancelAnimationFrame(voiceRaf); } catch (e) {} voiceRaf = 0; }
    if (voiceSrc) { try { voiceSrc.disconnect(); } catch (e) {} voiceSrc = null; }
    voiceAn = null; voiceBuf = null;
  }
  function orbHide() {
    voiceAnalyserStop();
    var o = orbEl();
    if (o) { o.hidden = true; o.classList.remove('orb', 'pulse'); o.style.transform = ''; }
  }
  /* visible card for the orb: challenge card, else the open quiz panel
     (pretest / typed / flashcard), else null = stay in the header */
  function voiceSlot() {
    var chal = $('#scr-chal'), quiz = $('#scr-quiz');
    if (chal && !chal.hidden) return $('#chal-q-card');
    if (quiz && !quiz.hidden) {
      var pre = $('#pretestPanel'), type = $('#typePanel'), flip = $('#flip');
      if (pre && !pre.hidden) return pre;
      if (type && !type.hidden) return type;
      if (flip && !flip.hidden) return flip;
    }
    return null;
  }
  function voicePlace() {
    var o = orbEl(); if (!o) return;
    var slot = voiceSlot();
    if (slot) { if (o.parentNode !== slot) slot.appendChild(o); return; }
    var home = document.querySelector('.top-right');
    if (home && o.parentNode !== home) home.insertBefore(o, home.firstChild);
  }
  function voiceShowOrb(live) {
    var o = orbEl(); if (!o) return;
    voicePlace();
    o.hidden = false;
    o.classList.add('orb');
    o.classList.toggle('pulse', !live);
    if (!live) o.style.transform = '';
  }
  function voiceSync() {
    if (hdPlaying || sysSpeaking) return;
    orbHide();
  }
  function voiceTick() {
    if (!voiceAn) return;
    voiceRaf = requestAnimationFrame(voiceTick);
    try {
      voiceAn.getByteTimeDomainData(voiceBuf);
      var sum = 0, i, d;
      for (i = 0; i < voiceBuf.length; i++) { d = (voiceBuf[i] - 128) / 128; sum += d * d; }
      var s = 1 + Math.min(0.55, Math.sqrt(sum / voiceBuf.length) * 2.4);
      var o = orbEl();
      if (o) o.style.transform = 'scale(' + s.toFixed(3) + ')';
    } catch (e) { /* analyser torn down mid-frame */ }
  }
  /* tap the live element: MediaElementSource → analyser → speakers (blob: URL
     is same-origin, so the analyser sees real levels). Fresh element per
     play(), so one source per element is always legal. */
  function voiceAttach(a) {
    voiceAnalyserStop();
    if (!a) return false;
    try {
      var AC = window.AudioContext || window.webkitAudioContext;
      if (!AC || typeof requestAnimationFrame !== 'function') return false;
      if (!voiceAC) voiceAC = new AC();
      if (voiceAC.state === 'suspended') voiceAC.resume().catch(function () {});
      voiceSrc = voiceAC.createMediaElementSource(a);
      voiceAn = voiceAC.createAnalyser();
      voiceAn.fftSize = 256;
      voiceAn.smoothingTimeConstant = 0.55;
      voiceSrc.connect(voiceAn);
      voiceAn.connect(voiceAC.destination);
      voiceBuf = new Uint8Array(voiceAn.fftSize);
      voiceTick();
      return true;
    } catch (e) { voiceAnalyserStop(); return false; }
  }
  function onHdAudio(ev) {
    if (!ev) return;
    if (ev.type === 'play') {
      hdPlaying = true;
      voiceShowOrb(voiceAttach(ev.audio));
    } else {   /* 'ended' | 'stop' */
      hdPlaying = false;
      voiceAnalyserStop();
      voiceSync();
    }
  }
  /* is narration currently playing? (system voices and/or the HD engine) */
  function ttsBusy() {
    try {
      if (window.speechSynthesis && (window.speechSynthesis.speaking || window.speechSynthesis.pending)) return true;
    } catch (e) {}
    try {
      if (settings.hd && window.NeuralTTS && NeuralTTS.status().status === 'loading') return true;
    } catch (e) {}
    return false;
  }

  /* The Spanish word currently on screen — or null when showing it would spoil
     the answer (e.g. the prompt of an en-es round before it is revealed). */
  function curEsWord() {
    var e = curEntry();
    if (!$('#scr-quiz').hidden && sess && e) {
      if (!$('#pretestPanel').hidden) {
        return (sess.preWaiting || sess.curDir === 'es-en') ? e.es : null;
      }
      if (!$('#typePanel').hidden) {
        if (sess.typed === 'idle' && sess.curDir === 'en-es') return null;
        return e.es;
      }
      if ($('#flip').classList.contains('flipped')) return e.es;   /* revealed card */
      return sess.curDir === 'es-en' ? e.es : null;                /* front side */
    }
    if (!$('#scr-chal').hidden && challenge) {
      var q = challenge.qs[challenge.i];
      if (!q) return null;
      var revealed = challenge.waiting || challenge.locked;
      if (!revealed && q.d === 'en-es') return null;
      return q.es;
    }
    return null;
  }
  function sayBtn(text) {
    var b = el('button', 'say-btn');
    /* small monochrome speaker icon (scales with the text, tints on hover) */
    b.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" ' +
      'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/>' +
      '<path d="M15.54 8.46a5 5 0 0 1 0 7.07"/></svg>';
    b.setAttribute('aria-label', 'Pronounce: ' + text);
    b.title = 'Pronounce';
    b.addEventListener('click', function (ev) {
      if (ev) ev.stopPropagation();
      b.blur();       /* Space must advance to the next word, not re-fire this button */
      speak(text);
    });
    return b;
  }

  /* ---- typed-answer matching ---- */
  function typedMatch(target, guess) {
    if (altMatch(target, guess)) return true;   /* learner-vetted alternative */
    if (C.answerMatches(target, guess)) return true;
    /* verb tolerance: accept a conjugated form of the target infinitive */
    if (!CJ) return false;
    try {
      var t = CJ.analyze(target);
      if (!t || t.reflex) return false;           /* reflexives typed with particle — keep strict */
      var tbl = CJ.table(target);
      if (!tbl) return false;
      var g = C.normalizeAnswer(guess);
      var fm;
      for (var i = 0; i < tbl.tenses.length; i++) {
        var rows = tbl.tenses[i].rows;
        for (var k = 0; k < rows.length; k++) {
          fm = C.normalizeAnswer(rows[k][1]);
          if (fm === g) return true;
        }
      }
      if (tbl.gerund && C.normalizeAnswer(tbl.gerund) === g) return true;
      if (tbl.participle && C.normalizeAnswer(tbl.participle) === g) return true;
      if (tbl.imperative) {
        for (var p in tbl.imperative) {
          if (tbl.imperative[p] && C.normalizeAnswer(tbl.imperative[p]) === g) return true;
        }
      }
    } catch (e) { return false; }
    return false;
  }

  /* ---------------- theme ---------------- */
  var mq = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  function applyTheme() {
    var resolved = settings.theme || (mq && mq.matches ? 'dark' : 'light');
    document.documentElement.dataset.theme = resolved;
    /* icon shows the destination mode: sun while dark (tap → light), moon while light */
    var icon = document.getElementById('themeIcon');
    if (icon) icon.setAttribute('href', resolved === 'dark' ? '#i-sun' : '#i-moon');
    var tc = document.getElementById('themeColor');
    if (tc) tc.setAttribute('content', resolved === 'dark' ? '#0f1115' : '#f6f7f9');
    var tb = $('#themeBtn');
    if (tb) tb.setAttribute('aria-label', resolved === 'dark' ? 'Switch to light mode' : 'Switch to dark mode');
  }
  function toggleTheme() {
    var resolved = settings.theme || (mq && mq.matches ? 'dark' : 'light');
    settings.theme = resolved === 'dark' ? 'light' : 'dark';
    saveSettings(); applyTheme();
  }
  if (mq) mq.addEventListener('change', function () { if (!settings.theme) applyTheme(); });

  /* ---------------- start screen ---------------- */
  function renderStart() {
    var wrap = $('#levelChips');
    wrap.textContent = '';
    var counts = C.countLevels(VOCAB);
    var all = entries();
    C.LEVELS.forEach(function (lvl) {
      var on = settings.levels.indexOf(lvl) !== -1;
      var total = (counts[lvl] || 0) + state.custom.filter(function (e) { return e[2] === lvl; }).length;
      var learnedN = 0;
      for (var i = 0; i < all.length; i++) {
        var e = all[i];
        if (e.level === lvl && C.learned(state.cards[e.id])) learnedN++;
      }
      var b = el('button', 'chip' + (on ? ' on' : ''));
      b.appendChild(el('span', 'chip-name', lvl.toUpperCase()));
      b.appendChild(el('span', 'chip-count', learnedN + ' / ' + total));
      var bar = el('span', 'chip-bar');
      var fill = el('i');
      fill.style.width = (total ? Math.round(learnedN / total * 100) : 0) + '%';
      bar.appendChild(fill);
      b.appendChild(bar);
      b.addEventListener('click', function () { toggleLevel(lvl); });
      wrap.appendChild(b);
    });

    $$('#dirSeg button').forEach(function (b) {
      b.classList.toggle('active', b.dataset.dir === settings.dir);
    });
    $$('#ansSeg button').forEach(function (b) {
      b.classList.toggle('active', b.dataset.ans === settings.ans);
    });

    var optAns = settings.ans === 'type' ? 'Type it'
               : settings.ans === 'flip' ? 'Flashcard' : 'Mixed';
    var optDir = settings.dir === 'auto' ? 'Auto'
               : settings.dir === 'es-en' ? 'ES → EN'
               : settings.dir === 'en-es' ? 'EN → ES' : 'Mix';
    $('#optSummary').textContent = optAns + ' · ' + optDir;
    $('#firstRun').hidden = state.xp !== 0;

    /* one contextual "how to play" line — it matches the chosen answer style,
       so typed mode never shows flashcard instructions and vice versa */
    var dirLabel = settings.dir === 'auto' ? 'Auto (ES→EN new, EN→ES review)'
                 : settings.dir === 'es-en' ? 'Spanish → English'
                 : settings.dir === 'en-es' ? 'English → Spanish' : 'mixed directions';
    var how;
    if (settings.ans === 'type') {
      how = ['Typed', 'type the translation · <kbd>Enter</kbd> checks · empty <kbd>Enter</kbd> shows the answer · wrongly marked? <kbd>V</kbd> overrules and remembers your answer'];
    } else if (settings.ans === 'flip') {
      how = ['Flashcards', 'click or press <kbd>Space</kbd> to reveal · <kbd>1</kbd>–<kbd>4</kbd> grades'];
    } else {
      how = ['Mixed', 'typed cards (<kbd>Enter</kbd> checks · empty reveals) & flashcards (<kbd>Space</kbd> reveals) alternate'];
    }
    if (settings.tts && !settings.autoSpeak) {
      how[1] += ' · <kbd>S</kbd> says the word';
    }
    $('#dirHint').innerHTML = how[0] + ': <b>' + dirLabel + '</b> · ' + how[1];

    var act = C.eligible(all, settings.levels);
    var learnedN = 0;
    for (var j = 0; j < act.length; j++) if (C.learned(state.cards[act[j].id])) learnedN++;
    var due = C.dueCards(state, all, settings.levels).length;
    $('#startStats').textContent = '';
    $('#startStats').appendChild(statBox('i-clock', 'Due now', due));
    $('#startStats').appendChild(statBox('i-book', 'Learned', act.length ? Math.round(learnedN / act.length * 100) + '%' : '0%'));
    $('#startStats').appendChild(statBox('i-star', 'XP', state.xp));
    $('#startStats').appendChild(statBox('i-flame', 'Best streak', state.best));
    renderChalList('chalListStart');
  }
  function statBox(icon, label, value) {
    var d = el('div', 'stat');
    var ic = el('span', 'stat-icon');
    ic.appendChild(svgIcon(icon));
    d.appendChild(ic);
    d.appendChild(el('b', null, String(value)));
    d.appendChild(el('span', 'stat-label', label));
    return d;
  }
  function toggleLevel(lvl) {
    var i = settings.levels.indexOf(lvl);
    if (i !== -1) {
      if (settings.levels.length > 1) settings.levels.splice(i, 1);
    } else {
      settings.levels.push(lvl);
      settings.levels.sort(function (a, b) { return C.LEVELS.indexOf(a) - C.LEVELS.indexOf(b); });
    }
    saveSettings(); renderStart();
  }

  /* ---------------- review session ---------------- */
  function startSession(forcedIds) {
    if (!Array.isArray(forcedIds)) forcedIds = null;   /* click events land here too */
    var s = forcedIds
      ? { ids: forcedIds.slice(), total: forcedIds.length, dueCount: 0, newCount: 0, skippedDue: 0 }
      : C.buildSession(state, entries(), settings.levels, settings.newPerDay);
    if (forcedIds && !forcedIds.length) { toast('Nothing to practice'); return; }
    sess = {
      ids: s.ids, total: s.total, i: 0, correct: 0, xp: 0, best: 0,
      revoked: new Set(), skippedDue: s.skippedDue,
      missed: [], pre: null, preLocked: false, preWaiting: false, preCorrect: false, typed: 'idle', curDir: settings.dir
    };
    if (s.total === 0) { renderDone(s.skippedDue ? 'All caught up — the rest awaits tomorrow ⏳' : 'Nothing due right now 🎉', 0); return; }
    show('scr-quiz');
    renderCard();
  }

  /* a card the learner has never seen at all (no state, or untouched) */
  function neverSeen(e) {
    var c = state.cards[e.id];
    return !c || (c.r === 0 && c.l === 0 && c.d === 0);
  }

  function setQuizVisibility(which) {        /* 'pre' | 'flip' | 'type' */
    $('#pretestPanel').hidden = which !== 'pre';
    var flip = $('#flip');
    flip.hidden = which !== 'flip';
    /* pretest/typed panels replace the card: clear a stale answer-side state so
       the hidden card can never resurface flipped */
    if (which !== 'flip') flip.classList.remove('flipped');
    syncFlipFaces(flip);
    $('#typePanel').hidden = which !== 'type';
  }

  function renderCard() {
    var e = entryById(sess.ids[sess.i]);
    hideConj();
    stopSpeech();                     /* a new card opens: silence the previous word */

    var card = state.cards[e.id];
    $('#newBadge').hidden = !(card ? (card.r === 0 || C.inSteps(card)) : true);

    $('#lvlBadge').hidden = true;   /* the word's level is irrelevant while reviewing */
    if (e.cluster && C.CLUSTERS[e.cluster]) {
      var cdef = C.CLUSTERS[e.cluster];
      $('#clsBadge').textContent = cdef.label;
      $('#clsBadge').prepend(svgIcon(cdef.icon));
      $('#clsBadge').hidden = false;
    } else { $('#clsBadge').hidden = true; }

    $('#qcount').textContent = (sess.i + 1) + ' / ' + sess.total;
    $('#qbarFill').style.width = (sess.i / sess.total * 100) + '%';

    sess.curDir = dirOf(card);
    /* silent WebGPU-only prefetch of the next card's HD audio */
    if (settings.tts && settings.hd && window.NeuralTTS && NeuralTTS.prefetchClip && NeuralTTS.backend && NeuralTTS.backend() === 'webgpu') {
      var nextE = entryById(sess.ids[sess.i + 1]);
      if (nextE) NeuralTTS.prefetchClip(nextE.es, { voice: settings.hdVoice });
    }
    var useType = settings.ans === 'type' || (settings.ans === 'mix' && Math.random() < 0.5);
    if (useType) { renderTypeCard(e); return; }
    if (settings.pretest && neverSeen(e)) { renderPretest(e); return; }
    renderFlipCard(e);
  }

  /* ---------- flashcard mode ---------- */
  /* answerUp: render straight to the ANSWER side (where the grade buttons live —
     EN face for es-en, ES face for en-es). Used after a pretest: the learner
     rates immediately, without a meaningless extra flip of a stale card. */
  function renderFlipCard(e, answerUp) {
    var dir = sess.curDir;
    var front = dir === 'es-en' ? e.es : e.en;
    var back = dir === 'es-en' ? e.en : e.es;
    var flip = $('#flip');
    var faces = $$('#flip .face');
    flip.classList.remove('flipped', 'reload');
    flip.style.transition = 'none';
    faces.forEach(function (f) { f.style.transition = 'none'; });
    void flip.offsetWidth;                 /* snap back without animating */
    if (answerUp) flip.classList.add('flipped');
    void flip.offsetWidth;                 /* commit (possibly answer-up) while transitions are off */
    syncFlipFaces(flip);
    flip.style.transition = '';
    faces.forEach(function (f) { f.style.transition = ''; });
    flip.classList.add('reload');
    renderWord($('#frontWord'), front, dir === 'es-en');
    renderWord($('#backWord'), back, dir === 'en-es');
    setConjRevealHint($('#backConjHint'), e.es);
    setQuizVisibility('flip');
  }

  function syncFlipFaces(flip) {
    flip = flip || $('#flip');
    var flipped = flip.classList.contains('flipped');
    var front = flip.querySelector('.face.front');
    var back = flip.querySelector('.face.back');
    if (front) front.setAttribute('aria-hidden', flipped ? 'true' : 'false');
    if (back) back.setAttribute('aria-hidden', flipped ? 'false' : 'true');
  }

  function flipCard() {
    var flip = $('#flip');
    flip.classList.toggle('flipped');
    syncFlipFaces(flip);
    /* autoSpeak: hear the Spanish word the moment the card reveals it */
    if (settings.tts && settings.autoSpeak && flip.classList.contains('flipped')) {
      var e = curEntry();
      if (e) speak(e.es);
    }
  }

  /* ---------- pretest (new words, flashcard mode) ---------- */
  /* The pretest is self-grading, one try: first-try correct commits grade 'good',
     a wrong guess commits an 'again'-style step restart (no lapse marking — the
     card was never studied). There is NO rating card afterwards. */
  function renderPretest(e) {
    var q = C.buildPretest(entries(), e, sess.curDir);
    sess.pre = q; sess.preLocked = false; sess.preWaiting = false; sess.preCorrect = false;
    $('#preFb').hidden = true;
    renderWord($('#preWord'), q.d === 'es-en' ? q.es : q.en, false, true);
    var wrap = $('#preOpts');
    wrap.textContent = '';
    q.opts.forEach(function (opt, idx) {
      var b = el('button', null, '');
      renderWord(b, opt);
      b.addEventListener('click', function () { preAnswer(idx); });
      wrap.appendChild(b);
    });
    setQuizVisibility('pre');
  }

  function preAnswer(idx) {
    if (!sess || !sess.pre || sess.preLocked) return;
    sess.preLocked = true;
    var q = sess.pre;
    var btns = $$('#preOpts button');
    var chosen = btns[idx];
    var ok = chosen.textContent.trim().toLowerCase() === q.answer.trim().toLowerCase();
    sess.preCorrect = ok;
    if (ok) {
      chosen.classList.add('right');
      sndGood();
      revealPair($('#preFb'), $('#preFbQ'), $('#preFbA'), q.es, q.en, q.d, 'ok');
    } else {
      chosen.classList.add('wrong');
      sndBad();
      revealPair($('#preFb'), $('#preFbQ'), $('#preFbA'), q.es, q.en, q.d, 'miss');
      for (var i = 0; i < btns.length; i++) {
        if (btns[i].textContent.trim().toLowerCase() === q.answer.trim().toLowerCase()) { btns[i].classList.add('right'); break; }
      }
    }
    btns.forEach(function (b) { b.classList.add('lock'); });
    /* the feedback holds until the learner advances (click anywhere on the
       panel, Space or Enter) — nothing disappears on a timer */
    sess.preWaiting = true;
  }

  /* leave the pretest feedback: commit the self-grade and move straight to the
     next card. quiet: the pick already played its sound. */
  function preAdvance() {
    if (!sess || !sess.pre || !sess.preWaiting) return;
    var ok = !!sess.preCorrect;
    sess.pre = null;
    sess.preWaiting = false;
    grade(ok ? 2 : 0, ok ? { quiet: true } : { quiet: true, pretest: true });
  }

  /* ---------- typed mode ---------- */
  var TYPE_ASK = ['#typeDir', '#typeWord', '#typeInput', '#typePeek'];
  /* 'ask': show the question and the answer input.
     'reveal': show only the "question = answer" row. checkType() re-shows the input
     afterwards so the learner's own green/red answer stays visible above it —
     a peek has nothing to show there and leaves it hidden. */
  function setTypeMode(ask) {
    TYPE_ASK.forEach(function (sel) {
      var n = document.querySelector(sel);
      if (n) n.hidden = !ask;
    });
  }

  function renderTypeCard(e) {
    var dir = sess.curDir;
    $('#typeDir').textContent =
      (settings.ans === 'mix' ? 'Typed · ' : '') +
      (dir === 'es-en' ? 'Spanish → type the English meaning' : 'English → type the Spanish word') +
      ' · accents & articles optional';
    renderWord($('#typeWord'), dir === 'es-en' ? e.es : e.en, dir === 'es-en');
    var inp = $('#typeInput');
    inp.value = ''; inp.disabled = false;
    inp.classList.remove('ok', 'bad');
    $('#typeFb').hidden = true;
    $('#typeVerdict').hidden = true;
    $('#typeGenderHint').hidden = true;
    $('#typeGenderHint').textContent = '';
    $('#typeConjHint').hidden = true;
    $('#typeConjHint').textContent = '';
    $('#typeNext').hidden = true;
    $('#typeVeto').hidden = true;
    sess.typed = 'idle';
    setTypeMode(true);
    setQuizVisibility('type');
    inp.focus();
  }

  function typeTarget(e, dir) { return dir === 'es-en' ? e.en : e.es; }

  /* Simple reveal: "question word = correct answer" in one row, answer prominent.
     The play button rides on the Spanish side; nothing speaks automatically.
     state: 'ok' (green answer) | 'miss' (red answer) | 'peek' (neutral). */
  function fillReveal(node, txt, withPlay) {
    node.textContent = '';
    node.appendChild(document.createTextNode(txt));
    if (withPlay) node.appendChild(sayBtn(txt));
  }

  /* one-shot color flash on a typed reveal block — green for a correct answer,
     red for a miss. The animation runs once; the resting fb-ok/fb-bad style stays. */
  function flashFb(fb, state) {
    if (!fb) return;
    fb.classList.remove('flash-ok', 'flash-bad');
    if (state === 'ok') fb.classList.add('flash-ok');
    else if (state === 'miss') fb.classList.add('flash-bad');
  }

  function revealPair(fb, qEl, aEl, es, en, dir, state) {
    fb.hidden = false;
    fb.classList.remove('fb-ok', 'fb-bad');
    if (state === 'ok') fb.classList.add('fb-ok');
    else if (state === 'miss') fb.classList.add('fb-bad');
    var q = dir === 'es-en' ? es : en;      /* the question word as shown */
    var a = dir === 'es-en' ? en : es;      /* the correct answer */
    fillReveal(qEl, q, dir === 'es-en');
    fillReveal(aEl, a, dir === 'en-es');
    /* production prompt: hear the word right as it is revealed (autoSpeak setting) */
    if (settings.tts && settings.autoSpeak) speak(es);
  }

  /* big ✓ / ✗ verdict line — the headed feedback for a typed answer */
  function setVerdict(node, state) {
    if (!node) return;
    node.classList.remove('ok', 'bad');
    if (state === 'ok') { node.textContent = '✓ Correct!'; node.classList.add('ok'); node.hidden = false; }
    else if (state === 'veto') { node.textContent = '✓ Accepted — remembered as an alternative'; node.classList.add('ok'); node.hidden = false; }
    else if (state === 'miss') { node.textContent = '✗ Not quite'; node.classList.add('bad'); node.hidden = false; }
    else node.hidden = true;                 /* peek stays neutral */
  }

  /* whole-card color wash so the outcome cannot be missed */
  function flashPanel(panel, state) {
    if (!panel) return;
    panel.classList.remove('panel-flash-ok', 'panel-flash-bad');
    if (state === 'ok') panel.classList.add('panel-flash-ok');
    else if (state === 'miss') panel.classList.add('panel-flash-bad');
  }

  function revealType(e, dir, state) {
    setTypeMode(false);                       /* keep the colored input on screen beside the answer */
    revealPair($('#typeFb'), $('#typeFbQ'), $('#typeFbA'), e.es, e.en, dir, state);
    setVerdict($('#typeVerdict'), state);
    flashFb($('#typeFb'), state);
    flashPanel($('#typePanel'), state);
    if (state === 'ok') sndGood(); else if (state === 'miss') sndBad();
  }

  /* every typed outcome stays on screen until the learner says so:
     click anywhere, Space or Enter → graded ('good' when correct, 'again' otherwise) */
  function awaitType() {
    $('#typeNext').hidden = false;
  }

  function continueTyped() {
    if (!sess || sess.typed === 'idle') return;
    grade(sess.typed === 'ok' ? 2 : 0);
  }

  /* gentle non-blocking article/gender reminder on correct EN→ES typed answers */
  function genderHintText(targetEs, guess) {
    var artRe = /^(el|la|los|las|un|una|unos|unas)\s+/i;
    var tm = String(targetEs || '').trim().match(artRe);
    if (!tm) return '';
    var tArt = tm[1].toLowerCase();
    var isMasc = tArt === 'el' || tArt === 'los' || tArt === 'un' || tArt === 'unos';
    var gm = String(guess || '').trim().match(artRe);
    if (!gm) return 'Article: ' + targetEs + ' (' + (isMasc ? 'masc.' : 'fem.') + ')';
    var gArt = gm[1].toLowerCase();
    var gMasc = gArt === 'el' || gArt === 'los' || gArt === 'un' || gArt === 'unos';
    if (gMasc !== isMasc) return 'Gender note: ' + targetEs + ' is ' + (isMasc ? 'masculine' : 'feminine');
    return '';
  }
  function setGenderHint(node, targetEs, guess, show) {
    if (!node) return;
    var txt = show ? genderHintText(targetEs, guess) : '';
    node.textContent = txt;
    node.hidden = !txt;
  }

  function checkType() {
    if (!sess || sess.typed !== 'idle') return;
    var e = entryById(sess.ids[sess.i]);
    var dir = sess.curDir;
    var guess = $('#typeInput').value;
    if (!guess.trim()) { peekType(); return; }   /* empty Enter = don't know → reveal */
    var ok = typedMatch(typeTarget(e, dir), guess);
    sess.typed = ok ? 'ok' : 'miss';
    var inp = $('#typeInput');
    inp.disabled = true;
    inp.blur();
    inp.classList.remove('ok', 'bad');
    inp.classList.add(ok ? 'ok' : 'bad');     /* instant: the typed word turns green/red */
    revealType(e, dir, ok ? 'ok' : 'miss');
    setGenderHint($('#typeGenderHint'), e.es, guess, ok && dir === 'en-es');
    setConjRevealHint($('#typeConjHint'), e.es);
    inp.hidden = false;                       /* the colored answer stays above the reveal */
    /* wrong according to the app, but the learner may overrule (✋ / V) */
    $('#typeVeto').hidden = ok;
    /* correct, wrong or peeked: the correct answer stays on screen until
       the learner advances (click, Space or Enter) */
    awaitType();
  }

  /* the learner overrules a marked-wrong typed answer: accept it now and
     remember it locally as a correct alternative for this word */
  function vetoType() {
    if (!sess || sess.typed !== 'miss') return;
    var e = entryById(sess.ids[sess.i]);
    addAlt(typeTarget(e, sess.curDir), $('#typeInput').value);
    sess.typed = 'ok';                        /* advancing will grade this as 'good' */
    var inp = $('#typeInput');
    inp.classList.remove('bad');
    inp.classList.add('ok');
    $('#typeVeto').hidden = true;
    var fb = $('#typeFb');
    fb.classList.remove('fb-bad');
    fb.classList.add('fb-ok');
    flashFb(fb, 'ok');
    flashPanel($('#typePanel'), 'ok');
    setVerdict($('#typeVerdict'), 'veto');
    sndGood();
  }

  function peekType() {
    if (!sess || sess.typed !== 'idle') return;
    var e = entryById(sess.ids[sess.i]);
    sess.typed = 'peek';
    $('#typeInput').disabled = true;
    $('#typeInput').blur();
    $('#typeVeto').hidden = true;
    revealType(e, sess.curDir, 'peek');
    setConjRevealHint($('#typeConjHint'), e.es);
    awaitType();
  }

  /* opts.quiet:   outcome sounds already played (pretest pick) — don't double-fire
     opts.pretest: failed FIRST-CONTACT guess → 'again' scheduling without lapse
                   marking (forwarded to Core.applyGrade) */
  function grade(q, opts) {
    if (!sess) return;
    var id = sess.ids[sess.i];
    C.applyGrade(state, id, q, null, opts);
    state.total++;
    if (q === 0) {
      state.streak = 0;
      if (!sess.revoked.has(id)) { sess.revoked.add(id); sess.ids.push(id); sess.total++; }
      /* remember for the "words to watch" recap */
      var e = entryById(id);
      if (e && !sess.missed.some(function (m) { return m.id === id; })) sess.missed.push({ id: id, es: e.es, en: e.en });
      if (!(opts && opts.quiet)) sndBad();
    } else {
      state.correct++;
      state.streak++;
      state.best = Math.max(state.best, state.streak);
      state.xp += C.xpFor(q);
      sess.correct++;
      sess.xp += C.xpFor(q);
      sess.best = Math.max(sess.best, state.streak);
      if (!(opts && opts.quiet)) sndGood();
    }
    saveState();
    refreshPills();
    sess.i++;
    if (sess.i >= sess.ids.length) endSession();
    else renderCard();
    /* no toast after grading: the requeue / learning-step mechanics are visible
       from the flow itself (the word simply comes back), so popups were noise */
  }

  function endSession() {
    var reviewed = sess.i;
    renderDone('Session complete 🎉', reviewed);
  }

  /* ---------- recap: missed words ---------- */
  function renderRecap(list, listId, boxId) {
    var box = document.getElementById(boxId || 'recapBox');
    var wrap = document.getElementById(listId || 'recapList');
    wrap.textContent = '';
    if (!list || !list.length) { box.hidden = true; return; }
    list.forEach(function (m) {
      var row = el('div', 'recap-item');
      row.appendChild(el('span', 'recap-es', m.es));
      row.appendChild(el('span', 'muted', ' — ' + m.en));
      row.appendChild(sayBtn(m.es));
      wrap.appendChild(row);
    });
    box.hidden = false;
  }

  function practiceMissed() {
    if (!sess || !sess.missed) return;
    var seen = {};
    var ids = [];
    sess.missed.forEach(function (m) {
      if (!seen[m.id]) { seen[m.id] = true; ids.push(m.id); }
    });
    startSession(ids.slice(0, 25));
  }

  /* ---------------- done screen ---------------- */
  function renderDone(title, reviewed) {
    $('#doneTitle').textContent = title;
    $('#doneStats').textContent = '';
    $('#doneStats').appendChild(statBox('i-cards', 'Reviewed', reviewed));
    $('#doneStats').appendChild(statBox('i-check', 'Correct', reviewed > 0 ? Math.round(sess.correct / reviewed * 100) + '%' : '—'));
    $('#doneStats').appendChild(statBox('i-star', 'XP gained', sess ? sess.xp : 0));
    $('#doneStats').appendChild(statBox('i-flame', 'Best streak', sess ? sess.best : state.best));

    renderRecap(sess && sess.missed, 'recapList', 'recapBox');
    $('#doneTip').hidden = !(reviewed > 0);

    /* sometimes a challenge pops up */
    var offer = C.pickChallengeOffer(state, entries(), settings.levels);
    var box = $('#chalOffer');
    if (offer && Math.random() < 0.6) {
      var def = C.CLUSTERS[offer.key];
      $('#chalOfferTitle').textContent = def.label;
      $('#chalOfferTitle').prepend(svgIcon(def.icon));
      box.hidden = false;
      box._key = offer.key;
    } else { box.hidden = true; }

    renderChalList();
    show('scr-done');
  }

  function renderChalList(hostId) {
    var wrap = document.getElementById(hostId || 'chalList');
    wrap.textContent = '';
    if (CJ) {
      var dt = el('button', 'chal-tile conj-drill-tile');
      var di = el('span', 'chal-tile-icon');
      di.appendChild(svgIcon('i-pencil'));
      dt.appendChild(di);
      dt.appendChild(el('span', 'chal-tile-name', 'Irregular verbs'));
      dt.appendChild(el('span', 'chal-tile-sub', '10 forms'));
      dt.addEventListener('click', startConjDrill);
      wrap.appendChild(dt);
    }
    var cands = C.challengeCandidates(state, entries(), settings.levels);
    cands.forEach(function (cand) {
      var def = cand.def;
      var tile = el('button', 'chal-tile');
      var icon = el('span', 'chal-tile-icon');
      icon.appendChild(svgIcon(def.icon));
      tile.appendChild(icon);
      tile.appendChild(el('span', 'chal-tile-name', def.label));
      tile.appendChild(el('span', 'chal-tile-sub', cand.words.length + ' words'));
      tile.addEventListener('click', function () { startChallenge(cand.key); });
      wrap.appendChild(tile);
    });
  }

  /* ---------------- irregular verb conjugation drill ---------------- */
  function startConjDrill() {
    if (!CJ) return;
    var seen = {}, pool = [];
    var all = entries();
    for (var i = 0; i < all.length; i++) {
      var e = all[i];
      var t = conjTable(e.es);
      if (!t || t.defective || seen[t.base] || !isIrregVerb(t)) continue;
      seen[t.base] = true;
      pool.push({ e: e, t: t });
    }
    if (!pool.length) { toast('No irregular verbs available'); return; }
    var picks = C.shuffle(pool).slice(0, Math.min(10, pool.length));
    var tenseIdxs = [0, 1, 3, 5];   /* Present, Preterite, Future, Present subj. */
    var qs = [];
    picks.forEach(function (item) {
      var ti = tenseIdxs[Math.floor(Math.random() * tenseIdxs.length)];
      var tense = item.t.tenses && item.t.tenses[ti];
      if (!tense || !tense.rows || !tense.rows.length) return;
      var ri = Math.floor(Math.random() * tense.rows.length);
      var row = tense.rows[ri];
      var form = cellText(item.t, row[1]);
      if (!form || form === '—') return;
      qs.push({
        id: item.e.id + ':' + ti + ':' + ri,
        d: 'en-es',
        es: form,
        en: item.t.base + ' · ' + row[0] + ' (' + tense.label + ')',
        verb: item.t.base,
        gloss: item.e.en,
        answer: form,
        opts: [],
        typed: true,
        conjDrill: true
      });
    });
    if (!qs.length) { toast('No irregular verbs available'); return; }
    challenge = {
      key: '__conj__',
      isConjDrill: true,
      qs: qs,
      i: 0, correct: 0, streak: 0, best: 0, xp: 0, locked: false,
      mainLen: qs.length, asked: qs.length, round: 0,
      missed: [], allMissed: [], chInput: false, waiting: false
    };
    $('#chCluster').textContent = 'Irregular verbs';
    $('#chCluster').prepend(svgIcon('i-pencil'));
    show('scr-chal');
    renderChalQ();
    sndTic();
  }

  /* ---------------- cluster challenge ---------------- */
  function startChallenge(key) {
    var qs = C.buildChallenge(state, entries(), settings.levels, key, settings.dir);
    /* per-question answer format fixed at build time (matters in Mixed mode:
       a replayed question keeps the format it was asked in) */
    qs.forEach(function (q) {
      q.typed = settings.ans === 'type' || (settings.ans === 'mix' && Math.random() < 0.5);
    });
    challenge = {
      key: key,
      qs: qs,
      i: 0, correct: 0, streak: 0, best: 0, xp: 0, locked: false,
      mainLen: qs.length, asked: qs.length, round: 0,
      missed: [], allMissed: [], chInput: false, waiting: false
    };
    if (!qs.length) { toast('Not enough words in this cluster yet'); return; }
    var def = C.CLUSTERS[key];
    $('#chCluster').textContent = def.label;
    $('#chCluster').prepend(svgIcon(def.icon));
    show('scr-chal');
    renderChalQ();
    sndTic();
  }

  /* typed round chrome: question + input (ask) vs. only the reveal row.
     chCheckType() re-shows the input afterwards so the learner's own green/red
     answer stays visible above it — a peek leaves it hidden. */
  function setChalAskMode(ask) {
    $('#chDir').hidden = !ask;
    $('#chWord').hidden = !ask;
    $('#chTypeInput').hidden = !ask;
    $('#chTypePeek').hidden = !ask;
  }

  function renderChalQ() {
    var q = challenge.qs[challenge.i];
    hideConj();
    stopSpeech();                     /* a new question opens: silence the previous word */
    $('#chDir').textContent = q.conjDrill
      ? ('Irregular verb · ' + q.gloss)
      : ((settings.ans === 'mix' ? (q.typed ? 'Typed · ' : 'Flashcard · ') : '') +
         (q.d === 'es-en' ? 'Spanish → English' : 'English → Spanish') + (q.typed ? ' · type your answer' : ''));
    /* challenge words stay untagged: no conjugation card in these rounds */
    renderWord($('#chWord'), q.d === 'es-en' ? q.es : q.en, q.d === 'es-en', true);
    var wrap = $('#chOpts');
    wrap.textContent = '';
    var tw = $('#chTypeWrap');
    var inp = $('#chTypeInput');
    var fb = $('#chTypeFb');
    setChalAskMode(true);                       /* back to the ask layout for every new question */
    if (q.typed) {
      wrap.hidden = true;
      tw.hidden = false;
      inp.value = ''; inp.disabled = false;
      inp.classList.remove('ok', 'bad');
      $('#chTypeNext').hidden = true;
      $('#chTypeVeto').hidden = true;
      fb.hidden = true;
      fb.classList.remove('fb-ok', 'fb-bad');
      $('#chTypeVerdict').hidden = true;
      $('#chTypeGenderHint').hidden = true;
      $('#chTypeGenderHint').textContent = '';
      $('#chTypeConjHint').hidden = true;
      $('#chTypeConjHint').textContent = '';
      challenge.chInput = true;
      challenge.waiting = false;
      inp.focus();
    } else {
      wrap.hidden = false;
      tw.hidden = true;
      challenge.chInput = false;
      challenge.waiting = false;
      q.opts.forEach(function (opt, idx) {
        var b = el('button', null, '');
        renderWord(b, opt);
        b.addEventListener('click', function () { chAnswer(idx); });
        wrap.appendChild(b);
      });
    }
    $('#chCount').textContent = (challenge.i + 1) + ' / ' + challenge.qs.length;
    $('#chBarFill').style.width = (challenge.i / challenge.qs.length * 100) + '%';
    if (settings.tts && settings.hd && window.NeuralTTS && NeuralTTS.prefetchClip && NeuralTTS.backend && NeuralTTS.backend() === 'webgpu') {
      var nextQ = challenge.qs[challenge.i + 1];
      if (nextQ) NeuralTTS.prefetchClip(nextQ.es, { voice: settings.hdVoice });
    }
    var card = $('#chal-q-card');
    if (card) { card.classList.remove('reload'); void card.offsetWidth; card.classList.add('reload'); }
    challenge.locked = false;
  }

  function chAnswer(idx) {
    if (!challenge || challenge.locked) return;
    challenge.locked = true;
    var q = challenge.qs[challenge.i];
    var btns = $$('#chOpts button');
    var chosen = btns[idx];
    var ok = chosen.textContent.trim().toLowerCase() === q.answer.trim().toLowerCase();
    if (ok) {
      chosen.classList.add('right');
      challenge.correct++; challenge.streak++;
      challenge.best = Math.max(challenge.best, challenge.streak);
      sndGood();
    } else {
      chosen.classList.add('wrong');
      challenge.streak = 0;
      for (var i = 0; i < btns.length; i++) {
        if (btns[i].textContent.trim().toLowerCase() === q.answer.trim().toLowerCase()) { btns[i].classList.add('right'); break; }
      }
      challenge.missed.push(q);
      pushMissed(q);
      sndBad();
    }
    btns.forEach(function (b) { b.classList.add('lock'); });
    /* autoSpeak: the answer (and in es-en questions, the word itself) is now shown */
    if (settings.tts && settings.autoSpeak) speak(q.es);
    advanceAfterSpeech(620);
  }

  /* MC rounds advance automatically — but only once the revealed word has been
     heard: hold the resolution while TTS is busy. "Busy" covers synthesis
     (engine 'loading'), an app-initiated narration still in flight (hdWanted)
     AND live playback (hdPlaying) — play() resolves at playback START, so the
     engine status is already 'ready' while the word is still sounding. A
     first-use Supertonic synthesis can take seconds on WASM, and cutting the
     wait there would drop the word's audio entirely (the generation detaches
     and never plays), so the hard cap is generous (10 s) — it only guards a
     wedged engine or a stuck audio element. */
  function advanceAfterSpeech(minMs) {
    var t0 = Date.now();
    (function tick() {
      if (!challenge) return;                    /* aborted meanwhile */
      var dt = Date.now() - t0;
      var busy = settings.tts && settings.autoSpeak ? (ttsBusy() || hdPlaying || hdWanted > 0) : false;
      if (dt >= minMs && (!busy || dt >= 10000)) chAdvance();
      else setTimeout(tick, 80);
    })();
  }

  /* Prominent reveal for typed challenge answers — same pair row as the review. */
  function revealChal(q, state) {
    setChalAskMode(false);                    /* only the reveal row remains on screen */
    revealPair($('#chTypeFb'), $('#chTypeFbQ'), $('#chTypeFbA'), q.es, q.en, q.d, state);
    setVerdict($('#chTypeVerdict'), state);
    flashFb($('#chTypeFb'), state);
    flashPanel($('#chTypeWrap'), state);      /* wash the typed round — never the card (its reload animation) */
    if (state === 'ok') sndGood(); else if (state === 'miss') sndBad();
  }

  function chCheckType() {
    if (!challenge || challenge.locked || !challenge.chInput) return;
    var q = challenge.qs[challenge.i];
    var guess = $('#chTypeInput').value;
    if (!guess.trim()) { chPeekType(); return; }   /* empty Enter = don't know → reveal */
    challenge.locked = true;
    challenge.chInput = false;
    var target = q.d === 'es-en' ? q.en : q.es;
    var ok = q.conjDrill
      ? C.normalizeAnswer(target) === C.normalizeAnswer(guess)
      : typedMatch(target, guess);
    var inp = $('#chTypeInput');
    inp.disabled = true;
    inp.blur();
    inp.classList.remove('ok', 'bad');
    inp.classList.add(ok ? 'ok' : 'bad');     /* instant: the typed word turns green/red */
    if (ok) {
      challenge.correct++; challenge.streak++;
      challenge.best = Math.max(challenge.best, challenge.streak);
    } else {
      challenge.streak = 0;
      challenge.missed.push(q);
      pushMissed(q);
    }
    revealChal(q, ok ? 'ok' : 'miss');
    setGenderHint($('#chTypeGenderHint'), q.es, guess, ok && q.d === 'en-es' && !q.conjDrill);
    setConjRevealHint($('#chTypeConjHint'), q.conjDrill ? q.verb : q.es);
    inp.hidden = false;                 /* the colored answer stays above the reveal */
    /* wrong according to the app, but the learner may overrule (✋ / V) */
    $('#chTypeVeto').hidden = ok;
    /* correct, wrong or peeked: the correct answer stays on screen until
       the learner advances (click, Space or Enter) */
    challenge.waiting = true;
    $('#chTypeNext').hidden = false;
  }

  /* the learner overrules a marked-wrong typed challenge answer: accept it and
     remember it locally as a correct alternative for this word */
  function vetoChal() {
    if (!challenge || !challenge.waiting || $('#chTypeVeto').hidden) return;
    var q = challenge.qs[challenge.i];
    addAlt(q.d === 'es-en' ? q.en : q.es, $('#chTypeInput').value);
    /* undo the miss bookkeeping: no replay round, no recap row */
    var mi = challenge.missed.lastIndexOf(q);
    if (mi !== -1) challenge.missed.splice(mi, 1);
    for (var i = 0; i < challenge.allMissed.length; i++) {
      if (challenge.allMissed[i].id === q.id) { challenge.allMissed.splice(i, 1); break; }
    }
    challenge.correct++; challenge.streak++;
    challenge.best = Math.max(challenge.best, challenge.streak);
    var inp = $('#chTypeInput');
    inp.classList.remove('bad');
    inp.classList.add('ok');
    $('#chTypeVeto').hidden = true;
    var fb = $('#chTypeFb');
    fb.classList.remove('fb-bad');
    fb.classList.add('fb-ok');
    flashFb(fb, 'ok');
    flashPanel($('#chTypeWrap'), 'ok');
    setVerdict($('#chTypeVerdict'), 'veto');
    sndGood();
  }

  function chPeekType() {
    if (!challenge || challenge.locked || !challenge.chInput) return;
    var q = challenge.qs[challenge.i];
    challenge.locked = true;
    challenge.chInput = false;
    challenge.streak = 0;
    challenge.missed.push(q);
    pushMissed(q);
    revealChal(q, 'peek');
    setConjRevealHint($('#chTypeConjHint'), q.conjDrill ? q.verb : q.es);
    $('#chTypeInput').disabled = true;
    $('#chTypeInput').blur();
    $('#chTypeVeto').hidden = true;
    challenge.waiting = true;
    $('#chTypeNext').hidden = false;
  }

  function continueChalTyped() {
    if (!challenge || !challenge.waiting) return;
    challenge.waiting = false;
    chAdvance();
  }

  function pushMissed(q) {
    if (!challenge.allMissed.some(function (m) { return m.id === q.id; })) challenge.allMissed.push(q);
  }

  function chAdvance() {
    if (!challenge) return;                    /* aborted meanwhile */
    challenge.i++;
    if (challenge.i >= challenge.qs.length) {
      /* one replay round of the missed items — errors get re-attempted, then we stop */
      if (challenge.round === 0 && challenge.missed.length) {
        var replay = challenge.missed.slice();
        challenge.missed = [];
        challenge.round = 1;
        challenge.i = 0;
        challenge.qs = C.shuffle(replay);
        challenge.asked += challenge.qs.length;
        renderChalQ();
        return;
      }
      finishChallenge();
      return;
    }
    renderChalQ();
  }

  function finishChallenge() {
    var asked = challenge.asked;
    var xp = 10 + 2 * challenge.correct + (challenge.best >= 8 ? 10 : challenge.best >= 5 ? 5 : 0);
    state.xp += xp;
    var chLabel = challenge.isConjDrill ? 'Irregular verbs' : C.CLUSTERS[challenge.key].label;
    if (!challenge.isConjDrill) {
      var prev = state.chalDone[challenge.key] || { n: 0 };
      state.chalDone[challenge.key] = { n: prev.n + 1 };
    }
    saveState();
    refreshPills();

    $('#chdTitle').textContent = challenge.isConjDrill ? 'Conjugation drill complete' : 'Challenge complete';
    $('#chdStats').textContent = '';
    $('#chdStats').appendChild(statBox('i-target', 'Score', challenge.correct + ' / ' + asked));
    $('#chdStats').appendChild(statBox('i-flame', 'Best streak', challenge.best));
    $('#chdStats').appendChild(statBox('i-star', 'XP earned', '+' + xp));
    $('#chdStats').appendChild(statBox('i-layers', challenge.isConjDrill ? 'Drill' : 'Cluster', chLabel));
    /* recap of missed words */
    renderRecap(challenge.allMissed.map(function (q) { return { id: q.id, es: q.es, en: q.en }; }), 'chdRecapList', 'chdRecap');
    show('scr-chaldone');
    toast('+' + xp + ' XP for ' + chLabel + ' ⚡');
    challenge = null;
  }

  /* ---------------- import / settings ---------------- */
  function openModal() {
    $('#modal').hidden = false;
    $('#setNew').value = settings.newPerDay;
    $('#setNewVal').textContent = settings.newPerDay + ' / day';
    $('#setSound').checked = !!settings.sound;
    $('#setPretest').checked = !!settings.pretest;
    $('#setTts').checked = !!settings.tts;
    fillVoiceUI();
    refreshVoices();          /* voices may have loaded since last open */
    $('#importMsg').textContent = '';
    if ($('#backupMsg')) $('#backupMsg').textContent = '';
    fillSyncUI();
  }
  function closeModal() { $('#modal').hidden = true; }

  /* ---- voice settings UI ---- */
  function voiceLabel(v) {
    var bits = [v.name, v.lang];
    if (v.localService === false) bits.push('network');
    return bits.join(' · ');
  }
  /* Unified voice dropdown: Kokoro HD neural voices + browser built-in voices. */
  function fillVoiceUI() {
    if (!$('#modal') || !$('#setVoice')) return;
    $('#voiceBox').hidden = !settings.tts;
    $('#setAutoSpeak').checked = !!settings.autoSpeak;
    var sel = $('#setVoice');
    sel.innerHTML = '';
    if (window.NeuralTTS && NeuralTTS.voices) {
      var hdGroup = document.createElement('optgroup');
      hdGroup.label = 'HD neural — Kokoro (WebGPU / WASM, offline)';
      Object.keys(NeuralTTS.voices).forEach(function (id) {
        var o = el('option', '', NeuralTTS.voices[id].label);
        o.value = 'hd:' + id;
        hdGroup.appendChild(o);
      });
      sel.appendChild(hdGroup);
    }
    var sysGroup = document.createElement('optgroup');
    sysGroup.label = 'Browser built-in (instant, no download)';
    var auto = el('option', '', 'Auto — best available');
    auto.value = 'sys:';
    sysGroup.appendChild(auto);
    for (var i = 0; i < esVoices.length; i++) {
      var o = el('option', '', voiceLabel(esVoices[i]));
      o.value = 'sys:' + esVoices[i].voiceURI;
      sysGroup.appendChild(o);
    }
    sel.appendChild(sysGroup);
    if (!esVoices.some(function (v) { return v.voiceURI === settings.voiceURI; })) settings.voiceURI = '';
    if (settings.hd && window.NeuralTTS && NeuralTTS.voices[settings.hdVoice]) {
      sel.value = 'hd:' + settings.hdVoice;
    } else {
      settings.hd = false;
      sel.value = 'sys:' + (settings.voiceURI || '');
    }
    /* speed slider (stored as multiplier, shown as %) */
    var ratePct = Math.round((Number(settings.rate) || 0.92) * 100);
    $('#setRate').value = ratePct;
    $('#setRateVal').textContent = ratePct + '%';
    updateHdStatus();
  }
  function updateHdStatus() {
    var hint = $('#hdHint');
    var node = $('#hdStatus');
    var benchRow = $('#hdBenchRow');
    if (hint) hint.hidden = !settings.hd;
    if (benchRow) benchRow.hidden = !settings.hd;
    if (!node) return;
    if (!settings.hd) { node.hidden = true; node.textContent = ''; return; }
    var s = window.NeuralTTS ? NeuralTTS.status() : { status: 'idle', detail: '' };
    if (s.status === 'loading') { node.hidden = false; node.textContent = '⏳ ' + s.detail; }
    else if (s.status === 'ready') {
      var be = window.NeuralTTS && NeuralTTS.backend ? NeuralTTS.backend() : '';
      node.hidden = false;
      node.textContent = '✓ Ready' + (be === 'webgpu' ? ' · WebGPU' : be === 'wasm' ? ' · WASM' : '') + ' (cached offline)';
    }
    else if (s.status === 'error') { node.hidden = false; node.textContent = '⚠ ' + s.detail + ' — staying silent'; }
    else { node.hidden = true; node.textContent = ''; }
  }
  function runBenchmark() {
    if (!settings.hd || !window.NeuralTTS || !NeuralTTS.benchmark) return;
    var btn = $('#hdBenchBtn'), res = $('#hdBenchRes');
    if (!btn || !res || btn.disabled) return;
    btn.disabled = true;
    res.textContent = 'Measuring…';
    NeuralTTS.benchmark(settings.hdVoice).then(function (r) {
      btn.disabled = false;
      if (!r || !r.audioSec) { res.textContent = 'No audio returned'; return; }
      var label = r.backend === 'webgpu' ? 'WebGPU' : r.backend === 'wasm' ? 'WASM' : 'HD';
      res.textContent = label + ' · ' + r.xRealtime.toFixed(2) + '× realtime (' +
        r.genMs + ' ms for ' + r.audioSec.toFixed(2) + ' s audio)';
    }).catch(function (err) {
      btn.disabled = false;
      res.textContent = '⚠ ' + ((err && err.message) || err);
    });
  }
  /* 🔊 next to the voice pickers: speaks a random sample sentence with the
     *selected* controls (settings are already persisted by their change
     handlers). A different sentence each time, so switching models/voices
     is judged on fresh material; never the same one twice in a row. */
  var VOICE_SAMPLES = [
    'Hola, así suena esta voz.',
    'El zapato cruza la plaza al atardecer.',
    'La niña canta una canción en el jardín.',
    '¿Puedes decirme dónde está la estación?',
    'El cielo está lleno de estrellas esta noche.',
    'Me encanta el olor a pan recién hecho.',
    'Los jueves jugamos al fútbol con mis primos.',
    'La biblioteca cierra a las ocho en punto.',
    'Qué alegría verte después de tanto tiempo.',
    'El zorro corre entre los árboles del bosque.',
    'Mañana pasearemos por el río hasta el puente viejo.',
    'No olvides comprar pan, leche y tomates en el mercado.',
    '¿Cuánto cuesta el billete de ida y vuelta a Sevilla?',
    'El concierto se ha aplazado hasta la semana que viene.',
    'Caminábamos despacio porque la lluvia empapaba las calles.',
    'Ayer vimos una película fabulosa en el cine del barrio.',
    'El gato duerme encima de la silla del comedor.',
    '¿Sabes si el tren llega puntual los domingos?',
    'Prefiero el té verde con un chorrito de miel.',
    'Los niños sueltan cometas en la colina del parque.',
    'Este verano quiero visitar Galicia y probar su cocina.',
    'El verano pasado trabajé en una tienda de deportes.',
    'Después de comer, damos un paseo alrededor de la plaza.',
    'La llave de la casa está en el cajón de la cocina.',
    'Nos abrazamos en el andén antes de despedirnos.'
  ];
  var lastSample = -1;
  function voiceSample() {
    var i = Math.floor(Math.random() * VOICE_SAMPLES.length);
    if (i === lastSample) i = (i + 1) % VOICE_SAMPLES.length;
    lastSample = i;
    return VOICE_SAMPLES[i];
  }
  function previewVoice() {
    var sample = voiceSample();
    if (settings.hd && window.NeuralTTS) {
      NeuralTTS.speak(sample, { voice: settings.hdVoice, rate: settings.rate })
        .catch(function () { /* stay silent; the status line shows the reason */ });
      return;
    }
    speakSystem(sample);
  }
  function doImport() {
    var text = $('#importArea').value;
    if (!text.trim()) { $('#importMsg').textContent = 'Paste words first.'; return; }
    var res = C.parseImport(text);
    if (!res.entries.length) { $('#importMsg').textContent = 'Nothing importable — check the format.'; return; }
    state.custom = state.custom.concat(res.entries);
    ENTS = null;
    saveState();
    refreshPills();
    $('#importArea').value = '';
    var msg = '✓ ' + res.entries.length + ' word(s) imported';
    if (res.errors) msg += ' · ' + res.errors + ' skipped (duplicate/invalid)';
    $('#importMsg').textContent = msg;
    toast(msg);
    renderStart();
  }

  /* ---------------- global UI updates ---------------- */
  function refreshPills() {
    var due = C.dueCards(state, entries(), settings.levels).length;
    var p = $('#duePill');
    var pt = p.querySelector('.pill-txt');
    if (pt) pt.textContent = due > 0 ? String(due) + ' due' : '0 due';
    p.classList.toggle('hot', due > 0);
    var xt = $('#xpPill').querySelector('.pill-txt');
    if (xt) xt.textContent = String(state.xp);
  }

  /* ---------------- events ---------------- */
  function init() {
    applyTheme();

    $('#startBtn').addEventListener('click', startSession);
    $('#dirSeg').addEventListener('click', function (ev) {
      var b = ev.target.closest('button');
      if (!b) return;
      settings.dir = b.dataset.dir;
      saveSettings(); renderStart();
    });
    $('#flip').addEventListener('click', function (ev) {
      /* ignore clicks on the grade buttons — they live inside the card and must not flip it */
      if (ev.target && ev.target.closest && ev.target.closest('.g')) return;
      if (Date.now() < suppressFlipUntil) return;   /* long-press conj card was shown */
      flipCard();
    });
    $('#quitBtn').addEventListener('click', function () { if (sess) endSession(); });
    $('#againBtn').addEventListener('click', startSession);
    $('#homeBtn').addEventListener('click', function () { show('scr-start'); renderStart(); refreshPills(); });
    $('#recapPractice').addEventListener('click', practiceMissed);
    $('#typeNext').addEventListener('click', continueTyped);
    $('#typePeek').addEventListener('click', function () { this.blur(); peekType(); });
    $('#typeVeto').addEventListener('click', function () { vetoType(); });
    $('#chTypeVeto').addEventListener('click', function () { vetoChal(); });
    /* answered pretest: a click anywhere on the panel (except the option
       buttons themselves — their click is the ANSWER and must not bubble
       straight into "advance") moves on to the rating card */
    $('#pretestPanel').addEventListener('click', function (ev) {
      if (ev.target && ev.target.closest && ev.target.closest('#preOpts button')) return;
      preAdvance();
    });
    /* after a miss/peek, a click anywhere else on the typed panel advances
       (clicks on controls keep their own behavior) */
    $('#typePanel').addEventListener('click', function (ev) {
      if (ev.target && ev.target.closest && ev.target.closest('button, input, .say-btn')) return;
      continueTyped();
    });
    $('#typeInput').addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        ev.stopPropagation();              /* this Enter is handled here — it must NOT bubble to the
                                              document handler, which would immediately advance the
                                              resolved answer (skipping the reveal / the wait) */
        if (sess && sess.typed !== 'idle') continueTyped();
        else checkType();
      }
    });
    $('#chTypeNext').addEventListener('click', continueChalTyped);
    $('#chTypePeek').addEventListener('click', function () { this.blur(); chPeekType(); });
    $('#chal-q-card').addEventListener('click', function (ev) {
      if (ev.target && ev.target.closest && ev.target.closest('button, input, .say-btn')) return;
      continueChalTyped();
    });
    $('#chTypeInput').addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        ev.stopPropagation();              /* same as above: do not double-advance via the document handler */
        if (challenge && challenge.waiting) continueChalTyped();
        else chCheckType();
      }
    });
    $('#grades').addEventListener('click', function (ev) {
      var b = ev.target.closest('.g');
      if (!b) return;
      ev.stopPropagation();                /* grade clicks must not bubble to the card flip toggle */
      if (typeof b.blur === 'function') b.blur();
      /* above: drop keyboard focus so a later Space flips the card instead of re-grading (stale focus) */
      grade(parseInt(b.dataset.q, 10));
    });
    $('#chalStart').addEventListener('click', function () { var box = $('#chalOffer'); if (box._key) startChallenge(box._key); });
    $('#chQuit').addEventListener('click', function () { challenge = null; show('scr-start'); renderStart(); refreshPills(); toast('Challenge aborted'); });
    $('#chdAgain').addEventListener('click', startSession);
    $('#chdHome').addEventListener('click', function () { show('scr-start'); renderStart(); refreshPills(); });

    $('#themeBtn').addEventListener('click', toggleTheme);
    $('#settingsBtn').addEventListener('click', openModal);
    $('#modalClose').addEventListener('click', closeModal);
    $('#modal').addEventListener('click', function (ev) { if (ev.target === this) closeModal(); });

    /* ---- conjugation hover card ---- */
    var suppressFlipUntil = 0;   /* long-press shows the card — swallow the follow-up click */
    if (CJ) {
      document.addEventListener('mouseover', function (ev) {
        var t = ev.target && ev.target.closest ? ev.target.closest('[data-conj]') : null;
        if (!t || !t.dataset.conj || !CJ.analyze(t.dataset.conj)) { hideConj(); return; }
        var x = (ev.clientX != null) ? ev.clientX : window.innerWidth / 2;
        var y = (ev.clientY != null) ? ev.clientY : window.innerHeight / 2;
        showConj(t.dataset.conj, x, y);
      });
      document.addEventListener('mousemove', function (ev) {
        if (conjKey && ev.clientX != null) positionConj(ev.clientX, ev.clientY);
      });
      document.addEventListener('mouseout', function (ev) {
        if (!ev.relatedTarget) hideConj();           /* pointer left the window */
      });
      /* touch fallback: long-press a verb to pin its table */
      var holdTimer = null;
      document.addEventListener('touchstart', function (ev) {
        var t = ev.target && ev.target.closest ? ev.target.closest('[data-conj]') : null;
        clearTimeout(holdTimer);
        if (!t || !t.dataset.conj) return;
        var touch = ev.touches && ev.touches[0];
        if (!touch) return;
        holdTimer = setTimeout(function () {
          conjTouch = Date.now();
          showConj(t.dataset.conj, touch.clientX, touch.clientY);
        }, 460);
      }, { passive: true });
      document.addEventListener('touchmove', function () { clearTimeout(holdTimer); }, { passive: true });
      document.addEventListener('touchend', function () {
        clearTimeout(holdTimer);
        if (conjTouch && Date.now() - conjTouch < 800) {
          hideConj();
          suppressFlipUntil = Date.now() + 700;      /* don't flip the card underneath */
        }
        conjTouch = 0;
      }, { passive: true });
    }
    if (window.NeuralTTS) {
      NeuralTTS.onStatus(function () { updateHdStatus(); });
      if (NeuralTTS.onAudio) NeuralTTS.onAudio(onHdAudio);   /* orb pulsing while playing */
    }
    $('#setNew').addEventListener('input', function () {
      settings.newPerDay = parseInt($('#setNew').value, 10);
      $('#setNewVal').textContent = settings.newPerDay + ' / day';
      saveSettings();
    });
    $('#setSound').addEventListener('change', function () { settings.sound = $('#setSound').checked; saveSettings(); });
    $('#ansSeg').addEventListener('click', function (ev) {
      var b = ev.target.closest('button');
      if (!b) return;
      settings.ans = b.dataset.ans;
      saveSettings(); renderStart();   /* re-render also updates the contextual how-to line */
    });
    $('#setPretest').addEventListener('change', function () { settings.pretest = $('#setPretest').checked; saveSettings(); });
    $('#setTts').addEventListener('change', function () {
      settings.tts = $('#setTts').checked; saveSettings();
      if (window.NeuralTTS) NeuralTTS.stop();
      try { window.speechSynthesis.cancel(); } catch (e) {}
      $('#voiceBox').hidden = !settings.tts;
      renderStart();          /* keeps the contextual how-to hint in sync */
    });
    $('#setAutoSpeak').addEventListener('change', function () {
      settings.autoSpeak = $('#setAutoSpeak').checked; saveSettings();
      renderStart();
    });
    $('#setVoice').addEventListener('change', function () {
      var val = $('#setVoice').value || '';
      if (window.NeuralTTS) NeuralTTS.stop();
      if (val.indexOf('hd:') === 0) {
        settings.hd = true;
        settings.hdVoice = val.slice(3);
      } else {
        settings.hd = false;
        settings.voiceURI = val.indexOf('sys:') === 0 ? val.slice(4) : '';
      }
      saveSettings();
      updateHdStatus();
      previewVoice();
    });
    $('#voicePrev').addEventListener('click', function () { previewVoice(); });
    $('#hdBenchBtn').addEventListener('click', function () { this.blur(); runBenchmark(); });
    $('#setRate').addEventListener('input', function () {
      settings.rate = parseInt($('#setRate').value, 10) / 100;
      $('#setRateVal').textContent = $('#setRate').value + '%';
      saveSettings();
    });
    $('#importBtn').addEventListener('click', doImport);
    $('#exportBtn').addEventListener('click', function () {
      var payload = makeBackupPayload();
      var blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = 'vocabes-backup-' + new Date().toISOString().slice(0, 10) + '.json';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
      $('#backupMsg').textContent = '✓ Backup downloaded';
    });
    $('#restoreInput').addEventListener('change', function (ev) {
      var file = ev.target && ev.target.files && ev.target.files[0];
      if (!file) return;
      var reader = new FileReader();
      reader.onload = function () {
        try {
          applyBackupData(JSON.parse(String(reader.result || '')));
          $('#backupMsg').textContent = '✓ Backup restored';
          toast('Backup restored');
        } catch (err) {
          $('#backupMsg').textContent = '⚠ ' + ((err && err.message) || err);
        }
        ev.target.value = '';
      };
      reader.readAsText(file);
    });
    $('#syncToken').addEventListener('input', readSyncInputs);
    $('#syncToken').addEventListener('change', readSyncInputs);
    $('#syncGistId').addEventListener('input', readSyncInputs);
    $('#syncGistId').addEventListener('change', readSyncInputs);
    $('#syncAuto').addEventListener('change', readSyncInputs);
    $('#syncNowBtn').addEventListener('click', function () { this.blur(); syncSmart(false); });
    $('#syncPushBtn').addEventListener('click', function () { this.blur(); syncPush(false); });
    $('#syncPullBtn').addEventListener('click', function () { this.blur(); syncPull(false); });
    $('#resetProgress').addEventListener('click', function () {
      if (!confirm('Reset all learning progress? Imported words stay.')) return;
      state.cards = {}; state.chalDone = {}; state.xp = 0; state.total = 0; state.correct = 0; state.streak = 0; state.best = 0;
      ENTS = null; saveState(); refreshPills(); renderStart();
      toast('Progress reset');
    });
    $('#resetAll').addEventListener('click', function () {
      if (!confirm('Delete EVERYTHING (progress + imported words)?')) return;
      try { localStorage.removeItem(LS_KEY + '.state'); } catch (e) {}
      state = C.defaultState(); ENTS = null;
      saveState(); refreshPills(); renderStart();
      toast('Fresh start');
    });

    /* rating keys: 1–4, plus the right-hand home row j k l ö (j=1 … ö=4) so
       grading never leaves the base row — works on any keyboard layout.
       The grade buttons show the home-row letters; the ö hint appears only
       once the layout is known to produce ö (German-family keyboard). */
    function showOeHint() {
      var b = document.getElementById('altOe');
      if (b) b.hidden = false;
    }
    try {
      if (navigator.keyboard && navigator.keyboard.getLayoutMap) {
        navigator.keyboard.getLayoutMap().then(function (m) {
          if (m.get('Semicolon') === 'ö') showOeHint();
        }, function () {});
      }
    } catch (e) {}
    function gradeKeyOf(ev) {
      if (ev.metaKey || ev.ctrlKey || ev.altKey) return -1;
      if (ev.key >= '1' && ev.key <= '4') return parseInt(ev.key, 10) - 1;
      var k = ev.key.toLowerCase();
      if (k === 'j') return 0;
      if (k === 'k') return 1;
      if (k === 'l') return 2;
      if (k === 'ö') { showOeHint(); return 3; }
      return -1;
    }

    document.addEventListener('keydown', function (ev) {
      if (!$('#modal').hidden) {
        if (ev.key === 'Escape') closeModal();
        return;
      }
      /* T toggles compact <-> full conjugation card while one is visible */
      if ((ev.key === 't' || ev.key === 'T') && !ev.metaKey && !ev.ctrlKey && !ev.altKey &&
          conjCard && conjCard.classList.contains('show')) {
        var tt = ev.target;
        var isTyping = tt && (tt.tagName === 'INPUT' || tt.tagName === 'TEXTAREA');
        if (!isTyping) { ev.preventDefault(); toggleConjMode(); return; }
      }
      /* S says the current Spanish word on demand — never while typing an answer */
      if ((ev.key === 's' || ev.key === 'S') && !ev.metaKey && !ev.ctrlKey && !ev.altKey) {
        var t = ev.target;
        var typing = t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || (t.closest && t.closest('input, textarea')));
        if (!typing) {
          var w = curEsWord();
          if (w) { ev.preventDefault(); speak(w); }
        }
      }
      var quiz = !$('#scr-quiz').hidden;
      var chal = !$('#scr-chal').hidden;
      if (quiz) {
        if (sess && sess.pre && !$('#pretestPanel').hidden) {
          if (sess.preWaiting) {
            /* answered: the feedback holds until the learner advances */
            if (ev.key === ' ' || ev.key === 'Enter') { ev.preventDefault(); preAdvance(); }
            return;
          }
          /* fresh pretest: 1–4 picks an option */
          var pk = gradeKeyOf(ev);
          if (pk >= 0 && !sess.preLocked) { ev.preventDefault(); preAnswer(pk); }
          return;
        }
        if (!$('#typePanel').hidden) {
          /* a typed round is on screen (type or mixed mode) */
          /* keydowns that started on the panel's own controls (input/Check/Peek) are
             handled there — the same Enter must not advance twice from here.
             .say-btn is exempt: after clicking 🔊, Space still advances. */
          var inTypeCtrl = ev.target && ev.target.closest && ev.target.closest('#typePanel button:not(.say-btn), #typePanel input:not(:disabled)');
          if (sess && sess.typed !== 'idle') {
            /* resolution on screen (correct or not): Space/Enter advances,
               V overrules a wrongly marked answer */
            if (!inTypeCtrl && (ev.key === ' ' || ev.key === 'Enter')) { ev.preventDefault(); continueTyped(); }
            else if (!inTypeCtrl && !ev.metaKey && !ev.ctrlKey && !ev.altKey && (ev.key === 'v' || ev.key === 'V')) { ev.preventDefault(); vetoType(); }
            else if (ev.key === 'Escape') { ev.preventDefault(); if (sess) endSession(); }
          } else if (ev.key === 'Enter' && !inTypeCtrl && !$('#typeInput').disabled) { ev.preventDefault(); checkType(); }
          else if (ev.key === 'Escape') { ev.preventDefault(); if (sess) endSession(); }
          return;
        }
        if (ev.key === ' ' || ev.key === 'Enter') {
          /* let focused grade buttons keep their native click */
          if (ev.target && ev.target.closest && ev.target.closest('.g')) return;
          ev.preventDefault(); flipCard();
        }
        else if (ev.key === 'Escape') { ev.preventDefault(); if (sess) endSession(); }
        else if ($('#flip').classList.contains('flipped')) {
          var gk = gradeKeyOf(ev);
          if (gk >= 0) { ev.preventDefault(); grade(gk); }
        }
      } else if (chal) {
        var cq = challenge ? challenge.qs[challenge.i] : null;
        var inChCtrl = ev.target && ev.target.closest && ev.target.closest('#chTypeWrap button:not(.say-btn), #chTypeWrap input:not(:disabled)');
        if (challenge && challenge.waiting) {
          /* typed resolution on screen: Space/Enter advances, V overrules */
          if (!inChCtrl && (ev.key === ' ' || ev.key === 'Enter')) { ev.preventDefault(); continueChalTyped(); }
          else if (!inChCtrl && !ev.metaKey && !ev.ctrlKey && !ev.altKey && (ev.key === 'v' || ev.key === 'V')) { ev.preventDefault(); vetoChal(); }
          else if (ev.key === 'Escape') { $('#chQuit').click(); }
        }
        else if (cq && !cq.typed) {
          var ck = gradeKeyOf(ev);
          if (ck >= 0) { ev.preventDefault(); chAnswer(ck); }
        }
        else if (cq && cq.typed && ev.key === 'Enter' && !inChCtrl && !$('#chTypeInput').disabled) { ev.preventDefault(); chCheckType(); }
        else if (ev.key === 'Escape') { $('#chQuit').click(); }
      }
    });

    var importedSync = importSyncFromHash();
    fillSyncUI();
    renderStart();
    refreshPills();
    if (importedSync) {
      toast('✓ GitHub sync settings copied');
      syncSmart(false).then(function () {
        var msg = ($('#syncMsg') && $('#syncMsg').textContent) || '';
        if (msg.indexOf('✓') === 0 || msg.indexOf('⚠') === 0) toast(msg);
      });
    } else if (syncCfg.auto && syncCfg.token && syncCfg.gistId) {
      syncSmart(true);
    }
    window.addEventListener('hashchange', function () {
      if (importSyncFromHash()) {
        fillSyncUI();
        toast('✓ GitHub sync settings copied');
        syncSmart(false).then(function () {
          var msg = ($('#syncMsg') && $('#syncMsg').textContent) || '';
          if (msg.indexOf('✓') === 0 || msg.indexOf('⚠') === 0) toast(msg);
        });
      }
    });
    window.addEventListener('pagehide', flushSaveState);
    window.addEventListener('beforeunload', flushSaveState);
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'hidden') {
        flushSaveState();
      } else if (document.visibilityState === 'visible' && syncCfg.auto && syncCfg.token && syncCfg.gistId) {
        syncSmart(true);
      }
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();