'use strict';
/* Linea verde de actualizacion (debajo del encabezado).
 * Cada vez que el programa habla con la base (↻, actualizacion automatica,
 * envio de la cola) se ve una linea fina con el porcentaje. Es solo un
 * indicador: no bloquea nada. Cuenta los pedidos a /api/gas/ en curso. */
(function () {
  const est = { activos: 0, total: 0, hechos: 0, pct: 0, el: null, rel: null, txt: null, tick: null, fin: null };

  function crear() {
    if (est.el) return true;
    const h = document.getElementById('header');
    if (!h) return false;
    const st = document.createElement('style');
    st.textContent =
      '#sync-barra{position:relative;height:4px;background:transparent;transition:background .3s}' +
      '#sync-barra.activa{background:#E8F5E9}' +
      '#sync-barra .sync-rel{height:100%;width:0;background:#2E7D32;transition:width .25s ease;opacity:0}' +
      '#sync-barra.activa .sync-rel{opacity:1}' +
      '#sync-barra .sync-txt{position:absolute;right:14px;top:5px;font-size:11px;color:#2E7D32;background:#fff;' +
      'padding:0 6px;border-radius:8px;opacity:0;transition:opacity .3s;pointer-events:none;z-index:5}' +
      '#sync-barra.activa .sync-txt{opacity:.95}';
    document.head.appendChild(st);
    const w = document.createElement('div');
    w.id = 'sync-barra';
    w.title = 'Actualización con la base de datos';
    w.innerHTML = '<div class="sync-rel"></div><span class="sync-txt"></span>';
    h.insertAdjacentElement('afterend', w);
    est.el = w; est.rel = w.firstChild; est.txt = w.lastChild;
    return true;
  }

  function pintar() {
    if (!crear()) return;
    est.el.classList.add('activa');
    est.rel.style.width = est.pct + '%';
    est.txt.textContent = est.activos ? 'Actualizando… ' + Math.round(est.pct) + '%' : '✓ Actualizado 100%';
  }

  function inicio() {
    if (est.activos === 0) {
      clearTimeout(est.fin);
      est.total = 0; est.hechos = 0; est.pct = 3;
      clearInterval(est.tick);
      // Avanza despacio mientras espera respuesta, sin pasar el siguiente tramo.
      est.tick = setInterval(() => {
        const tope = Math.min(97, 100 * (est.hechos + 0.9) / Math.max(1, est.total));
        if (est.pct < tope) { est.pct += (tope - est.pct) * 0.08; pintar(); }
      }, 200);
    }
    est.activos++; est.total++;
    pintar();
  }

  function fin() {
    est.activos = Math.max(0, est.activos - 1);
    est.hechos++;
    est.pct = Math.max(est.pct, 100 * est.hechos / Math.max(1, est.total) * (est.activos ? 0.97 : 1));
    if (!est.activos) {
      clearInterval(est.tick);
      est.pct = 100;
      pintar();
      est.fin = setTimeout(() => { if (!est.activos && est.el) est.el.classList.remove('activa'); }, 1200);
    } else {
      pintar();
    }
  }

  const fetchOriginal = window.fetch.bind(window);
  window.fetch = function (url, opts) {
    const esBase = typeof url === 'string' && url.indexOf('/api/gas/') === 0;
    if (!esBase) return fetchOriginal(url, opts);
    inicio();
    const p = fetchOriginal(url, opts);
    p.then(fin, fin);   // el servidor local contesta recien cuando la base respondio
    return p;
  };
})();
