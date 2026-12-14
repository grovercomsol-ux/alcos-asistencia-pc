'use strict';

// ── Estado global ──────────────────────────────────────────────────────

const CONFIG_KEY = 'alcos_config';
const CATALOGOS_CACHE_KEY = 'alcos_catalogos_cache';
// Cache local (en esta compu) de lo ultimo que se vio de verdad del
// servidor: personal de TODA la planta, catalogos, tipos de entrada,
// turnos y Jornadas de la ventana (mes actual + anterior). Permite que
// la app arranque MOSTRANDO algo al instante, sin esperar a la red, y
// que la sincronizacion real pase aparte, en paralelo (ver
// sincronizarTodoEnSegundoPlano, cerca de "── Init ──").
const PERSONAL_TODOS_CACHE_KEY = 'alcos_personal_todos_cache';
const TIPOS_ENTRADA_CACHE_KEY = 'alcos_tipos_entrada_cache';
const TURNOS_CACHE_KEY = 'alcos_turnos_cache';
const JORNADAS_CACHE_KEY = 'alcos_jornadas_cache';        // { meses: { 'YYYY-MM': [jornada] }, turno_previo: {} }
const FILTRO_SECCIONES_KEY = 'alcos_planilla_filtro_secciones'; // [id_seccion] (vacio = Todas)
// Caches del modelo anterior (Turno_Dia / Registros / horas por mes): ya
// no se usan, se borran al arrancar para no ocupar espacio.
const CLAVES_CACHE_OBSOLETAS = [
  'alcos_personal_cache', 'alcos_registros_cache', 'alcos_turno_dia_cache', 'alcos_horas_mes_cache'
];

// ── Guardado local: navegador + DISCO (a prueba de apagones) ───────────
// Todo lo que el programa guarda en esta PC va al almacenamiento del
// navegador (lectura instantanea) y, lo importante, ADEMAS a un archivo en el
// disco (via el programa local: archivo temporal + fsync + renombrar). Si se
// corta la luz o el navegador pierde sus datos, al abrir se usa lo mas nuevo
// de los dos (discoRecuperar). Nada de esto hace esperar a la pantalla.
const CLAVES_EN_DISCO = new Set(['alcos_config', 'alcos_catalogos_cache', 'alcos_personal_todos_cache',
  'alcos_tipos_entrada_cache', 'alcos_turnos_cache', 'alcos_jornadas_cache', 'alcos_planilla_estado_v1']);
const DISCO_T_KEY = 'alcos_disco_t';   // { clave: ms } momento de cada dato guardado en el navegador
let discoT = {};
try { discoT = JSON.parse(localStorage.getItem(DISCO_T_KEY) || '{}') || {}; } catch (e) { discoT = {}; }
const discoMem = {};       // lo que el navegador no pudo guardar (lleno): queda en memoria y en disco
const discoPend = {};      // clave -> { t, v } por grabar en disco
let discoVuelo = false;    // hay una escritura en curso
let discoOk = null;        // null = sin saber; false = el programa local no respondio
let pestanaPausada = false;   // otra pestaña es la activa: esta no escribe ni envia nada (ver tomarPestana)

function guardarTextoLocal(clave, texto) {
  if (pestanaPausada) return;
  const t = Date.now();
  try { localStorage.setItem(clave, texto); delete discoMem[clave]; }
  catch (e) { discoMem[clave] = texto; }
  discoT[clave] = t;
  try { localStorage.setItem(DISCO_T_KEY, JSON.stringify(discoT)); } catch (e) { /* nada */ }
  if (CLAVES_EN_DISCO.has(clave)) { discoPend[clave] = { t, v: texto }; discoGrabar(); }
}

function leerTextoLocal(clave) {
  if (Object.prototype.hasOwnProperty.call(discoMem, clave)) return discoMem[clave];
  try { return localStorage.getItem(clave); } catch (e) { return null; }
}

// Graba en disco lo pendiente, de a un archivo y por detras.
function discoGrabar() {
  if (discoVuelo || pestanaPausada) return;
  const clave = Object.keys(discoPend)[0];
  if (!clave) return;
  const item = discoPend[clave];
  delete discoPend[clave];
  discoVuelo = true;
  let cuerpo;
  try { cuerpo = JSON.stringify({ t: item.t, v: item.v }); } catch (e) { discoVuelo = false; return; }
  fetch('/api/local/' + encodeURIComponent(clave), {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: cuerpo, keepalive: cuerpo.length < 60000
  }).then(r => { discoOk = r.ok; if (!r.ok && !discoPend[clave]) discoPend[clave] = item; })
    .catch(() => { discoOk = false; if (!discoPend[clave]) discoPend[clave] = item; })
    .finally(() => {
      discoVuelo = false;
      if (Object.keys(discoPend).length) setTimeout(discoGrabar, discoOk === false ? 5000 : 0);
    });
}

// Al abrir: si el disco tiene algo mas nuevo que el navegador (corte de luz,
// datos del navegador borrados), se usa lo del disco; si el navegador tiene algo
// mas nuevo, se sube al disco. Una sola lectura local (milisegundos).
async function discoRecuperar() {
  let todo = null;
  try {
    const r = await fetch('/api/local', { cache: 'no-store' });
    if (!r.ok) { discoOk = false; return; }
    todo = await r.json();
    discoOk = true;
  } catch (e) { discoOk = false; return; }
  CLAVES_EN_DISCO.forEach(clave => {
    const d = todo && todo[clave];
    const local = leerTextoLocal(clave);
    const tLocal = Number(discoT[clave]) || 0;
    if (d && typeof d.v === 'string' && (local == null || Number(d.t) > tLocal)) {
      try { localStorage.setItem(clave, d.v); delete discoMem[clave]; } catch (e) { discoMem[clave] = d.v; }
      discoT[clave] = Number(d.t) || Date.now();
    } else if (local != null && (!d || tLocal > Number(d.t))) {
      discoPend[clave] = { t: tLocal || Date.now(), v: local };
    }
  });
  try { localStorage.setItem(DISCO_T_KEY, JSON.stringify(discoT)); } catch (e) { /* nada */ }
  discoGrabar();
}

function guardarCacheLocal(clave, datos) {
  try { guardarTextoLocal(clave, JSON.stringify(datos)); } catch (err) { /* no es grave */ }
}

function leerCacheLocal(clave) {
  try {
    const raw = leerTextoLocal(clave);
    return raw ? JSON.parse(raw) : null;
  } catch (err) {
    return null;
  }
}

let catalogos = null;      // { secciones, tipos_salida, encargados }
let personal = [];         // get_personal_estado sin filtro: TODO el personal activo de la planta
let config = null;         // { id_encargado, secciones: [ids] } (identidad del encargado; ver nota en abrirSetup)
let personalTodos = null;  // mismo arreglo que "personal" (lo usa el buscador del Gantt)


// ── Hora/fecha (America/La_Paz) ──────────────────────────────────────

const TZ = 'America/La_Paz';

function fechaHoyLaPaz() {
  const partes = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(new Date());
  const obj = {}; partes.forEach(p => obj[p.type] = p.value);
  return `${obj.year}-${obj.month}-${obj.day}`;
}

function horaActualLaPaz() {
  const partes = new Intl.DateTimeFormat('en-US', {
    timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false
  }).formatToParts(new Date());
  const obj = {}; partes.forEach(p => obj[p.type] = p.value);
  let h = Number(obj.hour === '24' ? '0' : obj.hour), m = Number(obj.minute);
  return { h, m };
}

// Hora (HH:MM, 24h) de un timestamp ISO guardado, tal como cae en La Paz —
// para precargar el campo "hora" al editar un registro existente.
function horaDeTimestampLaPaz(timestampIso) {
  const partes = new Intl.DateTimeFormat('en-US', {
    timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false
  }).formatToParts(new Date(timestampIso));
  const obj = {}; partes.forEach(p => obj[p.type] = p.value);
  const h = obj.hour === '24' ? '00' : obj.hour;
  return `${h}:${obj.minute}`;
}

function horaRedondeada15() {
  let { h, m } = horaActualLaPaz();
  m = Math.round(m / 15) * 15;
  if (m === 60) { m = 0; h = (h + 1) % 24; }
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}
// ── API helper ────────────────────────────────────────────────────────

