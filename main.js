'use strict';

// ── Alcos Asistencia PC ──────────────────────────────────────────────────
// A diferencia de DASHBOARD_PC (que abría su propia ventana Electron),
// este programa NO tiene ventana propia: levanta un servidor local y abre
// la interfaz en el navegador por defecto del sistema. Mientras quede
// alguna pestaña abierta sigue corriendo en segundo plano (ícono de
// bandeja), pero si se cierran todas, el programa se cierra solo (ver
// server/app.js: onSinPestanas) y hay que volver a abrirlo con el ícono.

const { app, Tray, Menu, shell, nativeImage } = require('electron');
const { autoUpdater } = require('electron-updater');
const path = require('path');

const { startServer } = require('./server/app');

const PORT = 4200;
const APP_URL = `http://localhost:${PORT}`;

let tray = null;
let server = null;

// ── Evitar instancias duplicadas ─────────────────────────────────────────
// Si el encargado hace doble clic dos veces, no queremos dos servidores
// peleando por el mismo puerto: la segunda instancia simplemente reabre
// el navegador en la que ya está corriendo.

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    shell.openExternal(APP_URL);
  });

  app.whenReady().then(() => {
    // Esta app vive en la bandeja, sin ventanas ni dock: Electron no tiene
    // "window-all-closed" para esto (nunca abre una BrowserWindow propia),
    // asi que de por si no se cerraria sola nunca. El cierre real pasa por
    // el latido de server/app.js: cuando deja de recibir avisos de que hay
    // alguna pestaña del navegador abierta, dispara onSinPestanas y cerramos.
    app.on('window-all-closed', () => {});

    // Lo que la pagina guarda en disco (cola de envio, borradores, datos para abrir
    // al instante) va a la carpeta de datos del programa de este usuario de Windows.
    server = startServer(PORT, { dirDatos: path.join(app.getPath('userData'), 'datos') });
    server.onSinPestanas(() => app.quit());
    server.onCerrarPrograma(() => app.quit());

    createTray();

    // Abre el navegador automáticamente la primera vez que se ejecuta.
    shell.openExternal(APP_URL);

    setupAutoUpdater();
  });
}

// ── Bandeja del sistema ───────────────────────────────────────────────────

function createTray() {
  const iconPath = path.join(__dirname, 'build', 'icon.png');
  const icon = nativeImage.createFromPath(iconPath);
  tray = new Tray(icon.isEmpty() ? nativeImage.createEmpty() : icon);
  tray.setToolTip('Alcos Asistencia PC');

  const contextMenu = Menu.buildFromTemplate([
    {
      label: 'Abrir',
      click: () => shell.openExternal(APP_URL)
    },
    {
      label: 'Buscar actualizaciones',
      click: () => {
        autoUpdater.checkForUpdates().catch(() => {});
      }
    },
    { type: 'separator' },
    {
      label: 'Salir',
      click: () => {
        app.quit();
      }
    }
  ]);

  tray.setContextMenu(contextMenu);
  tray.on('click', () => shell.openExternal(APP_URL));
}

// ── Auto-update (GitHub releases, igual patrón que DASHBOARD_PC) ─────────
// Como ya no hay ventana Electron para mostrar modales de "nueva versión
// disponible", el estado de la actualización se expone vía el servidor
// local (ver server/app.js) para que la página web en el navegador lo
// muestre con un toast o notificación propia.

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

  // El servidor expone rutas que la web llama para disparar estas acciones.
  // Si checkForUpdates/downloadUpdate rechazan la promesa ANTES de llegar
  // a disparar sus propios eventos (pasa, por ejemplo, corriendo sin
  // empaquetar como ahora, o sin conexión a GitHub), hay que reportar el
  // error igual - si no, el banner de la web queda trabado para siempre
  // en "Buscando actualizaciones...".
  const reportarError = err => server.setUpdateStatus('error:' + (err && err.message ? err.message : 'desconocido'));
  server.onCheckForUpdates(() => autoUpdater.checkForUpdates().catch(reportarError));
  server.onDownloadUpdate(() => autoUpdater.downloadUpdate().catch(reportarError));
  // isSilent=true: no muestra el asistente NSIS (nada que el encargado
  // tenga que clickear). isForceRunAfter=true: vuelve a abrir el programa
  // solo despues de instalar (lo cual dispara el shell.openExternal() de
  // whenReady() de nuevo, abriendo una pestana nueva ya actualizada).
  server.onInstallUpdate(() => autoUpdater.quitAndInstall(true, true));

  // Chequeo automático al iniciar, igual que antes.
  setTimeout(() => {
    autoUpdater.checkForUpdates().catch(() => {});
  }, 3000);
}
