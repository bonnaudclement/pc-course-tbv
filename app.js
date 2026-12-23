{
'use strict';
/* =========================================================
   PC COURSE — Trail Bas Verdon
   Données : base partagée de l'artefact (db) + file d'attente locale
   (outbox) pour ne jamais perdre un pointage hors connexion.
   ========================================================= */

// ---------- utilitaires
const $ = s => document.querySelector(s);
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const pad = n => String(n).padStart(2, '0');
const hms = ms => { if (ms == null || isNaN(ms)) return '—'; const d = new Date(ms); return pad(d.getHours())+':'+pad(d.getMinutes())+':'+pad(d.getSeconds()); };
const hm = ms => { if (ms == null || isNaN(ms)) return '—'; const d = new Date(ms); return pad(d.getHours())+':'+pad(d.getMinutes()); };
const dur = ms => { if (ms == null || isNaN(ms)) return '—'; const neg = ms < 0; ms = Math.abs(ms); const s = Math.floor(ms/1000); return (neg?'-':'')+Math.floor(s/3600)+':'+pad(Math.floor(s/60)%60)+':'+pad(s%60); };
const durS = ms => { if (ms == null || isNaN(ms)) return '—'; const m = Math.round(Math.abs(ms)/60000); return m < 60 ? m+' min' : Math.floor(m/60)+' h '+pad(m%60); };
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36)+Math.random().toString(36).slice(2)).replace(/[^a-zA-Z0-9-]/g,'');
const todayStr = () => { const d = new Date(); return d.getFullYear()+'-'+pad(d.getMonth()+1)+'-'+pad(d.getDate()); };
const atTime = (date, t) => { if (!date || !t) return null; const [y,m,d] = date.split('-').map(Number); const [h,mi,s] = String(t).split(':').map(Number); if (isNaN(h)) return null; return new Date(y, m-1, d, h, mi||0, s||0).getTime(); };
const norm = s => String(s ?? '').replace(/œ/gi,'oe').replace(/æ/gi,'ae').normalize('NFD').replace(/[̀-ͯ]/g,'').toLowerCase().trim();
const safeId = s => String(s ?? '').trim().replace(/[^a-zA-Z0-9_\-.~:@+]/g, '-').replace(/^\.+$/, 'x').slice(0, 60);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej({code:'timeout'}), ms))]);
const H = window.PCC_BACKEND || null;   // version hébergée (Netlify + Firebase)
const LS = {
  get(k, d) { try { const v = localStorage.getItem('pcc_'+k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('pcc_'+k, JSON.stringify(v)); } catch {} }
};
const opts = (arr, sel) => arr.map(([v,l]) => `<option value="${esc(v)}"${String(v)===String(sel??'')?' selected':''}>${esc(l)}</option>`).join('');
let toastT;
const setH = (el, html) => { if (el && el._h !== html) { el.innerHTML = html; el._h = html; } };
Object.defineProperty(HTMLElement.prototype, 'h', {configurable: true, set(v) { setH(this, v); }});
function toast(t, ms = 2800) { const el = $('#toast'); el.textContent = t; el.classList.add('on'); clearTimeout(toastT); toastT = setTimeout(() => el.classList.remove('on'), ms); }

// libellés
const ROLES = {admin:'Administrateur', direction:'Direction de course', pc:'PC Course', securite:'Responsable sécurité', ravito:'Responsable ravitaillement'};
const ST = {inscrit:'Inscrit', course:'En course', arrive:'Arrivé', abandon:'Abandon', dq:'Disqualifié', hd:'Hors délai', dns:'Non partant'};
const MOTIFS = ['Blessure','Fatigue','Problème médical','Problème matériel','Dépassement horaire','Abandon volontaire','Autre'];
const PRISE = ['Retour à pied','Navette organisation','Véhicule 4x4','Secouristes','Ambulance / évacuation','Proche / accompagnant','Autre'];
const CPTYPES = [['depart','Départ'],['ravito','Ravitaillement'],['passage','Point de passage'],['controle','Contrôle obligatoire'],['arrivee','Arrivée']];
const INCTYPES = ['Coureur en difficulté','Blessure','Malaise','Coureur égaré','Balisage / matériel','Sécurité routière','Météo','Autre'];
const DEST = [['tous','Tous'],['direction','Direction de course'],['pc','PC Course'],['securite','Responsable sécurité'],['ravito','Ravitaillements'],['signaleurs','Signaleurs'],['secouristes','Secouristes']];

// droits par profil
const PERM = {
  direction: 'dash carte pointage coureurs suivi postes decisions securite classements config dq hd validate abandon edit import export msg incident start users poi',
  pc:        'dash carte pointage coureurs suivi postes decisions securite classements abandon edit import export msg incident start poi',
  securite:  'dash carte coureurs suivi postes decisions securite classements abandon msg incident export',
  ravito:    'pointage abandon msg incident'
};
for (const k in PERM) PERM[k] = new Set(PERM[k].split(' '));

// ---------- état
const COLS = ['cfg','races','cps','runners','passages','incidents','messages','decisions','audit','acks','roles','requests','team','pois','traces'];
const S = { col:{}, ready:{} };
COLS.forEach(c => S.col[c] = new Map());
let mode = 'pending';           // pending | db | local
let db = null, userCap = null, dl = null;
const me = { id:null, owner:false, name:'' };
let viewAs = LS.get('viewAs', null);
let syncErr = null, slow = false, bulkMsg = '';
let outbox = LS.get('outbox', []);
let rejected = LS.get('rejected', []);
let C = null;                   // données calculées

// cache local (fonctionnement dégradé)
(function loadCache() {
  const c = LS.get('cache', null);
  if (c) for (const k of COLS) if (c[k]) S.col[k] = new Map(c[k]);
})();
let cacheT;
function saveCache() {
  clearTimeout(cacheT);
  cacheT = setTimeout(() => {
    const o = {}; for (const k of COLS) o[k] = [...S.col[k]];
    LS.set(mode === 'local' ? 'local' : 'cache', o);
  }, 1500);
}

// ---------- vue fusionnée : base + écritures en attente
function merge(a, b) {
  const o = {...a};
  for (const k in b) { const v = b[k]; o[k] = (v && typeof v === 'object' && !Array.isArray(v) && o[k] && typeof o[k] === 'object') ? merge(o[k], v) : v; }
  return o;
}
function view(name) {
  const base = S.col[name];
  const pend = outbox.filter(o => o.path.startsWith(name+'/'));
  if (!pend.length) return base;
  const m = new Map(base);
  for (const o of pend) {
    const id = o.path.slice(name.length+1);
    if (o.op === 'delete') m.delete(id);
    else if (o.op === 'set') m.set(id, {...o.data, _pending:true});
    else m.set(id, {...merge(m.get(id) || {}, o.data), _pending:true});
  }
  return m;
}

// ---------- écritures : outbox persistante + envoi séquentiel
function write(op, path, data) {
  if (op === 'set' && path.startsWith('team/')) outbox = outbox.filter((o, i) => !(o.path === path && o.op === 'set' && !(flushing && i === 0)));
  outbox.push({k:uid(), op, path, data, t:Date.now()});
  LS.set('outbox', outbox);
  dirty(); flush();
}
function applyLocal(o) {
  const [c, id] = o.path.split('/');
  const m = S.col[c]; if (!m) return;
  if (o.op === 'delete') m.delete(id);
  else if (o.op === 'set') m.set(id, o.data);
  else m.set(id, merge(m.get(id) || {}, o.data));
}
function applyDb(o) {
  const ref = db.doc(o.path);
  if (o.op === 'set') return ref.set(o.data);
  if (o.op === 'update') return ref.update(o.data);
  return ref.delete();
}
let flushing = false;
async function flush() {
  if (flushing || mode === 'pending' || (H && !H.role())) return;
  flushing = true;
  try {
    while (outbox.length) {
      const o = outbox[0];
      if (mode === 'local') { applyLocal(o); outbox.shift(); saveCache(); continue; }
      try {
        await withTimeout(applyDb(o), 12000);
        applyLocal(o);                     // reflet immédiat en attendant le snapshot
        outbox.shift(); syncErr = null;
      } catch (e) {
        const code = e && e.code;
        if (code === 'invalid_argument' && o.op === 'update') {
          // document absent : on le crée à partir de la vue locale
          const [c, id] = o.path.split('/');
          o.op = 'set'; o.data = {...merge(S.col[c].get(id) || {}, o.data)}; continue;
        }
        if (code === 'invalid_argument' || code === 'quota_exceeded' || code === 'revoked') {
          rejected.push({...o, code}); LS.set('rejected', rejected.slice(-50));
          outbox.shift(); toast('Écriture refusée par la base ('+code+'). Voir Préparation › Exports & sauvegarde.');
          continue;
        }
        syncErr = code || 'réseau';
        break;
      }
      LS.set('outbox', outbox);
    }
  } finally {
    LS.set('outbox', outbox); flushing = false; setSync(); dirty();
  }
}
setInterval(() => { if (outbox.length) flush(); }, 7000);
addEventListener('online', () => { flush(); setSync(); });
addEventListener('offline', setSync);

// envoi en masse (import, démo, restauration) avec limitation de débit
async function bulk(ops, label) {
  if (mode !== 'db') { ops.forEach(applyLocal); saveCache(); dirty(); return {done:ops.length, fail:0}; }
  let i = 0, done = 0, fail = 0, lastErr = null; const N = ops.length;
  const prog = () => { bulkMsg = `${label} : ${done}/${N}${fail ? ' · '+fail+' échec(s)' : ''}`; setBanner(); };
  prog();
  async function worker() {
    while (i < N) {
      const o = ops[i++]; let tries = 0;
      for (;;) {
        try { await withTimeout(applyDb(o), 15000); break; }
        catch (e) {
          tries++;
          if (o.op === 'update' && e?.code === 'invalid_argument') { o.op = 'set'; continue; }
          if (tries > 6 || ['invalid_argument','quota_exceeded','revoked'].includes(e?.code)) { fail++; lastErr = e; break; }
          await sleep((e?.code === 'resource_exhausted' ? 1500 : 500) * tries);
        }
      }
      done++; if (done % 5 === 0 || done === N) prog();
    }
  }
  await Promise.all([worker(), worker(), worker(), worker()]);
  bulkMsg = ''; setBanner();
  return {done, fail, lastErr};
}

function label() {
  if (H) return H.label() || LS.get('label', '') || 'Utilisateur';
  const rq = me.id ? view('requests').get(me.id) : null;
  return rq?.label || me.name || LS.get('label', '') || 'Utilisateur';
}
function audit(action, detail) {
  write('set', 'audit/'+uid(), {ts:Date.now(), by:me.id, byLabel:label(), role:role(), action, detail:String(detail ?? '').slice(0, 400)});
}

// ---------- rôles
function baseRole() {
  if (H) return H.role();
  if (mode === 'local') return 'admin';
  if (me.owner) return 'admin';
  if (!me.id) return null;
  return view('roles').get(me.id)?.role || null;
}
function role() { const b = baseRole(); return (b === 'admin' && viewAs) ? viewAs : b; }
function can(p) { const r = role(); if (!r) return false; if (r === 'admin') return true; return PERM[r]?.has(p) || false; }
function myPoste() { if (role() !== 'ravito') return null; return H ? H.poste() : (view('roles').get(me.id)?.poste || null); }

// ---------- calculs
function compute() {
  const now = Date.now();
  const cfg = view('cfg').get('event') || {};
  const date = cfg.date || todayStr();
  const races = [...view('races')].map(([id,r]) => ({...r, id})).sort((a,b) => String(a.start||'').localeCompare(String(b.start||'')));
  const raceById = new Map();
  for (const r of races) {
    r.startTs = r.startActual || atTime(date, r.start);
    r.limitTs = atTime(date, r.limit);
    if (r.limitTs && r.startTs && r.limitTs < r.startTs) r.limitTs += 864e5;
    r.paceMs = (+r.pace || 9) * 60000;
    raceById.set(r.id, r);
  }
  const cps = [...view('cps')].map(([id,c]) => ({...c, id})).filter(c => raceById.has(c.race));
  const cpl = new Map(races.map(r => [r.id, []])); const cpById = new Map();
  for (const c of cps) {
    const r = raceById.get(c.race);
    c.km = +c.km || 0; c.dplus = +c.dplus || 0; c.kmE = c.km + c.dplus/100;
    c.cutTs = c.cutoff ? atTime(date, c.cutoff) : null;
    if (c.cutTs && r.startTs && c.cutTs < r.startTs) c.cutTs += 864e5;
    if (!c.cutTs && c.type === 'arrivee') c.cutTs = r.limitTs;
    cpl.get(c.race).push(c); cpById.set(c.id, c);
  }
  for (const a of cpl.values()) { a.sort((x,y) => x.km - y.km || (x.type==='depart'?-1:0)); a.forEach((c,i) => c.idx = i); }
  const postes = new Map();
  for (const r of races) for (const c of cpl.get(r.id)) {
    const k = c.poste || c.id;
    if (!postes.has(k)) postes.set(k, {key:k, label:c.name, cps:[]});
    postes.get(k).cps.push(c);
  }
  const rawR = view('runners');
  const all = [...view('passages')].map(([id,p]) => ({...p, id})).filter(p => p.status !== 'annule' && p.ts).sort((a,b) => a.ts - b.ts);
  const seen = new Map(), byBib = new Map();
  for (const p of all) {
    p.flags = [];
    const rr = rawR.get(p.bib);
    if (!rr) p.flags.push('unknown');
    if (p.cp && !cpById.has(p.cp)) p.cp = null;
    if (rr && (!p.cp || cpById.get(p.cp).race !== rr.race)) p.flags.push('offcourse');
    const k = p.bib+'|'+p.cp;
    if (p.cp && seen.has(k)) { p.flags.push('dup'); p.dupOf = seen.get(k).id; } else if (p.cp) seen.set(k, p);
    if (p.edited && !p.edited.validated) p.flags.push('cor');
    if (!byBib.has(p.bib)) byBib.set(p.bib, []);
    byBib.get(p.bib).push(p);
  }
  const incidents = [...view('incidents')].map(([id,x]) => ({...x, id})).sort((a,b) => b.ts - a.ts);
  const incByBib = new Map();
  for (const i of incidents) if (i.state !== 'resolu' && i.bib) { if (!incByBib.has(i.bib)) incByBib.set(i.bib, []); incByBib.get(i.bib).push(i); }
  const decisions = [...view('decisions')].map(([id,x]) => ({...x, id})).sort((a,b) => (b.at||0) - (a.at||0));
  const acks = view('acks');
  const runners = new Map(), list = [];
  for (const [bib, r0] of rawR) {
    const r = {...r0, bib};
    const race = raceById.get(r.race); r.raceObj = race;
    const L = race ? cpl.get(race.id) : [];
    r.allPass = byBib.get(bib) || [];
    const ps = r.allPass.filter(p => !p.flags.includes('dup') && !p.flags.includes('offcourse'));
    r.passed = new Map(); for (const p of ps) r.passed.set(p.cp, p);
    r.start = r.startOverride || race?.startTs || null;
    const fin = L.find(c => c.type === 'arrivee') || null; r.finCp = fin;
    const fp = fin && r.passed.get(fin.id);
    let last = null, maxE = -1;
    for (const p of ps) { const c = cpById.get(p.cp); if (c.kmE < maxE) p.flags.push('order'); maxE = Math.max(maxE, c.kmE); if (!last || c.kmE >= cpById.get(last.cp).kmE) last = p; }
    const st = ['abandon','dq','hd','dns'].includes(r.state) ? r.state : null;
    if (st && r.stateAt) for (const p of ps) if (p.ts > r.stateAt + 60000) p.flags.push('post');
    r.last = last; r.lastCp = last ? cpById.get(last.cp) : null;
    r.status = st || (fp ? 'arrive' : (race && r.start && r.start <= now && (race.autoStart !== false || ps.length)) ? 'course' : 'inscrit');
    r.started = ['course','arrive'].includes(r.status) || (['abandon','dq','hd'].includes(r.status) && ((r.start && r.start <= now) || ps.length > 0));
    r.finTs = fp ? fp.ts : null;
    r.finalTime = (fp && r.start) ? fp.ts - r.start : null;
    const lastE = r.lastCp ? r.lastCp.kmE : 0;
    const lastTs = last ? last.ts : r.start;
    r.lastTs = last ? last.ts : null;
    r.elapsed = r.finalTime ?? (r.status === 'course' && r.start ? now - r.start : (last && r.start ? last.ts - r.start : null));
    r.since = (r.status === 'course' && lastTs) ? now - lastTs : null;
    r.pace = (last && lastE > 0 && r.start) ? (last.ts - r.start)/lastE : (race?.paceMs || 9*60000);
    r.next = r.status === 'course' ? (L.find(c => c.type !== 'depart' && c.kmE > lastE && !r.passed.has(c.id)) || null) : null;
    r.eta = r.next ? lastTs + (r.next.kmE - lastE)*r.pace : null;
    r.etaFin = (r.status === 'course' && fin) ? lastTs + (fin.kmE - lastE)*r.pace : null;
    r.inc = incByBib.get(bib) || [];
    r.late = null; r.barrier = null; r.passedLate = null;
    if (r.next && r.eta) {
      const seg = (r.next.kmE - lastE)*r.pace, margin = Math.max(15*60000, 0.25*seg);
      if (now > r.eta + margin) r.late = {sev: now > r.eta + margin + 30*60000 ? 2 : 3, by: now - r.eta};
      if (r.next.cutTs && now > r.next.cutTs) r.barrier = r.next;
    }
    if (!st) for (const p of ps) { const c = cpById.get(p.cp); if (c.cutTs && p.ts > c.cutTs) r.passedLate = {cp:c, p}; }
    r.missed = L.filter(c => c.type === 'controle' && c.kmE < lastE && !r.passed.has(c.id));
    r.level = r.inc.length ? 'urgence' : (r.barrier || r.passedLate || r.late) ? 'retard' : r.missed.length ? 'verif' : (r.allPass.some(p => p.flags.length) ? 'verif' : r.status);
    runners.set(bib, r); list.push(r);
  }
  list.sort((a,b) => String(a.bib).localeCompare(String(b.bib), 'fr', {numeric:true}));

  // alertes
  const alerts = [];
  const add = (key, p, title, detail, bib, extra = {}) => alerts.push({key, p, title, detail, bib, ack: acks.get(key) || null, ...extra});
  const nm = bib => { const r = runners.get(bib); return r ? `${bib} ${(r.nom||'').toUpperCase()} ${r.prenom||''}`.trim() : `Dossard ${bib}`; };
  for (const i of incidents) if (i.state !== 'resolu')
    add('inc:'+i.id, !i.cancelled && ['urgente','haute'].includes(i.prio) ? 1 : 2, i.type + (i.bib ? ' — '+nm(i.bib) : ''), [i.lieu, i.desc].filter(Boolean).join(' · '), i.bib || null, {inc:i.id, ts:i.ts, ist:i.state});
  for (const r of list) {
    if (r.barrier) add('bar:'+r.bib+':'+r.barrier.id, 1, 'Barrière horaire dépassée — '+nm(r.bib), `Non pointé à ${r.barrier.name} (limite ${hm(r.barrier.cutTs)}). Vérifier, puis valider la mise hors course si confirmé.`, r.bib, {hd:r.barrier.id});
    else if (r.late) add('late:'+r.bib+':'+r.next.id, r.late.sev, 'Pointage en retard — '+nm(r.bib), `Attendu à ${r.next.name} vers ${hm(r.eta)} (retard ${durS(r.late.by)}). Dernier pointage : ${r.lastCp ? r.lastCp.name : 'départ'} à ${hm(r.lastTs || r.start)}. Vérifier — jamais d'abandon automatique.`, r.bib, {lateBy:r.late.by});
    for (const c of r.missed) add('miss:'+r.bib+':'+c.id, 2, 'Contrôle obligatoire non pointé — '+nm(r.bib), `${c.name} (km ${c.km}) sans pointage alors que le coureur a été vu plus loin (${r.lastCp.name}). Vérifier auprès du poste.`, r.bib);
    if (r.passedLate) add('pl:'+r.bib+':'+r.passedLate.cp.id, 2, 'Passage après la barrière — '+nm(r.bib), `${r.passedLate.cp.name} à ${hms(r.passedLate.p.ts)} (limite ${hm(r.passedLate.cp.cutTs)}).`, r.bib, {hd:r.passedLate.cp.id});
  }
  for (const d of decisions) if (d.type === 'abandon' && !d.cancelled) {
    if (!d.recupere) add('rec:'+d.id, 1, 'Abandon : coureur pas encore récupéré — '+nm(d.bib), `${cpById.get(d.cp)?.name || d.lieu || 'Lieu ?'} · ${d.motif || ''} · prise en charge : ${d.prise || '?'}`, d.bib, {dec:d.id});
    if (!d.securite) add('sec:'+d.id, 3, 'Abandon non transmis à la sécurité — '+nm(d.bib), 'Prévenir le responsable sécurité puis cocher « info transmise ».', d.bib, {dec:d.id});
  }
  const FL = {dup:'Doublon de pointage', unknown:'Dossard inconnu', offcourse:'Pointage hors parcours de l\'épreuve', order:'Ordre de passage incohérent', cor:'Correction de pointage à valider', post:'Pointage après une décision (abandon/DQ/HD)'};
  for (const p of all) for (const f of p.flags)
    add(f+':'+p.id, 3, FL[f]+' — '+nm(p.bib), `${cpById.get(p.cp)?.name || postes.get(p.poste)?.label || p.poste || 'Point ?'} à ${hms(p.ts)} · saisi par ${p.byLabel || '?'}`, p.bib, {pid:p.id, flag:f});
  alerts.sort((a,b) => (!!a.ack - !!b.ack) || a.p - b.p || (b.lateBy||0) - (a.lateBy||0) || (b.ts||0) - (a.ts||0));

  // compteurs
  const cnt = o => { const k = {inscrits:0, partants:0, course:0, arrive:0, abandon:0, dq:0, hd:0, dns:0, diff:0}; for (const r of o) { k.inscrits++; if (r.started) k.partants++; if (k[r.status] != null && r.status !== 'inscrit') k[r.status]++; if (r.inc.length) k.diff++; } return k; };
  const counts = cnt(list);
  const raceStats = new Map(races.map(r => {
    const rl = list.filter(x => x.race === r.id), k = cnt(rl);
    k.state = !r.startTs || now < r.startTs ? 'avenir' : (k.course > 0 || (r.limitTs && now < r.limitTs && k.inscrits === 0)) ? 'encours' : 'terminee';
    return [r.id, k];
  }));
  const states = [...raceStats.values()].map(k => k.state);
  const gstate = !states.length ? 'avenir' : states.includes('encours') ? 'encours' : states.every(s => s === 'terminee') ? 'terminee' : states.every(s => s === 'avenir') ? 'avenir' : 'encours';
  C = {now, cfg, date, races, raceById, cpl, cpById, postes, runners, list, passages:all, incidents, decisions, alerts, counts, raceStats, gstate,
       messages:[...view('messages')].map(([id,x]) => ({...x, id})).sort((a,b) => b.ts - a.ts),
       audit:[...view('audit')].map(([id,x]) => ({...x, id})).sort((a,b) => b.ts - a.ts)};
  return C;
}
const R = bib => C.runners.get(String(bib));
const fullName = r => r ? `${esc((r.nom||'').toUpperCase())} ${esc(r.prenom||'')}` : '<span class="muted">Inconnu</span>';
function badge(r) {
  const lv = r.level;
  if (lv === 'urgence') return '<span class="st urgence">En difficulté</span>';
  if (lv === 'retard') return `<span class="st retard">${r.barrier || r.passedLate ? 'Barrière' : 'Retard'} · vérifier</span>`;
  if (lv === 'verif') return `<span class="st verif">${esc(ST[r.status])} · à vérifier</span>`;
  return `<span class="st ${r.status}">${esc(ST[r.status])}</span>`;
}
const rowCls = r => 'l-' + ({urgence:'urgence', retard:'retard', verif:'verif', arrive:'arrive', course:'course', inscrit:'x'}[r.level] || 'off');
const raceName = id => C.raceById.get(id)?.name || '—';

// ---------- alertes sonores (PC, direction, sécurité)
let audioCtx = null, soundOn = LS.get('sound', true), seenP1 = new Set(), armed = false, lastRemind = 0;
const bootAt = Date.now();
function unlockAudio() { try { if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)(); if (audioCtx.state === 'suspended') audioCtx.resume(); } catch {} }
document.addEventListener('pointerdown', unlockAudio, {passive: true});
function beep() {
  unlockAudio(); if (!audioCtx) return;
  const t = audioCtx.currentTime;
  [[0, 880], [0.22, 660], [0.44, 880], [0.66, 660]].forEach(([d, f]) => {
    const o = audioCtx.createOscillator(), g = audioCtx.createGain(); o.type = 'square'; o.frequency.value = f;
    g.gain.setValueAtTime(0.0001, t + d); g.gain.exponentialRampToValueAtTime(0.3, t + d + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + d + 0.19);
    o.connect(g).connect(audioCtx.destination); o.start(t + d); o.stop(t + d + 0.2);
  });
}
const soundRole = () => ['admin', 'direction', 'pc', 'securite'].includes(role());
function alertWatch() {
  const p1 = C.alerts.filter(a => a.p === 1 && !a.ack);
  document.title = (p1.length ? `(${p1.length}) ⚠ ` : '') + 'PC Course – Trail Bas Verdon';
  const b = $('#soundBtn'); if (b) { b.hidden = !soundRole(); b.textContent = soundOn ? '🔔' : '🔕'; b.title = soundOn ? 'Son des alertes activé' : 'Son des alertes coupé'; }
  const keys = new Set(p1.map(a => a.key));
  if (!armed) { seenP1 = keys; if (Date.now() - bootAt > 6000 && (mode !== 'db' || S.ready.incidents)) armed = true; return; }
  const fresh = p1.filter(a => !seenP1.has(a.key)); seenP1 = keys;
  if (!soundRole()) return;
  if (fresh.length) {
    if (soundOn) beep();
    try { navigator.vibrate && navigator.vibrate([300, 150, 300, 150, 300]); } catch {}
    toast('⚠ ' + fresh[0].title + (fresh.length > 1 ? ` (+${fresh.length - 1} autre${fresh.length > 2 ? 's' : ''})` : ''), 7000);
  } else if (soundOn && p1.some(a => !a.inc || a.ist === 'ouvert') && Date.now() - lastRemind > 180000) {
    lastRemind = Date.now(); beep();    // rappel toutes les 3 min tant qu'une alerte rouge n'est pas prise en compte
  }
}

