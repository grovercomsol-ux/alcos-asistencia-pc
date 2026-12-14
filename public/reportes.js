'use strict';
/* ═══════════════════════════════════════════════════════════════════════
 *  TABLEROS: 🏭 Por sección · 📅 Por fechas · 👤 Por personal
 * ═══════════════════════════════════════════════════════════════════════
 * Reglas (acordadas con el jefe de planta, dic-2026):
 *  - SOLO datos de esta PC: lo que el programa ya descargo (jornadasPorMes) + la
 *    cola sin enviar. Los tableros NUNCA consultan al servidor: se recalculan solos
 *    cuando el programa actualiza sus datos (redibujarPestanaVisible en app.js).
 *  - Horas trabajadas = tramos en una SECCION (Laboral). Ausencias (Baja, Vacacion,
 *    CNS, Permiso...) no son trabajo: se muestran en gris y no se suman.
 *  - Almuerzo: 30 min si la primera entrada del dia es antes de las 12:00; se resta
 *    de la seccion donde estaba a las 12:00 (calcularMinutosJornada, app.js).
 *  - Hora extra = tiempo fuera del horario del turno registrado.
 *  - Seccion titular = Personal.id_seccion. Trabajo en otra seccion = apoyo.
 *  - Turnos = persona por dia que trabajo en la seccion.
 *  - Los 3 tableros comparten el mismo selector: año + meses (uno, varios o todo
 *    el año). Solo se pueden elegir los meses que estan en esta PC.
 *  - Sin animaciones ni indicadores extra: solo las tablas, al instante.
 */
