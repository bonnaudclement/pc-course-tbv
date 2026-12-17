/* PC Course — connexion Firebase (base partagée temps réel + hors ligne) et accès par code */
(function () {
  'use strict';
  const cfg = window.PCC_FIREBASE || {};
  const LS = {
    get(k, d) { try { const v = localStorage.getItem('pcc_' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem('pcc_' + k, JSON.stringify(v)); } catch {} }
  };
  const B = window.PCC_BACKEND = {
    configured: !!(cfg.apiKey && cfg.projectId && !/A_REMPLACER/.test(cfg.apiKey)),
    uid: null, db: null, access: null, code: LS.get('codeDoc', null), setup: null, onChange: null,
    role: () => B.code && B.access ? B.code.role || null : null,
    poste: () => B.code?.poste || null,
    label: () => B.access?.label || ''
  };
  if (!B.configured || !window.firebase) { B.ready = Promise.resolve(); B.renderGate = renderMissing; B.renderCodes = renderMissing; return; }

  firebase.initializeApp(cfg);
  const fs = firebase.firestore();
  try { fs.settings({ignoreUndefinedProperties: true, merge: true}); } catch {}
  fs.enablePersistence({synchronizeTabs: true}).catch(() => {});

  // ---- adaptateur : même interface que la base de l'artefact
  const codeOf = e => { const c = e && e.code; return ['not-found','permission-denied','invalid-argument','failed-precondition','already-exists'].includes(c) ? 'invalid_argument' : c === 'resource-exhausted' ? 'resource_exhausted' : c === 'unauthenticated' ? 'revoked' : 'unavailable'; };
  const fail = e => { throw {code: codeOf(e), message: e && e.message}; };
  const wDoc = ref => ({id: ref.id, path: ref.path,
    get: () => ref.get().catch(fail),
    set: d => ref.set(d).catch(fail),
    update: d => ref.set(d, {merge: true}).catch(fail),   // fusion profonde, crée si absent
    delete: () => ref.delete().catch(fail),
    onSnapshot: (n, e) => ref.onSnapshot(n, err => e && e({code: codeOf(err)}))});
  const wQ = q => ({
    where: (f, o, v) => wQ(q.where(f, o, v)), orderBy: (f, d) => wQ(q.orderBy(f, d)), limit: n => wQ(q.limit(n)),
    get: () => q.get().catch(fail),
    onSnapshot: (n, e) => q.onSnapshot(n, err => e && e({code: codeOf(err)}))});
  B.db = {doc: p => wDoc(fs.doc(p)), collection: p => Object.assign(wQ(fs.collection(p)), {doc: id => wDoc(id ? fs.collection(p).doc(id) : fs.collection(p).doc())})};

  // ---- identité : session anonyme Firebase + code d'accès
  const changed = () => { try { B.onChange && B.onChange(); } catch (e) { console.error(e); } };
  let unA = null, unC = null;
  function watchAccess() {
    unA && unA(); unA = fs.doc('access/' + B.uid).onSnapshot(s => {
      B.access = s.exists ? s.data() : null;
      LS.set('access', B.access);
      watchCode(); changed();
    }, () => {});
  }
  function watchCode() {
    const c = B.access?.code; unC && unC(); unC = null;
    if (!c) { B.code = null; LS.set('codeDoc', null); return; }
    unC = fs.doc('codes/' + c).onSnapshot(s => {
      B.code = s.exists ? s.data() : null;    // code supprimé = accès retiré
      LS.set('codeDoc', B.code); changed();
    }, () => {});
  }
  B.access = LS.get('access', null);
  B.ready = new Promise(res => {
    let done = false; const finish = () => { if (!done) { done = true; res(); } };
    setTimeout(finish, 8000);   // hors ligne : on démarre avec la session gardée sur l'appareil
    firebase.auth().onAuthStateChanged(async u => {
      if (!u) { try { await firebase.auth().signInAnonymously(); } catch (e) { B.authErr = e; finish(); } return; }
      B.uid = u.uid; watchAccess();
      fs.doc('meta/setup').get().then(s => { B.setup = s.exists; changed(); }).catch(() => {});
      finish();
    });
  });

  const ALPH = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const rnd = n => Array.from(crypto.getRandomValues(new Uint8Array(n)), b => ALPH[b % ALPH.length]).join('');
  const genCode = tag => 'TBV-' + tag + '-' + rnd(4);
  const clean = c => String(c || '').toUpperCase().replace(/\s+/g, '').replace(/[^A-Z0-9!-]/g, '');
  const PRE = {admin: 'ADM', direction: 'DIR', pc: 'PC', securite: 'SEC', ravito: 'RAV'};
  const tagOf = (role, poste) => role === 'ravito' && poste ? ({depart: 'DEP', arrivee: 'ARR'}[poste] || String(poste).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6) || 'RAV') : PRE[role] || 'X';
  const withTBV = c => { c = clean(c); return c.startsWith('TBV-') ? c : 'TBV-' + c.replace(/^TBV/, ''); };

  B.login = async (code, label) => {
    code = clean(code); if (!code) throw new Error('Code vide');
    const s = await fs.doc('codes/' + code).get();
    if (!s.exists) throw new Error('Code inconnu ou désactivé');
    await fs.doc('access/' + B.uid).set({code, label: label || '', at: Date.now()});
  };
  B.setLabel = l => fs.doc('access/' + B.uid).set({label: l}, {merge: true}).catch(() => {});
  B.logout = async () => {
    try { await fs.doc('access/' + B.uid).delete(); } catch {}
    LS.set('access', null); LS.set('codeDoc', null);
    try { await fs.terminate(); await fs.clearPersistence(); } catch {}   // efface la copie locale de la base
    location.reload();
  };

  // ---- écran d'entrée (premier démarrage ou connexion)
  B.renderGate = (el, {toast, esc}) => {
    if (B.authErr) { el.innerHTML = `<p>Connexion à la base impossible : la connexion anonyme Firebase n'est peut-être pas activée (Authentication › Sign-in method › Anonyme).</p><p class="sm muted">${esc(B.authErr.message || '')}</p>`; return; }
    if (B.access && !B.code && navigator.onLine) { el.innerHTML = `<p>Votre code d'accès a été désactivé. Demandez un nouveau code au PC Course.</p><button id="gOut" type="button">Saisir un autre code</button>`; el.querySelector('#gOut').onclick = B.logout; return; }
    if (B.setup === false) {
      el.innerHTML = `<p><b>Premier démarrage.</b> Choisissez le code administrateur (gardez-le pour vous) : il permettra ensuite de créer les codes des bénévoles.</p>
        <form id="gF" class="form"><label>Votre nom<input id="gL" required></label><label>Code administrateur<input id="gC" value="${genCode('ADM')}" required></label><p class="sm muted full">Il doit commencer par TBV- et faire au moins 8 caractères. Évitez un code facile à deviner : il donne tous les droits.</p><div class="full"><button type="submit">Créer et entrer</button></div></form>`;
      el.querySelector('#gF').onsubmit = async e => {
        e.preventDefault(); const c = withTBV(el.querySelector('#gC').value);
        if (c.length < 8) return toast('8 caractères minimum');
        try {
          const b = fs.batch();
          b.set(fs.doc('meta/setup'), {at: Date.now(), by: B.uid});
          b.set(fs.doc('codes/' + c), {role: 'admin', libelle: 'Administrateur', at: Date.now()});
          await b.commit(); B.setup = true;
          await B.login(c, el.querySelector('#gL').value.trim()); toast('Bienvenue ! Notez votre code : ' + c, 8000);
        } catch (er) { toast('Échec : ' + (er.message || er.code)); }
      };
      return;
    }
    el.innerHTML = `<p>Entrez le code d'accès qui vous a été remis (direction, PC course, sécurité ou ravitaillement).</p>
      <form id="gF" class="form"><label>Nom / indicatif radio<input id="gL" value="${esc(LS.get('label', ''))}" required autocomplete="name"></label><label>Code d'accès<input id="gC" required autocomplete="off" autocapitalize="characters" placeholder="TBV-…" value="${esc(new URLSearchParams(location.search).get('code') || '')}"></label><div class="full"><button type="submit">Entrer</button></div></form>`;
    el.querySelector('#gF').onsubmit = async e => {
      e.preventDefault(); const l = el.querySelector('#gL').value.trim(); LS.set('label', l);
      try { await B.login(el.querySelector('#gC').value, l); toast('Connecté'); try { history.replaceState(null, '', location.pathname + location.hash); } catch {} } catch (er) { toast(er.message || 'Connexion impossible (réseau ?)'); }
    };
  };

  // ---- gestion des codes d'accès (Configuration › Utilisateurs)
  B.renderCodes = (el, h) => {
    const {toast, esc, opts, confirmDlg, ROLES, postes, audit, setViewAs, viewAs, saveFile} = h;
    el.innerHTML = `<div class="grid g2"><div class="card"><h2>Codes d'accès</h2>
      <div class="row" style="margin-bottom:12px"><button id="kAll" type="button">Créer les codes de tous les postes</button><button id="kPrint" class="ghost" type="button">Fiche des codes à imprimer</button></div>
      <p class="sm muted">« Tous les postes » crée un code par ravito (verrouillé sur son poste), un pour le départ, un pour l'arrivée, et un code PC Course, Sécurité et Direction s'ils n'existent pas encore. Tous commencent par TBV-.</p>
      <h3 style="margin-top:14px">Créer un code à la main</h3>
      <form id="kF" class="form"><label>Profil<select id="kR">${opts(Object.entries(ROLES))}</select></label>
      <label>Poste (ravito)<select id="kP"><option value="">Tous</option>${opts(postes().map(p => [p.key, p.label]))}</select></label>
      <label class="full">Libellé<input id="kL" placeholder="Ravito 2 – équipe de Julie" required></label>
      <label class="full">Code personnalisé (facultatif)<input id="kC" placeholder="TBV-… (vide = code généré)" autocapitalize="characters"></label>
      <div class="full"><button type="submit">Créer le code</button></div></form>
      <p class="sm muted">Un code = un profil. Supprimer un code déconnecte immédiatement tous les appareils qui l'utilisent.</p>
      <h3 style="margin-top:14px">Tester l'appli comme…</h3><select id="kVa" style="max-width:320px">${opts([['', 'Mon profil'], ...Object.entries(ROLES).filter(([k]) => k !== 'admin')], viewAs() || '')}</select></div>
      <div class="card"><h2>Codes actifs</h2><div id="kL2" class="scroll"><p class="muted">Chargement…</p></div><h3 style="margin-top:14px">Appareils connectés</h3><div id="kA" class="scroll"></div></div></div>`;
    el.querySelector('#kVa').onchange = e => setViewAs(e.target.value || null);
    let codes = [];
    const load = async () => {
      try {
        const [cs, as] = await Promise.all([fs.collection('codes').get(), fs.collection('access').get()]);
        codes = cs.docs.map(d => ({id: d.id, ...d.data()}));
        const n = {}; as.docs.forEach(d => { const c = d.data().code; n[c] = (n[c] || 0) + 1; });
        const order = {admin: 0, direction: 1, pc: 2, securite: 3, ravito: 4};
        codes.sort((a, b) => (order[a.role] ?? 9) - (order[b.role] ?? 9) || String(a.libelle).localeCompare(String(b.libelle), 'fr'));
        el.querySelector('#kL2').innerHTML = `<table class="stack"><thead><tr><th>Code</th><th>Profil</th><th>Libellé</th><th>Appareils</th><th></th></tr></thead><tbody>${codes.map(c => `<tr><td><b style="font-family:monospace;font-size:16px">${esc(c.id)}</b></td><td>${esc(ROLES[c.role] || c.role)}${c.poste ? ' · ' + esc((postes().find(p => p.key === c.poste) || {label: c.poste}).label) : ''}</td><td>${esc(c.libelle || '')}</td><td>${n[c.id] || 0}</td><td>${c.role === 'admin' && codes.filter(x => x.role === 'admin').length < 2 ? '' : `<button class="ghost sm" data-kd="${esc(c.id)}" type="button">Supprimer</button>`}</td></tr>`).join('')}</tbody></table>`;
        el.querySelector('#kA').innerHTML = `<table class="stack"><thead><tr><th>Nom</th><th>Code</th><th>Depuis</th></tr></thead><tbody>${as.docs.map(d => { const a = d.data(); return `<tr><td>${esc(a.label || '—')}</td><td>${esc(a.code)}</td><td>${a.at ? new Date(a.at).toLocaleString('fr-FR') : ''}</td></tr>`; }).join('')}</tbody></table>`;
      } catch { el.querySelector('#kL2').innerHTML = '<p class="muted">Lecture impossible (réseau ?)</p>'; }
    };
    load();
    const create = async (role, poste, libelle, custom) => {
      let code = custom ? withTBV(custom) : genCode(tagOf(role, poste));
      if (code.length < 8) throw new Error('Code trop court (8 caractères minimum)');
      if ((await fs.doc('codes/' + code).get()).exists) { if (custom) throw new Error('Ce code existe déjà'); code = genCode(tagOf(role, poste)); }
      await fs.doc('codes/' + code).set({role, poste: role === 'ravito' ? poste || null : null, libelle, at: Date.now(), by: B.uid});
      audit('Code d\'accès créé', `${ROLES[role]} — ${libelle}`);
      return code;
    };
    el.querySelector('#kF').onsubmit = async e => {
      e.preventDefault(); const r = el.querySelector('#kR').value;
      try { const code = await create(r, el.querySelector('#kP').value, el.querySelector('#kL').value.trim(), el.querySelector('#kC').value.trim()); toast('Code créé : ' + code, 8000); el.querySelector('#kL').value = ''; el.querySelector('#kC').value = ''; load(); }
      catch (er) { toast('Échec : ' + (er.message || er.code)); }
    };
    el.querySelector('#kAll').onclick = async () => {
      await load();
      const todo = [];
      for (const p of postes()) if (!codes.some(c => c.role === 'ravito' && c.poste === p.key)) todo.push(['ravito', p.key, p.label]);
      for (const [r, l] of [['pc', 'PC Course'], ['securite', 'Responsable sécurité'], ['direction', 'Direction de course']]) if (!codes.some(c => c.role === r)) todo.push([r, null, l]);
      if (!todo.length) return toast('Tous les postes ont déjà un code');
      if (!(await confirmDlg(`Créer ${todo.length} code(s) : ${todo.map(t => t[2]).join(', ')} ?`))) return;
      let ok = 0; for (const [r, p, l] of todo) { try { await create(r, p, l); ok++; } catch {} }
      toast(`${ok} code(s) créé(s)`); load();
    };
    el.querySelector('#kPrint').onclick = async () => {
      await load();
      if (!window.qrcode) await new Promise((res, rej) => { const s = document.createElement('script'); s.src = 'qrcode.js'; s.onload = res; s.onerror = rej; document.head.appendChild(s); }).catch(() => {});
      const list = codes.filter(c => c.role !== 'admin');
      if (!list.length) return toast('Aucun code à imprimer');
      const base = location.origin + location.pathname;
      const qr = t => { try { const q = window.qrcode(0, 'M'); q.addData(t); q.make(); return q.createSvgTag({cellSize: 4, margin: 0, scalable: true}); } catch { return ''; } };
      const card = c => { const url = base + '?code=' + encodeURIComponent(c.id); return `<div class="cd"><div class="t"><small>${esc(c.role === 'ravito' ? 'Poste de pointage' : ROLES[c.role] || c.role)}</small><b>${esc(c.libelle || '')}</b><div class="code">${esc(c.id)}</div><p>1. Scannez le QR code (ou ouvrez <u>${esc(base.replace(/^https?:\/\//, ''))}</u>)<br>2. Tapez votre nom, le code est déjà rempli<br>3. Entrer</p></div><div class="q">${qr(url)}</div></div>`; };
      const html = `<!DOCTYPE html><html lang="fr"><meta charset="utf-8"><title>Codes d'accès PC Course</title><style>body{font:12px Arial,sans-serif;margin:12px;color:#12261d}h1{font-size:20px;margin:0 0 4px;color:#174D3A}.note{margin:0 0 12px;color:#444}
        .g{display:grid;grid-template-columns:1fr 1fr;gap:10px}.cd{border:2px dashed #999;border-radius:10px;padding:12px;display:grid;grid-template-columns:1fr 120px;gap:10px;align-items:center;page-break-inside:avoid}
        small{display:block;text-transform:uppercase;letter-spacing:.05em;color:#168C94;font-weight:bold;font-size:10px}b{font-size:16px}.code{font:bold 24px monospace;margin:6px 0;color:#174D3A}p{margin:0;font-size:11px;line-height:1.45}.q svg{width:120px;height:120px}
        @page{size:A4;margin:10mm}</style><h1>Trail Bas Verdon — Codes d'accès PC Course</h1><p class="note">À découper et remettre au responsable de chaque poste. Ne pas diffuser publiquement. Édité le ${new Date().toLocaleString('fr-FR')}.</p><div class="g">${list.map(card).join('')}</div><script>window.onload=()=>window.print()<\/script></html>`;
      saveFile('codes_acces_PC_course.html', html);
    };
    el.addEventListener('click', async e => {
      const b = e.target.closest('[data-kd]'); if (!b) return;
      if (!(await confirmDlg('Supprimer le code ' + b.dataset.kd + ' ? Les appareils qui l\'utilisent perdent l\'accès immédiatement.'))) return;
      try { await fs.doc('codes/' + b.dataset.kd).delete(); audit('Code d\'accès supprimé', b.dataset.kd); load(); } catch (er) { toast('Échec : ' + (er.message || er.code)); }
    });
  };

  function renderMissing(el) {
    el.innerHTML = `<p><b>La base Firebase n'est pas encore branchée.</b></p><p>Le fichier <code>firebase-config.js</code> doit contenir la configuration du projet Firebase (voir le guide d'installation).</p>`;
  }
})();