async function apiGas(action, payload = {}) {
  let res;
  try {
    res = await fetch(`/api/gas/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
  } catch (e) { redOk = false; throw e; }
  redOk = !(typeof res.status === 'number' && res.status >= 500);   // 5xx = el servidor local no llego a Google
  const data = await res.json();
  if (!data.ok) throw new Error(data.error || 'Error desconocido del servidor');
  return data;
}

function seccionNombre(id) {
  const s = catalogos.secciones.find(s => String(s.id_seccion) === String(id));
  return s ? s.nombre : ('Sección ' + id);
}

function motivoNombre(id) {
  const m = catalogos.tipos_salida.find(m => String(m.id_motivo) === String(id));
  return m ? m.nombre : id;
}

function encargadoNombre(id) {
  const e = catalogos.encargados.find(e => String(e.id_encargado) === String(id));
  return e ? e.nombre : '—';
}

// ── Toast ─────────────────────────────────────────────────────────────

let toastTimer = null;
function toast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
}

// ── Config (encargado + secciones a cargo) ───────────────────────────

function loadConfig() {
  try { return JSON.parse(leerTextoLocal(CONFIG_KEY)); }
  catch { return null; }
}

function saveConfig(c) {
  guardarTextoLocal(CONFIG_KEY, JSON.stringify(c));
  config = c;
}

function abrirSetup() {
  const sel = document.getElementById('setup-encargado');
  sel.innerHTML = catalogos.encargados
    .map(e => `<option value="${e.id_encargado}">${e.nombre}</option>`).join('');
  if (config) sel.value = config.id_encargado;

  const wrap = document.getElementById('setup-secciones');
  wrap.innerHTML = catalogos.secciones.map(s => {
    const checked = config && config.secciones.includes(String(s.id_seccion)) ? 'checked' : '';
    return `<label><input type="checkbox" value="${s.id_seccion}" ${checked}/> ${s.nombre}</label>`;
  }).join('');

  document.getElementById('setup-error').style.display = 'none';
  document.getElementById('setup-overlay').style.display = 'flex';
}

function guardarSetup() {
  const id_encargado = document.getElementById('setup-encargado').value;
  const secciones = [...document.querySelectorAll('#setup-secciones input:checked')].map(i => i.value);

  if (!secciones.length) {
    const err = document.getElementById('setup-error');
    err.textContent = 'Elegí al menos una sección a cargo.';
    err.style.display = 'block';
    return;
  }

  saveConfig({ id_encargado, secciones });
  document.getElementById('setup-overlay').style.display = 'none';
  // Primera configuracion (o cambio de secciones): es un "arranque", se
  // trae TODO de una (personal nuevo + catalogos + turnos + horas...).
  sincronizarTodoEnSegundoPlano({ silencioso: true, forzarNueva: true, completa: true });
  if (typeof escucharAvisosDeSecciones === 'function') escucharAvisosDeSecciones(config.secciones);
}


// ── Personal ─────────────────────────────────────────────────────────
// Ya no se carga "el personal de mis secciones": se trae TODO el personal
// activo de la planta una sola vez (get_personal_estado sin "secciones")
// y la Planilla lo filtra en la compu con los chips de seccion.

// Aplica la lista de personal (de la red, o del cache local al arrancar)
// y refresca la pantalla. opts.sinRedibujar: lo usa la sincronizacion
// completa, que redibuja UNA sola vez al final.
function aplicarPersonalRecibido(lista, opts) {
  personal = lista || [];
  personalTodos = personal;
  actualizarEncabezado();
  if (opts && opts.sinRedibujar) return;
  if (!document.getElementById('panel-planilla').classList.contains('tab-panel-hidden')) {
    cargarPlanilla();
  }
}

function actualizarEncabezado() {
  if (!config || !catalogos) return;
  const label = (config.secciones || []).map(seccionNombre).join(', ');
  document.getElementById('header-sub').textContent =
    `${encargadoNombre(config.id_encargado)} · a cargo de: ${label}`;
}

function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}


// ── Actualizaciones (electron-updater via servidor local) ────────────
// Flujo: el encargado aprieta "Buscar actualizaciones" (menú ⚙) -> si hay
// una version nueva, aparece el banner azul arriba con el boton
// "Actualizar software" -> al apretarlo se descarga e instala sola, sin
// pasos intermedios: la app se cierra, el instalador NSIS corre en
// silencio, y electron-updater vuelve a abrir el programa solo (que a su
// vez abre una pestaña nueva del navegador, ya actualizada). Esta pestaña
// vieja se queda sin conexión en el momento en que el servidor local se
// apaga para instalar — es esperable, no es un error.

let updatePollTimer = null;
let updateDescargando = false;

function mostrarBannerUpdate(texto, mostrarBoton) {
  document.getElementById('banner-update-text').textContent = texto;
  document.getElementById('banner-update-btn').style.display = mostrarBoton ? 'inline-block' : 'none';
  document.getElementById('banner-update').classList.remove('banner-update-hidden');
}

function ocultarBannerUpdate() {
  document.getElementById('banner-update').classList.add('banner-update-hidden');
}

function detenerPollingUpdate() {
  if (updatePollTimer) { clearInterval(updatePollTimer); updatePollTimer = null; }
}

async function buscarActualizaciones() {
  updateDescargando = false;
  mostrarBannerUpdate('🔄 Buscando actualizaciones…', false);
  try { await fetch('/api/update/check', { method: 'POST' }); } catch {}
  detenerPollingUpdate();
  updatePollTimer = setInterval(pollUpdateStatus, 1500);
  pollUpdateStatus();
}

async function pollUpdateStatus() {
  let data;
  try {
    const res = await fetch('/api/update/status');
    data = await res.json();
  } catch {
    return; // servidor local caido (justo instalando): no tocamos el banner
  }

  const status = data.status || 'idle';

  if (status === 'checking') {
    mostrarBannerUpdate('🔄 Buscando actualizaciones…', false);
  } else if (status.startsWith('available:')) {
    detenerPollingUpdate();
    const version = status.split(':')[1];
    mostrarBannerUpdate(`🆕 Hay una actualización disponible (v${version})`, true);
  } else if (status === 'not-available') {
    detenerPollingUpdate();
    mostrarBannerUpdate('✓ Ya tenés la última versión.', false);
    setTimeout(ocultarBannerUpdate, 4000);
  } else if (status.startsWith('downloading:')) {
    const pct = status.split(':')[1];
    mostrarBannerUpdate(`⬇️ Descargando actualización… ${pct}%`, false);
  } else if (status === 'downloaded') {
    detenerPollingUpdate();
    mostrarBannerUpdate('✅ Actualización descargada. Instalando y reiniciando…', false);
    fetch('/api/update/install', { method: 'POST' }).catch(() => {});
  } else if (status.startsWith('error:')) {
    detenerPollingUpdate();
    updateDescargando = false;
    toast('⚠ Error con la actualización: ' + status.slice(6));
    ocultarBannerUpdate();
  }
}

async function instalarActualizacion() {
  if (updateDescargando) return;
  updateDescargando = true;
  mostrarBannerUpdate('⬇️ Descargando actualización… 0%', false);
  try { await fetch('/api/update/download', { method: 'POST' }); } catch {}
  detenerPollingUpdate();
  updatePollTimer = setInterval(pollUpdateStatus, 1200);
}

// ── Menu del engranaje (actualizar / cambiar encargado) ──────────────

function toggleHeaderMenu(e) {
  if (e) e.stopPropagation();
  document.getElementById('header-menu').classList.toggle('header-menu-hidden');
}

function cerrarHeaderMenu() {
  document.getElementById('header-menu').classList.add('header-menu-hidden');
}

// Cierra todo el programa (no solo esta pestaña): equivale a "Salir" desde
// el ícono de la bandeja, pero accesible desde la propia web.
function cerrarPrograma() {
  if (!confirm('¿Cerrar el programa? Dejará de registrar hasta que alguien lo vuelva a abrir.')) return;
  fetch('/api/cerrar-programa', { method: 'POST' }).catch(() => {});
}

// Muestra la version instalada junto al titulo (si no hay conexion al
// servidor local por algun motivo raro, simplemente queda en blanco).
function cargarVersion() {
  fetch('/api/version').then(r => r.json()).then(d => {
    document.getElementById('app-version').textContent = d.version ? `v${d.version}` : '';
  }).catch(() => {});
}

// ── Tabs (Gantt / Planilla) ────────────────────────────────────────────

function switchTab(tab) {
  document.querySelectorAll('.tab-btn').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
  document.querySelectorAll('.tab-panel').forEach(p => p.classList.add('tab-panel-hidden'));
  document.getElementById('panel-' + tab).classList.remove('tab-panel-hidden');

  // Cambiar de pestaña NUNCA consulta el servidor: todo sale de lo que ya
  // esta en memoria (cargado al arrancar o con el boton ↻). Si la
  // sincronizacion de arranque todavia no termino, al terminar redibuja
  // sola la pestaña visible (ver sincronizarTodoEnSegundoPlano).
  if (tab === 'gantt') {
    actualizarGanttPersonaActual();
    renderGanttCalendar();
    renderGanttDias();
  } else if (tab === 'planilla') {
    const inp = document.getElementById('planilla-fecha');
    if (inp && !inp.value) inp.value = planillaFecha;
    cargarPlanilla();
  } else if (tab === 'resumen' && typeof abrirResumen === 'function') {
    abrirResumen();
  } else if (tab === 'porfechas' && typeof abrirPorFechas === 'function') {
    abrirPorFechas();
  } else if (tab === 'porarea' && typeof abrirPorArea === 'function') {
    abrirPorArea();
  }
}


// ── Gantt: estado ─────────────────────────────────────────────────────

let ganttPersonaId = null;
let ganttFiltro = '';
let ganttFechas = new Set();     // fechas 'YYYY-MM-DD' seleccionadas
let ganttCalYear = null, ganttCalMonth = null; // mes mostrado en el calendario

// Esquema de colores definitivo del Gantt: ya NO se usa un color por
// sección (eso complicaba distinguir la hora extra a simple vista).
// Ahora son solo 3 colores fijos segun el TIPO de intervalo:
// verde = intervalo regular en una sección, azul = hora extra,
// plomo/gris = fuera de planta (exterior).
const COLOR_REGULAR = '#2E7D32';
const COLOR_EXTRA = '#1565C0';
const COLOR_EXTERIOR = '#757575';

// ── Datos del modelo nuevo (Jornadas 1─N Tramos) ──────────────────────
// REGLA GENERAL (pedido del encargado): el servidor se consulta SOLO
//  1) al arrancar el programa, y
//  2) al tocar el boton global ↻ (que guarda lo pendiente y re-sincroniza),
//  3) una sola vez al elegir una fecha de un mes fuera de la ventana.
// Todo lo demas (cambiar de pestaña, de fecha, de filtro, tildar turnos,
// editar tramos) sale de estas variables en memoria, sin red. Las carga
// UNICAMENTE sincronizarTodoEnSegundoPlano (cerca de "── Init ──"), y
// quedan guardadas en esta compu (guardarCacheLocal) para pintar al
// instante en el proximo arranque.

let tiposEntradaCache = null;   // get_tipos_entrada().tipos_entrada
let turnosCache = null;         // get_turnos().turnos (id_turno puede venir como NUMERO: comparar siempre con String())

function mesDeFecha(fecha) { return String(fecha).slice(0, 7); }

// Meses que la PC tiene SIEMPRE (se traen solos al abrir y se mantienen al dia
// por detras): el actual y los 2 anteriores. Mas viejos: a pedido (boton).
const MESES_VENTANA = 3;
function mesesVentana() {
  const hoy = fechaHoyLaPaz();
  let y = Number(hoy.slice(0, 4)), m = Number(hoy.slice(5, 7));
  const meses = [];
  for (let i = 0; i < MESES_VENTANA; i++) {
    meses.push(`${y}-${String(m).padStart(2, '0')}`);
    m--; if (m === 0) { m = 12; y--; }
  }
  return meses;   // [actual, anterior, ...]
}

function rangoMes(ym) {
  const y = Number(ym.slice(0, 4)), m = Number(ym.slice(5, 7));
  const ultimo = new Date(y, m, 0).getDate();
  return { desde: ym + '-01', hasta: ym + '-' + String(ultimo).padStart(2, '0') };
}

// Un solo pedido para toda la ventana: del dia 1 del mes mas viejo al
// ultimo dia del mes actual.
function rangoVentana() {
  const meses = mesesVentana();
  return { desde: rangoMes(meses[meses.length - 1]).desde, hasta: rangoMes(meses[0]).hasta, meses };
}

function minutosATxt(min) {
  min = Math.round(min || 0);
  const h = Math.floor(min / 60), m = min % 60;
  return `${h}h ${m}m`;
}

// Horas con un decimal ("7.5") a partir de minutos.
function horasATxt(min) { return ((min || 0) / 60).toFixed(1); }

// ── Horas "HH:MM" ──────────────────────────────────────────────────────
// Normaliza lo que venga ("7:30", "07:30:00") a "HH:MM"; '' si no es hora.
function hhmm(v) {
  if (v == null) return '';
  const m = /^(\d{1,2}):(\d{2})/.exec(String(v).trim());
  if (!m) return '';
  const h = Number(m[1]), mi = Number(m[2]);
  if (h > 23 || mi > 59) return '';
  return String(h).padStart(2, '0') + ':' + m[2];
}

function hhmmAMin(s) {
  const m = /^(\d{2}):(\d{2})$/.exec(s || '');
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

// Lo que el encargado escribe en un campo de hora: "7", "730", "7:30",
// "0730", "14.30" -> "HH:MM". Devuelve null si no se entiende.
// Solo cuentan los DIGITOS (":" "." y demas son separadores que se
// ignoran). Un primer digito 3-9 (o un 2 seguido de 4-9) es una hora de un
// digito: "7" = 07, "730" = 07:30. Minutos de un solo digito = decenas
// ("07:3" = 07:30). "" = vacio (valido: borra el campo).
function interpretarDigitos(dg) {
  const d0 = dg.charAt(0);
  if (Number(d0) >= 3 || (d0 === '2' && dg.length >= 2 && Number(dg.charAt(1)) > 3)) {
    return { h: '0' + d0, m: dg.slice(1) };
  }
  return { h: dg.slice(0, 2), m: dg.slice(2) };
}

function parseHoraTxt(txt) {
  const s = String(txt == null ? '' : txt).trim();
  if (!s) return '';
  const dg = s.replace(/\D/g, '');
  if (!dg) return null;
  const { h, m } = interpretarDigitos(dg);
  if (m.length > 2) return null;
  const hh = h.padStart(2, '0');
  const mm = m.padEnd(2, '0');
  if (Number(hh) > 23 || Number(mm) > 59) return null;
  return hh + ':' + mm;
}

// Mascara en vivo de los campos de hora: lo tipeado son solo digitos y los
// ":" se ponen solos. insertando=false (borrando) no vuelve a poner el ":"
// del final, asi Backspace funciona natural.
//  "1" -> "1"   "14" -> "14:"   "143" -> "14:3"   "1430" -> "14:30"
//  "7" -> "7"   "73" -> "07:3"  "730" -> "07:30"
function mascaraHora(texto, insertando) {
  const dg = String(texto == null ? '' : texto).replace(/\D/g, '').slice(0, 4);
  if (!dg) return '';
  if (dg.length === 1) return dg;
  const { h, m } = interpretarDigitos(dg);
  const mm = m.slice(0, 2);
  return mm ? h + ':' + mm : (insertando ? h + ':' : h);
}

// true si lo tipeado ya no puede ser una hora valida (minutos > 59).
function horaTipeadaInvalida(texto) {
  const p = parseHoraTxt(texto);
  return String(texto).replace(/\D/g, '') !== '' && p === null;
}

function turnoPorId(id) {
  return (turnosCache || []).find(t => String(t.id_turno) === String(id)) || null;
}

// Turnos ordenados por hora de inicio (T1 07:00, T2 14:30...). Se usa
// para el "fin por defecto"; no hay cantidad fija de turnos.
function turnosPorHoraInicio(turnos) {
  return (turnos || []).slice().sort((a, b) => {
    const x = hhmm(a.hora_inicio) || '99:99', y = hhmm(b.hora_inicio) || '99:99';
    return x < y ? -1 : (x > y ? 1 : 0);
  });
}

// Hora de fin cuando el tramo no la trae ("" = por defecto):
//  1) si hay un tramo SIGUIENTE en la jornada: su hora de inicio;
//  2) si no: el fin del turno "que corresponde" a la hora de inicio — el
//     ultimo turno (por hora de inicio) que ya empezo para esa hora, o el
//     primero si todavia no empezo ninguno. Con T1 07:00-15:00 y
//     T2 14:30-22:00: inicio < 14:30 -> 15:00; inicio >= 14:30 -> 22:00.
//     Todo sale del catalogo de Turnos, nada hardcodeado.
function finPorDefecto(horaInicio, siguienteInicio, turnos) {
  if (siguienteInicio) return siguienteInicio;
  const ord = turnosPorHoraInicio(turnos);
  if (!ord.length || !horaInicio) return '';
  // Corte = 30 min antes del inicio de cada turno: con T2 15:00, quien entra
  // antes de las 14:30 sale prevista a las 15:00; desde las 14:30, a las 22:00.
  let elegido = ord[0];
  const ini = hhmmAMin(hhmm(horaInicio));
  ord.forEach(t => { const ti = hhmmAMin(hhmm(t.hora_inicio)); if (ti != null && ini != null && ti - 30 <= ini) elegido = t; });
  return hhmm(elegido.hora_fin);
}

// ── Calculo de horas de una jornada (PURO, sin DOM ni red) ──────────────
// Port exacto de computeHorasParaFecha (Apps Script, archivo Turnos):
//  - Tramo "Laboral" con turno que tiene ventana (hora_inicio-hora_fin):
//    minutos DENTRO de la ventana = normales; el resto (antes del inicio
//    del turno / despues del fin) = extra.
//  - Laboral sin ventana de turno: todo normal, sin extra.
//  - No laboral (o tipo desconocido): 0 normales, 0 extra.
//  - Tramo sin fin calculable o con fin <= inicio: minutos_normales =
//    null (no cuenta).
//  - Almuerzo: 30 min menos si la primera entrada del dia es antes de las
//    12:00 (ver abajo). Los extra no se tocan.
// Diferencia con el backend: el backend solo "cerraba" cada tramo con la
// marca siguiente o el fin de turno; aca el fin sale de hora_fin explicita
// o de finPorDefecto (siguiente tramo / fin de turno). Y un fin explicito
// <= inicio da null (el backend lo habria dejado con minutos negativos).
// Ademas devuelve "segmentos" (minutos desde las 00:00, con flag extra)
// para que el Gantt dibuje la parte normal y la extra por separado.
//
// jornada: { id_turno, tramos: [{ id_tipo_entrada, hora_inicio, hora_fin }] }
function calcularMinutosJornada(jornada, turnos, tipos) {
  const res = { tramos: [], minutos_normales_total: 0, minutos_extra_total: 0, minutos_almuerzo_restados: 0 };
  if (!jornada || !jornada.tramos || !jornada.tramos.length) return res;

  const turno = (turnos || []).find(t => String(t.id_turno) === String(jornada.id_turno)) || null;
  const tIni = turno ? hhmmAMin(hhmm(turno.hora_inicio)) : null;
  const tFin = turno ? hhmmAMin(hhmm(turno.hora_fin)) : null;
  const tieneVentana = tIni != null && tFin != null;

  jornada.tramos.forEach((t, i) => {
    // Siguiente tramo CON hora de inicio (un hueco incompleto no cuenta).
    let siguienteInicio = '';
    for (let k = i + 1; k < jornada.tramos.length; k++) {
      const h = hhmm(jornada.tramos[k].hora_inicio);
      if (h) { siguienteInicio = h; break; }
    }
    const inicioTxt = hhmm(t.hora_inicio);
    const finExplicito = hhmm(t.hora_fin);
    const finTxt = finExplicito || finPorDefecto(inicioTxt, siguienteInicio, turnos);
    const ini = hhmmAMin(inicioTxt), fin = hhmmAMin(finTxt);
    const tipo = (tipos || []).find(x => String(x.id_tipo_entrada) === String(t.id_tipo_entrada)) || null;
    const categoria = tipo ? (tipo.categoria_nombre || '') : '';

    let normales = null, extra = 0;
    const segmentos = [];
    if (ini != null && fin != null && fin > ini) {
      const total = fin - ini;
      if (categoria === 'Laboral' && tieneVentana) {
        const dIni = Math.max(ini, tIni), dFin = Math.min(fin, tFin);
        const dentro = Math.max(0, dFin - dIni);
        normales = dentro;
        extra = Math.max(0, total - dentro);
        if (ini < tIni) segmentos.push({ desde: ini, hasta: Math.min(fin, tIni), extra: true });
        if (dFin > dIni) segmentos.push({ desde: dIni, hasta: dFin, extra: false });
        if (fin > tFin) segmentos.push({ desde: Math.max(ini, tFin), hasta: fin, extra: true });
      } else {
        normales = categoria === 'Laboral' ? total : 0;
        extra = 0;
        segmentos.push({ desde: ini, hasta: fin, extra: false });
      }
    }

    if (normales) res.minutos_normales_total += normales;
    res.minutos_extra_total += extra;
    res.tramos.push({
      hora_inicio: inicioTxt,
      hora_fin: finTxt,
      fin_explicito: !!finExplicito,
      id_tipo_entrada: String(t.id_tipo_entrada || ''),
      tipo_nombre: tipo ? tipo.nombre : '',
      id_seccion: tipo && tipo.id_seccion ? String(tipo.id_seccion) : '',
      categoria,
      minutos_normales: normales,
      minutos_extra: extra,
      segmentos
    });
  });

  // Almuerzo (regla de planta, dic-2026): si la PRIMERA entrada a una seccion
  // es antes de las 12:00 se descuentan 30 min (cualquier dia, sabado incluido);
  // si entra a las 12:00 o despues (p.ej. Turno 2), no se descuenta nada. Se
  // resta de la seccion donde estaba a las 12:00 (idx_almuerzo; si no estaba en
  // ninguna, de la primera del dia).
  const ALMUERZO_MIN = 30, CORTE_ALMUERZO = 12 * 60;
  const labs = res.tramos.map((r, i) => ({ r, i, ini: hhmmAMin(r.hora_inicio), fin: hhmmAMin(r.hora_fin) }))
    .filter(x => x.r.categoria === 'Laboral' && x.r.minutos_normales !== null && x.ini != null);
  let almuerzo = 0, idxAlmuerzo = -1;
  if (labs.length && Math.min(...labs.map(x => x.ini)) < CORTE_ALMUERZO) {
    almuerzo = ALMUERZO_MIN;
    const cubre = labs.find(x => x.ini <= CORTE_ALMUERZO && x.fin != null && x.fin > CORTE_ALMUERZO);
    idxAlmuerzo = (cubre || labs.slice().sort((a, b) => a.ini - b.ini)[0]).i;
  }
  if (almuerzo) res.minutos_normales_total = Math.max(0, res.minutos_normales_total - almuerzo);
  res.minutos_almuerzo_restados = almuerzo;
  res.idx_almuerzo = idxAlmuerzo;
  return res;
}

// ── Jornadas guardadas (lo que ya esta en la base) ─────────────────────
let jornadasPorMes = {};       // 'YYYY-MM' -> [jornada normalizada]; que exista la clave = ese mes SI esta cargado
let turnoPrevioVentana = {};   // id_persona -> id_turno (ultimo turno ANTES de la ventana)
let turnoPrevioPorMes = {};    // 'YYYY-MM' (mes suelto fuera de la ventana) -> { id_persona: id_turno }
let jornadasIdx = {};          // fecha -> { id_persona: jornada } (derivado de jornadasPorMes)
let jornadasMesPromises = {};  // 'YYYY-MM' -> pedido en curso (solo meses fuera de la ventana)

function normalizarJornada(j) {
  const tramos = (j.tramos || []).map(t => ({
    id_tramo: t.id_tramo == null ? '' : String(t.id_tramo),
    orden: Number(t.orden) || 0,
    uuid: t.uuid ? String(t.uuid) : '',
    id_tipo_entrada: t.id_tipo_entrada == null ? '' : String(t.id_tipo_entrada),
    hora_inicio: hhmm(t.hora_inicio),
    hora_fin: hhmm(t.hora_fin),
    id_tablet: t.id_tablet ? String(t.id_tablet) : ''   // '' = cargado en la PC; si no, la tablet que lo marco
  })).sort((a, b) => a.orden - b.orden);
  return {
    id_jornada: j.id_jornada == null ? '' : String(j.id_jornada),
    id_persona: String(j.id_persona),
    fecha: String(j.fecha).slice(0, 10),
    id_turno: j.id_turno == null ? '' : String(j.id_turno),
    version: j.version == null || !isFinite(j.version) ? null : Number(j.version),
    rev: j.rev == null || !isFinite(j.rev) ? null : Number(j.rev),
    tramos,
    // Marcas vivas que no son tramo (repetidas) y marcas de tablet que llegaron tarde y
    // esperan al encargado (no suman hasta "Agregar"): ver servidor_v24.js.
    ...(Array.isArray(j.ids_extra) && j.ids_extra.length ? { ids_extra: j.ids_extra.map(String) } : {}),
    ...(Array.isArray(j.pendientes) && j.pendientes.length ? { pendientes: j.pendientes.map(m => ({
      id_marca: String(m.id_marca), hora: hhmm(m.hora), id_tipo_entrada: String(m.id_tipo_entrada || ''),
      id_turno: String(m.id_turno || ''), id_encargado: String(m.id_encargado || '') })) } : {})
  };
}

// Jornada que vale la pena guardar en memoria: con tramos o con marcas de tablet esperando.
function jornadaConDatos(j) { return !!j && (j.tramos.length > 0 || !!(j.pendientes && j.pendientes.length)); }

function reconstruirIndiceJornadas() {
  jornadasIdx = {};
  Object.keys(jornadasPorMes).forEach(mes => {
    (jornadasPorMes[mes] || []).forEach(j => {
      if (!jornadasIdx[j.fecha]) jornadasIdx[j.fecha] = {};
      jornadasIdx[j.fecha][j.id_persona] = j;
    });
  });
}

function jornadaGuardada(id_persona, fecha) {
  const d = jornadasIdx[fecha];
  return (d && d[String(id_persona)]) || null;
}

function jornadasMesListo(fecha) {
  return Object.prototype.hasOwnProperty.call(jornadasPorMes, mesDeFecha(fecha));
}

// Pone en memoria una respuesta de get_jornadas para los meses cubiertos
// (aunque no traiga nada de alguno: el mes queda "cargado" y vacio).
function guardarJornadasEnMemoria(mesesCubiertos, jornadas) {
  mesesCubiertos.forEach(m => { jornadasPorMes[m] = []; });
  (jornadas || []).forEach(raw => {
    const j = normalizarJornada(raw);
    registrarVersion(j);
    const m = mesDeFecha(j.fecha);
    if (!jornadasPorMes[m]) return; // fuera de lo pedido: se ignora
    jornadasPorMes[m].push(j);
  });
  reconstruirIndiceJornadas();
}

// Refleja en memoria una jornada recien guardada de verdad (sin esperar a
// la proxima sincronizacion). jn = jornada normalizada, o null si quedo
// sin tramos (= "no asistio": ya no hay nada guardado ese dia).
function memoriaAplicarJornada(fecha, id_persona, jn) {
  const mes = mesDeFecha(fecha);
  if (!jornadasPorMes[mes]) return; // ese mes no esta cargado: la proxima sincronizacion lo trae
  jornadasPorMes[mes] = jornadasPorMes[mes].filter(j => !(j.fecha === fecha && j.id_persona === String(id_persona)));
  if (jornadaConDatos(jn)) jornadasPorMes[mes].push(jn);
  reconstruirIndiceJornadas();
}

// Turno SUGERIDO (solo para resaltar el check, nunca se tilda solo): el
// turno de la jornada mas reciente de esa persona con fecha anterior a la
// elegida (de lo que hay en memoria); si no hay, el turno_previo que
// devolvio el servidor (ultimo turno antes del rango pedido).
function turnoSugerido(id_persona, fecha) {
  const id = String(id_persona);
  let mejorF = '', mejorT = '';
  Object.keys(jornadasIdx).forEach(f => {
    if (f < fecha && f > mejorF) {
      const j = jornadasIdx[f][id];
      if (j && j.id_turno) { mejorF = f; mejorT = j.id_turno; }
    }
  });
  if (mejorT) return mejorT;
  const previo = turnoPrevioPorMes[mesDeFecha(fecha)] || turnoPrevioVentana || {};
  return previo[id] ? String(previo[id]) : '';
}

// Navegar NUNCA descarga nada. Un mes fuera de la ventana (la PC guarda siempre
// los ultimos 3 meses) se trae SOLO si el encargado aprieta "⬇ Traer …": es la
// unica espera, y a pedido. Queda en memoria hasta cerrar el programa.
async function ensureJornadasMes(mes) {
  if (jornadasPorMes[mes]) return true;
  if (mesesVentana().includes(mes)) return false;
  if (!jornadasMesPromises[mes]) {
    const r = rangoMes(mes);
    jornadasMesPromises[mes] = apiGas('get_jornadas', { desde: r.desde, hasta: r.hasta })
      .then(res => {
        guardarJornadasEnMemoria([mes], res.jornadas);
        turnoPrevioPorMes[mes] = res.turno_previo || {};
        mesesFrescos.add(mes);
        return true;
      })
      .catch(err => { toast('⚠ ' + mensajeErrorConexion(err)); return false; })
      .finally(() => { delete jornadasMesPromises[mes]; });
  }
  return jornadasMesPromises[mes];
}

const MESES_NOMBRE = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
function nombreMesLargo(mes) { return (MESES_NOMBRE[Number(mes.slice(5, 7)) - 1] || mes) + ' ' + mes.slice(0, 4); }

// Lo que se muestra en lugar de la tabla / del diagrama si el mes no esta en esta PC.
function avisoMesNoCargado(mes) {
  if (mesesVentana().includes(mes)) {
    return '<div id="empty">' + (sincronizacionEnCurso
      ? 'Trayendo los datos de la base por primera vez…'
      : 'Todavía no hay datos de ' + escapeHtml(nombreMesLargo(mes)) + ' en esta PC. Tocá ↻ para traerlos.') + '</div>';
  }
  const trayendo = !!jornadasMesPromises[mes];
  return `<div id="empty" class="pl-mes-fuera">📅 ${escapeHtml(nombreMesLargo(mes))} no está guardado en esta PC (guarda siempre los últimos ${MESES_VENTANA} meses).<br>`
    + `<button type="button" class="btn btn-outline pl-mes-btn" ${trayendo ? 'disabled' : ''} onclick="traerMesExplicito('${mes}')">`
    + (trayendo ? '⏳ Trayendo…' : '⬇ Traer ' + escapeHtml(nombreMesLargo(mes))) + '</button></div>';
}

// Boton "⬇ Traer …": la unica descarga a pedido (se ve el ⏳ en el boton).
async function traerMesExplicito(mes) {
  if (jornadasMesPromises[mes] || jornadasPorMes[mes]) return;
  if (mesesVentana().includes(mes)) { refrescarSinGuardar(); return; }
  const p = ensureJornadasMes(mes);
  redibujarPestanaVisible();   // muestra el ⏳
  await p;
  redibujarPestanaVisible();
}

// Traduce un error de apiGas a un mensaje que diga qué falló realmente:
//  - el fetch nunca llegó al servidor local de Electron (TypeError) -> el
//    programa de PC no está corriendo o el puerto 4200 no responde.
//  - el servidor respondió con un error propio (viene como Error con el
//    mensaje del servidor, tipo "Error: jornadas[3]: tramos[0]: ..."): se
//    le quita el "Error: " del principio.
function mensajeErrorConexion(err) {
  if (err instanceof TypeError) {
    return 'No se pudo conectar con el programa (¿está corriendo Alcos Asistencia PC?).';
  }
  const msg = String((err && err.message) || 'error desconocido').replace(/^(Error:\s*)+/, '');
  return 'No se pudo completar con el servidor: ' + msg + '.';
}


// ── Planilla (una fila por persona, una Jornada por dia) ──────────────
// Cada fila es la Jornada de UNA persona en la fecha elegida: un Turno
// (los checks T1/T2, que son a la vez el marcador de "asistio") y una
// lista de Tramos (Tipo + inicio + fin). Lo guardado vive en jornadasIdx;
// lo que el encargado edita vive en planillaDrafts (borradores) y se
// superpone SIEMPRE al renderizar. Nada se manda al servidor hasta que se
// aprieta el boton global (↻ / "Guardar cambios (N)").

let planillaFecha = fechaHoyLaPaz();
// Borradores. Clave: `${fecha}|${id_persona}`. Forma exacta:
//   { id_persona:'12', fecha:'2026-11-22', id_turno:'1' | '' ,
//     tramos:[ { uuid, id_tipo_entrada:'3'|'', hora_inicio:'07:00'|'', hora_fin:'' | 'HH:MM' } ],
//     propuesta:bool }   // true = nadie toco todavia la propuesta automatica de tramo 1
// Invariante: tramos.length === 0  <=>  id_turno === '' (fila vacia /
// "no asistio"). "Rosa" (pendiente) <=> existe el borrador: se poda
// (planillaPodarDraft) apenas queda IGUAL a lo guardado, asi que
// "existe en planillaDrafts" == "difiere de la base".
let planillaDrafts = {};
let planillaSlotsPref = 3;    // columnas de tramo elegidas con ＋ / − (se resetea a 3 al cambiar de fecha)
let planillaNSlots = 3;       // cantidad de tramos dibujada en el ultimo renderPlanilla
// Filtro de secciones: null = TODAS tildadas (valor por defecto, y se
// mantiene asi aunque aparezcan secciones nuevas); si no, un Set con los
// ids tildados (puede estar vacio: ninguna tildada -> tabla vacia).
let planillaFiltroSecciones = null;

// Seleccion para "Registrar en grupo".
let planillaGrupoSeleccion = new Set(); // ids de persona tildados en la primera columna
let planillaGrupoAbierto = false;       // si el panel inline esta desplegado
let planillaGrupoModo = 'cambiar';      // 'cambiar' (A) | 'dia' (B) | 'turno' (C)
let planillaGrupoForm = { tipo: '', desde: '', hasta: '', turno: '' };   // campos del panel (se conservan al redibujar)
let planillaGrupoConfirmar = false;     // modo B: ya se aviso que se reemplazan filas con datos guardados; el proximo click confirma
let planillaEliminarConfirmar = false;  // "Eliminar": ya se aviso; el proximo click confirma
let planillaGrupoUndo = null;           // { fecha, claves:Set, items:[{clave,id,draft,ausente}] } del ultimo cambio de grupo / eliminar
let planillaGrupoAplicando = false;     // true mientras un cambio de grupo edita filas (no invalida el deshacer)
let planillaArrastre = null;            // { marcar:bool } mientras se arrastra el mouse sobre la columna de checks

const PL_ANCHOS = { sel: 30, n: 34, nombre: 190, turno: 104, tipo: 132, hora: 58, horas: 108 };

function claveDraft(id_persona, fecha) { return fecha + '|' + String(id_persona); }

function nuevoUuid() {
  try {
    if (typeof crypto !== 'undefined' && crypto.randomUUID) return 'tr_' + crypto.randomUUID();
  } catch (e) { /* cae al generador simple */ }
  return 'tr_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 12);
}

function personaPorId(id) { return personal.find(p => String(p.id_persona) === String(id)) || null; }

// Copia editable (sin ids de la base) de una jornada guardada.
function jornadaEditable(j) {
  return {
    id_turno: j.id_turno,
    tramos: j.tramos.map(t => ({ uuid: t.uuid, id_tipo_entrada: t.id_tipo_entrada, hora_inicio: t.hora_inicio, hora_fin: t.hora_fin, id_tablet: t.id_tablet || '', id_tramo: t.id_tramo || '' })),
    propuesta: false
  };
}

function jornadaVacia() { return { id_turno: '', tramos: [], propuesta: false }; }

// ── Propuestas por defecto (VIRTUALES) ─────────────────────────────────
// Si para una fecha una persona NO tiene jornada guardada ni borrador, la
// fila se muestra ya llena como PROPUESTA (rosa): turno tildado + tramo 1
// (tipo de su seccion titular, inicio del turno, fin por defecto). Es
// virtual: se calcula al dibujar y NO vive en planillaDrafts (asi navegar
// por fechas no junta borradores). Se vuelve borrador real apenas se
// edita algo, o al apretar "Registrar" (solo las de la fecha en pantalla).
// Turno de la propuesta: el ultimo turno anterior de esa persona
// (turnoSugerido) y, si no hay, el Turno 1 del catalogo.
// "No asistio" sobre una propuesta (o sobre una fila que nunca se guardo):
// la clave persona|fecha entra en planillaAusentes y la propuesta no
// vuelve a aparecer. Solo vive en memoria (hasta que se reinicie el
// programa): el backend no tiene registro de "ausente".
let planillaAusentes = new Set();
// Meses cuyas jornadas llegaron del SERVIDOR en esta sesion (no solo del
// cache local): solo con esos se puede registrar una propuesta.
let mesesFrescos = new Set();

function jornadaPropuesta(p, fecha) {
  if (!jornadasMesListo(fecha)) return null;      // sin datos del mes no se propone nada
  const id = String(p.id_persona);
  if (planillaDrafts[claveDraft(id, fecha)] || planillaAusentes.has(claveDraft(id, fecha))) return null;
  const g = jornadaGuardada(id, fecha);
  if (g && g.tramos.length) return null;
  if (g && g.pendientes && g.pendientes.length) return null;   // la tablet marco (tarde): no se inventa una propuesta
  const tipo = tipoDeCasa(p);
  if (!tipo) return null;                         // sin Tipo de su seccion: fila vacia, nada que proponer
  const ord = turnosPorHoraInicio(turnosCache);
  if (!ord.length) return null;
  const turno = turnoPorId(turnoSugerido(id, fecha)) || turnoPorId('1') || ord[0];
  return {
    id_turno: String(turno.id_turno),
    tramos: [{ uuid: '', id_tipo_entrada: String(tipo.id_tipo_entrada), hora_inicio: hhmm(turno.hora_inicio), hora_fin: '' }],
    propuesta: true,
    virtual: true
  };
}

// Personas VISIBLES (segun el filtro) con propuesta en la fecha en pantalla.
function propuestasFechaActual() {
  const fecha = planillaFecha;
  return personasVisibles().filter(p => jornadaPropuesta(p, fecha));
}

// Lo que se ve y se calcula: el borrador si hay, si no lo guardado, si no
// la propuesta virtual, si no vacio.
function jornadaEfectiva(id_persona, fecha) {
  const d = planillaDrafts[claveDraft(id_persona, fecha)];
  if (d) return d;
  const g = jornadaGuardada(id_persona, fecha);
  if (g && g.tramos.length) return jornadaEditable(g);
  const p = personaPorId(id_persona);
  const prop = p ? jornadaPropuesta(p, fecha) : null;
  return prop || jornadaVacia();
}

// Huella para comparar "igual a lo guardado" (sin uuid ni ids de la base).
function firmaJornada(j) {
  if (!j || !j.tramos || !j.tramos.length) return '';
  return String(j.id_turno) + '#' + j.tramos.map(t => [t.id_tipo_entrada, t.hora_inicio, t.hora_fin].join(',')).join(';');
}

function planillaPodarDraft(clave) {
  const d = planillaDrafts[clave];
  if (!d) return;
  const g = jornadaGuardada(d.id_persona, d.fecha);
  const gj = (g && g.tramos.length) ? jornadaEditable(g) : null;
  if (firmaJornada(d) === firmaJornada(gj)) { delete planillaDrafts[clave]; delete conflictoServidor[clave]; delete errorFila[clave]; delete cambioRemoto[clave]; }
}

function planillaPodarTodosLosDrafts() {
  Object.keys(planillaDrafts).forEach(planillaPodarDraft);
}

// Punto UNICO por el que pasa toda edicion de una fila: toma (o crea) el
// borrador a partir de lo que se ve, le aplica fn, mantiene el invariante
// "sin tramos <=> sin turno" y lo poda si quedo igual a lo guardado.
// ── Guardado automatico (dic-2026) ───────────────────────────────────
// Cada cambio del encargado (turno, horas, tipo, sección, no asistió) entra solo
// a la cola apenas termina de editar la celda: la fila se pone ROSADA y se envía
// por detrás; al confirmarse pasa a VERDE. Sin internet queda rosada (guardada en
// esta PC, aunque se apague) y se envía al volver la conexión o al abrir el programa.
// Las PROPUESTAS del día (filas sugeridas que nadie tocó) no se guardan solas:
// se confirman con «Registrar». Una fila con error no se envía hasta corregirla.
const autoguardadoPendiente = new Set();
let autoguardadoTimer = null;
let autoguardadoSuspendido = false;

function programarAutoguardado(clave) {
  autoguardadoPendiente.add(clave);
  clearTimeout(autoguardadoTimer);
  autoguardadoTimer = setTimeout(autoguardarYa, 400);
}

function autoguardarYa() {
  autoguardadoTimer = null;
  const claves = new Set([...autoguardadoPendiente].filter(k => planillaDrafts[k]));
  autoguardadoPendiente.clear();
  if (!claves.size) return;
  // Lo que todavía no salió se reemplaza por la versión nueva (no se manda cada paso intermedio).
  outbox.forEach(l => { if (l.estado !== 'enviando') l.filas = l.filas.filter(f => !claves.has(f.clave)); });
  outbox = outbox.filter(l => l.filas.length || l.estado === 'enviando');
  planillaEncolarPendientes({ propuestas: false, solo: claves });
  claves.forEach(k => { if (k.slice(0, 10) === planillaFecha) actualizarFilaPlanilla(k.slice(11)); });
  enviarColaEnSegundoPlano();
}

function planillaEditar(id_persona, fecha, fn) {
  const clave = claveDraft(id_persona, fecha);
  // Editar a mano una fila afectada por el ultimo cambio de grupo invalida
  // el "Deshacer" (restauraria encima de lo que se hizo despues).
  if (planillaGrupoUndo && !planillaGrupoAplicando && planillaGrupoUndo.claves.has(clave)) planillaGrupoUndoDescartar();
  delete errorFila[clave];   // editar una fila rechazada por el servidor: vuelve a estar "para registrar"
  let d = planillaDrafts[clave];
  if (!d) {
    const e = jornadaEfectiva(id_persona, fecha);
    // Si lo que se ve es una propuesta virtual, aca se vuelve borrador real
    // (con uuid propio, que se conserva desde ahora).
    d = { id_persona: String(id_persona), fecha, id_turno: e.id_turno,
      tramos: e.tramos.map(t => ({ ...t, uuid: t.uuid || nuevoUuid() })), propuesta: !!e.propuesta,
      version_base: versionBaseActual(id_persona, fecha) };   // version guardada sobre la que se edita (se conserva entre ediciones)
  }
  fn(d);
  if (!d.tramos.length) { d.id_turno = ''; d.propuesta = false; }
  planillaDrafts[clave] = d;
  planillaPodarDraft(clave);
  if (d.tramos.length) planillaAusentes.delete(clave);
  else if (!planillaDrafts[clave]) {
    // Quedo vacia y sin nada guardado: "no asistio". Se anota para que la
    // propuesta no vuelva a aparecer sola.
    const g = jornadaGuardada(id_persona, fecha);
    if (!(g && g.tramos.length)) planillaAusentes.add(clave);
  }
  if (!planillaGrupoAplicando && !autoguardadoSuspendido) programarAutoguardado(clave);
  actualizarBotonActualizarTodo();
  if (!planillaGrupoAplicando) planillaGrupoActualizarResumen();
}

// Refleja en el boton global "↻" cuanto queda sin guardar (o lo vuelve a
// dejar como estaba si no hay nada pendiente). N = filas rosadas.
function actualizarBotonActualizarTodo() {
  estadoPersistir();
  actualizarIndicadorCola();
  const btn = document.getElementById('btn-actualizar-todo');
  if (!btn) return;
  // El boton nunca se bloquea: registrar solo pone en la cola (instantaneo).
  btn.disabled = false;
  btn.classList.remove('btn-icon-actualizar-ocupado');
  // N = borradores reales (cualquier fecha) + propuestas de la fecha en
  // pantalla (solo filas visibles). Con propuestas el boton dice "Registrar".
  const nDrafts = Object.keys(planillaDrafts).filter(k => {
    if (conflictoServidor[k]) return false;
    const f = ultimaFilaEnCola(k);
    return !(f && f.firma === firmaCola(planillaDrafts[k]));   // ya registrado y en cola: no cuenta
  }).length;
  const nProp = propuestasFechaActual().length;
  const n = nDrafts + nProp;
  if (nProp > 0) {
    btn.textContent = `💾 Registrar (${n})`;
    btn.title = 'Registra las filas sin color (propuestas de esta fecha y cambios). Quedan en rosado hasta llegar a la base y luego en verde.';
    btn.classList.add('btn-icon-actualizar-pendiente');
  } else if (nDrafts > 0) {
    btn.textContent = `💾 Registrar (${n})`;
    btn.title = 'Hay filas sin registrar (sin color): tocá para registrarlas';
    btn.classList.add('btn-icon-actualizar-pendiente');
  } else {
    btn.textContent = '↻';
    btn.title = 'Actualizar datos';
    btn.classList.remove('btn-icon-actualizar-pendiente');
  }
}

// ── Reglas de proposicion ─────────────────────────────────────────────

// Tipo_Entrada "de casa" de una persona: el que tiene id_seccion igual a
// su seccion titular (prefiere uno Laboral si hubiera varios).
function tipoDeCasa(p) {
  const tipos = (tiposEntradaCache || []).filter(t => t.id_seccion && String(t.id_seccion) === String(p.id_seccion_titular));
  return tipos.find(t => t.categoria_nombre === 'Laboral') || tipos[0] || null;
}

function tramoPropuesto(p, turno, uuid) {
  const tipo = tipoDeCasa(p);
  return {
    uuid: uuid || nuevoUuid(),
    id_tipo_entrada: tipo ? String(tipo.id_tipo_entrada) : '',
    hora_inicio: hhmm(turno.hora_inicio),
    hora_fin: ''
  };
}

// ── Fecha ─────────────────────────────────────────────────────────────

function cambiarFechaPlanilla(fecha) {
  if (!fecha) return;
  // Los borradores (filas rosadas) llevan su propia fecha: siguen
  // pendientes aunque se cambie de dia, hasta que se guarden.
  planillaFecha = fecha;
  planillaGrupoSeleccion.clear();
  planillaGrupoUndo = null;
  planillaGrupoCambioContexto();
  planillaSlotsPref = 3;
  const inp = document.getElementById('planilla-fecha');
  if (inp && inp.value !== fecha) inp.value = fecha;
  cargarPlanilla();
}

function cambiarFechaPlanillaDias(delta) {
  const d = new Date(planillaFecha + 'T12:00:00');
  d.setDate(d.getDate() + delta);
  const f = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  cambiarFechaPlanilla(f);
}

// Arma la Planilla de la fecha elegida SOLO con lo que ya esta en esta PC
// (instantaneo, nunca toca la red). Si el mes no esta, se muestra un aviso con
// el boton "⬇ Traer …" en vez de una tabla vacia que parezca real.
function cargarPlanilla() {
  actualizarBotonActualizarTodo();
  renderPlanilla();
}

// ── Filtro por seccion (chips) ────────────────────────────────────────

// Formato guardado (clave nueva): { sel: [ids] } o { todas: true }.
// Formato viejo (misma clave): un arreglo de ids donde VACIO = "Todas": un
// arreglo vacio se lee como todas tildadas; uno con ids, como esas tildadas.
function leerFiltroSeccionesGuardado() {
  const v = leerCacheLocal(FILTRO_SECCIONES_KEY);
  if (Array.isArray(v)) {
    planillaFiltroSecciones = v.length ? new Set(v.map(String)) : null;
  } else if (v && Array.isArray(v.sel)) {
    planillaFiltroSecciones = new Set(v.sel.map(String));
  } else {
    planillaFiltroSecciones = null;
  }
}

function idsTodasLasSecciones() {
  return ((catalogos && catalogos.secciones) || []).map(s => String(s.id_seccion));
}

// Secciones tildadas de verdad (Set), resolviendo el "todas" por defecto.
function seccionesTildadas() {
  return planillaFiltroSecciones ? planillaFiltroSecciones : new Set(idsTodasLasSecciones());
}

// "Todas" esta tildado si y solo si TODAS las secciones lo estan.
function filtroTodasTildado() {
  if (!planillaFiltroSecciones) return true;
  const todas = idsTodasLasSecciones();
  return todas.length > 0 && todas.every(id => planillaFiltroSecciones.has(id));
}

// id '' = el check "Todas": si no estan todas tildadas, tilda todas; si lo
// estan, destilda todas. Una seccion suelta alterna solo esa.
function toggleFiltroSeccion(id) {
  id = String(id);
  if (id === '') {
    planillaFiltroSecciones = filtroTodasTildado() ? new Set() : null;
  } else {
    const set = new Set(seccionesTildadas());
    if (set.has(id)) set.delete(id); else set.add(id);
    const todas = idsTodasLasSecciones();
    planillaFiltroSecciones = (todas.length && todas.every(x => set.has(x))) ? null : set;
  }
  guardarCacheLocal(FILTRO_SECCIONES_KEY, planillaFiltroSecciones ? { sel: [...planillaFiltroSecciones] } : { todas: true });
  // Se sueltan de la seleccion de grupo las personas que dejan de verse.
  const visibles = new Set(personasVisibles().map(p => String(p.id_persona)));
  [...planillaGrupoSeleccion].forEach(id2 => { if (!visibles.has(id2)) planillaGrupoSeleccion.delete(id2); });
  planillaGrupoCambioContexto();
  renderPlanilla();
}

// "Solo con horas extra" (se combina con el filtro de seccion; se guarda en esta compu).
const SOLO_EXTRA_KEY = 'alcos_planilla_solo_extra';
let planillaSoloExtra = false;

function minutosExtraFila(p) {
  const ef = jornadaEfectiva(p.id_persona, planillaFecha);
  if (!ef.tramos.length) return 0;
  return calcularMinutosJornada(ef, turnosCache || [], tiposEntradaCache || []).minutos_extra_total || 0;
}

function toggleSoloExtra(v) {
  planillaSoloExtra = !!v;
  guardarCacheLocal(SOLO_EXTRA_KEY, planillaSoloExtra);
  const visibles = new Set(personasVisibles().map(p => String(p.id_persona)));
  [...planillaGrupoSeleccion].forEach(id2 => { if (!visibles.has(id2)) planillaGrupoSeleccion.delete(id2); });
  planillaGrupoCambioContexto();
  renderPlanilla();
}

function personasVisibles() {
  let lista = !planillaFiltroSecciones ? personal   // todas tildadas: toda la planta
    : personal.filter(p => planillaFiltroSecciones.has(String(p.id_seccion_titular)));
  if (planillaSoloExtra) lista = lista.filter(p => minutosExtraFila(p) > 0);
  return lista;
}

function renderPlanillaFiltro() {
  const cont = document.getElementById('planilla-filtro');
  if (!cont) return;
  const secciones = (catalogos && catalogos.secciones) || [];
  // Checkboxes reales en una sola linea. El estado es el conjunto de
  // secciones TILDADAS; "Todas" esta tildado solo si lo estan todas.
  const tildadas = seccionesTildadas();
  const chk = (id, nombre, activo) =>
    `<label class="pl-fchk"><input type="checkbox" ${activo ? 'checked' : ''} onchange="toggleFiltroSeccion('${id}')"/>${escapeHtml(nombre)}</label>`;
  cont.innerHTML = '<span class="pl-filtro-label">Sección:</span>'
    + chk('', 'Todas', filtroTodasTildado())
    + secciones.map(s => chk(String(s.id_seccion), s.nombre, tildadas.has(String(s.id_seccion)))).join('')
    + `<label class="pl-fchk pl-fchk-extra" title="Muestra solo las filas con horas extra en esta fecha"><input type="checkbox" id="planilla-solo-extra" ${planillaSoloExtra ? 'checked' : ''} onchange="toggleSoloExtra(this.checked)"/>Solo con horas extra</label>`;
}

// ── Checks de Turno ───────────────────────────────────────────────────

// "T1", "T2", ... a partir del nombre del catalogo ("Turno 1" -> "T1").
// Si algun turno tuviera otro nombre, se muestra el nombre tal cual.
function turnoEtiquetaCorta(t) {
  const m = /turno\s*(\S+)/i.exec(t.nombre || '');
  return m ? 'T' + m[1] : (t.nombre || ('T' + t.id_turno));
}

// Un <input type="checkbox"> real por cada Turno del catalogo (no hay
// cantidad fija), excluyentes entre si. Se usa en cada fila y en el panel
// de "Registrar en grupo"; onChangeFn recibe el id_turno y devuelve el JS
// del onchange (recibe "this" = el checkbox). idSugerido: turno que se
// resalta (no tildado) como sugerencia.
function turnoChecksHtml(turnos, idTurnoActivo, onChangeFn, idSugerido) {
  const checks = turnos.map(t => {
    const activa = idTurnoActivo !== '' && String(idTurnoActivo) === String(t.id_turno);
    const sugerida = !activa && idSugerido && String(idSugerido) === String(t.id_turno);
    const rango = (t.hora_inicio && t.hora_fin) ? ` (${hhmm(t.hora_inicio)}-${hhmm(t.hora_fin)})` : '';
    return `<label class="planilla-turno-check${activa ? ' planilla-turno-check-activa' : ''}${sugerida ? ' planilla-turno-check-sugerida' : ''}" title="${escapeHtml(t.nombre + rango + (sugerida ? ' · turno que tuvo la última vez' : ''))}">`
      + `<input type="checkbox" data-turno="${escapeHtml(t.id_turno)}" ${activa ? 'checked' : ''} onchange="${onChangeFn(t.id_turno)}"/>${escapeHtml(turnoEtiquetaCorta(t))}</label>`;
  }).join('');
  return `<div class="planilla-turno-checks">${checks}</div>`;
}

// Usada SOLO por el panel de grupo (ahi si es "uno siempre tildado"):
// tildar otro destilda al resto al instante; destildar el tildado no se
// permite. En las filas de la tabla el destildado SI vale ("no asistio").
function turnoCheckExcluyente(el) {
  if (!el) return true;
  if (!el.checked) { el.checked = true; return false; }
  const grupo = el.closest('.planilla-turno-checks');
  if (grupo) grupo.querySelectorAll('input[type="checkbox"]').forEach(i => { if (i !== el) i.checked = false; });
  return true;
}

// Cambio de turno en una fila CON datos (d ya tiene el id_turno nuevo).
// Nunca deja la fila invalida por el cambio:
//  - tramo 1: su inicio pasa al inicio del turno nuevo si todavia era el del
//    turno viejo (nadie lo cambio a mano) o si es una propuesta intacta;
//  - propuesta intacta: ademas se borra el fin explicito de tramo 1, asi
//    rige el fin por defecto (15:00 en T1, 22:00 en T2);
//  - cualquier fin explicito que quede <= al inicio de su tramo se borra
//    (vuelve a ser "por defecto").
function reajustarPorCambioDeTurno(d, viejo, nuevo) {
  if (!d.tramos.length) return;
  const iniNuevo = hhmm(nuevo.hora_inicio);
  const iniViejo = viejo ? hhmm(viejo.hora_inicio) : '';
  const t0 = d.tramos[0];
  if (d.propuesta || (iniViejo && t0.hora_inicio === iniViejo)) t0.hora_inicio = iniNuevo;
  if (d.propuesta) t0.hora_fin = '';
  d.tramos.forEach(t => {
    const f = hhmmAMin(hhmm(t.hora_fin)), i = hhmmAMin(hhmm(t.hora_inicio));
    if (f != null && i != null && f <= i) t.hora_fin = '';
  });
}

// Tildar/destildar un Turno en una fila (no manda nada al servidor):
//  - tildar en fila VACIA: crea el borrador con la propuesta (tramo 1 =
//    tipo de la seccion titular + inicio del turno, fin por defecto). Si
//    la fila tenia algo guardado y se habia quitado, se RESTAURA lo
//    guardado (con el turno tildado) en vez de la propuesta.
//  - tildar el OTRO turno en fila con datos: solo cambia id_turno; si el
//    tramo 1 sigue siendo la propuesta sin tocar, su inicio pasa a ser el
//    del turno nuevo.
//  - destildar el turno tildado = "no asistio": la fila queda sin tramos
//    (si habia algo guardado, se enviara tramos:[] al guardar).
function elegirTurnoPersona(id_persona, id_turno, el) {
  const fecha = planillaFecha;
  const p = personaPorId(id_persona);
  const turno = turnoPorId(id_turno);
  if (!p || !turno) return;
  const ef = jornadaEfectiva(id_persona, fecha);
  const idT = String(turno.id_turno);

  if (ef.tramos.length && String(ef.id_turno) === idT) {
    planillaEditar(id_persona, fecha, d => { d.tramos = []; });
  } else {
    planillaAplicarTurnoFila(id_persona, fecha, turno);
  }
  actualizarFilaPlanilla(id_persona);
}

// Pone el turno dado a una fila (misma logica para el tick de una fila y
// para "Turno" del panel de grupo). Devuelve false si no hizo nada (la
// fila ya tenia ese turno).
function planillaAplicarTurnoFila(id_persona, fecha, turno) {
  const p = personaPorId(id_persona);
  if (!p || !turno) return false;
  const ef = jornadaEfectiva(id_persona, fecha);
  const idT = String(turno.id_turno);
  if (ef.tramos.length && String(ef.id_turno) === idT) return false;
  if (ef.tramos.length) {
    const viejo = turnoPorId(ef.id_turno);
    planillaEditar(id_persona, fecha, d => {
      d.id_turno = idT;
      reajustarPorCambioDeTurno(d, viejo, turno);
    });
  } else {
    const g = jornadaGuardada(id_persona, fecha);
    planillaEditar(id_persona, fecha, d => {
      if (g && g.tramos.length) {
        const e = jornadaEditable(g);
        d.tramos = e.tramos; d.propuesta = false;
        if (String(g.id_turno) !== idT) reajustarPorCambioDeTurno(d, turnoPorId(g.id_turno), turno);
      } else {
        d.tramos = [tramoPropuesto(p, turno)]; d.propuesta = true;
      }
      d.id_turno = idT;
    });
  }
  return true;
}

// ── Edicion de tramos ─────────────────────────────────────────────────

// onchange de cualquier control de tramo (data-p, data-s, data-k).
function planillaCambioTramo(el) {
  const id = el.dataset.p, i = Number(el.dataset.s), k = el.dataset.k;
  const fecha = planillaFecha;
  if (k === 'tipo') {
    planillaEditar(id, fecha, d => {
      const valor = el.value;
      if (!valor) {
        if (i < d.tramos.length) d.tramos.splice(i, 1);    // vaciar el Tipo quita el tramo; los siguientes suben (orden contiguo)
      } else if (i < d.tramos.length) {
        d.tramos[i].id_tipo_entrada = valor;
      } else {
        // Tramo nuevo (siempre al final, aunque se elija un hueco mas a la
        // derecha: el orden es contiguo). Su inicio por defecto = el fin
        // (ya resuelto) del tramo anterior.
        let inicio = '';
        if (d.tramos.length) {
          const calc = calcularMinutosJornada(d, turnosCache, tiposEntradaCache);
          inicio = calc.tramos[d.tramos.length - 1].hora_fin || '';
        }
        d.tramos.push({ uuid: nuevoUuid(), id_tipo_entrada: valor, hora_inicio: inicio, hora_fin: '' });
      }
      d.propuesta = false;
    });
  } else {
    const norm = parseHoraTxt(el.value);
    if (norm === null) {
      // Invalida (minutos > 59, sin digitos...): queda en rojo y NO se
      // guarda en el borrador; se corrige o se aprieta Escape para volver.
      el.classList.add('pl-invalid');
      return;
    }
    el.classList.remove('pl-invalid');
    const t0 = jornadaEfectiva(id, fecha).tramos[i];
    const actual = t0 ? (k === 'ini' ? t0.hora_inicio : t0.hora_fin) : '';
    if (t0 && norm !== actual) {
      planillaEditar(id, fecha, d => {
        const t = d.tramos[i];
        if (!t) return;
        if (k === 'ini') t.hora_inicio = norm;
        else t.hora_fin = norm;   // '' = vuelve al fin por defecto
        d.propuesta = false;
      });
    }
  }
  actualizarFilaPlanilla(id);
}

// Mayor cantidad de tramos que usa alguna fila VISIBLE en la fecha en
// pantalla (borradores y propuestas incluidos).
function planillaMaxTramosVisibles() {
  let maxT = 0;
  personasVisibles().forEach(p => { maxT = Math.max(maxT, jornadaEfectiva(p.id_persona, planillaFecha).tramos.length); });
  return maxT;
}

function planillaAgregarColumna() {
  planillaSlotsPref = planillaNSlots + 1;
  renderPlanilla();
}

// "−": quita la ULTIMA columna de tramo, solo si ninguna fila visible la
// usa (y nunca baja de 1).
function planillaQuitarColumna() {
  if (planillaNSlots - 1 < Math.max(1, planillaMaxTramosVisibles())) { planillaActualizarBotonMenos(); return; }
  planillaSlotsPref = planillaNSlots - 1;
  renderPlanilla();
}

function planillaActualizarBotonMenos() {
  const b = document.querySelector('#planilla-tabla .pl-menos');
  if (!b) return;
  const enUso = planillaNSlots - 1 < planillaMaxTramosVisibles();
  const minimo = planillaNSlots <= 1;
  b.disabled = enUso || minimo;
  b.title = enUso ? 'Hay filas con datos en este tramo' : (minimo ? 'Tiene que haber al menos un tramo' : 'Quitar el último tramo');
}

// Error de un borrador que impide guardarlo ('' = esta bien).
function errorJornada(j) {
  if (!j || !j.tramos.length) return '';
  const calc = calcularMinutosJornada(j, turnosCache, tiposEntradaCache);
  for (let i = 0; i < j.tramos.length; i++) {
    const t = j.tramos[i];
    if (!t.id_tipo_entrada) return `Tramo ${i + 1}: falta el Tipo`;
    if (!hhmm(t.hora_inicio)) return `Tramo ${i + 1}: falta la hora de inicio`;
    if (calc.tramos[i].minutos_normales === null) return `Tramo ${i + 1}: el fin debe ser posterior al inicio`;
    if (i > 0) {
      const finPrev = hhmmAMin(calc.tramos[i - 1].hora_fin), ini = hhmmAMin(hhmm(t.hora_inicio));
      if (finPrev != null && ini != null && ini < finPrev) return `Tramo ${i + 1}: empieza antes de que termine el tramo ${i} (se superponen)`;
    }
  }
  return '';
}

// ── Vista-modelo de una fila (lo que se dibuja) ────────────────────────

function planillaFilaVM(p, fecha, nSlots) {
  const turnos = turnosCache || [], tipos = tiposEntradaCache || [];
  const ef = jornadaEfectiva(p.id_persona, fecha);
  const calc = calcularMinutosJornada(ef, turnos, tipos);
  const atiende = ef.tramos.length > 0;
  const dirty = !!planillaDrafts[claveDraft(p.id_persona, fecha)] || !!ef.virtual;
  const gj = jornadaGuardada(p.id_persona, fecha);
  // Verde = guardado y sin cambios (ni borrador ni propuesta).
  const guardada = !dirty && atiende && !!(gj && gj.tramos.length);
  const claveF = claveDraft(p.id_persona, fecha);
  const tieneDraft = !!planillaDrafts[claveF];
  const confl = tieneDraft ? (conflictoServidor[claveF] || null) : null;
  const errSrv = tieneDraft ? (errorFila[claveF] || '') : '';
  const errorVal = errSrv ? 'El servidor rechazó esta fila: ' + errSrv : errorJornada(ef);
  const warnTxt = (!errorVal && atiende) ? advertenciasJornada(ef) : '';
  const enCola = tieneDraft && !!ultimaFilaEnCola(claveF);
  // Registrado y en cola tal cual esta en pantalla (si se volvio a editar despues, ya no).
  const registradoEnCola = enCola && ultimaFilaEnCola(claveF).firma === firmaCola(planillaDrafts[claveF]);
  const remoto = tieneDraft && !confl && !!cambioRemoto[claveF];
  const pendTab = (gj && gj.pendientes && gj.pendientes.length) ? gj.pendientes : null;
  const slots = [];
  for (let i = 0; i < nSlots; i++) {
    const t = ef.tramos[i];
    if (!t) { slots.push({ vacio: true, tipo: '', tipoNombre: '', tablet: '', extra: false, ok: false, ini: '', fin: '', finDef: '', badTipo: false, badIni: false, badFin: false }); continue; }
    const r = calc.tramos[i];
    slots.push({
      vacio: false,
      tipo: t.id_tipo_entrada,
      tipoNombre: r.tipo_nombre || '',
      tablet: t.id_tablet || '',
      extra: (r.minutos_extra || 0) > 0,
      // Celda verde: tramo guardado con Tipo + Inicio + Fin resuelto (valido).
      ok: guardada && !!t.id_tipo_entrada && !!hhmm(t.hora_inicio) && !!r.hora_fin && r.minutos_normales !== null,
      ini: t.hora_inicio,
      fin: t.hora_fin,
      finDef: t.hora_fin ? '' : (r.hora_fin || ''),
      badTipo: !t.id_tipo_entrada,
      badIni: !hhmm(t.hora_inicio),
      badFin: !!hhmm(t.hora_inicio) && r.minutos_normales === null
    });
  }
  let horas = '', horasHtml = '', horasTitle = '';
  if (atiende) {
    horas = horasATxt(calc.minutos_normales_total);
    horasHtml = escapeHtml(horas);
    if (calc.minutos_extra_total > 0) {
      horas += ' +' + horasATxt(calc.minutos_extra_total) + 'ex';
      horasHtml += `<span class="pl-ex"> +${horasATxt(calc.minutos_extra_total)}ex</span>`;
    }
    horasTitle = `Normales: ${horasATxt(calc.minutos_normales_total)} h`
      + (calc.minutos_extra_total > 0 ? ` · Extra: ${horasATxt(calc.minutos_extra_total)} h` : '')
      + (calc.minutos_almuerzo_restados ? ` · almuerzo −${calc.minutos_almuerzo_restados} min` : '');
    const det = calc.tramos.filter(r => r.minutos_extra > 0)
      .map(r => `${r.tipo_nombre || 'Tramo'} ${r.hora_inicio}–${r.hora_fin}: ${horasATxt(r.minutos_extra)} h extra`);
    if (det.length) horasTitle += '\nHora extra (fuera del horario del turno): ' + det.join('; ');
  }
  return {
    // Rosa = borrador real, o propuesta virtual todavia sin registrar.
    dirty,
    guardada,
    virtual: !!ef.virtual,
    atiende,
    id_turno: ef.id_turno,
    ntramos: ef.tramos.length,
    slots,
    horas, horasHtml, horasTitle,
    extra: calc.minutos_extra_total || 0,
    error: errorVal,
    conflicto: !!confl,
    conflictoTxt: confl ? conflictoTexto(confl) : '',
    warn: warnTxt,
    enCola,
    registradoEnCola,
    remoto,
    remotoTxt: remoto ? conflictoTexto(gj && gj.tramos.length ? gj : null) : '',
    // Marcas de tablet que llegaron tarde y esperan al encargado (no suman todavia).
    pendTablet: pendTab ? pendTab.length : 0,
    pendTabletTxt: pendTab ? pendTab.map(m => `${nombreTipoEntrada(m.id_tipo_entrada)} ${m.hora}`).join(' · ') : ''
  };
}

function planillaFilaClase(vm) {
  // 3 estados: sin color = no registrado (propuesta o cambio sin «Registrar»);
  // ROSADO = registrado, en cola, todavia no llego a la base; VERDE = en la base.
  return 'pl-row' + (vm.registradoEnCola ? ' pl-dirty' : '') + (vm.virtual ? ' pl-propuesta' : '') + (vm.guardada ? ' pl-guardada' : '') + (vm.error ? ' pl-error' : '') + (vm.conflicto ? ' pl-conflicto' : '') + (vm.warn ? ' pl-warn' : '') + (vm.enCola ? ' pl-encola' : '') + (vm.remoto ? ' pl-remoto' : '') + (vm.pendTablet ? ' pl-pendtab' : '') + (vm.atiende ? '' : ' pl-vacia');
}

function planillaFilaTitulo(vm) {
  if (vm.conflicto) return 'Conflicto: ' + vm.conflictoTxt + ' Click derecho sobre la fila: usar lo del otro equipo o sobrescribir con lo mío.';
  if (vm.pendTablet) return `📲 La tablet estuvo sin internet y envió tarde ${vm.pendTablet === 1 ? 'esta marca' : 'estas marcas'}: ${vm.pendTabletTxt}. ${vm.pendTablet === 1 ? 'No se sumó' : 'No se sumaron'} a lo que registraste: click derecho → Agregar o Descartar.`;
  if (vm.remoto) return 'Cambió en otra tablet/equipo después de tu edición (' + vm.remotoTxt + ') Al registrar puede salir un conflicto.';
  if (vm.error) return vm.error;
  if (vm.warn) return 'Advertencia (no impide registrar): ' + vm.warn + '.';
  if (vm.registradoEnCola) return 'Registrado en esta PC, todavía no llegó a la base: se envía solo en segundo plano.';
  if (vm.enCola) return 'Hay un registro anterior en cola y cambios nuevos sin registrar: apretá «Registrar».';
  if (vm.virtual) return 'Propuesta del día: todavía no está registrada. Se confirma con «Registrar» o al editarla.';
  if (vm.dirty) return 'Sin guardar: revisá los datos en rojo (se guarda solo cuando la fila está completa).';
  return '';
}

function planillaOpcionesTipo(seleccionado) {
  const tipos = tiposEntradaCache || [];
  const op = t => `<option value="${escapeHtml(t.id_tipo_entrada)}"${String(seleccionado) === String(t.id_tipo_entrada) ? ' selected' : ''}>${escapeHtml(t.nombre)}</option>`;
  return '<option value="">—</option>'
    + `<optgroup label="Laboral">${tipos.filter(t => t.categoria_nombre === 'Laboral').map(op).join('')}</optgroup>`
    + `<optgroup label="No laboral">${tipos.filter(t => t.categoria_nombre === 'No laboral').map(op).join('')}</optgroup>`;
}

function planillaCeldasSlot(id, i, s, vm) {
  const attrs = k => `data-p="${id}" data-s="${i}" data-k="${k}" onchange="planillaCambioTramo(this)"`;
  const selDis = vm.atiende ? '' : ' disabled';
  const horaDis = s.vacio ? ' disabled' : '';
  const ok = (s.ok ? ' pl-ok' : '') + (s.extra ? ' pl-exm' : '');
  // La lista de Tipos se carga recien al tocar la celda (ver planillaLlenarTipo): la tabla pesa
  // 10 veces menos y se dibuja al instante.
  return `<td class="pl-c pl-tipo${ok}"><select ${attrs('tipo')}${selDis} title="${escapeHtml(s.tipoNombre || 'Tipo')}" class="${s.badTipo ? 'pl-bad' : ''}" data-lazy="1">${planillaOpcionUnica(s.tipo)}</select>${s.tablet ? `<span class="pl-tab" title="Marcado en tablet ${escapeHtml(tabletNombre(s.tablet))}">📱</span>` : ''}</td>`
    + `<td class="pl-c pl-hora${ok}"><input type="text" ${attrs('ini')}${horaDis} maxlength="5" autocomplete="off" value="${escapeHtml(s.ini)}" class="${s.badIni ? 'pl-bad' : ''}"/></td>`
    + `<td class="pl-c pl-hora pl-fin${ok}"><input type="text" ${attrs('fin')}${horaDis} maxlength="5" autocomplete="off" value="${escapeHtml(s.fin)}" placeholder="${escapeHtml(s.finDef)}" title="${s.finDef ? 'Salida prevista ' + escapeHtml(s.finDef) + ' (no marcada): se reemplaza sola si alguien marca la salida o pasa a otra sección' : 'Hora de salida'}" class="${s.badFin ? 'pl-bad' : ''}"/></td>`;
}

function planillaFilaHtml(p, n, vm) {
  const id = String(p.id_persona);
  const turnos = turnosCache || [];
  const sugerido = vm.atiende ? '' : turnoSugerido(id, planillaFecha);
  const turnoHtml = turnoChecksHtml(turnos, vm.atiende ? vm.id_turno : '', idT => `elegirTurnoPersona('${id}','${idT}',this)`, sugerido);
  return `<tr class="${planillaFilaClase(vm)}" data-p="${id}" ${planillaFilaTitulo(vm) ? `title="${escapeHtml(planillaFilaTitulo(vm))}"` : ''}>`
    + `<td class="pl-c pl-sel" data-p="${id}"><input type="checkbox" tabindex="-1" ${planillaGrupoSeleccion.has(id) ? 'checked' : ''}/></td>`
    + `<td class="pl-c pl-n">${n}</td>`
    + `<td class="pl-c pl-nombre" title="${escapeHtml(p.nombre)} · #${escapeHtml(id)}">${planillaFlagsHtml(vm)}${botonGanttFila(id)}${escapeHtml(p.nombre)}</td>`
    + `<td class="pl-c pl-turno pl-gfin">${turnoHtml}</td>`
    + vm.slots.map((s, i) => planillaCeldasSlot(id, i, s, vm)).join('')
    + `<td class="pl-c pl-horas" title="${escapeHtml(vm.horasTitle)}">${vm.horasHtml}</td>`
    + '</tr>';
}

// Redibuja SOLO el contenido de una fila, sin reemplazar sus controles
// (reemplazarlos perderia el foco al tabular de un campo al siguiente).
function actualizarFilaPlanilla(id_persona) {
  const cont = document.getElementById('planilla-tabla');
  const p = personaPorId(id_persona);
  const tr = cont && cont.querySelector(`tr[data-p="${id_persona}"]`);
  if (!tr || !p) { renderPlanilla(); return; }
  const vm = planillaFilaVM(p, planillaFecha, planillaNSlots);
  if (vm.ntramos > planillaNSlots) { renderPlanilla(); return; }

  tr.className = planillaFilaClase(vm);
  const celdaNombre = tr.querySelector('.pl-nombre');
  if (celdaNombre) { const h = planillaFlagsHtml(vm) + botonGanttFila(id_persona) + escapeHtml(p.nombre); if (celdaNombre.innerHTML !== h) celdaNombre.innerHTML = h; }
  const titulo = planillaFilaTitulo(vm);
  if (titulo) tr.setAttribute('title', titulo); else tr.removeAttribute('title');
  const sugeridoFila = vm.atiende ? '' : String(turnoSugerido(id_persona, planillaFecha) || '');
  tr.querySelectorAll('input[data-turno]').forEach(inp => {
    const act = vm.atiende && String(inp.dataset.turno) === String(vm.id_turno);
    inp.checked = act;
    if (inp.parentElement) {
      inp.parentElement.classList.toggle('planilla-turno-check-activa', act);
      inp.parentElement.classList.toggle('planilla-turno-check-sugerida', !act && !!sugeridoFila && String(inp.dataset.turno) === sugeridoFila);
    }
  });
  vm.slots.forEach((s, i) => {
    const q = k => tr.querySelector(`[data-s="${i}"][data-k="${k}"]`);
    const tipo = q('tipo'), ini = q('ini'), fin = q('fin');
    if (tipo) {
      if (tipo.dataset.lazy) { if (tipo.value !== s.tipo) tipo.innerHTML = planillaOpcionUnica(s.tipo); }
      else if (tipo.value !== s.tipo) tipo.value = s.tipo;
      tipo.title = s.tipoNombre || 'Tipo';
      tipo.parentElement.classList.toggle('pl-ok', s.ok);
      tipo.parentElement.classList.toggle('pl-exm', s.extra);
      let ic = tipo.parentElement.querySelector('.pl-tab');
      if (s.tablet) {
        if (!ic) { ic = document.createElement('span'); ic.className = 'pl-tab'; ic.textContent = '📱'; tipo.parentElement.appendChild(ic); }
        ic.title = 'Marcado en tablet ' + tabletNombre(s.tablet);
      } else if (ic) ic.remove();
      tipo.disabled = !vm.atiende;
      tipo.classList.toggle('pl-bad', s.badTipo);
    }
    if (ini) {
      if (ini.value !== s.ini) ini.value = s.ini;
      ini.parentElement.classList.toggle('pl-ok', s.ok);
      ini.parentElement.classList.toggle('pl-exm', s.extra);
      ini.disabled = s.vacio;
      ini.classList.toggle('pl-bad', s.badIni);
    }
    if (fin) {
      if (fin.value !== s.fin) fin.value = s.fin;
      fin.parentElement.classList.toggle('pl-ok', s.ok);
      fin.parentElement.classList.toggle('pl-exm', s.extra);
      fin.placeholder = s.finDef;
      fin.disabled = s.vacio;
      fin.classList.toggle('pl-bad', s.badFin);
    }
  });
  const hc = tr.querySelector('.pl-horas');
  if (hc) { if (hc.innerHTML !== vm.horasHtml) hc.innerHTML = vm.horasHtml; hc.title = vm.horasTitle; }
  if (!planillaLote) planillaActualizarBotonMenos();
}

function renderPlanilla() {
  const cont = document.getElementById('planilla-tabla');
  if (!cont) return;
  const fecha = planillaFecha;

  renderPlanillaFiltro();
  actualizarBotonActualizarTodo();
  actualizarAvisoPendientesTablet();

  if (!personal.length) {
    cont.innerHTML = '<div id="empty">Sin personal cargado.</div>';
    renderPlanillaGrupoPanel();
    return;
  }
  const turnos = turnosCache || [];
  if (!turnos.length || !tiposEntradaCache) {
    cont.innerHTML = '<div id="empty">Faltan los catálogos de Turnos / Tipos. Tocá ↻ para reintentar.</div>';
    renderPlanillaGrupoPanel();
    return;
  }
  // Mes que no esta en esta PC: aviso con boton (nunca una tabla vacia que parezca real).
  if (!jornadasMesListo(fecha)) {
    cont.innerHTML = avisoMesNoCargado(mesDeFecha(fecha));
    renderPlanillaGrupoPanel();
    return;
  }
  const visibles = personasVisibles();
  if (!visibles.length) {
    cont.innerHTML = '<div id="empty">' + (planillaFiltroSecciones && !planillaFiltroSecciones.size
      ? 'Marcá al menos una sección.' : (planillaSoloExtra ? 'Nadie tiene horas extra en esta fecha (en las secciones elegidas).' : 'No hay personal en las secciones elegidas.')) + '</div>';
    renderPlanillaGrupoPanel();
    return;
  }

  // Cantidad de columnas de tramo: las elegidas con ＋ / − (3 por defecto),
  // pero nunca menos que las que usa quien mas tramos tiene ese dia
  // (incluye borradores y propuestas) ni menos de 1.
  const nSlots = Math.max(1, planillaMaxTramosVisibles(), planillaSlotsPref);
  planillaNSlots = nSlots;
  planillaSlotsPref = nSlots;

  // Mismas personas y columnas (cambio de fecha, datos nuevos): cada fila se actualiza en
  // su lugar, sin reconstruir la tabla. Instantaneo.
  if (planillaActualizarEnSuLugar(cont, visibles, nSlots)) { renderPlanillaGrupoPanel(); return; }
  const filasHtml = visibles.map((p, i) => planillaFilaHtml(p, i + 1, planillaFilaVM(p, fecha, nSlots))).join('');

  const anchoTotal = PL_ANCHOS.sel + PL_ANCHOS.n + PL_ANCHOS.nombre + PL_ANCHOS.turno
    + nSlots * (PL_ANCHOS.tipo + 2 * PL_ANCHOS.hora) + PL_ANCHOS.horas;
  let colgroup = `<col style="width:${PL_ANCHOS.sel}px"><col style="width:${PL_ANCHOS.n}px"><col style="width:${PL_ANCHOS.nombre}px"><col style="width:${PL_ANCHOS.turno}px">`;
  let grupos = '', subs = '';
  for (let i = 0; i < nSlots; i++) {
    colgroup += `<col style="width:${PL_ANCHOS.tipo}px"><col style="width:${PL_ANCHOS.hora}px"><col style="width:${PL_ANCHOS.hora}px">`;
    const mas = i === nSlots - 1
      ? ' <button type="button" class="pl-mas pl-menos" onclick="planillaQuitarColumna()" title="Quitar el último tramo">−</button>'
        + '<button type="button" class="pl-mas" onclick="planillaAgregarColumna()" title="Agregar otro tramo para todas las filas">＋</button>' : '';
    grupos += `<th colspan="3" class="pl-th-grupo pl-gfin">TRAMO ${i + 1}${mas}</th>`;
    subs += '<th class="pl-th-sub">Tipo</th><th class="pl-th-sub">Inicio</th><th class="pl-th-sub pl-fin">Fin</th>';
  }
  colgroup += `<col style="width:${PL_ANCHOS.horas}px">`;

  const todosSel = visibles.every(p => planillaGrupoSeleccion.has(String(p.id_persona)));
  const algunoSel = visibles.some(p => planillaGrupoSeleccion.has(String(p.id_persona)));

  const scT = cont.scrollTop, scL = cont.scrollLeft;
  cont.innerHTML = `<table class="planilla-table pl-table" style="width:${anchoTotal}px"><colgroup>${colgroup}</colgroup><thead>`
    + `<tr class="pl-h1"><th class="pl-th pl-sel" rowspan="2"><input type="checkbox" id="planilla-sel-todos" title="Seleccionar todas las filas visibles" onchange="planillaSeleccionarTodos(this.checked)" ${todosSel ? 'checked' : ''}/></th>`
    + '<th class="pl-th pl-n" rowspan="2">N°</th><th class="pl-th pl-nombre" rowspan="2">Nombre</th><th class="pl-th pl-turno pl-gfin" rowspan="2">Turno</th>'
    + `${grupos}<th class="pl-th pl-horas" rowspan="2">Horas</th></tr><tr class="pl-h2">${subs}</tr></thead><tbody>${filasHtml}</tbody></table>`;

  cont.scrollTop = scT; cont.scrollLeft = scL;
  const chkTodos = document.getElementById('planilla-sel-todos');
  if (chkTodos) chkTodos.indeterminate = algunoSel && !todosSel;
  planillaActualizarBotonMenos();
  renderPlanillaGrupoPanel();
}

// ── Seleccion de filas (checkbox + arrastre) ──────────────────────────


// Marca/desmarca UNA persona (sin redibujar la tabla).
function planillaAplicarSeleccion(id, marcar) {
  id = String(id);
  if (marcar) planillaGrupoSeleccion.add(id); else planillaGrupoSeleccion.delete(id);
  const td = document.querySelector(`#planilla-tabla td.pl-sel[data-p="${id}"]`);
  if (td && td.firstElementChild) td.firstElementChild.checked = marcar;
  planillaEtiquetaGrupo();
}

function planillaSeleccionTerminada() {
  planillaGrupoCambioContexto();
  const visibles = personasVisibles();
  const chk = document.getElementById('planilla-sel-todos');
  if (chk) {
    const todos = visibles.length > 0 && visibles.every(p => planillaGrupoSeleccion.has(String(p.id_persona)));
    const alguno = visibles.some(p => planillaGrupoSeleccion.has(String(p.id_persona)));
    chk.checked = todos;
    chk.indeterminate = alguno && !todos;
  }
  planillaEtiquetaGrupo();
  renderPlanillaGrupoPanel();
}

function planillaSeleccionarTodos(marcar) {
  personasVisibles().forEach(p => planillaAplicarSeleccion(p.id_persona, marcar));
  planillaSeleccionTerminada();
}

// Arrastre: mouse abajo sobre el check de una fila fija el estado que se
// aplica (el opuesto al que tenia); al pasar con el boton apretado sobre
// los checks de otras filas se les aplica el MISMO estado; se termina con
// el mouse arriba en cualquier lado. Los listeners se ponen una sola vez
// (init) sobre el contenedor, asi sobreviven a los redibujados.
function iniciarEventosTablaPlanilla() {
  const cont = document.getElementById('planilla-tabla');
  if (!cont) return;
  cont.addEventListener('mousedown', e => {
    if (e.button !== 0 || !e.target.closest) return;
    const td = e.target.closest('td.pl-sel');
    if (!td) return;
    e.preventDefault(); // sin seleccion de texto ni toggle nativo (lo hacemos nosotros)
    const id = td.dataset.p;
    planillaArrastre = { marcar: !planillaGrupoSeleccion.has(id) };
    planillaAplicarSeleccion(id, planillaArrastre.marcar);
  });
  cont.addEventListener('mouseover', e => {
    if (!planillaArrastre || !e.target.closest) return;
    if (!(e.buttons & 1)) { planillaArrastre = null; planillaSeleccionTerminada(); return; }
    const td = e.target.closest('td.pl-sel');
    if (td) planillaAplicarSeleccion(td.dataset.p, planillaArrastre.marcar);
  });
  document.addEventListener('mouseup', () => {
    if (planillaArrastre) { planillaArrastre = null; planillaSeleccionTerminada(); }
  });
  // Campos de hora (Inicio / Fin de cada tramo): al enfocar se selecciona
  // todo (para pisar escribiendo), se tipean solo digitos y la mascara
  // pone los ":" (ver mascaraHora). Se confirma con Tab / Enter / al salir
  // del campo (evento change -> planillaCambioTramo); Escape vuelve al
  // valor anterior; ↑/↓ suben/bajan 5 minutos.
  // Filas que cambiaron en el servidor mientras se escribia en ellas: se repintan al salir del campo.
  cont.addEventListener('focusout', () => { if (filasParchePendientes.size) setTimeout(aplicarParchesPendientes, 0); });
  cont.addEventListener('keydown', e => {
    const t = e.target;
    if (t && t.tagName === 'SELECT' && t.dataset && t.dataset.k === 'tipo' && e.key === 'Enter') { e.preventDefault(); planillaEnterSiguiente(t, e.shiftKey); }
  });
  // Campos Desde / Hasta del panel de grupo: misma mascara que las celdas.
  const panel = document.getElementById('planilla-grupo-panel');
  const esGHora = t => t && t.tagName === 'INPUT' && t.classList && t.classList.contains('pl-grupo-hora');
  if (panel) {
    panel.addEventListener('focusin', e => { if (esGHora(e.target)) { e.target.dataset.orig = e.target.value; if (e.target.select) e.target.select(); } });
    panel.addEventListener('input', e => {
      const t = e.target;
      if (!esGHora(t)) return;
      const insertando = !(e.inputType && String(e.inputType).startsWith('delete'));
      const v = mascaraHora(t.value, insertando);
      if (t.value !== v) t.value = v;
      t.classList.toggle('pl-invalid', horaTipeadaInvalida(v));
      planillaGrupoCampo(t.dataset.g, v);
    });
    panel.addEventListener('keydown', e => {
      const t = e.target;
      if (!esGHora(t)) return;
      if (e.key === 'Enter') { e.preventDefault(); t.blur(); }
      else if (e.key === 'Escape') {
        e.preventDefault();
        t.value = t.dataset.orig != null ? t.dataset.orig : t.value;
        t.classList.remove('pl-invalid');
        planillaGrupoCampo(t.dataset.g, t.value);
        t.blur();
      } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        e.preventDefault();
        const base = parseHoraTxt(t.value) || '07:00';
        const min = Math.max(0, Math.min(23 * 60 + 59, (hhmmAMin(base) || 0) + (e.key === 'ArrowUp' ? 5 : -5)));
        t.value = grupoFmt(min);
        t.classList.remove('pl-invalid');
        planillaGrupoCampo(t.dataset.g, t.value);
        if (t.select) t.select();
      }
    });
  }
  const esHora = t => t && t.tagName === 'INPUT' && t.dataset && (t.dataset.k === 'ini' || t.dataset.k === 'fin');
  cont.addEventListener('focusin', e => {
    const t = e.target;
    if (esHora(t)) { t.dataset.orig = t.value; if (t.select) t.select(); }
  });
  cont.addEventListener('input', e => {
    const t = e.target;
    if (!esHora(t)) return;
    const insertando = !(e.inputType && String(e.inputType).startsWith('delete'));
    const v = mascaraHora(t.value, insertando);
    if (t.value !== v) t.value = v;
    t.classList.toggle('pl-invalid', horaTipeadaInvalida(v));
  });
  cont.addEventListener('keydown', e => {
    const t = e.target;
    if (!esHora(t)) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      planillaEnterSiguiente(t, e.shiftKey);   // confirma y pasa a la misma columna de la fila siguiente (Shift: anterior)
    } else if (e.key === 'Escape') {
      e.preventDefault();
      t.value = t.dataset.orig != null ? t.dataset.orig : t.value;
      t.classList.remove('pl-invalid');
      t.blur();
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      const base = parseHoraTxt(t.value) || hhmm(t.placeholder) || '00:00';
      const min = Math.max(0, Math.min(23 * 60 + 59, (hhmmAMin(base) || 0) + (e.key === 'ArrowUp' ? 5 : -5)));
      t.value = String(Math.floor(min / 60)).padStart(2, '0') + ':' + String(min % 60).padStart(2, '0');
      planillaCambioTramo(t);
      t.dataset.orig = t.value;
      if (t.select) t.select();
    }
  });
}

