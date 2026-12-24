/* Espace coureur – Trail Bas Verdon : alerte SOS + position sur le parcours.
   La position GPS n'est envoyée au PC course QUE lorsqu'une alerte est déclenchée. */
(function () {
  'use strict';
  const $ = s => document.querySelector(s);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
  const LS = {
    get(k, d) { try { const v = localStorage.getItem('tbvc_' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { v == null ? localStorage.removeItem('tbvc_' + k) : localStorage.setItem('tbvc_' + k, JSON.stringify(v)); } catch {} }
  };
  const pad = n => String(n).padStart(2, '0');
  const hm = t => { const d = new Date(t); return pad(d.getHours()) + 'h' + pad(d.getMinutes()); };
  const kmTxt = k => (Math.round(k * 10) / 10).toLocaleString('fr-FR', {minimumFractionDigits: 1, maximumFractionDigits: 1});
  const mTxt = m => m < 1000 ? Math.round(m / 10) * 10 + ' m' : kmTxt(m / 1000) + ' km';
  let toastT;
  const toast = (t, ms = 3500) => { let el = $('.toast'); if (!el) { el = document.createElement('div'); el.className = 'toast'; el.setAttribute('role', 'status'); document.body.appendChild(el); } el.textContent = t; el.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => el.hidden = true, ms); };
  const main = $('#main');
  const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

  // ---------- date de naissance -> JJMMAAAA (même règle que l'appli PC)
  function normBirth(v) {
    if (v == null) return null; let s = String(v).trim(); if (!s) return null;
    if (/^\d{5}(\.\d+)?$/.test(s)) { const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(+s) * 864e5); return pad(d.getUTCDate()) + pad(d.getUTCMonth() + 1) + d.getUTCFullYear(); }
    let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/); if (m) return pad(+m[3]) + pad(+m[2]) + m[1];
    m = s.match(/^(\d{1,2})[-/. ](\d{1,2})[-/. ](\d{2,4})$/);
    if (!m && /^\d{8}$/.test(s)) m = [s, s.slice(0, 2), s.slice(2, 4), s.slice(4)];
    if (!m) return null;
    let [, d, mo, y] = m; y = +y; if (y < 100) y += y > (new Date().getFullYear() % 100) ? 1900 : 2000;
    if (+d < 1 || +d > 31 || +mo < 1 || +mo > 12 || y < 1900) return null;
    return pad(+d) + pad(+mo) + y;
  }

  // ---------- géométrie
  const R = 6371000, rad = x => x * Math.PI / 180;
  const dist = (a, b) => { const dl = rad(b[0] - a[0]), dn = rad(b[1] - a[1]); const h = Math.sin(dl / 2) ** 2 + Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(dn / 2) ** 2; return 2 * R * Math.asin(Math.sqrt(h)); };
  const TRK = {};
  function track(rid) {
    if (TRK[rid]) return TRK[rid];
    const p = (window.PCC_TRACKS || {})[rid]; if (!p || p.length < 2) return null;
    const cum = [0]; for (let i = 1; i < p.length; i++) cum.push(cum[i - 1] + dist(p[i - 1], p[i]));
    return (TRK[rid] = {pts: p, cum, total: cum[cum.length - 1]});
  }
  function project(rid, pos) {          // -> {km, off (m)} : point du tracé le plus proche
    const t = track(rid); if (!t) return null;
    const k = Math.cos(rad(pos[0])) * 111320, P = q => [q[1] * k, q[0] * 110540], me = P(pos);
    let best = {d: Infinity, m: 0};
    for (let i = 1; i < t.pts.length; i++) {
      const a = P(t.pts[i - 1]), b = P(t.pts[i]), dx = b[0] - a[0], dy = b[1] - a[1], L2 = dx * dx + dy * dy || 1;
      const f = Math.max(0, Math.min(1, ((me[0] - a[0]) * dx + (me[1] - a[1]) * dy) / L2)), ex = a[0] + f * dx - me[0], ey = a[1] + f * dy - me[1], d = Math.hypot(ex, ey);
      if (d < best.d) best = {d, m: t.cum[i - 1] + f * (t.cum[i] - t.cum[i - 1])};
    }
    const race = S.race, scale = race?.distance ? race.distance * 1000 / t.total : 1;
    return {km: best.m * scale / 1000, off: best.d};
  }
  function pointAtKm(rid, km) {
    const t = track(rid); if (!t) return null; const race = S.race;
    const d = Math.max(0, Math.min(1, km / (race?.distance || t.total / 1000))) * t.total;
    let lo = 0, hi = t.cum.length - 1; while (hi - lo > 1) { const m = (lo + hi) >> 1; if (t.cum[m] <= d) lo = m; else hi = m; }
    const f = (d - t.cum[lo]) / ((t.cum[hi] - t.cum[lo]) || 1), a = t.pts[lo], b = t.pts[hi];
    return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
  }

  // ---------- Firebase
  const cfg = window.PCC_FIREBASE || {};
  if (!window.firebase || !cfg.apiKey) { main.innerHTML = '<div class="card"><h2>Service indisponible</h2><p>Rechargez la page. En cas d\'urgence, appelez le <a href="tel:112"><b>112</b></a>.</p></div>'; return; }
  firebase.initializeApp(cfg);
  const fs = firebase.firestore();
  fs.enablePersistence({synchronizeTabs: true}).catch(() => {});
  const S = {uid: null, sess: LS.get('sess', null), race: null, cps: [], pois: [], ev: {}, pos: null, inc: null, incId: LS.get('inc', null), un: []};

  // ---------- écran de connexion
  function renderLogin(msg) {
    $('#outBtn').hidden = true; $('#who').textContent = 'Trail Bas Verdon · 14 mars 2027';
    main.innerHTML = `<div class="card"><h1>Bienvenue</h1><p>Le jour de la course, cet espace vous permet de <b>prévenir le PC course en cas de problème</b> et de voir <b>où vous êtes sur le parcours</b>.</p>
      <form id="fL" autocomplete="off"><label for="lB">Numéro de dossard</label><div class="pre"><span>TBV-</span><input id="lB" inputmode="numeric" pattern="[0-9]*" maxlength="5" required placeholder="125"></div>
      <label for="lD">Date de naissance</label><input id="lD" inputmode="numeric" maxlength="10" required placeholder="jj/mm/aaaa">
      <p class="err" id="lE">${esc(msg || '')}</p><button class="btn dark" type="submit">Accéder à mon espace</button></form>
      <p class="privacy">Votre position GPS n'est jamais suivie : elle n'est envoyée au PC course que si vous déclenchez une alerte.</p></div>
      <div class="card"><h2>Urgence vitale ?</h2><p>N'attendez pas : appelez le <b>112</b>, il fonctionne même sans votre opérateur.</p><a class="btn red" href="tel:112">📞 Appeler le 112</a></div>`;
    const d = $('#lD');
    d.addEventListener('input', () => { const v = d.value.replace(/\D/g, '').slice(0, 8); d.value = v.length > 4 ? v.slice(0, 2) + '/' + v.slice(2, 4) + '/' + v.slice(4) : v.length > 2 ? v.slice(0, 2) + '/' + v.slice(2) : v; });
    $('#fL').onsubmit = async e => {
      e.preventDefault();
      const lock = LS.get('lock', 0); if (Date.now() < lock) return $('#lE').textContent = `Trop d'essais. Réessayez dans ${Math.ceil((lock - Date.now()) / 1000)} s.`;
      const bib = $('#lB').value.replace(/\D/g, '').replace(/^0+/, ''), b = normBirth(d.value);
      if (!bib) return $('#lE').textContent = 'Indiquez votre numéro de dossard.';
      if (!b) return $('#lE').textContent = 'Date de naissance au format jj/mm/aaaa.';
      const btn = e.target.querySelector('button'); btn.disabled = true; btn.textContent = 'Vérification…'; $('#lE').textContent = '';
      try { await login('TBV-' + bib + '-' + b); }
      catch (er) {
        btn.disabled = false; btn.textContent = 'Accéder à mon espace';
        if (er === 'bad') { const n = LS.get('fails', 0) + 1; LS.set('fails', n); if (n >= 5) { LS.set('lock', Date.now() + 60000); LS.set('fails', 0); } $('#lE').textContent = 'Dossard ou date de naissance incorrects. Vérifiez votre dossard, ou adressez-vous au retrait des dossards.'; }
        else $('#lE').textContent = 'Connexion impossible (réseau ?). Réessayez dans un endroit qui capte.';
      }
    };
  }
  async function login(code) {
    await authReady;
    let snap; try { snap = await fs.doc('rcodes/' + code).get({source: 'server'}); } catch { throw 'net'; }
    if (!snap.exists) throw 'bad';
    const rc = snap.data();
    await fs.doc('raccess/' + S.uid).set({rcode: code, bib: rc.bib, at: Date.now()}).catch(() => { throw 'net'; });
    LS.set('fails', 0); S.sess = {code, rc}; LS.set('sess', S.sess);
    start();
  }

  // ---------- espace coureur
  function start() {
    const rc = S.sess.rc;
    $('#who').textContent = `Dossard ${rc.bib}${rc.prenom ? ' · ' + rc.prenom : ''}${rc.raceName ? ' · ' + rc.raceName : ''}`;
    $('#outBtn').hidden = false;
    main.innerHTML = `
      <div class="card status" id="stCard" hidden></div>
      <div class="card center" id="sosCard"><h2>Un problème ?</h2>
        <button id="sos" type="button" aria-label="Alerte : maintenir appuyé 2 secondes"><svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="46" pathLength="1000"/></svg><span class="big">SOS</span><span class="lbl">Maintenir 2 secondes</span></button>
        <p class="sm">Le PC course reçoit votre alerte <b>avec votre position GPS</b> et organise les secours.</p>
        <div class="row" id="callRow"></div>
        <p class="privacy">Sans alerte, votre position reste sur votre téléphone : elle n'est ni suivie ni envoyée.</p></div>
      <div class="card" id="whereCard"><h2>Où suis-je sur le parcours ?</h2>
        <button class="btn" id="whereBtn" type="button">📍 Me situer</button><div id="whereOut"></div><div id="map" hidden></div></div>
      <div class="card" id="raceCard"><h2>Mon épreuve</h2><div id="raceInfo" class="sm muted">Chargement…</div></div>`;
    drawCalls();
    wireSos();
    $('#whereBtn').onclick = toggleWhere;
    subscribe();
    if (S.incId) watchInc(S.incId);
  }
  function drawCalls() {
    const tel = (S.ev.pcPhone || '').replace(/[^\d+]/g, '');
    $('#callRow').innerHTML = (tel ? `<a class="btn ghost" href="tel:${esc(tel)}">📞 PC course</a>` : '') + `<a class="btn ghost" href="tel:112">🆘 112</a>`;
  }
  function subscribe() {
    S.un.forEach(u => u()); S.un = [];
    const rid = S.sess.rc.race;
    S.un.push(fs.doc('cfg/event').onSnapshot(s => { S.ev = s.exists ? s.data() : {}; drawCalls(); drawStatus(); }, () => {}));
    S.un.push(fs.collection('races').onSnapshot(q => { q.forEach(d => { if (d.id === rid) S.race = {id: d.id, ...d.data()}; }); drawRace(); }, () => {}));
    S.un.push(fs.collection('cps').where('race', '==', rid).onSnapshot(q => { S.cps = q.docs.map(d => ({id: d.id, ...d.data()})).sort((a, b) => (a.km || 0) - (b.km || 0)); drawRace(); drawWhere(); }, () => {}));
    S.un.push(fs.collection('pois').where('cat', 'in', ['secours', 'acces', 'eau', 'wc', 'ravito', 'pc']).onSnapshot(q => { S.pois = q.docs.map(d => ({id: d.id, ...d.data()})); drawWhere(); }, () => {}));
  }
  function hhmmPlus(start, min) {   // heure enregistrée « 13:30 », ou minutes après le départ
    if (/^\d{1,2}:\d{2}/.test(String(min))) return String(min).slice(0, 5).replace(':', 'h');
    const [h, m] = String(start || '0:0').split(':').map(Number); const t = h * 60 + m + (+min || 0); return pad(Math.floor(t / 60) % 24) + 'h' + pad(t % 60);
  }
  function drawRace() {
    const r = S.race, el = $('#raceInfo'); if (!el) return;
    if (!r) { el.textContent = 'Les informations de votre épreuve seront disponibles prochainement.'; return; }
    if (S.sess.rc.raceName !== r.name) { S.sess.rc.raceName = r.name; LS.set('sess', S.sess); $('#who').textContent = `Dossard ${S.sess.rc.bib}${S.sess.rc.prenom ? ' · ' + S.sess.rc.prenom : ''} · ${r.name}`; }
    const rav = S.cps.filter(c => c.type !== 'depart' && c.type !== 'arrivee');
    el.classList.remove('muted');
    el.innerHTML = `<p><b>${esc(r.name)}</b> · ${esc(r.distance ?? '')} km · ${esc(r.dplus ?? '')} m D+</p>
      <p>Départ ${esc(String(r.start || '').replace(':', 'h'))}${r.limit || r.dur ? ` · arrivée au plus tard <b>${hhmmPlus(r.start, r.limit || r.dur)}</b>` : ''}</p>
      ${rav.length ? `<ul style="padding-left:18px;margin:6px 0">${rav.map(c => `<li>${esc(c.name)} · km ${kmTxt(c.km || 0)}${c.cutoff ? ` · <b>barrière ${hhmmPlus(r.start, c.cutoff)}</b>` : ''}</li>`).join('')}</ul>` : ''}`;
  }

  // ---------- bouton SOS : appui long 2 s, ou appui simple + confirmation
  function wireSos() {
    const b = $('#sos'), c = b.querySelector('circle'); let t0 = 0, raf = 0, fired = false;
    const stop = () => { cancelAnimationFrame(raf); t0 = 0; b.classList.remove('press'); c.style.strokeDasharray = '0 1000'; };
    const tick = () => { const p = Math.min(1, (Date.now() - t0) / 2000); c.style.strokeDasharray = `${p * 1000} 1000`; if (p >= 1) { fired = true; stop(); if (navigator.vibrate) navigator.vibrate(200); sendSOS(); return; } raf = requestAnimationFrame(tick); };
    b.addEventListener('pointerdown', e => { if (activeInc()) return; e.preventDefault(); fired = false; t0 = Date.now(); b.classList.add('press'); try { b.setPointerCapture(e.pointerId); } catch {} raf = requestAnimationFrame(tick); });
    ['pointerup', 'pointercancel', 'pointerleave'].forEach(ev => b.addEventListener(ev, () => { if (t0) stop(); }));
    b.addEventListener('contextmenu', e => e.preventDefault());
    b.addEventListener('click', () => { if (fired) { fired = false; return; } if (activeInc()) return toast('Une alerte est déjà en cours.'); confirmSOS(); });
  }
  function confirmSOS() {
    $('#stCard').hidden = false; $('#stCard').className = 'card status';
    $('#stCard').innerHTML = `<h2>Envoyer une alerte au PC course ?</h2><p class="sm">Votre position GPS sera envoyée avec l'alerte.</p>
      <button class="btn red" id="cfY" type="button">🚨 Oui, envoyer l'alerte</button><button class="btn ghost" id="cfN" type="button">Non, annuler</button>`;
    $('#cfY').onclick = sendSOS; $('#cfN').onclick = () => { $('#stCard').hidden = true; };
    $('#stCard').scrollIntoView({behavior: 'smooth', block: 'start'});
  }
  const activeInc = () => S.incId && S.inc !== 'gone' && !(S.inc && (S.inc.cancelled || S.inc.state === 'resolu'));

  function getPos(timeout = 10000) {
    return new Promise(res => { if (!navigator.geolocation) return res(null);
      navigator.geolocation.getCurrentPosition(p => res({lat: p.coords.latitude, lon: p.coords.longitude, acc: Math.round(p.coords.accuracy), at: Date.now()}), () => res(null), {enableHighAccuracy: true, timeout, maximumAge: 30000}); });
  }
  function placeTxt(pos) {
    if (!pos) return 'Position GPS en cours d\'obtention';
    const pr = project(S.sess.rc.race, [pos.lat, pos.lon]);
    return `GPS ${pos.lat.toFixed(5)}, ${pos.lon.toFixed(5)} (±${pos.acc} m)` + (pr ? ` · km ≈ ${kmTxt(pr.km)}${pr.off > 150 ? ` · à ${mTxt(pr.off)} du tracé` : ''}` : '');
  }
  let posWatch = null, lastSent = null, ackTimer = null;
  async function sendSOS() {
    if (activeInc()) return;
    if (!S.uid) await Promise.race([authReady, new Promise(r => setTimeout(r, 4000))]);
    const rc = S.sess.rc, id = 'sos_' + rc.bib + '_' + Date.now();
    const pos = S.pos && Date.now() - S.pos.at < 120000 ? S.pos : null;
    const data = {type: 'SOS coureur', prio: 'urgente', bib: String(rc.bib), lieu: placeTxt(pos), desc: 'Alerte déclenchée depuis l\'espace coureur.', state: 'ouvert', assignee: '', ts: Date.now(),
      by: S.uid, byLabel: 'Coureur ' + rc.bib + ' (espace coureur)', role: 'coureur', updates: [], lat: pos?.lat ?? null, lon: pos?.lon ?? null, acc: pos?.acc ?? null, posAt: pos?.at ?? null,
      src: 'coureur', ruid: S.uid, cancelled: false};
    S.incId = id; LS.set('inc', id); S.inc = {...data, _local: true}; S.sentAt = Date.now(); S.serverOk = false; S.slow = false;
    drawStatus(); $('#stCard').scrollIntoView({behavior: 'smooth', block: 'start'});
    fs.doc('incidents/' + id).set(data).then(() => { S.serverOk = true; drawStatus(); }).catch(() => { S.failed = true; drawStatus(); });
    clearTimeout(ackTimer); ackTimer = setTimeout(() => { if (!S.serverOk) { S.slow = true; drawStatus(); } }, 12000);
    watchInc(id); startPosWatch();
    const p = await getPos(15000); if (p) pushPos(p, true);
  }
  function pushPos(p, force) {
    S.pos = p; if (!activeInc() || !S.incId) return;
    if (!force && lastSent && Date.now() - lastSent.at < 30000 && dist([lastSent.lat, lastSent.lon], [p.lat, p.lon]) < 25) return;
    lastSent = p;
    fs.doc('incidents/' + S.incId).update({lat: p.lat, lon: p.lon, acc: p.acc, posAt: p.at, lieu: placeTxt(p)}).catch(() => {});
    if (S.inc) Object.assign(S.inc, {lat: p.lat, lon: p.lon, acc: p.acc, posAt: p.at});
    drawStatus(); drawWhere();
  }
  function startPosWatch() {
    if (posWatch != null || !navigator.geolocation) return;
    posWatch = navigator.geolocation.watchPosition(p => pushPos({lat: p.coords.latitude, lon: p.coords.longitude, acc: Math.round(p.coords.accuracy), at: Date.now()}), () => {}, {enableHighAccuracy: true, maximumAge: 15000});
  }
  function stopPosWatch() { if (posWatch != null && !whereOn) { navigator.geolocation.clearWatch(posWatch); posWatch = null; } }
  let unInc = null;
  function watchInc(id) {
    unInc && unInc();
    unInc = fs.doc('incidents/' + id).onSnapshot({includeMetadataChanges: true}, s => {
      if (!s.exists) { if (!s.metadata.fromCache) { S.inc = 'gone'; drawStatus(); } return; }
      S.inc = s.data(); if (!s.metadata.hasPendingWrites && !s.metadata.fromCache) S.serverOk = true;
      if (S.inc.cancelled || S.inc.state === 'resolu') stopPosWatch(); else startPosWatch();
      drawStatus();
    }, () => { setTimeout(() => { if (S.incId === id) watchInc(id); }, 5000); });
  }
  const KINDS = [['Blessure', '🩹'], ['Malaise', '😵'], ['Perdu / hors parcours', '🧭'], ['Épuisement, je ne peux plus continuer', '🥵'], ['Autre coureur en difficulté', '🧍'], ['Autre', '❓']];
  function smsHref(pos) {
    const tel = (S.ev.pcPhone || '').replace(/[^\d+]/g, ''); if (!tel) return '';
    const rc = S.sess.rc, p = pos || S.pos;
    const body = `SOS Trail Bas Verdon - dossard ${rc.bib}${rc.prenom ? ' (' + rc.prenom + ')' : ''}${S.inc?.kind ? ' - ' + S.inc.kind : ''}` + (p ? ` - position ${p.lat.toFixed(5)},${p.lon.toFixed(5)} (±${p.acc} m) https://maps.google.com/?q=${p.lat.toFixed(5)},${p.lon.toFixed(5)}` : ' - position inconnue');
    return `sms:${tel}${isIOS ? '&' : '?'}body=${encodeURIComponent(body)}`;
  }
  function helpEstimate() {
    const p = S.pos || (S.inc?.lat != null ? {lat: S.inc.lat, lon: S.inc.lon} : null); if (!p) return null;
    const me = [p.lat, p.lon], cand = [];
    for (const x of S.pois) if (['secours', 'acces'].includes(x.cat) && x.lat != null) cand.push({name: x.name, at: [x.lat, x.lon]});
    for (const c of S.cps) { const q = pointAtKm(S.sess.rc.race, c.km || 0); if (q) cand.push({name: c.name, at: q}); }
    if (!cand.length) return null;
    const best = cand.map(c => ({...c, d: dist(me, c.at)})).sort((a, b) => a.d - b.d)[0];
    return {...best, min: Math.round(5 + best.d * 1.3 / 1000 / 5 * 60)};   // 5 km/h à pied sur sentier + 5 min de départ
  }
  function drawStatus() {
    const el = $('#stCard'); if (!el) return;
    const i = S.inc; if ($('#sosCard')) $('#sosCard').hidden = !!activeInc();
    if (!S.incId || !i) { if (!el.querySelector('#cfY')) el.hidden = true; return; }
    if (i === 'gone') { el.hidden = false; el.className = 'card status ok'; el.innerHTML = `<h2>Alerte close</h2><p>Le PC course a clôturé votre alerte.</p><button class="btn ghost" id="stX" type="button">Fermer</button>`; $('#stX').onclick = closeInc; return; }
    el.hidden = false;
    const done = i.cancelled || i.state === 'resolu', taken = i.state === 'encours' || !!i.assignee || !!i.eta || !!i.msgCoureur;
    if (done) {
      el.className = 'card status ok';
      el.innerHTML = `<h2>${i.cancelled ? 'Alerte annulée' : 'Alerte terminée'}</h2><p>${i.cancelled ? 'Le PC course est informé que tout va bien.' : 'Le PC course a clôturé votre alerte.'}</p>${i.msgCoureur ? `<p><b>Message du PC :</b> ${esc(i.msgCoureur)}</p>` : ''}<button class="btn ghost" id="stX" type="button">Fermer</button>`;
      $('#stX').onclick = closeInc; return;
    }
    el.className = 'card status' + (taken ? ' warn' : '');
    const eta = i.eta ? Math.max(0, Math.round((i.eta - Date.now()) / 60000)) : null, est = !i.eta ? helpEstimate() : null;
    const sms = smsHref();
    el.innerHTML = `<h2>🚨 Alerte en cours</h2>
      <ul class="steps">
        <li class="done">Alerte déclenchée à ${hm(i.ts)}</li>
        <li class="${S.serverOk ? 'done' : 'now'}">${S.serverOk ? 'Reçue par le PC course' : S.slow || S.failed || !navigator.onLine ? '<b>Pas encore reçue : réseau faible.</b> Elle partira dès que le téléphone capte. <b>Si c\'est urgent : envoyez le SMS ci-dessous ou appelez le 112.</b>' : 'Envoi au PC course…'}</li>
        <li class="${i.lat != null ? 'done' : 'now'}">${i.lat != null ? (S.serverOk ? `Position envoyée (±${i.acc ?? '?'} m, ${hm(i.posAt || i.ts)})` : `Position prête (±${i.acc ?? '?'} m) : elle partira avec l'alerte`) : 'Recherche de la position GPS…'}</li>
        <li class="${taken ? 'done' : ''}">${taken ? 'Prise en charge par le PC course' + (i.assignee ? ' · ' + esc(i.assignee) : '') : 'En attente de prise en charge'}</li>
      </ul>
      ${i.eta ? `<p class="eta">🚑 Secours en route · arrivée vers ${hm(i.eta)}${eta != null ? ` (dans ~${eta} min)` : ''}</p>` : est ? `<p class="sm"><b>Estimation indicative :</b> environ ${est.min} min si une équipe part de « ${esc(est.name)} » (à ${mTxt(est.d)}). Le PC vous confirmera le délai.</p>` : ''}
      ${i.msgCoureur ? `<p><b>Message du PC :</b> ${esc(i.msgCoureur)}</p>` : ''}
      <p class="sm"><b>Restez où vous êtes</b> si vous le pouvez, couvrez-vous (couverture de survie) et gardez votre téléphone allumé.</p>
      ${i.kind ? `<p class="sm">Motif envoyé : <b>${esc(i.kind)}</b></p>` : `<p class="sm" style="margin-top:10px"><b>Que se passe-t-il ?</b> (facultatif, aide les secours)</p><div class="kinds">${KINDS.map(([k, e]) => `<button type="button" data-k="${esc(k)}">${e} ${esc(k)}</button>`).join('')}</div>`}
      <div class="row">${sms ? `<a class="btn${S.serverOk ? ' ghost' : ' red'}" href="${esc(sms)}">✉️ SMS au PC</a>` : ''}<a class="btn ghost" href="tel:112">🆘 112</a></div>
      ${(S.ev.pcPhone || '') ? `<a class="btn ghost" href="tel:${esc(String(S.ev.pcPhone).replace(/[^\d+]/g, ''))}">📞 Appeler le PC course</a>` : ''}
      <button class="btn ghost" id="stCancel" type="button" style="margin-top:16px">Tout va bien : annuler l'alerte</button>`;
    el.querySelectorAll('[data-k]').forEach(b => b.onclick = () => {
      const k = b.dataset.k; S.inc.kind = k; drawStatus();
      fs.doc('incidents/' + S.incId).update({kind: k, type: 'SOS coureur — ' + k}).catch(() => {});
    });
    $('#stCancel').onclick = () => {
      if (!confirm('Annuler l\'alerte ? Le PC course sera prévenu que tout va bien.')) return;
      S.inc.cancelled = true; drawStatus();
      fs.doc('incidents/' + S.incId).update({cancelled: true, cancelAt: Date.now(), type: 'SOS coureur — annulé par le coureur'}).catch(() => {});
      stopPosWatch();
    };
  }
  function closeInc() { unInc && unInc(); unInc = null; S.incId = null; S.inc = null; LS.set('inc', null); stopPosWatch(); $('#stCard').hidden = true; }
  setInterval(() => { if (activeInc() && S.inc?.eta) drawStatus(); }, 30000);

  // ---------- où suis-je ?
  let whereOn = false, whereWatch = null, map = null, meMk = null, meAcc = null, layers = null;
  function toggleWhere() {
    if (whereOn) { whereOn = false; if (whereWatch != null) navigator.geolocation.clearWatch(whereWatch); whereWatch = null; $('#whereBtn').textContent = '📍 Me situer'; return; }
    if (!navigator.geolocation) return toast('La géolocalisation n\'est pas disponible sur ce téléphone.');
    whereOn = true; $('#whereBtn').textContent = '⏹ Arrêter la localisation';
    $('#whereOut').innerHTML = '<p class="sm muted">Recherche de votre position… (activez la localisation si le téléphone le demande)</p>';
    $('#map').hidden = false; initMap();
    whereWatch = navigator.geolocation.watchPosition(p => { const pos = {lat: p.coords.latitude, lon: p.coords.longitude, acc: Math.round(p.coords.accuracy), at: Date.now()}; if (activeInc()) pushPos(pos); else S.pos = pos; drawWhere(true); },
      er => { $('#whereOut').innerHTML = `<p class="err">${er.code === 1 ? 'Localisation refusée : autorisez-la dans les réglages du navigateur.' : 'Position introuvable pour le moment. Réessayez à découvert.'}</p>`; },
      {enableHighAccuracy: true, maximumAge: 10000, timeout: 30000});
  }
  const CAT = {secours: ['➕', '#d0312d'], acces: ['🚑', '#b3261e'], eau: ['💧', '#168C94'], wc: ['🚻', '#5a6b63'], ravito: ['🥤', '#e07b00'], pc: ['📡', '#12261d']};
  function initMap() {
    if (map || !window.L) return;
    map = L.map('map', {zoomControl: true}).setView([43.742, 5.905], 13);
    const wm = l => `https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=${l}&STYLE=normal&TILEMATRIXSET=PM&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}&FORMAT=image/png`;
    const plan = L.tileLayer(wm('GEOGRAPHICALGRIDSYSTEMS.PLANIGNV2'), {maxZoom: 18, attribution: '© IGN'}).addTo(map);
    const topo = L.tileLayer('https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', {maxZoom: 17, subdomains: 'abc', attribution: '© OpenTopoMap, © OpenStreetMap'});
    let ok = 0, ko = 0; plan.on('tileload', () => ok++); plan.on('tileerror', () => { if (++ko === 6 && !ok) { map.removeLayer(plan); topo.addTo(map); } });
    L.control.layers({'Plan IGN': plan, 'Topo': topo}, null, {position: 'topright'}).addTo(map);
    layers = L.layerGroup().addTo(map);
    const t = track(S.sess.rc.race); if (t) { L.polyline(t.pts, {color: '#174D3A', weight: 5, opacity: .85}).addTo(map); map.fitBounds(L.latLngBounds(t.pts).pad(0.05)); }
    drawWhere();
  }
  function drawWhere(follow) {
    if (layers) {
      layers.clearLayers();
      const ico = (e, c) => L.divIcon({className: 'poiIco', html: `<span style="background:${c}">${e}</span>`, iconSize: [28, 28], iconAnchor: [14, 14]});
      for (const c of S.cps) { const q = pointAtKm(S.sess.rc.race, c.km || 0); if (!q) continue; const e = c.type === 'arrivee' ? '🏁' : c.type === 'depart' ? '🚩' : '🥤'; L.marker(q, {icon: ico(e, '#e07b00')}).bindTooltip(`${esc(c.name)} · km ${kmTxt(c.km || 0)}`).addTo(layers); }
      for (const x of S.pois) { if (x.lat == null) continue; const [e, col] = CAT[x.cat] || ['📍', '#555']; L.marker([x.lat, x.lon], {icon: ico(e, col)}).bindTooltip(esc(x.name)).addTo(layers); }
    }
    const p = S.pos; if (!whereOn || !p) return;
    if (map) {
      const ll = [p.lat, p.lon];
      if (!meMk) { meMk = L.marker(ll, {icon: L.divIcon({className: '', html: '<div class="me-dot"></div>', iconSize: [18, 18], iconAnchor: [9, 9]}), zIndexOffset: 1000}).addTo(map); meAcc = L.circle(ll, {radius: p.acc, color: '#2563c9', weight: 1, fillOpacity: .12}).addTo(map); if (follow) map.setView(ll, 15); }
      else { meMk.setLatLng(ll); meAcc.setLatLng(ll).setRadius(p.acc); }
    }
    const pr = project(S.sess.rc.race, [p.lat, p.lon]), r = S.race, total = r?.distance || (track(S.sess.rc.race)?.total || 0) / 1000;
    if (!pr) { $('#whereOut').innerHTML = `<p>Position : ${p.lat.toFixed(5)}, ${p.lon.toFixed(5)} (±${p.acc} m)</p>`; return; }
    const next = S.cps.filter(c => c.type !== 'depart' && (c.km || 0) > pr.km + 0.05)[0];
    $('#whereOut').innerHTML = `${pr.off > 150 ? `<p class="err">⚠️ Vous semblez hors parcours : à ${mTxt(pr.off)} du tracé. Revenez au dernier balisage vu.</p>` : ''}
      <div class="kpi"><div><b>km ${kmTxt(pr.km)}</b><span>sur ${kmTxt(total)} km</span></div><div><b>${kmTxt(Math.max(0, total - pr.km))} km</b><span>avant l'arrivée</span></div>
      ${next ? `<div style="grid-column:1/-1"><b>${esc(next.name)} dans ${kmTxt(next.km - pr.km)} km</b><span>prochain point${next.cutoff && r ? ` · barrière ${hhmmPlus(r.start, next.cutoff)}` : ''}</span></div>` : ''}</div>
      <p class="sm muted" style="margin-top:6px">Précision GPS ±${p.acc} m · distances estimées le long du tracé. Cette position n'est pas envoyée au PC${activeInc() ? ' (sauf pendant votre alerte)' : ''}.</p>`;
  }

  // ---------- déconnexion
  $('#outBtn').onclick = async () => {
    if (activeInc()) return toast('Une alerte est en cours : annulez-la ou attendez sa clôture avant de quitter.');
    if (!confirm('Quitter l\'espace coureur sur ce téléphone ?')) return;
    S.un.forEach(u => u()); S.un = []; try { await fs.doc('raccess/' + S.uid).delete(); } catch {}
    S.sess = null; LS.set('sess', null); closeInc(); renderLogin();
  };

  // ---------- démarrage : session anonyme Firebase
  let authOk; const authReady = new Promise(r => authOk = r);
  firebase.auth().onAuthStateChanged(async u => {
    if (!u) { try { await firebase.auth().signInAnonymously(); } catch { if (!S.sess) renderLogin('Connexion impossible : vérifiez le réseau.'); } return; }
    S.uid = u.uid; authOk();
    if (S.sess) {   // session gardée : réécrit l'accès si le téléphone a changé d'identifiant
      fs.doc('raccess/' + S.uid).set({rcode: S.sess.code, bib: S.sess.rc.bib, at: Date.now()}).catch(() => {});
      if (!$('#sos')) start();
    } else renderLogin();
  });
  if (S.sess) start();   // hors ligne : l'espace s'ouvre tout de suite avec la session gardée
  setTimeout(() => { if (!S.uid && !S.sess && main.textContent.includes('Chargement')) renderLogin('Connexion lente… vous pouvez réessayer.'); }, 8000);
})();
