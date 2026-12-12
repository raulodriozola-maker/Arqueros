/* Sincronización con la nube (Supabase): los mismos datos en la PC y en el celular.
   - Cada entrenador entra con su correo y contraseña; solo ve sus propios datos (reglas RLS en Supabase).
   - El programa sigue funcionando sin internet: los datos se guardan siempre en el equipo y se sincronizan al volver la conexión.
   - Si se cambió lo mismo en los dos equipos, se combina por elemento (arquero, sesión, microciclo, ejercicio). */
(() => {
  const C = window.NUBE || {};
  if (!C.url || !C.key || /[?&]ver=/.test(location.search)) return; // quien abre un link compartido no usa la nube
  const API = C.url.replace(/\/+$/, ''), KEY = C.key, J = x => JSON.stringify(x);
  let ses = null, busy = false, again = false, last = null, err = '', aplicando = false, tDirty = 0, pendRender = false;
  const mem = (k, v) => v === undefined ? idb('get', k) : idb('set', k, v);

  /* ---------- cuenta ---------- */
  const MSG = {
    invalid_credentials: 'Correo o contraseña incorrectos.',
    email_not_confirmed: 'Falta confirmar el correo: abrí el mail que te mandó Supabase y tocá el enlace.',
    user_already_exists: 'Ya existe una cuenta con ese correo: tocá «Entrar».',
    weak_password: 'La contraseña es muy débil: usá al menos 8 caracteres, con letras y números.',
    over_email_send_rate_limit: 'Se mandaron muchos correos seguidos. Esperá unos minutos y probá de nuevo.',
    validation_failed: 'Revisá el correo y la contraseña.',
    same_password: 'Elegí una contraseña distinta de la anterior.'
  };
  async function auth(path, body) {
    const r = await fetch(API + '/auth/v1/' + path, { method: 'POST', headers: { apikey: KEY, 'Content-Type': 'application/json' }, body: J(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { const e = new Error(MSG[j.error_code || j.code] || j.msg || j.error_description || j.message || ('Error ' + r.status)); e.code = j.error_code || j.code; e.status = r.status; throw e; }
    return j;
  }
  async function setSes(j) {
    ses = { at: j.access_token, rt: j.refresh_token, exp: Date.now() + ((+j.expires_in || 3600) - 120) * 1000, uid: j.user.id, email: j.user.email };
    await mem('nube:ses', ses);
  }
  async function tok() {
    if (!ses) throw new Error('No hay sesión');
    if (Date.now() > ses.exp) {
      try { await setSes(await auth('token?grant_type=refresh_token', { refresh_token: ses.rt })); }
      catch (e) { if (e.status === 400 || e.status === 401) { await salir(true); throw new Error('Se cerró la sesión de la nube: volvé a entrar.'); } throw e; }
    }
    return ses.at;
  }
  async function rest(path, opt = {}) {
    const r = await fetch(API + '/rest/v1/' + path, { ...opt, headers: { apikey: KEY, Authorization: 'Bearer ' + await tok(), 'Content-Type': 'application/json', ...(opt.headers || {}) } });
    if (!r.ok) throw new Error('Nube ' + r.status + ': ' + (await r.text()).slice(0, 160));
    const t = await r.text();
    return t ? JSON.parse(t) : null;
  }
  const upsert = (tabla, conflicto, fila) => rest(tabla + '?on_conflict=' + conflicto, { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: J(fila) });

  /* ---------- combinar cambios (base = lo último sincronizado) ---------- */
  function mergeArr(b, l, r) {
    if (![...b, ...l, ...r].every(x => x && x.id)) return J(l) === J(b) ? r : l;
    const M = a => new Map(a.map(x => [x.id, x])), B = M(b), L = M(l), R = M(r), out = [], vis = new Set();
    for (const x of [...l, ...r]) {
      if (vis.has(x.id)) continue; vis.add(x.id);
      const bv = B.get(x.id), lv = L.get(x.id), rv = R.get(x.id);
      const v = J(lv) === J(bv) ? rv          // acá no cambió: vale lo de la nube (también si allá se borró)
        : J(rv) === J(bv) ? lv                // en la nube no cambió: vale lo de este equipo
        : (lv !== undefined ? lv : rv);       // cambió en los dos: gana este equipo; si acá se borró y allá se editó, queda lo editado
      if (v !== undefined) out.push(v);
    }
    return out;
  }
  function merge(b, l, r) {
    b = b || {}; const out = {};
    for (const k of new Set([...Object.keys(l), ...Object.keys(r)])) {
      const bv = b[k], lv = l[k], rv = r[k];
      const v = (Array.isArray(lv) || Array.isArray(rv)) ? mergeArr(Array.isArray(bv) ? bv : [], Array.isArray(lv) ? lv : [], Array.isArray(rv) ? rv : [])
        : J(lv) === J(bv) ? rv : lv;
      if (v !== undefined) out[k] = v;
    }
    return out;
  }

  /* ---------- sincronizar ---------- */
  function aplicar(m) {
    for (const k of Object.keys(S)) if (!(k in m)) delete S[k];
    Object.assign(S, JSON.parse(J(m)));
    aplicando = true; try { sv(); } finally { aplicando = false; }
    const a = document.activeElement;
    if (a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) && a.closest('main')) { pendRender = true; toast('Llegaron cambios desde otro equipo: se ven al cambiar de pestaña'); }
    else { try { RF[CUR](); } catch (e) {} }
  }
  async function sync(manual) {
    if (!ses) return;
    if (busy) { again = true; return; }
    busy = true; err = ''; pinta();
    try {
      const rows = await rest('estado?select=data');
      const remoto = rows && rows[0] ? rows[0].data : null;
      const base = (await mem('nube:base')) || null;
      const foto = J(S), local = JSON.parse(foto);
      let m = remoto ? merge(base, local, remoto) : local;
      if (!remoto || J(m) !== J(remoto)) await upsert('estado', 'user_id', { user_id: ses.uid, data: m, updated_at: new Date().toISOString() });
      await mem('nube:base', m);
      if (J(S) !== foto) { m = merge(local, JSON.parse(J(S)), m); again = true; }  // se editó mientras sincronizaba: se suma arriba
      if (J(m) !== J(S)) aplicar(m);
      await syncImgs();
      last = new Date();
      if (manual) toast('Datos sincronizados con la nube');
    } catch (e) {
      err = /fetch|network|Failed/i.test(e.message) ? 'Sin conexión: se sincroniza cuando vuelva internet.' : e.message;
      if (manual) toast(err);
    } finally {
      busy = false; pinta();
      if (again) { again = false; setTimeout(sync, 800); }
    }
  }
  async function syncImgs() {
    const need = [...new Set(imgKeys())].map(k => 'img:' + k);
    if (!need.length) return;
    const rem = new Set(((await rest('kv?select=k&k=like.img:*')) || []).map(x => x.k));
    let bajadas = 0;
    for (const k of need) {
      if (rem.has(k)) {
        if (!(await idb('get', k))) {
          const r = await rest('kv?select=v&k=eq.' + encodeURIComponent(k));
          if (r && r[0] && r[0].v) { await idb('set', k, r[0].v); bajadas++; }
        }
      } else {
        const v = await idb('get', k);
        if (v) await upsert('kv', 'user_id,k', { user_id: ses.uid, k, v, updated_at: new Date().toISOString() });
      }
    }
    if (bajadas) { try { RF[CUR](); } catch (e) {} }
  }
  // guarda una copia de la sesión para compartir; la nube la entrega una sola vez (función abrir_compartido)
  window.nubeCompartir = async data => {
    if (!ses) throw new Error('primero entrá a tu cuenta con el botón «Nube»');
    const r = await rest('compartidos', { method: 'POST', headers: { Prefer: 'return=representation' }, body: J({ user_id: ses.uid, data }) });
    if (!r || !r[0] || !r[0].id) throw new Error('la nube no devolvió el link');
    return r[0].id;
  };
  // token de la cuenta para llamar a las funciones de la nube (análisis de partidos)
  window.nubeToken = async () => { if (!ses) throw new Error('primero entrá a tu cuenta con el botón «Nube»'); return tok(); };
  window.nubeDirty = () => { if (aplicando || !ses) return; clearTimeout(tDirty); tDirty = setTimeout(sync, 3000); };

  /* ---------- pantalla ---------- */
  document.head.insertAdjacentHTML('beforeend', `<style>
#nubeB{margin-left:auto;background:rgba(255,255,255,.15);color:#fff;border:1px solid rgba(255,255,255,.35);border-radius:16px;padding:6px 12px;cursor:pointer;font:inherit;display:flex;align-items:center;gap:7px}
#nubeB i{width:9px;height:9px;border-radius:50%;background:#9aa7b0;display:inline-block}#nubeB i.ok{background:#4fc283}#nubeB i.sy{background:#f0b84a}#nubeB i.er{background:#ef6a5b}
#nubeM{position:fixed;inset:0;background:rgba(0,0,0,.45);display:none;align-items:flex-start;justify-content:center;z-index:30;padding:70px 14px}#nubeM.on{display:flex}
#nubeM .c{max-width:420px;width:100%}#nubeM input{width:100%}#nubeM .blk{margin-bottom:10px}#nubeM .er{color:var(--bd)}
</style>`);
  document.querySelector('header').insertAdjacentHTML('beforeend', '<button id=nubeB title="Datos en la nube"><i></i><span>Nube</span></button>');
  document.body.insertAdjacentHTML('beforeend', '<div id=nubeM><div class=c id=nubeC></div></div>');
  const $n = id => document.getElementById(id);
  $n('nubeB').onclick = () => { $n('nubeM').classList.add('on'); form(); };
  $n('nubeM').onclick = e => { if (e.target.id === 'nubeM') $n('nubeM').classList.remove('on'); };
  const hora = d => d ? String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0') : '';
  function pinta() {
    const i = $n('nubeB').querySelector('i'), s = $n('nubeB').querySelector('span');
    i.className = !ses ? '' : busy ? 'sy' : err ? 'er' : 'ok';
    s.textContent = !ses ? 'Nube' : busy ? 'Sincronizando…' : err ? 'Nube: revisar' : 'Nube ' + hora(last);
    $n('nubeB').title = !ses ? 'Guardar los datos en la nube' : err || ('Sincronizado' + (last ? ' a las ' + hora(last) : ''));
    if ($n('nubeM').classList.contains('on') && ses) form();
  }
  function form(msg, esErr) {
    const c = $n('nubeC');
    if (ses) {
      c.innerHTML = `<h2>Datos en la nube</h2><p>Conectado como <b>${esc(ses.email)}</b>.</p>
<p class=mu>${busy ? 'Sincronizando…' : last ? 'Última sincronización: ' + hora(last) : ''}</p>${err ? `<p class=er>${esc(err)}</p>` : ''}
<p class=mu>Todo lo que cargues acá se sube solo, y lo que cargues en el celular con esta misma cuenta aparece acá.</p>
<div class=row><button class=b id=nubeS>Sincronizar ahora</button><button class="b s" id=nubeX>Cerrar</button><button class="b d" id=nubeO style="margin-left:auto">Salir de la cuenta</button></div>`;
      $n('nubeS').onclick = () => sync(true);
      $n('nubeX').onclick = () => $n('nubeM').classList.remove('on');
      $n('nubeO').onclick = () => { if (confirm('¿Salir de la cuenta de la nube?\n\nLos datos quedan guardados en este equipo y en la nube; solo deja de sincronizar.')) salir(); };
      return;
    }
    c.innerHTML = `<h2>Datos en la nube</h2><p class=mu>Entrá con tu cuenta para tener los mismos datos en la PC y en el celular. Funciona también sin internet: se sincroniza cuando vuelve la conexión.</p>
<label class=blk>Correo<input id=nubeE type=email autocomplete=username></label>
<label class=blk>Contraseña<input id=nubeP type=password autocomplete=current-password></label>
${msg ? `<p class="${esErr ? 'er' : 'mu'}">${esc(msg)}</p>` : ''}
<div class=row><button class=b id=nubeI>Entrar</button><button class="b s" id=nubeR>Crear cuenta</button><button class="b s" id=nubeX style="margin-left:auto">Cerrar</button></div>
<p class=mu style="font-size:12px">La primera vez tocá «Crear cuenta»: te llega un correo para confirmarla. Después volvé acá y tocá «Entrar».</p>
<p class=mu style="font-size:13px">¿Ya tenés cuenta y no te acordás la contraseña? Escribí tu correo y tocá <a href="#" id=nubeF>Olvidé mi contraseña</a>: te mandamos un correo para elegir una nueva (tus datos no se pierden).</p>`;
    const E = $n('nubeE'), P = $n('nubeP');
    $n('nubeF').onclick = e => { e.preventDefault(); olvide(); };
    E.value = localStorage.getItem('nube:mail') || ''; (E.value ? P : E).focus();
    P.onkeydown = e => { if (e.key === 'Enter') entrar(); };
    $n('nubeI').onclick = entrar; $n('nubeR').onclick = crear; $n('nubeX').onclick = () => $n('nubeM').classList.remove('on');
  }
  const datos = () => { const email = $n('nubeE').value.trim(), password = $n('nubeP').value; localStorage.setItem('nube:mail', email); return { email, password }; };
  async function entrar() {
    const d = datos(); if (!d.email || !d.password) return form('Poné el correo y la contraseña.', true);
    try { await setSes(await auth('token?grant_type=password', d)); await mem('nube:base', null); form(); pinta(); toast('Conectado a la nube'); sync(true); }
    catch (e) { form(e.message, true); }
  }
  async function crear() {
    const d = datos(); if (!d.email || !d.password) return form('Poné el correo y una contraseña nueva (al menos 8 caracteres).', true);
    if (d.password.length < 8) return form('La contraseña tiene que tener al menos 8 caracteres.', true);
    try {
      const j = await auth('signup', d);
      if (j.access_token) { await setSes(j); await mem('nube:base', null); form(); pinta(); sync(true); }
      else form('Listo: te mandamos un correo a ' + d.email + '. Abrilo, tocá el enlace para confirmar (la página que se abre después puede dar error, no importa) y volvé acá a tocar «Entrar».');
    } catch (e) { form(e.message, true); }
  }
  // Olvidé la contraseña: Supabase manda un correo con un enlace que vuelve a esta misma página con una sesión de recuperación.
  async function olvide() {
    const email = $n('nubeE').value.trim();
    if (!email) return form('Escribí tu correo arriba y volvé a tocar «Olvidé mi contraseña».', true);
    localStorage.setItem('nube:mail', email);
    const red = /^https?:/.test(location.protocol) ? '?redirect_to=' + encodeURIComponent(location.origin + location.pathname) : '';
    try { await auth('recover' + red, { email }); form('Listo: si ese correo tiene cuenta, te mandamos un enlace a ' + email + '. Abrilo en este mismo teléfono, tocá el enlace y elegí tu contraseña nueva.'); }
    catch (e) { form(e.message, true); }
  }
  function nuevaClave(h) {
    $n('nubeM').classList.add('on');
    $n('nubeC').innerHTML = `<h2>Elegí tu contraseña nueva</h2><label class=blk>Contraseña nueva (al menos 8 caracteres)<input id=nubeN type=password autocomplete=new-password></label>
<p id=nubeNE class=er></p><div class=row><button class=b id=nubeNG>Guardar</button></div>`;
    $n('nubeNG').onclick = async () => {
      const p = $n('nubeN').value;
      if (p.length < 8) { $n('nubeNE').textContent = 'La contraseña tiene que tener al menos 8 caracteres.'; return; }
      try {
        const r = await fetch(API + '/auth/v1/user', { method: 'PUT', headers: { apikey: KEY, Authorization: 'Bearer ' + h.at, 'Content-Type': 'application/json' }, body: J({ password: p }) });
        const u = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(MSG[u.error_code || u.code] || u.msg || ('No se pudo cambiar la contraseña (' + r.status + ').'));
        await setSes({ access_token: h.at, refresh_token: h.rt, expires_in: h.exp, user: u });
        await mem('nube:base', null); form(); pinta(); toast('Contraseña cambiada. Conectado a la nube'); sync(true);
      } catch (e) { $n('nubeNE').textContent = e.message; }
    };
  }
  async function salir(silencioso) {
    ses = null; err = ''; last = null;
    await mem('nube:ses', null); await mem('nube:base', null);
    pinta(); if (!silencioso) { form(); toast('Saliste de la cuenta de la nube'); }
  }

  /* ---------- arranque ---------- */
  const goOrig = window.go;
  if (typeof goOrig === 'function') window.go = i => { goOrig(i); pendRender = false; };
  window.addEventListener('focus', () => { if (ses && !busy && Date.now() - (last ? last.getTime() : 0) > 20000) sync(); });
  window.addEventListener('online', () => sync());
  setInterval(() => { if (ses && document.visibilityState === 'visible') sync(); }, 90000);
  (async () => {
    try { ses = (await mem('nube:ses')) || null; } catch (e) { ses = null; } pinta(); if (ses) sync();
    // El enlace del correo de "Olvidé mi contraseña" vuelve acá con la sesión de recuperación en la dirección (#...)
    const hp = new URLSearchParams(location.hash.slice(1));
    if (hp.get('type') === 'recovery' && hp.get('access_token')) {
      history.replaceState(null, '', location.pathname + location.search);
      nuevaClave({ at: hp.get('access_token'), rt: hp.get('refresh_token'), exp: hp.get('expires_in') });
    } else if (hp.get('error_code') || hp.get('error')) {
      history.replaceState(null, '', location.pathname + location.search);
      $n('nubeM').classList.add('on'); form('El enlace del correo venció o ya se usó. Tocá «Olvidé mi contraseña» para pedir otro.', true);
    }
  })();
})();