// ---------- dissuasion des captures d'écran : filigrane nominatif + écran masqué en arrière-plan
let wmKey = '';
function watermark() {
  const r = role(), el = document.getElementById('wm');
  if (!r) { if (el) el.remove(); wmKey = ''; return; }
  const txt = `${label()} · ${ROLES[r] || r} · ${new Date().toLocaleDateString('fr-FR')}`;
  if (txt === wmKey) return; wmKey = txt;
  const t = txt.replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="360" height="220"><text x="20" y="130" transform="rotate(-24 180 110)" font-family="Inter,Arial" font-size="15" font-weight="600" fill="#7f8f87" fill-opacity="0.16">${t}</text></svg>`;
  const d = el || document.body.appendChild(Object.assign(document.createElement('div'), {id: 'wm'}));
  d.setAttribute('aria-hidden', 'true');
  d.style.backgroundImage = `url("data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}")`;
}
const hidePriv = () => document.body.classList.add('privacy');
const showPriv = () => document.body.classList.remove('privacy');
document.addEventListener('visibilitychange', () => document.hidden ? hidePriv() : showPriv());
addEventListener('pagehide', hidePriv); addEventListener('pageshow', showPriv);
addEventListener('blur', () => { if (H) hidePriv(); }); addEventListener('focus', showPriv);

// ---------- rendu global
let dirtyT = null;
function dirty() { if (dirtyT) return; dirtyT = setTimeout(() => { dirtyT = null; refresh(); }, 80); }
function refresh() {
  compute();
  const cfg = C.cfg;
  $('#evName').textContent = cfg.name || 'PC Course';
  $('#evSub').textContent = (cfg.place || 'Trail Bas Verdon') + (cfg.date ? ' · ' + new Date(atTime(cfg.date,'12:00')).toLocaleDateString('fr-FR', {weekday:'long', day:'numeric', month:'long'}) : '');
  $('#raceState').textContent = {avenir:'Course à venir', encours:'Course en cours', terminee:'Course terminée'}[C.gstate];
  $('#sosBtn').hidden = !can('incident');
  $('#meBtn').textContent = label() + (role() ? ' · ' + ROLES[role()] : '');
  route(false);
  try { watermark(); } catch {}
  try { alertWatch(); } catch (e) { console.error(e); }
  if (modalUpd) try { modalUpd(); } catch (e) { console.error(e); }
  setSync(); setBanner();
}
function setSync() {
  const el = $('#sync'); el.className = 'sync';
  const n = outbox.length;
  if (mode === 'pending') el.textContent = 'Connexion…';
  else if (mode === 'local') { el.textContent = 'Mode local'; el.classList.add('off'); }
  else if (!navigator.onLine) { el.textContent = 'Hors ligne' + (n ? ' · '+n+' en attente' : ''); el.classList.add('off'); }
  else if (n) { el.textContent = n + ' en attente'; el.classList.add('off'); }
  else if (syncErr) { el.textContent = 'Erreur synchro'; el.classList.add('err'); }
  else if (slow) { el.textContent = 'Base lente…'; el.classList.add('off'); }
  else el.textContent = '● Synchronisé';
}
function setBanner() {
  const b = $('#banner'); let t = '';
  if (bulkMsg) t = '⏳ ' + bulkMsg + ' — gardez la page ouverte.';
  else if (mode === 'local') t = 'Mode local : la base partagée n\'est pas disponible dans cette vue. Les données restent sur cet appareil uniquement.';
  else if (!navigator.onLine || (outbox.length && syncErr)) t = `Connexion perdue : ${outbox.length} saisie(s) gardée(s) sur cet appareil, envoi automatique au retour du réseau. Continuez à pointer normalement.`;
  b.hidden = !t; b.textContent = t;
}
setInterval(() => { $('#clk').textContent = hms(Date.now()); }, 1000);
$('#clk').textContent = hms(Date.now());
setInterval(dirty, 15000);

// son des alertes
$('#soundBtn').onclick = () => { soundOn = !soundOn; LS.set('sound', soundOn); unlockAudio(); if (soundOn) beep(); toast(soundOn ? 'Son des alertes rouges activé' : 'Son des alertes coupé'); alertWatch(); };
// thème
(function () {
  const t = LS.get('theme', null); if (t) document.documentElement.dataset.theme = t;
  $('#themeBtn').onclick = () => {
    const cur = document.documentElement.dataset.theme || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    const n = cur === 'dark' ? 'light' : 'dark'; document.documentElement.dataset.theme = n; LS.set('theme', n);
  };
})();

// ---------- modale + confirmation
let modalUpd = null;
function openModal(html, upd) { $('#mbody').onclick = null; $('#mbody').innerHTML = html; $('#modal').hidden = false; modalUpd = upd || null; if (upd) upd(); const f = $('#mbody').querySelector('[autofocus]'); if (f) setTimeout(() => f.focus(), 30); }
function closeModal() { $('#mbody').querySelectorAll('video').forEach(v => { try { v.srcObject && v.srcObject.getTracks().forEach(t => t.stop()); } catch {} }); $('#modal').hidden = true; $('#mbody').innerHTML = ''; modalUpd = null; }
$('#modal').addEventListener('click', e => { if (e.target.id === 'modal' || e.target.closest('.mclose')) closeModal(); });
addEventListener('keydown', e => { if (e.key === 'Escape' && !$('#modal').hidden) closeModal(); });
function confirmDlg(text, word) {
  return new Promise(res => {
    openModal(`<h2>Confirmer</h2><p>${esc(text)}</p>${word ? `<label>Tapez <b>${esc(word)}</b> pour confirmer<input id="cfW" autocomplete="off" autofocus></label>` : ''}
      <div class="row" style="margin-top:14px"><button id="cfY" class="bad" type="button">Confirmer</button><button id="cfN" class="ghost" type="button">Annuler</button></div>`);
    $('#cfY').onclick = () => { if (word && norm($('#cfW').value) !== norm(word)) { toast('Mot de confirmation incorrect'); return; } closeModal(); res(true); };
    $('#cfN').onclick = () => { closeModal(); res(false); };
  });
}

// ---------- fichiers : export / import
function loadXLSX() {
  if (window.XLSX) return Promise.resolve(window.XLSX);
  return new Promise((res, rej) => { const s = document.createElement('script'); s.src = 'https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js'; s.onload = () => res(window.XLSX); s.onerror = () => rej(new Error('xlsx')); document.head.appendChild(s); });
}
const csvCell = v => { const s = String(v ?? ''); return /[;"\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
const toCSV = rows => '﻿' + rows.map(r => r.map(csvCell).join(';')).join('\r\n');
async function saveFile(filename, data) {
  if (H || typeof claude === 'undefined') {
    try {
      const blob = data instanceof Blob ? data : new Blob([data], {type: /\.csv$/.test(filename) ? 'text/csv;charset=utf-8' : /\.html$/.test(filename) ? 'text/html;charset=utf-8' : /\.json$/.test(filename) ? 'application/json' : 'application/octet-stream'});
      const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = filename; document.body.appendChild(a); a.click();
      setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 4000); toast('Fichier téléchargé : ' + filename);
    } catch { toast('Téléchargement impossible'); }
    return;
  }
  if (!dl) dl = await claude.use('downloads').catch(() => null);
  if (!dl) {
    if (typeof data === 'string') { try { await navigator.clipboard.writeText(data); toast('Téléchargement indisponible ici : contenu copié dans le presse-papiers'); return; } catch {} }
    toast('Téléchargement indisponible dans cette vue'); return;
  }
  try { await dl.save({filename, data}); toast('Fichier prêt : ' + filename); }
  catch (e) { if (e?.code !== 'declined') toast('Téléchargement impossible (' + (e?.code || 'erreur') + ')'); }
}
async function exportRows(base, head, rows, fmt, title) {
  const stamp = C.date + '_' + hm(Date.now()).replace(':', 'h');
  if (fmt === 'csv') return saveFile(`${base}_${stamp}.csv`, toCSV([head, ...rows]));
  if (fmt === 'xlsx') {
    try { const X = await loadXLSX(); const wb = X.utils.book_new(); X.utils.book_append_sheet(wb, X.utils.aoa_to_sheet([head, ...rows]), (title || base).slice(0, 31)); return saveFile(`${base}_${stamp}.xlsx`, X.write(wb, {type:'array', bookType:'xlsx'})); }
    catch { toast('Excel indisponible, export CSV à la place'); return saveFile(`${base}_${stamp}.csv`, toCSV([head, ...rows])); }
  }
  // impression : page HTML autonome à ouvrir puis imprimer
  const html = `<!DOCTYPE html><html lang="fr"><meta charset="utf-8"><title>${esc(title)}</title><style>body{font:12px Arial,sans-serif;margin:16px}h1{font-size:18px}table{border-collapse:collapse;width:100%}th,td{border:1px solid #999;padding:4px 6px;text-align:left}th{background:#eee}tr:nth-child(even) td{background:#fafafa}@page{size:A4 landscape;margin:10mm}</style><h1>${esc(title)}</h1><p>${esc(C.cfg.name || '')} — édité le ${new Date().toLocaleString('fr-FR')}</p><table><thead><tr>${head.map(h => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.map(r => `<tr>${r.map(c => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody></table><script>window.onload=()=>window.print()<\/script></html>`;
  return saveFile(`${base}_${stamp}_impression.html`, html);
}
function parseCSV(text) {
  text = text.replace(/^﻿/, '');
  const first = text.split(/\r?\n/)[0] || '';
  const delim = [';', '\t', ','].sort((a,b) => first.split(b).length - first.split(a).length)[0];
  const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '"') { if (text[i+1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch; }
    else if (ch === '"') q = true;
    else if (ch === delim) { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i+1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows.filter(r => r.some(c => String(c).trim() !== ''));
}
async function readTable(file) {
  if (/\.(xlsx|xls|ods)$/i.test(file.name)) {
    const X = await loadXLSX(); const wb = X.read(await file.arrayBuffer(), {type:'array', cellDates:true});
    return X.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], {header:1, raw:false, defval:''}).filter(r => r.some(c => String(c).trim() !== ''));
  }
  return parseCSV(await file.text());
}

// =========================================================
//  ACTIONS MÉTIER
// =========================================================
function addPassage({bib, poste, cpId, ts, src = 'manuel', note = ''}) {
  bib = String(bib).trim();
  const r = R(bib);
  let cp = cpId ? C.cpById.get(cpId) : null;
  if (!cp && r && r.raceObj && poste) {
    const cands = C.cpl.get(r.race).filter(c => (c.poste || c.id) === poste);
    cp = cands.find(c => !r.passed.has(c.id)) || cands[0] || null;
  }
  const p = {bib, cp: cp?.id || null, race: r?.race || null, poste: poste || cp?.poste || null, ts, by: me.id, byLabel: label(), at: Date.now(), src, status:'ok', note};
  const id = uid();
  write('set', 'passages/' + id, p);
  return {id, p, r, cp};
}
function cancelPassage(id, why) {
  write('update', 'passages/' + id, {status:'annule', cancelBy: me.id, cancelLabel: label(), cancelAt: Date.now(), cancelWhy: why || ''});
  audit('Pointage annulé', id + (why ? ' — ' + why : ''));
}
function decide(type, bib, f = {}) {
  const r = R(bib); if (!r) { toast('Dossard inconnu'); return; }
  const id = uid();
  const d = {type, bib: String(bib), race: r.race || null, cp: f.cp || null, ts: f.ts || Date.now(), motif: f.motif || '', prise: f.prise || '', recupere: !!f.recupere, securite: !!f.securite, note: f.note || '', responsable: f.responsable || '', lieu: f.lieu || '', ref: f.ref || null, by: me.id, byLabel: label(), role: role(), at: Date.now(), cancelled: false};
  write('set', 'decisions/' + id, d);
  if (type !== 'reprise') write('update', 'runners/' + bib, {state: type, stateAt: d.ts, stateCp: d.cp, stateDec: id});
  audit({abandon:'Abandon enregistré', dq:'Disqualification', hd:'Mise hors course (hors délai)', dns:'Non-partant', reprise:'Décision annulée / reprise'}[type], `${bib} ${r.nom || ''} — ${d.motif || d.note || ''}`);
  return id;
}
function cancelDecision(id, why) {
  const d = view('decisions').get(id); if (!d) return;
  write('update', 'decisions/' + id, {cancelled: true, cancelBy: me.id, cancelLabel: label(), cancelAt: Date.now(), cancelWhy: why || ''});
  const r = view('runners').get(d.bib);
  if (r && r.stateDec === id) write('update', 'runners/' + d.bib, {state: null, stateAt: null, stateCp: null, stateDec: null});
  decide('reprise', d.bib, {ref: id, note: 'Annulation : ' + ({abandon:'abandon', dq:'disqualification', hd:'hors délai', dns:'non-partant'}[d.type] || d.type) + (why ? ' — ' + why : '')});
}
function ack(key, note) { write('set', 'acks/' + safeId(key).slice(0, 180), {key, by: me.id, byLabel: label(), at: Date.now(), note: note || ''}); audit('Alerte prise en compte', key + (note ? ' — ' + note : '')); }
function newIncident(f) {
  const id = uid();
  write('set', 'incidents/' + id, {type: f.type, prio: f.prio, bib: f.bib || null, lieu: f.lieu || '', desc: f.desc || '', state: 'ouvert', assignee: f.assignee || '', ts: Date.now(), by: me.id, byLabel: label(), role: role(), updates: [], lat: f.lat ?? null, lon: f.lon ?? null, acc: f.acc ?? null});
  audit('Incident signalé', `${f.type}${f.bib ? ' — dossard ' + f.bib : ''} — ${f.lieu || ''}`);
  return id;
}

// =========================================================
//  FORMULAIRES (modales)
// =========================================================
function cpOptions(raceId, sel, blank = true) {
  const L = C.cpl.get(raceId) || [];
  return (blank ? '<option value="">—</option>' : '') + L.map(c => `<option value="${esc(c.id)}"${c.id === sel ? ' selected' : ''}>${esc(c.name)} (km ${c.km})</option>`).join('');
}
function bibField(id, val) { return `<label>Dossard<input id="${id}" inputmode="numeric" value="${esc(val || '')}" autocomplete="off" required></label><div id="${id}N" class="sm muted full"></div>`; }
function bindBib(id, onR) {
  const inp = $('#' + id), out = $('#' + id + 'N');
  const f = () => { const r = R(inp.value.trim()); out.innerHTML = r ? `${fullName(r)} — ${esc(raceName(r.race))} — ${badge(r)}` : (inp.value ? '<span style="color:var(--bad)">Dossard inconnu</span>' : ''); onR && onR(r); };
  inp.addEventListener('input', f); f();
}
const nowHMS = () => hms(Date.now());
const tsFrom = v => { const t = atTime(C.date, v); return t && Math.abs(t - Date.now()) < 864e5 ? t : (atTime(todayStr(), v) || Date.now()); };

function abandonForm(bib) {
  if (!can('abandon')) return toast('Droits insuffisants');
  openModal(`<h2>Enregistrer un abandon</h2><form id="fAb" class="form">
    ${bibField('abBib', bib)}
    <label>Point d'abandon<select id="abCp"></select></label>
    <label>Heure<input id="abTs" type="time" step="1" value="${nowHMS()}"></label>
    <label>Motif<select id="abMo">${opts(MOTIFS.map(m => [m, m]))}</select></label>
    <label>Moyen de prise en charge<select id="abPr">${opts(PRISE.map(m => [m, m]))}</select></label>
    <label class="chk"><input type="checkbox" id="abRe"> Coureur récupéré</label>
    <label class="chk"><input type="checkbox" id="abSe"> Info transmise à la sécurité</label>
    <label class="full">Précisions<textarea id="abNo" placeholder="État du coureur, lieu précis, qui s'en occupe…"></textarea></label>
    <div class="full row"><button class="warn" type="submit">Valider l'abandon</button><span class="sm muted">Le statut passe en « Abandon » ; annulable depuis l'historique.</span></div></form>`);
  bindBib('abBib', r => { $('#abCp').innerHTML = r ? cpOptions(r.race, r.lastCp?.id) : '<option value="">—</option>'; });
  $('#fAb').onsubmit = e => {
    e.preventDefault(); const b = $('#abBib').value.trim(); const r = R(b);
    if (!r) return toast('Dossard inconnu');
    if (['abandon','dq','hd'].includes(r.status)) return toast('Ce coureur a déjà une décision : ' + ST[r.status]);
    decide('abandon', b, {cp: $('#abCp').value || null, ts: tsFrom($('#abTs').value), motif: $('#abMo').value, prise: $('#abPr').value, recupere: $('#abRe').checked, securite: $('#abSe').checked, note: $('#abNo').value});
    closeModal(); toast('Abandon enregistré — dossard ' + b);
  };
}
function dqForm(bib) {
  if (!can('dq')) return toast('Réservé à la direction de course');
  openModal(`<h2>Disqualification</h2><p class="sm muted">Décision réservée à un responsable autorisé. Elle est tracée et conservée dans l'historique.</p><form id="fDq" class="form">
    ${bibField('dqBib', bib)}
    <label>Point de contrôle<select id="dqCp"></select></label>
    <label>Heure<input id="dqTs" type="time" step="1" value="${nowHMS()}"></label>
    <label>Responsable ayant validé<input id="dqRe" value="${esc(label())}" required></label>
    <label class="full">Motif<textarea id="dqMo" required placeholder="Article du règlement, faits constatés, témoins…"></textarea></label>
    <div class="full row"><button class="bad" type="submit">Disqualifier</button></div></form>`);
  bindBib('dqBib', r => { $('#dqCp').innerHTML = r ? cpOptions(r.race, r.lastCp?.id) : ''; });
  $('#fDq').onsubmit = e => {
    e.preventDefault(); const b = $('#dqBib').value.trim(); if (!R(b)) return toast('Dossard inconnu');
    decide('dq', b, {cp: $('#dqCp').value || null, ts: tsFrom($('#dqTs').value), motif: $('#dqMo').value, responsable: $('#dqRe').value});
    closeModal(); toast('Disqualification enregistrée');
  };
}
function hdForm(bib, cpId) {
  if (!can('hd')) return toast('Réservé à la direction de course');
  const r = R(bib);
  openModal(`<h2>Valider la mise hors course</h2><form id="fHd" class="form">
    ${bibField('hdBib', bib)}
    <label>Barrière concernée<select id="hdCp">${r ? cpOptions(r.race, cpId) : ''}</select></label>
    <label>Heure de la décision<input id="hdTs" type="time" step="1" value="${nowHMS()}"></label>
    <label class="full">Note (coureur prévenu, rapatriement…)<textarea id="hdNo"></textarea></label>
    <div class="full row"><button class="bad" type="submit">Valider hors délai</button></div></form>`);
  bindBib('hdBib', rr => { $('#hdCp').innerHTML = rr ? cpOptions(rr.race, cpId) : ''; });
  $('#fHd').onsubmit = e => {
    e.preventDefault(); const b = $('#hdBib').value.trim(); if (!R(b)) return toast('Dossard inconnu');
    const cp = C.cpById.get($('#hdCp').value);
    decide('hd', b, {cp: cp?.id || null, ts: tsFrom($('#hdTs').value), motif: 'Barrière horaire ' + (cp ? cp.name + ' (' + hm(cp.cutTs) + ')' : ''), note: $('#hdNo').value});
    closeModal(); toast('Mise hors course validée');
  };
}
function dnsForm(bib) {
  if (!can('abandon')) return;
  openModal(`<h2>Déclarer non-partant</h2><form id="fDns" class="form">${bibField('dnBib', bib)}<label class="full">Note<input id="dnNo" placeholder="Dossard non retiré, absent au départ…"></label><div class="full"><button type="submit">Valider</button></div></form>`);
  bindBib('dnBib');
  $('#fDns').onsubmit = e => { e.preventDefault(); const b = $('#dnBib').value.trim(); if (!R(b)) return toast('Dossard inconnu'); decide('dns', b, {note: $('#dnNo').value, motif: 'Non partant'}); closeModal(); toast('Non-partant enregistré'); };
}
function incidentForm(pre = {}) {
  if (!can('incident')) return;
  const poste = LS.get('poste', '');
  openModal(`<h2>${pre.sos ? '⚠ Coureur en difficulté' : 'Nouvel incident'}</h2><form id="fIn" class="form">
    <label>Type<select id="inTy">${opts(INCTYPES.map(t => [t, t]), pre.sos ? 'Coureur en difficulté' : '')}</select></label>
    <label>Priorité<select id="inPr">${opts([['urgente','Urgente'],['haute','Haute'],['normale','Normale']], pre.sos ? 'urgente' : 'haute')}</select></label>
    <label>Dossard (si connu)<input id="inBib" inputmode="numeric" value="${esc(pre.bib || '')}" autocomplete="off"></label><div id="inBibN" class="sm muted full"></div>
    <label class="full">Lieu / point<input id="inLi" value="${esc(pre.lieu || C.postes.get(poste)?.label || '')}" placeholder="Ex. entre Ravito 1 et Ravito 2, km 15"></label>
    <label class="full">Description<textarea id="inDe" required placeholder="Ce qui se passe, état du coureur, qui est sur place, besoin…"></textarea></label>
    <label class="full">Pris en charge par<input id="inAs" placeholder="Nom / équipe (secouristes, signaleur…)"></label>
    ${H && navigator.geolocation ? '<label class="chk full"><input type="checkbox" id="inGps" checked> 📍 Joindre ma position GPS (si je suis sur place)</label>' : ''}
    <div class="full row"><button class="bad" type="submit">Signaler</button><span class="sm muted">Alerte rouge immédiate au PC et à la sécurité.</span></div></form>`);
  const bi = $('#inBib'), bo = $('#inBibN');
  const f = () => { const r = R(bi.value.trim()); bo.innerHTML = r ? `${fullName(r)} — ${esc(raceName(r.race))} — dernier pointage ${esc(r.lastCp?.name || 'départ')} ${hm(r.lastTs)}` : ''; };
  bi.addEventListener('input', f); f(); $('#inDe').focus();
  $('#fIn').onsubmit = async e => {
    e.preventDefault();
    const f = {type: $('#inTy').value, prio: $('#inPr').value, bib: bi.value.trim() || null, lieu: $('#inLi').value, desc: $('#inDe').value, assignee: $('#inAs').value};
    if ($('#inGps')?.checked) { const b = e.submitter || $('#fIn button'); b.disabled = true; b.textContent = 'Position GPS…'; const p = await getPos(6000); if (p) Object.assign(f, p); }
    newIncident(f);
    closeModal(); toast('Incident signalé' + (f.lat ? ' avec la position GPS' : ''));
  };
}
$('#sosBtn').onclick = () => incidentForm({sos: true});

function incidentSheet(id) {
  const draw = () => {
    const i = C.incidents.find(x => x.id === id); if (!i) { $('#mbody').innerHTML = '<p>Incident introuvable.</p>'; return; }
    const r = i.bib ? R(i.bib) : null;
    $('#isDyn').innerHTML = `<div class="row sb"><h2>${esc(i.type)}</h2><span class="st ${i.state === 'resolu' ? 'arrive' : 'urgence'}">${esc({ouvert:'Ouvert', encours:'En cours', resolu:'Résolu'}[i.state])}</span></div>
      <p><b>Priorité :</b> ${esc(i.prio)} · <b>Signalé à</b> ${hms(i.ts)} par ${esc(i.byLabel || '?')} · <b>Pris en charge :</b> ${esc(i.assignee || '—')}</p>
      ${r ? `<p><b>Coureur :</b> <a href="#" data-rs="${esc(r.bib)}">${esc(r.bib)} ${fullName(r)}</a> — ${esc(raceName(r.race))} — dernier pointage ${esc(r.lastCp?.name || 'départ')} à ${hm(r.lastTs)}</p>` : ''}
      <p><b>Lieu :</b> ${esc(i.lieu || '—')}</p><p>${esc(i.desc)}</p>
      ${i.src === 'coureur' ? `<div style="padding:10px 12px;margin:8px 0;border-radius:12px;background:var(--badbg);border-left:5px solid var(--bad)"><b>Alerte envoyée par le coureur (espace coureur)</b>${i.kind ? ' · motif : ' + esc(i.kind) : ''}${i.cancelled ? `<br><b>✔ Annulée par le coureur à ${hms(i.cancelAt || i.ts)} (« tout va bien »)</b> : vérifier puis clôturer.` : ''}
        <br>${i.lat != null ? `📍 Position du ${hms(i.posAt || i.ts)} (±${esc(i.acc ?? '?')} m) : ${(+i.lat).toFixed(5)}, ${(+i.lon).toFixed(5)} · <a href="https://www.google.com/maps/dir/?api=1&destination=${+i.lat},${+i.lon}" target="_blank" rel="noopener">Itinéraire</a> · <a href="#carte" data-close>Voir sur la carte</a>` : 'Position GPS pas encore reçue.'}
        <br>${i.eta ? `🚑 Délai annoncé au coureur : arrivée vers ${hm(i.eta)}` : 'Aucun délai annoncé au coureur pour l\'instant.'}${i.msgCoureur ? `<br>💬 Message affiché sur son téléphone : « ${esc(i.msgCoureur)} »` : ''}</div>` : ''}
      <h3>Suivi</h3><ul class="tl">${(i.updates || []).map(u => `<li><b>${hms(u.ts)}</b> — ${esc(u.byLabel || '')}${u.state ? ' · <i>' + esc({ouvert:'Ouvert', encours:'En cours', resolu:'Résolu'}[u.state]) + '</i>' : ''}<br>${esc(u.text)}</li>`).join('') || '<li class="miss muted">Aucune mise à jour</li>'}</ul>`;
  };
  openModal(`<div id="isDyn"></div><form id="fUp" class="form" style="margin-top:10px">
    <label class="full">Mise à jour<textarea id="upTx" placeholder="Secours arrivés, coureur évacué…"></textarea></label>
    <label>État<select id="upSt">${opts([['','Inchangé'],['encours','En cours'],['resolu','Résolu'],['ouvert','Rouvrir']])}</select></label>
    <label>Pris en charge par<input id="upAs" placeholder="Laisser vide = inchangé"></label>
    <div class="full row"><button type="submit">Ajouter au suivi</button></div></form>
    ${C.incidents.find(x => x.id === id)?.src === 'coureur' ? `<form id="fCo" class="form" style="margin-top:12px;padding-top:10px;border-top:1px solid var(--line)"><h3 class="full" style="margin:0">Répondre au coureur (s'affiche sur son téléphone)</h3>
      <label>Arrivée des secours dans<select id="coEta">${opts([['', '— inchangé —'], ...[5, 10, 15, 20, 30, 45, 60, 90].map(m => [String(m), m + ' min'])])}</select></label>
      <label class="full">Message au coureur<input id="coMsg" maxlength="200" placeholder="Restez sur place, une équipe arrive par la piste"></label>
      <div class="full row"><button type="submit">Envoyer au coureur</button></div></form>` : ''}`, draw);
  $('#mbody').addEventListener('click', e => { if (e.target.closest('[data-close]')) closeModal(); });
  if ($('#fCo')) $('#fCo').onsubmit = e => {
    e.preventDefault();
    const i = C.incidents.find(x => x.id === id); if (!i) return;
    const mn = +$('#coEta').value, msg = $('#coMsg').value.trim();
    if (!mn && !msg) return toast('Choisissez un délai ou écrivez un message');
    const ch = {}, tx = [];
    if (mn) { ch.eta = Date.now() + mn * 60000; tx.push(`délai annoncé : arrivée vers ${hm(ch.eta)} (${mn} min)`); }
    if (msg) { ch.msgCoureur = msg; tx.push(`message : « ${msg} »`); }
    if (i.state === 'ouvert') ch.state = 'encours';
    ch.updates = [...(i.updates || []), {ts: Date.now(), by: me.id, byLabel: label(), text: 'Au coureur — ' + tx.join(' · '), state: ch.state || null}];
    write('update', 'incidents/' + id, ch);
    audit('Réponse au coureur', `${i.bib || ''} ${tx.join(' · ')}`);
    $('#coEta').value = ''; $('#coMsg').value = ''; toast('Envoyé au coureur');
  };
  $('#fUp').onsubmit = e => {
    e.preventDefault();
    const i = C.incidents.find(x => x.id === id); if (!i) return;
    const tx = $('#upTx').value.trim(), st = $('#upSt').value, as = $('#upAs').value.trim();
    if (!tx && !st && !as) return toast('Rien à ajouter');
    const ups = [...(i.updates || []), {ts: Date.now(), by: me.id, byLabel: label(), text: tx || (as ? 'Pris en charge par ' + as : ''), state: st || null}];
    const ch = {updates: ups}; if (st) ch.state = st; if (as) ch.assignee = as; if (st === 'resolu') ch.resolvedAt = Date.now();
    write('update', 'incidents/' + id, ch);
    audit('Incident mis à jour', `${i.type} — ${st || ''} ${tx}`);
    $('#upTx').value = ''; $('#upSt').value = ''; $('#upAs').value = '';
  };
}
function editPassage(id) {
  if (!can('edit')) return toast('Droits insuffisants');
  const p = view('passages').get(id); if (!p) return;
  const r = R(p.bib);
  openModal(`<h2>Corriger un pointage</h2><p>Dossard <b>${esc(p.bib)}</b> ${fullName(r)} — saisi par ${esc(p.byLabel || '?')} à ${hms(p.at)}</p>
    <form id="fEp" class="form"><label>Point<select id="epCp">${r ? cpOptions(r.race, p.cp) : ''}</select></label>
    <label>Heure de passage<input id="epTs" type="time" step="1" value="${hms(p.ts)}"></label>
    <label class="full">Motif de la correction<input id="epWhy" required placeholder="Erreur de saisie, montre décalée…"></label>
    <div class="full row"><button type="submit">Enregistrer la correction</button><button type="button" id="epDel" class="bad">Annuler ce pointage</button></div>
    <p class="sm muted full">${can('validate') ? 'Votre correction est validée directement.' : 'La correction devra être validée par la direction de course.'}</p></form>`);
  $('#fEp').onsubmit = e => {
    e.preventDefault();
    const nts = tsFrom($('#epTs').value), ncp = $('#epCp').value || null;
    write('update', 'passages/' + id, {ts: nts, cp: ncp, edited: {prevTs: p.ts, prevCp: p.cp, by: me.id, byLabel: label(), at: Date.now(), why: $('#epWhy').value, validated: can('validate')}});
    audit('Pointage corrigé', `${p.bib} : ${hms(p.ts)} → ${hms(nts)} — ${$('#epWhy').value}`);
    closeModal(); toast('Correction enregistrée');
  };
  $('#epDel').onclick = () => { const w = $('#epWhy').value.trim(); if (!w) return toast('Indiquez un motif'); cancelPassage(id, w); closeModal(); toast('Pointage annulé'); };
}
function manualPassage(bib) {
  if (!can('pointage')) return;
  const r = R(bib); if (!r) return toast('Dossard inconnu');
  openModal(`<h2>Pointage manuel — ${esc(bib)} ${fullName(r)}</h2><form id="fMp" class="form">
    <label>Point<select id="mpCp">${cpOptions(r.race, r.next?.id, false)}</select></label>
    <label>Heure<input id="mpTs" type="time" step="1" value="${nowHMS()}"></label>
    <label class="full">Source / note<input id="mpNo" placeholder="Appel radio du signaleur, liste papier…"></label>
    <div class="full"><button type="submit">Enregistrer le passage</button></div></form>`);
  $('#fMp').onsubmit = e => { e.preventDefault(); addPassage({bib, cpId: $('#mpCp').value, ts: tsFrom($('#mpTs').value), src: 'manuel-pc', note: $('#mpNo').value}); closeModal(); toast('Passage enregistré'); };
}
function editRunner(bib) {
  if (!can('edit')) return;
  const r0 = bib ? view('runners').get(bib) || {} : {};
  openModal(`<h2>${bib ? 'Modifier le coureur ' + esc(bib) : 'Ajouter un coureur'}</h2><form id="fEr" class="form">
    <label>Dossard<input id="erBib" value="${esc(bib || '')}" ${bib ? 'disabled' : 'required'}></label>
    <label>Nom<input id="erNom" value="${esc(r0.nom || '')}" required></label>
    <label>Prénom<input id="erPre" value="${esc(r0.prenom || '')}"></label>
    <label>Sexe<select id="erSx">${opts([['H','Homme'],['F','Femme']], r0.sexe)}</select></label>
    <label>Catégorie<input id="erCat" value="${esc(r0.cat || '')}"></label>
    <label>Épreuve<select id="erRace">${opts(C.races.map(x => [x.id, x.name]), r0.race)}</select></label>
    <label>Date de naissance<input id="erNai" value="${esc(r0.birth || '')}" placeholder="jj/mm/aaaa"></label>
    <label>Départ décalé (optionnel)<input id="erSt" type="time" step="1" value="${r0.startOverride ? hms(r0.startOverride) : ''}"></label>
    <label>Téléphone d'urgence<input id="erTel" value="${esc(r0.tel || '')}"></label>
    <div class="full"><button type="submit">Enregistrer</button></div></form>`);
  $('#fEr').onsubmit = e => {
    e.preventDefault();
    const b = bib || safeId($('#erBib').value);
    if (!b) return toast('Dossard requis');
    if (!bib && view('runners').get(b)) return toast('Ce dossard existe déjà');
    const st = $('#erSt').value;
    const data = {bib: b, nom: $('#erNom').value.trim(), prenom: $('#erPre').value.trim(), sexe: $('#erSx').value, cat: $('#erCat').value.trim(), race: $('#erRace').value, birth: $('#erNai').value.trim(), tel: $('#erTel').value.trim(), startOverride: st ? tsFrom(st) : null};
    write(bib ? 'update' : 'set', 'runners/' + b, data);
    audit(bib ? 'Coureur modifié' : 'Coureur ajouté', `${b} ${data.nom} ${data.prenom}`);
    closeModal(); toast('Coureur enregistré');
  };
}

// ---------- fiche coureur
const telShown = new Set();
function runnerSheet(bib) {
  bib = String(bib);
  openModal(`<div id="rsDyn"></div>`, () => {
    const r = R(bib), el = $('#rsDyn'); if (!el) return;
    if (!r) { el.innerHTML = `<h2>Dossard ${esc(bib)}</h2><p>Dossard inconnu dans la base des participants.</p>`; return; }
    const L = C.cpl.get(r.race) || [];
    const ranks = cp => { const arr = C.list.filter(x => x.race === r.race && x.passed.has(cp.id)).map(x => x.passed.get(cp.id).ts).sort((a,b) => a-b); const p = r.passed.get(cp.id); return p ? arr.indexOf(p.ts) + 1 : null; };
    let prev = r.start;
    const tl = L.map(cp => {
      const p = r.passed.get(cp.id);
      if (!p) return `<li class="miss"><b>${esc(cp.name)}</b> <span class="muted">km ${cp.km} · D+ ${cp.dplus}${cp.cutTs ? ' · barrière ' + hm(cp.cutTs) : ''}</span>${r.next && r.next.id === cp.id ? `<br><span class="sm">Estimé vers <b>${hm(r.eta)}</b></span>` : ''}</li>`;
      const split = prev ? p.ts - prev : null; prev = p.ts;
      return `<li><b>${esc(cp.name)}</b> — <b>${hms(p.ts)}</b> <span class="muted">· km ${cp.km} · course ${dur(r.start ? p.ts - r.start : null)} · tronçon ${dur(split)} · ${ranks(cp)}e</span>${p.edited ? ' <span class="pill">corrigé</span>' : ''}</li>`;
    }).join('');
    const decs = C.decisions.filter(d => d.bib === bib).map(d => `<li class="dec"><b>${esc({abandon:'Abandon', dq:'Disqualification', hd:'Hors délai', dns:'Non partant', reprise:'Annulation de décision'}[d.type])}</b> ${hms(d.ts)} — ${esc(d.motif || d.note || '')} <span class="muted">(${esc(d.byLabel || '')})</span>${d.cancelled ? ' <span class="pill">annulée</span>' : ''}</li>`).join('');
    const incs = C.incidents.filter(i => i.bib === bib).map(i => `<li class="inc"><a href="#" data-inc="${esc(i.id)}"><b>${esc(i.type)}</b></a> ${hms(i.ts)} — ${esc(i.state)} — ${esc(i.desc)}</li>`).join('');
    const pass = r.allPass.slice().sort((a,b) => b.ts - a.ts).map(p => `<tr><td>${hms(p.ts)}</td><td>${esc(C.cpById.get(p.cp)?.name || p.poste || '?')}</td><td>${esc(p.byLabel || '')}</td><td>${p.flags.map(f => `<span class="pill">${esc(f)}</span>`).join(' ')}</td><td>${can('edit') ? `<button class="ghost sm" data-ep="${esc(p.id)}" type="button">Corriger</button>` : ''}</td></tr>`).join('');
    el.innerHTML = `<div class="row sb"><h1><span class="bib" style="font-size:inherit">${esc(bib)}</span> · ${fullName(r)}</h1>${badge(r)}</div>
      <div class="grid g3 sm" style="margin:8px 0 12px">
        <div><b>Épreuve</b><br>${esc(raceName(r.race))}</div><div><b>Sexe / cat.</b><br>${esc(r.sexe || '—')} · ${esc(r.cat || '—')}</div><div><b>Départ</b><br>${hms(r.start)}</div>
        <div><b>Dernier point</b><br>${esc(r.lastCp?.name || '—')} ${r.lastTs ? hms(r.lastTs) : ''}</div><div><b>Temps de course</b><br>${dur(r.elapsed)}</div>
        <div><b>Estimation</b><br>${r.next ? esc(r.next.name) + ' ≈ ' + hm(r.eta) : '—'}${r.etaFin ? ' · arrivée ≈ ' + hm(r.etaFin) : ''}</div>
        ${r.tel ? `<div><b>Tél. urgence</b><br>${telShown.has(r.bib) ? esc(r.tel) : '•• •• •• •• ' + esc(String(r.tel).replace(/\D/g, '').slice(-2)) + ` <button class="ghost sm" data-act="tel" type="button">Afficher</button>`}</div>` : ''}${r.birth ? `<div><b>Naissance</b><br>${esc(r.birth)}</div>` : ''}
      </div>
      <div class="row" style="margin-bottom:12px">
        ${can('pointage') ? `<button class="sm" data-act="mp" type="button">Pointer</button>` : ''}
        ${can('incident') ? `<button class="sm bad" data-act="inc" type="button">Signaler en difficulté</button>` : ''}
        ${can('abandon') && !['abandon','dq','hd'].includes(r.status) ? `<button class="sm warn" data-act="ab" type="button">Abandon</button>` : ''}
        ${can('hd') && r.status !== 'hd' ? `<button class="sm ghost" data-act="hd" type="button">Hors délai</button>` : ''}
        ${can('dq') && r.status !== 'dq' ? `<button class="sm ghost" data-act="dq" type="button">Disqualifier</button>` : ''}
        ${can('abandon') && r.status === 'inscrit' ? `<button class="sm ghost" data-act="dns" type="button">Non partant</button>` : ''}
        ${r.stateDec && (can('validate') || (r.status === 'abandon' && can('abandon'))) ? `<button class="sm ghost" data-act="undo" type="button">Annuler la décision</button>` : ''}
        ${can('edit') ? `<button class="sm ghost" data-act="edit" type="button">Modifier</button>` : ''}
      </div>
      <h3>Parcours</h3><ul class="tl">${tl || '<li class="miss">Aucun point de contrôle configuré pour cette épreuve</li>'}</ul>
      ${decs || incs ? `<h3>Décisions & incidents</h3><ul class="tl">${decs}${incs}</ul>` : ''}
      <details><summary>Tous les pointages (${r.allPass.length})</summary><div class="scroll"><table class="stack"><thead><tr><th>Heure</th><th>Point</th><th>Saisi par</th><th>Contrôles</th><th></th></tr></thead><tbody>${pass}</tbody></table></div></details>`;
  });
  $('#mbody').onclick = e => {
    const a = e.target.closest('[data-act]'), ep = e.target.closest('[data-ep]'), inc = e.target.closest('[data-inc]');
    if (ep) return editPassage(ep.dataset.ep);
    if (inc) { e.preventDefault(); return incidentSheet(inc.dataset.inc); }
    if (!a) return;
    const r = R(bib);
    if (a.dataset.act === 'tel') { telShown.add(bib); audit('Téléphone d\'urgence consulté', bib); modalUpd && modalUpd(); return; }
    ({mp: () => manualPassage(bib), inc: () => incidentForm({bib, lieu: r?.next ? 'Entre ' + (r.lastCp?.name || 'départ') + ' et ' + r.next.name : ''}), ab: () => abandonForm(bib), hd: () => hdForm(bib, r?.barrier?.id || r?.next?.id), dq: () => dqForm(bib), dns: () => dnsForm(bib), edit: () => editRunner(bib),
      undo: async () => { if (await confirmDlg('Annuler la décision en cours pour le dossard ' + bib + ' ? Elle restera visible dans l\'historique.')) { cancelDecision(r.stateDec, 'Annulée depuis la fiche coureur'); toast('Décision annulée'); } }})[a.dataset.act]?.();
  };
}
document.addEventListener('click', e => {
  const rs = e.target.closest('[data-rs]');
  if (rs) { e.preventDefault(); runnerSheet(rs.dataset.rs); }
});

// ---------- feuilles papier par poste (plan B si plus de réseau)
function paperSheets(keys) {
  const cfg = C.cfg, postes = [...C.postes.values()].filter(p => !keys || keys.includes(p.key));
  if (!postes.length) return toast('Aucun poste configuré');
  const page = P => {
    const races = P.cps.map(c => ({c, r: C.raceById.get(c.race)}));
    const win = races.map(({c, r}) => { const f = r.startTs + c.kmE * r.paceMs * 0.55, l = c.cutTs || (r.startTs + c.kmE * r.paceMs * 1.5); return `<li><b>${esc(r.name)}</b> — km ${c.km}, D+ ${c.dplus} m · départ ${hm(r.startTs)} · premiers vers <b>${hm(f)}</b>, derniers vers <b>${hm(l)}</b>${c.cutTs ? ` · <b>BARRIÈRE ${hm(c.cutTs)}</b>` : ''}</li>`; }).join('');
    const ids = new Set(P.cps.map(c => c.race));
    const L = C.list.filter(r => ids.has(r.race) && r.status !== 'dns').sort((a, b) => String(a.bib).localeCompare(String(b.bib), 'fr', {numeric: true}));
    const lieu = P.cps.map(c => c.lieu).find(Boolean) || '';
    return `<section><h1>${esc(cfg.name || 'Trail Bas Verdon')} — Feuille de pointage</h1><h2>${esc(P.label)}${lieu ? ' <small>(' + esc(lieu) + ')</small>' : ''}</h2>
      <ul>${win}</ul>
      <div class="box"><b>PC course : ${esc(cfg.pcPhone || '____________________')}</b>${cfg.radio ? ' · radio ' + esc(cfg.radio) : ''}<br>
      Notez le dossard et l'heure (hh:mm) de chaque passage. Coureur en difficulté ou blessé : appelez le PC tout de suite (course, km, nature du problème). Un abandon n'est valable que dossard rendu : notez l'heure et le motif. Gardez la feuille, elle sera ressaisie au PC.</div>
      <p class="small">Bénévole : ______________________ · Téléphone : ______________ · Feuille du ${esc(cfg.date ? new Date(atTime(cfg.date, '12:00')).toLocaleDateString('fr-FR') : '')}, imprimée le ${new Date().toLocaleString('fr-FR')} — ${L.length} coureurs attendus</p>
      <table><thead><tr><th class="c">✓</th><th>Dossard</th><th>Nom Prénom</th><th>Épreuve</th><th class="h">Heure</th><th>Remarque (abandon, état…)</th></tr></thead><tbody>
      ${L.map(r => `<tr><td class="c">☐</td><td class="b">${esc(r.bib)}</td><td>${esc((r.nom || '').toUpperCase())} ${esc(r.prenom || '')}</td><td>${esc(r.raceObj?.name || '')}</td><td class="h"></td><td></td></tr>`).join('')}
      </tbody></table>
      <h3>Passages hors liste / dossards illisibles</h3><table><thead><tr><th>Dossard</th><th>Description du coureur</th><th class="h">Heure</th><th>Remarque</th></tr></thead><tbody>${'<tr><td>&nbsp;</td><td></td><td class="h"></td><td></td></tr>'.repeat(15)}</tbody></table></section>`;
  };
  const html = `<!DOCTYPE html><html lang="fr"><meta charset="utf-8"><title>Feuilles de pointage</title><style>
    body{font:11px Arial,sans-serif;margin:12px;color:#000}h1{font-size:15px;margin:0}h2{font-size:20px;margin:4px 0}h2 small{font-size:11px;font-weight:normal}h3{font-size:12px;margin:12px 0 4px}
    ul{margin:4px 0 6px;padding-left:18px}.box{border:2px solid #000;padding:6px 8px;margin:6px 0}.small{font-size:10px;color:#333}
    table{border-collapse:collapse;width:100%}th,td{border:1px solid #555;padding:3px 5px;text-align:left;height:18px}th{background:#e8e8e8}
    td.b{font-weight:bold;font-size:13px}.c{width:18px;text-align:center}.h{width:70px}thead{display:table-header-group}tr{page-break-inside:avoid}
    section{page-break-after:always}@page{size:A4;margin:10mm}</style>${postes.map(page).join('')}<script>window.onload=()=>window.print()<\/script></html>`;
  saveFile(`feuilles_pointage_${keys && keys.length === 1 ? safeId(keys[0]) : 'tous_postes'}_${C.date}.html`, html);
}

// =========================================================
//  VUES
// =========================================================
const V = {};
const alertHTML = (a, compact) => `<div class="alert p${a.p}${a.ack ? ' ack' : ''}"><span class="pr">P${a.p}</span>
  <div><b>${esc(a.title)}</b><div class="sm">${esc(a.detail)}</div>${a.ack ? `<div class="sm muted">Pris en compte par ${esc(a.ack.byLabel)} à ${hm(a.ack.at)}${a.ack.note ? ' — ' + esc(a.ack.note) : ''}</div>` : ''}</div>
  <div class="acts row">${a.bib && R(a.bib) ? `<button class="ghost sm" data-rs="${esc(a.bib)}" type="button">Fiche</button>` : ''}
  ${a.inc ? `<button class="ghost sm" data-ai="${esc(a.inc)}" type="button">Suivi</button>` : ''}
  ${!compact && a.hd && can('hd') ? `<button class="bad sm" data-ahd="${esc(a.bib)}|${esc(a.hd)}" type="button">Valider HD</button>` : ''}
  ${!compact && a.flag === 'dup' && can('edit') ? `<button class="sm warn" data-adup="${esc(a.pid)}" type="button">Annuler le doublon</button>` : ''}
  ${!compact && a.flag === 'cor' && can('validate') ? `<button class="sm ok" data-acor="${esc(a.pid)}" type="button">Valider la correction</button>` : ''}
  ${!compact && a.pid && can('edit') && a.flag !== 'dup' ? `<button class="ghost sm" data-aep="${esc(a.pid)}" type="button">Corriger</button>` : ''}
  ${!compact && a.dec ? `<button class="sm ok" data-adec="${esc(a.dec)}|${a.key.startsWith('rec') ? 'recupere' : 'securite'}" type="button">${a.key.startsWith('rec') ? 'Récupéré ✓' : 'Info transmise ✓'}</button>` : ''}
  ${!a.ack && !a.inc && !a.dec ? `<button class="ghost sm" data-ack="${esc(a.key)}" type="button">Pris en compte</button>` : ''}</div></div>`;
document.addEventListener('click', async e => {
  const t = e.target.closest('[data-ai],[data-ahd],[data-adup],[data-acor],[data-aep],[data-adec],[data-ack]'); if (!t) return;
  const d = t.dataset;
  if (d.ai) incidentSheet(d.ai);
  else if (d.ahd) { const [b, cp] = d.ahd.split('|'); hdForm(b, cp); }
  else if (d.adup) { cancelPassage(d.adup, 'Doublon'); toast('Doublon annulé'); }
  else if (d.acor) { write('update', 'passages/' + d.acor, {edited: {validated: true, validBy: me.id, validLabel: label(), validAt: Date.now()}}); audit('Correction validée', d.acor); toast('Correction validée'); }
  else if (d.aep) editPassage(d.aep);
  else if (d.adec) { const [id, f] = d.adec.split('|'); write('update', 'decisions/' + id, {[f]: true, [f + 'At']: Date.now(), [f + 'By']: label()}); audit(f === 'recupere' ? 'Coureur récupéré' : 'Sécurité informée', id); }
  else if (d.ack) ack(d.ack);
});

// ---------- Tableau de bord
V.tableau = {
  mount(el) {
    el.innerHTML = `<div class="row sb"><h1>Tableau de bord</h1><div class="legend"><span><i class="dot" style="background:var(--ok)"></i>En course</span><span><i class="dot" style="background:var(--fin)"></i>Arrivé</span><span><i class="dot" style="background:var(--warn)"></i>Retard / vérif.</span><span><i class="dot" style="background:var(--bad)"></i>Incident</span><span><i class="dot" style="background:var(--off)"></i>Abandon / DQ</span></div></div>
      <div id="dK" class="kpis"></div>
      <div class="card" style="margin-bottom:14px"><h2>Par épreuve</h2><div id="dR" class="scroll"></div></div>
      <div class="grid g2"><div class="card"><div class="row sb"><h2>Alertes</h2><a href="#suivi">Tout voir</a></div><div id="dA"></div></div>
      <div class="card"><h2>Derniers passages</h2><div id="dP" class="scroll"></div></div>
      <div class="card"><div class="row sb"><h2>Informations importantes</h2><a href="#securite">Messagerie</a></div><div id="dM"></div></div></div>`;
    el.addEventListener('click', async e => {
      const b = e.target.closest('[data-start]'); if (!b) return;
      const r = C.raceById.get(b.dataset.start);
      if (await confirmDlg(`Donner le départ de « ${r.name} » maintenant (${hms(Date.now())}) ? L'heure réelle servira de référence pour tous les temps.`)) {
        write('update', 'races/' + r.id, {startActual: Date.now()}); audit('Départ donné', r.name); toast('Départ enregistré');
      }
    });
  },
  update() {
    const k = C.counts;
    const T = (v, l, c) => `<div class="kpi ${c}"><b>${v}</b><span>${l}</span></div>`;
    $('#dK').h = T(k.inscrits, 'Inscrits', 'tq') + T(k.partants, 'Partants', 'tq') + T(k.course, 'En course', 'ok') + T(k.arrive, 'Finishers', 'fin') + T(k.abandon, 'Abandons', 'off') + T(k.dq, 'Disqualifiés', 'off') + T(k.hd, 'Hors délais', 'off') + T(k.diff, 'En difficulté', k.diff ? 'bad' : 'off');
    $('#dR').h = C.races.length ? `<table class="stack"><thead><tr><th>Épreuve</th><th>Départ</th><th>État</th><th class="r">Inscrits</th><th class="r">Partants</th><th class="r">En course</th><th class="r">Arrivés</th><th class="r">Ab.</th><th class="r">DQ</th><th class="r">HD</th><th style="width:16%">Progression</th></tr></thead><tbody>${C.races.map(r => {
      const s = C.raceStats.get(r.id), pct = s.partants ? Math.round(100 * (s.arrive + s.abandon + s.dq + s.hd) / s.partants) : 0;
      return `<tr><td><b>${esc(r.name)}</b><div class="sm muted">${esc(r.distance)} km · ${esc(r.dplus)} m D+</div></td>
      <td class="nw">${hm(r.startTs)}${r.startActual ? ' <span class="pill">réel</span>' : (can('start') && r.startTs && Date.now() > r.startTs - 72e5 && Date.now() < r.startTs + 36e5 ? ` <button class="sm" data-start="${esc(r.id)}" type="button">Donner le départ</button>` : '')}</td>
      <td><span class="st ${({avenir:'inscrit', encours:'course', terminee:'arrive'})[s.state]}">${({avenir:'À venir', encours:'En cours', terminee:'Terminée'})[s.state]}</span></td>
      <td class="r">${s.inscrits}</td><td class="r">${s.partants}</td><td class="r">${s.course}</td><td class="r">${s.arrive}</td><td class="r">${s.abandon}</td><td class="r">${s.dq}</td><td class="r">${s.hd}</td>
      <td><div class="bar"><i style="width:${pct}%"></i></div><span class="sm muted">${pct} % terminés</span></td></tr>`; }).join('')}</tbody></table>` : `<p class="muted">Aucune épreuve configurée. ${can('config') ? '<a href="#config">Configurer l\'événement</a> ou charger les données de démonstration.' : ''}</p>`;
    const al = C.alerts.filter(a => !a.ack).slice(0, 7);
    $('#dA').h = al.length ? al.map(a => alertHTML(a, true)).join('') + (C.alerts.filter(a => !a.ack).length > 7 ? `<p class="sm muted">+ ${C.alerts.filter(a => !a.ack).length - 7} autres</p>` : '') : '<p class="muted">Aucune alerte active.</p>';
    const lp = C.passages.slice(-12).reverse();
    $('#dP').h = lp.length ? `<table class="stack"><thead><tr><th>Heure</th><th>Dossard</th><th>Coureur</th><th>Point</th></tr></thead><tbody>${lp.map(p => { const r = R(p.bib); return `<tr class="click" data-rs="${esc(p.bib)}"><td>${hms(p.ts)}</td><td class="bib">${esc(p.bib)}</td><td>${fullName(r)}</td><td>${esc(C.cpById.get(p.cp)?.name || p.poste || '?')}${p.flags.length ? ' <span class="st verif">vérif.</span>' : ''}</td></tr>`; }).join('')}</tbody></table>` : '<p class="muted">Aucun passage enregistré.</p>';
    const msgs = C.messages.filter(m => m.urgent || m.to === 'tous' || m.to === role()).slice(0, 5);
    const evs = C.decisions.slice(0, 4).map(d => `<div class="msg"><span class="t">${hm(d.at)}</span><b>${esc({abandon:'Abandon', dq:'Disqualification', hd:'Hors délai', dns:'Non partant', reprise:'Annulation'}[d.type])}</b> — ${esc(d.bib)} ${fullName(R(d.bib))}</div>`).join('');
    $('#dM').h = msgs.map(m => `<div class="msg"${m.urgent ? ' style="border-left:4px solid var(--bad)"' : ''}><span class="t">${hm(m.ts)}</span><b>${esc(m.byLabel)} → ${esc((DEST.find(d => d[0] === m.to) || ['', m.to])[1])}</b><div>${esc(m.text)}</div></div>`).join('') + evs || '<p class="muted">Rien pour le moment.</p>';
  }
};

// ---------- Pointage
V.pointage = {
  mount(el) {
    el.innerHTML = `<h1>Pointage</h1><div class="grid g2">
      <div class="card"><label>Poste de pointage<select id="pPo"></select></label><button class="ghost sm" id="pPap" type="button" style="margin-top:6px">Feuille papier de secours</button>
        <form id="pF" style="margin-top:12px"><label for="pBib">Numéro de dossard</label><input id="pBib" class="bigin" inputmode="numeric" autocomplete="off" enterkeyhint="done" placeholder="—" autofocus><div id="pFb"></div>
        <div class="pad3">${[1,2,3,4,5,6,7,8,9].map(n => `<button type="button" data-k="${n}">${n}</button>`).join('')}<button type="button" data-k="del" aria-label="Effacer">⌫</button><button type="button" data-k="0">0</button><button type="submit" class="ok" style="background:var(--ok);color:#fff">✓</button></div>
        <button class="ghost" id="pScan" type="button" style="width:100%;margin-top:10px" hidden>📷 Scanner les dossards</button>
        <button class="bad" id="pSos" type="button" style="width:100%;margin-top:10px">⚠ Coureur en difficulté</button>
        <button class="ghost" id="pAb" type="button" style="width:100%;margin-top:10px" hidden>🏳 Enregistrer un abandon</button>
        <details style="margin-top:10px"><summary>Saisie différée (liste papier, appel radio)</summary><label class="chk"><input type="checkbox" id="pDef"> Utiliser cette heure</label><input id="pTs" type="time" step="1"></details></form>
        </div>
      <div class="card"><div id="pSt"></div><div class="tabs" style="margin-top:10px"><button type="button" class="on" data-pt="last">Derniers pointages</button><button type="button" data-pt="exp">Coureurs attendus</button></div><div id="pL" class="scroll"></div></div></div>
      <div class="card" id="pMsgC" hidden style="margin-top:14px"><h2>Messages du PC course</h2><div id="pMsgL"></div>
        <form id="pMsgF" class="row" style="margin-top:10px;gap:8px"><input id="pMsgT" placeholder="Message au PC course…" maxlength="300" style="flex:1"><button type="submit">Envoyer</button></form>
        <label class="chk sm" style="margin-top:6px"><input type="checkbox" id="pMsgU"> Urgent</label></div>`;
    this.tab = 'last';
    if (can('abandon') && !can('decisions')) { $('#pAb').hidden = false; $('#pAb').onclick = () => abandonForm(); }
    if (can('msg') && !can('securite')) {
      $('#pMsgC').hidden = false;
      $('#pMsgF').onsubmit = e => { e.preventDefault(); const t = $('#pMsgT').value.trim(); if (!t) return;
        write('set', 'messages/' + uid(), {to: 'pc', urgent: $('#pMsgU').checked, text: t, ts: Date.now(), by: me.id, byLabel: label(), role: role()});
        $('#pMsgT').value = ''; $('#pMsgU').checked = false; toast('Message envoyé au PC'); };
    }
    const inp = $('#pBib');
    if (canScan()) { $('#pScan').hidden = false; $('#pScan').onclick = () => { if (!$('#pPo').value) return toast('Choisissez d\'abord le poste'); startScan(b => { $('#pBib').value = b; this.submit(); const fb = $('#pFb')?.textContent || ''; const st = document.getElementById('scS'); if (st) st.textContent = fb.split('\n').slice(0, 2).join(' · '); }); }; }
    $('#pSos').hidden = !can('incident'); $('#pSos').onclick = () => incidentForm({sos: true});
    $('#pPap').onclick = () => { if ($('#pPo').value) paperSheets([$('#pPo').value]); else toast('Choisissez le poste'); };
    $('#pPo').onchange = () => { LS.set('poste', $('#pPo').value); this.update(); inp.focus(); };
    el.querySelector('.pad3').addEventListener('click', e => { const k = e.target.closest('[data-k]')?.dataset.k; if (!k) return; inp.value = k === 'del' ? inp.value.slice(0, -1) : inp.value + k; inp.focus(); });
    el.querySelectorAll('[data-pt]').forEach(b => b.onclick = () => { this.tab = b.dataset.pt; el.querySelectorAll('[data-pt]').forEach(x => x.classList.toggle('on', x === b)); this.update(); });
    $('#pTs').value = nowHMS();
    $('#pF').onsubmit = e => { e.preventDefault(); this.submit(); };
    $('#pFb').addEventListener('click', e => { const u = e.target.closest('[data-undo]'); if (u) { cancelPassage(u.dataset.undo, 'Annulé juste après la saisie'); $('#pFb').innerHTML = '<div class="fb">Pointage annulé.</div>'; inp.focus(); } });
  },
  submit() {
    const inp = $('#pBib'); const bib = safeId(inp.value); if (!bib) return;
    const poste = $('#pPo').value;
    if (!poste) return toast('Choisissez d\'abord le poste');
    const ts = $('#pDef').checked ? tsFrom($('#pTs').value) : Date.now();
    const before = R(bib);
    const dupAt = before && [...before.passed.values()].find(p => (C.cpById.get(p.cp)?.poste || p.cp) === poste);
    const allAt = before ? C.cpl.get(before.race)?.filter(c => (c.poste || c.id) === poste) || [] : [];
    const isDup = dupAt && allAt.every(c => before.passed.has(c.id));
    const {id, r, cp} = addPassage({bib, poste, ts});
    let cls = 'ok', msg = '';
    if (!r) { cls = 'bad'; msg = 'Dossard inconnu : pointage conservé et signalé au PC pour vérification.'; }
    else if (!cp) { cls = 'warn'; msg = `Ce coureur (${raceName(r.race)}) ne passe pas par ce poste : signalé au PC.`; }
    else if (isDup) { cls = 'warn'; msg = `Déjà pointé ici à ${hms(dupAt.ts)} : doublon signalé, non compté.`; }
    else if (['abandon','dq','hd'].includes(r.status)) { cls = 'warn'; msg = `Attention : coureur noté ${ST[r.status].toUpperCase()}. Prévenir le PC.`; }
    else if (cp.cutTs && ts > cp.cutTs) { cls = 'warn'; msg = `Passage après la barrière horaire (${hm(cp.cutTs)}). Prévenir la direction de course.`; }
    $('#pFb').innerHTML = `<div class="fb ${cls}"><div class="big">${esc(bib)} · ${r ? fullName(r) : 'Inconnu'}</div>
      <div>${r ? esc(raceName(r.race)) + ' · ' : ''}${esc(cp?.name || C.postes.get(poste)?.label || '')} · <b>${hms(ts)}</b>${r && r.start && cp ? ' · temps ' + dur(ts - r.start) : ''}</div>
      ${msg ? `<div style="margin-top:6px;font-weight:600">${esc(msg)}</div>` : ''}
      <div class="row" style="margin-top:8px">${r ? `<button class="ghost sm" type="button" data-rs="${esc(bib)}">Fiche</button>` : ''}<button class="ghost sm" type="button" data-undo="${esc(id)}">Annuler ce pointage</button></div></div>`;
    inp.value = ''; inp.focus();
    if (navigator.vibrate) try { navigator.vibrate(cls === 'ok' ? 40 : [80, 60, 80]); } catch {}
  },
  update() {
    const sel = $('#pPo'); if (!sel) return;
    if ($('#pMsgC') && !$('#pMsgC').hidden) {
      const ms = C.messages.filter(m => m.by === me.id || m.to === 'tous' || m.to === role() || (m.urgent && m.to !== 'pc' && m.to !== 'direction')).slice(0, 6);
      $('#pMsgL').h = ms.length ? ms.map(m => `<div class="alert ${m.urgent ? 'p1' : 'ack'}" style="margin-bottom:6px"><div><b>${m.by === me.id ? 'Vous → PC' : esc(m.byLabel || 'PC')}</b> <span class="sm muted">${hm(m.ts)}</span>${m.urgent ? ' <b class="bad">URGENT</b>' : ''}<div>${esc(m.text)}</div></div></div>`).join('') : '<p class="sm muted">Aucun message pour le moment.</p>';
    }
    const lock = myPoste();
    const list = [...C.postes.values()];
    const cur = lock || sel.value || LS.get('poste', '') || list[0]?.key || '';
    setH(sel, '<option value="">— Choisir —</option>' + list.map(p => `<option value="${esc(p.key)}"${p.key === cur ? ' selected' : ''}>${esc(p.label)} — ${esc(p.cps.map(c => C.raceById.get(c.race)?.name + ' km ' + c.km).join(' · '))}</option>`).join(''));
    sel.disabled = !!lock;
    const P = C.postes.get(cur);
    if (!P) { $('#pSt').h = '<p class="muted">Choisissez votre poste pour commencer.</p>'; $('#pL').h = ''; return; }
    const stats = P.cps.map(c => {
      const rl = C.list.filter(r => r.race === c.race);
      const passed = rl.filter(r => r.passed.has(c.id)).length;
      const expected = rl.filter(r => r.passed.has(c.id) || r.status === 'course').length;
      const last = rl.filter(r => r.passed.has(c.id)).sort((a,b) => b.passed.get(c.id).ts - a.passed.get(c.id).ts)[0];
      return `<div style="margin-bottom:8px"><div class="row sb"><b>${esc(C.raceById.get(c.race).name)}</b><span><b>${passed}</b> / ${expected} attendus</span></div><div class="bar"><i style="width:${expected ? Math.round(100 * passed / expected) : 0}%"></i></div>
        <div class="sm muted">km ${c.km} · D+ ${c.dplus}${c.cutTs ? ' · barrière ' + hm(c.cutTs) : ''}${last ? ' · dernier : ' + esc(last.bib) + ' à ' + hm(last.passed.get(c.id).ts) : ''}</div></div>`;
    }).join('');
    $('#pSt').h = `<h2>${esc(P.label)}</h2>${stats}`;
    if (this.tab === 'last') {
      const lp = C.passages.filter(p => p.poste === cur || P.cps.some(c => c.id === p.cp)).slice(-25).reverse();
      $('#pL').h = lp.length ? `<table class="stack"><thead><tr><th>Heure</th><th>Dossard</th><th>Coureur</th><th>Épreuve</th><th></th></tr></thead><tbody>${lp.map(p => { const r = R(p.bib); return `<tr class="click" data-rs="${esc(p.bib)}"><td>${hms(p.ts)}</td><td class="bib">${esc(p.bib)}</td><td>${fullName(r)}</td><td>${esc(raceName(r?.race))}</td><td>${p.flags.length ? '<span class="st verif">vérif.</span>' : ''}${p._pending ? ' <span class="pill">en attente</span>' : ''}</td></tr>`; }).join('')}</tbody></table>` : '<p class="muted">Aucun pointage à ce poste.</p>';
    } else {
      const exp = [];
      for (const c of P.cps) for (const r of C.list) if (r.race === c.race && r.status === 'course' && !r.passed.has(c.id) && c.kmE > (r.lastCp?.kmE ?? -1)) {
        const eta = (r.lastTs || r.start) + (c.kmE - (r.lastCp?.kmE || 0)) * r.pace; exp.push({r, eta});
      }
      exp.sort((a,b) => a.eta - b.eta);
      $('#pL').h = exp.length ? `<table class="stack"><thead><tr><th>Estimé</th><th>Dossard</th><th>Coureur</th><th>Dernier point</th><th>Statut</th></tr></thead><tbody>${exp.slice(0, 150).map(({r, eta}) => `<tr class="click ${rowCls(r)}" data-rs="${esc(r.bib)}"><td>${hm(eta)}</td><td class="bib">${esc(r.bib)}</td><td>${fullName(r)}</td><td>${esc(r.lastCp?.name || 'Départ')} ${hm(r.lastTs || r.start)}</td><td>${badge(r)}</td></tr>`).join('')}</tbody></table>` : '<p class="muted">Plus aucun coureur attendu à ce poste.</p>';
    }
  }
};

// ---------- scan du dossard (appareil photo, version hébergée)
const canScan = () => !!(H && navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
function loadZX() {
  if (window.ZXingBrowser) return Promise.resolve(window.ZXingBrowser);
  return new Promise((res, rej) => { const s = document.createElement('script'); s.src = 'zxing-browser.min.js'; s.onload = () => res(window.ZXingBrowser); s.onerror = rej; document.head.appendChild(s); });
}
function bibFromCode(t) {
  t = String(t || '').trim();
  if (/^[A-Za-z0-9-]{1,8}$/.test(t)) return t.replace(/^0+(?=\d)/, '');
  const m = t.match(/(?:dossard|bib|d)=?(\d{1,5})/i) || t.match(/\b(\d{1,5})\b/);
  return m ? m[1].replace(/^0+(?=\d)/, '') : '';
}
async function startScan(onBib) {
  openModal(`<h2>Scanner les dossards</h2><p class="sm muted">Visez le code-barres ou le QR code du dossard. Chaque dossard lu est pointé automatiquement ; la caméra reste ouverte pour le suivant.</p>
    <div style="position:relative;background:#000;border-radius:12px;overflow:hidden"><video id="scV" playsinline muted style="width:100%;max-height:60vh;display:block"></video><div style="position:absolute;inset:25% 12%;border:3px solid #6DBBC0;border-radius:12px;pointer-events:none"></div></div>
    <p id="scS" class="sm" style="margin-top:8px">Démarrage de la caméra…</p><button id="scX" class="ghost" type="button">Terminer</button>`);
  const v = $('#scV'), st = $('#scS'); let stop = () => {}, last = '', lastAt = 0, alive = true;
  const hit = txt => { const b = bibFromCode(txt); if (!b) return; const now = Date.now(); if (b === last && now - lastAt < 4000) return; last = b; lastAt = now; st.textContent = 'Lu : ' + b; try { navigator.vibrate && navigator.vibrate(60); } catch {} onBib(b); };
  const end = () => { alive = false; try { stop(); } catch {} };
  $('#scX').onclick = () => { end(); closeModal(); };
  const prevUpd = modalUpd; modalUpd = () => { if (!document.getElementById('scV')) end(); };
  try {
    if ('BarcodeDetector' in window) {
      const det = new BarcodeDetector({formats: ['qr_code', 'code_128', 'code_39', 'ean_13', 'itf', 'data_matrix']});
      const stream = await navigator.mediaDevices.getUserMedia({video: {facingMode: 'environment'}, audio: false});
      v.srcObject = stream; await v.play(); stop = () => stream.getTracks().forEach(t => t.stop());
      st.textContent = 'Caméra prête'; 
      const loop = async () => { if (!alive || !document.getElementById('scV')) return end(); try { const r = await det.detect(v); if (r[0]) hit(r[0].rawValue); } catch {} setTimeout(loop, 250); };
      loop();
    } else {
      const ZX = await loadZX(); const reader = new ZX.BrowserMultiFormatReader();
      const ctl = await reader.decodeFromConstraints({video: {facingMode: 'environment'}}, v, res => { if (res) hit(res.getText()); });
      stop = () => ctl.stop(); st.textContent = 'Caméra prête';
      if (!alive) end();
    }
  } catch (e) { st.textContent = 'Caméra indisponible (' + (e && (e.name || e.message) || 'erreur') + '). Autorisez la caméra pour ce site, ou tapez le dossard.'; }
}

// ---------- position GPS et partage de position des équipes terrain
const havm = (a, b) => { const R = 6371000, p1 = a[0] * Math.PI / 180, p2 = b[0] * Math.PI / 180, dp = p2 - p1, dl = (b[1] - a[1]) * Math.PI / 180; return 2 * R * Math.asin(Math.sqrt(Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2)); };
function getPos(ms) {
  return new Promise(res => { if (!navigator.geolocation) return res(null); let done = false; const t = setTimeout(() => { if (!done) { done = true; res(null); } }, ms);
    navigator.geolocation.getCurrentPosition(p => { if (done) return; done = true; clearTimeout(t); res({lat: +p.coords.latitude.toFixed(6), lon: +p.coords.longitude.toFixed(6), acc: Math.round(p.coords.accuracy)}); }, () => { if (!done) { done = true; clearTimeout(t); res(null); } }, {enableHighAccuracy: true, timeout: ms, maximumAge: 30000}); });
}
let geoWatch = null, wakeLock = null, lastSent = 0, lastPos = null;
const sharing = () => geoWatch !== null;
async function keepAwake() { try { if (navigator.wakeLock && sharing()) wakeLock = await navigator.wakeLock.request('screen'); } catch {} }
document.addEventListener('visibilitychange', () => { if (!document.hidden) keepAwake(); });
function startShare() {
  if (!navigator.geolocation) return toast('GPS indisponible sur cet appareil');
  if (sharing()) return;
  geoWatch = navigator.geolocation.watchPosition(p => {
    const now = Date.now(), pos = [+p.coords.latitude.toFixed(6), +p.coords.longitude.toFixed(6)];
    if (now - lastSent < 20000 && lastPos && havm(pos, lastPos) < 30) return;
    lastSent = now; lastPos = pos;
    write('set', 'team/' + me.id, {label: label(), role: role(), poste: myPoste(), lat: pos[0], lon: pos[1], acc: Math.round(p.coords.accuracy), ts: now});
  }, e => { toast('Position indisponible : ' + (e.code === 1 ? 'autorisez la localisation pour ce site' : e.message)); stopShare(true); }, {enableHighAccuracy: true, maximumAge: 10000, timeout: 60000});
  keepAwake(); LS.set('sharing', true); toast('Position partagée avec le PC. Gardez l\'appli ouverte à l\'écran.', 5000); dirty();
}
function stopShare(silent) {
  if (geoWatch !== null) navigator.geolocation.clearWatch(geoWatch);
  geoWatch = null; try { wakeLock && wakeLock.release(); } catch {} wakeLock = null;
  if (me.id && view('team').get(me.id)) write('delete', 'team/' + me.id);
  LS.set('sharing', false); if (!silent) toast('Partage de position arrêté'); dirty();
}
const shareBtn = () => H && navigator.geolocation ? `<button type="button" class="${sharing() ? 'ok' : 'ghost'} sm" data-share>${sharing() ? '📍 Position partagée — arrêter' : '📍 Partager ma position'}</button>` : '';
document.addEventListener('click', e => { if (e.target.closest('[data-share]')) sharing() ? stopShare() : startShare(); });

// ---------- carte (positions estimées des coureurs + équipes + incidents)
const TRK = {};
function track(rid) {
  if (TRK[rid]) return TRK[rid];
  const p = (window.PCC_TRACKS || {})[rid]; if (!p || p.length < 2) return null;
  const cum = [0]; for (let i = 1; i < p.length; i++) cum.push(cum[i - 1] + havm(p[i - 1], p[i]));
  return (TRK[rid] = {pts: p, cum, total: cum[cum.length - 1]});
}
function pointAtKm(rid, km) {
  const t = track(rid), r = C.raceById.get(rid); if (!t) return null;
  const d = Math.max(0, Math.min(1, km / (r?.distance || t.total / 1000))) * t.total;
  let lo = 0, hi = t.cum.length - 1; while (hi - lo > 1) { const m = (lo + hi) >> 1; if (t.cum[m] <= d) lo = m; else hi = m; }
  const f = (d - t.cum[lo]) / ((t.cum[hi] - t.cum[lo]) || 1), a = t.pts[lo], b = t.pts[hi];
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
}
function kmFromKmE(rid, e) {
  const L = [{km: 0, kmE: 0}, ...(C.cpl.get(rid) || []).filter(c => c.km > 0)];
  for (let i = 1; i < L.length; i++) if (e <= L[i].kmE) { const a = L[i - 1], b = L[i]; return a.km + (b.km - a.km) * ((e - a.kmE) / ((b.kmE - a.kmE) || 1)); }
  return L[L.length - 1].km;
}
function estKm(r) {
  if (!r.raceObj) return null;
  if (r.status === 'course') {
    const lastE = r.lastCp?.kmE || 0, lastTs = r.lastTs || r.start;
    let e = lastE + Math.max(0, C.now - lastTs) / r.pace;
    const cap = r.next ? r.next.kmE - 0.05 : (r.finCp?.kmE ?? e); e = Math.min(e, Math.max(lastE, cap));
    return kmFromKmE(r.race, e);
  }
  if (['abandon', 'dq', 'hd'].includes(r.status)) { const c = C.cpById.get(r.stateCp) || r.lastCp; return c ? c.km : null; }
  return null;
}

// ---------- points d'intérêt (POI) de la carte
const POICAT = [
  ['ravito','Ravitaillement','🥤','#e07b00'], ['secours','Poste de secours','➕','#d0312d'], ['acces','Accès véhicules de secours','🚑','#b3261e'],
  ['signaleur','Signaleur','🚩','#7a3fb0'], ['pc','PC / logistique','📡','#12261d'], ['parking','Parking','🅿️','#2563c9'],
  ['eau','Point d\'eau','💧','#168C94'], ['wc','Toilettes','🚻','#5a6b63'], ['danger','Passage délicat','❗','#c4161c'],
  ['croisement','Croisement / route','🚧','#e0a100'], ['photo','Photographe / public','📷','#6D9B45'], ['autre','Autre','📍','#555']];
const POIC = Object.fromEntries(POICAT.map(([k, l, e, c]) => [k, {l, e, c}]));
const poiCat = k => POIC[k] || POIC.autre;
function poiForm(pre = {}) {
  if (!can('poi')) return toast('Réservé à la direction et au PC course');
  const id = pre.id || null, p0 = id ? view('pois').get(id) || {} : pre;
  openModal(`<h2>${id ? 'Modifier le point' : 'Nouveau point d\'intérêt'}</h2><form id="fPoi" class="form">
    <label>Catégorie<select id="poCat">${opts(POICAT.map(([k, l, e]) => [k, e + ' ' + l]), p0.cat || 'ravito')}</select></label>
    <label>Nom<input id="poNom" value="${esc(p0.name || '')}" required placeholder="Ex. Ravito 1 – Saint-Julien"></label>
    <label class="full">Note (optionnel)<input id="poNote" value="${esc(p0.note || '')}" placeholder="Responsable, téléphone, horaires, matériel…"></label>
    <label>Latitude<input id="poLat" inputmode="decimal" value="${p0.lat != null ? (+p0.lat).toFixed(6) : ''}" required></label>
    <label>Longitude<input id="poLon" inputmode="decimal" value="${p0.lon != null ? (+p0.lon).toFixed(6) : ''}" required></label>
    <div class="full row"><button type="submit">Enregistrer</button>${navigator.geolocation ? '<button type="button" class="ghost" id="poGps">📍 Ma position</button>' : ''}</div></form>`);
  $('#poGps') && ($('#poGps').onclick = async e => { e.target.disabled = true; e.target.textContent = 'Position…'; const p = await getPos(8000); e.target.disabled = false; e.target.textContent = '📍 Ma position'; if (!p) return toast('Position GPS indisponible'); $('#poLat').value = p.lat.toFixed(6); $('#poLon').value = p.lon.toFixed(6); });
  $('#fPoi').onsubmit = e => {
    e.preventDefault();
    const lat = parseFloat($('#poLat').value.replace(',', '.')), lon = parseFloat($('#poLon').value.replace(',', '.'));
    if (!(Math.abs(lat) <= 90 && Math.abs(lon) <= 180)) return toast('Coordonnées invalides');
    const data = {cat: $('#poCat').value, name: $('#poNom').value.trim().slice(0, 80), note: $('#poNote').value.trim().slice(0, 300), lat, lon, by: label(), at: Date.now()};
    const k = id || 'poi_' + uid();
    write(id ? 'update' : 'set', 'pois/' + k, data);
    audit(id ? 'POI modifié' : 'POI ajouté', data.name);
    closeModal(); toast('Point enregistré');
  };
}
function poiDelete(id) {
  const p = view('pois').get(id); if (!p || !can('poi')) return;
  if (!confirm(`Supprimer le point « ${p.name} » ?`)) return;
  write('delete', 'pois/' + id); audit('POI supprimé', p.name); toast('Point supprimé');
}
// import : GPX (waypoints), KML (Placemark point), GeoJSON (points), CSV (nom;catégorie;lat;lon;note)
function guessCat(t) {
  t = norm(t || '');
  for (const [re, k] of [[/ravit|ravo|ravi/, 'ravito'], [/secour|croix|sanit|medic|pharm/, 'secours'], [/ambul|acces|evac|pompier/, 'acces'], [/signal|benev/, 'signaleur'], [/parking|park|stationn/, 'parking'], [/\beau\b|fontaine|source|water/, 'eau'], [/toilet|wc/, 'wc'], [/danger|delicat|attention|glissant|falaise/, 'danger'], [/route|croisement|traversee|carrefour|rd\d/, 'croisement'], [/photo|public|spectat/, 'photo'], [/\bpc\b|logist|depart|arrivee/, 'pc']]) if (re.test(t)) return k;
  return POIC[t] ? t : 'autre';
}
// ---------- import de fichiers géographiques : points (POI) + tracés
// formats : GPX (waypoints, traces, routes), KML, KMZ, GeoJSON, TCX, CSV
async function unzipFirst(buf, re) {        // lecteur ZIP minimal (KMZ)
  const u = new Uint8Array(buf), dv = new DataView(buf);
  let e = u.length - 22; while (e >= 0 && dv.getUint32(e, true) !== 0x06054b50) e--; if (e < 0) throw new Error('zip');
  let o = dv.getUint32(e + 16, true); const n = dv.getUint16(e + 10, true);
  for (let i = 0; i < n; i++) {
    const meth = dv.getUint16(o + 10, true), csz = dv.getUint32(o + 20, true), fl = dv.getUint16(o + 28, true), xl = dv.getUint16(o + 30, true), cl = dv.getUint16(o + 32, true), lo = dv.getUint32(o + 42, true);
    const name = new TextDecoder().decode(u.subarray(o + 46, o + 46 + fl)); o += 46 + fl + xl + cl;
    if (!re.test(name)) continue;
    const start = lo + 30 + dv.getUint16(lo + 26, true) + dv.getUint16(lo + 28, true), data = u.subarray(start, start + csz);
    if (meth === 0) return new TextDecoder().decode(data);
    const ds = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return await new Response(ds).text();
  }
  throw new Error('kml absent');
}
function simplify(pts, tol) {               // Douglas-Peucker (mètres, approx. plane)
  if (pts.length < 3) return pts;
  const k = Math.cos(pts[0][0] * Math.PI / 180) * 111320, P = pts.map(p => [p[1] * k, p[0] * 111320]);
  const keep = new Uint8Array(pts.length); keep[0] = keep[pts.length - 1] = 1; const st = [[0, pts.length - 1]];
  while (st.length) { const [i, j] = st.pop(); const [ax, ay] = P[i], [bx, by] = P[j], dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy || 1; let m = -1, md = 0;
    for (let q = i + 1; q < j; q++) { const t = Math.max(0, Math.min(1, ((P[q][0] - ax) * dx + (P[q][1] - ay) * dy) / L2)), ex = ax + t * dx - P[q][0], ey = ay + t * dy - P[q][1], d = ex * ex + ey * ey; if (d > md) { md = d; m = q; } }
    if (m > 0 && md > tol * tol) { keep[m] = 1; st.push([i, m], [m, j]); } }
  return pts.filter((_, i) => keep[i]);
}
function lineStats(pts) {
  let d = 0, up = 0, ref = null; const zs = pts.map(p => p[2]).filter(z => z != null && !isNaN(z)); if (zs.length && Math.max(...zs) - Math.min(...zs) < 1) pts = pts.map(p => [p[0], p[1]]);
  for (let i = 0; i < pts.length; i++) { if (i) d += havm(pts[i - 1], pts[i]); const z = pts[i][2]; if (z == null || isNaN(z)) continue; if (ref == null) ref = z; else if (z - ref >= 3) { up += z - ref; ref = z; } else if (ref - z >= 3) ref = z; }
  return {km: +(d / 1000).toFixed(2), dplus: ref == null ? null : Math.round(up)};
}
async function parseGeo(file) {
  const out = {points: [], lines: []}, nm = file.name.replace(/\.[^.]+$/, ''), ext = (file.name.split('.').pop() || '').toLowerCase();
  const num = v => parseFloat(String(v ?? '').replace(',', '.'));
  const buf = await file.arrayBuffer(), u8 = new Uint8Array(buf, 0, Math.min(4, buf.byteLength));
  let text = (ext === 'kmz' || (u8[0] === 0x50 && u8[1] === 0x4b)) ? await unzipFirst(buf, /\.kml$/i) : new TextDecoder().decode(buf).replace(/^\uFEFF/, '');
  const line = (name, pts) => { pts = pts.filter(p => Math.abs(p[0]) <= 90 && Math.abs(p[1]) <= 180 && !isNaN(p[0]) && !isNaN(p[1])); if (pts.length > 1) out.lines.push({name: (!name || /sans titre|untitled|^(track|trace|route|parcours|activity)$/i.test(name) ? nm : name).slice(0, 80), pts}); };
  const point = (name, lat, lon, note, catTxt) => out.points.push({name, lat: num(lat), lon: num(lon), note: note || '', cat: guessCat(catTxt || name)});
  if (/^\s*[\[{]/.test(text) || ext === 'geojson' || ext === 'json') {
    const g = JSON.parse(text), feats = g.type === 'FeatureCollection' ? g.features : g.type === 'Feature' ? [g] : [{geometry: g, properties: {}}];
    for (const f of feats || []) { const pr = f.properties || {}, n = pr.name || pr.nom || pr.title || '', gm = f.geometry; if (!gm) continue;
      const ll = c => [c[1], c[0], c[2]], C0 = gm.coordinates;
      if (gm.type === 'Point') point(n, C0[1], C0[0], pr.description || pr.note, pr.cat || pr.categorie || pr.type || n);
      else if (gm.type === 'MultiPoint') C0.forEach(c => point(n, c[1], c[0], pr.description, n));
      else if (gm.type === 'LineString') line(n, C0.map(ll));
      else if (gm.type === 'MultiLineString') C0.forEach(l => line(n, l.map(ll)));
      else if (gm.type === 'Polygon') line(n, C0[0].map(ll));
      else if (gm.type === 'MultiPolygon') C0.forEach(pg => line(n, pg[0].map(ll))); }
  } else if (/^\s*</.test(text)) {
    const x = new DOMParser().parseFromString(text, 'application/xml');
    if (x.getElementsByTagName('parsererror').length) throw new Error('xml');
    const kids = (n, tag) => [...n.getElementsByTagName(tag)], tx = (n, tag) => n.getElementsByTagName(tag)[0]?.textContent?.trim() || '';
    const own = (n, tag) => [...n.children].find(c => c.localName === tag)?.textContent?.trim() || '';
    const docName = tx(x, 'metadata') ? own(x.getElementsByTagName('metadata')[0], 'name') : '';
    // GPX
    for (const w of kids(x, 'wpt')) point(own(w, 'name'), w.getAttribute('lat'), w.getAttribute('lon'), own(w, 'desc') || own(w, 'cmt'), own(w, 'type') + ' ' + own(w, 'sym') + ' ' + own(w, 'name'));
    const gp = p => [num(p.getAttribute('lat')), num(p.getAttribute('lon')), num(own(p, 'ele'))];
    for (const t of kids(x, 'trk')) line(own(t, 'name') || docName, kids(t, 'trkpt').map(gp));
    for (const r of kids(x, 'rte')) line(own(r, 'name') || docName, kids(r, 'rtept').map(gp));
    // TCX
    const tps = kids(x, 'Trackpoint').filter(t => t.getElementsByTagName('LatitudeDegrees')[0]);
    if (tps.length) line(tx(x, 'Name') || tx(x, 'Id') || nm, tps.map(t => [num(tx(t, 'LatitudeDegrees')), num(tx(t, 'LongitudeDegrees')), num(tx(t, 'AltitudeMeters'))]));
    // KML
    const kc = s => s.trim().split(/\s+/).map(c => { const [lo, la, z] = c.split(',').map(num); return [la, lo, z]; });
    for (const pm of kids(x, 'Placemark')) { const n = own(pm, 'name'), d = own(pm, 'description').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);
      for (const pt of kids(pm, 'Point')) { const [la, lo] = [kc(tx(pt, 'coordinates'))[0][0], kc(tx(pt, 'coordinates'))[0][1]]; point(n, la, lo, d, n); }
      for (const ls of kids(pm, 'LineString')) line(n || docName, kc(tx(ls, 'coordinates')));
      for (const pg of kids(pm, 'outerBoundaryIs')) line(n, kc(tx(pg, 'coordinates')));
      const gx = kids(pm, 'gx:coord'); if (gx.length) line(n, gx.map(c => { const [lo, la, z] = c.textContent.trim().split(/\s+/).map(num); return [la, lo, z]; })); }
  } else {
    const lines = text.split(/\r?\n/).filter(l => l.trim()); if (!lines.length) return out;
    const sep = (lines[0].match(/;/g) || []).length >= (lines[0].match(/,/g) || []).length ? ';' : ',';
    const rows = lines.map(l => l.split(sep).map(c => c.trim().replace(/^"|"$/g, '')));
    let h = rows[0].map(c => norm(c)); const hasH = h.some(c => /^(lat|nom|name)/.test(c)); if (!hasH) h = ['nom', 'categorie', 'lat', 'lon', 'note'];
    const ix = re => h.findIndex(c => re.test(c));
    const iN = ix(/^(nom|name|libel)/), iC = ix(/^(cat|type)/), iLa = ix(/^lat/), iLo = ix(/^(lon|lng)/), iNo = ix(/^(note|desc|comm)/);
    for (const r of rows.slice(hasH ? 1 : 0)) point(r[iN] || '', r[iLa], r[iLo], iNo >= 0 ? r[iNo] : '', (r[iC] || '') + ' ' + (r[iN] || ''));
  }
  out.points = out.points.filter(p => Math.abs(p.lat) <= 90 && Math.abs(p.lon) <= 180 && !isNaN(p.lat) && !isNaN(p.lon) && !(p.lat === 0 && p.lon === 0))
    .map(p => ({...p, name: (p.name || POIC[p.cat].l).slice(0, 80), note: String(p.note || '').slice(0, 300)}));
  out.lines = out.lines.map(l => { const st = lineStats(l.pts); let tol = 4, sp = simplify(l.pts, tol); while (sp.length > 4000) sp = simplify(l.pts, tol *= 2);
    return {name: l.name, ...st, pts: sp.map(p => [+p[0].toFixed(6), +p[1].toFixed(6)])}; });
  return out;
}
const TRCOLS = [['#e4572e', 'Orange'], ['#d0312d', 'Rouge'], ['#e83e8c', 'Rose'], ['#7a3fb0', 'Violet'], ['#2563c9', 'Bleu'], ['#00a3e0', 'Bleu ciel'], ['#168C94', 'Turquoise'], ['#6D9B45', 'Vert'], ['#174D3A', 'Vert foncé'], ['#e0a100', 'Jaune'], ['#8b5a2b', 'Marron'], ['#12261d', 'Noir']];
async function poiImport(file) {
  if (!can('poi')) return;
  let g; try { g = await parseGeo(file); } catch (e) { return toast('Fichier illisible ou format non reconnu'); }
  if (!g.points.length && !g.lines.length) return toast('Aucun point ni tracé trouvé dans ce fichier');
  const ex = [...view('pois').values()];
  const dup = p => ex.some(e => norm(e.name) === norm(p.name) && Math.abs(e.lat - p.lat) < 2e-4 && Math.abs(e.lon - p.lon) < 2e-4);
  const nw = g.points.filter(p => !dup(p)), nT = view('traces').size;
  const tex = [...view('traces').values()], tdup = l => tex.some(t => norm(t.name) === norm(l.name) && Math.abs((t.km || 0) - l.km) < 0.05);
  openModal(`<h2>Importer « ${esc(file.name)} »</h2><form id="fGi" class="form">
    ${g.lines.map((l, i) => `<div class="full card" style="padding:10px"><label class="chk"><input type="checkbox" data-gl="${i}"${tdup(l) ? '' : ' checked'}> Tracé${tdup(l) ? ' <b>(déjà importé)</b>' : ''} · ${l.km} km${l.dplus != null ? ' · ' + l.dplus + ' m D+' : ''} · ${l.pts.length} points</label>
      <div class="row" style="gap:8px;margin-top:6px"><input data-gn="${i}" value="${esc(l.name)}" style="flex:1;min-width:160px"><select data-gc="${i}">${opts(TRCOLS, TRCOLS[(nT + i) % TRCOLS.length][0])}</select></div></div>`).join('')}
    ${g.points.length ? `<label class="chk full"><input type="checkbox" id="giP" ${nw.length ? 'checked' : 'disabled'}> ${nw.length} point(s) d'intérêt${g.points.length - nw.length ? ` (${g.points.length - nw.length} déjà présent(s), ignoré(s))` : ''}</label>
      <div class="full sm muted">${nw.slice(0, 12).map(p => poiCat(p.cat).e + ' ' + esc(p.name)).join(' · ')}${nw.length > 12 ? ' …' : ''}</div>` : ''}
    <div class="full"><button type="submit">Importer</button></div></form>`);
  $('#fGi').onsubmit = e => {
    e.preventDefault(); let nl = 0, np = 0; const q = s => $('#fGi').querySelector(s);
    g.lines.forEach((l, i) => { if (!q(`[data-gl="${i}"]`).checked) return; nl++;
      write('set', 'traces/trc_' + uid(), {name: q(`[data-gn="${i}"]`).value.trim().slice(0, 80) || l.name, color: q(`[data-gc="${i}"]`).value, km: l.km, dplus: l.dplus, pts: JSON.stringify(l.pts), src: file.name.slice(0, 80), by: label(), at: Date.now()}); });
    if ($('#giP')?.checked) for (const p of nw) { np++; write('set', 'pois/poi_' + uid(), {...p, by: label(), at: Date.now()}); }
    audit('Import carte', `${file.name} : ${nl} tracé(s), ${np} point(s)`);
    closeModal(); toast(`${nl} tracé(s) et ${np} point(s) importé(s)`);
    const v = V.carte; if (v && !v.off && v.o) { if (nl) v.o.traces = true; if (np) v.o.poi = true; v.fitNext = true; LS.set('mapOpts2', v.o); }
  };
}
function traceEdit(id) {
  const t = view('traces').get(id); if (!t || !can('poi')) return;
  openModal(`<h2>Tracé importé</h2><form id="fTr" class="form"><label class="full">Nom<input id="trN" value="${esc(t.name)}"></label><label>Couleur<select id="trC">${opts(TRCOLS, t.color)}</select></label>
    <div class="full row"><button type="submit">Enregistrer</button><button type="button" class="ghost" id="trX">📤 Exporter en GPX</button><button type="button" class="bad" id="trD">Supprimer</button></div></form>`);
  $('#fTr').onsubmit = e => { e.preventDefault(); write('update', 'traces/' + id, {name: $('#trN').value.trim().slice(0, 80) || t.name, color: $('#trC').value}); closeModal(); toast('Tracé enregistré'); };
  $('#trD').onclick = () => { if (!confirm(`Supprimer le tracé « ${t.name} » ?`)) return; write('delete', 'traces/' + id); audit('Tracé supprimé', t.name); closeModal(); toast('Tracé supprimé'); };
  $('#trX').onclick = () => { const x = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;'); let pts = []; try { pts = JSON.parse(t.pts); } catch {}
    saveFile(safeId(t.name || 'trace') + '.gpx', `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="PC Course TBV" xmlns="http://www.topografix.com/GPX/1/1"><trk><name>${x(t.name)}</name><trkseg>\n` + pts.map(p => `<trkpt lat="${p[0]}" lon="${p[1]}"/>`).join('\n') + '\n</trkseg></trk></gpx>\n'); };
}
function poiExportGpx() {
  const ps = [...view('pois').values()]; if (!ps.length) return toast('Aucun point à exporter');
  const x = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const gpx = `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="PC Course TBV" xmlns="http://www.topografix.com/GPX/1/1">\n` + ps.map(p => `<wpt lat="${(+p.lat).toFixed(6)}" lon="${(+p.lon).toFixed(6)}"><name>${x(p.name)}</name>${p.note ? `<desc>${x(p.note)}</desc>` : ''}<type>${x(poiCat(p.cat).l)}</type></wpt>`).join('\n') + '\n</gpx>\n';
  saveFile('points_interet_TBV.gpx', gpx);
}
const LVLCOL = {course: '#23874a', retard: '#e07b00', verif: '#e07b00', urgence: '#d0312d', arrive: '#2f6fd6'};
const RACECOL = {'maratrail-du-lac': '#174D3A', 'trail-des-cretes': '#168C94', 'trail-des-oeufs': '#6D9B45'};
const raceCol = id => (view('cfg').get('mapColors') || {})[id] || RACECOL[id] || '#555';
V.carte = {
  mount(el) {
    if (!H || !window.L) { el.innerHTML = `<h1>Carte</h1><div class="card"><p>La carte en direct est disponible dans la version en ligne : <b>pc-course-tbv.netlify.app</b>.</p></div>`; this.off = true; return; }
    this.off = false;
    const sel = Object.assign({runners: true, team: true, inc: true, off: false, poi: true, traces: true, tracks: false, races: {}}, LS.get('mapOpts2', {}));
    this.o = sel; this.addMode = null;
    el.innerHTML = `<div class="row sb"><h1>Carte</h1><div class="row" id="mShare"></div></div>
      <details class="mapOpts"${innerWidth > 760 ? ' open' : ''}><summary>Affichage (calques)</summary><div class="row" id="mOpts" style="gap:14px;padding-top:6px"></div></details>
      <div class="row" id="mRace" style="margin-bottom:8px;gap:6px"></div>
      ${can('poi') ? `<div class="row" id="mPoi" style="margin-bottom:8px;gap:8px"><button type="button" class="sm" data-pa>＋ Ajouter un point</button><button type="button" class="sm ghost" data-pi>📥 Importer un fichier (GPX, KML…)</button><button type="button" class="sm ghost" data-px>📤 Exporter les points (GPX)</button><input type="file" id="poiF" hidden><span class="sm muted" id="mPoiHint"></span></div><div class="row" id="mTr" style="margin-bottom:8px;gap:6px"></div>` : ''}<div id="mTrPal" class="trPal" hidden></div>
      <div id="map" style="height:max(420px,calc(100vh - 320px));border-radius:14px;border:1px solid var(--line);z-index:1"></div>
      <p class="sm muted" style="margin-top:8px">Fond de carte : Plan IGN, topo, photo aérienne ou OpenStreetMap (bouton en haut à droite). Points d'intérêt : ajoutez-les en touchant la carte. Import : GPX (traces, routes, waypoints), KML / KMZ (Google My Maps, Google Earth), GeoJSON, TCX (Garmin) ou CSV (nom ; catégorie ; lat ; lon ; note). Coureurs : positions <b>estimées</b> depuis le dernier pointage. Équipes terrain : position GPS réelle.</p>`;
    const map = this.map = L.map(el.querySelector('#map'), {zoomControl: true, preferCanvas: true}).setView([43.742, 5.905], 13);   // Gréoux-les-Bains / lac d'Esparron
    const wm = layer => `https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=${layer}&STYLE=normal&TILEMATRIXSET=PM&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}&FORMAT=`;
    const plan = L.tileLayer(wm('GEOGRAPHICALGRIDSYSTEMS.PLANIGNV2') + 'image/png', {maxZoom: 18, attribution: '© IGN – Plan IGN'}).addTo(map);
    const photo = L.tileLayer(wm('ORTHOIMAGERY.ORTHOPHOTOS') + 'image/jpeg', {maxZoom: 19, attribution: '© IGN – photographies aériennes'});
    const topo = L.tileLayer('https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', {maxZoom: 17, subdomains: 'abc', attribution: '© OpenTopoMap (CC-BY-SA), © OpenStreetMap'});
    const osm = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {maxZoom: 19, attribution: '© OpenStreetMap'});
    L.control.layers({'Plan IGN': plan, 'Topo (relief et sentiers)': topo, 'Photo aérienne': photo, 'OpenStreetMap': osm}, null, {position: 'topright'}).addTo(map);
    // si le fond IGN ne répond pas, bascule automatique sur la carte topo
    let ok = 0, ko = 0;
    plan.on('tileload', () => ok++);
    plan.on('tileerror', () => { if (++ko === 6 && !ok && map.hasLayer(plan)) { map.removeLayer(plan); topo.addTo(map); toast('Fond IGN indisponible : carte topo affichée'); } });
    L.control.scale({imperial: false}).addTo(map);
    this.lTrack = L.layerGroup().addTo(map); this.lCp = L.layerGroup().addTo(map); this.lTrace = L.layerGroup().addTo(map); this.lPoi = L.layerGroup().addTo(map); this.lRun = L.layerGroup().addTo(map); this.lTeam = L.layerGroup().addTo(map); this.lInc = L.layerGroup().addTo(map);
    // POI : ajout en touchant la carte, déplacement, import / export
    const setMode = m => { this.addMode = m; el.querySelector('#map').style.cursor = m ? 'crosshair' : ''; const h = $('#mPoiHint'); if (h) h.textContent = m ? (m === 'add' ? '👉 Touchez la carte à l\'endroit du point (Échap pour annuler)' : '👉 Touchez le nouvel emplacement du point') : ''; };
    this.setMode = setMode;
    map.on('click', e => { const m = this.addMode; if (!m) return; setMode(null); const lat = +e.latlng.lat.toFixed(6), lon = +e.latlng.lng.toFixed(6);
      if (m === 'add') poiForm({lat, lon}); else { write('update', 'pois/' + m, {lat, lon}); audit('POI déplacé', view('pois').get(m)?.name || m); toast('Point déplacé'); } });
    const pz = el.querySelector('#mPoi');
    if (pz) { pz.addEventListener('click', e => { const t = e.target.closest('button'); if (!t) return;
        if ('pa' in t.dataset) setMode(this.addMode ? null : 'add'); if ('pi' in t.dataset) $('#poiF').click(); if ('px' in t.dataset) poiExportGpx(); });
      el.querySelector('#mTr').addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; const d = b.dataset, ts = view('traces');
        if (d.tc) { const t = ts.get(d.tc); this.openPal('trace', d.tc, t?.name || '', t?.color); }
        else if (d.tz) traceEdit(d.tz);
        else if (d.td) { const t = ts.get(d.td); if (t && confirm(`Supprimer le tracé « ${t.name} » ?`)) { write('delete', 'traces/' + d.td); audit('Tracé supprimé', t.name); toast('Tracé supprimé'); } }
        else if ('tdall' in d && confirm(`Supprimer les ${ts.size} tracés importés ?`)) { for (const k of ts.keys()) write('delete', 'traces/' + k); audit('Tracés supprimés', ts.size + ' tracés'); toast('Tracés supprimés'); } });
      $('#poiF').onchange = e => { const f = e.target.files[0]; e.target.value = ''; if (f) poiImport(f); }; }
    if (this.onKey) document.removeEventListener('keydown', this.onKey);
    this.onKey = e => { if (e.key === 'Escape' && this.addMode) setMode(null); }; document.addEventListener('keydown', this.onKey);
    this.mk = new Map(); this.drawn = ''; this.pdrawn = ''; this.tdrawn = '';
    const pal = el.querySelector('#mTrPal');
    const openPal = (kind, id, name, cur) => { if (!pal.hidden && pal.dataset.id === id) { pal.hidden = true; return; }
      pal.dataset.id = id; pal.dataset.kind = kind; pal.hidden = false;
      pal.innerHTML = `<span class="sm"><b>${esc(name)}</b> — choisissez une couleur :</span><div class="row" style="gap:8px;margin-top:6px">` + TRCOLS.map(([c, n]) => `<button type="button" class="trSw${cur === c ? ' on' : ''}" data-sw="${c}" title="${n}" style="background:${c}"></button>`).join('') + `</div>`; };
    this.openPal = openPal;
    pal.addEventListener('click', e => { const b = e.target.closest('[data-sw]'); if (!b) return; const id = pal.dataset.id, c = b.dataset.sw;
      if (pal.dataset.kind === 'race') { write('set', 'cfg/mapColors', {...(view('cfg').get('mapColors') || {}), [id]: c}); audit('Couleur de course', id + ' ' + c); }
      else write('update', 'traces/' + id, {color: c});
      pal.hidden = true; toast('Couleur modifiée'); });
    const rc = el.querySelector('#mRace');
    rc.addEventListener('click', e => { const b = e.target.closest('[data-rc]'); if (!b) return; const id = b.dataset.rc, r = C.raceById.get(id) || OFFICIAL.races.find(x => x.id === id); openPal('race', id, r?.name || id, raceCol(id)); });
    rc.addEventListener('change', e => { const t = e.target; if (!t.dataset.rv) return; this.o.races[t.dataset.rv] = t.checked; if (t.checked) this.o.tracks = true; LS.set('mapOpts2', this.o); this.drawn = ''; this.update(); });
    el.querySelector('#mOpts').addEventListener('change', e => {
      const t = e.target; if (t.dataset.o) this.o[t.dataset.o] = t.checked; if (t.dataset.r) this.o.races[t.dataset.r] = t.checked;
      LS.set('mapOpts2', this.o); this.drawn = ''; this.update();
    });
    map.on('popupopen', e => { const pe = e.popup.getElement(); if (pe) pe.onclick = ev => { const t = ev.target.closest('[data-rs],[data-ai],[data-pe],[data-pm],[data-pd],[data-te]'); if (!t) return; const d = t.dataset;
      if (d.rs) runnerSheet(d.rs); else if (d.ai) incidentSheet(d.ai); else { map.closePopup(); if (d.te) traceEdit(d.te); else if (d.pe) poiForm({id: d.pe}); else if (d.pm) setMode(d.pm); else poiDelete(d.pd); } }; });
    setTimeout(() => map.invalidateSize(), 60);
    this.fitted = false;
  },
  update() {
    if (this.off) return;
    $('#mShare').h = shareBtn();
    const o = this.o, raceOn = id => o.races[id] !== false;
    const rlist = C.races.length ? C.races : OFFICIAL.races, cc = can('config');
    $('#mRace').h = `<span class="sm muted">Courses :</span>` + rlist.map(r => `<span class="trChip">${cc ? `<button type="button" class="trCol" title="Changer la couleur" data-rc="${esc(r.id)}" style="background:${raceCol(r.id)}"></button>` : `<span class="trCol" style="background:${raceCol(r.id)};display:inline-block"></span>`}${esc(r.name)}<span class="muted"> ${r.distance ?? ''} km${r.dplus ? ' · ' + r.dplus + ' m D+' : ''}</span><label class="trEye" title="Afficher le tracé"><input type="checkbox" data-rv="${esc(r.id)}"${o.tracks && raceOn(r.id) ? ' checked' : ''}></label></span>`).join('');
    $('#mOpts').h = [['poi', 'Points d\'intérêt'], ...(view('traces').size ? [['traces', 'Tracés importés']] : []), ['tracks', 'Tracés officiels & postes']].map(([k, l]) => `<label class="chk"><input type="checkbox" data-o="${k}"${o[k] ? ' checked' : ''}>${l}</label>`).join('')
      + [['runners', 'Coureurs'], ['off', 'Abandons / HD / DQ'], ['team', 'Équipes terrain'], ['inc', 'Incidents']].map(([k, l]) => `<label class="chk"><input type="checkbox" data-o="${k}"${o[k] ? ' checked' : ''}>${l}</label>`).join('');
    // tracés et points de contrôle (redessinés seulement si les épreuves changent)
    const sig = o.tracks + JSON.stringify(view('cfg').get('mapColors') || {}) + rlist.map(r => r.id + raceOn(r.id) + (C.cpl.get(r.id) || []).map(c => c.id + c.km).join()).join('|');
    if (sig !== this.drawn) {
      this.drawn = sig; this.lTrack.clearLayers(); this.lCp.clearLayers(); const all = [];
      // tracés officiels toujours affichés, même si les épreuves ne sont pas encore chargées
      const ids = o.tracks ? [...new Set([...C.races.map(r => r.id), ...Object.keys(window.PCC_TRACKS || {})])] : [];
      for (const id of ids) { const t = track(id); if (!t || !raceOn(id)) continue; const nm = C.raceById.get(id)?.name || OFFICIAL.races.find(r => r.id === id)?.name || id; L.polyline(t.pts, {color: raceCol(id), weight: 4, opacity: .85}).bindTooltip(nm, {sticky: true}).addTo(this.lTrack); all.push(...t.pts); }
      const seen = new Set();
      if (o.tracks) for (const r of C.races) if (raceOn(r.id)) for (const c of C.cpl.get(r.id) || []) {
        if (c.type === 'depart') continue;
        const k = c.poste || c.id; if (seen.has(k)) continue; seen.add(k);
        const ll = pointAtKm(r.id, c.km); if (!ll) continue;
        const races = [...C.postes.get(k)?.cps || [c]].map(x => C.raceById.get(x.race)?.name + ' km ' + x.km + (x.cutTs ? ' (barrière ' + hm(x.cutTs) + ')' : '')).join('<br>');
        L.circleMarker(ll, {radius: 9, color: '#12261d', weight: 3, fillColor: '#fff', fillOpacity: 1}).bindTooltip(esc(c.type === 'arrivee' ? 'Parc Morelon – départ / arrivée' : c.name), {permanent: true, direction: 'right', offset: [10, 0], className: 'cpTip'}).bindPopup(`<b>${esc(c.name)}</b><br>${races}`).addTo(this.lCp);
      }
      if (!this.fitted && all.length) { this.map.fitBounds(L.latLngBounds(all).pad(0.05)); this.fitted = true; }
    }
    // points d'intérêt
    const ps = view('pois'), psig = o.poi + [...ps].map(([k, p]) => k + p.lat + p.lon + p.cat + p.name + p.note).join('|');
    if (psig !== this.pdrawn) {
      this.pdrawn = psig; this.lPoi.clearLayers();
      if (o.poi) for (const [k, p] of ps) {
        if (p.lat == null) continue; const c = poiCat(p.cat);
        L.marker([p.lat, p.lon], {icon: L.divIcon({className: 'poiIco', html: `<span style="background:${c.c}">${c.e}</span>`, iconSize: [30, 30], iconAnchor: [15, 15]}), title: p.name})
          .bindTooltip(esc(p.name), {direction: 'top', offset: [0, -14]})
          .bindPopup(`<b>${c.e} ${esc(p.name)}</b><br><span class="muted">${esc(c.l)}</span>${p.note ? '<br>' + esc(p.note) : ''}<br><a href="https://www.google.com/maps/dir/?api=1&destination=${p.lat},${p.lon}" target="_blank" rel="noopener">Itinéraire</a> · <span class="muted">${(+p.lat).toFixed(5)}, ${(+p.lon).toFixed(5)}</span>`
            + (can('poi') ? `<div class="row" style="gap:6px;margin-top:6px"><button class="sm" type="button" data-pe="${esc(k)}">Modifier</button><button class="sm ghost" type="button" data-pm="${esc(k)}">Déplacer</button><button class="sm bad" type="button" data-pd="${esc(k)}">Supprimer</button></div>` : '')).addTo(this.lPoi);
      }
    }
    // tracés importés
    const ts = view('traces'), tsig = o.traces + [...ts].map(([k, t]) => k + t.name + t.color + (t.pts || '').length).join('|');
    if (tsig !== this.tdrawn) {
      this.tdrawn = tsig; this.lTrace.clearLayers(); const all = [];
      if (o.traces) for (const [k, t] of ts) { let pts; try { pts = JSON.parse(t.pts); } catch { continue; } if (!pts?.length) continue; all.push(...pts);
        L.polyline(pts, {color: t.color || '#e4572e', weight: 4, opacity: .9}).bindTooltip(esc(t.name), {sticky: true})
          .bindPopup(`<b>${esc(t.name)}</b><br>${t.km ?? '?'} km${t.dplus != null ? ' · ' + t.dplus + ' m D+' : ''}<br><span class="muted sm">Importé de ${esc(t.src || '?')}</span>` + (can('poi') ? `<br><button class="sm" type="button" data-te="${esc(k)}" style="margin-top:6px">Modifier / exporter / supprimer</button>` : '')).addTo(this.lTrace); }
      const tl = $('#mTr');
      if (tl) { tl.h = ts.size ? `<span class="sm muted">Tracés importés :</span>` + [...ts].map(([k, t]) => `<span class="trChip"><button type="button" class="trCol" title="Changer la couleur" data-tc="${esc(k)}" style="background:${esc(t.color || '#e4572e')}"></button>${esc(t.name)}<span class="muted"> ${t.km ?? ''} km</span><button type="button" title="Modifier" data-tz="${esc(k)}">✏️</button><button type="button" title="Supprimer" class="trDel" data-td="${esc(k)}">✕</button></span>`).join('') + (ts.size > 1 ? `<button type="button" class="sm ghost" data-tdall>Tout supprimer</button>` : '') : ''; }
      if (this.fitNext && all.length) { this.map.fitBounds(L.latLngBounds(all).pad(0.08)); this.fitNext = false; }
    }
    if (this.fitNext && o.poi && view('pois').size) { this.map.fitBounds(L.latLngBounds([...view('pois').values()].map(p => [p.lat, p.lon])).pad(0.15), {maxZoom: 15}); this.fitNext = false; }
    // coureurs (position estimée)
    const live = new Set();
    if (o.runners) for (const r of C.list) {
      if (!raceOn(r.race)) continue;
      const isOff = ['abandon', 'dq', 'hd'].includes(r.status);
      if (!(r.status === 'course' || (isOff && o.off))) continue;
      const km = estKm(r); if (km == null) continue; const ll = pointAtKm(r.race, km); if (!ll) continue;
      const col = isOff ? '#8a8f8c' : LVLCOL[r.level] || LVLCOL.course;
      let m = this.mk.get(r.bib);
      if (!m) { m = L.circleMarker(ll, {radius: 6, weight: 1.5, color: '#fff', fillOpacity: .95}).addTo(this.lRun); this.mk.set(r.bib, m); }
      m.setLatLng(ll); m.setStyle({fillColor: col, radius: r.level === 'urgence' ? 9 : r.level === 'retard' ? 7 : 6});
      m._pcc = r.bib; live.add(r.bib);
      m.bindPopup(() => { const x = R(m._pcc); return x ? `<b>${esc(x.bib)} · ${esc((x.nom || '').toUpperCase())} ${esc(x.prenom || '')}</b><br>${esc(raceName(x.race))} · ${esc(ST[x.status])}<br>Dernier pointage : ${esc(x.lastCp?.name || 'départ')} ${hm(x.lastTs || x.start)}<br>Position estimée : km ${(estKm(x) || 0).toFixed(1)}${x.next ? '<br>Prochain : ' + esc(x.next.name) + ' ≈ ' + hm(x.eta) : ''}<br><button class="sm" data-rs="${esc(x.bib)}" type="button" style="margin-top:6px">Fiche coureur</button>` : ''; });
    }
    for (const [b, m] of this.mk) if (!live.has(b)) { this.lRun.removeLayer(m); this.mk.delete(b); }
    // équipes terrain
    this.lTeam.clearLayers();
    if (o.team) for (const [id, t] of view('team')) {
      if (t.lat == null) continue; const age = C.now - (t.ts || 0); if (age > 3 * 3600e3) continue;
      const stale = age > 5 * 60000;
      L.marker([t.lat, t.lon], {icon: L.divIcon({className: 'teamIco', html: `<span class="${stale ? 'stale' : ''}">${esc(t.label || 'Équipe')}</span>`, iconSize: null})})
        .bindPopup(`<b>${esc(t.label || '')}</b><br>${esc(ROLES[t.role] || '')}${t.poste ? ' · ' + esc(t.poste) : ''}<br>Position il y a ${durS(age)} (précision ${esc(t.acc ?? '?')} m)`).addTo(this.lTeam);
    }
    // incidents ouverts
    this.lInc.clearLayers();
    if (o.inc) for (const i of C.incidents) {
      if (i.state === 'resolu') continue;
      let ll = i.lat != null ? [i.lat, i.lon] : null, approx = false;
      if (!ll && i.bib) { const r = R(i.bib); const km = r && estKm(r); if (km != null) { ll = pointAtKm(r.race, km); approx = true; } }
      if (!ll) continue;
      L.marker(ll, {icon: L.divIcon({className: 'incIco', html: '<span>⚠</span>', iconSize: [30, 30]}), zIndexOffset: 1000})
        .bindPopup(`<b>${esc(i.type)}</b>${i.bib ? ' — ' + esc(i.bib) : ''}<br>${esc(i.lieu || '')}<br>${esc(i.desc || '')}<br><i>${approx ? 'Position estimée du coureur' : 'Position GPS du signalement'}</i><br><button class="sm" data-ai="${esc(i.id)}" type="button" style="margin-top:6px">Suivi de l'incident</button>`).addTo(this.lInc);
    }
  }
};

// ---------- Suivi live
V.suivi = {
  mount(el) {
    el.innerHTML = `<h1>Suivi live</h1>
      <div class="card" style="margin-bottom:14px"><div class="row sb"><h2>Alertes <span id="sAc" class="pill"></span></h2><label class="chk"><input type="checkbox" id="sShow"> Afficher les alertes prises en compte</label></div>
      <p class="sm muted">Un retard de pointage déclenche une vérification, jamais un abandon automatique.</p><div id="sA"></div></div>
      <div class="card"><div class="form" style="margin-bottom:10px"><label>Recherche<input id="sQ" placeholder="Dossard, nom, prénom"></label><label>Épreuve<select id="sR"></select></label>
      <label>Afficher<select id="sF">${opts([['course','En course'],['alerte','Avec alerte'],['tous','Tous les coureurs']])}</select></label></div><div id="sT" class="tbl"></div></div>`;
    ['sQ','sR','sF','sShow'].forEach(i => $('#' + i).addEventListener('input', () => this.update()));
  },
  update() {
    const rs = $('#sR'), rv = rs.value; setH(rs, '<option value="">Toutes</option>' + opts(C.races.map(r => [r.id, r.name]), rv));
    const show = $('#sShow').checked;
    const al = C.alerts.filter(a => show || !a.ack);
    $('#sAc').textContent = C.alerts.filter(a => !a.ack).length + ' active(s)';
    $('#sA').h = al.length ? al.slice(0, 80).map(a => alertHTML(a)).join('') : '<p class="muted">Aucune alerte.</p>';
    const q = norm($('#sQ').value), f = $('#sF').value;
    let L = C.list.filter(r => (!rv || r.race === rv) && (f === 'tous' || (f === 'course' ? r.status === 'course' : ['urgence','retard','verif'].includes(r.level))) && (!q || norm(r.bib + ' ' + r.nom + ' ' + r.prenom).includes(q)));
    const lv = {urgence:0, retard:1, verif:2};
    L.sort((a,b) => (lv[a.level] ?? 3) - (lv[b.level] ?? 3) || (b.since || 0) - (a.since || 0));
    $('#sT').h = `<table class="stack"><thead><tr><th>Dossard</th><th>Nom</th><th class="hide-m">Épreuve</th><th>Dernier point</th><th>Heure</th><th>Temps course</th><th>Depuis pointage</th><th>Prochain point (estimé)</th><th>Statut</th></tr></thead><tbody>${L.slice(0, 400).map(r => `<tr class="click ${rowCls(r)}" data-rs="${esc(r.bib)}"><td class="bib">${esc(r.bib)}</td><td>${fullName(r)}</td><td class="hide-m">${esc(raceName(r.race))}</td><td>${esc(r.lastCp?.name || (r.started ? 'Départ' : '—'))}</td><td>${hms(r.lastTs || (r.started ? r.start : null))}</td><td class="nw">${dur(r.elapsed)}</td><td class="nw">${r.since != null ? durS(r.since) : '—'}</td><td>${r.next ? esc(r.next.name) + ' ≈ ' + hm(r.eta) : '—'}</td><td>${badge(r)}</td></tr>`).join('')}</tbody></table>${L.length > 400 ? `<p class="pad sm muted">${L.length - 400} coureurs de plus : affinez la recherche.</p>` : ''}${!L.length ? '<p class="pad muted">Aucun coureur pour ce filtre.</p>' : ''}`;
  }
};

// ---------- Coureurs
V.liste = {
  mount(el) {
    this.n = 150;
    el.innerHTML = `<div class="row sb"><h1>Coureurs</h1><div class="row">${can('edit') ? '<button class="ghost sm" id="cAdd" type="button">+ Ajouter</button>' : ''}${can('export') ? '<button class="ghost sm" data-ex="csv" type="button">CSV</button><button class="ghost sm" data-ex="xlsx" type="button">Excel</button><button class="ghost sm" data-ex="print" type="button">Imprimer</button>' : ''}</div></div>
      <div class="card"><div class="form" style="margin-bottom:10px"><label class="full">Recherche rapide<input id="cQ" placeholder="Dossard, nom ou prénom" autofocus autocomplete="off"></label>
      <label>Épreuve<select id="cR"></select></label><label>Statut<select id="cS"><option value="">Tous</option>${opts(Object.entries(ST))}</select></label></div><div id="cT" class="tbl"></div><div id="cMore"></div></div>`;
    ['cQ','cR','cS'].forEach(i => $('#' + i).addEventListener('input', () => { this.n = 150; this.update(); }));
    $('#cQ').addEventListener('keydown', e => { if (e.key === 'Enter') { const L = this.filter(); if (L.length) runnerSheet(L[0].bib); } });
    if ($('#cAdd')) $('#cAdd').onclick = () => editRunner(null);
    el.addEventListener('click', e => { const b = e.target.closest('[data-ex]'); if (b) this.export(b.dataset.ex); if (e.target.id === 'cMoreB') { this.n += 300; this.update(); } });
  },
  filter() {
    const q = norm($('#cQ').value), rv = $('#cR').value, sv = $('#cS').value;
    const L = C.list.filter(r => (!rv || r.race === rv) && (!sv || r.status === sv) && (!q || norm(r.bib + ' ' + r.nom + ' ' + r.prenom + ' ' + r.prenom + ' ' + r.nom).includes(q)));
    if (q) L.sort((a,b) => (norm(b.bib) === q) - (norm(a.bib) === q));
    return L;
  },
  rows(L) { return L.map(r => [r.bib, (r.nom || '').toUpperCase(), r.prenom || '', r.sexe || '', r.cat || '', raceName(r.race), hms(r.start), ST[r.status], r.lastCp?.name || '', r.lastTs ? hms(r.lastTs) : '', dur(r.elapsed), r.next ? r.next.name + ' ' + hm(r.eta) : '', r.etaFin ? hm(r.etaFin) : '']); },
  head: ['Dossard','Nom','Prénom','Sexe','Catégorie','Épreuve','Départ','Statut','Dernier point','Heure dernier passage','Temps écoulé','Prochain point estimé','Arrivée estimée'],
  export(fmt) { exportRows('coureurs', this.head, this.rows(this.filter()), fmt, 'Liste des coureurs'); },
  update() {
    const rs = $('#cR'), rv = rs.value; setH(rs, '<option value="">Toutes</option>' + opts(C.races.map(r => [r.id, r.name]), rv));
    const L = this.filter();
    $('#cT').h = `<table class="stack"><thead><tr><th>Dossard</th><th>Nom</th><th>Prénom</th><th>Sexe</th><th>Cat.</th><th>Épreuve</th><th>Départ</th><th>Statut</th><th>Dernier point</th><th>Heure</th><th>Temps écoulé</th><th>Progression estimée</th></tr></thead><tbody>${L.slice(0, this.n).map(r => `<tr class="click ${rowCls(r)}" data-rs="${esc(r.bib)}"><td class="bib">${esc(r.bib)}</td><td>${esc((r.nom || '').toUpperCase())}</td><td>${esc(r.prenom)}</td><td>${esc(r.sexe)}</td><td>${esc(r.cat)}</td><td>${esc(raceName(r.race))}</td><td>${hm(r.start)}</td><td>${badge(r)}</td><td>${esc(r.lastCp?.name || '—')}</td><td>${r.lastTs ? hms(r.lastTs) : '—'}</td><td class="nw">${dur(r.elapsed)}</td><td>${r.next ? esc(r.next.name) + ' ≈ ' + hm(r.eta) + (r.etaFin ? ' · arr. ≈ ' + hm(r.etaFin) : '') : (r.finalTime ? 'Arrivé en ' + dur(r.finalTime) : '—')}</td></tr>`).join('')}</tbody></table>${!L.length ? '<p class="pad muted">Aucun coureur trouvé.</p>' : ''}`;
    $('#cMore').h = L.length > this.n ? `<p class="sm muted">${L.length} coureurs — <button class="ghost sm" id="cMoreB" type="button">Afficher plus</button></p>` : `<p class="sm muted">${L.length} coureur(s). Entrée = ouvrir la fiche du premier résultat.</p>`;
  }
};

// ---------- Points de contrôle
V.postes = {
  mount(el) { el.innerHTML = `<div class="row sb"><h1>Points de contrôle</h1><div class="row"><select id="poSel" style="width:auto"></select><button class="ghost sm" id="poPap" type="button">Feuille papier</button><button class="ghost sm" id="poAll" type="button">Toutes les feuilles</button></div></div><p class="sm muted">Plan B sans réseau : imprimez une feuille par poste (dossards attendus, cases heure, numéro du PC). Les heures notées se ressaisissent ensuite en « saisie différée ».</p><div id="poL" class="grid"></div>`;
    el.addEventListener('click', e => { const b = e.target.closest('[data-cpv]'); if (b) this.detail(b.dataset.cpv); });
    $('#poPap').onclick = () => paperSheets([$('#poSel').value]); $('#poAll').onclick = () => paperSheets(null); },
  detail(id) {
    openModal('<div id="cpD"></div>', () => {
      const c = C.cpById.get(id); if (!c) return;
      const L = C.list.filter(r => r.passed.has(id)).sort((a,b) => a.passed.get(id).ts - b.passed.get(id).ts);
      const miss = C.list.filter(r => r.race === c.race && r.status === 'course' && !r.passed.has(id));
      $('#cpD').innerHTML = `<h2>${esc(c.name)} — ${esc(raceName(c.race))}</h2><p class="sm muted">${esc(c.lieu || '')} · km ${c.km} · D+ ${c.dplus}${c.cutTs ? ' · barrière ' + hm(c.cutTs) : ''} · ${L.length} passés · ${miss.length} encore attendus</p>
        <div class="row"><button class="ghost sm" id="cpX" type="button">Exporter CSV</button></div>
        <div class="tbl" style="margin-top:10px"><table class="stack"><thead><tr><th>Rang</th><th>Heure</th><th>Dossard</th><th>Coureur</th><th>Temps</th></tr></thead><tbody>${L.map((r, i) => `<tr class="click" data-rs="${esc(r.bib)}"><td>${i + 1}</td><td>${hms(r.passed.get(id).ts)}</td><td class="bib">${esc(r.bib)}</td><td>${fullName(r)}</td><td>${dur(r.passed.get(id).ts - r.start)}</td></tr>`).join('')}</tbody></table></div>`;
      $('#cpX').onclick = () => exportRows('passages_' + safeId(norm(c.name)), ['Rang','Heure','Dossard','Nom','Prénom','Temps'], L.map((r, i) => [i + 1, hms(r.passed.get(id).ts), r.bib, r.nom, r.prenom, dur(r.passed.get(id).ts - r.start)]), 'csv');
    });
  },
  update() {
    const ps = $('#poSel'), pv = ps.value; setH(ps, opts([...C.postes.values()].map(p => [p.key, p.label]), pv));
    $('#poL').h = C.races.map(r => {
      const L = C.cpl.get(r.id);
      return `<div class="card"><h2>${esc(r.name)} <span class="sm muted">· départ ${hm(r.startTs)}${r.limitTs ? ' · limite ' + hm(r.limitTs) : ''}</span></h2><div class="scroll"><table class="stack"><thead><tr><th>Point</th><th>Localisation</th><th class="r">Km</th><th class="r">D+ cumulé</th><th>Barrière</th><th class="r">Passés</th><th class="r">Attendus</th><th>Dernier coureur</th><th></th></tr></thead><tbody>${L.map(c => {
        const rl = C.list.filter(x => x.race === r.id), passed = rl.filter(x => x.passed.has(c.id));
        const last = passed.sort((a,b) => b.passed.get(c.id).ts - a.passed.get(c.id).ts)[0];
        const exp = passed.length + rl.filter(x => x.status === 'course' && !x.passed.has(c.id)).length;
        return `<tr><td><b>${esc(c.name)}</b><div class="sm muted">${esc((CPTYPES.find(t => t[0] === c.type) || ['', ''])[1])}</div></td><td>${esc(c.lieu || '—')}</td><td class="r">${c.km}</td><td class="r">${c.dplus}</td><td>${c.cutTs ? hm(c.cutTs) : '—'}</td><td class="r"><b>${passed.length}</b></td><td class="r">${exp}</td><td>${last ? `<a href="#" data-rs="${esc(last.bib)}">${esc(last.bib)} ${fullName(last)}</a> ${hm(last.passed.get(c.id).ts)}` : '—'}</td><td><button class="ghost sm" data-cpv="${esc(c.id)}" type="button">Passages</button></td></tr>`;
      }).join('')}</tbody></table></div></div>`;
    }).join('') || '<p class="muted">Aucun point configuré.</p>';
  }
};

// ---------- Décisions
// ---------- onglet unique « Coureurs » : en course & alertes / liste / abandons & décisions
V.coureurs = {
  sub: 'suivi',
  tabs() { return [['suivi', 'En course & alertes', 'suivi'], ['liste', 'Liste des coureurs', 'coureurs'], ['decisions', 'Abandons & décisions', 'decisions']].filter(t => can(t[2])); },
  mount(el) {
    const T = this.tabs(); if (!T.find(t => t[0] === this.sub)) this.sub = T[0]?.[0] || 'liste';
    el.innerHTML = `<div class="tabs hubTabs" style="margin-bottom:6px">${T.map(([k, l]) => `<button type="button" data-hub="${k}"${k === this.sub ? ' class="on"' : ''}>${l}${k === 'suivi' ? ' <span class="n" id="hubN" hidden></span>' : ''}</button>`).join('')}</div><div id="hubB"></div>`;
    el.querySelector('.hubTabs').addEventListener('click', e => { const b = e.target.closest('[data-hub]'); if (!b || b.dataset.hub === this.sub) return;
      this.sub = b.dataset.hub; el.querySelectorAll('[data-hub]').forEach(x => x.classList.toggle('on', x === b)); this.inner(el); this.update(); });
    this.inner(el);
  },
  inner(el) { const old = el.querySelector('#hubB'), fresh = old.cloneNode(false); old.replaceWith(fresh); V[this.sub].mount(fresh); },
  update() {
    const na = C.alerts.filter(a => !a.ack).length, n = $('#hubN'); if (n) { n.textContent = na || ''; n.hidden = !na; }
    try { V[this.sub].update(); } catch (e) { console.error(e); }
  }
};
V.decisions = {
  mount(el) {
    this.tab = 'abandon';
    el.innerHTML = `<div class="row sb"><h1>Abandons & décisions</h1><div class="row">${can('abandon') ? '<button class="warn" id="dAb" type="button">+ Abandon</button><button class="ghost" id="dDns" type="button">Non-partant</button>' : ''}${can('dq') ? '<button class="bad" id="dDq" type="button">Disqualification</button>' : ''}</div></div>
      <div class="tabs">${[['abandon','Abandons'],['dq','Disqualifications'],['hd','Hors délais'],['dns','Non-partants'],['all','Historique complet']].map(([k, l]) => `<button type="button" data-dt="${k}"${k === 'abandon' ? ' class="on"' : ''}>${l}</button>`).join('')}</div>
      <div id="dHd"></div><div class="card"><div id="dL" class="scroll"></div><div class="row" style="margin-top:10px">${can('export') ? '<button class="ghost sm" id="dX" type="button">Exporter CSV</button>' : ''}</div></div>`;
    if ($('#dAb')) { $('#dAb').onclick = () => abandonForm(); $('#dDns').onclick = () => dnsForm(); }
    if ($('#dDq')) $('#dDq').onclick = () => dqForm();
    el.querySelectorAll('[data-dt]').forEach(b => b.onclick = () => { this.tab = b.dataset.dt; el.querySelectorAll('[data-dt]').forEach(x => x.classList.toggle('on', x === b)); this.update(); });
    if ($('#dX')) $('#dX').onclick = () => exportRows('decisions', ['Heure','Type','Dossard','Nom','Prénom','Épreuve','Point','Motif','Prise en charge','Récupéré','Sécurité informée','Responsable','Saisi par','Annulée'], C.decisions.map(d => { const r = R(d.bib); return [hms(d.ts), d.type, d.bib, r?.nom, r?.prenom, raceName(d.race), C.cpById.get(d.cp)?.name || '', d.motif || d.note, d.prise, d.recupere ? 'oui' : 'non', d.securite ? 'oui' : 'non', d.responsable, d.byLabel, d.cancelled ? 'oui' : '']; }), 'csv');
    el.addEventListener('click', async e => {
      const t = e.target.closest('[data-dtog],[data-dcan]'); if (!t) return;
      if (t.dataset.dtog) { const [id, f] = t.dataset.dtog.split('|'); const d = view('decisions').get(id); write('update', 'decisions/' + id, {[f]: !d[f], [f + 'At']: Date.now(), [f + 'By']: label()}); audit(f === 'recupere' ? 'Récupération coureur' : 'Info sécurité', id + ' → ' + (!d[f] ? 'oui' : 'non')); }
      if (t.dataset.dcan && await confirmDlg('Annuler cette décision ? Le coureur reprend son statut précédent ; l\'annulation est tracée.')) { cancelDecision(t.dataset.dcan); toast('Décision annulée'); }
    });
  },
  update() {
    const t = this.tab;
    const hdC = C.alerts.filter(a => a.hd);
    $('#dHd').h = t === 'hd' ? `<div class="card" style="margin-bottom:14px"><h2>Coureurs au-delà d'une barrière (${hdC.length})</h2><p class="sm muted">Vérifier la situation (radio, signaleurs) avant de valider. La validation est réservée à la direction de course.</p>${hdC.map(a => alertHTML(a)).join('') || '<p class="muted">Aucun.</p>'}</div>` : '';
    const L = C.decisions.filter(d => t === 'all' || d.type === t);
    const canUndo = d => !d.cancelled && d.type !== 'reprise' && (can('validate') || (['abandon','dns'].includes(d.type) && can('abandon')));
    $('#dL').h = L.length ? `<table class="stack"><thead><tr><th>Heure</th>${t === 'all' ? '<th>Type</th>' : ''}<th>Dossard</th><th>Coureur</th><th>Épreuve</th><th>Point</th><th>Motif</th>${t === 'abandon' ? '<th>Prise en charge</th><th>Récupéré</th><th>Sécurité</th>' : ''}${t === 'dq' ? '<th>Responsable</th>' : ''}<th>Saisi par</th><th></th></tr></thead><tbody>${L.map(d => { const r = R(d.bib); return `<tr class="${d.cancelled ? 'l-off' : ''}"><td class="nw">${hms(d.ts)}</td>${t === 'all' ? `<td>${esc({abandon:'Abandon', dq:'DQ', hd:'Hors délai', dns:'Non partant', reprise:'Annulation'}[d.type])}</td>` : ''}<td class="bib"><a href="#" data-rs="${esc(d.bib)}">${esc(d.bib)}</a></td><td>${fullName(r)}</td><td>${esc(raceName(d.race))}</td><td>${esc(C.cpById.get(d.cp)?.name || d.lieu || '—')}</td><td>${esc(d.motif || d.note)}${d.cancelled ? ' <span class="pill">annulée</span>' : ''}</td>
      ${t === 'abandon' ? `<td>${esc(d.prise)}</td><td><button class="sm ${d.recupere ? 'ok' : 'bad'}" data-dtog="${esc(d.id)}|recupere" type="button" ${can('abandon') ? '' : 'disabled'}>${d.recupere ? 'Oui' : 'Non'}</button></td><td><button class="sm ${d.securite ? 'ok' : 'warn'}" data-dtog="${esc(d.id)}|securite" type="button" ${can('abandon') ? '' : 'disabled'}>${d.securite ? 'Oui' : 'Non'}</button></td>` : ''}
      ${t === 'dq' ? `<td>${esc(d.responsable)}</td>` : ''}<td>${esc(d.byLabel)}<div class="sm muted">${esc(ROLES[d.role] || '')}</div></td><td>${canUndo(d) ? `<button class="ghost sm" data-dcan="${esc(d.id)}" type="button">Annuler</button>` : ''}</td></tr>`; }).join('')}</tbody></table>` : '<p class="muted">Aucune décision enregistrée.</p>';
  }
};

// ---------- Sécurité & communication
V.securite = {
  mount(el) {
    this.tab = 'inc';
    el.innerHTML = `<div class="row sb"><h1>Sécurité & communication</h1><div class="row"><span id="secShare"></span><button class="bad" id="sNew" type="button">+ Nouvel incident</button></div></div>
      <div class="tabs">${[['inc','Incidents'],['msg','Messages internes'],['log','Journal des événements']].map(([k, l]) => `<button type="button" data-st="${k}"${k === 'inc' ? ' class="on"' : ''}>${l}</button>`).join('')}</div>
      <div id="secInc"><div class="card"><label class="chk" style="margin-bottom:8px"><input type="checkbox" id="sRes"> Afficher les incidents résolus</label><div id="sIL"></div></div></div>
      <div id="secMsg" hidden><div class="grid g2"><div class="card"><h2>Envoyer un message</h2><form id="fMsg" class="form"><label>Destinataire<select id="mTo">${opts(DEST)}</select></label><label class="chk"><input type="checkbox" id="mUr"> Urgent</label><label class="full">Message<textarea id="mTx" required placeholder="Information à transmettre…"></textarea></label><div class="full"><button type="submit">Envoyer</button></div></form><p class="sm muted">Signaleurs et secouristes sans accès à l'appli : le PC relaie par radio et note ici ce qui a été transmis.</p></div>
        <div class="card"><div class="row sb"><h2>Fil des messages</h2><select id="mF" style="width:auto">${opts([['', 'Tous les messages'], ...DEST.slice(1)])}</select></div><div id="mL"></div></div></div></div>
      <div id="secLog" hidden><div class="card"><div class="row sb"><h2>Journal</h2>${can('export') ? '<button class="ghost sm" id="lX" type="button">Exporter CSV</button>' : ''}</div><div id="lL" class="tbl"></div></div></div>`;
    $('#sNew').onclick = () => incidentForm();
    $('#sNew').hidden = !can('incident');
    el.querySelectorAll('[data-st]').forEach(b => b.onclick = () => { this.tab = b.dataset.st; el.querySelectorAll('[data-st]').forEach(x => x.classList.toggle('on', x === b)); $('#secInc').hidden = this.tab !== 'inc'; $('#secMsg').hidden = this.tab !== 'msg'; $('#secLog').hidden = this.tab !== 'log'; this.update(); });
    ['sRes','mF'].forEach(i => $('#' + i).addEventListener('input', () => this.update()));
    $('#fMsg').onsubmit = e => { e.preventDefault(); if (!can('msg')) return; write('set', 'messages/' + uid(), {to: $('#mTo').value, urgent: $('#mUr').checked, text: $('#mTx').value.trim(), ts: Date.now(), by: me.id, byLabel: label(), role: role()}); $('#mTx').value = ''; $('#mUr').checked = false; toast('Message envoyé'); };
    if ($('#lX')) $('#lX').onclick = () => exportRows('journal', ['Heure','Auteur','Profil','Événement','Détail'], this.log().map(l => [new Date(l.ts).toLocaleString('fr-FR'), l.who, ROLES[l.role] || '', l.what, l.detail]), 'csv');
    el.addEventListener('click', e => { const b = e.target.closest('[data-inci]'); if (b) incidentSheet(b.dataset.inci); });
  },
  log() {
    const L = [];
    C.audit.forEach(a => L.push({ts: a.ts, who: a.byLabel, role: a.role, what: a.action, detail: a.detail}));
    C.messages.forEach(m => L.push({ts: m.ts, who: m.byLabel, role: m.role, what: 'Message → ' + ((DEST.find(d => d[0] === m.to) || ['', m.to])[1]) + (m.urgent ? ' (URGENT)' : ''), detail: m.text}));
    C.incidents.forEach(i => (i.updates || []).forEach(u => L.push({ts: u.ts, who: u.byLabel, role: '', what: 'Suivi incident : ' + i.type, detail: u.text})));
    return L.sort((a,b) => b.ts - a.ts).slice(0, 500);
  },
  update() {
    $('#secShare').h = shareBtn();
    if (this.tab === 'inc') {
      const res = $('#sRes').checked;
      const L = C.incidents.filter(i => res || i.state !== 'resolu');
      $('#sIL').h = L.length ? L.map(i => { const r = i.bib ? R(i.bib) : null; return `<div class="alert ${i.state === 'resolu' ? 'ack' : ['urgente','haute'].includes(i.prio) ? 'p1' : 'p2'}"><span class="pr">${esc(i.prio === 'urgente' ? 'URG' : i.prio === 'haute' ? 'P1' : 'P2')}</span><div><b>${esc(i.type)}</b>${r ? ' — ' + esc(r.bib) + ' ' + fullName(r) : ''} <span class="st ${i.state === 'resolu' ? 'arrive' : i.state === 'encours' ? 'retard' : 'urgence'}">${esc({ouvert:'Ouvert', encours:'En cours', resolu:'Résolu'}[i.state])}</span><div class="sm">${esc(i.lieu)} · ${esc(i.desc)}</div><div class="sm muted">Signalé ${hm(i.ts)} par ${esc(i.byLabel)} · pris en charge : ${esc(i.assignee || '—')} · ${(i.updates || []).length} mise(s) à jour</div></div><div class="acts"><button class="ghost sm" data-inci="${esc(i.id)}" type="button">Ouvrir la fiche</button></div></div>`; }).join('') : '<p class="muted">Aucun incident.</p>';
    } else if (this.tab === 'msg') {
      const f = $('#mF').value;
      const L = C.messages.filter(m => !f || m.to === f || m.to === 'tous');
      $('#mL').h = L.length ? L.slice(0, 150).map(m => `<div class="msg"${m.urgent ? ' style="border-left:4px solid var(--bad)"' : ''}><span class="t">${hms(m.ts)}</span><b>${esc(m.byLabel)}${m.role ? ' (' + esc(ROLES[m.role] || m.role) + ')' : ''} → ${esc((DEST.find(d => d[0] === m.to) || ['', m.to])[1])}</b>${m.urgent ? ' <span class="st urgence">Urgent</span>' : ''}<div>${esc(m.text)}</div></div>`).join('') : '<p class="muted">Aucun message.</p>';
    } else {
      const L = this.log();
      $('#lL').h = L.length ? `<table class="stack"><thead><tr><th>Heure</th><th>Auteur</th><th>Événement</th><th>Détail</th></tr></thead><tbody>${L.map(l => `<tr><td class="nw">${hms(l.ts)}</td><td>${esc(l.who)}<div class="sm muted">${esc(ROLES[l.role] || '')}</div></td><td>${esc(l.what)}</td><td>${esc(l.detail)}</td></tr>`).join('')}</tbody></table>` : '<p class="pad muted">Journal vide.</p>';
    }
  }
};

// ---------- Classements
V.classements = {
  mount(el) {
    this.f = 'gen';
    el.innerHTML = `<div class="row sb"><h1>Classements & résultats</h1><div class="row">${can('export') ? '<button class="ghost sm" data-cx="csv" type="button">CSV</button><button class="ghost sm" data-cx="xlsx" type="button">Excel (toutes épreuves)</button><button class="ghost sm" data-cx="print" type="button">Imprimer</button>' : ''}</div></div>
      <div class="card"><div class="form" style="margin-bottom:10px"><label>Épreuve<select id="kR"></select></label><label>Classement<select id="kF">${opts([['gen','Général'],['H','Hommes'],['F','Femmes'],['cat','Par catégorie']])}</select></label><label>Catégorie<select id="kC"></select></label></div>
      <div id="kV" style="margin-bottom:10px"></div><div id="kPod" class="grid g2" style="margin-bottom:12px"></div><div id="kT" class="tbl"></div></div>`;
    ['kR','kF','kC'].forEach(i => $('#' + i).addEventListener('input', () => this.update()));
    el.addEventListener('click', async e => {
      const b = e.target.closest('[data-cx]'); if (b) return this.export(b.dataset.cx);
      const rid = $('#kR').value, r = C.raceById.get(rid); if (!r) return;
      if (e.target.closest('#kVal')) {
        const nonFin = C.list.filter(x => x.race === rid && x.status === 'course').length;
        if (!(await confirmDlg(`Valider le classement officiel de « ${r.name} » ?${nonFin ? ` Attention : ${nonFin} coureur(s) encore en course.` : ''} Il sera figé et servira aux exports (Sportips, affichage, podiums).`))) return;
        const g = this.build(rid, 'gen');
        write('set', 'cfg/clt_' + rid, {race: rid, at: Date.now(), by: me.id, byLabel: label(), nfin: g.nfin, data: JSON.stringify({head: g.head, rows: g.rows})});
        audit('Classement validé', `${r.name} — ${g.nfin} finishers`); toast('Classement officiel validé');
      }
      if (e.target.closest('#kUnv') && await confirmDlg(`Annuler la validation du classement de « ${r.name} » ?`)) { write('delete', 'cfg/clt_' + rid); audit('Validation du classement annulée', r.name); }
    });
  },
  official(rid) { const d = view('cfg').get('clt_' + rid); if (!d || !d.data) return null; try { return {...d, ...JSON.parse(d.data)}; } catch { return null; } },
  build(raceId, f, cat) {
    const L = C.cpl.get(raceId) || [], mids = L.filter(c => c.type !== 'depart' && c.type !== 'arrivee');
    const all = C.list.filter(r => r.race === raceId);
    const fin = all.filter(r => r.status === 'arrive' && r.finalTime != null).sort((a,b) => a.finalTime - b.finalTime);
    const rkS = {}, rkC = {}; const rs = new Map();
    fin.forEach((r, i) => { rkS[r.sexe] = (rkS[r.sexe] || 0) + 1; rkC[r.cat] = (rkC[r.cat] || 0) + 1; rs.set(r.bib, {g: i + 1, s: rkS[r.sexe], c: rkC[r.cat]}); });
    const keep = r => f === 'gen' || (f === 'cat' ? r.cat === cat : r.sexe === f);
    const others = all.filter(r => r.status !== 'arrive' && keep(r)).sort((a,b) => ({course:0, abandon:1, hd:2, dq:3, inscrit:4, dns:5}[a.status] - {course:0, abandon:1, hd:2, dq:3, inscrit:4, dns:5}[b.status]) || (b.lastCp?.kmE || 0) - (a.lastCp?.kmE || 0));
    const head = ['Rang','Dossard','Nom','Prénom','Sexe','Rg sexe','Cat.','Rg cat.','Temps', ...mids.map(c => c.name), 'Heure arrivée','Statut'];
    let n = 0;
    const rows = [...fin.filter(keep).map(r => { n++; const k = rs.get(r.bib); return [f === 'gen' ? k.g : n, r.bib, (r.nom || '').toUpperCase(), r.prenom || '', r.sexe || '', k.s, r.cat || '', k.c, dur(r.finalTime), ...mids.map(c => r.passed.has(c.id) ? dur(r.passed.get(c.id).ts - r.start) : ''), hms(r.finTs), 'Finisher']; }),
      ...others.map(r => ['', r.bib, (r.nom || '').toUpperCase(), r.prenom || '', r.sexe || '', '', r.cat || '', '', r.status === 'course' ? 'En course' : '', ...mids.map(c => r.passed.has(c.id) ? dur(r.passed.get(c.id).ts - r.start) : ''), '', ST[r.status] + (r.lastCp && r.status !== 'course' ? ' (' + r.lastCp.name + ')' : '')])];
    return {head, rows, nfin: n};
  },
  export(fmt) {
    if (fmt === 'xlsx') {
      loadXLSX().then(X => { const wb = X.utils.book_new(); for (const r of C.races) { const b = this.official(r.id) || this.build(r.id, 'gen'); X.utils.book_append_sheet(wb, X.utils.aoa_to_sheet([b.head, ...b.rows]), r.name.replace(/[\\/?*[\]:]/g, '').slice(0, 31)); } saveFile('classements_' + C.date + '_' + hm(Date.now()).replace(':', 'h') + '.xlsx', X.write(wb, {type:'array', bookType:'xlsx'})); }).catch(() => toast('Excel indisponible'));
      return;
    }
    const rid = $('#kR').value, off = this.official(rid), live = this.build(rid, $('#kF').value, $('#kC').value);
    const useOff = off && $('#kF').value === 'gen', b = useOff ? off : live;
    if (useOff) return exportRows('classement_officiel_' + safeId(norm(raceName(rid))), b.head, b.rows, fmt, 'Classement officiel ' + raceName(rid) + ' (validé le ' + new Date(off.at).toLocaleString('fr-FR') + ' par ' + off.byLabel + ')');
    exportRows('classement_' + safeId(norm(raceName(rid))), b.head, b.rows, fmt, 'Classement ' + raceName(rid) + ' — ' + $('#kF').selectedOptions[0].text);
  },
  update() {
    const rs = $('#kR'), rv = rs.value || C.races[0]?.id; setH(rs, opts(C.races.map(r => [r.id, r.name]), rv));
    const cats = [...new Set(C.list.filter(r => r.race === rv).map(r => r.cat).filter(Boolean))].sort();
    const cs = $('#kC'), cv = cs.value; setH(cs, opts(cats.map(c => [c, c]), cv)); cs.disabled = $('#kF').value !== 'cat';
    if (!rv) { $('#kT').h = '<p class="pad muted">Aucune épreuve.</p>'; return; }
    const b = this.build(rv, $('#kF').value, cs.value);
    const off = this.official(rv), g = this.build(rv, 'gen');
    const changed = off && JSON.stringify(off.rows) !== JSON.stringify(g.rows);
    $('#kV').h = off ? `<div class="alert ${changed ? 'p2' : 'ack'}" style="opacity:1"><span class="pr" style="background:var(--ok)">✔</span><div><b>Classement officiel validé</b> par ${esc(off.byLabel)} le ${esc(new Date(off.at).toLocaleString('fr-FR'))} (${off.nfin} finishers). Les exports du classement général utilisent cette version figée.${changed ? '<br><b>Des données ont changé depuis la validation</b> (nouvelle arrivée, correction…) : revalidez si besoin.' : ''}</div><div class="acts row">${can('validate') ? `<button class="sm ok" id="kVal" type="button">${changed ? 'Revalider' : 'Revalider'}</button><button class="sm ghost" id="kUnv" type="button">Dévalider</button>` : ''}</div></div>`
      : `<div class="row sb"><p class="sm muted" style="margin:0">Provisoire : recalculé à chaque nouveau pointage, tant que la direction de course ne l'a pas validé.</p>${can('validate') ? '<button class="sm ok" id="kVal" type="button">Valider le classement officiel</button>' : ''}</div>`;
    const fin = C.list.filter(x => x.race === rv && x.status === 'arrive' && x.finalTime != null).sort((a, c) => a.finalTime - c.finalTime);
    const pod = sx => fin.filter(x => x.sexe === sx).slice(0, 3);
    const podHTML = (t, L) => `<div class="card" style="padding:10px 14px"><h3>Podium ${t}</h3>${L.length ? `<ol style="margin:0;padding-left:20px">${L.map(x => `<li><b>${esc((x.nom || '').toUpperCase())} ${esc(x.prenom || '')}</b> <span class="muted">· ${esc(x.bib)} · ${esc(x.cat || '')}</span> — <b>${dur(x.finalTime)}</b></li>`).join('')}</ol>` : '<p class="muted sm">Pas encore d\'arrivée.</p>'}</div>`;
    $('#kPod').h = podHTML('hommes', pod('H')) + podHTML('femmes', pod('F'));
    $('#kT').h = `<table><thead><tr>${b.head.map((h, i) => `<th${i === 0 || i === 5 || i === 7 ? ' class="r"' : ''}>${esc(h)}</th>`).join('')}</tr></thead><tbody>${b.rows.map(row => `<tr class="click" data-rs="${esc(row[1])}">${row.map((c, i) => `<td class="${i === 0 || i === 5 || i === 7 ? 'r ' : ''}${i === 1 ? 'bib' : 'nw'}">${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>${!b.rows.length ? '<p class="pad muted">Aucun coureur.</p>' : ''}`;
  }
};

// ---------- Configuration
V.config = {
  mount(el) {
    el.innerHTML = `<h1>Préparation</h1><div class="tabs">${[['chk','Check-list jour J'],['ev','Événement & épreuves'],['cp','Points de contrôle'],['imp','Import participants'],['sp','Sportips & pointages'],['exp','Exports & sauvegarde'],['us','Utilisateurs & droits'],['demo','Données, RGPD & démo']].filter(t => (t[0] !== 'us' || can('users')) && (t[0] !== 'demo' || role() === 'admin')).map(([k, l], i) => `<button type="button" data-ct="${k}"${i === 0 ? ' class="on"' : ''}>${l}</button>`).join('')}</div><div id="cfB"></div>`;
    this.tab = 'chk';
    el.querySelectorAll('[data-ct]').forEach(b => b.onclick = () => { this.tab = b.dataset.ct; el.querySelectorAll('[data-ct]').forEach(x => x.classList.toggle('on', x === b)); this.draw(); });
    this.draw();
  },
  draw() { const f = this['t_' + this.tab]; $('#cfB').innerHTML = ''; f.call(this, $('#cfB')); this.update(); },
  update() { const u = this['u_' + this.tab]; if (u) u.call(this); },

  // ---------- check-list de la veille / du jour J
  t_chk(el) {
    el.innerHTML = `<div class="card"><div class="row sb"><h2>Check-list jour J</h2><button type="button" class="ghost sm" id="ckR">Actualiser</button></div>
      <p class="sm muted">Les lignes vertes sont vérifiées automatiquement dans la base. Les cases à cocher sont à valider à la main par la direction.</p><div id="ckL"></div></div>
      <div class="card"><h2>À cocher à la main</h2><div id="ckM"></div></div>`;
    this.ck = this.ck || {};
    $('#ckR').onclick = () => this.ckFetch();
    $('#ckM').addEventListener('change', e => { const t = e.target.closest('[data-ck]'); if (!t) return;
      if (!can('config')) { t.checked = !t.checked; return toast('Réservé à la direction'); }
      write('update', 'cfg/checklist', {[t.dataset.ck]: t.checked ? {by: label(), at: Date.now()} : null}); audit('Check-list', (t.checked ? 'Coché : ' : 'Décoché : ') + t.dataset.ck); });
    this.ckFetch();
  },
  async ckFetch() {
    const ck = this.ck = {loading: true};
    if (!(H && H.configured && db)) { ck.loading = false; ck.offline = true; this.update(); return; }
    this.update();
    const get = async c => { try { const q = await db.collection(c).get(); return q.docs.map(d => ({id: d.id, ...d.data()})); } catch { return null; } };
    [ck.rcodes, ck.codes, ck.access] = await Promise.all([get('rcodes'), role() === 'admin' ? get('codes') : null, role() === 'admin' ? get('access') : null]);
    ck.loading = false; ck.at = Date.now(); if (this.tab === 'chk') this.update();
  },
  u_chk() {
    if (!$('#ckL')) return;
    const ck = this.ck || {}, cfg = C.cfg || {}, L = [];
    const row = (st, t, d, go) => L.push(`<div class="alert ${st === 'ok' ? 'ckok' : st === 'bad' ? 'p1' : 'p2'}" style="margin-bottom:6px"><span class="pr" style="min-width:2.2em;text-align:center">${st === 'ok' ? '✓' : st === 'bad' ? '✗' : '!'}</span><div style="flex:1"><b>${t}</b>${d ? `<div class="sm">${d}</div>` : ''}</div>${go ? `<div class="acts"><button type="button" class="ghost sm" data-go="${go}">Ouvrir</button></div>` : ''}</div>`);
    // événement
    row(cfg.date === '2027-03-14' ? 'ok' : 'warn', 'Date de l\'événement', cfg.date ? new Date(cfg.date + 'T12:00').toLocaleDateString('fr-FR') : 'non renseignée', 'ev');
    row(cfg.pcPhone ? 'ok' : 'bad', 'Téléphone du PC course', cfg.pcPhone ? esc(cfg.pcPhone) + ' (feuilles papier, espace coureur)' : 'à renseigner : il sert aux boutons Appeler et SMS de l\'espace coureur', 'ev');
    row(cfg.radio ? 'ok' : 'warn', 'Canal radio', cfg.radio ? esc(cfg.radio) : 'non renseigné (imprimé sur les feuilles papier)', 'ev');
    // parcours
    const races = C.races || [], cpsOk = races.filter(r => (C.cpl.get(r.id) || []).some(c => c.type === 'ravito'));
    const bar = races.some(r => (C.cpl.get(r.id) || []).some(c => c.cutoff));
    row(races.length >= 3 && cpsOk.length === races.length ? 'ok' : races.length ? 'warn' : 'bad', 'Parcours chargés', races.length ? `${races.length} épreuve(s) : ${races.map(r => esc(r.name) + ' (' + (C.cpl.get(r.id) || []).length + ' points)').join(', ')}` : 'aucune épreuve : Événement › « Charger le parcours officiel »', 'ev');
    row(bar ? 'ok' : 'warn', 'Barrière horaire', bar ? races.flatMap(r => (C.cpl.get(r.id) || []).filter(c => c.cutoff).map(c => `${esc(r.name)} : ${esc(c.name)}`)).join(' · ') : 'aucune barrière définie', 'cp');
    // inscrits
    const list = C.list || [], byRace = races.map(r => `${esc(r.name)} ${list.filter(x => x.race === r.id).length}${r.max ? '/' + r.max : ''}`).join(' · ');
    const demo = !!cfg.demo;
    row(list.length && !demo ? 'ok' : 'bad', 'Inscrits importés', demo ? 'ce sont encore les <b>données de démonstration</b> : effacer puis importer l\'export Sportips' : list.length ? `${list.length} coureurs · ${byRace}` : 'aucun coureur : importer l\'export Sportips', 'imp');
    const noRace = list.filter(x => !races.some(r => r.id === x.race)).length;
    if (list.length) row(noRace ? 'bad' : 'ok', 'Épreuve de chaque coureur', noRace ? `${noRace} coureur(s) sans épreuve reconnue` : 'tous les coureurs ont une épreuve', 'imp');
    const valid = list.filter(x => normBirth(x.birth)).length;
    if (list.length) row(valid === list.length ? 'ok' : 'warn', 'Dates de naissance (connexion à l\'espace coureur)', valid === list.length ? 'toutes lisibles' : `${list.length - valid} coureur(s) sans date lisible ne pourront pas se connecter`, 'imp');
    // codes coureurs
    if (ck.offline) row('warn', 'Codes de l\'espace coureur', 'vérifiable sur la version en ligne uniquement');
    else if (ck.loading) row('warn', 'Codes de l\'espace coureur', 'vérification…');
    else if (ck.rcodes == null) row('bad', 'Codes de l\'espace coureur', 'lecture impossible : règles Firebase de l\'espace coureur publiées ?', 'imp');
    else row(list.length && ck.rcodes.length >= valid && valid ? 'ok' : 'bad', 'Codes de l\'espace coureur', `${ck.rcodes.length} code(s) pour ${valid} coureur(s) avec date lisible${ck.rcodes.length < valid ? ' : relancer « Créer / mettre à jour les codes coureurs »' : ''}`, 'imp');
    // postes : codes et appareils
    const postes = [...C.postes.values()];
    if (ck.codes) {
      const miss = postes.filter(p => !ck.codes.some(c => c.poste === p.key));
      row(miss.length ? 'bad' : 'ok', 'Codes des postes', miss.length ? 'sans code : ' + miss.map(p => esc(p.label)).join(', ') : `${postes.length} poste(s) ont un code`, 'us');
      const byCode = new Map(ck.codes.map(c => [c.id, c])), dev = {};
      for (const a of ck.access || []) { const c = byCode.get(a.code); if (c?.poste) (dev[c.poste] = dev[c.poste] || []).push(a.label || '?'); }
      const none = postes.filter(p => !dev[p.key]);
      row(none.length ? 'warn' : 'ok', 'Téléphones connectés par poste', postes.map(p => `${esc(p.label)} : ${dev[p.key]?.length || 0}`).join(' · ') + (none.length ? ' — faire connecter au moins un téléphone par poste et tester un pointage' : ''), 'us');
    } else if (!ck.loading && !ck.offline) row('warn', 'Codes des postes', 'vérifiable avec le code administrateur (Utilisateurs & droits)');
    // POI
    const pois = [...view('pois').values()], sec = pois.filter(x => ['secours', 'acces'].includes(x.cat)).length;
    row(sec ? 'ok' : 'warn', 'Points secours sur la carte', sec ? `${sec} point(s) secours / accès secours · ${pois.length} point(s) au total` : 'aucun point secours ni accès secours : ils servent aux estimations de l\'espace coureur');
    // ce poste
    row(soundOn ? 'ok' : 'warn', 'Son des alertes sur cet appareil', soundOn ? 'activé' : 'coupé : bouton 🔔 en haut');
    $('#ckL').h = L.join('') + (ck.at ? `<p class="sm muted">Vérifié à ${hms(ck.at)}.</p>` : '');
    const M = view('cfg').get('checklist') || {};
    const MAN = [['blaze', 'Firebase en forfait Blaze, alerte budget 5 € créée'], ['regles', 'Règles Firebase à jour publiées'], ['repet', 'Répétition générale faite avec les téléphones des bénévoles'], ['papier', 'Feuilles papier de secours imprimées pour chaque poste'], ['lien', 'Lien de l\'espace coureur envoyé aux inscrits et affiché au retrait'], ['batteries', 'Batteries externes et chargeurs au PC et aux postes'], ['veille', 'Écran du PC réglé pour ne pas se mettre en veille'], ['sportips', 'Export final Sportips importé (samedi soir) et codes coureurs relancés']];
    $('#ckM').h = MAN.map(([k, t]) => `<label class="chk" style="margin:6px 0"><input type="checkbox" data-ck="${k}"${M[k] ? ' checked' : ''}> ${esc(t)}${M[k] ? ` <span class="sm muted">— ${esc(M[k].by || '')}, ${new Date(M[k].at).toLocaleDateString('fr-FR')}</span>` : ''}</label>`).join('')
      + `<p class="sm muted" style="margin-top:8px">${MAN.filter(([k]) => M[k]).length}/${MAN.length} fait(s)</p>`;
    $('#ckL').onclick = e => { const b = e.target.closest('[data-go]'); if (!b) return; const t = document.querySelector(`[data-ct="${b.dataset.go}"]`); if (t) t.click(); };
  },

  t_ev(el) {
    const cfg = C.cfg;
    el.innerHTML = `<div class="grid g2"><div class="card"><h2>Événement</h2><form id="fEv" class="form"><label class="full">Nom<input id="evN" value="${esc(cfg.name || 'Trail Bas Verdon 2027')}"></label><label>Date<input id="evD" type="date" value="${esc(cfg.date || '2027-03-14')}"></label><label>Lieu<input id="evP" value="${esc(cfg.place || 'Parc Morelon, Gréoux-les-Bains')}"></label><label>Téléphone PC course<input id="evT" type="tel" value="${esc(cfg.pcPhone || '')}" placeholder="06 …"></label><label>Fréquence / canal radio<input id="evR" value="${esc(cfg.radio || '')}"></label><div class="full"><button type="submit">Enregistrer</button></div></form>
      <div style="margin-top:14px;padding-top:12px;border-top:1px solid var(--line)"><h3>Parcours officiel 2027</h3><p class="sm">Crée les 3 épreuves et leurs points à partir des traces GPX « V2-1 » et du règlement : distances et D+ réels, ravitos 1, 2 et 3 (commun) avec coordonnées GPS, barrière du Ravito 2 à 13h30, heures limites d'arrivée. Les coureurs déjà saisis sont conservés.</p><button class="warn" id="evOff" type="button">Charger le parcours officiel</button></div></div>
      <div class="card"><h2 id="raH">Ajouter une épreuve</h2><form id="fRa" class="form"><input type="hidden" id="raId"><label class="full">Nom<input id="raN" required></label><label>Distance (km)<input id="raDi" type="number" step="0.1" required></label><label>D+ (m)<input id="raDp" type="number" required></label><label>Heure de départ<input id="raSt" type="time" required></label><label>Heure limite d'arrivée<input id="raLi" type="time"></label><label>Participants max<input id="raMx" type="number"></label><label>Allure de référence (min/km-effort)<input id="raPa" type="number" step="0.1" value="9"></label><label class="chk full"><input type="checkbox" id="raAu" checked> Tous les inscrits non déclarés « non partants » sont considérés partis au départ</label><div class="full row"><button type="submit">Enregistrer l'épreuve</button><button type="button" class="ghost" id="raCl">Nouvelle</button></div></form></div></div>
      <div class="card" style="margin-top:14px"><h2>Épreuves</h2><div id="raL" class="scroll"></div><p class="sm muted">Km-effort = km + D+/100. L'allure de référence sert à estimer les passages tant qu'un coureur n'a pas encore pointé ; ensuite c'est son allure réelle qui est utilisée.</p></div>`;
    $('#fEv').onsubmit = e => { e.preventDefault(); write('set', 'cfg/event', {...(view('cfg').get('event') || {}), name: $('#evN').value, date: $('#evD').value, place: $('#evP').value, pcPhone: $('#evT').value.trim(), radio: $('#evR').value.trim()}); audit('Événement modifié', $('#evN').value + ' ' + $('#evD').value); toast('Enregistré'); };
    $('#evOff').onclick = async () => { if (await confirmDlg('Charger le parcours officiel 2027 ? Les épreuves et points de contrôle actuels seront remplacés (les coureurs et pointages sont conservés).', 'PARCOURS')) loadOfficial(); };
    const clear = () => { $('#fRa').reset(); $('#raId').value = ''; $('#raH').textContent = 'Ajouter une épreuve'; };
    $('#raCl').onclick = clear;
    $('#fRa').onsubmit = e => {
      e.preventDefault(); const id = $('#raId').value || safeId(norm($('#raN').value).replace(/\s+/g, '-')) || uid();
      const old = view('races').get(id) || {};
      write('set', 'races/' + id, {...old, name: $('#raN').value.trim(), distance: +$('#raDi').value, dplus: +$('#raDp').value, start: $('#raSt').value, limit: $('#raLi').value, max: +$('#raMx').value || null, pace: +$('#raPa').value || 9, autoStart: $('#raAu').checked});
      audit($('#raId').value ? 'Épreuve modifiée' : 'Épreuve créée', $('#raN').value); toast('Épreuve enregistrée'); clear();
    };
    el.addEventListener('click', async e => {
      const ed = e.target.closest('[data-rae]'), dl_ = e.target.closest('[data-rad]'), rs = e.target.closest('[data-ras]');
      if (ed) { const r = C.raceById.get(ed.dataset.rae); $('#raId').value = r.id; $('#raN').value = r.name; $('#raDi').value = r.distance; $('#raDp').value = r.dplus; $('#raSt').value = r.start; $('#raLi').value = r.limit || ''; $('#raMx').value = r.max || ''; $('#raPa').value = r.pace || 9; $('#raAu').checked = r.autoStart !== false; $('#raH').textContent = 'Modifier « ' + r.name + ' »'; $('#raN').focus(); }
      if (dl_) { const r = C.raceById.get(dl_.dataset.rad); if (await confirmDlg(`Supprimer l'épreuve « ${r.name} » et ses points de contrôle ? Les coureurs et pointages restent en base.`, 'SUPPRIMER')) { write('delete', 'races/' + r.id); (C.cpl.get(r.id) || []).forEach(c => write('delete', 'cps/' + c.id)); audit('Épreuve supprimée', r.name); } }
      if (rs) { const r = C.raceById.get(rs.dataset.ras); if (await confirmDlg(`Effacer l'heure réelle de départ de « ${r.name} » ? L'heure prévue (${r.start}) redevient la référence.`)) { write('update', 'races/' + r.id, {startActual: null}); audit('Heure réelle de départ effacée', r.name); } }
    });
  },
  u_ev() {
    const el = $('#raL'); if (!el) return;
    el.innerHTML = C.races.length ? `<table class="stack"><thead><tr><th>Épreuve</th><th class="r">Km</th><th class="r">D+</th><th>Départ prévu</th><th>Départ réel</th><th>Limite</th><th class="r">Inscrits</th><th>Points</th><th></th></tr></thead><tbody>${C.races.map(r => `<tr><td><b>${esc(r.name)}</b></td><td class="r">${esc(r.distance)}</td><td class="r">${esc(r.dplus)}</td><td>${esc(r.start)}</td><td>${r.startActual ? hms(r.startActual) + ` <button class="ghost sm" data-ras="${esc(r.id)}" type="button">Effacer</button>` : '—'}</td><td>${esc(r.limit || '—')}</td><td class="r">${C.raceStats.get(r.id).inscrits}${r.max ? ' / ' + r.max : ''}</td><td>${(C.cpl.get(r.id) || []).length}</td><td class="nw"><button class="ghost sm" data-rae="${esc(r.id)}" type="button">Modifier</button> <button class="ghost sm" data-rad="${esc(r.id)}" type="button">Supprimer</button></td></tr>`).join('')}</tbody></table>` : '<p class="muted">Aucune épreuve.</p>';
  },

  t_cp(el) {
    el.innerHTML = `<div class="card"><label style="max-width:360px">Épreuve<select id="cpR"></select></label><div id="cpL" class="scroll" style="margin-top:10px"></div></div>
      <div class="card" style="margin-top:14px"><h2 id="cpH">Ajouter un point de contrôle</h2><form id="fCp" class="form"><input type="hidden" id="cpId">
      <label>Nom<input id="cpN" required placeholder="Ravito 2 – Lac d'Esparron"></label><label>Type<select id="cpT">${opts(CPTYPES)}</select></label>
      <label>Code du poste<input id="cpP" list="cpPl" placeholder="lac" required></label><datalist id="cpPl"></datalist>
      <label>Localisation<input id="cpLi" placeholder="Lieu-dit, accès véhicule…"></label><label>Distance depuis le départ (km)<input id="cpK" type="number" step="0.1" required></label><label>D+ cumulé (m)<input id="cpD" type="number" required></label><label>Barrière horaire<input id="cpC" type="time"></label>
      <div class="full row"><button type="submit">Enregistrer le point</button><button class="ghost" type="button" id="cpCl">Nouveau</button></div>
      <p class="sm muted full">Un même code de poste sur plusieurs épreuves (ex. ravito commun) = un seul poste de pointage : le bénévole tape le dossard, l'appli retrouve l'épreuve.</p></form></div>`;
    $('#cpR').onchange = () => this.update();
    const clear = () => { $('#fCp').reset(); $('#cpId').value = ''; $('#cpH').textContent = 'Ajouter un point de contrôle'; };
    $('#cpCl').onclick = clear;
    $('#fCp').onsubmit = e => {
      e.preventDefault(); const race = $('#cpR').value; if (!race) return toast('Créez d\'abord une épreuve');
      const id = $('#cpId').value || safeId(race + '_' + norm($('#cpP').value)) + '_' + Math.round(+$('#cpK').value * 10);
      write('set', 'cps/' + id, {race, name: $('#cpN').value.trim(), type: $('#cpT').value, poste: safeId(norm($('#cpP').value)), lieu: $('#cpLi').value, km: +$('#cpK').value, dplus: +$('#cpD').value, cutoff: $('#cpC').value || ''});
      audit('Point de contrôle enregistré', raceName(race) + ' — ' + $('#cpN').value); toast('Point enregistré'); clear();
    };
    el.addEventListener('click', async e => {
      const ed = e.target.closest('[data-cpe]'), de = e.target.closest('[data-cpd]');
      if (ed) { const c = C.cpById.get(ed.dataset.cpe); $('#cpId').value = c.id; $('#cpN').value = c.name; $('#cpT').value = c.type; $('#cpP').value = c.poste; $('#cpLi').value = c.lieu || ''; $('#cpK').value = c.km; $('#cpD').value = c.dplus; $('#cpC').value = c.cutoff || ''; $('#cpH').textContent = 'Modifier « ' + c.name + ' »'; $('#cpN').focus(); }
      if (de) { const c = C.cpById.get(de.dataset.cpd); if (await confirmDlg(`Supprimer le point « ${c.name} » ? Les pointages déjà faits à ce point seront signalés « hors parcours ».`)) { write('delete', 'cps/' + c.id); audit('Point supprimé', c.name); } }
    });
  },
  u_cp() {
    const s = $('#cpR'); if (!s) return; const v = s.value || C.races[0]?.id; setH(s, opts(C.races.map(r => [r.id, r.name]), v));
    $('#cpPl').innerHTML = [...C.postes.keys()].map(k => `<option value="${esc(k)}">`).join('');
    const L = C.cpl.get(v) || [];
    $('#cpL').h = L.length ? `<table class="stack"><thead><tr><th>Point</th><th>Type</th><th>Poste</th><th>Localisation</th><th class="r">Km</th><th class="r">D+</th><th>Barrière</th><th></th></tr></thead><tbody>${L.map(c => `<tr><td><b>${esc(c.name)}</b></td><td>${esc((CPTYPES.find(t => t[0] === c.type) || ['', ''])[1])}</td><td><span class="pill">${esc(c.poste)}</span></td><td>${esc(c.lieu || '')}</td><td class="r">${c.km}</td><td class="r">${c.dplus}</td><td>${esc(c.cutoff || (c.type === 'arrivee' && c.cutTs ? hm(c.cutTs) + ' (limite)' : '—'))}</td><td class="nw"><button class="ghost sm" data-cpe="${esc(c.id)}" type="button">Modifier</button> <button class="ghost sm" data-cpd="${esc(c.id)}" type="button">Supprimer</button></td></tr>`).join('')}</tbody></table>` : '<p class="muted">Aucun point pour cette épreuve.</p>';
  },

  t_imp(el) {
    el.innerHTML = `<div class="card"><h2>Importer la liste des participants</h2><p>Fichier <b>Excel (.xlsx)</b> ou <b>CSV</b> (séparateur ; , ou tabulation), une ligne d'en-tête. Export Sportips ou tableur maison.</p>
      <input type="file" id="imF" accept=".csv,.txt,.xlsx,.xls,.ods"><div id="imM" style="margin-top:12px"></div></div>
      ${H && H.configured && ['admin', 'direction'].includes(role()) ? `<div class="card"><h2>Espace coureur (alerte SOS)</h2>
        <p>Les coureurs se connectent sur <b>leur téléphone</b> avec leur <b>dossard</b> et leur <b>date de naissance</b>. Ils peuvent déclencher une alerte (avec leur position GPS) et voir où ils sont sur le parcours. Leur alerte arrive ici comme un <b>incident urgent</b>, avec l'alarme sonore.</p>
        <p class="sm muted">À refaire après chaque import des inscrits : crée un code par coureur (TBV-dossard-date de naissance) et supprime ceux des coureurs retirés.</p>
        <div class="row"><button type="button" id="rcGo">Créer / mettre à jour les codes coureurs</button><button type="button" class="ghost" id="rcQr">Lien et QR code de l'espace coureur</button></div><div id="rcOut" style="margin-top:10px"></div></div>` : ''}`;
    if ($('#rcGo')) { $('#rcGo').onclick = () => runnerCodes(); $('#rcQr').onclick = () => runnerLink(); }
    $('#imF').onchange = async () => {
      const f = $('#imF').files[0]; if (!f) return;
      try { this.rows = await readTable(f); } catch { toast('Lecture impossible (format ?)'); return; }
      if (this.rows.length < 2) return toast('Fichier vide');
      this.mapUI();
    };
  },
  mapUI() {
    const head = this.rows[0].map(String), body = this.rows.slice(1);
    const F = [['bib','Dossard *',/dossard|bib|^n[o°]?$|num/],['nom','Nom *',/^nom|last|famil/],['prenom','Prénom',/pr[eé]nom|first/],['sexe','Sexe',/sexe|genre|sex/],['cat','Catégorie',/cat/],['race','Épreuve',/epreuve|course|parcours|distance|race/],['birth','Date de naissance',/naiss|birth|ddn|ne le/],['tel','Téléphone urgence',/urgence|tel|phone/]];
    const guess = re => { const i = head.findIndex(h => re.test(norm(h)) && !(re.source.startsWith('^nom') && /pr[eé]nom/.test(norm(h)))); return i; };
    $('#imM').innerHTML = `<h3>Associer les colonnes (${body.length} lignes)</h3><div class="form">${F.map(([k, l, re]) => `<label>${l}<select data-map="${k}"><option value="-1">— ignorer —</option>${head.map((h, i) => `<option value="${i}"${guess(re) === i ? ' selected' : ''}>${esc(h || 'Colonne ' + (i + 1))}</option>`).join('')}</select></label>`).join('')}</div>
      <div id="imRace" style="margin-top:10px"></div><label class="chk" style="margin-top:8px"><input type="checkbox" id="imUp" checked> Mettre à jour les coureurs déjà présents (même dossard) sans toucher à leurs pointages ni décisions</label>
      <div id="imPrev" class="scroll" style="margin-top:10px"></div><div class="row" style="margin-top:10px"><button id="imGo" type="button">Importer</button></div>`;
    const upd = () => {
      const m = {}; $('#imM').querySelectorAll('[data-map]').forEach(s => m[s.dataset.map] = +s.value); this.map = m;
      const rv = m.race >= 0 ? [...new Set(body.map(r => String(r[m.race] ?? '').trim()))] : [];
      const auto = v => { const n = norm(v); const r = C.races.find(x => norm(x.name) === n || n.includes(norm(x.name)) || norm(x.name).includes(n) || (n.match(/\d+/) && +n.match(/\d+/)[0] === Math.round(x.distance))); return r?.id || ''; };
      $('#imRace').innerHTML = m.race >= 0 ? `<h3>Correspondance des épreuves</h3><div class="form">${rv.map(v => `<label>« ${esc(v || '(vide)')} »<select data-rv="${esc(v)}"><option value="">— ignorer —</option>${opts(C.races.map(r => [r.id, r.name]), auto(v))}</select></label>`).join('')}</div>` : `<label style="max-width:360px">Tous les coureurs dans l'épreuve<select id="imOne">${opts(C.races.map(r => [r.id, r.name]))}</select></label>`;
      const bad = body.filter(r => m.bib < 0 || !String(r[m.bib] ?? '').trim()).length;
      const bibs = body.map(r => String(r[m.bib] ?? '').trim()), dups = bibs.filter((b, i) => b && bibs.indexOf(b) !== i);
      $('#imPrev').innerHTML = `<p class="sm">${bad ? `<b style="color:var(--bad)">${bad} ligne(s) sans dossard seront ignorées.</b> ` : ''}${dups.length ? `<b style="color:var(--warn)">Dossards en double dans le fichier : ${esc([...new Set(dups)].slice(0, 10).join(', '))}</b>` : ''}</p><table><thead><tr>${F.map(f => `<th>${esc(f[1])}</th>`).join('')}</tr></thead><tbody>${body.slice(0, 6).map(r => `<tr>${F.map(([k]) => `<td>${esc(m[k] >= 0 ? r[m[k]] : '')}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
    };
    $('#imM').addEventListener('input', e => { if (e.target.matches('[data-map]')) upd(); });
    upd();
    $('#imGo').onclick = async () => {
      const m = this.map; if (m.bib < 0 || m.nom < 0) return toast('Associez au moins Dossard et Nom');
      if (!C.races.length) return toast('Créez d\'abord les épreuves');
      const rmap = {}; $('#imM').querySelectorAll('[data-rv]').forEach(s => rmap[s.dataset.rv] = s.value);
      const one = $('#imOne')?.value, up = $('#imUp').checked; const ops = []; let skip = 0; const seen = new Set();
      for (const row of body) {
        const bib = safeId(row[m.bib]); if (!bib || seen.has(bib)) { skip++; continue; } seen.add(bib);
        const race = m.race >= 0 ? rmap[String(row[m.race] ?? '').trim()] : one; if (!race) { skip++; continue; }
        const g = k => m[k] >= 0 ? String(row[m[k]] ?? '').trim() : '';
        const sx = norm(g('sexe')); const data = {bib, nom: g('nom'), prenom: g('prenom'), sexe: sx.startsWith('f') || sx === 'w' ? 'F' : sx ? 'H' : '', cat: g('cat').toUpperCase(), race, birth: g('birth'), tel: g('tel'), src: 'import', importedAt: Date.now()};
        if (S.col.runners.has(bib)) { if (!up) { skip++; continue; } ops.push({op: 'update', path: 'runners/' + bib, data}); } else ops.push({op: 'set', path: 'runners/' + bib, data});
      }
      if (!(await confirmDlg(`Importer ${ops.length} coureur(s) ? (${skip} ligne(s) ignorée(s))`))) return;
      const res = await bulk(ops, 'Import participants');
      audit('Import participants', `${res.done - res.fail} importés, ${skip} ignorés, ${res.fail} échecs`);
      toast(`Import terminé : ${res.done - res.fail} coureurs${res.fail ? ', ' + res.fail + ' échecs' : ''}`, 5000);
      $('#imM').innerHTML = ''; $('#imF').value = '';
    };
  },

  t_sp(el) {
    el.innerHTML = `<div class="grid g2"><div class="card"><h2>Sportips</h2>
      <p>Sportips gère les inscriptions, les dossards et le chronométrage du trail. À ce jour, nous n'avons trouvé <b>aucune API publique documentée</b> permettant à une application tierce de lire leurs données : l'appli ne simule donc aucune connexion.</p>
      <p><b>Fonctionnement prévu :</b></p><ul><li>Participants & dossards : export Excel/CSV depuis l'espace organisateur Sportips → onglet « Import participants ».</li><li>Pointages / temps de passage : fichier transmis par le chronométreur Sportips → import ci-contre (les doublons sont écartés).</li><li>Classements officiels : ceux de Sportips font foi ; l'appli sert au suivi opérationnel et sécurité.</li></ul>
      <p class="sm muted">À demander à Sportips : existe-t-il un flux (API, export automatique, lien de résultats live) autorisé pour l'organisateur ? Si oui, une connexion directe pourra être ajoutée.</p></div>
      <div class="card"><h2>Importer des pointages (fichier chrono)</h2><p class="sm">Colonnes attendues : dossard, point (nom ou code), heure (hh:mm:ss ou date + heure).</p><input type="file" id="spF" accept=".csv,.txt,.xlsx,.xls"><div id="spM" style="margin-top:10px"></div></div></div>`;
    $('#spF').onchange = async () => {
      const f = $('#spF').files[0]; if (!f) return;
      let rows; try { rows = await readTable(f); } catch { return toast('Lecture impossible'); }
      const head = rows[0].map(String), body = rows.slice(1);
      const g = re => head.findIndex(h => re.test(norm(h)));
      const sel = (k, l, i) => `<label>${l}<select data-sm="${k}">${head.map((h, j) => `<option value="${j}"${j === i ? ' selected' : ''}>${esc(h)}</option>`).join('')}</select></label>`;
      $('#spM').innerHTML = `<div class="form">${sel('bib', 'Dossard', g(/dossard|bib|num/))}${sel('pt', 'Point', g(/point|poste|lieu|split|cp|location/))}${sel('ts', 'Heure', g(/heure|time|date|passage/))}</div><div id="spPts" style="margin-top:8px"></div><button id="spGo" type="button" style="margin-top:10px">Importer les pointages</button>`;
      const pts = () => { const i = +$('#spM').querySelector('[data-sm=pt]').value; const vals = [...new Set(body.map(r => String(r[i] ?? '').trim()))]; $('#spPts').innerHTML = `<h3>Correspondance des points</h3><div class="form">${vals.map(v => `<label>« ${esc(v)} »<select data-pv="${esc(v)}"><option value="">— ignorer —</option>${opts([...C.postes.values()].map(p => [p.key, p.label]), [...C.postes.values()].find(p => norm(p.label) === norm(v) || norm(p.key) === norm(v))?.key)}</select></label>`).join('')}</div>`; };
      $('#spM').addEventListener('input', e => { if (e.target.dataset.sm === 'pt') pts(); }); pts();
      $('#spGo').onclick = async () => {
        const ix = k => +$('#spM').querySelector(`[data-sm=${k}]`).value;
        const pm = {}; $('#spM').querySelectorAll('[data-pv]').forEach(s => pm[s.dataset.pv] = s.value);
        const parseTs = v => { v = String(v).trim(); let m = v.match(/(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})[ T]+(\d{1,2}:\d{2}(?::\d{2})?)/); if (m) return atTime(`${m[3]}-${pad(m[2])}-${pad(m[1])}`, m[4]); m = v.match(/(\d{4}-\d{2}-\d{2})[ T](\d{1,2}:\d{2}(?::\d{2})?)/); if (m) return atTime(m[1], m[2]); m = v.match(/^(\d{1,2}:\d{2}(?::\d{2})?)/); if (m) return atTime(C.date, m[1]); return null; };
        const ops = []; let skip = 0;
        for (const row of body) {
          const bib = safeId(row[ix('bib')]), poste = pm[String(row[ix('pt')] ?? '').trim()], ts = parseTs(row[ix('ts')]);
          const r = R(bib); if (!bib || !poste || !ts) { skip++; continue; }
          const cp = r ? (C.cpl.get(r.race) || []).find(c => c.poste === poste) : null;
          if (r && cp && r.allPass.some(p => p.cp === cp.id && Math.abs(p.ts - ts) < 5000)) { skip++; continue; }
          ops.push({op: 'set', path: 'passages/' + uid(), data: {bib, cp: cp?.id || null, race: r?.race || null, poste, ts, by: me.id, byLabel: label() + ' (import)', at: Date.now(), src: 'import-chrono', status: 'ok'}});
        }
        if (!(await confirmDlg(`Importer ${ops.length} pointage(s) ? (${skip} ignoré(s) : doublons ou lignes incomplètes)`))) return;
        const res = await bulk(ops, 'Import pointages'); audit('Import pointages', `${res.done - res.fail} pointages, ${skip} ignorés`); toast('Pointages importés', 4000);
      };
    };
  },

  t_exp(el) {
    el.innerHTML = `<div class="grid g2"><div class="card"><h2>Exports</h2><div class="grid" style="gap:8px">
      <button class="ghost" data-xp="run" type="button">Participants (Excel)</button><button class="ghost" data-xp="pass" type="button">Tous les pointages (CSV)</button>
      <button class="ghost" data-xp="dec" type="button">Décisions : abandons, DQ, HD (CSV)</button><button class="ghost" data-xp="inc" type="button">Incidents (CSV)</button>
      <button class="ghost" data-xp="all" type="button">Données complètes (Excel multi-onglets)</button></div></div>
      <div class="card"><h2>Sauvegarde</h2><p>Les données vivent dans la base partagée de l'appli. Chaque appareil garde aussi une copie locale de secours, mise à jour en continu.</p>
      <button data-xp="json" type="button">Télécharger une sauvegarde complète (.json)</button>
      ${role() === 'admin' ? `<p class="sm muted" style="margin-top:12px">Restaurer une sauvegarde (écrase les documents de même identifiant) :</p><input type="file" id="rsF" accept=".json">` : ''}
      <p class="sm muted" style="margin-top:12px">Saisies en attente d'envoi sur cet appareil : <b id="obN"></b> · refusées : <b id="rjN"></b></p><div id="rjL"></div></div></div>`;
    el.addEventListener('click', e => { const b = e.target.closest('[data-xp]'); if (b) this.exp(b.dataset.xp); });
    if ($('#rsF')) $('#rsF').onchange = async () => {
      const f = $('#rsF').files[0]; if (!f) return; let o; try { o = JSON.parse(await f.text()); } catch { return toast('Fichier illisible'); }
      const ops = []; for (const c of COLS) if (Array.isArray(o[c]) && c !== 'roles' && c !== 'requests') for (const [id, d] of o[c]) ops.push({op: 'set', path: c + '/' + safeId(id), data: d});
      if (!(await confirmDlg(`Restaurer ${ops.length} documents depuis « ${f.name} » ?`, 'RESTAURER'))) return;
      const r = await bulk(ops, 'Restauration'); audit('Restauration sauvegarde', `${r.done - r.fail} documents`); toast('Restauration terminée');
    };
  },
  u_exp() { if ($('#obN')) { $('#obN').textContent = outbox.length; $('#rjN').textContent = rejected.length; $('#rjL').innerHTML = rejected.length ? `<details><summary>Voir les écritures refusées</summary><pre class="sm">${esc(JSON.stringify(rejected.slice(-10), null, 1))}</pre></details>` : ''; } },
  async exp(k) {
    const st = C.date;
    if (k === 'json') { const o = {_exported: new Date().toISOString(), _event: C.cfg.name}; for (const c of COLS) o[c] = [...view(c)]; return saveFile(`sauvegarde_pc_course_${st}_${hm(Date.now()).replace(':', 'h')}.json`, JSON.stringify(o)); }
    if (k === 'run') return V.liste.export.call({filter: () => C.list, rows: V.liste.rows, head: V.liste.head}, 'xlsx');
    if (k === 'pass') return exportRows('pointages', ['Date-heure','Dossard','Nom','Épreuve','Point','Poste','Saisi par','Source','Contrôles','Corrigé'], C.passages.map(p => { const r = R(p.bib); return [new Date(p.ts).toLocaleString('fr-FR'), p.bib, r ? r.nom + ' ' + r.prenom : '', raceName(r?.race), C.cpById.get(p.cp)?.name || '', p.poste, p.byLabel, p.src, p.flags.join(' '), p.edited ? 'oui' : '']; }), 'csv');
    if (k === 'dec') return exportRows('decisions', ['Heure','Type','Dossard','Épreuve','Point','Motif','Prise en charge','Récupéré','Sécurité','Responsable','Saisi par','Annulée'], C.decisions.map(d => [new Date(d.ts).toLocaleString('fr-FR'), d.type, d.bib, raceName(d.race), C.cpById.get(d.cp)?.name || '', d.motif || d.note, d.prise, d.recupere ? 'oui' : 'non', d.securite ? 'oui' : 'non', d.responsable, d.byLabel, d.cancelled ? 'oui' : '']), 'csv');
    if (k === 'inc') return exportRows('incidents', ['Heure','Type','Priorité','Dossard','Lieu','Description','État','Pris en charge','Signalé par','Suivi'], C.incidents.map(i => [new Date(i.ts).toLocaleString('fr-FR'), i.type, i.prio, i.bib, i.lieu, i.desc, i.state, i.assignee, i.byLabel, (i.updates || []).map(u => hm(u.ts) + ' ' + u.text).join(' | ')]), 'csv');
    if (k === 'all') {
      try {
        const X = await loadXLSX(), wb = X.utils.book_new(), add = (n, rows) => X.utils.book_append_sheet(wb, X.utils.aoa_to_sheet(rows), n);
        add('Coureurs', [V.liste.head, ...V.liste.rows(C.list)]);
        add('Pointages', [['Heure','Dossard','Point','Saisi par','Contrôles'], ...C.passages.map(p => [hms(p.ts), p.bib, C.cpById.get(p.cp)?.name || p.poste, p.byLabel, p.flags.join(' ')])]);
        add('Décisions', [['Heure','Type','Dossard','Motif','Récupéré','Sécurité','Par'], ...C.decisions.map(d => [hms(d.ts), d.type, d.bib, d.motif || d.note, d.recupere ? 'oui' : 'non', d.securite ? 'oui' : 'non', d.byLabel])]);
        add('Incidents', [['Heure','Type','Priorité','Dossard','Lieu','Description','État'], ...C.incidents.map(i => [hms(i.ts), i.type, i.prio, i.bib, i.lieu, i.desc, i.state])]);
        for (const r of C.races) { const b = V.classements.build(r.id, 'gen'); add(('Clt ' + r.name).replace(/[\\/?*[\]:]/g, '').slice(0, 31), [b.head, ...b.rows]); }
        add('Journal', [['Heure','Auteur','Événement','Détail'], ...V.securite.log().map(l => [new Date(l.ts).toLocaleString('fr-FR'), l.who, l.what, l.detail])]);
        saveFile(`pc_course_complet_${st}_${hm(Date.now()).replace(':', 'h')}.xlsx`, X.write(wb, {type: 'array', bookType: 'xlsx'}));
      } catch { toast('Excel indisponible'); }
    }
  },

  t_us(el) {
    if (H) return H.renderCodes(el, {toast, esc, opts, confirmDlg, ROLES, saveFile, postes: () => [...C.postes.values()], audit, setViewAs: v => { viewAs = v; LS.set('viewAs', v); curName = ''; refresh(); }, viewAs: () => viewAs});
    el.innerHTML = `<div class="card"><h2>Utilisateurs & droits</h2>
      <p>Chaque personne se connecte avec <b>son propre compte Claude</b> : partagez cette page avec elle en <b>Contributeur</b> (Éditeur pour la direction de course), puis attribuez son profil ici quand sa demande apparaît.</p>
      <div id="usL" class="scroll"></div>
      <h3 style="margin-top:16px">Tester l'appli comme…</h3><div class="row"><select id="usVa" style="max-width:320px">${opts([['', 'Mon profil (administrateur)'], ...Object.entries(ROLES).filter(([k]) => k !== 'admin').map(([k, l]) => [k, l])], viewAs || '')}</select></div>
      <h3 style="margin-top:16px">Droits par profil</h3><table class="stack sm"><thead><tr><th>Profil</th><th>Peut faire</th></tr></thead><tbody>
      <tr><td>Administrateur</td><td>Tout, y compris configuration, utilisateurs, restauration.</td></tr><tr><td>Direction de course</td><td>Tout voir, valider disqualifications, hors délais et corrections, configurer les épreuves.</td></tr><tr><td>PC Course</td><td>Pointages, coureurs, abandons, incidents, messages, corrections (à valider), imports/exports.</td></tr><tr><td>Responsable sécurité</td><td>Incidents, suivi live, abandons, messages, fiches coureurs.</td></tr><tr><td>Responsable ravitaillement</td><td>Pointage sur son poste, abandons, signalement de coureur en difficulté, messages.</td></tr></tbody></table></div>`;
    $('#usVa').onchange = () => { viewAs = $('#usVa').value || null; LS.set('viewAs', viewAs); curName = ''; refresh(); toast(viewAs ? 'Vue « ' + ROLES[viewAs] + ' »' : 'Retour à votre profil'); };
    el.addEventListener('change', e => {
      const s = e.target.closest('[data-ur],[data-up]'); if (!s) return;
      const id = s.dataset.ur || s.dataset.up, row = s.closest('tr');
      const r = row.querySelector('[data-ur]').value, p = row.querySelector('[data-up]').value;
      if (!r) { write('delete', 'roles/' + id); audit('Droits retirés', id); }
      else { write('set', 'roles/' + id, {role: r, poste: r === 'ravito' ? p : null, at: Date.now(), by: me.id}); audit('Profil attribué', (view('requests').get(id)?.label || id) + ' → ' + ROLES[r]); }
      toast('Droits mis à jour');
    });
  },
  async u_us() {
    if (H) return;
    const el = $('#usL'); if (!el) return;
    const ids = [...new Set([...view('requests').keys(), ...view('roles').keys()])].filter(i => i !== me.id);
    let prof = {}; try { if (userCap && ids.length) prof = await userCap.profiles(ids) || {}; } catch {}
    setH(el, ids.length ? `<table class="stack"><thead><tr><th>Personne</th><th>Indicatif</th><th>Demande</th><th>Profil</th><th>Poste (ravito)</th></tr></thead><tbody>${ids.map(id => { const rq = view('requests').get(id) || {}, ro = view('roles').get(id) || {}; return `<tr><td>${esc(prof[id]?.name || '—')}</td><td>${esc(rq.label || '')}</td><td>${rq.at ? hm(rq.at) + (rq.note ? ' — ' + esc(rq.note) : '') : ''}</td><td><select data-ur="${esc(id)}"><option value="">— aucun accès —</option>${opts(Object.entries(ROLES).filter(([k]) => k !== 'admin' || me.owner), ro.role)}</select></td><td><select data-up="${esc(id)}"><option value="">Tous</option>${opts([...C.postes.values()].map(p => [p.key, p.label]), ro.poste)}</select></td></tr>`; }).join('')}</tbody></table>` : '<p class="muted">Personne n\'a encore ouvert l\'appli. Partagez la page puis revenez ici.</p>');
  },

  t_demo(el) {
    el.innerHTML = `<div class="grid g2"><div class="card"><h2>Données de démonstration</h2><p>Crée les 3 épreuves (Trail des Œufs 10 km, Trail des Crêtes 20 km, Maratrail du Lac 40 km), leurs points de contrôle, 500 coureurs fictifs (125 / 175 / 200, plafond de l'événement) et une course <b>en cours à l'heure actuelle</b> : passages, retards, barrière dépassée, abandons, un coureur non récupéré, une disqualification, un doublon, un dossard inconnu, des incidents et messages.</p>
      <p class="sm muted">Distances, D+, ravitos et barrières de démo sont à remplacer par les vraies valeurs (traces GPX, règlement). Environ 1 800 écritures : 2 à 4 minutes, gardez la page ouverte.</p><button class="warn" id="dmGo" type="button">Générer la démo maintenant</button></div>
      <div class="card"><h2>Après la course : anonymiser</h2><p>Conserve les résultats (noms, catégories, temps, classements, statuts) et supprime le reste : téléphones d'urgence, dates de naissance, codes de l'espace coureur, incidents, motifs et notes d'abandon, messages, journal, alertes vues. À faire au plus tard 3 mois après l'épreuve (registre RGPD), après avoir exporté ce qui doit être gardé.</p><button class="bad" id="dmAno" type="button">Anonymiser les données de course</button></div>
      <div class="card"><h2>Remise à zéro</h2><p>Efface coureurs, pointages, décisions, incidents, messages, journal et alertes. Les épreuves, points de contrôle et utilisateurs sont conservés.</p><button class="bad" id="dmClr" type="button">Effacer les données de course</button>
      <p style="margin-top:12px">Ou tout effacer (y compris épreuves et points) :</p><button class="bad" id="dmAll" type="button">Tout effacer</button></div></div>`;
    $('#dmAno').onclick = async () => { if (await confirmDlg('Anonymiser ? Téléphones, dates de naissance, incidents, motifs d\'abandon, messages et journal seront définitivement supprimés. Les résultats sont conservés.', 'ANONYMISER')) anonymize(); };
    $('#dmGo').onclick = async () => { if (await confirmDlg('Générer les données de démonstration ? Les données de course existantes seront d\'abord effacées.', 'DEMO')) makeDemo(); };
    $('#dmClr').onclick = async () => { if (await confirmDlg('Effacer toutes les données de course ?', 'EFFACER')) { await wipe(['runners','passages','incidents','messages','decisions','audit','acks']); toast('Données de course effacées'); } };
    $('#dmAll').onclick = async () => { if (await confirmDlg('Tout effacer, configuration comprise ?', 'TOUT EFFACER')) { await wipe(['cfg','races','cps','runners','passages','incidents','messages','decisions','audit','acks']); toast('Base vidée'); } };
  }
};
// ---------- espace coureur : codes de connexion (dossard + date de naissance)
function normBirth(v) {
  if (v == null) return null; let s = String(v).trim(); if (!s) return null;
  const p2 = n => String(n).padStart(2, '0');
  if (/^\d{5}(\.\d+)?$/.test(s)) { const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(+s) * 864e5); return p2(d.getUTCDate()) + p2(d.getUTCMonth() + 1) + d.getUTCFullYear(); }
  let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/); if (m) return p2(+m[3]) + p2(+m[2]) + m[1];
  m = s.match(/^(\d{1,2})[-/. ](\d{1,2})[-/. ](\d{2,4})$/);
  if (!m && /^\d{8}$/.test(s)) m = [s, s.slice(0, 2), s.slice(2, 4), s.slice(4)];
  if (!m) return null;
  let [, d, mo, y] = m; y = +y; if (y < 100) y += y > (new Date().getFullYear() % 100) ? 1900 : 2000;
  if (+d < 1 || +d > 31 || +mo < 1 || +mo > 12 || y < 1900) return null;
  return p2(+d) + p2(+mo) + y;
}
async function runnerCodes() {
  if (!(H && H.configured && db)) return toast('Disponible sur la version en ligne uniquement');
  const out = $('#rcOut'); out.innerHTML = '<p class="sm">Préparation…</p>';
  const want = new Map(), bad = [];
  for (const r of view('runners').values()) {
    if (!r.bib) continue; const b = normBirth(r.birth);
    if (!b) { bad.push(r); continue; }
    want.set('TBV-' + String(r.bib).replace(/^0+/, '') + '-' + b, {bib: String(r.bib), race: r.race || '', prenom: (r.prenom || '').slice(0, 40)});
  }
  let have; try { have = await db.collection('rcodes').get(); } catch { out.innerHTML = '<p class="bad">Lecture des codes impossible : vérifiez que les règles Firebase de l\'espace coureur sont publiées.</p>'; return; }
  const cur = new Map(); have.docs.forEach(d => cur.set(d.id, d.data()));
  const ops = [];
  for (const [k, v] of want) { const c = cur.get(k); if (!c || c.bib !== v.bib || c.race !== v.race || c.prenom !== v.prenom) ops.push({op: 'set', path: 'rcodes/' + k, data: v}); }
  for (const k of cur.keys()) if (!want.has(k)) ops.push({op: 'delete', path: 'rcodes/' + k});
  const res = await bulk(ops, 'Codes coureurs');
  audit('Codes coureurs', `${want.size} codes, ${ops.length} écriture(s), ${bad.length} sans date de naissance`);
  out.innerHTML = `<p><b>${want.size}</b> coureur(s) peuvent se connecter${ops.length ? ` · ${ops.length} mise(s) à jour` : ' · déjà à jour'}${res?.fail ? ` · <span class="bad">${res.fail} échec(s)</span>` : ''}.</p>`
    + (bad.length ? `<p class="warn"><b>${bad.length}</b> coureur(s) sans date de naissance lisible ne pourront pas se connecter : ${bad.slice(0, 15).map(r => esc(r.bib)).join(', ')}${bad.length > 15 ? '…' : ''}. Corrigez leur fiche (jj/mm/aaaa) puis relancez.</p>` : '');
}
async function runnerLink() {
  const url = new URL('coureur.html', location.href.split('#')[0]).href;
  if (!window.qrcode) await new Promise(res => { const sc = document.createElement('script'); sc.src = 'qrcode.js'; sc.onload = res; sc.onerror = res; document.head.appendChild(sc); });
  let svg = ''; try { const q = window.qrcode(0, 'M'); q.addData(url); q.make(); svg = q.createSvgTag({cellSize: 5, margin: 2, scalable: true}); } catch {}
  $('#rcOut').innerHTML = `<div class="row" style="align-items:center;gap:16px"><div style="width:160px;background:#fff;padding:6px;border-radius:8px">${svg}</div><div><p><b>Adresse à donner aux coureurs :</b><br><a href="${esc(url)}" target="_blank" rel="noopener">${esc(url)}</a></p><p class="sm muted">À mettre dans le mail de confirmation, sur l'affiche du retrait des dossards et au briefing. Conseil : l'ajouter à l'écran d'accueil du téléphone la veille.</p><button type="button" class="ghost sm" id="rcCp">Copier l'adresse</button></div></div>`;
  $('#rcCp').onclick = () => navigator.clipboard?.writeText(url).then(() => toast('Adresse copiée'), () => toast(url));
}
async function wipeRunnerAccess() {   // RGPD : les codes contiennent la date de naissance
  if (!(H && H.configured && db)) return;
  for (const c of ['rcodes', 'raccess']) { const q = await db.collection(c).get().catch(() => null); if (q && q.size) await bulk(q.docs.map(d => ({op: 'delete', path: c + '/' + d.id})), 'Suppression ' + c); }
}
async function anonymize() {
  const ops = [];
  for (const [id, r] of S.col.runners) if (r.tel || r.birth) ops.push({op: 'update', path: 'runners/' + id, data: {tel: null, birth: null}});
  for (const [id, d] of S.col.decisions) ops.push({op: 'update', path: 'decisions/' + id, data: {motif: d.type === 'dq' ? 'Disqualification' : d.type === 'hd' ? 'Hors délai' : d.type === 'abandon' ? 'Abandon' : '', note: '', prise: '', lieu: '', responsable: '', cancelWhy: ''}});
  await bulk(ops, 'Anonymisation');
  await wipe(['incidents', 'messages', 'audit', 'acks']);
  await wipeRunnerAccess();
  write('set', 'audit/' + uid(), {ts: Date.now(), by: me.id, byLabel: label(), role: role(), action: 'Données anonymisées (RGPD)', detail: 'Résultats conservés, codes de l\'espace coureur supprimés'});
  toast('Données de course anonymisées', 5000);
}
async function wipe(cols) {
  const ops = []; for (const c of cols) for (const id of S.col[c].keys()) ops.push({op: 'delete', path: c + '/' + id});
  outbox = outbox.filter(o => !cols.includes(o.path.split('/')[0])); LS.set('outbox', outbox);
  await bulk(ops, 'Suppression');
  if (cols.includes('runners')) await wipeRunnerAccess();
  if (mode === 'db') for (const c of cols) if (c === 'audit' || c === 'messages') { const s = await db.collection(c).get().catch(() => null); if (s) await bulk(s.docs.map(d => ({op: 'delete', path: c + '/' + d.id})), 'Suppression'); }
  write('set', 'audit/' + uid(), {ts: Date.now(), by: me.id, byLabel: label(), role: role(), action: 'Remise à zéro', detail: cols.join(', ')});
}

// ---------- parcours officiel 2027 (traces GPX « V2-1 » du Drive + ravitos et barrière du 14/12/2026)
const OFFICIAL = {
  name: 'Trail Bas Verdon 2027', date: '2027-03-14', place: 'Parc Morelon, Gréoux-les-Bains',
  races: [
    {id: 'maratrail-du-lac', name: 'Maratrail du Lac', distance: 40.5, dplus: 1476, start: '07:30', dur: 660, pace: 8.5, max: 125,
     cps: [['Départ – parc Morelon', 'depart', 'depart', 0, 0, null, 'Parc Morelon'],
           ['Ravito 1', 'ravito', 'r1', 11.2, 450, null, 'GPS 43.72249, 5.90226'],
           ['Ravito 2 (barrière)', 'ravito', 'r2', 25.1, 860, 360, 'GPS 43.73515, 5.96401'],
           ['Ravito 3 (commun)', 'ravito', 'r3', 35.0, 1260, null, 'GPS 43.73952, 5.91113'],
           ['Arrivée – parc Morelon', 'arrivee', 'arrivee', 40.5, 1476, null, 'Parc Morelon']]},
    {id: 'trail-des-cretes', name: 'Trail des Crêtes', distance: 20.4, dplus: 845, start: '08:45', dur: 270, pace: 7.5, max: 175,
     cps: [['Départ – parc Morelon', 'depart', 'depart', 0, 0, null, 'Parc Morelon'],
           ['Ravito 1', 'ravito', 'r1', 11.2, 470, null, 'GPS 43.72244, 5.90244'],
           ['Ravito 3 (commun)', 'ravito', 'r3', 14.8, 620, null, 'GPS 43.73945, 5.91144'],
           ['Arrivée – parc Morelon', 'arrivee', 'arrivee', 20.4, 845, null, 'Parc Morelon']]},
    {id: 'trail-des-oeufs', name: 'Trail des Œufs', distance: 10.1, dplus: 427, start: '09:45', dur: 150, pace: 7, max: 200,
     cps: [['Départ – parc Morelon', 'depart', 'depart', 0, 0, null, 'Parc Morelon'],
           ['Ravito 3 (commun)', 'ravito', 'r3', 5.8, 290, null, 'GPS 43.73944, 5.91152'],
           ['Arrivée – parc Morelon', 'arrivee', 'arrivee', 10.1, 427, null, 'Parc Morelon']]}
  ]
};
// écrit épreuves + points ; startOf(id) → Date de départ ; renvoie les épreuves avec leurs points (pour la démo)
function courseOps(date, startOf, S_) {
  const HH = (d, add = 0) => { const x = new Date(d.getTime() + add * 60000); return pad(x.getHours()) + ':' + pad(x.getMinutes()); };
  return OFFICIAL.races.map(o => {
    const st = startOf(o.id);
    S_('races/' + o.id, {name: o.name, distance: o.distance, dplus: o.dplus, start: HH(st), limit: HH(st, o.dur), pace: o.pace, autoStart: true, max: o.max});
    const cpObjs = o.cps.map(([name, type, poste, km, dplus, cut, lieu]) => {
      const id = o.id + '_' + poste, cutoff = cut ? HH(st, cut) : '';
      S_('cps/' + id, {race: o.id, name, type, poste, lieu, km, dplus, cutoff});
      return {id, km, dplus, kmE: km + dplus / 100, cutoff: cut ? st.getTime() + cut * 60000 : null, poste};
    });
    return {...o, cpObjs};
  });
}
async function loadOfficial() {
  const ops = [], S_ = (p, data) => ops.push({op: 'set', path: p, data});
  const [y, m, d] = OFFICIAL.date.split('-').map(Number);
  S_('cfg/event', {...(view('cfg').get('event') || {}), name: OFFICIAL.name, date: OFFICIAL.date, place: OFFICIAL.place, demo: false});
  courseOps(OFFICIAL.date, id => { const [h, mi] = OFFICIAL.races.find(r => r.id === id).start.split(':').map(Number); return new Date(y, m - 1, d, h, mi); }, S_);
  const keep = new Set(ops.map(o => o.path));
  for (const id of S.col.cps.keys()) if (!keep.has('cps/' + id)) ops.push({op: 'delete', path: 'cps/' + id});
  for (const id of S.col.races.keys()) if (!keep.has('races/' + id)) ops.push({op: 'delete', path: 'races/' + id});
  const r = await bulk(ops, 'Parcours officiel');
  audit('Parcours officiel chargé', `${ops.length} documents (${r.fail} échecs)`);
  toast(r.fail ? `Parcours chargé avec ${r.fail} échec(s)` : 'Parcours officiel 2027 chargé', 5000);
}

// ---------- génération de la démo
async function makeDemo() {
  await wipe(['cfg','races','cps','runners','passages','incidents','messages','decisions','audit','acks']);
  const now = Date.now(); let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const pick = a => a[Math.floor(rnd() * a.length)];
  const t0 = m => { const d = new Date(now - m * 60000); d.setSeconds(0, 0); return d; };
  const s40 = t0(330), s20 = t0(170), s10 = t0(95);
  const d = s40; const date = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  const HHMM = (dt, addMin = 0) => { const x = new Date(dt.getTime() + addMin * 60000); return pad(x.getHours()) + ':' + pad(x.getMinutes()); };
  const ops = [];
  const S_ = (p, data) => ops.push({op: 'set', path: p, data});
  S_('cfg/event', {name: 'Trail Bas Verdon 2027 — DÉMO', date, place: 'Parc Morelon, Gréoux-les-Bains', demo: true});
  const starts = {'maratrail-du-lac': s40.getTime(), 'trail-des-cretes': s20.getTime(), 'trail-des-oeufs': s10.getTime()};
  const races = courseOps(date, id => new Date(starts[id]), S_);
  const PH = ['Julien','Thomas','Nicolas','Maxime','Romain','Sébastien','Antoine','Lucas','Pierre','Guillaume','Mathieu','Florian','Kevin','Yann','Olivier','Laurent','Jérôme','Damien','Cédric','Benoît','Hugo','Adrien','Quentin','Bastien'];
  const PF = ['Julie','Camille','Laura','Marion','Émilie','Sophie','Céline','Aurélie','Pauline','Léa','Anaïs','Mélanie','Claire','Sandrine','Élodie','Manon','Chloé','Nathalie','Lucie','Margaux'];
  const NN = ['Martin','Bernard','Dubois','Thomas','Robert','Richard','Petit','Durand','Leroy','Moreau','Simon','Laurent','Lefebvre','Michel','Garcia','David','Bertrand','Roux','Vincent','Fournier','Morel','Girard','André','Mercier','Blanc','Guérin','Boyer','Garnier','Chevalier','Faure','Rousseau','Clément','Gauthier','Perrin','Robin','Masson','Sanchez','Henry','Mathieu','Nicolas','Lambert','Fabre','Bonnet','Brun','Barbier','Arnaud','Giraud','Roche','Meunier','Rey'];
  const CATS = [['ES', 20, 22], ['SE', 23, 34], ['M0', 35, 39], ['M1', 40, 44], ['M2', 45, 49], ['M3', 50, 54], ['M4', 55, 59], ['M5', 60, 64]];
  const yr = new Date().getFullYear();
  const plan = [['maratrail-du-lac', 1001, 125], ['trail-des-cretes', 2001, 175], ['trail-des-oeufs', 3001, 200]];
  const ev = {}; // scénarios
  const runnersByRace = {};
  for (const [race, b0, n] of plan) {
    const R_ = races.find(x => x.id === race); runnersByRace[race] = [];
    for (let i = 0; i < n; i++) {
      const bib = String(b0 + i), f = rnd() < 0.36, c = pick(race === 'maratrail-du-lac' ? CATS.slice(1) : CATS), age = c[1] + Math.floor(rnd() * (c[2] - c[1] + 1));
      const run = {bib, nom: pick(NN), prenom: pick(f ? PF : PH), sexe: f ? 'F' : 'H', cat: c[0], race, birth: pad(1 + Math.floor(rnd() * 28)) + '/' + pad(1 + Math.floor(rnd() * 12)) + '/' + (yr - age), tel: '', src: 'demo'};
      const fac = (0.68 + rnd() * 0.62) * (f ? 1.06 : 1);
      runnersByRace[race].push({run, fac, R_});
    }
  }
  // scénarios particuliers
  const M = runnersByRace['maratrail-du-lac'], T = runnersByRace['trail-des-cretes'], O = runnersByRace['trail-des-oeufs'];
  M[38].fac = 1.45; M[39].fac = 1.5;                  // lents : pas encore au Ravito 2, barrière dépassée
  M[20].stopAfter = 'r1'; M[20].fac = 0.75;                              // n'est plus pointé depuis le Ravito 1 → retard
  M[5].stopAfter = 'r2'; M[5].incident = true; M[5].fac = 0.85;   // en difficulté signalé après le Ravito 2
  M[36].fac = 1.12; M[36].lateAt = 'r2';               // pointé au Ravito 2 après la barrière
  M[30].abandon = {at: 'r1', motif: 'Fatigue', prise: 'Navette organisation', recupere: true, securite: true};
  T[12].fac = 0.9; T[12].abandon = {at: 'r1', motif: 'Blessure', prise: 'Véhicule 4x4', recupere: false, securite: true, note: 'Entorse cheville, attend le 4x4 au ravito'};
  O[44].abandon = {at: 'r3', motif: 'Abandon volontaire', prise: 'Retour à pied', recupere: true, securite: false};
  T[25].fac = 0.75; T[25].dq = {at: 'r3', motif: 'Coupe de parcours constatée par un signaleur après le Ravito 3'};
  O[70].dns = true; M[37].dns = true;
  O[9].dupAt = 'r3';
  for (const race in runnersByRace) for (const x of runnersByRace[race]) {
    const {run, fac, R_} = x; S_('runners/' + run.bib, run);
    if (x.dns) { const id = uid(); S_('decisions/' + id, {type: 'dns', bib: run.bib, race, cp: null, ts: starts[race] - 600000, motif: 'Non partant', note: 'Dossard non retiré', by: me.id, byLabel: 'PC Course (démo)', role: 'pc', at: starts[race] - 600000, cancelled: false}); Object.assign(run, {state: 'dns', stateAt: starts[race] - 600000, stateDec: id}); continue; }
    let t = starts[race];
    let prevE = 0;
    for (const c of R_.cpObjs) {
      if (c.km === 0) continue;
      t += (c.kmE - prevE) * (+R_.pace) * 60000 * fac * (0.92 + rnd() * 0.16); prevE = c.kmE;
      if (x.lateAt === c.poste && c.cutoff) t = Math.max(t, c.cutoff + 7 * 60000);
      if (t > now) break;
      const ts = Math.round(t);
      S_('passages/' + uid(), {bib: run.bib, cp: c.id, race, poste: c.poste, ts, by: me.id, byLabel: 'Bénévole ' + c.poste + ' (démo)', at: ts + 2000, src: 'demo', status: 'ok'});
      if (x.dupAt === c.poste) S_('passages/' + uid(), {bib: run.bib, cp: c.id, race, poste: c.poste, ts: ts + 41000, by: me.id, byLabel: 'Bénévole ' + c.poste + ' (démo)', at: ts + 43000, src: 'demo', status: 'ok'});
      const stop = x.stopAfter === c.poste || x.abandon?.at === c.poste || x.dq?.at === c.poste;
      if (x.abandon?.at === c.poste) { const id = uid(), at = ts + 9 * 60000; S_('decisions/' + id, {type: 'abandon', bib: run.bib, race, cp: c.id, ts: at, motif: x.abandon.motif, prise: x.abandon.prise, recupere: x.abandon.recupere, securite: x.abandon.securite, note: x.abandon.note || '', by: me.id, byLabel: 'Ravito (démo)', role: 'ravito', at, cancelled: false}); Object.assign(run, {state: 'abandon', stateAt: at, stateCp: c.id, stateDec: id}); }
      if (x.dq?.at === c.poste) { const id = uid(), at = ts + 15 * 60000; S_('decisions/' + id, {type: 'dq', bib: run.bib, race, cp: c.id, ts: at, motif: x.dq.motif, responsable: 'Directeur de course (démo)', by: me.id, byLabel: 'Direction (démo)', role: 'direction', at, cancelled: false}); Object.assign(run, {state: 'dq', stateAt: at, stateCp: c.id, stateDec: id}); }
      if (x.incident && c.poste === 'r2') S_('incidents/' + uid(), {type: 'Coureur en difficulté', prio: 'haute', bib: run.bib, lieu: 'Entre le Ravito 2 et le Ravito 3, km 26 environ', desc: 'Signalé par un coureur : crampes importantes, marche difficile. Signaleur en route.', state: 'encours', assignee: 'Signaleur poste 7', ts: ts + 30 * 60000 > now ? now - 4 * 60000 : ts + 30 * 60000, by: me.id, byLabel: 'Signaleur (démo)', role: 'securite', updates: [{ts: now - 2 * 60000, byLabel: 'PC Course (démo)', text: 'Secouristes prévenus par radio, 4x4 en approche.', state: 'encours'}]});
      if (stop) break;
    }
  }
  S_('passages/' + uid(), {bib: '999', cp: null, race: null, poste: 'r1', ts: now - 35 * 60000, by: me.id, byLabel: 'Bénévole r1 (démo)', at: now - 35 * 60000, src: 'demo', status: 'ok'});
  S_('incidents/' + uid(), {type: 'Balisage / matériel', prio: 'normale', bib: null, lieu: 'Km 13 (20 et 40 km)', desc: 'Rubalise arrachée à une intersection, coureurs hésitants.', state: 'resolu', assignee: 'Ouvreur VTT', ts: now - 120 * 60000, by: me.id, byLabel: 'Signaleur (démo)', role: 'securite', updates: [{ts: now - 95 * 60000, byLabel: 'Ouvreur VTT (démo)', text: 'Balisage remis en place.', state: 'resolu'}]});
  S_('messages/' + uid(), {to: 'tous', urgent: false, text: 'Départ du Maratrail donné. Bonne course à tous les postes !', ts: s40.getTime() + 60000, by: me.id, byLabel: 'Direction (démo)', role: 'direction'});
  S_('messages/' + uid(), {to: 'ravito', urgent: false, text: 'Ravito 3 : prévoir l\'arrivée de la tête du 10 km dans 20 min.', ts: s10.getTime() + 5 * 60000, by: me.id, byLabel: 'PC Course (démo)', role: 'pc'});
  S_('messages/' + uid(), {to: 'securite', urgent: true, text: 'Dossard 2013 blessé au Ravito 1, attend le 4x4. Merci de confirmer la prise en charge.', ts: now - 25 * 60000, by: me.id, byLabel: 'Ravito 1 (démo)', role: 'ravito'});
  const res = await bulk(ops, 'Création de la démo');
  audit('Données de démonstration générées', `${ops.length} documents (${res.fail} échecs)`);
  toast(res.fail ? `Démo créée avec ${res.fail} échec(s)` : 'Démo prête : course en cours !', 5000);
  location.hash = 'tableau';
}

// =========================================================
//  NAVIGATION & DÉMARRAGE
// =========================================================
const VIEWS = [['tableau','Tableau de bord','dash'],['pointage','Pointage','pointage'],['coureurs','Coureurs','coureurs'],['carte','Carte','carte'],['securite','Sécurité & messages','securite'],['postes','Points de contrôle','postes'],['classements','Classements','classements'],['config','Préparation','config']];
const ICONS = {
  tableau: '<rect x="3" y="3" width="7" height="9" rx="1.5"/><rect x="14" y="3" width="7" height="5" rx="1.5"/><rect x="14" y="12" width="7" height="9" rx="1.5"/><rect x="3" y="16" width="7" height="5" rx="1.5"/>',
  pointage: '<circle cx="12" cy="13" r="8"/><path d="M12 9v4l2.5 2.5M9.5 2h5M12 2v3"/>',
  suivi: '<path d="M3 12h4l3-8 4 16 3-8h4"/>',
  coureurs: '<circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/>',
  postes: '<path d="M12 21s-7-6.2-7-11.5a7 7 0 0 1 14 0C19 14.8 12 21 12 21z"/><circle cx="12" cy="9.5" r="2.5"/>',
  decisions: '<path d="M9 5H7a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2"/><rect x="9" y="3" width="6" height="4" rx="1"/><path d="m9 14 2 2 4-4"/>',
  securite: '<path d="M12 3 4 6v6c0 5 3.5 8 8 9 4.5-1 8-4 8-9V6z"/><path d="M12 9v4M12 16.5v.5"/>',
  classements: '<path d="M8 21h8M12 17v4M7 4h10v5a5 5 0 0 1-10 0zM7 6H4a3 3 0 0 0 3 4M17 6h3a3 3 0 0 1-3 4"/>',
  config: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
  carte: '<path d="M9 4 3 6.5v13.5l6-2.5 6 2.5 6-2.5V4l-6 2.5z"/><path d="M9 4v13.5M15 6.5V20"/>',
  plus: '<circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/>'
};
document.addEventListener('click', e => {
  if (e.target.closest('#mMore')) { $('#msheet').hidden = false; return; }
  if (e.target.id === 'msheet' || e.target.closest('#mslist a')) $('#msheet').hidden = true;
});
let curName = '';
function route(force) {
  const main = $('#main'), nav = $('#nav');
  const r = role();
  if (!r) { nav.innerHTML = ''; $('#mnav').h = ''; if (curName !== '_pending' || force) { curName = '_pending'; pendingScreen(main); } else pendingUpd(); return; }
  const allowed = VIEWS.filter(v => can(v[2]));
  let h = location.hash.slice(1);
  if (['suivi', 'liste', 'decisions'].includes(h)) { if (V.coureurs.sub !== h || curName !== 'coureurs') force = true; V.coureurs.sub = h; h = 'coureurs'; history.replaceState(null, '', '#coureurs'); }
  if (!allowed.find(v => v[0] === h)) h = (r === 'ravito' ? 'pointage' : allowed[0]?.[0]);
  const na = C.alerts.filter(a => !a.ack).length, ni = C.incidents.filter(i => i.state !== 'resolu').length;
  nav.innerHTML = allowed.map(([k, l]) => `<a href="#${k}" class="${k === h ? 'on' : ''}">${esc(l)}${k === 'coureurs' && na ? `<span class="n">${na}</span>` : ''}${k === 'securite' && ni ? `<span class="n">${ni}</span>` : ''}</a>`).join('');
  // barre mobile : 4 onglets principaux + « Plus »
  const badge_ = k => (k === 'coureurs' && na) ? na : (k === 'securite' && ni) ? ni : 0;
  const ico = k => `<svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[k] || ''}</svg>`;
  const SHORT = {carte:'Carte', tableau:'Accueil', pointage:'Pointage', suivi:'Suivi', coureurs:'Coureurs', postes:'Postes', decisions:'Décisions', securite:'Sécurité', classements:'Classements', config:'Préparation'};
  const pref = ['tableau','pointage','coureurs','securite','carte'];
  let main_ = pref.filter(k => allowed.some(v => v[0] === k));
  if (allowed.length > 5) { main_ = main_.slice(0, 4); } else { main_ = allowed.map(v => v[0]); }
  const more = allowed.map(v => v[0]).filter(k => !main_.includes(k));
  const mb = more.reduce((s, k) => s + badge_(k), 0);
  const solo = allowed.length < 2; nav.hidden = solo; $('#mnav').hidden = solo; document.body.classList.toggle('solo', solo);   // bénévole : un seul écran, pas de menu
  $('#mnav').style.setProperty('--n', main_.length + (more.length ? 1 : 0));
  $('#mnav').h = main_.map(k => `<a href="#${k}" class="${k === h ? 'on' : ''}"${k === h ? ' aria-current="page"' : ''}>${ico(k)}<span>${SHORT[k]}</span>${badge_(k) ? `<span class="n">${badge_(k)}</span>` : ''}</a>`).join('')
    + (more.length ? `<button type="button" id="mMore" class="${more.includes(h) ? 'on' : ''}">${ico('plus')}<span>${more.includes(h) ? SHORT[h] : 'Plus'}</span>${mb ? `<span class="n">${mb}</span>` : ''}</button>` : '');
  $('#mslist').h = more.map(k => `<a href="#${k}" class="${k === h ? 'on' : ''}">${ico(k)}<span>${SHORT[k]}</span>${badge_(k) ? `<span class="n">${badge_(k)}</span>` : ''}</a>`).join('');
  document.body.dataset.view = h;
  if (force || h !== curName) { curName = h; const fresh = main.cloneNode(false); main.replaceWith(fresh); V[h].mount(fresh); }   // nouvel élément : pas d'écouteurs empilés
  try { V[h].update(); } catch (e) { console.error(e); }
}
addEventListener('hashchange', () => route(false));

function pendingScreen(main) {
  main.innerHTML = `<div class="card" style="max-width:640px;margin:20px auto"><h1>Accès au PC Course</h1><div id="pdB"></div></div>`;
  pendingUpd();
}
function pendingUpd() {
  const el = $('#pdB'); if (!el) return;
  if (H) { const B = H, sig = [B.configured, B.setup, !!B.access, !!B.code, !!B.authErr].join(); if (el._sig === sig) return; el._sig = sig; return H.renderGate(el, {toast, esc}); }
  if (mode === 'pending') { el.innerHTML = '<p class="muted">Connexion à la base partagée…</p>'; return; }
  const rq = me.id ? view('requests').get(me.id) : null;
  const sig = mode + JSON.stringify(rq || {}); if (el._sig === sig) return; el._sig = sig;
  el.innerHTML = `<p>Votre compte n'a pas encore de profil dans l'appli. Indiquez votre nom et votre poste : l'administrateur ou la direction de course vous attribuera vos droits.</p>
    <form id="fRq" class="form"><label>Nom / indicatif radio<input id="rqL" value="${esc(rq?.label || me.name || '')}" required></label><label>Poste ou mission<input id="rqN" value="${esc(rq?.note || '')}" placeholder="Ravito 2, sécurité…"></label><div class="full"><button type="submit">${rq ? 'Mettre à jour ma demande' : 'Envoyer ma demande'}</button></div></form>
    ${rq ? `<p class="sm muted">Demande envoyée à ${hm(rq.at)}. Cette page s'ouvrira automatiquement dès que vos droits seront attribués.</p>` : ''}`;
  $('#fRq').onsubmit = e => { e.preventDefault(); if (!me.id) return toast('Identification impossible dans cette vue'); write('set', 'requests/' + me.id, {label: $('#rqL').value.trim(), note: $('#rqN').value.trim(), at: Date.now()}); toast('Demande envoyée'); };
}

$('#meBtn').onclick = () => {
  openModal(`<h2>Mon profil</h2><p>Profil : <b>${esc(ROLES[role()] || 'aucun')}</b>${viewAs ? ' (vue de test — profil réel : administrateur)' : ''}${myPoste() ? ' · poste ' + esc(myPoste()) : ''}</p>
    <form id="fMe" class="form"><label class="full">Nom / indicatif affiché dans le journal<input id="meL" value="${esc(label())}"></label><div class="full"><button type="submit">Enregistrer</button></div></form>
    ${viewAs ? '<button class="ghost" id="meBack" type="button" style="margin-top:10px">Revenir à mon profil administrateur</button>' : ''}
    ${H ? '<button class="ghost" id="meOut" type="button" style="margin-top:10px">Se déconnecter de cet appareil</button>' : ''}
    <p class="sm muted" style="margin-top:12px">Saisies en attente sur cet appareil : ${outbox.length}. Mode : ${mode === 'db' ? 'base partagée' : mode === 'local' ? 'local' : 'connexion…'}.</p>`);
  if ($('#meOut')) $('#meOut').onclick = async () => { if (await confirmDlg((outbox.length ? `Attention : ${outbox.length} saisie(s) pas encore envoyée(s) seraient perdues. ` : '') + 'Se déconnecter ? Les données gardées sur cet appareil seront effacées et il faudra ressaisir un code d\'accès.')) { try { ['cache', 'local', 'outbox', 'rejected'].forEach(k => localStorage.removeItem('pcc_' + k)); } catch {} H.logout(); } };
  $('#fMe').onsubmit = e => { e.preventDefault(); const l = $('#meL').value.trim(); LS.set('label', l); if (H) { H.setLabel(l); closeModal(); refresh(); return; } if (me.id && mode === 'db') write('set', 'requests/' + me.id, {...(view('requests').get(me.id) || {}), label: l, at: view('requests').get(me.id)?.at || Date.now()}); closeModal(); refresh(); };
  if ($('#meBack')) $('#meBack').onclick = () => { viewAs = null; LS.set('viewAs', null); closeModal(); curName = ''; refresh(); };
};

// démarrage
refresh();
let unsubs = [];
function subscribeAll() {
  if (unsubs.length || !db) return;
  if (H && !H.role()) return;              // pas encore connecté : rien à lire
  for (const c of COLS) {
    if (H && (c === 'roles' || c === 'requests')) continue;
    let q = db.collection(c);
    if (c === 'audit' || c === 'messages') q = q.orderBy('ts', 'desc').limit(400);
    const t = setTimeout(() => { slow = true; setSync(); }, 10000);
    unsubs.push(q.onSnapshot(snap => {
      clearTimeout(t); if (!snap.metadata.fromCache) { slow = false; syncErr = null; }
      const m = new Map(); snap.docs.forEach(d => m.set(d.id, d.data())); S.col[c] = m; S.ready[c] = true;
      saveCache(); dirty();
    }, err => { clearTimeout(t); syncErr = err?.code || 'erreur'; setSync(); }));
  }
}
function unsubscribeAll() { unsubs.forEach(u => { try { u(); } catch {} }); unsubs = []; }
(async function boot() {
  let to = setTimeout(() => { if (mode === 'pending') { slow = true; setSync(); } }, 10000);
  if (H) {
    await H.ready;
    db = H.db; me.id = H.uid; userCap = null;
    let lastRole = H.role();
    H.onChange = () => { const r = H.role(); if (r) subscribeAll(); else unsubscribeAll(); if (r !== lastRole) { lastRole = r; curName = ''; } flush(); dirty(); };
    if (!H.configured || !db) { mode = 'db'; clearTimeout(to); curName = ''; refresh(); return; }
  } else {
    try { db = await claude.use('db'); } catch { db = null; }
    try { userCap = await claude.use('user'); } catch { userCap = null; }
  }
  clearTimeout(to);
  if (userCap) {
    try { me.owner = (await userCap.isOwner()) ?? false; } catch {}
    try { me.id = await userCap.id(); } catch {}
    try { const p = await userCap.me(); me.name = p?.name || ''; } catch {}
  }
  if (!db) {
    mode = 'local';
    const l = LS.get('local', null); for (const k of COLS) S.col[k] = new Map(l && l[k] ? l[k] : []);
  } else {
    mode = 'db';
    subscribeAll();
    // première connexion (version Claude) : on enregistre l'indicatif (demande d'accès)
    if (!H) setTimeout(() => {
      if (me.id && !view('requests').get(me.id) && S.ready.requests) write('set', 'requests/' + me.id, {label: LS.get('label', '') || me.name || 'Sans nom', note: '', at: Date.now()});
    }, 4000);
  }
  curName = ''; flush(); refresh();
  if (H && LS.get('sharing', false) && role()) setTimeout(startShare, 1500);
})();

// étiquettes de colonnes pour l'affichage empilé sur mobile
new MutationObserver(() => { for (const c of document.querySelectorAll('.stack td:not([data-l])')) { let i = 0, p = c; while ((p = p.previousElementSibling)) i += p.colSpan; c.dataset.l = c.closest('table').rows[0].cells[i]?.textContent || ''; } }).observe(document, {childList: true, subtree: true});
}