(function () {
  const H = m => Math.round((m || 0) / 6) / 10;                 // minutos -> horas con 1 decimal
  const fmt = m => H(m).toFixed(1);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const pad = n => String(n).padStart(2, '0');
  const MESES_C = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];
  const MESES_L = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
  const DIAS = ['dom', 'lun', 'mar', 'mié', 'jue', 'vie', 'sáb'];
  const mesActual = () => fechaHoyLaPaz().slice(0, 7);
  const nombreMes = m => MESES_L[Number(m.slice(5)) - 1] + ' ' + m.slice(0, 4);
  const mesCorto = m => MESES_C[Number(m.slice(5)) - 1];
  const $ = id => document.getElementById(id);

  // ── Datos locales ────────────────────────────────────────────────────
  function jornadasLocales(mes) {
    const dias = {};
    (jornadasPorMes[mes] || []).forEach(j => { dias[j.fecha + '|' + j.id_persona] = j; });
    (typeof outbox !== 'undefined' ? outbox : []).forEach(l => (l.filas || []).forEach(f => {
      if (!f.payload || String(f.fecha).slice(0, 7) !== mes) return;
      dias[f.fecha + '|' + f.id_persona] = { id_persona: String(f.id_persona), fecha: f.fecha, id_turno: f.payload.id_turno, tramos: f.payload.tramos || [] };
    }));
    return Object.values(dias);
  }
  const calc = j => calcularMinutosJornada(j, turnosCache || [], tiposEntradaCache || []);
  const listaSecciones = () => (catalogos && catalogos.secciones) || [];
  function indices() {
    const per = {}, sec = {};
    (personal || []).forEach(p => { per[String(p.id_persona)] = p; });
    listaSecciones().forEach(s => { sec[String(s.id_seccion)] = s.nombre; });
    return { per, N: d => sec[d] || (d ? 'Sección ' + d : 'Sin sección') };
  }

  // Recorre cada tramo: cb.trabajo(j, id, titular, seccion, normal, extra) / cb.ausencia(j, id, titular, tipo, min)
  function recorrer(jornadas, per, cb) {
    (jornadas || []).forEach(j => {
      const id = String(j.id_persona);
      const ts = per[id] ? String(per[id].id_seccion_titular || '') : '';
      const r = calc(j);
      r.tramos.forEach((t, i) => {
        if (t.categoria === 'Laboral') {
          if (t.minutos_normales == null || !t.id_seccion) return;
          let normal = t.minutos_normales;
          if (i === r.idx_almuerzo) normal -= Math.min(normal, r.minutos_almuerzo_restados || 0);
          const extra = t.minutos_extra || 0;
          if (normal + extra > 0) cb.trabajo(j, id, ts, String(t.id_seccion), normal, extra);
        } else if (t.tipo_nombre && !/^salida regular$/i.test(t.tipo_nombre)) {
          const ini = hhmmAMin(t.hora_inicio), fin = hhmmAMin(t.hora_fin);
          cb.ausencia(j, id, ts, t.tipo_nombre, (ini != null && fin != null && fin > ini) ? fin - ini : 0);
        }
      });
    });
  }

  // Por sección: { idSeccion: { v: {clave: minutos}, n: {clave: turnos} } }
  // claves: asis, extra, aus:<tipo>, apo:<seccion origen>, tit, apo, total, aus
  function mapaSecciones(jornadas, per) {
    const S = {};
    const g = d => (S[d] = S[d] || { v: {}, n: {}, sets: {} });
    const sumar = (d, k, min, clave) => {
      const s = g(d); s.v[k] = (s.v[k] || 0) + min;
      if (clave) (s.sets[k] = s.sets[k] || new Set()).add(clave);
    };
    recorrer(jornadas, per, {
      trabajo(j, id, ts, d, normal, extra) {
        const c = j.fecha + '|' + id;
        if (d === ts) { sumar(d, 'asis', normal, c); if (extra) sumar(d, 'extra', extra, null); }
        else sumar(d, 'apo:' + ts, normal + extra, c);
        (g(d).sets.turnos = g(d).sets.turnos || new Set()).add(c);
      },
      ausencia(j, id, ts, tipo, min) { sumar(ts, 'aus:' + tipo, min, j.fecha + '|' + id); }
    });
    Object.values(S).forEach(s => {
      Object.keys(s.sets).forEach(k => { s.n[k] = s.sets[k].size; });
      const v = s.v, suma = pre => Object.keys(v).filter(k => k.startsWith(pre)).reduce((a, k) => a + v[k], 0);
      v.tit = (v.asis || 0) + (v.extra || 0);
      v.apo = suma('apo:');
      v.aus = suma('aus:');
      v.total = v.tit + v.apo;
    });
    return S;
  }

  // Por fechas / por personal: { idPersona: { fecha: minutos } } (solo trabajo)
  function minutosPorPersona(jornadas, per) {
    const o = {};
    recorrer(jornadas, per, {
      trabajo(j, id, ts, d, normal, extra) { const p = (o[id] = o[id] || {}); p[j.fecha] = (p[j.fecha] || 0) + normal + extra; },
      ausencia() {}
    });
    return o;
  }

  // Todas las secciones y todo el personal activo (aunque no tengan horas).
  function gruposPersonal(ix) {
    const G = {};
    const g = d => (G[d] = G[d] || { id: d, nombre: ix.N(d), personas: [] });
    listaSecciones().forEach(s => g(String(s.id_seccion)));
    Object.values(ix.per).forEach(p => g(String(p.id_seccion_titular || '')).personas.push({ id: String(p.id_persona), nombre: p.nombre }));
    return Object.values(G).sort((a, b) => a.nombre.localeCompare(b.nombre));
  }

  // Sin animaciones: todo se pinta al instante (el encargado no espera nada).
  function terminarPintado() {}

  // ── Selector compartido: año + meses ─────────────────────────────────
  const sel = new Set();
  let anioSel = null;
  const enPC = m => !!jornadasPorMes[m];
  const mesesDisponibles = y => MESES_C.map((_, i) => y + '-' + pad(i + 1)).filter(enPC);
  function asegurarSeleccion() {
    if (!anioSel) anioSel = mesActual().slice(0, 4);
    [...sel].forEach(m => { if (!enPC(m)) sel.delete(m); });
    if (!sel.size) { const d = mesesDisponibles(anioSel); if (d.length) sel.add(d.includes(mesActual()) ? mesActual() : d[d.length - 1]); }
  }
  const mesesElegidos = () => { asegurarSeleccion(); return [...sel].sort(); };
  function etiquetaMeses(meses) {
    if (meses.length === 1) return nombreMes(meses[0]);
    if (meses.length === 12) return 'todo ' + meses[0].slice(0, 4);
    return meses.map(mesCorto).join(', ') + ' ' + meses[0].slice(0, 4);
  }
  function htmlSelector() {
    asegurarSeleccion();
    const y1 = Number(mesActual().slice(0, 4));
    let anios = '';
    for (let y = y1; y >= Math.min(2026, y1); y--) anios += `<option${String(y) === anioSel ? ' selected' : ''}>${y}</option>`;
    const disp = mesesDisponibles(anioSel);
    const todo = disp.length > 1 && sel.size === disp.length && disp.every(m => sel.has(m));
    return `<select class="rs-anio" title="Año">${anios}</select><div class="rs-chips">`
      + MESES_C.map((n, i) => {
        const m = anioSel + '-' + pad(i + 1);
        return `<button class="rs-chip${sel.has(m) ? ' on' : ''}" data-m="${m}"${enPC(m) ? '' : ' disabled title="Este mes no está en esta PC"'}>${n}</button>`;
      }).join('')
      + `<button class="rs-chip todo${todo ? ' on' : ''}" data-m="todo"${disp.length > 1 ? '' : ' disabled'}>Todo el año</button></div>`;
  }
  document.addEventListener('click', e => {
    const b = e.target.closest && e.target.closest('.rs-selector .rs-chip');
    if (!b || b.disabled) return;
    const m = b.dataset.m;
    if (m === 'todo') {
      const d = mesesDisponibles(anioSel);
      const yaTodo = sel.size === d.length && d.every(x => sel.has(x));
      sel.clear();
      if (yaTodo) sel.add(d[d.length - 1]); else d.forEach(x => sel.add(x));
    } else if (sel.has(m)) { if (sel.size > 1) sel.delete(m); }
    else sel.add(m);
    pintarVisible();
  });
  document.addEventListener('change', e => {
    if (!e.target.classList || !e.target.classList.contains('rs-anio')) return;
    anioSel = e.target.value; sel.clear();
    pintarVisible();
  });

  // ── Piezas comunes de presentacion ───────────────────────────────────
  const vacio = txt => `<div class="rs-vacio"><div>📭</div>${esc(txt)}</div>`;
  const celda = m => m ? fmt(m) : '';

  // Tabla de personal agrupada por sección titular. cols: [{clave, cab}] · valor(id, clave) -> minutos
  // opts: total (columna Total) · porTotal (ordenar de mayor a menor) · calor (celdas con color segun horas) · barra (barra en el total)
  function tablaPersonal(ix, cabExtra, cols, valor, opts) {
    const gs = gruposPersonal(ix);
    const filasG = gs.map(g => {
      const L = g.personas.map(p => { const vals = cols.map(c => valor(p.id, c.clave)); return { ...p, vals, total: vals.reduce((a, x) => a + x, 0) }; });
      L.sort(opts.porTotal ? (a, b) => b.total - a.total || a.nombre.localeCompare(b.nombre) : (a, b) => a.nombre.localeCompare(b.nombre));
      return { g, L };
    });
    const maxP = Math.max(1, ...filasG.map(x => Math.max(0, ...x.L.map(p => p.total))));
    const cal = m => {
      if (!opts.calor || !m) return '';
      const a = Math.min(1, m / 600);                                 // 10 h = color pleno
      return ` style="background:rgba(46,125,50,${(0.10 + 0.32 * a).toFixed(2)})"`;
    };
    const barra = m => opts.barra && m ? ` style="background:linear-gradient(90deg,#C8E6C9 ${Math.round(100 * m / maxP)}%,transparent ${Math.round(100 * m / maxP)}%)"` : '';
    let h = `<div class="rs-scroll"><table class="rs-tabla rs-pf"><thead>${cabExtra || ''}<tr><th class="t c1">Área</th><th class="t c2">Nombres y apellidos</th>`
      + cols.map(c => `<th>${c.cab}</th>`).join('') + (opts.total ? '<th class="tt">Total</th>' : '') + '</tr></thead><tbody>';
    const gran = cols.map(() => 0); let granT = 0;
    filasG.forEach(({ g, L }) => {
      if (!L.length) {
        h += `<tr class="gris"><td class="t c1"><b>${esc(g.nombre)}</b></td><td class="t c2">(sin personal)</td>` + cols.map(() => '<td></td>').join('') + (opts.total ? '<td></td>' : '') + '</tr>';
        return;
      }
      const tg = cols.map(() => 0); let tt = 0;
      L.forEach((p, i) => {
        p.vals.forEach((x, k) => { tg[k] += x; });
        tt += p.total;
        h += `<tr><td class="t c1">${i === 0 ? '<b>' + esc(g.nombre) + '</b>' : ''}</td><td class="t c2">${esc(p.nombre)}</td>`
          + p.vals.map(x => `<td${cal(x)}${!opts.total ? barra(x) : ''}>${celda(x)}</td>`).join('')
          + (opts.total ? `<td class="tt"${barra(p.total)}>${celda(p.total)}</td>` : '') + '</tr>';
      });
      tg.forEach((x, k) => { gran[k] += x; });
      granT += tt;
      h += `<tr class="tot"><td class="t c1">Total ${esc(g.nombre)}</td><td class="c2"></td>` + tg.map(x => `<td>${celda(x)}</td>`).join('')
        + (opts.total ? `<td class="tt">${fmt(tt)}</td>` : '') + '</tr>';
    });
    h += '<tr class="gran"><td class="t c1">Total general</td><td class="c2"></td>' + gran.map(x => `<td>${celda(x)}</td>`).join('')
      + (opts.total ? `<td class="tt">${fmt(granT)}</td>` : '') + '</tr></tbody></table></div>';
    return { html: h, total: granT };
  }

  // ── 🏭 Por sección ───────────────────────────────────────────────────
  // Verde = suma a las horas-hombre (asistencia, horas extra, apoyo). Gris = no suma (ausencias).
  const COL = { asis: '#2E7D32', extra: '#66BB6A', apo: '#A5D6A7', aus: '#C5CED8' };
  const graficos = new Set();
  function dona(v) {
    const p = { asis: v.asis || 0, extra: v.extra || 0, apo: v.apo || 0, aus: v.aus || 0 };
    const suma = p.asis + p.extra + p.apo, todo = suma + p.aus || 1;
    const r = 46, C = 2 * Math.PI * r;
    let off = 0, arcos = '';
    ['asis', 'extra', 'apo', 'aus'].forEach((k, i) => {
      if (!p[k]) return;
      const l = C * p[k] / todo;
      arcos += `<circle r="${r}" cx="60" cy="60" fill="none" stroke="${COL[k]}" stroke-width="20" style="stroke-dasharray:${l} ${C - l};animation-delay:${i * 0.12}s" stroke-dashoffset="${-off}" transform="rotate(-90 60 60)"/>`;
      off += l;
    });
    const ley = (k, t) => p[k] ? `<div class="rs-ley-f${k === 'aus' ? ' g' : ''}"><i style="background:${COL[k]}"></i><span>${t}</span><b>${fmt(p[k])} h</b><small>${Math.round(100 * p[k] / todo)} %</small></div>` : '';
    return `<div class="rs-dona"><svg viewBox="0 0 120 120" width="130" height="130"><circle r="${r}" cx="60" cy="60" fill="none" stroke="#F1F4F8" stroke-width="20"/>${arcos}
      <text x="60" y="58" text-anchor="middle" class="d1">${fmt(suma)}</text><text x="60" y="74" text-anchor="middle" class="d2">horas-hombre</text></svg>
      <div>${ley('asis', 'Asistencia en área')}${ley('extra', 'Horas extra')}${ley('apo', 'Apoyo recibido')}${ley('aus', 'Ausencias (no suman)')}</div></div>`;
  }
  document.addEventListener('click', e => {
    const b = e.target.closest && e.target.closest('.rs-gbtn');
    if (!b) return;
    const s = b.dataset.sec;
    if (graficos.has(s)) graficos.delete(s); else graficos.add(s);
    pintarSeccion();
  });

  function pintarSeccion() {
    const c = $('porarea-contenido'), s0 = $('sel-porarea');
    if (!c) return;
    const meses = mesesElegidos();
    if (s0) s0.innerHTML = htmlSelector();
    if (!meses.length) { c.innerHTML = vacio('No hay meses con datos en esta PC.'); return terminarPintado(c); }
    const ix = indices(), etiqueta = etiquetaMeses(meses), varios = meses.length > 1;
    const porMes = meses.map(m => mapaSecciones(jornadasLocales(m), ix.per));
    const T = mapaSecciones([].concat(...meses.map(jornadasLocales)), ix.per);
    const ids = Object.keys(T).filter(d => T[d].v.total || T[d].v.aus)
      .sort((a, b) => T[b].v.total - T[a].v.total || ix.N(a).localeCompare(ix.N(b)));
    if (!ids.length) { c.innerHTML = vacio('No hay registros en ' + etiqueta + '.'); return terminarPintado(c); }
    const K = ids.reduce((t, d) => ({ total: t.total + T[d].v.total, apo: t.apo + T[d].v.apo, extra: t.extra + (T[d].v.extra || 0),
      aus: t.aus + T[d].v.aus, turnos: t.turnos + (T[d].n.turnos || 0) }), { total: 0, apo: 0, extra: 0, aus: 0, turnos: 0 });
    let h = '';

    // Encabezado: por cada mes, Horas-hombre y Turnos (para comparar); al final el total.
    const par = '<th>Horas-hombre</th><th>Turnos</th>';
    h += '<div class="rs-card-tabla"><div class="rs-scroll"><table class="rs-tabla rs-sec"><thead>';
    if (varios) {
      h += '<tr class="cabmes"><th class="t" rowspan="2">Sección / clasificación</th>'
        + meses.map(m => `<th colspan="2" class="mes">${esc(nombreMes(m))}</th>`).join('')
        + '<th colspan="2" class="mes tt">Total</th><th class="gcol" rowspan="2"></th></tr>'
        + '<tr>' + meses.map(() => par).join('') + '<th class="tt">Horas-hombre</th><th class="tt">Turnos</th></tr>';
    } else {
      h += '<tr><th class="t">Sección / clasificación</th><th class="tt">Horas-hombre</th><th class="tt">Turnos</th><th class="gcol"></th></tr>';
    }
    h += '</thead><tbody>';
    ids.forEach((d, si) => {
      const s = T[d], v = s.v;
      const aus = Object.keys(v).filter(k => k.startsWith('aus:')).sort();
      const apo = Object.keys(v).filter(k => k.startsWith('apo:')).sort((a, b) => v[b] - v[a]);
      const F = [{ k: 'total', txt: ix.N(d), cls: 'cab' }];
      if (v.asis || v.extra || aus.length) {
        F.push({ k: 'tit', txt: 'Titulares (personal de la sección)', cls: 'grp' });
        if (v.asis) F.push({ k: 'asis', txt: 'Asistencia en área', cls: 'it' });
        if (v.extra) F.push({ k: 'extra', txt: 'Horas extra', cls: 'it', sinTurnos: true });
        aus.forEach(k => F.push({ k, txt: k.slice(4), cls: 'it aus' }));
      }
      if (apo.length) {
        F.push({ k: 'apo', txt: 'Apoyo recibido (personal de otras secciones)', cls: 'grp' });
        apo.forEach(k => F.push({ k, txt: 'De ' + ix.N(k.slice(4)), cls: 'it' }));
      }
      const abierto = graficos.has(d);
      const hh = (src, k) => src && src.v[k] ? fmt(src.v[k]) : '';
      const tu = (src, f) => !src ? '' : f.k === 'total' ? (src.n.turnos || '') : (f.cls === 'grp' || f.sinTurnos ? '' : (src.n[f.k] || ''));
      F.forEach((f, i) => {
        let nombre = esc(f.txt) + (f.cls.includes('aus') ? ' <small>(no suma)</small>' : '');
        if (f.k === 'total') {
          nombre = `<div class="nom"><span>${esc(f.txt)}</span><button class="rs-gbtn${abierto ? ' on' : ''}" data-sec="${esc(d)}" title="${abierto ? 'Ocultar' : 'Ver'} gráfico">📊</button></div>`;
        }
        h += `<tr class="${f.cls}"${f.k === 'total' ? ` style="--i:${si}"` : ''}><td class="t">${nombre}</td>`
          + (varios ? porMes.map(pm => `<td class="m">${hh(pm[d], f.k)}</td><td class="m n">${tu(pm[d], f)}</td>`).join('') : '')
          + `<td class="tt">${hh(s, f.k)}</td><td class="tt n">${tu(s, f)}</td>`
          + (i === 0 ? `<td class="gcell${abierto ? ' on' : ''}" rowspan="${F.length}">${abierto ? dona(v) : ''}</td>` : '') + '</tr>';
      });
    });
    h += '<tr class="gran"><td class="t">Total general</td>'
      + (varios ? porMes.map(pm => `<td class="m">${fmt(ids.reduce((a, d) => a + (pm[d] ? pm[d].v.total : 0), 0))}</td><td class="m n">${ids.reduce((a, d) => a + (pm[d] ? pm[d].n.turnos || 0 : 0), 0)}</td>`).join('') : '')
      + `<td class="tt">${fmt(K.total)}</td><td class="tt n">${K.turnos}</td><td class="gcell"></td></tr></tbody></table></div></div>`
      + `<p class="rs-nota"><span class="rs-dot v"></span> suma a las horas-hombre &nbsp; <span class="rs-dot g"></span> no suma (ausencias) &nbsp;·&nbsp;
         Horas-hombre = trabajo de los titulares en su sección + apoyo recibido. Turnos = persona por día que trabajó en la sección. 📊 = gráfico de la sección.</p>`;
    c.innerHTML = h;
    terminarPintado(c);
  }

  // ── 📅 Por fechas ────────────────────────────────────────────────────
  function pintarFechas() {
    const c = $('porfechas-contenido'), s0 = $('sel-porfechas');
    if (!c) return;
    const meses = mesesElegidos();
    if (s0) s0.innerHTML = htmlSelector();
    if (!meses.length) { c.innerHTML = vacio('No hay meses con datos en esta PC.'); return terminarPintado(c); }
    const ix = indices(), etiqueta = etiquetaMeses(meses);
    const mp = minutosPorPersona([].concat(...meses.map(jornadasLocales)), ix.per);
    const conReg = new Set(); Object.values(mp).forEach(o => Object.keys(o).forEach(f => conReg.add(f)));
    // Todos los dias de los meses elegidos; los domingos solo si alguien trabajo.
    const cols = [], cabMes = [];
    meses.forEach(m => {
      const [y, mm] = m.split('-').map(Number);
      let n = 0;
      for (let d = 1; d <= new Date(y, mm, 0).getDate(); d++) {
        const f = m + '-' + pad(d), dow = new Date(y, mm - 1, d).getDay();
        if (dow === 0 && !conReg.has(f)) continue;
        cols.push({ clave: f, cab: `${d}<small>${DIAS[dow]}</small>` }); n++;
      }
      cabMes.push(`<th colspan="${n}" class="mes">${esc(nombreMes(m))}</th>`);
    });
    const cabExtra = `<tr class="cabmes"><th class="c1"></th><th class="c2"></th>${cabMes.join('')}<th></th></tr>`;
    const t = tablaPersonal(ix, cabExtra, cols, (id, f) => (mp[id] && mp[id][f]) || 0, { total: true, calor: true });
    const n = Object.keys(mp).length;
    c.innerHTML = ''
      + `<div class="rs-card-tabla">${t.html}</div><p class="rs-nota"><span class="rs-dot v"></span> más intenso = más horas ese día.
         Horas trabajadas por cada persona, día por día, agrupadas por su sección titular. Incluye apoyo y horas extra; no incluye ausencias. Los domingos solo aparecen si alguien trabajó.</p>`;
    terminarPintado(c);
  }

  // ── 👤 Por personal ──────────────────────────────────────────────────
  function pintarPersonal() {
    const c = $('resumen-contenido'), s0 = $('sel-resumen');
    if (!c) return;
    const meses = mesesElegidos();
    if (s0) s0.innerHTML = htmlSelector();
    if (!meses.length) { c.innerHTML = vacio('No hay meses con datos en esta PC.'); return terminarPintado(c); }
    const ix = indices(), etiqueta = etiquetaMeses(meses), varios = meses.length > 1;
    const porMes = {};
    meses.forEach(m => {
      const mp = minutosPorPersona(jornadasLocales(m), ix.per), o = {};
      Object.keys(mp).forEach(id => { o[id] = Object.values(mp[id]).reduce((a, x) => a + x, 0); });
      porMes[m] = o;
    });
    const cols = varios ? meses.map(m => ({ clave: m, cab: mesCorto(m) })) : [{ clave: meses[0], cab: 'Horas' }];
    const t = tablaPersonal(ix, '', cols, (id, m) => porMes[m][id] || 0, { total: varios, porTotal: true, barra: true });
    const trabajaron = new Set(); Object.values(porMes).forEach(o => Object.keys(o).forEach(id => trabajaron.add(id)));
    const n = trabajaron.size;
    c.innerHTML = ''
      + `<div class="rs-card-tabla">${t.html}</div><p class="rs-nota">Horas trabajadas por cada persona, agrupadas por su sección titular y ordenadas de mayor a menor (la barra verde compara con quien más trabajó). Vacaciones, bajas, permisos, etc. no se suman.</p>`;
    terminarPintado(c);
  }

  // ── Estilos y apertura ───────────────────────────────────────────────
  function estilos() {
    if ($('estilos-tableros')) return;
    const st = document.createElement('style');
    st.id = 'estilos-tableros';
    st.textContent = `
#panel-resumen,#panel-porfechas,#panel-porarea{padding:22px 26px;background:linear-gradient(180deg,#E9EFF7 0,#F3F6FA 260px);min-height:calc(100vh - 140px)}
.rs-barra{display:flex;gap:14px;align-items:center;flex-wrap:wrap;background:#fff;border-radius:16px;padding:14px 20px;margin-bottom:18px;
  box-shadow:0 1px 2px rgba(16,40,80,.06),0 8px 24px rgba(16,40,80,.06);border:1px solid #E3EAF3;position:relative;overflow:hidden}
.rs-barra::before{content:'';position:absolute;left:0;top:0;bottom:0;width:5px;background:linear-gradient(180deg,#1565C0,#2E7D32)}
.rs-cab{display:flex;flex-direction:column;margin-right:auto;line-height:1.3;padding-left:6px}
.rs-cab b{font-size:20px;color:#12304D;letter-spacing:-.01em}.rs-cab span{font-size:12.5px;color:#6B7C93}
.rs-selector{display:flex;gap:10px;align-items:center;flex-wrap:wrap}
.rs-anio{padding:6px 10px;border:1px solid #D6E4F5;border-radius:10px;font-size:14px;background:#F7FAFE;color:#12304D;font-weight:700;cursor:pointer}
.rs-chips{display:flex;gap:2px;flex-wrap:wrap;align-items:center;background:#F1F5FA;border-radius:12px;padding:3px}
.rs-chip{border:none;background:transparent;border-radius:9px;padding:6px 11px;font-size:13px;cursor:pointer;color:#33475B;}
.rs-chip:hover:not(:disabled){background:#fff;color:#1565C0}
.rs-chip.on{background:#1565C0;color:#fff;box-shadow:0 3px 10px rgba(21,101,192,.35)}
.rs-chip:disabled{opacity:.32;cursor:default}
.rs-chip.todo{margin-left:4px;font-weight:600}
.rs-card-tabla{background:#fff;border-radius:16px;border:1px solid #E3EAF3;box-shadow:0 1px 2px rgba(16,40,80,.05),0 8px 24px rgba(16,40,80,.06);padding:8px;overflow:hidden}
.rs-scroll{overflow-x:auto;max-width:100%}
.rs-nota{font-size:12px;color:#6B7C93;margin:12px 6px 0;line-height:1.6}
.rs-dot{display:inline-block;width:10px;height:10px;border-radius:3px;vertical-align:-1px}.rs-dot.v{background:#2E7D32}.rs-dot.g{background:#C5CED8}
.rs-vacio{background:#fff;border-radius:16px;border:1px dashed #C9D3E0;padding:46px;text-align:center;color:#6B7C93}.rs-vacio div{font-size:36px;margin-bottom:8px}
.rs-tabla{border-collapse:separate;border-spacing:0;font-size:13px;width:auto}
.rs-tabla th,.rs-tabla td{border-bottom:1px solid #EDF1F6;padding:7px 11px;text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}
.rs-tabla thead th{background:#F4F7FB;color:#1F3B5B;font-weight:600;font-size:12.5px;border-bottom:2px solid #D6E4F5;position:sticky;top:0;z-index:2}
.rs-tabla thead tr.cabmes th{border-bottom:1px solid #E3EAF3}
.rs-tabla thead th.mes{text-align:center;color:#1565C0;text-transform:capitalize;font-weight:700}
.rs-tabla td.t,.rs-tabla th.t{text-align:left}
.rs-tabla tbody tr{}
.rs-tabla tbody tr:not(.cab):not(.gran):not(.tot):not(.grp):hover td{background:#F3F8FF}
.rs-tabla td.tt,.rs-tabla th.tt{font-weight:700}
.rs-tabla tr.tot td{background:#EEF4FB;font-weight:700;color:#16324F}
.rs-tabla tr.gran td{background:#12304D;color:#fff;font-weight:700}
.rs-tabla tr.gris td{color:#9AA5B5}
.rs-pf th small{display:block;font-weight:400;color:#8A96A8;font-size:10.5px}
.rs-pf th,.rs-pf td{padding:6px 8px}
.rs-pf .c1,.rs-pf .c2{position:sticky;background:#fff;z-index:1}
.rs-pf .c1{left:0;min-width:130px}.rs-pf .c2{left:130px;min-width:210px;border-right:2px solid #D6E4F5}
.rs-pf thead .c1,.rs-pf thead .c2{z-index:3;background:#F4F7FB}
.rs-pf tr.tot td.c1,.rs-pf tr.tot td.c2{background:#EEF4FB}
.rs-pf tr.gran td.c1,.rs-pf tr.gran td.c2{background:#12304D}
.rs-pf td.tt{background:#FAFCFE}
.rs-sec td{padding:8px 12px}
.rs-sec td.n,.rs-sec th.n{color:#6B7C93}
.rs-sec tr.cab td{background:linear-gradient(90deg,#1565C0,#1E88E5);color:#fff;font-weight:700;font-size:14px;border-bottom:none}
.rs-sec tr.cab td.tt{background:#0D47A1}
.rs-sec tr.cab td.n{color:#E3F2FD}
.rs-sec tr.cab td.t{border-radius:10px 0 0 0}
.rs-sec .nom{display:flex;align-items:center;gap:8px}
.rs-sec tr.grp td{background:#F6F8FB;font-weight:600;color:#33475B}
.rs-sec tr.it td.t{padding-left:32px}
.rs-sec tr.it:not(.aus) td:not(.t):not(.n){color:#2E7D32;font-weight:600}
.rs-sec tr.aus td{color:#9AA5B5;font-style:italic}
.rs-sec tr.aus td:not(.t){font-weight:400}
.rs-sec small{color:#9AA5B5}
.rs-sec th.gcol{background:transparent;border:none}
.rs-sec td.gcell,.rs-sec tr.cab td.gcell,.rs-sec tr.gran td.gcell{background:#fff;color:#33475B;font-weight:400;font-size:13px;border:none;vertical-align:top;padding:0}
.rs-sec td.gcell.on{padding:16px 20px}
.rs-sec td.gcell.on>div{background:#FBFDFF;border:1px solid #E3EAF3;border-left:4px solid #2E7D32;border-radius:12px;padding:12px 16px;box-shadow:0 6px 18px rgba(16,40,80,.06)}
.rs-gbtn{border:none;background:rgba(255,255,255,.2);border-radius:7px;cursor:pointer;padding:2px 7px;font-size:13px;}
.rs-gbtn:hover{background:rgba(255,255,255,.45)}.rs-gbtn.on{background:#fff}
.rs-dona{display:flex;gap:18px;align-items:center}
.rs-dona .d1{font-size:18px;font-weight:700;fill:#1B5E20}.rs-dona .d2{font-size:9.5px;fill:#6B7C93}
.rs-ley-f{display:grid;grid-template-columns:14px 1fr auto 40px;gap:8px;align-items:center;font-size:12.5px;padding:3px 0;text-align:left}
.rs-ley-f i{width:12px;height:12px;border-radius:3px}.rs-ley-f b{color:#1B5E20}.rs-ley-f small{color:#6B7C93;text-align:right}
.rs-ley-f.g span,.rs-ley-f.g b{color:#8A96A8}
`;
    document.head.appendChild(st);
  }

  const visible = id => { const p = $(id); return p && !p.classList.contains('tab-panel-hidden'); };
  function pintarVisible() {
    if (visible('panel-porarea')) pintarSeccion();
    if (visible('panel-porfechas')) pintarFechas();
    if (visible('panel-resumen')) pintarPersonal();
  }

  // Nombres que usa app.js (switchTab y redibujarPestanaVisible)
  window.abrirPorArea = () => { estilos(); pintarSeccion(); };
  window.abrirPorFechas = () => { estilos(); pintarFechas(); };
  window.abrirResumen = () => { estilos(); pintarPersonal(); };
  window.porAreaPintarLocal = pintarSeccion;
  window.porFechasPintarLocal = pintarFechas;
  window.resumenPintarLocal = pintarPersonal;
  window.__tableros = { mapaSecciones, minutosPorPersona };   // para pruebas
})();