// ── Registrar en grupo / Eliminar ─────────────────────────────────────
// Actua SOLO sobre filas tildadas Y visibles (filtro de seccion). Nada va
// al servidor: todo crea/modifica BORRADORES (rosa) hasta "Registrar".
// Panel con tres modos:
//  A "Cambiar sección/tipo": inserta un tramo [Desde, Hasta) con un Tipo
//     "cortando" los tramos existentes (ver grupoSplice) — no pisa el dia.
//  B "Día completo con un tipo": reemplaza TODO el dia por un solo tramo
//     (permisos, vacaciones, asueto...). Pide confirmar si hay datos guardados.
//  C "Turno": cambia el turno con la misma logica que el tick de una fila.
// "Deshacer último cambio de grupo" restaura el estado de borradores /
// ausentes de las filas afectadas (un solo nivel).

// Ids tildados que ademas se ven (el filtro puede haber ocultado alguno).
function idsSeleccionados() {
  const vis = new Set(personasVisibles().map(p => String(p.id_persona)));
  return [...planillaGrupoSeleccion].filter(id => vis.has(String(id)));
}

// Cambio de contexto (seleccion, filtro, fecha, modo, campos): las
// confirmaciones pendientes dejan de valer.
function planillaGrupoCambioContexto() {
  planillaGrupoConfirmar = false;
  planillaEliminarConfirmar = false;
}

