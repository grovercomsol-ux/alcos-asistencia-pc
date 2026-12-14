'use strict';

// Servidor local que sirve la interfaz web (public/) y le da:
//  - /api/gas/:action  relay hacia Google Apps Script (la base);
//  - /api/local        guardado en DISCO de lo que la pagina necesita conservar
//                      (cola de envio, borradores, datos para abrir al instante):
//                      escritura segura (archivo temporal + fsync + renombrar), asi
//                      un corte de luz nunca deja un archivo a medias;
//  - latido de pestañas, version instalada, cierre y auto-update.

const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { callGAS } = require('./gas');
const pkg = require('../package.json');

// Todo va por detras (la pagina nunca espera esta respuesta para seguir): se le da
// tiempo de sobra a Google, que bajo carga puede tardar (lock de hasta 25 s).
const TIMEOUT_GAS_MS = 60000;

// Solo estas claves se pueden guardar (nombres de archivo seguros).
const CLAVE_VALIDA = /^alcos_[a-z0-9_]{1,60}$/;

function prepararDirDatos(dir) {
  try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { /* se reintenta al escribir */ }
  return dir;
}

// Escritura atomica: si se corta la luz a la mitad queda el archivo anterior entero.
function escribirSeguro(archivo, texto) {
  const tmp = archivo + '.tmp';
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeSync(fd, texto, null, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, archivo);
}

function startServer(port, opciones) {
  const dirDatos = prepararDirDatos((opciones && opciones.dirDatos) || path.join(os.homedir(), '.alcos_asistencia', 'datos'));
  const app = express();
  app.use(express.json({ limit: '50mb' }));
  app.use(express.static(path.join(__dirname, '..', 'public')));

  // ── Relay hacia Google Apps Script ───────────────────────────────────
  app.post('/api/gas/:action', async (req, res) => {
    try {
      const result = await callGAS(req.params.action, req.body || {}, TIMEOUT_GAS_MS);
      res.json(result);
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message || String(err) });
    }
  });

  // ── Guardado en disco ────────────────────────────────────────────────
  // GET /api/local -> { clave: { t, v } } de todo lo guardado (al abrir la pagina).
  app.get('/api/local', (req, res) => {
    const todo = {};
    try {
      fs.readdirSync(dirDatos).forEach(nombre => {
        const m = /^(alcos_[a-z0-9_]+)\.json$/.exec(nombre);
        if (!m) return;
        try {
          const d = JSON.parse(fs.readFileSync(path.join(dirDatos, nombre), 'utf8'));
          if (d && typeof d.v === 'string') todo[m[1]] = { t: Number(d.t) || 0, v: d.v };
        } catch (e) { /* archivo danado: se ignora (el navegador tiene su copia) */ }
      });
    } catch (e) { /* carpeta vacia o inexistente */ }
    res.set('Cache-Control', 'no-store');
    res.json(todo);
  });

  // PUT /api/local/:clave  { t, v } -> se graba solo si es mas nuevo que lo que hay.
  app.put('/api/local/:clave', (req, res) => {
    const clave = req.params.clave;
    const b = req.body || {};
    if (!CLAVE_VALIDA.test(clave) || typeof b.v !== 'string') return res.status(400).json({ ok: false, error: 'Dato invalido' });
    const archivo = path.join(dirDatos, clave + '.json');
    try {
      let tActual = 0;
      try { tActual = Number(JSON.parse(fs.readFileSync(archivo, 'utf8')).t) || 0; } catch (e) { tActual = 0; }
      const t = Number(b.t) || Date.now();
      if (t >= tActual) {
        prepararDirDatos(dirDatos);
        escribirSeguro(archivo, JSON.stringify({ t, v: b.v }));
      }
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message || String(err) });
    }
  });

  // ── Latido de pestañas abiertas (para saber cuando cerrar el programa) ─
  // El programa abre el navegador externo, asi que no hay forma nativa de saber
  // si quedan pestañas. Cada pestaña avisa cada 10 s y, al cerrarse, manda
  // "cerrando". El navegador frena los relojes de las pestañas en segundo plano
  // (hasta 1 aviso por minuto), por eso sin el aviso de cierre se espera 3 min.
  const UMBRAL_TRAS_CERRAR_MS = 25000;
  const UMBRAL_SIN_LATIDOS_MS = 3 * 60000;
  let ultimoLatido = Date.now();
  let ultimoCierre = 0;
  let onSinPestanasCb = () => {};
  let avisoYaEnviado = false;

  app.post('/api/latido', (req, res) => {
    ultimoLatido = Date.now();
    avisoYaEnviado = false;
    res.json({ ok: true });
  });

  app.post('/api/cerrando', (req, res) => {
    ultimoCierre = Date.now();
    res.json({ ok: true });
  });

  setInterval(() => {
    if (avisoYaEnviado) return;
    const ahora = Date.now();
    const cerro = ultimoCierre > ultimoLatido && ahora - ultimoCierre > UMBRAL_TRAS_CERRAR_MS;
    if (cerro || ahora - ultimoLatido > UMBRAL_SIN_LATIDOS_MS) {
      avisoYaEnviado = true;
      onSinPestanasCb();
    }
  }, 5000);

  // ── Version instalada ────────────────────────────────────────────────
  app.get('/api/version', (req, res) => {
    res.json({ version: pkg.version });
  });

  // ── Cerrar programa a mano (boton en la web, ademas de "Salir" en la
  // bandeja y del cierre automatico por falta de pestañas) ─────────────
  let onCerrarProgramaCb = () => {};
  app.post('/api/cerrar-programa', (req, res) => {
    res.json({ ok: true });
    onCerrarProgramaCb();
  });

  // ── Estado de actualización ──────────────────────────────────────────
  // main.js escribe acá el último estado que reportó electron-updater;
  // la web lo consulta por polling simple para mostrar un aviso.
  let updateStatus = 'idle';
  let onCheckCb = () => {};
  let onDownloadCb = () => {};
  let onInstallCb = () => {};

  app.get('/api/update/status', (req, res) => {
    res.json({ status: updateStatus });
  });

  app.post('/api/update/check', (req, res) => {
    onCheckCb();
    res.json({ ok: true });
  });

  app.post('/api/update/download', (req, res) => {
    onDownloadCb();
    res.json({ ok: true });
  });

  app.post('/api/update/install', (req, res) => {
    onInstallCb();
    res.json({ ok: true });
  });

  const server = app.listen(port, '127.0.0.1');

  return {
    setUpdateStatus: s => { updateStatus = s; },
    onCheckForUpdates: cb => { onCheckCb = cb; },
    onDownloadUpdate: cb => { onDownloadCb = cb; },
    onInstallUpdate: cb => { onInstallCb = cb; },
    onSinPestanas: cb => { onSinPestanasCb = cb; },
    onCerrarPrograma: cb => { onCerrarProgramaCb = cb; },
    dirDatos,
    close: () => server.close()
  };
}

module.exports = { startServer };
