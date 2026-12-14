'use strict';
/* ═══════════════════════════════════════════════════════════════════════
 *  Adaptador a la base normalizada (servidor v29, diciembre 2026)
 * ═══════════════════════════════════════════════════════════════════════
 * El servidor solo guarda MARCAS (id_marca, persona, fecha_hora, tipo de
 * entrada, turno, quien registro, creado, editado, eliminado, revision). La
 * Planilla trabaja con "jornadas" (persona + dia + turno + tramos): este
 * archivo traduce entre los dos mundos.
 *
 *  - Leer: cada marca abre un tramo; "Salida regular" (12) despues de un
 *    tramo abierto es su hora de fin. Repetidas no hacen tramos nuevos: otra
 *    entrada al mismo tipo con el tramo abierto es una confirmacion (si el
 *    tramo era la propuesta automatica, la marca real de la tablet manda) y
 *    una salida con el tramo ya cerrado no cambia nada.
 *  - Marcas de tablet que llegaron TARDE (revision = PENDIENTE): no entran al
 *    dia; van en jornada.pendientes hasta que el encargado las Agregue o las
 *    Descarte (⚠ en la fila).
 *  - version de un dia = su sello en el servidor (ultimo cambio, sin contar
 *    las pendientes) como numero AAAAMMDDHHMMSS. Se manda como "base" al
 *    guardar: si alguien cambio ese dia despues, el servidor no pisa nada y
 *    vuelve como conflicto ⚠.
 *  - Guardar: UN viaje (guardar_dias) por lote. Las marcas que ya existen se
 *    EDITAN en su fila; las nuevas se agregan; las quitadas se eliminan. Los
 *    id salen del uuid de cada tramo: un reintento no duplica ni cambia nada.
 *    Una propuesta automatica sin tocar se guarda con id "prop_…".
 *  - datos_iniciales.js (si existe) da catalogos por defecto: la primera vez
 *    el programa abre al instante y se actualiza por detras.
 * Debe cargarse DESPUES de app.js (reemplaza apiGas y apiGasCrudo).
 */