function planillaGrupoUndoDescartar() {
  planillaGrupoUndo = null;
  planillaEtiquetaGrupo();
}

// Botones de la barra: "Registrar en grupo (N)", "Eliminar (N)", deshacer.
function planillaEtiquetaGrupo() {
  const n = idsSeleccionados().length;
  const g = document.getElementById('btn-planilla-grupo');
  if (g) g.textContent = `☑ Registrar en grupo (${n})`;
  const e = document.getElementById('btn-planilla-eliminar');
  if (e) {
    e.disabled = n === 0;
    e.textContent = planillaEliminarConfirmar && n ? `⚠ Confirmar eliminar (${n})` : `🗑 Eliminar (${n})`;
  }
  const av = document.getElementById('planilla-eliminar-aviso');
  if (av) {
    const nG = planillaEliminarConfirmar ? planillaEliminarGuardadas().length : 0;
    av.hidden = !(planillaEliminarConfirmar && nG);
    av.textContent = `Se eliminará el registro guardado de ${nG} persona${nG === 1 ? '' : 's'} al presionar Registrar. Tocá de nuevo para confirmar.`;
  }
  const u = document.getElementById('btn-planilla-deshacer');
  if (u) u.hidden = !planillaGrupoUndo;
}

function togglePlanillaGrupoPanel() {
  if (!planillaGrupoAbierto && !idsSeleccionados().length) {
    toast('Tildá al menos una persona en la columna de la izquierda.');
    return;
  }
  planillaGrupoAbierto = !planillaGrupoAbierto;
  planillaGrupoCambioContexto();
  renderPlanillaGrupoPanel();
}

function planillaGrupoModoSet(modo) {
  planillaGrupoModo = modo;
  planillaGrupoCambioContexto();
  renderPlanillaGrupoPanel();
}

function planillaTieneGuardado(id, fecha) {
  const g = jornadaGuardada(id, fecha);
  return !!(g && g.tramos.length);
}

// ── Calculo (puro: no toca borradores) ────────────────────────────────

function grupoFmt(min) {
  return String(Math.floor(min / 60)).padStart(2, '0') + ':' + String(min % 60).padStart(2, '0');
}

// Turno que lleva una fila sin jornada: el sugerido, si no el Turno 1.
function grupoTurnoFilaVacia(id, fecha) {
  return turnoPorId(turnoSugerido(id, fecha)) || turnoPorId('1') || turnosPorHoraInicio(turnosCache)[0] || null;
}

// Punto de partida de una fila: lo que se ve (incluye la propuesta virtual);
// si esta vacia, la propuesta estandar (turno sugerido/T1, tramo 1 = Tipo
// titular a la hora del turno); sin Tipo titular, sin tramos.
function grupoBaseFila(id, fecha) {
  const ef = jornadaEfectiva(id, fecha);
  if (ef.tramos.length) return { id_turno: String(ef.id_turno), tramos: ef.tramos.map(t => ({ ...t })) };
  const turno = grupoTurnoFilaVacia(id, fecha);
  if (!turno) return null;
  const p = personaPorId(id);
  const tipo = p ? tipoDeCasa(p) : null;
  return { id_turno: String(turno.id_turno), tramos: tipo ? [tramoPropuesto(p, turno)] : [] };
}

// Tramos ordenados con su fin YA resuelto (en minutos). null si algun
// tramo esta incompleto o es invalido (no se puede cortar con seguridad).
function grupoTramosResueltos(jor) {
  const orden = jor.tramos.map((t, i) => ({ t, i, ini: hhmmAMin(hhmm(t.hora_inicio)) }));
  if (orden.some(o => o.ini == null)) return null;
  orden.sort((a, b) => a.ini - b.ini || a.i - b.i);
  const ts = orden.map(o => o.t);
  const calc = calcularMinutosJornada({ id_turno: jor.id_turno, tramos: ts }, turnosCache || [], tiposEntradaCache || []);
  const res = [];
  for (let k = 0; k < ts.length; k++) {
    const fin = hhmmAMin(calc.tramos[k].hora_fin);
    if (fin == null || fin <= orden[k].ini) return null;
    res.push({ t: ts[k], ini: orden[k].ini, fin, finTxt: calc.tramos[k].hora_fin, explicito: !!hhmm(ts[k].hora_fin) });
  }
  return res;
}

// Modo A sobre tramos resueltos. D = Desde (min), H = Hasta (min) o null.
// Devuelve { tramos, reemplazaPosteriores }.
//  - Antes de D: intactos.  - El que cubre D: se corta en D.
//  - Nuevo tramo [D, H|por defecto].
//  - Con H: lo que sobra despues de H de un tramo que lo cubria sigue como
//    tramo NUEVO con el tipo original; lo que cae entero adentro se quita;
//    los que empiezan en/despues de H se conservan.
//  - Sin H: todo tramo que empieza en/despues de D se reemplaza.
// Un tramo conservado con fin por defecto que, tras el corte, cambiaria su
// fin (porque su "siguiente" ahora es otro) se fija con su fin original.
function grupoSplice(res, idTurno, tipoId, D, H) {
  const entradas = [];
  let reemplazaPosteriores = false;
  const copia = (r, finTxt) => ({ uuid: r.t.uuid || nuevoUuid(), id_tipo_entrada: r.t.id_tipo_entrada, hora_inicio: hhmm(r.t.hora_inicio), hora_fin: finTxt });
  res.forEach(r => {
    if (r.fin <= D) { entradas.push({ ini: r.ini, t: copia(r, hhmm(r.t.hora_fin)), pin: r.explicito ? '' : r.finTxt }); return; }
    if (H != null && r.ini >= H) { entradas.push({ ini: r.ini, t: copia(r, hhmm(r.t.hora_fin)), pin: r.explicito ? '' : r.finTxt }); return; }
    if (H == null && r.ini >= D) { reemplazaPosteriores = true; return; }
    if (r.ini < D) entradas.push({ ini: r.ini, t: copia(r, ''), pin: '' });          // cabeza cortada en D
    if (H != null && r.fin > H) {                                                  // cola despues de H: tramo nuevo, tipo original
      entradas.push({ ini: H, t: { uuid: nuevoUuid(), id_tipo_entrada: r.t.id_tipo_entrada, hora_inicio: grupoFmt(H), hora_fin: r.explicito ? r.finTxt : '' }, pin: '' });
    }
  });
  entradas.push({ ini: D, t: { uuid: nuevoUuid(), id_tipo_entrada: String(tipoId), hora_inicio: grupoFmt(D), hora_fin: H != null ? grupoFmt(H) : '' }, pin: '' });
  entradas.sort((a, b) => a.ini - b.ini);
  const tramos = entradas.map(e => e.t);
  const calc = calcularMinutosJornada({ id_turno: idTurno, tramos }, turnosCache || [], tiposEntradaCache || []);
  entradas.forEach((e, k) => { if (e.pin && calc.tramos[k].hora_fin !== e.pin) tramos[k].hora_fin = e.pin; });
  return { tramos, reemplazaPosteriores };
}

// Campos del panel ya interpretados. error = '' si estan bien.
function grupoFormParseado() {
  const f = planillaGrupoForm;
  if (planillaGrupoModo === 'turno') return { error: '', f: { turno: f.turno } };
  const d = parseHoraTxt(f.desde), h = parseHoraTxt(f.hasta);
  if (d === null) return { error: 'La hora «Desde» no es válida.' };
  if (h === null) return { error: 'La hora «Hasta» no es válida.' };
  if (d && h && h <= d) return { error: 'El «Hasta» tiene que ser posterior al «Desde».' };
  return { error: '', f: { tipo: f.tipo, desde: d, hasta: h } };
}

// Resultado para UNA fila: { omitir:'motivo' } | { sinCambio:true } |
// { jornada:{id_turno,tramos}, reemplazaPosteriores } | { turno:true }.
function grupoCalcularFila(id, modo, f) {
  const fecha = planillaFecha;
  const p = personaPorId(id);
  if (!p) return { omitir: 'persona no encontrada' };
  if (modo === 'turno') {
    const turno = turnoPorId(f.turno);
    if (!turno) return { omitir: 'turno no encontrado' };
    const ef = jornadaEfectiva(id, fecha);
    if (ef.tramos.length && String(ef.id_turno) === String(turno.id_turno)) return { sinCambio: true };
    return { turno: true };
  }
  const base = grupoBaseFila(id, fecha);
  if (!base) return { omitir: 'sin turnos cargados' };
  let tipo = f.tipo;
  if (!tipo) {
    const casa = tipoDeCasa(p);
    if (!casa) return { omitir: 'sin sección titular' };
    tipo = String(casa.id_tipo_entrada);
  }
  const turnoFila = turnoPorId(base.id_turno);
  let D = f.desde ? hhmmAMin(f.desde) : (turnoFila ? hhmmAMin(hhmm(turnoFila.hora_inicio)) : null);
  if (D == null) return { omitir: 'turno sin hora de inicio' };
  const H = f.hasta ? hhmmAMin(f.hasta) : null;
  if (H != null && H <= D) return { omitir: 'Hasta no es posterior al inicio del turno' };
  let tramos, reemplazaPosteriores = false;
  if (modo === 'dia') {
    tramos = [{ uuid: nuevoUuid(), id_tipo_entrada: String(tipo), hora_inicio: grupoFmt(D), hora_fin: H != null ? grupoFmt(H) : '' }];
  } else {
    const res = base.tramos.length ? grupoTramosResueltos(base) : [];
    if (res === null) return { omitir: 'datos incompletos' };
    const r = grupoSplice(res, base.id_turno, tipo, D, H);
    tramos = r.tramos; reemplazaPosteriores = r.reemplazaPosteriores;
  }
  const jornada = { id_turno: base.id_turno, tramos };
  const err = errorJornada(jornada);
  if (err) return { omitir: 'quedaría inválida' };
  return { jornada, reemplazaPosteriores };
}

// Plan de todo lo seleccionado (sin aplicar nada).
function grupoPlan() {
  const ids = idsSeleccionados();
  const pf = grupoFormParseado();
  const plan = { ids, modo: planillaGrupoModo, error: pf.error, filas: [], aplicables: 0, guardadas: 0, sinCambio: 0, omitidas: {}, nOmit: 0, posteriores: 0 };
  if (pf.error) return plan;
  ids.forEach(id => {
    const r = grupoCalcularFila(id, planillaGrupoModo, pf.f);
    if (r.omitir) { plan.omitidas[r.omitir] = (plan.omitidas[r.omitir] || 0) + 1; plan.nOmit++; return; }
    if (r.sinCambio) { plan.sinCambio++; return; }
    plan.filas.push({ id, r });
    plan.aplicables++;
    if (planillaTieneGuardado(id, planillaFecha)) plan.guardadas++;
    if (r.reemplazaPosteriores) plan.posteriores++;
  });
  return plan;
}

function grupoTextoOmitidas(plan) {
  const partes = Object.keys(plan.omitidas).map(m => `${plan.omitidas[m]} ${m}`);
  if (plan.sinCambio) partes.push(`${plan.sinCambio} ya tenían ese turno`);
  return partes.join(', ');
}

function grupoTextoResumen(plan) {
  const nOm = plan.nOmit + plan.sinCambio;
  let t = `Se registrará en ${plan.aplicables} fila${plan.aplicables === 1 ? '' : 's'} · ${plan.guardadas} con registro guardado · ${nOm} omitida${nOm === 1 ? '' : 's'}`;
  if (nOm) t += ` (${grupoTextoOmitidas(plan)})`;
  if (plan.modo === 'cambiar' && plan.posteriores) t += ` · ${plan.posteriores} fila(s) con tramos posteriores que se reemplazarán`;
  return t;
}

// ── Panel ─────────────────────────────────────────────────────────────

function renderPlanillaGrupoPanel() {
  const cont = document.getElementById('planilla-grupo-panel');
  planillaEtiquetaGrupo();
  if (!cont) return;
  if (!planillaGrupoAbierto || !idsSeleccionados().length) {
    cont.classList.add('tab-panel-hidden');
    cont.innerHTML = '';
    return;
  }
  cont.classList.remove('tab-panel-hidden');

  const turnos = turnosCache || [];
  if (!planillaGrupoForm.turno && turnos.length) {
    const turnoUno = turnos.find(t => String(t.id_turno) === '1');
    planillaGrupoForm.turno = String(turnoUno ? turnoUno.id_turno : turnos[0].id_turno);
  }
  const tipos = tiposEntradaCache || [];
  const op = t => `<option value="${escapeHtml(t.id_tipo_entrada)}"${String(planillaGrupoForm.tipo) === String(t.id_tipo_entrada) ? ' selected' : ''}>${escapeHtml(t.nombre)}</option>`;
  const tab = (m, txt) => `<button type="button" class="pl-grupo-tab${planillaGrupoModo === m ? ' activa' : ''}" onclick="planillaGrupoModoSet('${m}')">${txt}</button>`;
  let campos;
  if (planillaGrupoModo === 'turno') {
    campos = '<label class="pl-grupo-lbl">Turno:</label>'
      + turnoChecksHtml(turnos, planillaGrupoForm.turno, idT => `elegirTurnoGrupo('${idT}',this)`, '');
  } else {
    campos = '<label class="pl-grupo-lbl" for="planilla-grupo-tipo">Tipo:</label>'
      + `<select id="planilla-grupo-tipo" class="row-select" onchange="planillaGrupoCampo('tipo',this.value)">`
      + `<option value="">(sección titular)</option>`
      + `<optgroup label="Laboral">${tipos.filter(t => t.categoria_nombre === 'Laboral').map(op).join('')}</optgroup>`
      + `<optgroup label="No laboral">${tipos.filter(t => t.categoria_nombre === 'No laboral').map(op).join('')}</optgroup></select>`
      + '<label class="pl-grupo-lbl" for="planilla-grupo-desde">Desde:</label>'
      + `<input id="planilla-grupo-desde" data-g="desde" type="text" class="pl-grupo-hora" maxlength="5" autocomplete="off" placeholder="inicio del turno" value="${escapeHtml(planillaGrupoForm.desde || '')}"/>`
      + '<label class="pl-grupo-lbl" for="planilla-grupo-hasta">Hasta:</label>'
      + `<input id="planilla-grupo-hasta" data-g="hasta" type="text" class="pl-grupo-hora" maxlength="5" autocomplete="off" placeholder="${planillaGrupoModo === 'cambiar' ? 'fin del día (opcional)' : 'por defecto (opcional)'}" value="${escapeHtml(planillaGrupoForm.hasta || '')}"/>`;
  }
  cont.innerHTML = `<div class="pl-grupo-tabs">${tab('cambiar', 'Cambiar sección/tipo')}${tab('dia', 'Día completo con un tipo')}${tab('turno', 'Turno')}</div>`
    + `<div class="pl-grupo-campos">${campos}`
    + '<button id="pl-grupo-aplicar" type="button" class="btn btn-registrar" onclick="aplicarPlanillaGrupo()">Registrar</button></div>'
    + '<div id="pl-grupo-resumen" class="pl-grupo-resumen"></div>';
  planillaGrupoActualizarResumen();
}

// Actualiza SOLO el resumen y el boton Aplicar (no redibuja: no pierde foco).
function planillaGrupoActualizarResumen() {
  const res = document.getElementById('pl-grupo-resumen');
  const btn = document.getElementById('pl-grupo-aplicar');
  if (!res || !btn || !planillaGrupoAbierto) return;
  const plan = grupoPlan();
  const n = plan.aplicables;
  if (plan.error) {
    res.className = 'pl-grupo-resumen err';
    res.textContent = plan.error;
    btn.disabled = true;
    btn.textContent = 'Registrar';
    return;
  }
  res.className = 'pl-grupo-resumen';
  res.textContent = grupoTextoResumen(plan);
  if (plan.modo === 'dia' && plan.guardadas > 0) {
    const av = document.createElement('div');
    av.className = 'pl-grupo-aviso';
    av.style.marginTop = '4px';
    av.textContent = `⚠ Se reemplazarán ${plan.guardadas} fila${plan.guardadas === 1 ? '' : 's'} con datos guardados.`
      + (planillaGrupoConfirmar ? ' Tocá «Confirmar reemplazo» para seguir.' : '');
    res.appendChild(av);
  }
  btn.disabled = n === 0;
  btn.textContent = (planillaGrupoConfirmar && plan.modo === 'dia' && plan.guardadas > 0) ? 'Confirmar reemplazo' : `Registrar ${n} fila${n === 1 ? '' : 's'}`;
}

