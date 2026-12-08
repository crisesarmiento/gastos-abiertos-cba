/* Gastos abiertos de Córdoba — HTML/CSS/JS plano, sin dependencias.
   Lee data/gastos.json y data/meta.json y calcula todo en el navegador. */
(function () {
  'use strict';

  // ---------- Utilidades ----------
  var $ = function (id) { return document.getElementById(id); };
  var esc = function (s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  };
  var nfARS = new Intl.NumberFormat('es-AR', { style: 'currency', currency: 'ARS', maximumFractionDigits: 0 });
  var nf0 = new Intl.NumberFormat('es-AR', { maximumFractionDigits: 0 });
  var nf2 = new Intl.NumberFormat('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  var nfPct = new Intl.NumberFormat('es-AR', { style: 'percent', minimumFractionDigits: 1, maximumFractionDigits: 1 });
  var MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];

  var METRICS = {
    devengado: { label: 'Devengado', f: 'd' },
    pagado: { label: 'Pagado', f: 'g' },
    vigente: { label: 'Presupuesto vigente', f: 'v' },
    compromiso: { label: 'Compromiso', f: 'c' }
  };
  var TIPOS = { AC: 'Administración Central (AC)', EMAEE: 'Entes descentralizados (EMAEE)' };

  // Los montos viven como BigInt en centavos. Solo se pasan a texto al mostrarlos.
  // Pesos exactos: parte entera y centavos por separado, sin dividir como float.
  function money(v) {
    if (v == null) return 's/d';
    var neg = v < 0n, a = neg ? -v : v;
    var cents = a % 100n;
    return (neg ? '-' : '') + '$ ' + nf0.format(a / 100n) + ',' + (cents < 10n ? '0' : '') + cents.toString();
  }
  // Resumen para títulos (billones/millones): acá sí alcanza un float, es solo para mostrar.
  function compact(v) {
    if (v == null) return 'n/d';
    var p = Number(v) / 100, a = Math.abs(p);
    if (a >= 1e12) return '$ ' + nf2.format(p / 1e12) + ' billones';
    if (a >= 1e6) return '$ ' + nf0.format(p / 1e6) + ' millones';
    return money(v);
  }
  // Convierte un monto del JSON (entero en centavos) a BigInt; falla si no es entero seguro.
  function toCents(x) {
    if (x == null) return null;
    if (typeof x !== 'number' || !Number.isSafeInteger(x)) throw new Error('monto no entero en centavos: ' + x);
    return BigInt(x);
  }
  function ratio(a, b) { return b ? Number(a) / Number(b) : null; }
  function cmp(a, b) { return a > b ? 1 : (a < b ? -1 : 0); }
  function fechaLarga(iso) {
    var p = iso.split('-');
    return parseInt(p[2], 10) + ' de ' + MESES[parseInt(p[1], 10) - 1] + ' de ' + p[0];
  }
  function fechaCorta(iso) { var p = iso.split('-'); return p[2] + '/' + p[1] + '/' + p[0]; }

  // Suma en centavos enteros (BigInt); devuelve null si ninguna fila tiene dato (p. ej. compromiso en EMAEE).
  function sum(rows, f) {
    var s = 0n, any = false;
    for (var i = 0; i < rows.length; i++) {
      var x = rows[i][f];
      if (x != null) { s += x; any = true; }
    }
    return any ? s : null;
  }

  // ---------- Estado ----------
  var DATA = [], META = null, YEARS = [];
  var state = {
    tab: 'anual', tipo: 'AC', ejercicio: 2025, jur: '', unidad: '', programa: '', partida: '',
    metric: 'devengado', compare: false, dim: 'jur', n: 10,
    sortKey: 'd', sortDir: -1, page: 0, pageSize: 25, detailAll: false,
    mkMode: '', mkOn: false, mkTipos: null
  };
  var TABS = ['anual', 'top', 'detalle', 'prov'];

  function readHash() {
    var p = new URLSearchParams(location.hash.replace(/^#/, ''));
    var g = function (k) { return p.get(k); };
    if (TABS.indexOf(g('vista')) >= 0) state.tab = g('vista');
    if (g('tipo') === 'AC' || g('tipo') === 'EMAEE') state.tipo = g('tipo');
    if (g('ejercicio') && YEARS.indexOf(+g('ejercicio')) >= 0) state.ejercicio = +g('ejercicio');
    ['jur', 'unidad', 'programa', 'partida'].forEach(function (k) { if (g(k)) state[k] = g(k); });
    if (METRICS[g('metrica')]) state.metric = g('metrica');
    state.detailAll = g('todas') === '1';
    if (g('comparar') === '1') state.compare = true;
    if (['jur', 'unidad', 'programa', 'partida'].indexOf(g('agrupar')) >= 0) state.dim = g('agrupar');
    if ([10, 20, 50].indexOf(+g('top')) >= 0) state.n = +g('top');
    // Capa de marcas: marcas=off|error (pruebas de aislamiento) o marcas=1 (filtro «Con marcas» encendido).
    state.mkMode = (g('marcas') === 'off' || g('marcas') === 'error') ? g('marcas') : '';
    state.mkOn = g('marcas') === '1';
    state.mkTipos = p.has('marcas_tipos') ? g('marcas_tipos').split(',').filter(Boolean) : null; // vacío = ninguna casilla
  }
  function writeHash() {
    var p = new URLSearchParams();
    p.set('vista', state.tab); p.set('tipo', state.tipo); p.set('ejercicio', state.ejercicio);
    ['jur', 'unidad', 'programa', 'partida'].forEach(function (k) { if (state[k]) p.set(k, state[k]); });
    p.set('metrica', state.metric);
    if (state.detailAll) p.set('todas', '1');
    if (state.compare) p.set('comparar', '1');
    p.set('agrupar', state.dim); p.set('top', state.n);
    if (state.mkMode) p.set('marcas', state.mkMode);
    else if (state.mkOn) { p.set('marcas', '1'); if (state.mkTipos) p.set('marcas_tipos', state.mkTipos.join(',')); }
    history.replaceState(null, '', '#' + p.toString());
  }

  // ---------- Filtros en cascada ----------
  function select(opts) {
    return DATA.filter(function (r) {
      return (opts.t == null || r.t === opts.t) &&
        (opts.y == null || r.y === opts.y) &&
        (!opts.jur || r.jc === opts.jur) &&
        (!opts.unidad || r.u === opts.unidad) &&
        (!opts.programa || r.p === opts.programa) &&
        (!opts.partida || r.pc === opts.partida);
    });
  }
  function unique(rows, keyFn, labelFn) {
    var m = new Map();
    rows.forEach(function (r) { var k = keyFn(r); if (!m.has(k)) m.set(k, labelFn(r)); });
    return Array.from(m, function (e) { return { v: e[0], l: e[1] }; })
      .sort(function (a, b) { return a.l.localeCompare(b.l, 'es', { numeric: true }); });
  }
  function fill(el, items, allLabel, current) {
    var ok = !current || items.some(function (i) { return i.v === current; });
    var html = '<option value="">' + esc(allLabel) + ' (' + items.length + ')</option>' +
      items.map(function (i) {
        return '<option value="' + esc(i.v) + '" title="' + esc(i.l) + '">' + esc(i.l) + '</option>';
      }).join('');
    el.innerHTML = html;
    el.value = ok ? current : '';
    return ok ? current : '';
  }
  function syncFilters() {
    var base = select({ t: state.tipo, y: state.ejercicio });
    state.jur = fill($('f-jur'), unique(base, function (r) { return r.jc; }, function (r) { return r.jc + ' · ' + r.jn; }), 'Todas', state.jur);
    var r2 = select({ t: state.tipo, y: state.ejercicio, jur: state.jur });
    state.unidad = fill($('f-unidad'), unique(r2, function (r) { return r.u; }, function (r) { return r.u; }), 'Todas', state.unidad);
    var r3 = select({ t: state.tipo, y: state.ejercicio, jur: state.jur, unidad: state.unidad });
    state.programa = fill($('f-programa'), unique(r3, function (r) { return r.p; }, function (r) { return r.p; }), 'Todos', state.programa);
    var r4 = select({ t: state.tipo, y: state.ejercicio, jur: state.jur, unidad: state.unidad, programa: state.programa });
    state.partida = fill($('f-partida'), unique(r4, function (r) { return r.pc; }, function (r) { return r.pc + ' · ' + r.pn; }), 'Todas', state.partida);
  }
  function filtersActive() { return !!(state.jur || state.unidad || state.programa || state.partida); }
  function currentRows() {
    return select({ t: state.tipo, y: state.ejercicio, jur: state.jur, unidad: state.unidad, programa: state.programa, partida: state.partida });
  }

  // ---------- Render ----------
  function isPartial(y, t) {
    var c = META.cortes[t + '-' + y];
    return !!c && c.slice(5) !== '12-31';
  }

  function renderStatus() {
    var c = META.cortes[state.tipo + '-' + state.ejercicio];
    var txt = c ? fechaLarga(c) + (isPartial(state.ejercicio, state.tipo) ? ' (ejercicio parcial)' : ' (cierre del ejercicio)') : 'sin dato';
    $('st-corte').textContent = txt + ' · ' + state.tipo + ' ' + state.ejercicio;
    [$('st-fuente'), $('ft-fuente')].forEach(function (a) { a.href = META.fuente; a.textContent = META.fuente.replace(/^https?:\/\//, ''); });
    $('st-atrib').textContent = META.atribucion;
    $('ft-atrib').textContent = 'Atribución: ' + META.atribucion;

    var parts = [];
    YEARS.forEach(function (y) {
      var c2 = META.cortes['AC-' + y];
      if (c2 && c2.slice(5) !== '12-31') parts.push('El ejercicio ' + y + ' es parcial: sus montos son acumulados hasta el ' + fechaCorta(c2) + ' y no son comparables con ejercicios completos.');
    });
    var av = $('aviso-parcial');
    av.hidden = !parts.length;
    av.innerHTML = parts.length ? '<strong>Ejercicios parciales.</strong> ' + esc(parts.join(' ')) : '';
  }

  function renderSelection() {
    var names = [];
    function label(sel, all) { var o = $(sel).selectedOptions[0]; return o && o.value ? o.textContent : all; }
    names.push('<b>' + esc(state.tipo) + '</b>', 'ejercicio <b>' + state.ejercicio + '</b>');
    names.push(esc(label('f-jur', 'todas las jurisdicciones')));
    if (state.unidad) names.push(esc(label('f-unidad', '')));
    if (state.programa) names.push(esc(label('f-programa', '')));
    if (state.partida) names.push(esc(label('f-partida', '')));
    $('selection').innerHTML = 'Mostrando: ' + names.join(' · ') + '. Montos en pesos corrientes, sin ajuste por inflación.';
  }

  function renderKpis(rows) {
    var order = ['vigente', 'compromiso', 'devengado', 'pagado'];
    var tot = {};
    order.forEach(function (k) { tot[k] = sum(rows, METRICS[k].f); });
    var html = order.map(function (k) {
      var v = tot[k];
      var sub = v == null ? 'No informado para este tipo' : money(v);
      return '<div class="kpi' + (k === state.metric ? ' is-active' : '') + '" data-k="' + k + '">' +
        '<div class="kpi-name">' + METRICS[k].label + '</div>' +
        '<div class="kpi-val">' + esc(compact(v)) + '</div>' +
        '<div class="kpi-sub">' + esc(sub) + '</div></div>';
    }).join('');
    var ej = tot.vigente ? ratio(tot.devengado, tot.vigente) : null;
    html += '<div class="kpi" data-k="ejecucion"><div class="kpi-name">Ejecución (devengado / vigente)</div>' +
      '<div class="kpi-val">' + (ej == null ? 'n/d' : esc(nfPct.format(ej))) + '</div>' +
      '<div class="kpi-sub">' + rows.length + ' filas</div></div>';
    $('kpis').innerHTML = html;
  }

  function metricAvailability() {
    // En Detalle, Compromiso queda disponible también para EMAEE: se ve «n/d» (no informado), nunca 0.
    var inDetail = state.tab === 'detalle';
    var avail = state.tipo === 'AC' || inDetail;
    var radio = document.querySelector('input[name="metric"][value="compromiso"]');
    radio.disabled = !avail;
    if (!avail && state.metric === 'compromiso') state.metric = 'devengado';
    var cmp = state.compare && !filtersActive();
    var hint = '';
    if (state.tipo !== 'AC' && !cmp) hint = inDetail ? 'Compromiso no está informado para EMAEE: en Detalle se ve «n/d».' : 'Compromiso no está informado para EMAEE.';
    $('metric-hint').textContent = hint;
    document.querySelector('input[name="metric"][value="' + state.metric + '"]').checked = true;
  }

  // --- Total anual ---
  function renderAnnual() {
    var f = METRICS[state.metric].f;
    var cmpBox = $('f-compare');
    var blocked = filtersActive();
    cmpBox.disabled = blocked;
    cmpBox.checked = state.compare && !blocked;
    $('compare-hint').textContent = blocked
      ? 'La comparación AC vs EMAEE solo está disponible sin filtros de jurisdicción, unidad, programa o partida (los códigos son distintos entre AC y EMAEE).'
      : '';
    var tipos = (state.compare && !blocked) ? ['AC', 'EMAEE'] : [state.tipo];
    var f4 = { jur: state.jur, unidad: state.unidad, programa: state.programa, partida: state.partida };

    var data = YEARS.map(function (y) {
      return {
        y: y,
        vals: tipos.map(function (t) {
          var rows = select({ t: t, y: y, jur: f4.jur, unidad: f4.unidad, programa: f4.programa, partida: f4.partida });
          return { t: t, v: rows.length ? sum(rows, f) : (sum([], f)), rows: rows, partial: isPartial(y, t) };
        })
      };
    });
    var max = 0n;
    data.forEach(function (g) { g.vals.forEach(function (x) { if (x.v != null && x.v > max) max = x.v; }); });

    var chart = $('chart');
    chart.style.setProperty('--n', YEARS.length);
    chart.innerHTML = data.map(function (g) {
      return '<div class="grp">' + g.vals.map(function (x) {
        var pct = max > 0n && x.v != null ? Number(x.v) / Number(max) * 86 : 0; // float solo para el alto de la barra
        var cls = 'bar t-' + x.t + (x.partial ? ' is-partial' : '') + (g.y === state.ejercicio && x.t === state.tipo ? ' is-sel' : '');
        return '<div class="bar-wrap" title="' + esc(x.t + ' ' + g.y + ': ' + money(x.v)) + '">' +
          '<div class="bar-val">' + esc(compact(x.v)) + '</div>' +
          (x.v == null ? '' : '<div class="' + cls + '" style="height:' + pct.toFixed(2) + '%"></div>') + '</div>';
      }).join('') + '</div>';
    }).join('');

    // Etiquetas del eje (se agregan tras el gráfico)
    var old = document.getElementById('xlabels');
    if (old) old.remove();
    var xl = document.createElement('div');
    xl.className = 'xlabels'; xl.id = 'xlabels'; xl.style.setProperty('--n', YEARS.length);
    xl.innerHTML = YEARS.map(function (y) {
      var c = META.cortes[tipos[0] + '-' + y];
      return '<div>' + y + '<small>' + (c ? (isPartial(y, tipos[0]) ? 'parcial al ' : 'cierre ') + fechaCorta(c) : '') + '</small></div>';
    }).join('');
    chart.insertAdjacentElement('afterend', xl);

    var anyPartial = data.some(function (g) { return g.vals.some(function (x) { return x.partial; }); });
    $('legend').innerHTML =
      tipos.map(function (t) { return '<span><i class="' + (t === 'AC' ? 'l-ac' : 'l-em') + '"></i>' + esc(TIPOS[t]) + '</span>'; }).join('') +
      (anyPartial ? '<span><i class="l-par"></i>Ejercicio parcial (acumulado a la fecha de corte)</span>' : '') +
      '<span><i class="l-sel"></i>Ejercicio elegido en filtros</span>' +
      '<span>Métrica: <b>' + esc(METRICS[state.metric].label) + '</b></span>';

    // Texto alternativo + tabla
    var alt = data.map(function (g) {
      return g.y + ': ' + g.vals.map(function (x) { return x.t + ' ' + money(x.v); }).join(', ');
    }).join('. ');
    $('chart-alt').textContent = 'Gráfico de barras de ' + METRICS[state.metric].label + ' por ejercicio. ' + alt;

    var head = '<tr><th scope="col">Ejercicio</th>' + tipos.map(function (t) {
      return '<th scope="col" class="num">' + t + ' · ' + esc(METRICS[state.metric].label) + '</th><th scope="col" class="num">' + t + ' · % ejecución</th>';
    }).join('') + '</tr>';
    var body = data.map(function (g) {
      return '<tr><th scope="row">' + g.y + (g.vals[0].partial ? ' (parcial)' : '') + '</th>' + g.vals.map(function (x) {
        var vig = sum(x.rows, 'v'), dev = sum(x.rows, 'd');
        var ej = vig ? ratio(dev, vig) : null;
        return '<td class="num">' + esc(money(x.v)) + '</td><td class="num">' + (ej == null ? 'n/d' : esc(nfPct.format(ej))) + '</td>';
      }).join('') + '</tr>';
    }).join('');
    $('annual-table').innerHTML = '<caption>Total por ejercicio en pesos corrientes. % ejecución = devengado / presupuesto vigente.</caption><thead>' + head + '</thead><tbody>' + body + '</tbody>';
  }

  // --- Top ---
  var DIMS = {
    jur: { label: 'Jurisdicción', key: function (r) { return r.jc; }, name: function (r) { return r.jc + ' · ' + r.jn; }, sub: null },
    unidad: { label: 'Unidad', key: function (r) { return r.jc + '|' + r.u; }, name: function (r) { return r.u; }, sub: function (r) { return r.jn; } },
    programa: { label: 'Programa', key: function (r) { return r.p; }, name: function (r) { return r.p; }, sub: null },
    partida: { label: 'Partida', key: function (r) { return r.pc; }, name: function (r) { return r.pc + ' · ' + r.pn; }, sub: null }
  };
  function renderTop(rows) {
    var f = METRICS[state.metric].f, dim = DIMS[state.dim];
    var total = sum(rows, f);
    var host = $('top-body');
    if (!rows.length) { host.innerHTML = '<p class="empty">No hay filas para este filtro.</p>'; return; }
    if (total == null) { host.innerHTML = '<p class="empty">' + esc(METRICS[state.metric].label) + ' no está informado para ' + esc(state.tipo) + '. Elegí otra métrica.</p>'; return; }
    var m = new Map();
    rows.forEach(function (r) {
      var k = dim.key(r), e = m.get(k);
      if (!e) { e = { name: dim.name(r), sub: dim.sub ? dim.sub(r) : '', v: 0n, n: 0 }; m.set(k, e); }
      e.v += r[f] || 0n; e.n++;
    });
    var all = Array.from(m.values()).sort(function (a, b) { return cmp(b.v, a.v); });
    var top = all.slice(0, state.n);
    var topSum = top.reduce(function (s, e) { return s + e.v; }, 0n);
    var max = top.length ? top[0].v : 0n;
    var body = top.map(function (e, i) {
      var share = total ? Number(e.v) / Number(total) : 0; // float solo para mostrar el porcentaje
      return '<tr><td class="pos">' + (i + 1) + '</td>' +
        '<th scope="row" class="name">' + esc(e.name) + (e.sub ? '<small>' + esc(e.sub) + '</small>' : '') + '</th>' +
        '<td class="barcell"><div class="meter t-' + state.tipo + '" aria-hidden="true"><i style="width:' + (max ? (Number(e.v) / Number(max) * 100).toFixed(1) : 0) + '%"></i></div></td>' +
        '<td class="num">' + esc(money(e.v)) + '</td><td class="num">' + esc(nfPct.format(share)) + '</td></tr>';
    }).join('');
    host.innerHTML = '<div class="table-scroll"><table class="rank">' +
      '<caption>Top ' + top.length + ' de ' + all.length + ' por ' + esc(dim.label.toLowerCase()) + ' · ' + esc(METRICS[state.metric].label) + ' · ' + state.tipo + ' ' + state.ejercicio + '</caption>' +
      '<thead><tr><th scope="col" class="num">#</th><th scope="col">' + esc(dim.label) + '</th><th scope="col"><span class="sr-only">Proporción</span></th>' +
      '<th scope="col" class="num">' + esc(METRICS[state.metric].label) + '</th><th scope="col" class="num">% del total</th></tr></thead>' +
      '<tbody>' + body + '</tbody>' +
      '<tfoot><tr><th scope="row" colspan="3">Total del filtro (' + all.length + ' ' + esc(dim.label.toLowerCase()) + (all.length === 1 ? '' : 's') + ')</th><td class="num">' + esc(money(total)) + '</td><td class="num">100,0 %</td></tr></tfoot>' +
      '</table></div>' +
      '<p class="rank-sum">El top ' + top.length + ' concentra ' + esc(nfPct.format(total ? Number(topSum) / Number(total) : 0)) + ' del total filtrado. El porcentaje es sobre el total del ejercicio, tipo y filtros elegidos.</p>';
  }

  // --- Detalle ---
  // Montos en pesos enteros (por defecto) o con centavos («Ver todas»). Todo con BigInt.
  // Redondeo al peso más cercano, mitades hacia afuera del cero (p. ej. 808.490,50 → 808.491).
  function moneyWhole(v) {
    if (v == null) return 's/d';
    var neg = v < 0n, a = neg ? -v : v;
    return (neg ? '-' : '') + '$ ' + nf0.format((a + 50n) / 100n);
  }
  // Texto de un monto de una fila: «n/d» si la fuente no informa compromiso de EMAEE, «s/d» si falta otro dato.
  function amountText(r, k, all) {
    var v = r[k];
    if (v == null) return (k === 'c' && r.t === 'EMAEE') ? 'n/d' : 's/d';
    return all ? money(v) : moneyWhole(v);
  }
  // % del vigente = métrica ÷ vigente. «—» si el vigente es 0 o no está informado, o si falta la métrica.
  function pctText(r, f) {
    var m = r[f], v = r.v;
    if (m == null || v == null || v === 0n) return '—';
    return nfPct.format(ratio(m, v)); // float solo para mostrar el porcentaje
  }
  // Clave única de fila (#23): códigos, no nombres, y nunca el índice del array.
  function rowKey(r) { return [r.t, r.y, r.jc, r.u, r.p, r.pc, r.fc, r.nc].join('|'); }
  // «código · nombre»; sin código queda solo el nombre.
  function codeName(c, n) { return c && n ? c + ' · ' + n : (c || n); }
  // Nombre crudo opcional (contrato para #9): se ve solo si viene en los datos y difiere del mostrado.
  var RAW = { jn: ['jnr', 'jn'], u: ['ur', 'u'], p: ['pr', 'p'], pn: ['pnr', 'pn'] };
  function rawName(r, k) {
    var x = RAW[k];
    var raw = x ? r[x[0]] : null;
    return (raw != null && raw !== '' && raw !== r[x[1]]) ? String(raw) : '';
  }
  function rawLine(r, k) {
    var raw = rawName(r, k);
    return raw ? '<small class="raw">En la fuente: ' + esc(raw) + '</small>' : '';
  }

  // ---------- Capa de marcas (#14) ----------
  // Un solo componente para PD, E1 y E2. El cálculo de cada tipo lo aportan #13, #15 y #16 en data/marcas.json;
  // acá solo viven el registro (etiqueta, alcance, prioridad, criterio), el render, el filtro y el aislamiento.
  var CRIT = 'https://github.com/crisesarmiento/gastos-abiertos-cba/blob/main/docs/criterios-observaciones.md';
  var ISSUES = 'https://github.com/crisesarmiento/gastos-abiertos-cba/issues';
  var MK_NOTA = 'Esto es una anomalía en los datos, no una acusación.';
  var MK_FALLO = 'Las marcas no se pudieron calcular. Los datos y la búsqueda no cambian.';
  var MREG = {
    PD: { alcance: 'Fila', prio: 0, label: 'Pagado mayor que devengado', filtro: 'Pagado mayor que devengado', url: CRIT + '#pagado-mayor-que-devengado',
      criterio: 'En una misma fila, el pagado es mayor que el devengado.',
      nota: 'En los archivos oficiales, el pagado acumulado de esta fila supera al devengado acumulado. En general se paga lo que ya se devengó, así que lo esperable es que el pagado sea igual o menor. La diferencia puede venir de cómo la fuente registra o corta los datos, y con estos archivos no la podemos explicar. Esto es una anomalía en los datos, no una acusación. Fuente: transparencia.cba.gov.ar, ejecuciones presupuestarias.' },
    E1: { alcance: 'Programa', prio: 1, label: 'Devengado mayor que el vigente', filtro: 'Devengado mayor que el vigente', url: CRIT + '#e1',
      criterio: 'En el programa, la suma del devengado es mayor que la suma del presupuesto vigente (cortes de cierre).' },
    E2: { alcance: 'Programa', prio: 1, label: 'Devengó menos del {u} % del vigente', filtro: 'Devengó menos del {u} % del vigente', url: CRIT + '#e2',
      criterio: 'En el programa, la suma del devengado es menor que el {u} % de la suma del presupuesto vigente (cortes de cierre).' }
  };
  // {u} es el umbral de E2: sale de marcas.json (umbral_e2), no de la UI.
  function mkUmbral() { return MK.umbral == null ? '' : String(MK.umbral).replace('.', ','); }
  function mkT(id, campo) { return String(MREG[id][campo]).replace('{u}', mkUmbral()); }
  var MK = { status: 'idle', umbral: null, activos: [], byRow: new Map(), byProg: new Map(), prog: null, seq: 0, shown: false, uiBuilt: false };

  function progKey(r) { return [r.t, r.y, r.jc, r.p].join('|'); }
  function mkOnNow() { return MK.status === 'ok' && MK.activos.length > 0 && state.tab === 'detalle'; }

  function mkLoad(j) {
    if (!j || j.version !== 1 || !Array.isArray(j.tipos_activos) || !Array.isArray(j.marcas)) throw new Error('marcas.json: estructura inválida');
    j.tipos_activos.forEach(function (id) { if (!MREG[id]) throw new Error('marcas.json: tipo desconocido ' + id); });
    var umbral = null;
    if (j.tipos_activos.indexOf('E2') >= 0) {
      if (typeof j.umbral_e2 !== 'number' || !isFinite(j.umbral_e2) || j.umbral_e2 <= 0 || j.umbral_e2 >= 100) throw new Error('marcas.json: umbral_e2 inválido');
      umbral = j.umbral_e2;
    }
    var byRow = new Map(), byProg = new Map();
    j.marcas.forEach(function (m) {
      var g = m && MREG[m.id];
      if (!g || typeof m.clave !== 'string' || typeof m.calculo !== 'string' || m.alcance !== g.alcance.toLowerCase()) throw new Error('marcas.json: marca inválida');
      if (j.tipos_activos.indexOf(m.id) < 0) return;
      var idx = g.alcance === 'Fila' ? byRow : byProg;
      if (!idx.has(m.clave)) idx.set(m.clave, []);
      idx.get(m.clave).push(m);
    });
    var prog = new Map();
    DATA.forEach(function (r) { var k = progKey(r); if (!prog.has(k)) prog.set(k, []); prog.get(k).push(r); });
    MK.byRow = byRow; MK.byProg = byProg; MK.prog = prog; MK.umbral = umbral; MK.activos = j.tipos_activos.slice().sort(function (x, y) { return (MREG[x].prio - MREG[y].prio) || (x < y ? -1 : 1); }); MK.status = 'ok';
  }
  function mkFail(err) {
    MK.status = 'error';
    if (window.console) console.error(err);
    try { mkSync(null); } catch (e) { /* la línea neutra es lo único que importa */ }
  }

  function mkMarksOf(r) {
    var a = (MK.byRow.get(rowKey(r)) || []).concat(MK.byProg.get(progKey(r)) || []);
    var seen = {};
    return a.filter(function (m) { if (seen[m.id]) return false; seen[m.id] = true; return true; })
      .sort(function (x, y) { return (MREG[x.id].prio - MREG[y.id].prio) || (x.id < y.id ? -1 : 1); });
  }
  function mkLabel(m) { return (m.id === 'E1' && m.sin_vigente === true) ? 'Devengado sin crédito vigente' : mkT(m.id, 'label'); }

  function mkChip(m, r) {
    var g = MREG[m.id], prog = g.alcance === 'Programa';
    var corr = META.corridas && META.corridas[r.t + '-' + r.y];
    var names = corr == null ? [] : [].concat(corr).map(function (s) { return String(s).split('::').pop(); });
    var fuente = names.length ? names.join('; ') : 'archivo de la corrida no informado';
    var alc = prog
      ? '<p class="mk-alc">Programa completo: ' + plural(MK.prog.get(progKey(r)).length, 'fila', 'filas') + ' de la jurisdicción ' + esc(r.jc + ' · ' + r.jn) +
        '. Los montos de este cálculo no cambian con los filtros de Unidad ni de Partida.</p>'
      : '<p class="mk-alc">Esta marca es de esta fila.</p>';
    return '<details class="mk" data-id="' + m.id + '" data-alcance="' + g.alcance.toLowerCase() + '"><summary>' +
      '<span class="sr-only">Marca: </span><span class="mk-ic" aria-hidden="true">ⓘ</span> <span class="mk-al">' + g.alcance + ' ·</span> ' + esc(mkLabel(m)) + '</summary>' +
      '<div class="det">' + alc +
      '<p><strong>Criterio:</strong> ' + esc(mkT(m.id, 'criterio')) + ' <a href="' + g.url + '" target="_blank" rel="noopener noreferrer">Ver el criterio</a></p>' +
      '<p><strong>Cálculo:</strong> ' + esc(m.calculo) + '</p>' +
      '<p>Fuente: ' + esc(fuente) + (m.id === 'E1' ? '. ' : ' · ') + '<a href="' + esc(META.fuente) + '" target="_blank" rel="noopener noreferrer">Portal de Transparencia</a></p>' +
      '<p class="nota">' + esc(g.nota || MK_NOTA) + '</p>' +
      '<p>¿Algo no coincide? <a href="' + ISSUES + '" target="_blank" rel="noopener noreferrer">Avisá en Issues</a></p></div></details>';
  }
  // Hasta 2 marcas a la vista; desde la tercera, botón «+N marca(s) más».
  function mkList(chips) {
    if (chips.length <= 2) return '<div class="mk-list">' + chips.join('') + '</div>';
    var id = 'mkx-' + (++MK.seq), n = chips.length - 2;
    return '<div class="mk-list">' + chips.slice(0, 2).join('') +
      '<button type="button" class="mk-more" aria-expanded="false" aria-controls="' + id + '">+' + n + (n === 1 ? ' marca más' : ' marcas más') + '</button>' +
      '<div class="mk-extra" id="' + id + '" hidden>' + chips.slice(2).join('') + '</div></div>';
  }

  // Todo lo que puede fallar corre acá, antes de tocar la tabla: si falla, Detalle se pinta como siempre.
  function mkPlan(rows) {
    var sel = MK.activos.filter(function (id) { return !state.mkTipos || state.mkTipos.indexOf(id) >= 0; });
    var marks = new Map(), keep = new Set(), nF = 0, progs = new Set(), eF = 0, eProgs = new Set(), pdF = 0, cntRows = {}, cntProgs = {};
    rows.forEach(function (r) {
      var ms = mkMarksOf(r);
      if (!ms.length) { return; }
      ms.forEach(function (m) {
        if (MREG[m.id].alcance === 'Fila') cntRows[m.id] = (cntRows[m.id] || 0) + 1;
        else { (cntProgs[m.id] = cntProgs[m.id] || new Set()).add(progKey(r)); }
      });
      if (ms.some(function (m) { return m.id === 'PD'; })) pdF++;
      marks.set(r, ms.map(function (m) { return mkChip(m, r); }));
      var hit = ms.filter(function (m) { return sel.indexOf(m.id) >= 0; });
      if (hit.length) { nF++; keep.add(r); hit.forEach(function (m) { if (MREG[m.id].alcance === 'Programa') progs.add(progKey(r)); }); }
      var ej = ms.filter(function (m) { return m.id !== 'PD'; });
      if (ej.length) { eF++; eProgs.add(progKey(r)); }
    });
    var filtered = state.mkOn ? rows.filter(function (r) { return keep.has(r); }) : rows;
    return { rows: filtered, marks: marks, nF: nF, nP: progs.size, eF: eF, eP: eProgs.size, pdF: pdF, cntRows: cntRows, cntProgs: cntProgs };
  }
  function mkPlanSafe(rows) {
    if (!mkOnNow()) return null;
    try { return mkPlan(rows); } catch (e) { mkFail(e); return null; }
  }

  function plural(n, one, many) { return nf0.format(n) + ' ' + (n === 1 ? one : many); }
  function mkNonDecember(corte) { return !!corte && corte.slice(5, 7) !== '12'; }
  function mkHas(id) { return MK.activos.indexOf(id) >= 0; }
  // mkProg: el contrato trae observaciones por programa (E1 o E2). mkE1Solo: E1 sin E2, solo para el texto de cortes y de la leyenda de #15.
  function mkProg() { return mkHas('E1') || mkHas('E2'); }
  function mkE1Solo() { return mkHas('E1') && !mkHas('E2'); }
  function mkLista(a) { return a.length < 2 ? a.join('') : a.slice(0, -1).join(', ') + ' y ' + a[a.length - 1]; }
  var MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
  function mkMesCorte() { var c = META.cortes[state.tipo + '-' + state.ejercicio]; return c ? MESES[Number(c.slice(5, 7)) - 1] : ''; }
  function mkLegendCutsHtml() {
    // Se muestran todos los cortes fuera de diciembre, independientemente de los filtros.
    return Object.keys(META.cortes).filter(function (k) { return mkNonDecember(META.cortes[k]); }).map(function (k) {
      var p = k.split('-');
      return '<p>' + esc(p[0] + ' · ' + p[1] + ': el corte del ' + fechaCorta(META.cortes[k])) +
        (mkHas('E2') ? ' no es de cierre. En ese corte no se evalúan las observaciones por programa, pero «Pagado mayor que devengado» sí puede aparecer.</p>'
          : mkE1Solo() ? ' no es de cierre. En ese corte no se evalúa la observación de programas con devengado mayor que el vigente, pero «Pagado mayor que devengado» sí puede aparecer.</p>'
          : ' no es de cierre. «Pagado mayor que devengado» sí puede aparecer.</p>');
    }).join('');
  }
  function mkSync(plan) {
    var tab = state.tab === 'detalle';
    var st = $('mk-status'), fl = $('mk-filter'), lg = $('mk-legend'), ct = $('mk-count');
    st.hidden = !(tab && MK.status === 'error');
    st.textContent = st.hidden ? '' : MK_FALLO;
    var on = mkOnNow() && !!plan;
    fl.hidden = lg.hidden = ct.hidden = !on;
    if (!on) { fl.hidden = true; $('mk-legend-body').innerHTML = ''; $('mk-legend-sum').textContent = ''; $('mk-tipos').innerHTML = ''; ct.textContent = ''; MK.uiBuilt = false; return; }
    if (!MK.uiBuilt) {
      $('mk-tipos').innerHTML = '<legend class="sr-only">Tipos de marca</legend>' + MK.activos.map(function (id) {
        return '<label class="check"><input type="checkbox" data-mk-tipo="' + id + '"> <span data-mk-lbl="' + id + '"></span></label>';
      }).join('');
      $('mk-legend-body').innerHTML = '<p>Una marca señala un hecho de los archivos de la fuente. No es una conclusión ni una acusación, y no cambia las filas, los montos, el orden ni la paginación.</p><ul>' +
        MK.activos.map(function (id) { return '<li><strong>' + MREG[id].alcance + ' · ' + esc(mkT(id, 'label')) + ':</strong> ' + esc(mkT(id, 'criterio')) + '</li>'; }).join('') + '</ul>' +
        (mkHas('E2') ? '<p>' + (mkHas('E1') ? 'Las observaciones por programa se evalúan' : 'La observación de programas que devengaron menos del ' + mkUmbral() + ' % del vigente se evalúa') + ' solo en cierres de diciembre.</p>'
          : mkE1Solo() ? '<p>La observación de programas con devengado mayor que el vigente se evalúa solo en cierres de diciembre.</p>' : '') + mkLegendCutsHtml() +
        '<p>El filtro «Con marcas» cuenta filas, no programas.</p>' + (mkHas('PD') && !mkProg() ? '<p id="mk-legend-pd"></p>' : '') + (mkProg() ? '<p id="mk-legend-count"></p>' : '');
      MK.uiBuilt = true;
    }
    $('mk-legend-sum').textContent = '¿Qué significan las marcas?';
    $('mk-on').checked = state.mkOn;
    $('mk-tipos').hidden = !state.mkOn;
    Array.prototype.forEach.call($('mk-tipos').querySelectorAll('input'), function (i) {
      i.checked = !state.mkTipos || state.mkTipos.indexOf(i.getAttribute('data-mk-tipo')) >= 0;
    });
    ct.textContent = plural(plan.nF, 'fila con marcas', 'filas con marcas') + ' en este recorte. El filtro cuenta filas.';
    var noCierre = mkNonDecember(META.cortes[state.tipo + '-' + state.ejercicio]);
    MK.activos.forEach(function (id) {
      var prog = MREG[id].alcance === 'Programa';
      var n = !prog ? (plan.cntRows[id] || 0) : (plan.cntProgs[id] ? plan.cntProgs[id].size : 0);
      var sinCorte = prog && noCierre;
      $('mk-tipos').querySelector('[data-mk-lbl="' + id + '"]').textContent = mkT(id, 'filtro') + ' (' +
        (sinCorte ? 'no se evalúa en este corte' : !prog ? plural(n, 'fila', 'filas') : plural(n, 'programa', 'programas')) + ')';
      // Las observaciones por programa se ven, pero deshabilitadas si no hay programas o el corte no es de cierre.
      var inp = $('mk-tipos').querySelector('input[data-mk-tipo="' + id + '"]');
      inp.disabled = prog && (noCierre || n === 0);
      if (inp.disabled) inp.checked = false;
    });
    if (mkHas('PD') && !mkProg()) $('mk-legend-pd').textContent = 'Observaciones en este recorte: ' + plural(plan.pdF, 'fila', 'filas') + ' con pagado mayor que devengado.';
    if (mkProg()) {
      var pd = mkHas('PD') ? plural(plan.cntRows.PD || 0, 'fila', 'filas') + ' con pagado mayor que devengado' : '';
      var np = function (id) { return plan.cntProgs[id] ? plan.cntProgs[id].size : 0; };
      var frags = [pd];
      if (mkHas('E1')) frags.push(plural(np('E1'), 'programa', 'programas') + ' con devengado mayor que el vigente');
      if (mkHas('E2')) frags.push(plural(np('E2'), 'programa', 'programas') + (np('E2') === 1 ? ' que devengó' : ' que devengaron') + ' menos del ' + mkUmbral() + ' % del vigente');
      $('mk-legend-count').textContent = noCierre
        ? (pd ? 'Observaciones en este recorte: ' + pd + '. ' : '') + 'Las observaciones por programa se evalúan solo al cierre de diciembre; este corte es de ' + mkMesCorte() + '.'
        : 'Observaciones en este recorte: ' + mkLista(frags.filter(Boolean)) + '.';
    }
  }
  function mkEmptyHtml() {
    var btn = '<br><button type="button" class="mk-clear">Quitar el filtro</button>';
    var sel = MK.activos.filter(function (id) { return !state.mkTipos || state.mkTipos.indexOf(id) >= 0; });
    var pd = sel.indexOf('PD') >= 0, e1 = sel.indexOf('E1') >= 0, e2 = sel.indexOf('E2') >= 0, noCierre = mkNonDecember(META.cortes[state.tipo + '-' + state.ejercicio]);
    if (pd || e1 || e2) {
      if (noCierre && mkProg()) return (pd ? 'En este recorte no hay filas con pagado mayor que devengado. ' : '') + 'Las observaciones por programa se evalúan solo al cierre de diciembre; este corte es de ' + mkMesCorte() + '.' + btn;
      var que = [];
      if (pd) que.push('filas con pagado mayor que devengado');
      if (e1) que.push('programas con devengado mayor que el vigente');
      if (e2) que.push('programas que devengaron menos del ' + mkUmbral() + ' % del vigente');
      return (pd && que.length > 1 ? 'En este recorte no hay ' + que.join(' ni ') + '.' : 'No hay ' + que.join(' ni ') + ' en este recorte.') + btn;
    }
    var more = mkProg() && noCierre
      ? ' Las observaciones por programa se evalúan solo al cierre de diciembre; «Pagado mayor que devengado» sí puede aparecer.' : '';
    return 'No hay filas con marcas en este recorte (' + esc(state.tipo) + ' · ' + state.ejercicio + '). Es un resultado sobre estos archivos, no una conclusión.' + more +
      btn;
  }
  function mkBind() {
    $('mk-on').addEventListener('change', function (e) {
      state.mkOn = e.target.checked; state.mkTipos = null; state.page = 0; renderDetail(currentRows()); writeHash();
    });
    $('mk-tipos').addEventListener('change', function () {
      var habil = Array.prototype.filter.call($('mk-tipos').querySelectorAll('input'), function (i) { return !i.disabled; });
      var sel = habil.filter(function (i) { return i.checked; }).map(function (i) { return i.getAttribute('data-mk-tipo'); });
      state.mkTipos = sel.length === habil.length ? null : sel;
      state.page = 0; renderDetail(currentRows()); writeHash();
    });
    $('panel-detalle').addEventListener('click', function (e) {
      var more = e.target.closest('.mk-more');
      if (more) { // sin re-render: solo muestra u oculta las marcas extra
        var x = document.getElementById(more.getAttribute('aria-controls')), open = more.getAttribute('aria-expanded') === 'true';
        more.setAttribute('aria-expanded', open ? 'false' : 'true'); if (x) x.hidden = open;
        return;
      }
      if (e.target.closest('.mk-clear')) {
        state.mkOn = false; state.mkTipos = null; state.page = 0; renderDetail(currentRows()); writeHash(); $('mk-on').focus();
      }
    });
  }
  function mkStart() {
    if (state.mkMode === 'off') return;
    if (state.mkMode === 'error') { MK.status = 'error'; renderDetail(currentRows()); return; }
    fetch('data/marcas.json').then(function (r) { if (!r.ok) throw new Error('marcas.json: ' + r.status); return r.json(); })
      .then(function (j) { mkLoad(j); renderDetail(currentRows()); })
      .catch(function (err) { mkFail(err); });
  }

  var COLS = [
    { k: 'jn', label: 'Jurisdicción', get: function (r) { return r.jc + ' · ' + r.jn; } },
    { k: 'u', label: 'Unidad', get: function (r) { return r.u; } },
    { k: 'p', label: 'Programa', get: function (r) { return r.p; } },
    { k: 'pn', label: 'Partida', get: function (r) { return r.pc + ' · ' + r.pn; } },
    { k: 'fi', label: 'Finalidad', get: function (r) { return codeName(r.fc, r.fn); } },
    { k: 'fu', label: 'Función', get: function (r) { return codeName(r.nc, r.nn); } },
    { k: 'v', label: 'Presupuesto vigente', num: true },
    { k: 'c', label: 'Compromiso', num: true },
    { k: 'd', label: 'Devengado', num: true },
    { k: 'g', label: 'Pagado', num: true }
  ];
  var NTXT = 6; // columnas de texto: jurisdicción, unidad, programa, partida, finalidad, función
  function colByKey(k) { return COLS.filter(function (c) { return c.k === k; })[0]; }
  // Columnas visibles: 6 de texto + métrica activa + % del vigente; con «Ver todas», las cuatro etapas.
  function visibleCols() {
    var f = METRICS[state.metric].f, all = state.detailAll;
    var cols = COLS.slice(0, NTXT).concat(all ? COLS.slice(NTXT) : [colByKey(f)]);
    if (state.metric !== 'vigente') cols.push({ k: 'pct', label: METRICS[state.metric].label + ' / vigente', num: true, pct: true });
    return cols;
  }

  function detailCaption(col, dir) {
    var corte = META.cortes[state.tipo + '-' + state.ejercicio];
    var acum = corte ? 'acumulado al ' + fechaCorta(corte) + (isPartial(state.ejercicio, state.tipo) ? ' (parcial)' : '') : 'acumulado al corte';
    return state.tipo + ' · ejercicio ' + state.ejercicio + ' · ' + acum + ' · pesos corrientes · ordenado por ' +
      col.label.toLowerCase() + (dir > 0 ? ' (menor a mayor)' : ' (mayor a menor)');
  }

  function renderDetail(rows) {
    var plan = mkPlanSafe(rows);
    if (plan) rows = plan.rows;
    MK.shown = !!plan;
    var f = METRICS[state.metric].f, all = state.detailAll;
    var cols = visibleCols();
    if (!cols.some(function (c) { return c.k === state.sortKey; })) { state.sortKey = f; state.sortDir = -1; }
    var col = colByKey(state.sortKey);
    var dir = state.sortDir;
    var sorted = rows.slice().sort(function (a, b) {
      var o;
      if (col.num) {
        var x = a[col.k], y = b[col.k];
        if (x == null && y == null) o = 0;
        else if (x == null) return 1;
        else if (y == null) return -1;
        else o = cmp(x, y) * dir;
      } else {
        o = col.get(a).localeCompare(col.get(b), 'es', { numeric: true }) * dir;
      }
      if (o) return o;
      var ka = rowKey(a), kb = rowKey(b); // desempate estable: las filas no «saltan» al paginar
      return ka < kb ? -1 : (ka > kb ? 1 : 0);
    });
    var pages = Math.max(1, Math.ceil(sorted.length / state.pageSize));
    state.page = Math.min(state.page, pages - 1);
    var slice = sorted.slice(state.page * state.pageSize, (state.page + 1) * state.pageSize);

    var head = cols.map(function (c) {
      var cls = c.num ? 'num' : '';
      // El porcentaje es informativo: no tiene botón, flecha ni aria-sort.
      if (c.pct) return '<th scope="col" class="' + cls + '">' + esc(c.label) + '</th>';
      var sel = c.k === state.sortKey;
      return '<th scope="col" class="' + cls + '" aria-sort="' + (sel ? (dir > 0 ? 'ascending' : 'descending') : 'none') + '">' +
        '<button type="button" data-sort="' + c.k + '">' + esc(c.label) + '<span class="arrow" aria-hidden="true">' + (sel ? (dir > 0 ? '▲' : '▼') : '') + '</span></button></th>';
    }).join('');

    var seenND = false, seenSD = false;
    function note(txt) { if (txt === 'n/d') seenND = true; else if (txt === 's/d') seenSD = true; }
    var body = slice.map(function (r, i) {
      var cells = cols.map(function (c) {
        if (c.pct) return '<td class="num detail-ratio">' + esc(pctText(r, f)) + '</td>';
        if (!c.num) return '<td>' + esc(c.get(r)) + (all ? rawLine(r, c.k) : '') + '</td>';
        var t = amountText(r, c.k, all); note(t);
        var nd = (t === 'n/d' || t === 's/d');
        var title = t === 'n/d' ? ' title="no informado por la fuente"' : (t === 's/d' ? ' title="sin dato en la fuente"' : '');
        return '<td class="num' + (nd ? ' nd' : '') + (c.k === f ? ' detail-amount' : '') + '"' + title + '>' + esc(t) + '</td>';
      }).join('');
      var chips = plan && plan.marks.get(r);
      return '<tr class="' + (i % 2 ? 'alt' : '') + '" data-rk="' + esc(rowKey(r)) + '">' + cells + '</tr>' +
        (chips ? '<tr class="marks-row"><td colspan="' + cols.length + '"><div class="marks-wrap">' + mkList(chips) + '</div></td></tr>' : '');
    }).join('');

    var foot = '<tr><th scope="row" colspan="' + NTXT + '">Total de ' + nf0.format(rows.length) + ' filas filtradas (todas las páginas)</th>' +
      cols.slice(NTXT).map(function (c) {
        if (c.pct) {
          var tm = sum(rows, f), tv = sum(rows, 'v');
          return '<td class="num">' + esc(tm == null || !tv ? '—' : nfPct.format(ratio(tm, tv))) + '</td>';
        }
        var t = sum(rows, c.k);
        var txt = t == null ? ((c.k === 'c' && state.tipo === 'EMAEE') ? 'n/d' : 's/d') : (all ? money(t) : moneyWhole(t));
        return '<td class="num">' + esc(txt) + '</td>';
      }).join('') + '</tr>';

    var caption = detailCaption(col, dir);
    var table = $('detail-table');
    table.classList.toggle('is-all', all);
    table.innerHTML = '<caption>' + esc(caption) + '</caption>' +
      '<thead><tr>' + head + '</tr></thead><tbody>' + (body || '<tr><td colspan="' + cols.length + '" class="empty">' + (plan && state.mkOn ? mkEmptyHtml() : 'No hay filas para este filtro.') + '</td></tr>') + '</tbody><tfoot>' + foot + '</tfoot>';

    // Tarjetas (menos de 900 px): una por fila, con el monto de la métrica activa al principio.
    var metricLabel = METRICS[state.metric].label;
    $('detail-caption-cards').textContent = caption;
    $('detail-cards').innerHTML = slice.length ? slice.map(function (r) {
      var amt = amountText(r, f, all);
      var why = amt === 'n/d' ? '<span class="nd-why">no informado por la fuente</span>' : '';
      // Cada nombre crudo queda pegado, debajo, del texto corregido que corresponde (solo en «Ver todas»).
      var sub = [['jn', COLS[0].get(r)], ['u', r.u], ['pn', COLS[3].get(r)]].map(function (x) {
        return '<span class="card-part" data-field="' + x[0] + '">' + esc(x[1]) + (all ? rawLine(r, x[0]) : '') + '</span>';
      }).join(' · ');
      var ratioHtml = state.metric === 'vigente' ? '' :
        '<p class="card-ratio"><span class="detail-ratio">' + esc(pctText(r, f)) + '</span> <span>del vigente</span></p>';
      var list = all ? '<dl class="card-all">' + COLS.slice(NTXT).map(function (c) {
        var t = amountText(r, c.k, true);
        return '<div' + (c.k === f ? ' class="is-active"' : '') + '><dt>' + esc(c.label) + '</dt><dd class="' + ((t === 'n/d' || t === 's/d') ? 'nd' : '') + '">' + esc(t) + '</dd></div>';
      }).join('') + '</dl>' : '';
      return '<li class="card" data-rk="' + esc(rowKey(r)) + '">' +
        '<h3 class="card-title">' + esc(r.p) + '</h3>' + (all ? rawLine(r, 'p') : '') +
        '<p class="card-sub">' + sub + '</p>' +
        '<p class="card-fn"><span class="card-part" data-field="fi"><strong>Finalidad:</strong> ' + esc(COLS[4].get(r)) + '</span> · ' +
        '<span class="card-part" data-field="fu"><strong>Función:</strong> ' + esc(COLS[5].get(r)) + '</span></p>' +
        '<p class="card-metric"><span class="card-label">' + esc(metricLabel) + '</span> <span class="detail-amount' + ((amt === 'n/d' || amt === 's/d') ? ' nd' : '') + '">' + esc(amt) + '</span>' + why + '</p>' +
        ratioHtml + list +
        '<div class="marks-slot">' + (plan && plan.marks.get(r) ? mkList(plan.marks.get(r)) : '') + '</div></li>';
    }).join('') : '<li class="empty">' + (plan && state.mkOn ? mkEmptyHtml() : 'No hay filas para este filtro.') + '</li>';

    var nota = [];
    if (seenND) nota.push('n/d: no informado por la fuente (compromiso de EMAEE).');
    if (seenSD) nota.push('s/d: sin dato en la fuente.');
    $('detail-note').textContent = nota.join(' ');

    var from = sorted.length ? state.page * state.pageSize + 1 : 0;
    $('pg-info').textContent = 'Filas ' + nf0.format(from) + '–' + nf0.format(Math.min(sorted.length, (state.page + 1) * state.pageSize)) + ' de ' + nf0.format(sorted.length) + ' · página ' + (state.page + 1) + ' de ' + pages;
    $('pg-prev').disabled = state.page === 0;
    $('pg-next').disabled = state.page >= pages - 1;
    syncRowKeys();
    try { mkSync(plan); } catch (e) { /* la capa nunca bloquea Detalle */ }
  }
  // data-row-key único en todo el DOM (#23): tabla y tarjetas se renderizan juntas, pero la clave
  // pública vive solo en la vista activa (tarjetas por debajo de 900 px). Se actualiza al cruzar el corte, sin re-render.
  var CARDS_MQ = window.matchMedia('(max-width: 899px)');
  function syncRowKeys() {
    var cards = CARDS_MQ.matches;
    Array.prototype.forEach.call(document.querySelectorAll('#detail-table tbody tr[data-rk], #detail-cards > li[data-rk]'), function (el) {
      var inCards = el.tagName === 'LI';
      if (inCards === cards) el.setAttribute('data-row-key', el.getAttribute('data-rk'));
      else el.removeAttribute('data-row-key');
    });
  }
  if (CARDS_MQ.addEventListener) CARDS_MQ.addEventListener('change', syncRowKeys); else if (CARDS_MQ.addListener) CARDS_MQ.addListener(syncRowKeys);
  function scrollDetailIntoView() {
    var el = $('detail-scroll').offsetParent ? $('detail-scroll') : $('detail-cards');
    el.scrollIntoView({ block: 'nearest' });
  }

  function renderNotas() {
    $('notas').innerHTML = META.notas.map(function (n) { return '<li>' + esc(n) + '</li>'; }).join('');
  }

  function showTab(name, focus) {
    state.tab = name;
    TABS.forEach(function (t) {
      var on = t === name, b = $('tab-' + t);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
      b.tabIndex = on ? 0 : -1;
      $('panel-' + t).hidden = !on;
      if (on && focus) b.focus();
    });
    // Las marcas solo existen en el DOM mientras Detalle es la vista activa.
    if (MK.status === 'ok' && MK.shown !== mkOnNow()) renderDetail(currentRows());
    else if (MK.status === 'error') { try { mkSync(null); } catch (e) { /* sin efecto sobre Detalle */ } }
  }

  // Cambia de vista. Compromiso en EMAEE solo existe en Detalle: si se sale de ahí, la métrica vuelve a Devengado.
  function switchTab(name, focus) {
    var before = state.metric;
    showTab(name, focus);
    metricAvailability();
    if (state.metric !== before) { state.sortKey = METRICS[state.metric].f; state.sortDir = -1; state.page = 0; renderAll(); if (focus) $('tab-' + name).focus(); }
    else writeHash();
  }

  function renderAll() {
    metricAvailability();
    var rows = currentRows();
    renderStatus();
    renderSelection();
    renderKpis(rows);
    renderAnnual();
    renderTop(rows);
    renderDetail(rows);
    showTab(state.tab);
    writeHash();
  }

  // ---------- Eventos ----------
  function bind() {
    $('f-ejercicio').addEventListener('change', function (e) { state.ejercicio = +e.target.value; state.page = 0; syncFilters(); renderAll(); });
    document.querySelectorAll('input[name="tipo"]').forEach(function (r) {
      r.addEventListener('change', function (e) { state.tipo = e.target.value; state.page = 0; syncFilters(); renderAll(); });
    });
    [['f-jur', 'jur'], ['f-unidad', 'unidad'], ['f-programa', 'programa'], ['f-partida', 'partida']].forEach(function (p) {
      $(p[0]).addEventListener('change', function (e) { state[p[1]] = e.target.value; state.page = 0; syncFilters(); renderAll(); });
    });
    document.querySelectorAll('input[name="metric"]').forEach(function (r) {
      r.addEventListener('change', function (e) {
        state.metric = e.target.value;
        state.sortKey = METRICS[state.metric].f; state.sortDir = -1; state.page = 0;
        renderAll();
      });
    });
    $('f-compare').addEventListener('change', function (e) { state.compare = e.target.checked; renderAll(); });
    $('top-dim').addEventListener('change', function (e) { state.dim = e.target.value; renderAll(); });
    $('top-n').addEventListener('change', function (e) { state.n = +e.target.value; renderAll(); });
    $('page-size').addEventListener('change', function (e) { state.pageSize = +e.target.value; state.page = 0; renderAll(); });
    $('pg-prev').addEventListener('click', function () { state.page = Math.max(0, state.page - 1); renderDetail(currentRows()); scrollDetailIntoView(); });
    $('pg-next').addEventListener('click', function () { state.page++; renderDetail(currentRows()); scrollDetailIntoView(); });
    $('detail-all').addEventListener('change', function (e) { state.detailAll = e.target.checked; state.page = 0; renderDetail(currentRows()); writeHash(); });
    $('detail-table').addEventListener('click', function (e) {
      var b = e.target.closest('button[data-sort]');
      if (!b) return;
      var k = b.getAttribute('data-sort');
      if (state.sortKey === k) state.sortDir = -state.sortDir; else { state.sortKey = k; state.sortDir = colByKey(k).num ? -1 : 1; }
      state.page = 0;
      renderDetail(currentRows());
      var nb = document.querySelector('#detail-table button[data-sort="' + k + '"]');
      if (nb) nb.focus();
    });
    $('btn-reset').addEventListener('click', function (e) {
      e.preventDefault(); e.stopPropagation();
      state.jur = state.unidad = state.programa = state.partida = ''; state.page = 0;
      syncFilters(); renderAll();
    });

    mkBind();

    // Pestañas con teclado (flechas, inicio, fin)
    var tabs = document.querySelector('.tabs');
    tabs.addEventListener('click', function (e) {
      var b = e.target.closest('[role="tab"]'); if (b) switchTab(b.dataset.tab);
    });
    tabs.addEventListener('keydown', function (e) {
      var i = TABS.indexOf(state.tab), n = TABS.length, j = null;
      if (e.key === 'ArrowRight') j = (i + 1) % n;
      else if (e.key === 'ArrowLeft') j = (i - 1 + n) % n;
      else if (e.key === 'Home') j = 0;
      else if (e.key === 'End') j = n - 1;
      if (j != null) { e.preventDefault(); switchTab(TABS[j], true); }
    });

    // En móvil, los filtros arrancan plegados
    if (window.matchMedia('(max-width: 900px)').matches) $('filters-box').open = false;
  }

  // ---------- Arranque ----------
  function fail(msg) {
    var m = document.createElement('p');
    m.className = 'wrap notice'; m.setAttribute('role', 'alert');
    m.textContent = msg;
    document.querySelector('main').prepend(m);
  }

  Promise.all([
    fetch('data/gastos.json').then(function (r) { if (!r.ok) throw new Error('gastos.json: ' + r.status); return r.json(); }),
    fetch('data/meta.json').then(function (r) { if (!r.ok) throw new Error('meta.json: ' + r.status); return r.json(); })
  ]).then(function (res) {
    if (res[0].unidad_monto !== 'centavos') throw new Error('los montos de gastos.json no están en centavos (unidad_monto=' + res[0].unidad_monto + ')');
    var cols = res[0].columnas, idx = {};
    cols.forEach(function (c, i) { idx[c] = i; });
    // Columnas opcionales con el nombre crudo de la fuente (hoy no existen en gastos.json). Ver contrato para #9.
    var raw = function (f, name) { return idx[name] == null ? null : f[idx[name]]; };
    // Finalidad y función (#23): código y nombre. Sin código = '' (el nombre sigue, p. ej. «(en blanco)»).
    var txt = function (f, name) { var v = raw(f, name); return v == null ? '' : String(v); };
    DATA = res[0].filas.map(function (f) {
      return {
        jnr: raw(f, 'jur_nombre_crudo'), ur: raw(f, 'unidad_crudo'), pr: raw(f, 'programa_crudo'), pnr: raw(f, 'partida_nombre_crudo'),
        t: f[idx.tipo], y: f[idx.ejercicio], corte: f[idx.fecha_corte], jc: f[idx.jur_codigo], jn: f[idx.jur_nombre],
        u: f[idx.unidad], p: f[idx.programa], pc: f[idx.partida_codigo], pn: f[idx.partida_nombre],
        fc: txt(f, 'finalidad_cod'), fn: txt(f, 'finalidad'), nc: txt(f, 'funcion_cod'), nn: txt(f, 'funcion'),
        v: toCents(f[idx.presupuesto_vigente]), c: toCents(f[idx.compromiso]), d: toCents(f[idx.devengado]), g: toCents(f[idx.pagado])
      };
    });
    META = res[1];
    YEARS = Array.from(new Set(DATA.map(function (r) { return r.y; }))).sort();
    state.ejercicio = YEARS[YEARS.length - 2] || YEARS[0];
    readHash();
    $('detail-all').checked = state.detailAll;
    $('f-ejercicio').innerHTML = YEARS.map(function (y) {
      return '<option value="' + y + '">' + y + (isPartial(y, 'AC') ? ' (parcial)' : '') + '</option>';
    }).join('');
    $('f-ejercicio').value = state.ejercicio;
    document.querySelector('input[name="tipo"][value="' + state.tipo + '"]').checked = true;
    $('top-dim').value = state.dim; $('top-n').value = state.n;
    state.sortKey = METRICS[state.metric].f;
    renderNotas();
    bind();
    syncFilters();
    renderAll();
    mkStart(); // independiente: si falla, los datos ya están en pantalla
  }).catch(function (err) {
    fail('No se pudieron cargar los datos (' + err.message + '). Si abriste el archivo con doble clic, servilo con: python3 -m http.server -d web 8000');
    if (window.console) console.error(err);
  });
})();