(function () {
  const TIPO_SALIDA = '12';            // "Salida regular": cierra el tramo anterior
  const MAX_TABLET = 32;               // Encargados 1–32 = tablets
  const MIGRACION_KEY = 'alcos_v24_migrado';
  const PENDIENTE = 'PENDIENTE';

  // ── Migracion local (una sola vez por PC) ──────────────────────────
  // Encargados viejos 1–7 pasan a 33–39; lo guardado del modelo anterior
  // (jornadas, cola, borradores) no sirve con la base nueva.
  try {
    if (!localStorage.getItem(MIGRACION_KEY)) {
      const cfg = JSON.parse(localStorage.getItem('alcos_config') || 'null');
      if (cfg && cfg.id_encargado && Number(cfg.id_encargado) <= MAX_TABLET) {
        cfg.id_encargado = String(Number(cfg.id_encargado) + 32);
        localStorage.setItem('alcos_config', JSON.stringify(cfg));
      }
      ['alcos_jornadas_cache', 'alcos_planilla_estado_v1', 'alcos_catalogos_cache',
        'alcos_tipos_entrada_cache', 'alcos_turnos_cache', 'alcos_tablets_cache'].forEach(k => localStorage.removeItem(k));
      localStorage.setItem(MIGRACION_KEY, '1');
    }
    localStorage.removeItem('alcos_v24_firmas');   // versiones viejas (antes de v29): ya no se usan
  } catch (e) { /* sin disco: se sigue igual */ }

  // ── Llamada cruda al servidor (via el relay local /api/gas) ──────────
  async function gas(action, payload) {
    const res = await fetch('/api/gas/' + action, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload || {})
    });
    let data = null;
    try { data = await res.json(); } catch (e) { data = null; }
    if ((typeof res.status === 'number' && res.status >= 500) || !data) {
      const err = new Error((data && data.error) || 'Sin conexión con el servidor');
      err.red = true;
      throw err;
    }
    return data;
  }

  // Catalogo nuevo, compartido por varios pedidos que llegan juntos.
  let catPromesa = null, catHora = 0;
  function catalogoNuevo() {
    if (catPromesa && Date.now() - catHora < 10000) return catPromesa;
    catHora = Date.now();
    catPromesa = gas('get_catalogos', {}).then(r => { if (!r.ok) throw new Error(r.error || 'Error'); return r; });
    catPromesa.catch(() => { catPromesa = null; });
    return catPromesa;
  }

  const s = v => (v === null || v === undefined) ? '' : String(v).trim();
  const esTablet = id => { const n = Number(id); return Number.isInteger(n) && n >= 1 && n <= MAX_TABLET; };
  const esProp = id => String(id || '').indexOf('prop_') === 0;
  const eliminada = m => m.anulada === 'SI' || !!s(m.eliminado);
  const esPendiente = m => !eliminada(m) && s(m.revision) === PENDIENTE;

  // ── Sello (version) de un dia ────────────────────────────────────────
  // 'AAAA-MM-DD HH:MM:SS' <-> numero AAAAMMDDHHMMSS (lo que app.js guarda como version).
  const numSello = t => { const d = s(t).replace(/\D/g, ''); return d.length === 14 ? Number(d) : 0; };
  const selloTxt = v => {
    const d = String(Math.trunc(Number(v) || 0));
    return /^20\d{12}$/.test(d) ? d.replace(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/, '$1-$2-$3 $4:$5:$6') : '';
  };
  // Igual que selloDia del servidor: el ultimo creado/editado/eliminado, sin las pendientes.
  function selloDeMarcas(marcas) {
    let x = '';
    (marcas || []).forEach(m => {
      if (esPendiente(m)) return;
      [m.creado, m.editado, m.eliminado].forEach(t => { t = s(t); if (t > x) x = t; });
    });
    return x;
  }

  // ── Marcas → tramos (misma regla en la tablet) ───────────────────────
  // marcas: vivas y ya ordenadas por hora. Devuelve { tramos, extra } donde
  // extra = ids de marcas vivas que no quedaron como tramo (repetidas).
  function armarTramos(marcas) {
    const tramos = [], extra = [];
    marcas.forEach(m => {
      const tipo = s(m.id_tipo_entrada), ult = tramos[tramos.length - 1];
      const tablet = esTablet(m.id_encargado) ? s(m.id_encargado) : '';
      if (tipo === TIPO_SALIDA) {
        if (ult && !ult.hora_fin && ult.id_tipo_entrada !== TIPO_SALIDA) {
          ult.hora_fin = m.hora;
          ult.id_tramo = m.id_marca;          // id de la marca de fin (para poder editarla)
          return;
        }
        if (ult) { extra.push(m.id_marca); return; }   // salida repetida: no cambia nada
      } else if (ult && !ult.hora_fin && ult.id_tipo_entrada === tipo) {
        // Mismo tipo con el tramo abierto: confirmacion. Si el tramo era la propuesta
        // automatica y esta marca es real (tablet o encargado), manda la real.
        if (esProp(ult.uuid) && !esProp(m.id_marca)) {
          extra.push(ult.uuid);
          ult.uuid = m.id_marca; ult.hora_inicio = m.hora; ult.id_tablet = tablet;
        } else extra.push(m.id_marca);
        return;
      }
      tramos.push({
        id_tramo: '', orden: tramos.length + 1, uuid: m.id_marca,
        id_tipo_entrada: tipo, hora_inicio: m.hora, hora_fin: '', id_tablet: tablet
      });
    });
    tramos.forEach((t, i) => { t.orden = i + 1; });
    return { tramos, extra };
  }

  const ordenMarcas = (a, b) => (s(a.hora) + s(a.id_marca)).localeCompare(s(b.hora) + s(b.id_marca));

  // marcas: todas las del dia de UNA persona (con eliminadas). sello: el que informo el servidor (si vino).
  function marcasAJornada(id_persona, fecha, marcas, sello) {
    const vivas = (marcas || []).filter(m => !eliminada(m));
    const validas = vivas.filter(m => !esPendiente(m)).sort(ordenMarcas);
    const pend = vivas.filter(esPendiente).sort(ordenMarcas);
    const { tramos, extra } = armarTramos(validas);
    const j = {
      id_jornada: fecha + '|' + id_persona, id_persona: String(id_persona), fecha,
      id_turno: s((validas[0] || pend[0] || {}).id_turno),
      version: numSello(sello || selloDeMarcas(marcas)), rev: null, tramos
    };
    if (extra.length) j.ids_extra = extra;      // la PC las conoce (al guardar se limpian)
    if (pend.length) {
      j.pendientes = pend.map(m => ({
        id_marca: s(m.id_marca), hora: s(m.hora), id_tipo_entrada: s(m.id_tipo_entrada),
        id_turno: s(m.id_turno), id_encargado: s(m.id_encargado)
      }));
    }
    return j;
  }

  // "Agregar" las marcas de tablet que esperaban: como queda el dia (j = guardado o borrador)
  // si se suman. Devuelve { id_turno, tramos, descartar } (descartar = las que no cambian nada).
  function jornadaConPendientes(j, pendientes) {
    const marcas = [];
    (j.tramos || []).forEach(t => {
      if (!s(t.hora_inicio)) return;
      marcas.push({ id_marca: s(t.uuid), hora: s(t.hora_inicio), id_tipo_entrada: s(t.id_tipo_entrada), id_encargado: s(t.id_tablet) });
      if (s(t.hora_fin)) marcas.push({ id_marca: s(t.id_tramo) || (s(t.uuid) + '_f'), hora: s(t.hora_fin), id_tipo_entrada: TIPO_SALIDA, id_encargado: '' });
    });
    (pendientes || []).forEach(m => marcas.push({ id_marca: m.id_marca, hora: m.hora, id_tipo_entrada: m.id_tipo_entrada, id_encargado: m.id_encargado }));
    marcas.sort(ordenMarcas);
    const { tramos } = armarTramos(marcas);
    const usados = new Set();
    tramos.forEach(t => { usados.add(t.uuid); if (t.id_tramo) usados.add(t.id_tramo); });
    return {
      id_turno: s(j.id_turno) || s(((pendientes || [])[0] || {}).id_turno),
      tramos: tramos.map(t => ({ uuid: t.uuid, id_tipo_entrada: t.id_tipo_entrada, hora_inicio: t.hora_inicio, hora_fin: t.hora_fin, id_tramo: t.id_tramo, id_tablet: t.id_tablet })),
      descartar: (pendientes || []).map(m => m.id_marca).filter(id => !usados.has(id))
    };
  }

  function agruparMarcas(marcas) {
    const g = {};
    (marcas || []).forEach(m => {
      const k = m.fecha + '|' + m.id_persona;
      (g[k] = g[k] || []).push(m);
    });
    return g;
  }

  const tieneDatos = j => j.tramos.length > 0 || !!(j.pendientes && j.pendientes.length);

  // Solo lo nuevo: con cambios_desde el servidor devuelve SOLO los dias que tuvieron algo
  // creado, editado o eliminado (con todas sus marcas). La ventana completa se lee solo al abrir
  // el programa, una vez por dia (al cambiar la fecha) o si el servidor cambio de EPOCA.
  const lecturas = {};   // 'desde|hasta' -> { epoca, dia } de la ultima lectura completa de ese rango
  const MARGEN_MS = 60000;

  async function getJornadas(p) {
    const estadoVentana = lecturas[p.desde + '|' + p.hasta];
    const misma = !!estadoVentana && estadoVentana.dia === fechaHoyLaPaz();
    const delta = p.cambios_desde != null && Number(p.cambios_desde) > 0 && misma;
    if (p.cambios_desde != null && !delta) return { ok: true, jornadas: [], turno_previo: {}, rev_actual: undefined };   // app.js pide la ventana completa
    const pedido = { desde: p.desde, hasta: p.hasta, incluir_anuladas: true };
    if (delta) pedido.cambios_desde = Number(p.cambios_desde) - MARGEN_MS;   // un minuto de margen: repetir no daña
    const r = await gas('get_marcas', pedido);
    if (!r.ok) return r;
    if (delta && String(r.epoca) !== String(estadoVentana.epoca)) return { ok: true, jornadas: [], turno_previo: {}, rev_actual: undefined };
    const g = agruparMarcas(r.marcas);
    let jornadas = Object.keys(g).map(k => {
      const [fecha, id] = k.split('|');
      return marcasAJornada(id, fecha, g[k]);
    });
    if (!delta) {
      jornadas = jornadas.filter(tieneDatos);
      lecturas[p.desde + '|' + p.hasta] = { epoca: r.epoca, dia: fechaHoyLaPaz() };
    }
    const rev = typeof r.rev === 'number' ? r.rev : Date.now();
    return { ok: true, jornadas, turno_previo: {}, rev_actual: Math.max(rev, Number(p.cambios_desde) || 0) };
  }

  // ── Jornadas → marcas (guardar) ──────────────────────────────────────
  // Hash corto y estable (FNV-1a 32 bits, dos pasadas) para armar id de marca.
  function hash(txt) {
    let h1 = 0x811c9dc5, h2 = 0x01000193;
    for (let i = 0; i < txt.length; i++) {
      const c = txt.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 16777619) >>> 0;
      h2 = Math.imul(h2 ^ c, 2246822519) >>> 0;
    }
    return h1.toString(36) + h2.toString(36);
  }

  const conflictoVersion = {};   // clave -> version informada en el ultimo conflicto (para "sobrescribir")

  // Un dia para guardar_dias: las marcas que deben quedar (las que ya existen con su mismo id,
  // el servidor las EDITA en su fila), lo que esta PC conocia y el sello que vio (base).
  function diaParaEnviar(j) {
    const id = s(j.id_persona), fecha = s(j.fecha).slice(0, 10), clave = fecha + '|' + id;
    const g = (typeof jornadaGuardada === 'function') ? jornadaGuardada(id, fecha) : null;
    const finDe = {}, conocidas = new Set();
    ((g && g.tramos) || []).forEach(t => {
      if (!t.uuid) return;
      conocidas.add(t.uuid);
      if (t.id_tramo) { finDe[t.uuid] = t.id_tramo; conocidas.add(t.id_tramo); }
    });
    ((g && g.ids_extra) || []).forEach(x => conocidas.add(x));
    ((g && g.pendientes) || []).forEach(m => conocidas.add(m.id_marca));
    const turno = s(j.id_turno);
    // Propuesta automatica sin tocar: sus marcas NUEVAS van con id prop_ (si despues llega la
    // marca real de la tablet, el servidor la deja entrar y manda la real).
    const prop = j.propuesta === true;
    const nuevoId = x => (prop && !conocidas.has(x) && !esProp(x)) ? 'prop_' + x : x;
    const tr = (j.tramos || []).filter(t => s(t.hora_inicio));
    const marcas = [], usados = new Set();
    const unico = (base, i) => { let x = base; if (usados.has(x)) x = base + '_' + i; usados.add(x); return x; };
    tr.forEach((t, i) => {
      const idIni = unico(nuevoId(s(t.uuid) || ('pc_' + hash(clave + '|' + i + '|' + s(t.hora_inicio)))), i);
      marcas.push({ id_marca: idIni, hora: s(t.hora_inicio), id_tipo_entrada: s(t.id_tipo_entrada), id_turno: turno });
      const fin = s(t.hora_fin), sig = tr[i + 1] ? s(tr[i + 1].hora_inicio) : '';
      if (fin && fin !== sig) {
        const idFin = s(t.id_tramo) || finDe[s(t.uuid)] || (idIni + '_f');
        marcas.push({ id_marca: unico(idFin, i), hora: fin, id_tipo_entrada: TIPO_SALIDA, id_turno: turno });
      }
    });
    const vb = j.version_base;
    const forzar = vb != null && vb !== '' && conflictoVersion[clave] != null && Number(vb) === conflictoVersion[clave];
    const d = { id_persona: id, fecha, base: selloTxt(vb), conocidas: [...conocidas], forzar, marcas };
    if (Array.isArray(j.descartar) && j.descartar.length) d.descartar = j.descartar.map(s);
    return d;
  }

  async function guardarJornadas(p) {
    const dias = (p.jornadas || []).map(diaParaEnviar);
    if (!dias.length) return { ok: true, jornadas: [], conflictos: [] };
    const r = await gas('guardar_dias', { id_encargado: s(p.id_encargado), dias });
    if (!r.ok) return r;
    const jornadas = (r.dias || []).map(d => marcasAJornada(s(d.id_persona), s(d.fecha), d.marcas || [], d.sello));
    const conflictos = (r.conflictos || []).map(c => {
      const jn = marcasAJornada(s(c.id_persona), s(c.fecha), c.marcas || [], c.sello);
      conflictoVersion[jn.fecha + '|' + jn.id_persona] = jn.version;
      return { id_persona: jn.id_persona, fecha: jn.fecha, jornada: jn, version_actual: jn.version };
    });
    return { ok: true, jornadas, conflictos };
  }

  // ── Catalogos con la forma que espera app.js ─────────────────────────
  function formaVieja(c) {
    const tipos = c.tipos_entrada || [];
    return {
      catalogos: {
        ok: true,
        secciones: tipos.filter(t => t.categoria === 'Laboral' && t.activo !== 'NO')
          .map(t => ({ id_seccion: t.id_tipo_entrada, nombre: t.nombre })),
        tipos_salida: tipos.filter(t => t.categoria !== 'Laboral')
          .map(t => ({ id_motivo: t.id_tipo_entrada, nombre: t.nombre })),
        encargados: (c.encargados || []).filter(e => !esTablet(e.id_encargado) && e.activo !== 'NO')
          .map(e => ({ id_encargado: e.id_encargado, nombre: e.nombre, activo: e.activo })),
        tablets: (c.encargados || []).filter(e => esTablet(e.id_encargado))
          .map(e => ({ id: e.id_encargado, id_seccion: e.id_seccion, activo: e.activo }))
      },
      tipos_entrada: tipos.filter(t => t.activo !== 'NO').map(t => ({
        id_tipo_entrada: t.id_tipo_entrada, nombre: t.nombre,
        id_categoria: t.categoria === 'Laboral' ? '1' : '2',
        categoria_nombre: t.categoria === 'Laboral' ? 'Laboral' : 'No laboral',
        id_seccion: t.categoria === 'Laboral' ? t.id_tipo_entrada : ''
      })),
      turnos: (c.turnos || []).filter(t => t.hora_inicio && t.hora_fin).map(t => ({
        id_turno: t.id_turno, nombre: 'Turno ' + t.id_turno,
        hora_inicio: t.hora_inicio, hora_fin: t.hora_fin,
        minutos_almuerzo: Number(t.minutos_almuerzo) || 0
      })),
      personal: (c.personal || []).filter(x => x.activo !== 'NO').map(x => ({
        id_persona: x.id_persona, nombre: x.nombre, id_seccion_titular: x.id_seccion, sexo: x.sexo
      }))
    };
  }

  // Datos por defecto (datos_iniciales.js): si esta PC todavia no tiene nada
  // guardado, arranca con ellos al instante; la descarga real va por detras.
  try {
    if (window.DATOS_INICIALES) {
      const v = formaVieja(window.DATOS_INICIALES);
      const poner = (k, val) => { if (!localStorage.getItem(k)) localStorage.setItem(k, JSON.stringify(val)); };
      poner('alcos_catalogos_cache', v.catalogos);
      poner('alcos_tipos_entrada_cache', v.tipos_entrada);
      poner('alcos_turnos_cache', v.turnos);
      poner('alcos_personal_todos_cache', v.personal);
    }
  } catch (e) { /* sin disco: se sigue igual */ }

  async function traducir(action, p) {
    switch (action) {
      case 'get_catalogos': return formaVieja(await catalogoNuevo()).catalogos;
      case 'get_tipos_entrada': return { ok: true, tipos_entrada: formaVieja(await catalogoNuevo()).tipos_entrada };
      case 'get_turnos': return { ok: true, turnos: formaVieja(await catalogoNuevo()).turnos };
      case 'get_personal_estado': return { ok: true, personal: formaVieja(await catalogoNuevo()).personal };
      case 'get_tablets': {
        // Ultima conexion y pendientes de cada tablet (indicador 📱 N/M).
        const r = await gas('get_tablets', {});
        return { ok: true, tablets: (r && r.ok && Array.isArray(r.tablets)) ? r.tablets : [] };
      }
      case 'get_jornadas': return getJornadas(p || {});
      case 'guardar_jornadas': return guardarJornadas(p || {});
      default: return gas(action, p);
    }
  }

  // ── Reemplazo de las funciones de red de app.js ──────────────────────
  window.apiGas = async function (action, payload) {
    let data;
    try { data = await traducir(action, payload || {}); }
    catch (e) { redOk = false; throw e; }
    redOk = true;
    if (!data.ok) throw new Error(data.error || 'Error desconocido del servidor');
    return data;
  };

  window.apiGasCrudo = async function (action, payload) {
    try {
      const data = await traducir(action, payload || {});
      redOk = true;
      return { data };
    } catch (e) {
      redOk = false;
      return { red: true, err: e };
    }
  };

  // La cola siempre manda op_id y version_base (sirven para no duplicar y
  // para detectar cambios de otros equipos).
  window.soportaVersiones = () => true;

  // Para app.js ("Agregar" marcas de tablet) y para pruebas: funciones puras.
  window.__v24 = { marcasAJornada, armarTramos, jornadaConPendientes, diaParaEnviar, hash, formaVieja, numSello, selloTxt, selloDeMarcas };
})();