// Cambio de un campo del panel (tipo / desde / hasta).
function planillaGrupoCampo(k, valor) {
  planillaGrupoForm[k] = valor;
  planillaGrupoCambioContexto();
  planillaEtiquetaGrupo();
  planillaGrupoActualizarResumen();
}

// Elegir el Turno del modo C: excluyente y nunca vacio.
function elegirTurnoGrupo(id_turno, el) {
  if (!turnoCheckExcluyente(el)) return;
  planillaGrupoForm.turno = String(id_turno);
  planillaGrupoCambioContexto();
  planillaGrupoActualizarResumen();
}

// ── Deshacer ──────────────────────────────────────────────────────────

function grupoCopiaDraft(d) {
  return d ? { ...d, tramos: d.tramos.map(t => ({ ...t })) } : null;
}

function grupoTomarSnapshot(ids) {
  const fecha = planillaFecha;
  const items = ids.map(id => {
    const clave = claveDraft(id, fecha);
    return { clave, id: String(id), draft: grupoCopiaDraft(planillaDrafts[clave]), ausente: planillaAusentes.has(clave) };
  });
  return { fecha, claves: new Set(items.map(i => i.clave)), items };
}

function planillaGrupoDeshacer() {
  const u = planillaGrupoUndo;
  if (!u) return;
  planillaGrupoUndo = null;
  if (u.fecha !== planillaFecha) { planillaEtiquetaGrupo(); return; }
  u.items.forEach(it => {
    if (it.draft) planillaDrafts[it.clave] = grupoCopiaDraft(it.draft); else delete planillaDrafts[it.clave];
    if (it.ausente) planillaAusentes.add(it.clave); else planillaAusentes.delete(it.clave);
  });
  toast(`↶ Se deshizo el último cambio de grupo (${u.items.length} fila${u.items.length === 1 ? '' : 's'}).`);
  planillaGrupoCambioContexto();
  renderPlanilla();
}

// ── Aplicar ───────────────────────────────────────────────────────────

function aplicarPlanillaGrupo() {
  if (!idsSeleccionados().length) return;
  const plan = grupoPlan();
  if (plan.error) { toast('⚠ ' + plan.error); return; }
  if (!plan.aplicables) { toast('No hay filas a las que aplicar el cambio.'); return; }

  // Modo B: si se pisan filas con datos GUARDADOS, el primer click solo avisa.
  if (plan.modo === 'dia' && plan.guardadas > 0 && !planillaGrupoConfirmar) {
    planillaGrupoConfirmar = true;
    planillaGrupoActualizarResumen();
    return;
  }

  const fecha = planillaFecha;
  const snap = grupoTomarSnapshot(plan.filas.map(x => x.id));
  const f = grupoFormParseado().f;
  planillaGrupoAplicando = true;
  try {
    plan.filas.forEach(({ id, r }) => {
      if (r.turno) planillaAplicarTurnoFila(id, fecha, turnoPorId(f.turno));
      else planillaEditar(id, fecha, d => { d.id_turno = r.jornada.id_turno; d.tramos = r.jornada.tramos; d.propuesta = false; });
    });
  } finally {
    planillaGrupoAplicando = false;
  }
  registrarFilasYa(plan.filas.map(x => x.id));

  let msg = `✓ Registrado en ${plan.aplicables} fila${plan.aplicables === 1 ? '' : 's'} (${plan.guardadas} con registro guardado`;
  const nOm = plan.nOmit + plan.sinCambio;
  if (nOm) msg += `, ${nOm} omitida${nOm === 1 ? '' : 's'}: ${grupoTextoOmitidas(plan)}`;
  msg += '). Se envía solo en segundo plano.';
  if (plan.modo === 'cambiar' && plan.posteriores) msg += ` ${plan.posteriores} fila(s) tenían tramos posteriores que se reemplazaron.`;
  toast(msg);
  renderPlanilla();    // la seleccion se conserva y el panel sigue abierto
}

// ── Eliminar ──────────────────────────────────────────────────────────

// Filas seleccionadas con registro GUARDADO que hoy se ve (se vuelve
// borrado pendiente al eliminar).
function planillaEliminarGuardadas() {
  const fecha = planillaFecha;
  return idsSeleccionados().filter(id => planillaTieneGuardado(id, fecha) && jornadaEfectiva(id, fecha).tramos.length);
}

// Elimina el DIA COMPLETO de cada fila tildada. Guardada -> borrado
// pendiente (rosa; con Registrar se manda tramos:[]). Propuesta o
// borrador sin guardar -> se descarta y queda "ausente" (sin rosa).
function planillaEliminarSeleccion() {
  const ids = idsSeleccionados();
  if (!ids.length) return;
  const fecha = planillaFecha;
  const guardadas = planillaEliminarGuardadas();
  if (guardadas.length && !planillaEliminarConfirmar) {
    planillaEliminarConfirmar = true;
    planillaEtiquetaGrupo();
    return;
  }
  planillaEliminarFilas(ids);
}

// Nucleo del "eliminar registro del dia" (barra y menu contextual): sin confirmaciones.
function planillaEliminarFilas(ids) {
  const fecha = planillaFecha;
  const snap = grupoTomarSnapshot(ids);
  let pendientes = 0, descartadas = 0, sinCambio = 0;
  planillaGrupoAplicando = true;
  try {
    ids.forEach(id => {
      const ef = jornadaEfectiva(id, fecha);
      if (!ef.tramos.length) { sinCambio++; return; }
      if (planillaTieneGuardado(id, fecha)) pendientes++; else descartadas++;
      planillaEditar(id, fecha, d => { d.tramos = []; });
    });
  } finally {
    planillaGrupoAplicando = false;
  }
  registrarFilasYa(ids);
  const partes = [];
  if (pendientes) partes.push(`${pendientes} registro${pendientes === 1 ? '' : 's'} eliminado${pendientes === 1 ? '' : 's'} (se envía en segundo plano)`);
  if (descartadas) partes.push(`${descartadas} propuesta${descartadas === 1 ? '' : 's'}/borrador${descartadas === 1 ? '' : 'es'} descartado${descartadas === 1 ? '' : 's'}`);
  if (sinCambio) partes.push(`${sinCambio} ya sin registro`);
  toast('✓ Eliminar: ' + (partes.join(' · ') || 'nada que eliminar') + '.');
  renderPlanilla();
}


// ── Menu contextual de la fila (click derecho) ────────────────────────
// Reemplaza el menu del navegador en el cuerpo de la tabla. Todo opera
// sobre borradores (rosa): nada va al servidor hasta Registrar.
let planillaMenuEl = null;

function planillaMenuCerrar() {
  if (planillaMenuEl) { planillaMenuEl.remove(); planillaMenuEl = null; }
}

// items: { txt, fn, disabled, title } | { texto } (rotulo) | { sep:true }
function planillaMenuMostrar(x, y, items) {
  planillaMenuCerrar();
  const m = document.createElement('div');
  m.className = 'pl-menu';
  m.setAttribute('role', 'menu');
  items.forEach(it => {
    if (it.sep) { const s = document.createElement('div'); s.className = 'pl-menu-sep'; m.appendChild(s); return; }
    if (it.texto) { const t = document.createElement('div'); t.className = 'pl-menu-texto'; t.textContent = it.texto; m.appendChild(t); return; }
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'pl-menu-item';
    b.setAttribute('role', 'menuitem');
    b.textContent = it.txt;
    b.disabled = !!it.disabled;
    if (it.title) b.title = it.title;
    b.addEventListener('click', e => { e.stopPropagation(); planillaMenuCerrar(); it.fn(); });
    m.appendChild(b);
  });
  m.addEventListener('contextmenu', e => e.preventDefault());
  m.style.left = '0px'; m.style.top = '0px';
  document.body.appendChild(m);
  // Pegado al cursor pero dentro de la ventana.
  const W = window.innerWidth || 0, H = window.innerHeight || 0;
  const w = m.offsetWidth || 0, h = m.offsetHeight || 0;
  m.style.left = Math.max(4, Math.min(x, W - w - 4)) + 'px';
  m.style.top = Math.max(4, Math.min(y, H - h - 4)) + 'px';
  planillaMenuEl = m;
  const primero = m.querySelector('button:not(:disabled)');
  if (primero) primero.focus();
}

// Una sola vez (init): cierres globales y teclado del menu.
function iniciarMenuContextualPlanilla() {
  document.addEventListener('mousedown', e => { if (planillaMenuEl && !planillaMenuEl.contains(e.target)) planillaMenuCerrar(); }, true);
  document.addEventListener('keydown', e => {
    if (!planillaMenuEl) return;
    if (e.key === 'Escape') { e.preventDefault(); planillaMenuCerrar(); return; }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const bs = [...planillaMenuEl.querySelectorAll('button:not(:disabled)')];
      if (!bs.length) return;
      const i = bs.indexOf(document.activeElement);
      bs[(i + (e.key === 'ArrowDown' ? 1 : -1) + bs.length) % bs.length].focus();
    }
  }, true);
  document.addEventListener('scroll', () => planillaMenuCerrar(), true);
  window.addEventListener('blur', () => planillaMenuCerrar());
  window.addEventListener('resize', () => planillaMenuCerrar());
  const cont = document.getElementById('planilla-tabla');
  if (cont) cont.addEventListener('contextmenu', e => {
    const tr = e.target.closest && e.target.closest('tbody tr[data-p]');
    if (!tr) return;                       // encabezado / vacio: menu nativo
    e.preventDefault();
    const td = e.target.closest('td');
    const idx = td ? td.cellIndex : -1;
    let slot = idx >= 4 ? Math.floor((idx - 4) / 3) : -1;
    if (slot >= planillaNSlots) slot = -1;  // columna Horas
    planillaMenuFila(tr.dataset.p, slot, e.clientX, e.clientY);
  });
}

function planillaMenuFila(id, slot, x, y) {
  const fecha = planillaFecha;
  const p = personaPorId(id);
  if (!p) return;
  const ef = jornadaEfectiva(id, fecha);
  const base = ef.tramos.length ? null : grupoBaseFila(id, fecha);
  const puedeAgregar = ef.tramos.length > 0 || !!(base && base.tramos.length);
  const hayTramo = slot >= 0 && slot < ef.tramos.length;
  const items = [
    { texto: p.nombre },
    { txt: '＋ Agregar tramo', disabled: !puedeAgregar, title: puedeAgregar ? '' : 'Tildá un turno primero (esta persona no tiene sección titular)', fn: () => planillaAgregarTramoFila(id) },
    { txt: '✕ Eliminar este tramo', disabled: !hayTramo, title: hayTramo ? '' : 'Click derecho sobre un tramo con datos', fn: () => planillaEliminarTramoFila(id, slot, x, y) },
    { txt: '🗑 Eliminar registro del día', disabled: !ef.tramos.length, fn: () => planillaEliminarRegistroFila(id, x, y) },
    { txt: '⇄ Mover de sección desde…', fn: () => planillaMoverSeccionFila(id) }
  ];
  const gPend = jornadaGuardada(id, fecha);
  const nPend = gPend && gPend.pendientes ? gPend.pendientes.length : 0;
  if (nPend) {
    const cuales = nPend === 1 ? 'la marca' : 'las ' + nPend + ' marcas';
    items.splice(1, 0,
      { txt: `📲 Agregar ${cuales} de la tablet`, title: gPend.pendientes.map(m => nombreTipoEntrada(m.id_tipo_entrada) + ' ' + m.hora).join(' · '), fn: () => pendientesAgregar([id]) },
      { txt: `🗑 Descartar ${cuales} de la tablet`, fn: () => pendientesDescartar([id]) },
      { sep: true });
  }
  if (planillaDrafts[claveDraft(id, fecha)] && conflictoServidor[claveDraft(id, fecha)]) {
    items.splice(1, 0,
      { txt: conflictoServidor[claveDraft(id, fecha)].tramos.length ? '⬇ Usar lo guardado por el otro equipo' : '⬇ Descartar lo mío (el servidor no tiene registro)', fn: () => conflictoUsarServidor(id, fecha) },
      { txt: '⬆ Sobrescribir con lo mío', fn: () => conflictoSobrescribir(id, fecha) },
      { sep: true });
  }
  if (planillaGrupoUndo) { items.push({ sep: true }); items.push({ txt: '↶ Deshacer último cambio de grupo', fn: planillaGrupoDeshacer }); }
  planillaMenuMostrar(x, y, items);
}

// Dibuja de nuevo la tabla conservando el scroll.
function planillaRenderConservandoScroll() {
  const cont = document.getElementById('planilla-tabla');
  const t = cont ? cont.scrollTop : 0, l = cont ? cont.scrollLeft : 0;
  renderPlanilla();
  if (cont) { cont.scrollTop = t; cont.scrollLeft = l; }
}

// "＋ Agregar tramo": deja listo el proximo tramo vacio de la fila (crea la
// columna si hace falta) y enfoca su Tipo; al elegir el Tipo, el inicio por
// defecto es el fin ya resuelto del tramo anterior (regla de siempre).
// Fila sin jornada: antes se materializa la propuesta.
function planillaAgregarTramoFila(id) {
  const fecha = planillaFecha;
  let ef = jornadaEfectiva(id, fecha);
  if (!ef.tramos.length) {
    const base = grupoBaseFila(id, fecha);
    if (!base || !base.tramos.length) return;
    planillaEditar(id, fecha, d => { d.id_turno = base.id_turno; d.tramos = base.tramos; d.propuesta = true; });
    ef = jornadaEfectiva(id, fecha);
  }
  const sig = ef.tramos.length;
  if (planillaNSlots < sig + 1) planillaSlotsPref = sig + 1;
  planillaRenderConservandoScroll();
  const sel = document.querySelector(`#planilla-tabla select[data-p="${id}"][data-s="${sig}"][data-k="tipo"]`);
  if (sel) { sel.focus(); if (sel.scrollIntoView) sel.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }
}

// "✕ Eliminar este tramo": los siguientes se corren a la izquierda (orden
// contiguo), conservan sus uuid. El fin POR DEFECTO del anterior sigue solo
// al siguiente; un fin explicito queda como estaba. Si era el ULTIMO tramo
// que quedaba, equivale a eliminar el registro del dia.
function planillaEliminarTramoFila(id, i, x, y) {
  const fecha = planillaFecha;
  const ef = jornadaEfectiva(id, fecha);
  if (i < 0 || i >= ef.tramos.length) return;
  if (ef.tramos.length === 1) { planillaEliminarRegistroFila(id, x, y); return; }
  planillaEditar(id, fecha, d => { d.tramos.splice(i, 1); d.propuesta = false; });
  actualizarFilaPlanilla(id);
}

// "🗑 Eliminar registro del día" de UNA fila (misma semantica que el boton
// de la barra). Con datos guardados pide confirmar dentro del propio menu.
function planillaEliminarRegistroFila(id, x, y) {
  const fecha = planillaFecha;
  const guardado = planillaTieneGuardado(id, fecha) && jornadaEfectiva(id, fecha).tramos.length > 0;
  const hacer = () => planillaEliminarFilas([String(id)]);
  if (guardado) {
    planillaMenuMostrar(x, y, [{ texto: '¿Eliminar registro?' }, { txt: 'Sí', fn: hacer }, { txt: 'No', fn: () => {} }]);
  } else {
    hacer();
  }
}

// "⇄ Mover de sección desde…": solo esa fila, panel de grupo en modo A
// con el foco en Desde.
function planillaMoverSeccionFila(id) {
  planillaGrupoSeleccion.clear();
  planillaGrupoSeleccion.add(String(id));
  planillaGrupoCambioContexto();
  planillaGrupoAbierto = true;
  planillaGrupoModo = 'cambiar';
  planillaRenderConservandoScroll();
  const inp = document.getElementById('planilla-grupo-desde');
  if (inp) inp.focus();
}

// ── Sincronizacion real con el servidor (el "ping") ───────────────────
// UNICO lugar donde se le pide TODO al servidor, en PARALELO (cada pedido
// es una llamada aparte a Apps Script, ~2-4 s cada una; en paralelo el
// total es lo que tarde la mas lenta):
//   get_catalogos, get_personal_estado (sin filtro: toda la planta),
//   get_tipos_entrada, get_turnos y get_jornadas({desde,hasta}) de la
//   ventana (mes anterior + mes actual, UN solo pedido).
// Lo usan:
//  1) el arranque del programa, en silencio (silencioso:true) — pasa en
//     paralelo a lo que ya se mostro al instante con el cache local;
//  2) el boton ↻ (silencioso:false, con avisos), despues de guardar lo
//     pendiente si habia algo (ver manejarClickActualizar).
// Si cada pedido llega bien, reemplaza lo que habia en memoria y lo deja
// guardado en esta compu (guardarCacheLocal); si uno falla, se queda con
// lo que ya habia de ese dato, sin tocar los demas.
// Nunca toca los borradores (planillaDrafts): al terminar se redibuja la
// pestaña visible y renderPlanilla los vuelve a superponer.
// Un solo pedido a la vez: si ya hay uno en curso se reutiliza, salvo
// forzarNueva (se usa despues de guardar, para no quedarse con datos que
// se pidieron ANTES del guardado): espera el que este en curso y arranca
// otro.
let sincronizacionEnCurso = null;

function sincronizarTodoEnSegundoPlano(opts) {
  const forzarNueva = !!(opts && opts.forzarNueva);
  if (sincronizacionEnCurso && !forzarNueva) return sincronizacionEnCurso;
  const previa = sincronizacionEnCurso || Promise.resolve();
  const p = previa.catch(() => {}).then(() => _sincronizarTodo(opts));
  sincronizacionEnCurso = p;
  p.finally(() => { if (sincronizacionEnCurso === p) sincronizacionEnCurso = null; });
  return p;
}

async function _sincronizarTodo(opts) {
  const silencioso = !!(opts && opts.silencioso);
  if (!config || !config.secciones || !config.secciones.length) return false;
  if (!silencioso) toast('Actualizando datos…');

  const ventana = rangoVentana();
  const firmaCat0 = firmaCatalogos();
  // Lectura incremental (solo lo que cambio desde revConocida) salvo en el
  // arranque (completa) o si falta algo para mezclar.
  const usarDelta = !(opts && opts.completa) && soportaVersiones() && ventana.meses.every(m => jornadasPorMes[m]);
  const epoca0 = outboxEpoca;
  let jornadasRes = null;
  let primerError = null;
  const pedir = (action, payload, aplicar) =>
    apiGas(action, payload).then(aplicar).catch(err => { if (!primerError) primerError = err; });

  await Promise.all([
    apiGas('get_tablets', {}).then(r => aplicarTablets(r.tablets)).catch(() => {}),
    pedir('get_catalogos', {}, res => {
      catalogos = res;
      guardarCacheLocal(CATALOGOS_CACHE_KEY, catalogos);
    }),
    pedir('get_tipos_entrada', {}, res => {
      tiposEntradaCache = res.tipos_entrada || [];
      guardarCacheLocal(TIPOS_ENTRADA_CACHE_KEY, tiposEntradaCache);
    }),
    pedir('get_turnos', {}, res => {
      turnosCache = res.turnos || [];
      guardarCacheLocal(TURNOS_CACHE_KEY, turnosCache);
    }),
    // Sin "secciones": el backend devuelve TODO el personal activo.
    pedir('get_personal_estado', {}, res => {
      aplicarPersonalRecibido(res.personal, { sinRedibujar: true });
      guardarCacheLocal(PERSONAL_TODOS_CACHE_KEY, personal);
    }),
    pedir('get_jornadas', usarDelta ? { desde: ventana.desde, hasta: ventana.hasta, cambios_desde: revConocida } : { desde: ventana.desde, hasta: ventana.hasta }, res => { jornadasRes = res; })
  ]);

  // Jornadas: quedan los meses de la ventana (los recien llegados, o lo que
  // ya habia de ese mes si el pedido fallo). Los meses de afuera que se
  // hubieran pedido sueltos se sueltan: si se vuelve a esa fecha, se
  // piden de nuevo UNA vez (asi ↻ tambien los deja al dia).
  // Si mientras tanto se confirmo un envio, esta lectura puede ser mas vieja
  // que lo que ya se aplico: no se aplica y se repite despues.
  if (jornadasRes && (outboxEnVuelo || outboxEpoca !== epoca0)) { resyncPendiente = true; jornadasRes = null; }
  let aplicadoDelta = false;
  if (jornadasRes && usarDelta) {
    aplicadoDelta = aplicarDeltaJornadas(jornadasRes, ventana);
    if (!aplicadoDelta) {
      // Algo no cuadra (sin rev_actual, mes fuera de ventana...): ventana completa.
      try { jornadasRes = await apiGas('get_jornadas', { desde: ventana.desde, hasta: ventana.hasta }); }
      catch (err) { jornadasRes = null; if (!primerError) primerError = err; }
    }
  }
  if (jornadasRes && !aplicadoDelta) {
    jornadasPorMes = {};
    guardarJornadasEnMemoria(ventana.meses, jornadasRes.jornadas);
    turnoPrevioVentana = jornadasRes.turno_previo || {};
    turnoPrevioPorMes = {};
    revConocida = typeof jornadasRes.rev_actual === 'number' ? jornadasRes.rev_actual : null;   // null = servidor sin versiones
  }
  // Solo si algo cambio se graba y se repinta (un ↻ sin novedades no mueve nada).
  const huboCambios = !!jornadasRes && (!aplicadoDelta || ultimoDeltaClaves.length > 0);
  const cambioCatalogo = firmaCatalogos() !== firmaCat0;
  if (jornadasRes) {
    ultimaLecturaOk = new Date();
    mesesFrescos = new Set(ventana.meses);
    if (huboCambios) programarGuardadoJornadas();
  }
  if (huboCambios) {
    // Algun borrador pudo quedar igual a lo recien traido: ya no es "rosa".
    planillaPodarTodosLosDrafts();
    planillaGrupoUndoDescartar();   // lo guardado cambio: el deshacer ya no es fiable
  }
  actualizarBotonActualizarTodo();
  if (huboCambios || cambioCatalogo) redibujarPestanaVisible();

  if (!silencioso) toast(primerError ? '⚠ ' + mensajeErrorConexion(primerError) : '✓ Datos actualizados.');
  return !primerError;
}

function redibujarPestanaVisible() {
  if (!document.getElementById('panel-planilla').classList.contains('tab-panel-hidden')) {
    // Si el encargado esta escribiendo en la tabla, no se redibuja todo (perderia
    // el foco): se actualizan las filas una por una y la suya al salir de ella.
    const cont = document.getElementById('planilla-tabla');
    const act = document.activeElement;
    if (cont && act && act !== cont && cont.contains(act)) {
      personasVisibles().forEach(p => filasParchePendientes.add(String(p.id_persona)));
      aplicarParchesPendientes();
    } else {
      cargarPlanilla();
    }
  }
  // Gantt y tableros: con lo que ya hay en memoria (sin red), sin mover el scroll.
  repintarTableroVisible();
}

// ═══════════════════════════════════════════════════════════════════════
//  REGISTRO SEGURO: estado en disco + cola de envio (outbox) + versiones
// ═══════════════════════════════════════════════════════════════════════
// - Todo lo pendiente (borradores, ausentes, cola, errores, conflictos,
//   versiones conocidas, rev) se guarda en localStorage (ESTADO_KEY) con un
//   pequeño retraso y al cerrar/ocultar: cerrar el programa o un cuelgue no
//   pierden trabajo. Se restaura en init, ANTES de pintar.
// - "Registrar" arma lotes (max 25 jornadas, cada uno con su op_id), los
//   GUARDA en la cola y recien despues intenta mandarlos, de a UNO, en
//   orden. Hasta que el servidor confirma, las filas siguen rosadas.
// - Maquina de estados de un lote:
//     pendiente --enviar--> enviando
//     enviando --fallo de red/timeout/HTTP 5xx--> pendiente (mismo op_id, se reintenta solo)
//     enviando --ok:true (tambien duplicado)--> confirmado (se quita de la cola; las filas en
//                                                  "conflictos" quedan marcadas en conflicto)
//     enviando --ok:false (HTTP 200)--> error (pasa a outboxErrores; la cola sigue)
// - Servidor viejo (sin rev_actual / version): no se mandan version_base ni
//   op_id y todo se comporta como antes.

const ESTADO_KEY = 'alcos_planilla_estado_v1';
const LOTE_MAX = 25;

let versionConocida = {};      // 'fecha|id_persona' -> version (numero) que el servidor tiene de esa jornada
let revConocida = null;        // rev_actual de la ultima lectura (completa o delta) exitosa; null = servidor sin versiones
let conflictoServidor = {};    // 'fecha|id' -> jornada normalizada que tiene el servidor (otro equipo)
let errorFila = {};            // 'fecha|id' -> motivo (el servidor rechazo la fila: ok:false)
let outbox = [];               // lotes por enviar, FIFO: { id, op_id, creado, intentos, estado, filas:[...] }
let outboxErrores = [];        // lotes rechazados por el servidor (se arreglan las filas y se vuelve a registrar)
let outboxEnVuelo = false;
let outboxEpoca = 0;           // sube con cada lote confirmado (para no pisar memoria con una lectura vieja)
let resyncPendiente = false;
let redOk = true;              // false tras un fallo de red hasta el proximo exito
let estadoTimer = null;
let estadoPersistenciaIniciada = false;

function soportaVersiones() { return revConocida !== null && revConocida !== undefined; }

function nuevoOpId() { return 'op_' + nuevoUuid().replace(/^tr_/, ''); }

// ── Persistencia ──────────────────────────────────────────────────────

function estadoSnapshot() {
  const hoy = new Date(fechaHoyLaPaz() + 'T12:00:00');
  hoy.setDate(hoy.getDate() - 100);
  const corte = hoy.getFullYear() + '-' + String(hoy.getMonth() + 1).padStart(2, '0') + '-' + String(hoy.getDate()).padStart(2, '0');
  return {
    v: 1,
    drafts: planillaDrafts,
    ausentes: [...planillaAusentes].filter(k => String(k).slice(0, 10) >= corte),
    outbox,
    errores: outboxErrores,
    versiones: versionConocida,
    rev: revConocida,
    conflictos: conflictoServidor,
    errorFila
  };
}

function estadoPersistirYa() {
  if (estadoTimer) { clearTimeout(estadoTimer); estadoTimer = null; }
  if (pestanaPausada) return;   // otra pestaña es la activa: esta no escribe nada
  try { guardarTextoLocal(ESTADO_KEY, JSON.stringify(estadoSnapshot())); } catch (e) { /* se sigue en memoria */ }
}

// Cambios seguidos (escribir una hora) se juntan 120 ms y se graban: en el
// navegador al instante y en el disco por detras, sin frenar la pantalla.
function estadoPersistir() {
  if (estadoTimer) return;
  estadoTimer = setTimeout(estadoPersistirYa, 120);
}

function estadoRestaurar() {
  const e = leerCacheLocal(ESTADO_KEY);
  if (!e || e.v !== 1) return;
  const obj = x => (x && typeof x === 'object' && !Array.isArray(x)) ? x : {};
  planillaDrafts = {};
  Object.keys(obj(e.drafts)).forEach(k => {
    const d = e.drafts[k];
    if (d && Array.isArray(d.tramos)) planillaDrafts[k] = d;
  });
  planillaAusentes = new Set(Array.isArray(e.ausentes) ? e.ausentes : []);
  const lotes = a => (Array.isArray(a) ? a : []).filter(l => l && Array.isArray(l.filas)).map(l => ({ ...l, estado: l.estado === 'error' ? 'error' : 'pendiente' }));
  outbox = lotes(e.outbox);
  outboxErrores = lotes(e.errores);
  versionConocida = obj(e.versiones);
  revConocida = typeof e.rev === 'number' ? e.rev : null;
  conflictoServidor = obj(e.conflictos);
  errorFila = obj(e.errorFila);
}

// ── Versiones ─────────────────────────────────────────────────────────

function claveJ(j) { return claveDraft(j.id_persona, j.fecha); }

function registrarVersion(j) {
  if (j && j.version != null && isFinite(j.version)) versionConocida[claveJ(j)] = Number(j.version);
}

// Version que se manda como version_base para una jornada nueva en cola /
// borrador: la que conoce el servidor, o 0 (= nueva). null = el servidor
// no maneja versiones (no se manda nada).
function versionBaseActual(id, fecha) {
  if (!soportaVersiones()) return null;
  const v = versionConocida[claveDraft(id, fecha)];
  return v != null ? v : 0;
}

