'use strict';

// ── Alcos Asistencia PC ──────────────────────────────────────────────────
// Programa con SU PROPIA VENTANA (ya no usa el navegador). Por dentro levanta
// un servidor local (server/app.js) que sirve la interfaz y guarda en disco.
//  - Cerrar la ventana (X) NO cierra el programa: queda trabajando en segundo
//    plano (icono junto al reloj) para seguir enviando la cola y recibiendo lo
//    nuevo. Clic en el icono = vuelve la ventana.
//  - Salir de verdad: icono de la bandeja → "Salir", o "Cerrar programa" en el menú ⚙.
//  - Abrir el programa otra vez (doble clic) solo trae la ventana al frente.

const { app, BrowserWindow, Tray, Menu, shell, nativeImage } = require('electron');
const { autoUpdater } = require('electron-updater');
const path = require('path');

const { startServer } = require('./server/app');

const PORT = 4200;
const APP_URL = `http://localhost:${PORT}`;
const ICONO = path.join(__dirname, 'build', 'icon.png');

let tray = null;
let server = null;
let win = null;
let saliendo = false;          // true = cierre de verdad (Salir / actualizar)
let avisoSegundoPlano = false; // el globo "sigue trabajando" se muestra una sola vez

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => mostrarVentana());

  app.whenReady().then(() => {
    // Lo que la pagina guarda en disco (cola de envio, borradores, datos para abrir
    // al instante) va a la carpeta de datos del programa de este usuario de Windows.
    server = startServer(PORT, { dirDatos: path.join(app.getPath('userData'), 'datos') });
    // Con ventana propia el programa no se cierra por "falta de pestañas":
    // se cierra solo con Salir o con "Cerrar programa".
    server.onSinPestanas(() => {});
    server.onCerrarPrograma(() => salir());

    Menu.setApplicationMenu(null);
    createTray();
    crearVentana();
    setupAutoUpdater();
  });

  // Ventana cerrada (X) = segundo plano; el programa sigue vivo en la bandeja.
  app.on('window-all-closed', () => {});
  app.on('before-quit', () => { saliendo = true; });
}

// ── Ventana propia ────────────────────────────────────────────────────────

function crearVentana() {
  const icon = nativeImage.createFromPath(ICONO);
  win = new BrowserWindow({
    width: 1440,
    height: 880,
    minWidth: 1000,
    minHeight: 600,
    show: false,
    title: 'Alcos Asistencia PC',
    icon: icon.isEmpty() ? undefined : icon,
    autoHideMenuBar: true,
    backgroundColor: '#F5F5F5',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      // Escondida en segundo plano sigue enviando la cola y leyendo lo nuevo a tiempo.
      backgroundThrottling: false
    }
  });
  win.once('ready-to-show', () => { win.maximize(); win.show(); });

  // Enlaces externos (GitHub, etc.) se abren en el navegador, no dentro del programa.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (!url.startsWith(APP_URL)) shell.openExternal(url);
    return { action: 'deny' };
  });

  // X = esconder (sigue trabajando), salvo que se este saliendo de verdad.
  win.on('close', e => {
    if (saliendo) return;
    e.preventDefault();
    win.hide();
    if (!avisoSegundoPlano && tray && process.platform === 'win32') {
      avisoSegundoPlano = true;
      try {
        tray.displayBalloon({
          title: 'Alcos Asistencia sigue trabajando',
          content: 'Se cerró la ventana, pero el programa sigue enviando y recibiendo datos. Clic en este ícono para volver a abrirla.'
        });
      } catch (err) { /* sin globo: no pasa nada */ }
    }
  });
  win.on('closed', () => { win = null; });

  cargarPagina();
  // Si el servidor local todavia no estaba listo, se reintenta.
  win.webContents.on('did-fail-load', () => setTimeout(cargarPagina, 700));
}

function cargarPagina() {
  if (win && !win.isDestroyed()) win.loadURL(APP_URL).catch(() => {});
}

function mostrarVentana() {
  if (!win || win.isDestroyed()) { crearVentana(); return; }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function salir() {
  saliendo = true;
  app.quit();
}

// ── Bandeja del sistema ───────────────────────────────────────────────────

function createTray() {
  const icon = nativeImage.createFromPath(ICONO);
  tray = new Tray(icon.isEmpty() ? nativeImage.createEmpty() : icon);
  tray.setToolTip('Alcos Asistencia PC');

  const contextMenu = Menu.buildFromTemplate([
    { label: 'Abrir', click: () => mostrarVentana() },
    { label: 'Buscar actualizaciones', click: () => { autoUpdater.checkForUpdates().catch(() => {}); } },
    { type: 'separator' },
    { label: 'Salir', click: () => salir() }
  ]);

  tray.setContextMenu(contextMenu);
  tray.on('click', () => mostrarVentana());
}

// ── Auto-update (GitHub releases) ─────────────────────────────────────────
// El estado de la actualización se expone vía el servidor local (server/app.js)
// para que la página lo muestre con su banner.

function setupAutoUpdater() {
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.logger = null;

  autoUpdater.on('checking-for-update', () => server.setUpdateStatus('checking'));
  autoUpdater.on('update-available', info => server.setUpdateStatus('available:' + info.version));
  autoUpdater.on('update-not-available', () => server.setUpdateStatus('not-available'));
  autoUpdater.on('download-progress', info => server.setUpdateStatus('downloading:' + Math.round(info.percent)));
  autoUpdater.on('update-downloaded', () => server.setUpdateStatus('downloaded'));
  autoUpdater.on('error', err => server.setUpdateStatus('error:' + (err.message || 'desconocido')));

  // Si checkForUpdates/downloadUpdate fallan antes de disparar sus eventos
  // (sin empaquetar, sin conexión a GitHub), se informa igual el error.
  const reportarError = err => server.setUpdateStatus('error:' + (err && err.message ? err.message : 'desconocido'));
  server.onCheckForUpdates(() => autoUpdater.checkForUpdates().catch(reportarError));
  server.onDownloadUpdate(() => autoUpdater.downloadUpdate().catch(reportarError));
  // Instala sin asistente y vuelve a abrir el programa ya actualizado.
  server.onInstallUpdate(() => { saliendo = true; autoUpdater.quitAndInstall(true, true); });

  setTimeout(() => { autoUpdater.checkForUpdates().catch(() => {}); }, 3000);
}