// ── Validaciones de una jornada (advertencias; los errores estan en errorJornada) ──
function advertenciasJornada(j) {
  if (!j || !j.tramos || !j.tramos.length) return '';
  const calc = calcularMinutosJornada(j, turnosCache || [], tiposEntradaCache || []);
  if (calc.tramos.some(r => r.minutos_normales === null)) return '';
  const w = [];
  for (let i = 0; i + 1 < j.tramos.length; i++) {
    const fin = hhmmAMin(hhmm(j.tramos[i].hora_fin));
    const sig = hhmmAMin(hhmm(j.tramos[i + 1].hora_inicio));
    if (fin != null && sig != null && fin < sig) w.push(`hueco entre el tramo ${i + 1} y el ${i + 2} (${hhmm(j.tramos[i].hora_fin)}–${hhmm(j.tramos[i + 1].hora_inicio)})`);
  }
  const inis = calc.tramos.map(r => hhmmAMin(r.hora_inicio)).filter(x => x != null);
  const fins = calc.tramos.map(r => hhmmAMin(r.hora_fin)).filter(x => x != null);
  if (inis.length && fins.length && Math.max(...fins) - Math.min(...inis) > 12 * 60) w.push('la jornada dura más de 12 h');
  const turno = turnoPorId(j.id_turno);
  const tI = turno ? hhmmAMin(hhmm(turno.hora_inicio)) : null, tF = turno ? hhmmAMin(hhmm(turno.hora_fin)) : null;
  if (tI != null && tF != null) {
    const toca = calc.tramos.some(r => { const a = hhmmAMin(r.hora_inicio), b = hhmmAMin(r.hora_fin); return a != null && b != null && a < tF && b > tI; });
    if (!toca) w.push('ningún tramo coincide con el horario del turno');
    // Ultimo tramo del dia, Laboral, sin fin explicito y que empieza en/despues
    // del fin del turno (o termina despues): el fin por defecto contaria solo
    // hasta el fin del turno siguiente (p.ej. 22:00).
    const n = j.tramos.length - 1, ult = calc.tramos[n];
    if (ult && ult.categoria === 'Laboral' && !hhmm(j.tramos[n].hora_fin)) {
      const a = hhmmAMin(ult.hora_inicio), b = hhmmAMin(ult.hora_fin);
      if ((a != null && a >= tF) || (b != null && b > tF)) w.push('hora extra sin salida marcada');
    }
  }
  return w.join(' · ');
}

// ── Resumen de lo que tiene el servidor (para el titulo de una fila en conflicto) ──
function conflictoTexto(sj) {
  if (!sj || !sj.tramos || !sj.tramos.length) return 'el otro equipo dejó este día sin registro.';
  const calc = calcularMinutosJornada(sj, turnosCache || [], tiposEntradaCache || []);
  const t = turnoPorId(sj.id_turno);
  return 'el otro equipo guardó' + (t ? ' (' + turnoEtiquetaCorta(t) + ')' : '') + ': '
    + calc.tramos.map(r => `${r.tipo_nombre || 'Tipo ' + r.id_tipo_entrada} ${r.hora_inicio}–${r.hora_fin || '?'}`).join('; ') + '.';
}

// ── Cola ──────────────────────────────────────────────────────────────

function ultimaFilaEnCola(clave) {
  for (let i = outbox.length - 1; i >= 0; i--) {
    for (let k = outbox[i].filas.length - 1; k >= 0; k--) if (outbox[i].filas[k].clave === clave) return outbox[i].filas[k];
  }
  return null;
}

function colaFilasPendientes() { return outbox.reduce((n, l) => n + l.filas.length, 0); }
function colaFilasConError() { return outboxErrores.reduce((n, l) => n + l.filas.length, 0); }

// Arma lotes con los borradores listos y los GUARDA en la cola (no manda
// nada). opts: { propuestas:bool, solo:Set de claves }. Devuelve conteos.
function planillaEncolarPendientes(opts) {
  opts = opts || {};
  const turnos = turnosCache || [];
  if (opts.propuestas) {
    const fechaProp = planillaFecha;
    autoguardadoSuspendido = true;
    try { propuestasFechaActual().forEach(p => planillaEditar(p.id_persona, fechaProp, () => {})); }
    finally { autoguardadoSuspendido = false; }
  }
  const res = { filas: 0, invalidas: 0, conflictos: 0, yaEnCola: 0, advertencias: 0 };
  const filas = [];
  Object.keys(planillaDrafts).forEach(clave => {
    if (opts.solo && !opts.solo.has(clave)) return;
    const d = planillaDrafts[clave];
    d.tramos.forEach(t => { if (!t.uuid) t.uuid = nuevoUuid(); });   // red de seguridad: nunca mandar un tramo sin uuid
    if (conflictoServidor[clave]) { res.conflictos++; return; }
    if (errorJornada(d)) { res.invalidas++; return; }
    const firma = firmaCola(d);
    const previa = ultimaFilaEnCola(clave);
    if (previa && previa.firma === firma) { res.yaEnCola++; return; }
    if (advertenciasJornada(d)) res.advertencias++;
    const g = jornadaGuardada(d.id_persona, d.fecha);
    // Con tramos:[] el servidor igual pide id_turno: se manda el que tenia
    // guardado (o el primero del catalogo).
    const id_turno = d.tramos.length ? d.id_turno : (g && g.id_turno ? g.id_turno : (turnos[0] ? String(turnos[0].id_turno) : ''));
    let vb = null;
    if (soportaVersiones()) vb = previa ? 'cadena' : (d.version_base != null ? d.version_base : versionBaseActual(d.id_persona, d.fecha));
    filas.push({
      clave, firma, id_persona: d.id_persona, fecha: d.fecha, version_base: vb,
      payload: Object.assign({
        id_persona: d.id_persona, fecha: d.fecha, id_turno, propuesta: d.propuesta === true,
        tramos: d.tramos.map(t => ({ uuid: t.uuid, id_tipo_entrada: t.id_tipo_entrada, hora_inicio: t.hora_inicio, hora_fin: t.hora_fin || '', id_tramo: t.id_tramo || '' }))
      }, Array.isArray(d.descartar) && d.descartar.length ? { descartar: d.descartar.slice() } : {})
    });
  });
  for (let i = 0; i < filas.length; i += LOTE_MAX) {
    outbox.push({ id: nuevoOpId(), op_id: nuevoOpId(), creado: Date.now(), intentos: 0, estado: 'pendiente', filas: filas.slice(i, i + LOTE_MAX) });
  }
  res.filas = filas.length;
  estadoPersistirYa();
  actualizarBotonActualizarTodo();
  return res;
}

// Un envio HTTP: { red:true } si no hay forma de saber si llego (sin red,
// timeout, el servidor local respondio 5xx / algo que no es JSON: se
// reintenta con el MISMO op_id) | { data } con la respuesta del servidor.
async function apiGasCrudo(action, payload) {
  let res;
  try {
    res = await fetch(`/api/gas/${action}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  } catch (e) { redOk = false; return { red: true, err: e }; }
  const status = typeof res.status === 'number' ? res.status : 200;
  let data = null;
  try { data = await res.json(); } catch (e) { data = null; }
  if (status < 200 || status >= 300 || !data) { redOk = false; return { red: true, status }; }
  redOk = true;
  return { data };
}

function limpiarPrefijoError(msg) { return String(msg || 'Error desconocido del servidor').replace(/^(Error:\s*)+/, ''); }

// Manda UN lote. Devuelve { tipo:'red' } | { tipo:'ok' } | { tipo:'error', msg } | { tipo:'vacio' }.
async function outboxEnviarLote(lote) {
  const soporta = soportaVersiones();
  const enviar = [];
  lote.filas.forEach(f => {
    let vb = f.version_base;
    if (vb === 'cadena') {
      if (conflictoServidor[f.clave]) return;   // el lote anterior de esta fila dio conflicto: no se pisa
      vb = versionConocida[f.clave];
      if (vb == null) vb = versionBaseActual(f.id_persona, f.fecha);
    }
    enviar.push({ f, vb });
  });
  lote.filas = enviar.map(x => x.f);
  if (!lote.filas.length) return { tipo: 'vacio' };
  const body = {
    id_encargado: config.id_encargado,
    jornadas: enviar.map(({ f, vb }) => (soporta && vb != null) ? { ...f.payload, version_base: vb } : { ...f.payload })
  };
  if (soporta) body.op_id = lote.op_id;
  const r = await apiGasCrudo('guardar_jornadas', body);
  if (r.red) return { tipo: 'red' };
  const data = r.data;
  if (!data.ok) {
    // Justo despues de un deploy el servidor puede contestar "Accion desconocida"
    // (instancia vieja): no es un error de validacion, se reintenta con el mismo op_id.
    if (/acci[oó]n desconocida/i.test(String(data.error || ''))) return { tipo: 'red' };
    return { tipo: 'error', msg: limpiarPrefijoError(data.error) };
  }
  outboxAplicarRespuesta(lote, data);
  return { tipo: 'ok' };
}

// Aplica una respuesta ok:true (incluye duplicado:true).
function outboxAplicarRespuesta(lote, data) {
  const eco = {};
  (data.jornadas || []).forEach(raw => { const j = normalizarJornada(raw); eco[claveJ(j)] = j; });
  const conf = {};
  (data.conflictos || []).forEach(c => { conf[claveDraft(c.id_persona, String(c.fecha).slice(0, 10))] = c; });
  const dup = !!data.duplicado;
  let nOk = 0, nConf = 0, nReempl = 0;
  lote.filas.forEach(f => {
    const c = conf[f.clave], e = eco[f.clave];
    let srv = null, esConf = false;
    if (c) {
      esConf = true;
      srv = normalizarJornada({ ...(c.jornada || {}), id_persona: c.id_persona, fecha: c.fecha, tramos: (c.jornada && c.jornada.tramos) || [] });
      if (c.version_actual != null) srv.version = Number(c.version_actual);
    } else if (dup && e && firmaJornada(e) !== f.firma) {
      // La operacion ya estaba aplicada antes, pero lo que hay ahora en el
      // servidor no es lo mio (otro equipo edito despues, o aquella vez fue
      // un conflicto): no se da por guardado.
      esConf = true; srv = e;
    }
    if (esConf) {
      const actP = planillaDrafts[f.clave];
      if (actP && actP.propuesta === true && f.payload.propuesta === true) {
        // Propuesta automatica sin tocar contra datos reales (tablet u otro equipo):
        // ganan los reales sin preguntar (la propuesta era solo una sugerencia).
        delete planillaDrafts[f.clave]; delete cambioRemoto[f.clave]; delete errorFila[f.clave];
        registrarVersion(srv);
        memoriaAplicarJornada(f.fecha, f.id_persona, jornadaConDatos(srv) ? srv : null);
        nReempl++;
        return;
      }
      conflictoServidor[f.clave] = srv;
      delete cambioRemoto[f.clave];
      registrarVersion(srv);
      nConf++;
      return;
    }
    nOk++;
    if (e) registrarVersion(e);
    memoriaAplicarJornada(f.fecha, f.id_persona, jornadaConDatos(e) ? e : null);
    if (!f.payload.tramos.length) planillaAusentes.add(f.clave);
    delete errorFila[f.clave];
    delete cambioRemoto[f.clave];
    const act = planillaDrafts[f.clave];
    if (act && firmaCola(act) === f.firma) delete planillaDrafts[f.clave];
    else if (act && e && e.version != null) act.version_base = e.version;   // editada mientras se enviaba: sigue pendiente, ya sobre lo que guardamos
  });
  outboxEpoca++;
  outboxResumen.ok += nOk;
  outboxResumen.conflictos += nConf;
  outboxResumen.reemplazadas = (outboxResumen.reemplazadas || 0) + nReempl;
  programarGuardadoJornadas();
}

let outboxResumen = { ok: 0, conflictos: 0, errores: 0, red: false };

// Vacia la cola en orden, uno por uno. Seguro para llamarlo muchas veces.
async function outboxProcesar() {
  if (outboxEnVuelo || pestanaPausada) return outboxResumen;
  outboxResumen = { ok: 0, conflictos: 0, errores: 0, red: false, reemplazadas: 0 };
  if (!outbox.length) { actualizarIndicadorCola(); return outboxResumen; }
  outboxEnVuelo = true;
  actualizarIndicadorCola();
  try {
    if (sincronizacionEnCurso) { try { await sincronizacionEnCurso; } catch (e) { /* se sigue igual */ } }
    while (outbox.length) {
      const lote = outbox[0];
      lote.estado = 'enviando';
      lote.intentos = (lote.intentos || 0) + 1;
      actualizarIndicadorCola();
      let r;
      try { r = await outboxEnviarLote(lote); } catch (e) { r = { tipo: 'red' }; redOk = false; }
      if (r.tipo === 'red') { lote.estado = 'pendiente'; outboxResumen.red = true; break; }
      lote.filas.forEach(f => { if (f.fecha === planillaFecha) filasParchePendientes.add(String(f.id_persona)); });
      outbox.shift();
      if (r.tipo === 'error') {
        lote.estado = 'error'; lote.error = r.msg;
        lote.filas.forEach(f => { errorFila[f.clave] = r.msg; });
        outboxErrores.push(lote);
        outboxResumen.errores += lote.filas.length;
      }
      estadoPersistirYa();
    }
  } finally {
    outboxEnVuelo = false;
    estadoPersistirYa();
    planillaPodarTodosLosDrafts();
    actualizarBotonActualizarTodo();
    actualizarIndicadorCola();
    aplicarParchesPendientes();
    if (resyncPendiente && !outbox.length) { resyncPendiente = false; sincronizarTodoEnSegundoPlano({ silencioso: true }); }
  }
  return outboxResumen;
}

function outboxReintentarAhora() {
  redOk = true;
  const p = outboxProcesar();
  actualizarIndicadorCola();
  return p;
}

function outboxDescartarError(idLote) {
  const l = outboxErrores.find(x => x.id === idLote);
  outboxErrores = outboxErrores.filter(x => x.id !== idLote);
  if (l) l.filas.forEach(f => { delete errorFila[f.clave]; });
  estadoPersistirYa();
  actualizarIndicadorCola();
  if (!document.getElementById('panel-planilla').classList.contains('tab-panel-hidden')) renderPlanilla();
}

// ── Conflictos ────────────────────────────────────────────────────────

// Claves en conflicto cuyo borrador sigue existiendo (si el borrador ya no
// esta, el conflicto no significa nada).
function conflictosActivos() {
  return Object.keys(conflictoServidor).filter(k => planillaDrafts[k]);
}

function sufijoCola() {
  const c = colaFilasPendientes();
  return c ? ` · ${c} en cola` : '';
}

// Marcas de la celda Nombre (tamaño fijo, sin tocar el alto de la fila).
// Boton 📊 de cada fila: abre el Gantt de esa persona (fecha de hoy).
function botonGanttFila(id) {
  return `<button type="button" class="pl-gantt-btn" tabindex="-1" title="Ver Gantt de esta persona" onmousedown="event.stopPropagation()" onclick="event.stopPropagation();abrirGanttDesdeRegistro('${escapeHtml(String(id))}')">📊</button>`;
}

function planillaFlagsHtml(vm) {
  let h = '';
  if (vm.pendTablet) h += '<span class="pl-flag pl-flag-tabpend">📲</span>';
  if (vm.conflicto) h += '<span class="pl-flag pl-flag-conf">⚠</span>';
  else if (vm.remoto) h += '<span class="pl-flag pl-flag-remoto">⚠</span>';
  else if (vm.error) h += '<span class="pl-flag pl-flag-err">✖</span>';
  else if (vm.warn) h += '<span class="pl-flag pl-flag-warn">!</span>';
  if (vm.enCola) h += '<span class="pl-flag pl-flag-cola">⏳</span>';
  return h;
}

function conflictoUsarServidor(id, fecha) {
  const key = claveDraft(id, fecha);
  const sj = conflictoServidor[key];
  if (!sj) return;
  delete planillaDrafts[key];
  delete conflictoServidor[key];
  delete errorFila[key];
  delete cambioRemoto[key];
  registrarVersion(sj);
  if (jornadaConDatos(sj)) { memoriaAplicarJornada(fecha, id, sj); planillaAusentes.delete(key); }
  else { memoriaAplicarJornada(fecha, id, null); planillaAusentes.add(key); }
  programarGuardadoJornadas();
  outbox.forEach(l => { l.filas = l.filas.filter(f => f.clave !== key); });
  outbox = outbox.filter(l => l.filas.length);
  estadoPersistirYa();
  actualizarBotonActualizarTodo();
  actualizarIndicadorCola();
  planillaRenderConservandoScroll();
}

function conflictoSobrescribir(id, fecha) {
  const key = claveDraft(id, fecha);
  const sj = conflictoServidor[key];
  const d = planillaDrafts[key];
  if (!sj) return;
  delete conflictoServidor[key];
  if (!d) { estadoPersistirYa(); planillaRenderConservandoScroll(); return; }
  const v = sj.version != null ? sj.version : versionConocida[key];
  if (v != null) { d.version_base = Number(v); versionConocida[key] = Number(v); }
  planillaEncolarPendientes({ propuestas: false, solo: new Set([key]) });
  planillaRenderConservandoScroll();
  outboxProcesar();
}

// ── Indicador de conexion / cola ──────────────────────────────────────

function estadoConexionTexto() {
  const nErr = colaFilasConError(), nConf = conflictosActivos().length, nCola = colaFilasPendientes();
  const sinRed = (typeof navigator !== 'undefined' && navigator.onLine === false) || !redOk;
  if (nErr) return { cls: 'err', txt: `🔴 ${nErr} con error` };
  if (nConf) return { cls: 'conf', txt: `⚠ ${nConf} en conflicto` };
  if (sinRed) return { cls: 'off', txt: `🟠 Sin conexión${nCola ? ' · ' + nCola + ' pendiente' + (nCola === 1 ? '' : 's') : ''}` };
  if (outboxEnVuelo) return { cls: 'env', txt: '🔄 Enviando…' };
  if (nCola) return { cls: 'off', txt: `🟠 ${nCola} pendiente${nCola === 1 ? '' : 's'} de envío` };
  return { cls: 'ok', txt: '🟢 En línea' };
}

function actualizarIndicadorCola() {
  const b = document.getElementById('planilla-cola');
  if (!b) return;
  const e = estadoConexionTexto();
  b.textContent = e.txt;
  b.className = 'pl-cola pl-cola-' + e.cls;
  b.title = 'Estado de la conexión y de la cola de envío · ' + actualizadoTxt() + '. Tocá para ver el detalle.';
  const pop = document.getElementById('planilla-cola-pop');
  if (pop && !pop.hidden) renderPopCola();
  actualizarBadgeTablets();
  actualizarBannerOffline();
}

function renderPopCola() {
  const pop = document.getElementById('planilla-cola-pop');
  if (!pop) return;
  const fechas = l => [...new Set(l.filas.map(f => f.fecha))].sort().join(', ');
  const fila = (l, esErr) => `<div class="pl-cola-item${esErr ? ' err' : ''}"><div><b>${escapeHtml(fechas(l))}</b> · ${l.filas.length} fila${l.filas.length === 1 ? '' : 's'} · `
    + (esErr ? 'Error: ' + escapeHtml(l.error || '') : (l.estado === 'enviando' ? 'Enviando…' : 'Pendiente de envío' + (l.intentos ? ` (intentos: ${l.intentos})` : '')))
    + '</div>' + (esErr ? `<button type="button" class="btn-sm" onclick="outboxDescartarError('${escapeHtml(l.id)}')">Descartar</button>` : '') + '</div>';
  const nConf = conflictosActivos().length;
  pop.innerHTML = '<div class="pl-cola-tit">Cola de envío <span class="pl-cola-act">' + escapeHtml(actualizadoTxt()) + '</span></div>'
    + (outbox.length || outboxErrores.length ? outbox.map(l => fila(l, false)).join('') + outboxErrores.map(l => fila(l, true)).join('') : '<div class="pl-cola-vacio">No hay nada pendiente de envío.</div>')
    + (nConf ? `<div class="pl-cola-item conf">${nConf} fila${nConf === 1 ? '' : 's'} en conflicto: click derecho sobre la fila para resolver.</div>` : '')
    + '<div class="pl-cola-pie"><button type="button" class="btn btn-outline" onclick="outboxReintentarAhora()">Reintentar ahora</button></div>';
}

function togglePopCola() {
  const pop = document.getElementById('planilla-cola-pop');
  if (!pop) return;
  pop.hidden = !pop.hidden;
  if (!pop.hidden) renderPopCola();
}

// Una sola vez (init): persistencia, reintentos automaticos y atajos.
function iniciarRegistroSeguro() {
  if (estadoPersistenciaIniciada) return;
  estadoPersistenciaIniciada = true;
  window.addEventListener('beforeunload', estadoPersistirYa);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') estadoPersistirYa(); });
  // Al cerrar la pestaña se avisa al programa local (asi no confunde una pestaña en
  // segundo plano, que el navegador frena, con una pestaña cerrada).
  window.addEventListener('pagehide', () => {
    estadoPersistirYa();
    if (!pestanaPausada) { try { navigator.sendBeacon('/api/cerrando'); } catch (e) { /* nada */ } }
  });
  window.addEventListener('online', () => { redOk = true; actualizarIndicadorCola(); iniciarTimersFondo(); outboxProcesar().then(() => deltaAutomatico()); });
  window.addEventListener('offline', () => { redOk = false; pararTimersFondo(); actualizarIndicadorCola(); });
  if (!(typeof navigator !== 'undefined' && navigator.onLine === false)) iniciarTimersFondo();
  setInterval(() => {
    if (outbox.length && !outboxEnVuelo && !pestanaPausada && !(typeof navigator !== 'undefined' && navigator.onLine === false)) outboxProcesar();
  }, 10000);
  document.addEventListener('click', e => {
    const pop = document.getElementById('planilla-cola-pop');
    if (pop && !pop.hidden && !pop.contains(e.target) && e.target.id !== 'planilla-cola') pop.hidden = true;
    const popT = document.getElementById('planilla-tablets-pop');
    if (popT && !popT.hidden && !popT.contains(e.target) && e.target.id !== 'planilla-tablets') popT.hidden = true;
  });
  // Atajos: Ctrl+S = Registrar (aun con el foco en un campo); Ctrl+Z =
  // deshacer el ultimo cambio de grupo (solo si el foco NO esta en un campo de texto).
  document.addEventListener('keydown', e => {
    const panel = document.getElementById('panel-planilla');
    if (!panel || panel.classList.contains('tab-panel-hidden')) return;
    const k = String(e.key || '').toLowerCase();
    if ((e.ctrlKey || e.metaKey) && k === 's') { e.preventDefault(); manejarClickActualizar(); return; }
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && k === 'z') {
      const a = document.activeElement;
      const enTexto = a && (a.tagName === 'TEXTAREA' || (a.tagName === 'INPUT' && !['checkbox', 'radio', 'button'].includes(a.type)));
      if (enTexto) return;
      if (planillaGrupoUndo) { e.preventDefault(); planillaGrupoDeshacer(); }
    }
  });
}

// Enter en Inicio / Fin / Tipo: confirma y pasa a la misma columna de la
// fila visible siguiente (Shift+Enter: la anterior).
function planillaEnterSiguiente(t, atras) {
  const id = t.dataset.p, s = t.dataset.s, k = t.dataset.k;
  if (k === 'ini' || k === 'fin') planillaCambioTramo(t);
  let tr = document.querySelector(`#planilla-tabla tr[data-p="${id}"]`);
  while (tr && (tr = atras ? tr.previousElementSibling : tr.nextElementSibling)) {
    const c = tr.querySelector(`[data-s="${s}"][data-k="${k}"]`);
    if (c && !c.disabled) { c.focus(); if (c.select) c.select(); return; }
  }
}

// ── Lectura incremental (delta) ───────────────────────────────────────
// Mezcla en memoria lo que cambio desde revConocida. false = algo no
// cuadra (se pide la ventana completa).
function aplicarDeltaJornadas(res, ventana, opts) {
  if (typeof res.rev_actual !== 'number' || typeof revConocida !== 'number' || res.rev_actual < revConocida) return false;
  if (!Array.isArray(res.jornadas)) return false;
  const normal = [];
  for (const raw of res.jornadas) {
    if (!raw || raw.id_persona == null || !raw.fecha) return false;
    const j = normalizarJornada(raw);
    if (!ventana.meses.includes(mesDeFecha(j.fecha))) return false;
    normal.push(j);
  }
  const conservar = !!(opts && opts.conservarOtrosMeses);
  if (!conservar) Object.keys(jornadasPorMes).forEach(m => { if (!ventana.meses.includes(m)) delete jornadasPorMes[m]; });
  ultimoDeltaClaves = [];
  const firmaPend = x => ((x && x.pendientes) || []).map(p => p.id_marca + '@' + p.hora).join(',');
  normal.forEach(j => {
    const m = mesDeFecha(j.fecha);
    const k = claveJ(j);
    // El servidor repite (1 min de margen) lo que ya llego: si es identico a lo que esta en
    // esta PC no cuenta como cambio (ni se graba ni se repinta nada).
    const previa = jornadaGuardada(j.id_persona, j.fecha);
    const igual = previa
      ? previa.version === j.version && firmaJornada(previa) === firmaJornada(j) && firmaPend(previa) === firmaPend(j)
      : !jornadaConDatos(j);
    if (!igual) ultimoDeltaClaves.push(k);
    // Cambio de otro equipo/tablet sobre una fila que tengo en borrador: aviso previo
    // (solo si es una version MAS NUEVA que aquella sobre la que edite; lo mio que vuelve no cuenta).
    const dr = planillaDrafts[k];
    if (dr && j.version != null && (dr.version_base == null || j.version > dr.version_base)) cambioRemoto[k] = true;
    jornadasPorMes[m] = (jornadasPorMes[m] || []).filter(x => !(x.fecha === j.fecha && x.id_persona === j.id_persona));
    registrarVersion(j);
    if (jornadaConDatos(j)) jornadasPorMes[m].push(j);
  });
  reconstruirIndiceJornadas();
  revConocida = res.rev_actual;
  if (res.turno_previo) turnoPrevioVentana = res.turno_previo;
  if (!conservar) turnoPrevioPorMes = {};
  return true;
}

// ── Botones globales ──────────────────────────────────────────────────

// Boton global (siempre visible, al lado de las pestañas). Arma los lotes
// con las filas rosadas, los guarda en la cola y la vacia (primero lo que
// ya estaba en cola). Sin conexion NO bloquea nada: queda en cola y se
// reintenta solo. Si todo se confirmo, resincroniza.
// Registra YA las filas indicadas (fecha en pantalla): las pone en la cola y
// manda por detras. Lo usan Registrar en grupo y Eliminar (un solo click).
function registrarFilasYa(ids) {
  const claves = new Set(ids.map(id => claveDraft(id, planillaFecha)).filter(k => planillaDrafts[k]));
  planillaGrupoUndo = null;   // ya registrado: no hay "deshacer"; se corrige editando y registrando
  planillaGrupoCambioContexto();
  if (claves.size) planillaEncolarPendientes({ propuestas: false, solo: claves });
  enviarColaEnSegundoPlano();
}

// INSTANTANEO: solo guarda en la cola (en esta PC) y responde al momento.
// El envio va siempre por detras (enviarColaEnSegundoPlano); el boton nunca
// se deshabilita ni espera. Si otro equipo cambio el mismo dia, el envio lo
// detecta y la fila queda en conflicto (⚠), nunca se pisa.
function manejarClickActualizar() {
  const hayAlgo = Object.keys(planillaDrafts).length || propuestasFechaActual().length;
  if (!hayAlgo) { refrescarSinGuardar(); return; }   // boton en modo ↻
  const enc = planillaEncolarPendientes({ propuestas: true });
  const partes = [];
  if (enc.filas) partes.push(`✓ ${enc.filas} fila${enc.filas === 1 ? '' : 's'} registrada${enc.filas === 1 ? '' : 's'} (se envían solas en segundo plano)`);
  if (enc.yaEnCola) partes.push(`${enc.yaEnCola} ya estaba${enc.yaEnCola === 1 ? '' : 'n'} en cola`);
  if (enc.invalidas) partes.push(`${enc.invalidas} con datos incompletos o errores (en rojo)`);
  if (enc.conflictos) partes.push(`${enc.conflictos} omitida${enc.conflictos === 1 ? '' : 's'} por conflicto sin resolver`);
  if (enc.advertencias) partes.push(`${enc.advertencias} con advertencias`);
  if (partes.length) toast(partes.join(' · '));
  if (!document.getElementById('panel-planilla').classList.contains('tab-panel-hidden')) planillaRenderConservandoScroll();
  enviarColaEnSegundoPlano();
}

// Vacia la cola por detras. Solo avisa si algo salio mal (conflicto o rechazo).
function enviarColaEnSegundoPlano() {
  outboxProcesar().then(r => {
    if (!r) return;
    const avisos = [];
    if (r.reemplazadas) avisos.push(`📱 ${r.reemplazadas} propuesta${r.reemplazadas === 1 ? '' : 's'} reemplazada${r.reemplazadas === 1 ? '' : 's'} por las marcas reales de la tablet`);
    if (r.conflictos) avisos.push(`⚠ ${r.conflictos} fila${r.conflictos === 1 ? '' : 's'} en conflicto (otro equipo cambió ese día): click derecho para resolver`);
    if (r.errores) avisos.push(`🔴 ${r.errores} rechazada${r.errores === 1 ? '' : 's'} por el servidor`);
    if (avisos.length) toast(avisos.join(' · '));
  }).catch(() => {});
}

// ↻: manda lo que haya en cola y actualiza los datos, todo por detras.
function refrescarSinGuardar() {
  toast('Actualizando en segundo plano…');
  if (outbox.length) enviarColaEnSegundoPlano();
  // ↻ trae SOLO lo creado, editado o eliminado desde la ultima vez (liviano siempre).
  // Todo completo solo al abrir el programa y una vez por dia (ver servidor_v24.js).
  sincronizarTodoEnSegundoPlano({ silencioso: true, forzarNueva: true })
    .then(ok => { if (!ok) toast('📶 Sin conexión: se sigue trabajando con lo guardado en esta PC.'); })
    .catch(() => {});
}



// ═══════════════════════════════════════════════════════════════════════
//  TABLETS + LECTURA AUTOMATICA (delta cada 60 s, estado de tablets cada 5 min)
// ═══════════════════════════════════════════════════════════════════════
// Unicas llamadas de red "solas" (fuera de arranque / ↻ / Registrar): son
// lecturas livianas, solo con conexion, cola quieta, sin otra sincronizacion
// en curso y la ventana visible. Nunca tocan borradores; solo se repintan las
// filas afectadas (si se esta escribiendo en una, espera a que salga el foco).

const TABLETS_CACHE_KEY = 'alcos_tablets_cache';
let tabletsCache = null;          // get_tablets().tablets (null = servidor sin tablets)
let tabletPendDesde = {};         // id_tablet -> ms desde que se la ve con pendientes > 0
let ultimaLecturaOk = null;       // Date de la ultima lectura de jornadas exitosa (completa o delta)
let cambioRemoto = {};            // 'fecha|id' -> true: cambio en el servidor una fila con borrador local
let ultimoDeltaClaves = [];       // claves que trajo el ultimo delta
let timerDelta = null, timerTablets = null;
let deltaEnCurso = false;
const filasParchePendientes = new Set();

function fondoPermitido() {
  return !(typeof navigator !== 'undefined' && navigator.onLine === false)
    && !outboxEnVuelo && !sincronizacionEnCurso && document.visibilityState !== 'hidden' && !pestanaPausada;
}

function horaCortaLaPaz(d) {
  try { return new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false }).format(d); }
  catch (e) { return ''; }
}

function actualizadoTxt() { return ultimaLecturaOk ? 'Actualizado ' + horaCortaLaPaz(ultimaLecturaOk) : 'Sin lectura del servidor todavía'; }

function iniciarTimersFondo() {
  if (!timerDelta) timerDelta = setInterval(() => { deltaAutomatico(); }, 60000);
  if (!timerTablets) timerTablets = setInterval(() => { if (fondoPermitido()) actualizarTablets(); }, 300000);
}

function pararTimersFondo() {
  if (timerDelta) clearInterval(timerDelta);
  if (timerTablets) clearInterval(timerTablets);
  timerDelta = null; timerTablets = null;
}

// Lectura incremental en segundo plano. Devuelve true si aplico algo.
async function deltaAutomatico() {
  if (deltaEnCurso || !fondoPermitido() || !soportaVersiones()) return false;
  const ventana = rangoVentana();
  if (!ventana.meses.every(m => jornadasPorMes[m])) return false;
  deltaEnCurso = true;
  const epoca0 = outboxEpoca, rev0 = revConocida;
  try {
    const res = await apiGas('get_jornadas', { desde: ventana.desde, hasta: ventana.hasta, cambios_desde: revConocida });
    // Si mientras tanto se confirmo un envio o arranco otra lectura, esta respuesta no se usa.
    if (outboxEnVuelo || outboxEpoca !== epoca0 || sincronizacionEnCurso || revConocida !== rev0) return false;
    if (!aplicarDeltaJornadas(res, ventana, { conservarOtrosMeses: true })) return false;
    ultimaLecturaOk = new Date();
    const claves = ultimoDeltaClaves.slice();
    if (!claves.length) return false;   // nada nuevo: ni se graba ni se repinta (cero trabajo)
    programarGuardadoJornadas();
    planillaPodarTodosLosDrafts();
    claves.forEach(k => { if (k.slice(0, 10) === planillaFecha) filasParchePendientes.add(k.slice(11)); });
    aplicarParchesPendientes();
    actualizarAvisoPendientesTablet();
    repintarTableroVisible();   // Gantt y tableros con lo nuevo, sin mover el scroll
    actualizarBotonActualizarTodo();
    return true;
  } catch (e) {
    return false;
  } finally {
    deltaEnCurso = false;
    actualizarIndicadorCola();
  }
}

// Repinta las filas pendientes de la fecha en pantalla. Una fila donde esta
// el foco (se esta escribiendo) espera al blur; si hace falta otra columna de
// tramo, se redibuja la tabla solo cuando no hay foco en ella.
function aplicarParchesPendientes() {
  const cont = document.getElementById('planilla-tabla');
  const panel = document.getElementById('panel-planilla');
  if (!cont || !panel || panel.classList.contains('tab-panel-hidden')) { filasParchePendientes.clear(); return; }
  const activo = document.activeElement;
  const enTabla = !!(activo && activo !== cont && cont.contains(activo));
  let completo = false;
  [...filasParchePendientes].forEach(id => {
    const tr = cont.querySelector(`tr[data-p="${id}"]`);
    const p = personaPorId(id);
    if (!tr || !p) { filasParchePendientes.delete(id); return; }
    if (enTabla && tr.contains(activo)) return;
    const vm = planillaFilaVM(p, planillaFecha, planillaNSlots);
    if (vm.ntramos > planillaNSlots) { completo = true; return; }
    actualizarFilaPlanilla(id);
    filasParchePendientes.delete(id);
  });
  if (completo && !enTabla) { filasParchePendientes.clear(); planillaRenderConservandoScroll(); }
  actualizarAvisoPendientesTablet();
}

// ── Tablets ───────────────────────────────────────────────────────────

async function actualizarTablets() {
  try { const res = await apiGas('get_tablets', {}); aplicarTablets(res.tablets); }
  catch (e) { /* servidor sin get_tablets o sin red: se deja lo ultimo sabido */ }
}

function aplicarTablets(lista) {
  tabletsCache = Array.isArray(lista) ? lista : [];
  const ahora = Date.now();
  tabletsCache.forEach(t => {
    const id = String(t.id_tablet);
    if (Number(t.pendientes) > 0) { if (!tabletPendDesde[id]) tabletPendDesde[id] = ahora; }
    else delete tabletPendDesde[id];
  });
  guardarCacheLocal(TABLETS_CACHE_KEY, tabletsCache);
  actualizarBadgeTablets();
}

function tabletNombre(id) {
  const t = (tabletsCache || []).find(x => String(x.id_tablet) === String(id));
  return (t && t.nombre) ? t.nombre : String(id);
}

function tabletMinutosSinConexion(t, ahora) {
  const u = Date.parse(t.ultima_conexion || '');
  return isFinite(u) ? (ahora - u) / 60000 : Infinity;
}

function haceTxt(iso) {
  const u = Date.parse(iso || '');
  if (!isFinite(u)) return 'nunca';
  const m = Math.max(0, (Date.now() - u) / 60000);
  if (m < 1) return 'hace un momento';
  if (m < 60) return `hace ${Math.floor(m)} min`;
  if (m < 48 * 60) return `hace ${Math.floor(m / 60)} h`;
  return `hace ${Math.floor(m / 1440)} días`;
}

function tabletSeccion(t) { return String(t.id_seccion || t.id_seccion_catalogo || ''); }

// Tablet "atrasada": de una seccion tildada en el filtro, activa, y sin
// conectarse hace > 15 min o con pendientes > 0 hace > 15 min.
function tabletAtrasada(t, ahora, secs) {
  if (t.activo_catalogo === false) return false;
  if (!secs.has(tabletSeccion(t))) return false;
  const pend = tabletPendDesde[String(t.id_tablet)];
  return tabletMinutosSinConexion(t, ahora) > 15 || (pend && ahora - pend > 15 * 60000);
}

function actualizarBadgeTablets() {
  const b = document.getElementById('planilla-tablets');
  if (!b) return;
  if (!tabletsCache || !tabletsCache.length) { b.hidden = true; return; }
  b.hidden = false;
  const ahora = Date.now(), secs = seccionesTildadas();
  const n = tabletsCache.filter(t => tabletMinutosSinConexion(t, ahora) <= 10).length;
  const alerta = tabletsCache.some(t => tabletAtrasada(t, ahora, secs));
  b.textContent = `📱 ${n}/${tabletsCache.length}`;
  b.className = 'pl-cola pl-tabs-badge' + (alerta ? ' pl-tabs-alerta' : '');
  b.title = `${n} de ${tabletsCache.length} tablets conectadas en los últimos 10 min`
    + (alerta ? ' · ⚠ alguna tablet de las secciones tildadas está atrasada (sin conexión o con pendientes hace más de 15 min)' : '')
    + '. Tocá para ver el detalle.';
  const pop = document.getElementById('planilla-tablets-pop');
  if (pop && !pop.hidden) renderPopTablets();
}

function renderPopTablets() {
  const pop = document.getElementById('planilla-tablets-pop');
  if (!pop) return;
  const ahora = Date.now(), secs = seccionesTildadas();
  const secNom = id => { try { return id ? seccionNombre(id) : '—'; } catch (e) { return id || '—'; } };
  const filas = (tabletsCache || []).map(t => {
    const atr = tabletAtrasada(t, ahora, secs);
    return `<tr class="${atr ? 'atrasada' : ''}"><td>${escapeHtml(t.nombre || t.id_tablet)}</td><td>${escapeHtml(secNom(tabletSeccion(t)))}</td>`
      + `<td>${escapeHtml(haceTxt(t.ultima_conexion))}</td><td>${t.pendientes == null ? '—' : escapeHtml(String(t.pendientes))}</td><td>${escapeHtml(t.version_app || '—')}</td></tr>`;
  }).join('');
  pop.innerHTML = '<div class="pl-cola-tit">Tablets</div>'
    + `<table class="pl-tabs-tabla"><thead><tr><th>Tablet</th><th>Sección</th><th>Última conexión</th><th>Pend.</th><th>Versión</th></tr></thead><tbody>${filas}</tbody></table>`;
}

function togglePopTablets() {
  const pop = document.getElementById('planilla-tablets-pop');
  if (!pop) return;
  pop.hidden = !pop.hidden;
  if (!pop.hidden) renderPopTablets();
}


// ── Gantt: bloques a partir de las Jornadas guardadas ─────────────────
// Los bloques salen de los tramos de la jornada GUARDADA de esa persona en
// ese dia (los borradores rosados de la Planilla NO aparecen aca), con el
// fin por defecto ya resuelto. calcularMinutosJornada parte cada tramo
// Laboral en su parte normal (dentro de la ventana del turno) y su parte
// extra (antes/despues): normal = verde, extra = azul. Los tramos "No
// laboral" van a la fila Exterior (gris), con el nombre del tipo.
function buildGanttBloques(id_persona, fecha) {
  const bloques = [];
  const j = jornadaGuardada(id_persona, fecha);
  if (j && j.tramos.length) {
    const medianoche = new Date(fecha + 'T00:00:00').getTime();
    const calc = calcularMinutosJornada(j, turnosCache || [], tiposEntradaCache || []);
    calc.tramos.forEach(r => {
      r.segmentos.forEach(s => {
        const start = medianoche + s.desde * 60000;
        const end = medianoche + s.hasta * 60000;
        if (r.categoria === 'Laboral') {
          if (!r.id_seccion) return; // tipo laboral sin seccion mapeada: no hay fila donde dibujarlo
          bloques.push({
            fila: 'seccion', id_seccion: r.id_seccion, start, end,
            comentario: '', es_extra: s.extra, esMarcaNueva: true, tipoNombre: r.tipo_nombre
          });
        } else {
          bloques.push({
            fila: 'exterior', id_motivo: '', etiqueta: r.tipo_nombre, start, end,
            comentario: '', esMarcaNueva: true, tipoNombre: r.tipo_nombre
          });
        }
      });
    });
  }
  return { bloques };
}

// Rango de horario "normal" a mostrar por defecto en el Gantt, segun el dia:
// lunes a viernes: primer turno 07:00-15:00 + segundo turno 14:30-22:00 -> 07:00-22:00.
// sabado: solo primer turno -> 07:00-15:00.
// domingo: no se trabaja -> rango minimo (si hubiera registros ese dia, un caso
// extremo, el dibujo se extiende solo igual por los bloques reales, ver mas abajo).
function rangoHorarioDia(fecha) {
  const dow = new Date(fecha + 'T12:00:00').getDay(); // 0=domingo … 6=sabado
  if (dow === 0) return { desde: 7 * 60, hasta: 9 * 60 };
  if (dow === 6) return { desde: 7 * 60, hasta: 15 * 60 };
  return { desde: 7 * 60, hasta: 22 * 60 };
}

// Total del dia (normales + extra, con el almuerzo del turno ya restado
// de los normales) — sale de la MISMA calcularMinutosJornada que la
// columna Horas de la Planilla.
function resumenHorasDia(id_persona, fecha) {
  const j = jornadaGuardada(id_persona, fecha);
  if (!j || !j.tramos.length) return 'Sin registro';
  const calc = calcularMinutosJornada(j, turnosCache || [], tiposEntradaCache || []);
  let txt = `Total: ${minutosATxt(calc.minutos_normales_total)}`;
  if (calc.minutos_almuerzo_restados) txt += ` (−${calc.minutos_almuerzo_restados}m almuerzo)`;
  if (calc.minutos_extra_total > 0) txt += ` + ${minutosATxt(calc.minutos_extra_total)} extra`;
  return txt;
}


function horaCorta(ms) {
  return new Intl.DateTimeFormat('es-BO', { hour: '2-digit', minute: '2-digit', timeZone: TZ, hour12: false }).format(new Date(ms));
}

// "15/09 14:30" — fecha corta + hora juntas, para cuando hace falta ver
// las dos cosas a la vez (p.ej. un tramo que empieza un día y termina al
// siguiente: mostrar solo la hora sería ambiguo).
function fechaHoraCorta(ms) {
  const partes = new Intl.DateTimeFormat('en-US', {
    timeZone: TZ, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false
  }).formatToParts(new Date(ms));
  const obj = {}; partes.forEach(p => obj[p.type] = p.value);
  const h = obj.hour === '24' ? '00' : obj.hour;
  return `${obj.day}/${obj.month} ${h}:${obj.minute}`;
}

function capitalize(s) { return s ? s.charAt(0).toUpperCase() + s.slice(1) : s; }


// ── Gantt: detalle de un bloque al hacer click ────────────────────────
// ganttBloquesRender guarda, por fecha, el array de bloques efectivamente
// dibujados en ese panel (con su comentario de apertura/cierre), para que
// el click en un <rect> (que solo puede llevar datos simples en el
// onclick) pueda ir a buscar el detalle completo por indice.
let ganttBloquesRender = {};

function mostrarDetalleBloque(evt, fecha, idx) {
  evt.stopPropagation();
  const b = (ganttBloquesRender[fecha] || [])[idx];
  if (!b) return;
  cerrarDetalleBloque();

  const esExterior = b.fila === 'exterior';
  const horaIni = horaCorta(b.start);
  const horaFin = b.enCurso ? 'en curso' : horaCorta(b.end);
  const fechaLegible = new Date(fecha + 'T12:00:00').toLocaleDateString('es-BO', { day: '2-digit', month: '2-digit', year: 'numeric' });

  let filas = '';
  filas += `<div class="gantt-detalle-fila"><strong>${esExterior ? 'Salida por' : 'Sección'}:</strong> ${escapeHtml(esExterior ? (b.etiqueta || motivoNombre(b.id_motivo)) : seccionNombre(b.id_seccion))}</div>`;
  if (b.esMarcaNueva && b.tipoNombre) {
    filas += `<div class="gantt-detalle-fila"><strong>Tipo (planilla):</strong> ${escapeHtml(b.tipoNombre)}</div>`;
  }
  filas += `<div class="gantt-detalle-fila"><strong>Fecha:</strong> ${escapeHtml(fechaLegible)}</div>`;
  filas += `<div class="gantt-detalle-fila"><strong>Desde:</strong> ${escapeHtml(horaIni)}</div>`;
  filas += `<div class="gantt-detalle-fila"><strong>Hasta:</strong> ${escapeHtml(horaFin)}</div>`;
  if (b.comentario) {
    filas += `<div class="gantt-detalle-fila"><strong>Comentario al ${esExterior ? 'salir' : 'entrar'}:</strong> ${escapeHtml(b.comentario)}</div>`;
  }
  if (b.comentarioCierre) {
    filas += `<div class="gantt-detalle-fila"><strong>Comentario al ${esExterior ? 'volver' : 'salir'}:</strong> ${escapeHtml(b.comentarioCierre)}</div>`;
  }

  const pop = document.createElement('div');
  pop.className = 'gantt-detalle-pop';
  pop.id = 'gantt-detalle-pop';
  pop.innerHTML = `<button class="gantt-detalle-cerrar" onclick="cerrarDetalleBloque()">✕</button>${filas}`;
  document.body.appendChild(pop);

  const maxLeft = window.innerWidth - pop.offsetWidth - 12;
  const left = Math.max(8, Math.min(evt.clientX + 10, maxLeft));
  const maxTop = window.innerHeight - 12;
  pop.style.left = left + 'px';
  pop.style.top = Math.min(evt.clientY + 10, maxTop - 20) + 'px';

  setTimeout(() => document.addEventListener('click', onClickFueraDetalleBloque), 0);
}

function onClickFueraDetalleBloque(e) {
  const pop = document.getElementById('gantt-detalle-pop');
  if (pop && !pop.contains(e.target)) cerrarDetalleBloque();
}

function cerrarDetalleBloque() {
  const pop = document.getElementById('gantt-detalle-pop');
  if (pop) pop.remove();
  document.removeEventListener('click', onClickFueraDetalleBloque);
}

// ── Gantt: selector de persona (dropdown reutilizando el patrón de "agregar") ──

function renderGanttDropdown() {
  const cont = document.getElementById('gantt-dropdown');
  if (!personalTodos) { cont.innerHTML = '<div class="dropdown-vacio">Cargando personal de toda la planta…</div>'; return; }
  let candidatos = personalTodos;
  if (ganttFiltro) {
    const f = ganttFiltro.toLowerCase();
    candidatos = candidatos.filter(p => p.nombre.toLowerCase().includes(f) || String(p.id_persona).includes(f));
  }
  const limite = 40;
  const mostrar = candidatos.slice(0, limite);
  cont.innerHTML = mostrar.length
    ? mostrar.map(p => `
        <div class="dropdown-item" onclick="elegirPersonaGantt('${p.id_persona}')">
          <div class="dropdown-item-info"><span class="row-nombre">${p.nombre}</span><span class="row-id">#${p.id_persona}</span></div>
        </div>`).join('') + (candidatos.length > limite ? `<div class="dropdown-vacio">… y ${candidatos.length - limite} más. Escribí para filtrar.</div>` : '')
    : '<div class="dropdown-vacio">Sin coincidencias.</div>';
}

function mostrarGanttDropdown() {
  document.getElementById('gantt-dropdown').classList.remove('agregar-dropdown-hidden');
  renderGanttDropdown();
  setTimeout(() => document.addEventListener('click', onClickFueraGanttDropdown), 0);
}

function ocultarGanttDropdown() {
  document.getElementById('gantt-dropdown').classList.add('agregar-dropdown-hidden');
  document.removeEventListener('click', onClickFueraGanttDropdown);
}

function onClickFueraGanttDropdown(e) {
  const wrap = document.getElementById('gantt-persona-wrap');
  if (!e.composedPath().includes(wrap)) ocultarGanttDropdown();
}

function elegirPersonaGantt(id_persona) {
  const p = personalTodos && personalTodos.find(p => p.id_persona === id_persona);
  if (!p) return;
  ganttPersonaId = id_persona;
  document.getElementById('gantt-search').value = '';
  ganttFiltro = '';
  ocultarGanttDropdown();
  actualizarGanttPersonaActual();
  renderGanttCalendar();
  renderGanttDias();
}

function actualizarGanttPersonaActual() {
  const el = document.getElementById('gantt-persona-actual');
  if (!ganttPersonaId) { el.textContent = 'Elegí una persona para ver su Gantt.'; return; }
  const p = (personalTodos && personalTodos.find(p => p.id_persona === ganttPersonaId))
    || personal.find(p => p.id_persona === ganttPersonaId);
  el.innerHTML = p ? `<strong>${p.nombre}</strong> <span class="row-id">#${p.id_persona}</span>` : `#${ganttPersonaId}`;
}

// Abrir el Gantt de una persona desde el botón 📊 de la lista de Registro.
function abrirGanttDesdeRegistro(id_persona) {
  ganttPersonaId = id_persona;
  const f = (typeof planillaFecha === 'string' && planillaFecha) ? planillaFecha : fechaHoyLaPaz();
  ganttFechas = new Set([f]);
  const hoy = new Date(f + 'T12:00:00');
  ganttCalYear = hoy.getFullYear();
  ganttCalMonth = hoy.getMonth();
  switchTab('gantt');
}


// ── Gantt: calendario dinámico (resalta días con jornada de la persona elegida) ──

function fechasConDatos(id_persona) {
  const set = new Set();
  Object.keys(jornadasIdx).forEach(f => {
    const j = jornadasIdx[f][String(id_persona)];
    if (j && j.tramos.length) set.add(f);
  });
  return set;
}


function renderGanttCalendar() {
  const cal = document.getElementById('gantt-calendar');
  const label = document.getElementById('gantt-cal-label');
  if (ganttCalYear == null) {
    const hoy = new Date();
    ganttCalYear = hoy.getFullYear();
    ganttCalMonth = hoy.getMonth();
  }
  const meses = ['Enero','Febrero','Marzo','Abril','Mayo','Junio','Julio','Agosto','Septiembre','Octubre','Noviembre','Diciembre'];
  label.textContent = `${meses[ganttCalMonth]} ${ganttCalYear}`;

  const primerDia = new Date(ganttCalYear, ganttCalMonth, 1);
  const offset = (primerDia.getDay() + 6) % 7; // semana empieza en lunes
  const diasEnMes = new Date(ganttCalYear, ganttCalMonth + 1, 0).getDate();
  const conDatos = ganttPersonaId ? fechasConDatos(ganttPersonaId) : new Set();
  const hoyStr = fechaHoyLaPaz();

  let celdas = [];
  for (let i = 0; i < offset; i++) celdas.push('<span class="gantt-cal-vacio"></span>');
  for (let d = 1; d <= diasEnMes; d++) {
    const fechaStr = `${ganttCalYear}-${String(ganttCalMonth + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    const clases = ['gantt-cal-dia'];
    if (conDatos.has(fechaStr)) clases.push('gantt-cal-con-datos');
    if (ganttFechas.has(fechaStr)) clases.push('gantt-cal-sel');
    if (fechaStr === hoyStr) clases.push('gantt-cal-hoy');
    celdas.push(`<span class="${clases.join(' ')}" onclick="toggleFechaGantt('${fechaStr}')">${d}</span>`);
  }
  cal.innerHTML = celdas.join('');
}

function ganttCalMes(delta) {
  if (ganttCalMonth == null) { renderGanttCalendar(); }
  ganttCalMonth += delta;
  if (ganttCalMonth < 0) { ganttCalMonth = 11; ganttCalYear--; }
  if (ganttCalMonth > 11) { ganttCalMonth = 0; ganttCalYear++; }
  renderGanttCalendar();
}

function toggleFechaGantt(fechaStr) {
  if (ganttFechas.has(fechaStr)) ganttFechas.delete(fechaStr);
  else ganttFechas.add(fechaStr);
  renderGanttCalendar();
  renderGanttDias();
}


// ── Gantt: dibujo del diagrama (SVG a mano, filas por sección + fila Exterior) ──

async function renderGanttDias() {
  const cont = document.getElementById('gantt-dias');
  const leyenda = document.getElementById('gantt-legend');

  leyenda.innerHTML =
      `<span class="gantt-leyenda-item"><span class="gantt-leyenda-dot" style="background:${COLOR_REGULAR}"></span>Intervalo regular</span>`
    + `<span class="gantt-leyenda-item"><span class="gantt-leyenda-dot" style="background:${COLOR_EXTRA}"></span>Hora extra</span>`
    + `<span class="gantt-leyenda-item"><span class="gantt-leyenda-dot" style="background:${COLOR_EXTERIOR}"></span>Exterior (permiso / caja / RRHH / etc.)</span>`
    + `<span class="gantt-leyenda-item"><span class="gantt-leyenda-dot" style="background:repeating-linear-gradient(45deg,#FB8C00 0 3px,#FFE0B2 3px 6px);border:1px solid #E65100"></span>Almuerzo (30 min que se descuentan)</span>`;

  if (!ganttPersonaId) {
    cont.innerHTML = '<div class="dropdown-vacio">Elegí una persona arriba para ver su diagrama.</div>';
    return;
  }
  if (!ganttFechas.size) {
    cont.innerHTML = '<div class="dropdown-vacio">Elegí al menos un día en el calendario.</div>';
    return;
  }

  let fechasOrdenadas = [...ganttFechas].sort();

  // Las jornadas de esos dias salen de lo que ya esta en esta PC: cambiar de
  // dia NUNCA consulta el servidor. Un dia de un mes que no esta en la PC
  // muestra un aviso con el boton "⬇ Traer …" (no se dibuja vacio como si
  // fuera real).

  // Ancho real disponible del contenedor (no un numero fijo): asi el
  // dibujo ocupa toda la pantalla sin dejar espacio vacio a los costados,
  // sea cual sea el tamaño de ventana. 40px de margen de seguridad para
  // que no aparezca scroll horizontal por redondeos.
  const anchoDisponible = Math.max(400, (cont.clientWidth || 760) - 40);
  cont.innerHTML = fechasOrdenadas.map(f => {
    if (!jornadasPorMes[mesDeFecha(f)]) {
      return `<div class="gantt-dia-panel"><div class="gantt-dia-header"><span class="gantt-dia-fecha">${escapeHtml(f)}</span></div>`
        + avisoMesNoCargado(mesDeFecha(f)) + '</div>';
    }
    return renderGanttDiaSvg(f, anchoDisponible);
  }).join('');
}

function renderGanttDiaSvg(fecha, anchoDisponible) {
  const { bloques } = buildGanttBloques(ganttPersonaId, fecha);
  const medianoche = new Date(fecha + 'T00:00:00').getTime();
  let { desde, hasta } = rangoHorarioDia(fecha);

  const todos = bloques;

  // El rango del eje SOLO lo estiran los movimientos DENTRO de planta
  // (fila 'seccion'). Un permiso o vacacion ('exterior') puede durar
  // horas — si tambien estirara el eje, un solo permiso largo dejaria el
  // grafico entero fuera de escala, aunque esa persona no haya estado un
  // segundo dentro de planta. Los bloques 'exterior' se siguen dibujando,
  // pero recortados al rango que ya quedo definido (ver px() mas abajo).
  todos.forEach(b => {
    if (b.fila !== 'seccion') return;
    const sMin = (b.start - medianoche) / 60000;
    const eMin = (b.end - medianoche) / 60000;
    if (sMin < desde) desde = Math.max(0, Math.floor(sMin / 60) * 60);
    if (eMin > hasta) hasta = Math.min(24 * 60, Math.ceil(eMin / 60) * 60);
  });

  const filas = [
    ...catalogos.secciones.map(s => ({ tipo: 'seccion', id: String(s.id_seccion), nombre: s.nombre })),
    { tipo: 'exterior', id: null, nombre: 'Exterior' }
  ];

  // leftLabel ensanchado para que entre el nombre de sección más largo
  // ("Acondicionado No Estéril") sin cortarse contra el borde izquierdo.
  // width YA NO es un numero fijo: es el ancho real del contenedor (ver
  // renderGanttDias), para que el dibujo ocupe toda la pantalla.
  const rowH = 24, rowGap = 4, leftLabel = 150, topAxis = 22, width = anchoDisponible || 760;
  const totalMin = Math.max(1, hasta - desde);
  const px = min => leftLabel + ((min - desde) / totalMin) * (width - leftLabel);
  const svgH = topAxis + filas.length * (rowH + rowGap);

  let ejeMarks = '';
  for (let m = Math.ceil(desde / 60) * 60; m <= hasta; m += 60) {
    const x = px(m);
    const hh = Math.floor(m / 60);
    ejeMarks += `<line x1="${x}" y1="${topAxis}" x2="${x}" y2="${svgH}" stroke="#E0E0E0" stroke-width="1"/>`;
    ejeMarks += `<text x="${x}" y="14" font-size="10" fill="#757575" text-anchor="middle">${String(hh).padStart(2, '0')}:00</text>`;
  }

  let filasHtml = '';
  filas.forEach((f, i) => {
    const y = topAxis + i * (rowH + rowGap);
    filasHtml += `<rect x="${leftLabel}" y="${y}" width="${width - leftLabel}" height="${rowH}" fill="#FAFAFA"/>`;
    filasHtml += `<text x="${leftLabel - 6}" y="${y + rowH / 2 + 4}" font-size="11" fill="#424242" text-anchor="end">${escapeHtml(f.nombre)}</text>`;
  });

  ganttBloquesRender[fecha] = todos;

  let bloquesHtml = '';
  todos.forEach((b, i) => {
    const filaIdx = b.fila === 'exterior' ? filas.length - 1 : filas.findIndex(f => f.tipo === 'seccion' && f.id === String(b.id_seccion));
    if (filaIdx < 0) return;
    const y = topAxis + filaIdx * (rowH + rowGap);
    // Acotado a ambos lados (no solo "al menos desde") para que un
    // bloque 'exterior' que arranca o termina fuera del rango visible no
    // se dibuje corrido fuera del SVG: queda pegado al borde del gráfico
    // en vez de desaparecer.
    const x1 = px(Math.min(hasta, Math.max(desde, (b.start - medianoche) / 60000)));
    const x2 = px(Math.max(desde, Math.min(hasta, (b.end - medianoche) / 60000)));
    const esExtraBloque = b.fila === 'seccion' && b.es_extra;
    // Color por TIPO de intervalo, no por sección: verde = regular,
    // azul = hora extra, plomo = exterior (fuera de planta).
    const color = b.fila === 'exterior' ? COLOR_EXTERIOR : (esExtraBloque ? COLOR_EXTRA : COLOR_REGULAR);
    const etiqueta = b.fila === 'exterior' ? (b.etiqueta || motivoNombre(b.id_motivo)) : '';
    const w = Math.max(2, x2 - x1);
    bloquesHtml += `<rect x="${x1}" y="${y}" width="${w}" height="${rowH}" rx="4" fill="${color}" opacity="${b.enCurso ? 0.75 : 1}" style="cursor:pointer" onclick="mostrarDetalleBloque(event, '${fecha}', ${i})"><title>${escapeHtml(horaCorta(b.start))}–${b.enCurso ? 'en curso' : escapeHtml(horaCorta(b.end))}${etiqueta ? ' · ' + escapeHtml(etiqueta) : ''}${esExtraBloque ? ' · hora extra' : ''} (clic para más detalle)</title></rect>`;
    if (etiqueta && w > 40) {
      bloquesHtml += `<text x="${x1 + 6}" y="${y + rowH / 2 + 4}" font-size="10" fill="#fff" style="pointer-events:none">${escapeHtml(etiqueta)}</text>`;
    }
  });

  // Almuerzo: los 30 min que se descuentan (regla de planta) se dibujan de 12:00 a
  // 12:30 con rayas naranjas, en la fila de la seccion donde estaba a esa hora
  // (la misma que usa calcularMinutosJornada para restarlos).
  const jAlm = jornadaGuardada(ganttPersonaId, fecha);
  if (jAlm && jAlm.tramos.length) {
    const cAlm = calcularMinutosJornada(jAlm, turnosCache || [], tiposEntradaCache || []);
    const tAlm = cAlm.minutos_almuerzo_restados ? cAlm.tramos[cAlm.idx_almuerzo] : null;
    const fAlm = tAlm ? filas.findIndex(f => f.tipo === 'seccion' && f.id === String(tAlm.id_seccion)) : -1;
    const iniAlm = 12 * 60, finAlm = iniAlm + (cAlm.minutos_almuerzo_restados || 0);
    if (fAlm >= 0 && iniAlm < hasta && finAlm > desde) {
      const y = topAxis + fAlm * (rowH + rowGap);
      const xa = px(Math.max(desde, iniAlm)), xb = px(Math.min(hasta, finAlm));
      bloquesHtml += `<rect x="${xa}" y="${y - 2}" width="${Math.max(3, xb - xa)}" height="${rowH + 4}" rx="3" fill="url(#gantt-almuerzo)" stroke="#E65100" stroke-width="1.2"><title>Almuerzo: ${cAlm.minutos_almuerzo_restados} min que se descuentan del total</title></rect>`;
      if (xb - xa > 22) bloquesHtml += `<text x="${(xa + xb) / 2}" y="${y + rowH / 2 + 4}" font-size="11" text-anchor="middle" style="pointer-events:none">🍽</text>`;
    }
  }

  const fechaLegible = new Date(fecha + 'T12:00:00').toLocaleDateString('es-BO', { weekday: 'long', day: '2-digit', month: '2-digit', year: 'numeric' });
  const totalTxt = resumenHorasDia(ganttPersonaId, fecha);

  return `
    <div class="gantt-dia-panel">
      <div class="gantt-dia-header">
        <span class="gantt-dia-fecha">${capitalize(fechaLegible)}</span>
        <span class="gantt-dia-total">${totalTxt}</span>
      </div>
      <svg width="${width}" height="${svgH}" viewBox="0 0 ${width} ${svgH}">
        <defs><pattern id="gantt-almuerzo" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="6" height="6" fill="#FFE0B2"/><rect width="3" height="6" fill="#FB8C00"/></pattern></defs>
        ${ejeMarks}
        ${filasHtml}
        ${bloquesHtml}
      </svg>
    </div>`;
}


// ── Init ──────────────────────────────────────────────────────────────

async function init() {
  // Arranque: se usa PRIMERO lo que haya quedado guardado en esta compu
  // de la ultima vez (catalogo, personal, tipos, turnos, jornadas) — al
  // instante, sin esperar nada de la red. La sincronizacion de verdad con
  // el servidor (siempre mas actual) pasa aparte, en paralelo y en
  // silencio, mas abajo (sincronizarTodoEnSegundoPlano): cuando llega,
  // actualiza sola la pantalla y deja todo guardado de nuevo para el
  // proximo arranque. Solo si esta es la PRIMERA vez que se abre el
  // programa en esta compu (no hay nada guardado todavia) hay que esperar
  // a la red, porque no hay otra cosa que mostrar mientras tanto.
  // Antes de leer nada: esta pestaña queda como la activa (si habia otra, guarda
  // todo y se pausa) y se recupera lo guardado en el disco de esta PC si es mas
  // nuevo que lo del navegador (corte de luz, datos del navegador borrados).
  await tomarPestana();
  await discoRecuperar();
  try { CLAVES_CACHE_OBSOLETAS.forEach(k => localStorage.removeItem(k)); } catch (e) { /* no pasa nada */ }
  catalogos = leerCacheLocal(CATALOGOS_CACHE_KEY);
  config = loadConfig();
  leerFiltroSeccionesGuardado();
  planillaSoloExtra = leerCacheLocal(SOLO_EXTRA_KEY) === true;
  estadoRestaurar();
  tabletsCache = leerCacheLocal(TABLETS_CACHE_KEY);   // borradores, ausentes, cola, versiones y conflictos de la sesion anterior (ANTES de pintar)

  document.getElementById('btn-menu').addEventListener('click', toggleHeaderMenu);
  document.addEventListener('click', cerrarHeaderMenu);
  document.getElementById('header-menu').addEventListener('click', e => e.stopPropagation());
  document.getElementById('btn-config').addEventListener('click', () => { cerrarHeaderMenu(); abrirSetup(); });
  document.getElementById('btn-cerrar-programa').addEventListener('click', () => { cerrarHeaderMenu(); cerrarPrograma(); });
  document.getElementById('btn-setup-guardar').addEventListener('click', guardarSetup);
  document.getElementById('btn-update').addEventListener('click', () => { cerrarHeaderMenu(); buscarActualizaciones(); });
  document.getElementById('banner-update-btn').addEventListener('click', instalarActualizacion);

  const planillaFechaInp = document.getElementById('planilla-fecha');
  if (planillaFechaInp) planillaFechaInp.value = planillaFecha;
  iniciarEventosTablaPlanilla();
  iniciarMenuContextualPlanilla();
  iniciarRegistroSeguro();

  document.getElementById('gantt-search').addEventListener('input', e => { ganttFiltro = e.target.value; renderGanttDropdown(); });
  document.getElementById('gantt-search').addEventListener('focus', mostrarGanttDropdown);
  document.getElementById('gantt-search').addEventListener('click', mostrarGanttDropdown);
  document.getElementById('gantt-cal-prev').addEventListener('click', () => ganttCalMes(-1));
  document.getElementById('gantt-cal-next').addEventListener('click', () => ganttCalMes(1));
  document.getElementById('gantt-hoy').addEventListener('click', () => {
    const hoy = new Date();
    ganttCalYear = hoy.getFullYear();
    ganttCalMonth = hoy.getMonth();
    ganttFechas = new Set([fechaHoyLaPaz()]);
    renderGanttCalendar();
    renderGanttDias();
  });

  if (!config || !config.secciones || !config.secciones.length) {
    // Sin configuracion todavia (primera vez que se usa esta compu, o se
    // reseteo): hace falta elegir encargado antes que nada, y el
    // formulario de Setup necesita el catalogo (lista de secciones y de
    // encargados). Si no hay uno guardado de antes, ahi si hay que
    // esperar a la red una vez — no hay nada mas que se le pueda mostrar
    // mientras tanto.
    if (!catalogos) {
      try {
        catalogos = await apiGas('get_catalogos');
        guardarCacheLocal(CATALOGOS_CACHE_KEY, catalogos);
      } catch (err) {
        document.getElementById('planilla-tabla').innerHTML =
          '<div id="empty">' + escapeHtml(mensajeErrorConexion(err)) + ' Conectate al menos una vez para poder usar el programa.</div>';
        document.getElementById('header-sub').textContent = 'Sin conexión';
        iniciarMonitoreoOffline();
        return;
      }
    } else {
      // Ya habia un catalogo guardado: se refresca solo, en segundo
      // plano, por si cambiaron las secciones desde la ultima vez.
      apiGas('get_catalogos').then(res => {
        catalogos = res;
        guardarCacheLocal(CATALOGOS_CACHE_KEY, catalogos);
      }).catch(() => {});
    }
    abrirSetup();
    iniciarMonitoreoOffline();
    return;
  }

  // Hay configuracion: se muestra YA MISMO lo que quedo guardado en esta
  // compu la ultima vez (instantaneo, sin esperar nada de la red).
  const personalCacheado = leerCacheLocal(PERSONAL_TODOS_CACHE_KEY);
  tiposEntradaCache = leerCacheLocal(TIPOS_ENTRADA_CACHE_KEY);
  turnosCache = leerCacheLocal(TURNOS_CACHE_KEY);
  // Jornadas: solo los meses guardados que sigan dentro de la ventana
  // actual (si el programa no se abrio en meses, lo viejo no sirve).
  const jornadasCacheadas = leerCacheLocal(JORNADAS_CACHE_KEY);
  if (jornadasCacheadas && jornadasCacheadas.meses) {
    const ventana = mesesVentana();
    ventana.forEach(mes => {
      if (Array.isArray(jornadasCacheadas.meses[mes])) {
        jornadasPorMes[mes] = jornadasCacheadas.meses[mes].map(normalizarJornada);
      }
    });
    turnoPrevioVentana = jornadasCacheadas.turno_previo || {};
    reconstruirIndiceJornadas();
  }

  // La sincronizacion real arranca YA (antes de pintar con el cache), para
  // que si algo de lo que se pinta no esta en el cache (primera vez) lo
  // espere a ella en vez de pedirlo por su cuenta. No bloquea: sigue en
  // paralelo y, cuando termina, redibuja sola la pestaña visible.
  sincronizarTodoEnSegundoPlano({ silencioso: true, completa: true });
  outboxProcesar();   // reintento al arrancar (espera a la sincronizacion en curso)
  setTimeout(() => Object.keys(planillaDrafts).forEach(programarAutoguardado), 1500);

  if (catalogos && personalCacheado && personalCacheado.length) {
    aplicarPersonalRecibido(personalCacheado);
  } else {
    // Primera vez en esta compu (todavia no hay nada guardado): no hay
    // otra cosa que mostrar mientras llega la sincronizacion de arriba.
    document.getElementById('planilla-tabla').innerHTML = '<div id="empty">Cargando…</div>';
  }

  if (typeof escucharAvisosDeSecciones === 'function') escucharAvisosDeSecciones(config.secciones);
  iniciarMonitoreoOffline();
}


// ── Banner "sin conexión" (arriba) ────────────────────────────────────
// Sale de la cola REAL de esta PC (no consulta a nadie): se ve solo si no hay
// conexión y hay cambios guardados en esta PC esperando para enviarse.
let bannerOfflineVisible = false;

function actualizarBannerOffline() {
  const banner = document.getElementById('banner-offline');
  if (!banner) return;
  const sinRed = (typeof navigator !== 'undefined' && navigator.onLine === false) || !redOk;
  const n = colaFilasPendientes();
  if (sinRed && n > 0) {
    banner.textContent = `📶 Sin conexión · ${n} cambio${n === 1 ? '' : 's'} guardado${n === 1 ? '' : 's'} en esta PC: se envía${n === 1 ? '' : 'n'} solo${n === 1 ? '' : 's'} al volver internet`;
    banner.classList.remove('banner-offline-hidden');
    bannerOfflineVisible = true;
  } else {
    if (bannerOfflineVisible && !n) toast('✓ Conexión recuperada: se envió todo lo pendiente.');
    banner.classList.add('banner-offline-hidden');
    bannerOfflineVisible = false;
  }
}

function iniciarMonitoreoOffline() { actualizarBannerOffline(); }

document.addEventListener('DOMContentLoaded', init);

// Si cambia el tamaño de la ventana (maximizar, achicar, otro monitor),
// el Gantt se vuelve a dibujar con el ancho nuevo. Con un pequeño
// debounce para no redibujar en cada pixel mientras se arrastra el
// borde de la ventana.
let resizeGanttTimer = null;
window.addEventListener('resize', () => {
  clearTimeout(resizeGanttTimer);
  resizeGanttTimer = setTimeout(() => {
    if (!document.getElementById('panel-gantt').classList.contains('tab-panel-hidden')) {
      renderGanttDias();
    }
  }, 200);
});

// ── Latido ("sigo abierta") ──────────────────────────────────────────
// Mientras esta pestaña exista, le avisa al servidor local cada 10s que
// sigue abierta (ver server/app.js). Si el servidor deja de recibir este
// aviso de TODAS las pestañas por un rato, asume que no queda ninguna y
// cierra el programa. No depende de init() ni de que haya conexion a
// Google: corre siempre que la pagina este cargada.
setInterval(() => {
  fetch('/api/latido', { method: 'POST' }).catch(() => {});
}, 10000);
fetch('/api/latido', { method: 'POST' }).catch(() => {});
cargarVersion();

// ═══════════════════════════════════════════════════════════════════════
//  dic-2026: sin esperas, sin pisadas, a prueba de apagones
// ═══════════════════════════════════════════════════════════════════════

// Firma de una fila tal como va a la cola (incluye las marcas de tablet a descartar).
function firmaCola(d) {
  if (!d) return '';
  return firmaJornada(d) + (Array.isArray(d.descartar) && d.descartar.length ? '|d:' + d.descartar.join(',') : '');
}

function nombreTipoEntrada(id) {
  const t = (tiposEntradaCache || []).find(x => String(x.id_tipo_entrada) === String(id));
  return t ? t.nombre : (String(id) === '12' ? 'Salida regular' : 'Tipo ' + id);
}

function firmaCatalogos() {
  try {
    return JSON.stringify([catalogos, turnosCache, tiposEntradaCache,
      (personal || []).map(p => [p.id_persona, p.nombre, p.id_seccion_titular])]);
  } catch (e) { return String(Date.now()); }
}

// ── Guardar las jornadas de la ventana (navegador + disco) ───────────────
// Cuando el equipo esta libre: nunca en medio de lo que hace el encargado.
let guardadoJornadasPendiente = false;
function guardarJornadasYa() {
  guardadoJornadasPendiente = false;
  const paraCache = {};
  mesesVentana().forEach(m => { if (jornadasPorMes[m]) paraCache[m] = jornadasPorMes[m]; });
  guardarCacheLocal(JORNADAS_CACHE_KEY, { meses: paraCache, turno_previo: turnoPrevioVentana });
}
function programarGuardadoJornadas() {
  if (guardadoJornadasPendiente) return;
  guardadoJornadasPendiente = true;
  if (typeof requestIdleCallback === 'function') requestIdleCallback(guardarJornadasYa, { timeout: 5000 });
  else setTimeout(guardarJornadasYa, 400);
}

// ── Repintar Gantt y tableros sin saltos ──────────────────────────────────
function conservarScroll(fn) {
  const sel = '[id^="panel-"], .rs-scroll, #gantt-dias';
  const antes = [...document.querySelectorAll(sel)].map(el => [el.scrollTop, el.scrollLeft]);
  const wx = window.scrollX, wy = window.scrollY;
  try { fn(); } finally {
    [...document.querySelectorAll(sel)].forEach((el, i) => {
      const a = antes[i];
      if (a && (a[0] || a[1])) { el.scrollTop = a[0]; el.scrollLeft = a[1]; }
    });
    if (wx || wy) window.scrollTo(wx, wy);
  }
}

function repintarTableroVisible() {
  const visible = id => { const el = document.getElementById(id); return !!el && !el.classList.contains('tab-panel-hidden'); };
  conservarScroll(() => {
    if (visible('panel-gantt')) { actualizarGanttPersonaActual(); renderGanttCalendar(); renderGanttDias(); }
    if (visible('panel-resumen') && typeof resumenPintarLocal === 'function') resumenPintarLocal();
    if (visible('panel-porfechas') && typeof porFechasPintarLocal === 'function') porFechasPintarLocal();
    if (visible('panel-porarea') && typeof porAreaPintarLocal === 'function') porAreaPintarLocal();
  });
}

// ── Marcas de tablet que llegaron tarde (esperan al encargado) ─────────────
// La tablet estuvo sin internet y sus marcas llegaron DESPUES de que el
// encargado registro ese dia: no cambian nada hasta que el las Agregue o las
// Descarte (fila con 📲 y aviso arriba de la tabla).
function pendientesFechaActual() {
  if (!jornadasMesListo(planillaFecha)) return [];
  return personasVisibles().filter(p => {
    const g = jornadaGuardada(p.id_persona, planillaFecha);
    return !!(g && g.pendientes && g.pendientes.length);
  }).map(p => String(p.id_persona));
}

let pendientesDescartarConfirmar = false;
function actualizarAvisoPendientesTablet() {
  const cont = document.getElementById('planilla-tabla');
  if (!cont || !cont.parentNode) return;
  let av = document.getElementById('planilla-aviso-tablet');
  const ids = pendientesFechaActual();
  if (!ids.length) { if (av) av.remove(); pendientesDescartarConfirmar = false; return; }
  if (!av) {
    av = document.createElement('div');
    av.id = 'planilla-aviso-tablet';
    cont.parentNode.insertBefore(av, cont);
  }
  const n = ids.length;
  const html = `<span>📲 ${n === 1 ? 'Una fila tiene' : n + ' filas tienen'} marcas de tablet que llegaron tarde (la tablet estuvo sin internet). No se sumaron a lo que registraste.</span>`
    + '<button type="button" class="btn btn-outline" onclick="pendientesTodas(\'agregar\')">📲 Agregar todas</button>'
    + `<button type="button" class="btn btn-outline" onclick="pendientesTodas('descartar')">${pendientesDescartarConfirmar ? '¿Seguro? Descartar ' + n : '🗑 Descartar todas'}</button>`;
  if (av.innerHTML !== html) av.innerHTML = html;
}

function pendientesTodas(accion) {
  const ids = pendientesFechaActual();
  if (!ids.length) return;
  if (accion === 'agregar') { pendientesDescartarConfirmar = false; pendientesAgregar(ids); return; }
  if (!pendientesDescartarConfirmar) { pendientesDescartarConfirmar = true; actualizarAvisoPendientesTablet(); return; }
  pendientesDescartarConfirmar = false;
  pendientesDescartar(ids);
}

// "Agregar": el dia pasa a tener tambien esas marcas (mismas reglas que siempre).
// Queda como cualquier cambio del encargado: rosado, se envia solo y se puede corregir.
function pendientesAgregar(ids) {
  const fecha = planillaFecha;
  const soloDescartar = [];
  let n = 0;
  ids.forEach(id => {
    const g = jornadaGuardada(id, fecha);
    if (!g || !g.pendientes || !g.pendientes.length || !window.__v24) return;
    const ef = jornadaEfectiva(id, fecha);
    const base = ef.tramos.length ? ef : { id_turno: g.id_turno, tramos: [] };
    const r = window.__v24.jornadaConPendientes(base, g.pendientes);
    const nueva = {
      id_turno: r.id_turno || base.id_turno || g.id_turno || '',
      tramos: r.tramos.map(t => ({ uuid: t.uuid, id_tipo_entrada: t.id_tipo_entrada, hora_inicio: t.hora_inicio, hora_fin: t.hora_fin || '', id_tramo: t.id_tramo || '', id_tablet: t.id_tablet || '' }))
    };
    if (firmaJornada(nueva) === firmaJornada(base)) { soloDescartar.push(id); return; }   // no cambian nada
    planillaEditar(id, fecha, d => {
      d.id_turno = nueva.id_turno; d.tramos = nueva.tramos; d.propuesta = false;
      d.descartar = r.descartar;   // las que no quedaron como tramo (repetidas)
    });
    filasParchePendientes.add(String(id));
    n++;
  });
  if (soloDescartar.length) pendientesDescartar(soloDescartar, true);
  aplicarParchesPendientes();
  actualizarAvisoPendientesTablet();
  if (n) toast(`📲 Marcas de la tablet agregadas en ${n} fila${n === 1 ? '' : 's'} (se envían solas).`);
}

// "Descartar": esas marcas no cuentan (en la base quedan como eliminadas).
function pendientesDescartar(ids, silencioso) {
  const fecha = planillaFecha;
  let n = 0;
  ids.forEach(id => {
    const g = jornadaGuardada(id, fecha);
    if (!g || !g.pendientes || !g.pendientes.length) return;
    const clave = claveDraft(id, fecha);
    const descartar = g.pendientes.map(m => m.id_marca);
    const draft = planillaDrafts[clave];
    const base = draft || jornadaEditable(g);
    const previa = ultimaFilaEnCola(clave);
    let vb = null;
    if (soportaVersiones()) vb = previa ? 'cadena' : (draft && draft.version_base != null ? draft.version_base : versionBaseActual(id, fecha));
    outbox.push({ id: nuevoOpId(), op_id: nuevoOpId(), creado: Date.now(), intentos: 0, estado: 'pendiente', filas: [{
      clave, firma: firmaJornada(base) + '|d:' + descartar.join(','), id_persona: String(id), fecha, version_base: vb,
      payload: {
        id_persona: String(id), fecha, id_turno: base.id_turno || g.id_turno || '', propuesta: false,
        tramos: base.tramos.map(t => ({ uuid: t.uuid, id_tipo_entrada: t.id_tipo_entrada, hora_inicio: t.hora_inicio, hora_fin: t.hora_fin || '', id_tramo: t.id_tramo || '' })),
        descartar
      }
    }] });
    delete g.pendientes;   // fuera de la vista ya; el servidor las elimina cuando llega el envio
    filasParchePendientes.add(String(id));
    n++;
  });
  if (!n) return;
  estadoPersistirYa();
  programarGuardadoJornadas();
  aplicarParchesPendientes();
  actualizarAvisoPendientesTablet();
  enviarColaEnSegundoPlano();
  if (!silencioso) toast(`🗑 Marcas de la tablet descartadas en ${n} fila${n === 1 ? '' : 's'}.`);
}

// ── Una sola pestaña activa ────────────────────────────────────────────────
// El icono de la bandeja abre una pestaña nueva cada vez. Dos pestañas, cada
// una con su copia de la cola, se pisarian al guardar: la NUEVA queda activa y
// la vieja guarda todo y se pausa (con un boton para volver a usarla).
const LOCK_PESTANA = 'alcos_pestana_activa';
const idPestana = Math.random().toString(36).slice(2);
let canalPestana = null;

async function tomarPestana() {
  if (typeof BroadcastChannel === 'undefined') return;
  try { canalPestana = new BroadcastChannel('alcos_pestanas'); } catch (e) { return; }
  const conLocks = !!(navigator.locks && navigator.locks.query && navigator.locks.request);
  let hayOtra = true;
  if (conLocks) {
    try { const q = await navigator.locks.query(); hayOtra = (q.held || []).some(l => l.name === LOCK_PESTANA); }
    catch (e) { hayOtra = true; }
  }
  if (hayOtra) {
    // Se le pide a la otra que guarde todo y se pause; se espera su "listo".
    await new Promise(res => {
      const t = setTimeout(res, conLocks ? 2500 : 300);
      canalPestana.onmessage = e => {
        const m = e.data || {};
        if (m.tipo === 'pausada' && m.para === idPestana) { clearTimeout(t); res(); }
      };
      canalPestana.postMessage({ tipo: 'tomar', de: idPestana });
    });
  }
  canalPestana.onmessage = e => {
    const m = e.data || {};
    if (m.tipo === 'tomar' && m.de !== idPestana && !pestanaPausada) {
      pausarPestana().then(() => { try { canalPestana.postMessage({ tipo: 'pausada', para: m.de }); } catch (x) { /* cerrado */ } });
    }
  };
  if (conLocks) {
    try {
      navigator.locks.request(LOCK_PESTANA, { steal: true }, () => new Promise(() => {}))
        .catch(() => { if (!pestanaPausada) pausarPestana(); });   // otra pestaña la tomo
    } catch (e) { /* sin locks */ }
  }
}

function discoVaciar(maxMs) {
  return new Promise(res => {
    const t0 = Date.now();
    discoGrabar();
    const mirar = () => {
      if ((!discoVuelo && !Object.keys(discoPend).length) || Date.now() - t0 > maxMs) res();
      else setTimeout(mirar, 20);
    };
    mirar();
  });
}

async function pausarPestana() {
  if (pestanaPausada) return;
  estadoPersistirYa();
  guardarJornadasYa();
  await discoVaciar(2000);
  pestanaPausada = true;
  pararTimersFondo();
  if (document.getElementById('pestana-pausada')) return;
  const d = document.createElement('div');
  d.id = 'pestana-pausada';
  d.innerHTML = '<div class="pp-caja"><div class="pp-tit">Esta pestaña quedó en pausa</div>'
    + '<div class="pp-txt">El programa se abrió en otra pestaña y se sigue trabajando allá. Todo quedó guardado. Podés cerrar esta pestaña.</div>'
    + '<button type="button" class="btn btn-registrar" onclick="location.reload()">Usar esta pestaña</button></div>';
  document.body.appendChild(d);
}

// ── Planilla liviana ──────────────────────────────────────────────────────
// Cada celda de Tipo se dibuja con UNA opcion (la elegida); la lista completa se
// carga en el mismo instante en que se la toca (clic o teclado), antes de abrirse.
function planillaOpcionUnica(id) {
  if (!id) return '<option value="">—</option>';
  return `<option value="${escapeHtml(String(id))}" selected>${escapeHtml(nombreTipoEntrada(id))}</option>`;
}

function planillaLlenarTipo(sel) {
  if (!sel || !sel.dataset || !sel.dataset.lazy) return;
  const v = sel.value;
  sel.innerHTML = planillaOpcionesTipo(v);
  sel.value = v;
  delete sel.dataset.lazy;
}

['pointerdown', 'mousedown'].forEach(ev => document.addEventListener(ev, e => {
  const s = e.target && e.target.closest ? e.target.closest('select[data-lazy]') : null;
  if (s) planillaLlenarTipo(s);
}, true));
document.addEventListener('focusin', e => {
  const s = e.target;
  if (s && s.tagName === 'SELECT' && s.dataset && s.dataset.lazy) planillaLlenarTipo(s);
}, true);

// Actualiza la tabla que ya esta dibujada si tiene las mismas filas y columnas.
let planillaLote = false;
function planillaActualizarEnSuLugar(cont, visibles, nSlots) {
  const tabla = cont.querySelector('table.pl-table');
  if (!tabla || !tabla.tBodies[0]) return false;
  if (tabla.querySelectorAll('thead .pl-th-grupo').length !== nSlots) return false;
  const filas = tabla.tBodies[0].rows;
  if (filas.length !== visibles.length) return false;
  for (let i = 0; i < filas.length; i++) if (filas[i].dataset.p !== String(visibles[i].id_persona)) return false;
  planillaLote = true;
  try {
    visibles.forEach((p, i) => {
      const id = String(p.id_persona);
      actualizarFilaPlanilla(id);
      const chk = filas[i].querySelector('td.pl-sel input');
      if (chk) chk.checked = planillaGrupoSeleccion.has(id);
    });
  } finally { planillaLote = false; }
  const todosSel = visibles.every(p => planillaGrupoSeleccion.has(String(p.id_persona)));
  const algunoSel = visibles.some(p => planillaGrupoSeleccion.has(String(p.id_persona)));
  const chkTodos = document.getElementById('planilla-sel-todos');
  if (chkTodos) { chkTodos.checked = todosSel; chkTodos.indeterminate = algunoSel && !todosSel; }
  planillaActualizarBotonMenos();
  return true;
}
