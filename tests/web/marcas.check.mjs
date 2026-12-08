import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

// Chequeo de la capa de marcas (#14). Los marcas.json de prueba se inyectan con page.route:
// nunca se escriben en web/data; los casos «real» leen el marcas.json publicado. E2 se recalcula acá desde gastos.json (no es el cálculo de producción).
const web = fileURLToPath(new URL('../../web/', import.meta.url));
const reportPath = process.env.MARCAS_REPORT || join(tmpdir(), 'gastos-abiertos-cba', 'marcas-report.json');
const report = { casos: {}, fallos: [], redBloqueada: [] };
const clean = (s) => s.replace(/\s+/g, ' ').trim();
// Clave única de fila (#23): códigos de finalidad y función, sin índice ni nombres.
const key = (r) => [r.tipo, r.ejercicio, r.jur_codigo, r.unidad, r.programa, r.partida_codigo, r.finalidad_cod, r.funcion_cod].join('|');
const progKey = (r) => [r.tipo, r.ejercicio, r.jur_codigo, r.programa].join('|');
const pesos = (c) => `$ ${new Intl.NumberFormat('es-AR').format(c / 100n)}`;
const CRIT = 'https://github.com/crisesarmiento/gastos-abiertos-cba/blob/main/docs/criterios-observaciones.md';
const ISSUES = 'https://github.com/crisesarmiento/gastos-abiertos-cba/issues';
const MSG_FALLO = 'Las marcas no se pudieron calcular. Los datos y la búsqueda no cambian.';
const EXPECTED_PD = { 'AC-2024': 17, 'AC-2025': 32, 'AC-2026': 22, 'EMAEE-2024': 0, 'EMAEE-2025': 2 };
const NOTA_PD = 'En los archivos oficiales, el pagado acumulado de esta fila supera al devengado acumulado. En general se paga lo que ya se devengó, así que lo esperable es que el pagado sea igual o menor. La diferencia puede venir de cómo la fuente registra o corta los datos, y con estos archivos no la podemos explicar. Esto es una anomalía en los datos, no una acusación. Fuente: transparencia.cba.gov.ar, ejecuciones presupuestarias.';
const fmt = (c) => { const a = c < 0n ? -c : c; return `${c < 0n ? '-' : ''}$ ${new Intl.NumberFormat('es-AR').format(a / 100n)},${String(a % 100n).padStart(2, '0')}`; };
const fecha = (iso) => iso.split('-').reverse().join('/');
const calculoPd = (r) => `Pagado ${fmt(BigInt(r.pagado))} − devengado ${fmt(BigInt(r.devengado))} = ${fmt(BigInt(r.pagado) - BigInt(r.devengado))} · corte ${fecha(r.fecha_corte)}`;
const EXPECTED_E2 = { 'AC-2024': 136, 'AC-2025': 107, 'EMAEE-2024': 19, 'EMAEE-2025': 11 };

async function startServer() {
  const proc = spawn('python3', ['-u', '-m', 'http.server', '0', '--bind', '127.0.0.1', '--directory', web],
    { stdio: ['ignore', 'pipe', 'pipe'] });
  let timer;
  try {
    const origin = await new Promise((resolve, reject) => {
      let output = '';
      timer = setTimeout(() => reject(new Error(`El servidor local no respondió\n${output}`)), 5000);
      proc.stdout.on('data', (data) => {
        output += data;
        const port = output.match(/port (\d+)/)?.[1];
        if (port) resolve(`http://127.0.0.1:${port}`);
      });
      proc.stderr.on('data', (data) => { output += data; });
      proc.once('error', reject);
      proc.once('exit', (code) => reject(new Error(`Servidor local: ${code}\n${output}`)));
    });
    return { proc, origin };
  } catch (error) {
    proc.kill();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function check(name, fn) {
  try {
    await fn();
    console.log(`OK  ${name}`);
  } catch (error) {
    report.fallos.push({ caso: name, error: error.message });
    console.error(`FALLO  ${name}: ${error.message}`);
  }
}

// ---- Fixtures (E2 recalculado en BigInt desde gastos.json; PD solo para las filas reales 754 y 773) ----
function buildFixtures(rows) {
  const programs = new Map();
  for (const r of rows) {
    if (r.fecha_corte.slice(5, 7) !== '12') continue;
    const k = progKey(r);
    const e = programs.get(k) ?? { v: 0n, d: 0n, n: 0, r };
    e.v += BigInt(r.presupuesto_vigente ?? 0); e.d += BigInt(r.devengado ?? 0); e.n++;
    programs.set(k, e);
  }
  const e2 = [];
  const counts = {};
  for (const [k, e] of programs) {
    if (!(e.v > 0n && e.d * 100n < e.v * 50n)) continue;
    const pct = e.d * 1000n / e.v; // truncado a 1 decimal, solo para el texto del fixture
    e2.push({
      id: 'E2', alcance: 'programa', clave: k,
      calculo: `Devengado ${pesos(e.d)} de ${pesos(e.v)} vigente: ${pct / 10n},${pct % 10n} % (menos del 50 %).`,
    });
    const c = `${e.r.tipo}-${e.r.ejercicio}`;
    counts[c] = (counts[c] ?? { programas: 0, filas: 0 });
    counts[c].programas++; counts[c].filas += e.n;
  }
  const pd = rows
    .filter((r) => r.tipo === 'AC' && r.ejercicio === 2025 && r.partida_codigo === '11'
      && (r.programa.startsWith('754 - ') || r.programa.startsWith('773 - ')))
    .map((r) => ({ id: 'PD', alcance: 'fila', clave: key(r), calculo: `Pagado ${pesos(BigInt(r.pagado))} y devengado ${pesos(BigInt(r.devengado))}.` }));
  return { e2, pd, counts, programs };
}

let server, browser;
try {
  await mkdir(dirname(reportPath), { recursive: true });
  const data = JSON.parse(await readFile(`${web}data/gastos.json`, 'utf8'));
  const meta = JSON.parse(await readFile(`${web}data/meta.json`, 'utf8'));
  const rows = data.filas.map((f) => Object.fromEntries(data.columnas.map((c, i) => [c, f[i]])));
  for (const c of ['finalidad_cod', 'finalidad', 'funcion_cod', 'funcion']) assert.ok(data.columnas.includes(c), `Falta la columna ${c} en gastos.json (regenerar datos, #23)`);
  assert.ok(rows.every((r) => typeof r.finalidad_cod === 'string' && typeof r.funcion_cod === 'string'), 'Código de finalidad/función ausente: debe ser cadena (vacía si no hay código)');
  assert.equal(new Set(rows.map(key)).size, rows.length, 'La clave de fila debe ser única en todo gastos.json');
  const { e2, pd, counts, programs } = buildFixtures(rows);
  report.recalculoE2 = counts;
  const totalE2 = Object.values(counts).reduce((a, c) => a + c.filas, 0);
  assert.equal(totalE2, 273, `El recálculo de E2 dio ${totalE2} filas, no 273`);
  for (const [c, n] of Object.entries(EXPECTED_E2)) assert.equal(counts[c].filas, n, `E2 ${c}`);
  assert.equal(pd.length, 2, 'Faltan las filas PD reales (AC 2025, programas 754 y 773, partida 11)');
  const e2Keys = new Set(e2.map((m) => m.clave));
  assert.ok(pd.every((m) => e2Keys.has(progKey(rows.find((r) => key(r) === m.clave)))), 'PD 754/773 deberían caer en programas E2');

  // PD esperado: derivado de gastos.json (pagado > devengado en centavos, ambos informados).
  const pdReal = rows.filter((r) => r.pagado != null && r.devengado != null && BigInt(r.pagado) > BigInt(r.devengado));
  const pdRealKeys = new Set(pdReal.map(key));
  const pdPorVista = {};
  for (const r of pdReal) { const c = `${r.tipo}-${r.ejercicio}`; pdPorVista[c] = (pdPorVista[c] ?? 0) + 1; }
  for (const c of Object.keys(EXPECTED_PD)) assert.equal(pdPorVista[c] ?? 0, EXPECTED_PD[c], `PD derivado ${c}`);
  assert.equal(pdReal.length, 73, 'PD derivado de gastos.json');
  assert.ok(pd.every((m) => pdRealKeys.has(m.clave)), 'las filas 754 y 773 son PD reales');
  const marcasRealE2 = { version: 1, tipos_activos: ['E1', 'E2', 'PD'], umbral_e2: 50, marcas: [...pdReal.map((r) => ({ id: 'PD', alcance: 'fila', clave: key(r), calculo: calculoPd(r) })), ...e2] };
  const notaDocs = async (f) => (await readFile(new URL(`../../docs/${f}`, import.meta.url), 'utf8')).split('\n').filter((l) => l.startsWith('> En los archivos oficiales,')).map((l) => l.slice(2));
  const marcasE2 = { version: 1, tipos_activos: ['E1', 'E2', 'PD'], umbral_e2: 50, marcas: [...pd, ...e2] };
  // Tres marcas sobre la fila 754: PD + E1 (sin vigente) + E2. Solo para ver el diseño; el dato real no las mezcla.
  const row754 = rows.find((r) => key(r) === pd[0].clave);
  const marcasTres = {
    ...marcasE2,
    marcas: [{ id: 'E1', alcance: 'programa', clave: progKey(row754), sin_vigente: true, calculo: 'Fixture de tres marcas.' }, ...marcasE2.marcas],
  };
  const claves = (id) => new Set(marcasE2.marcas.filter((x) => x.id === id).map((x) => x.clave));
  const interseccion = [...claves('E1')].filter((k) => claves('E2').has(k));
  assert.deepEqual(interseccion, [], 'E1 y E2 no pueden coincidir en un programa (fixture normal)');
  assert.ok(claves('E2').size === 99 && !marcasE2.marcas.some((x) => x.id === 'E1'), 'el fixture normal no trae E1');
  report.exclusividadE1E2 = { e1: claves('E1').size, e2: claves('E2').size, interseccion: interseccion.length };
  // El E2 con más filas (9, EMAEE 2024) sirve para probar que el detalle usa todo el programa.
  const e2Largo = [...programs].filter(([k]) => e2Keys.has(k)).sort((a, b) => b[1].n - a[1].n)[0];
  assert.equal(e2Largo[1].n, 9, 'programa E2 más grande');
  const rowsLargo = rows.filter((r) => progKey(r) === e2Largo[0]);
  const marcasParcial = { version: 1, tipos_activos: ['E2'], umbral_e2: 50, marcas: marcasE2.marcas }; // PD presente pero inactivo
  const row2026 = rows.find((r) => r.tipo === 'AC' && r.ejercicio === 2026);
  const marcasPd2026 = { version: 1, tipos_activos: ['PD'], marcas: [{ id: 'PD', alcance: 'fila', clave: key(row2026), calculo: 'Fixture sintético de PD en 2026.' }] };
  const marcasE1Vacio = { version: 1, tipos_activos: ['E1'], marcas: [] };

  let mode = 'prod';
  const marcasBody = {
    prod: { version: 1, tipos_activos: [], marcas: [] },
    e2: marcasE2, realE2: marcasRealE2, tres: marcasTres, parcial: marcasParcial, pd2026: marcasPd2026, e1vacio: marcasE1Vacio, version2: { version: 2, tipos_activos: [], marcas: [] },
  };
  server = await startServer();
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium' });
  report.chromium = browser.version();
  const context = await browser.newContext({ reducedMotion: 'reduce', serviceWorkers: 'block' });
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== server.origin) {
      report.redBloqueada.push(url.origin);
      return route.abort();
    }
    if (url.pathname === '/data/marcas.json') {
      if (mode === '404') return route.fulfill({ status: 404, body: 'no existe' });
      if (mode === 'invalid') return route.fulfill({ status: 200, contentType: 'application/json', body: '{no es json' });
      if (mode === 'real') return route.continue();
      return route.fulfill({ json: marcasBody[mode] });
    }
    return route.continue();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(4000);
  page.on('pageerror', (error) => report.fallos.push({ caso: 'JavaScript', error: error.message }));
  const desktop = [1440, 900], mobile = [390, 844];
  const text = async (sel) => clean(await page.locator(sel).first().innerText());
  async function open(size, m, params = {}) {
    mode = m;
    await page.goto('about:blank');
    await page.setViewportSize({ width: size[0], height: size[1] });
    const hash = new URLSearchParams({ vista: 'detalle', tipo: 'AC', ejercicio: 2025, metrica: 'devengado', ...params });
    await page.goto(`${server.origin}/#${hash}`);
    await page.locator('#pg-info:text-matches("^Filas ")').waitFor({ state: 'attached' });
    await page.waitForLoadState('networkidle');
  }
  async function walk(selectorExtra = '') {
    // Recorre todas las páginas (100 por página) y junta claves de fila y marcas por fila.
    await page.selectOption('#page-size', '100');
    const out = { keys: [], marks: [], info: [] };
    for (;;) {
      out.info.push(await text('#pg-info'));
      const got = await page.evaluate((extra) => {
        const keys = [...document.querySelectorAll('#detail-table tbody tr[data-row-key]')].map((tr) => tr.dataset.rowKey);
        const marks = [...document.querySelectorAll(`#detail-table tbody tr.marks-row${extra}`)].map((tr) => [
          tr.previousElementSibling.dataset.rowKey, [...tr.querySelectorAll('.mk')].map((d) => d.dataset.id)]);
        return { keys, marks };
      }, selectorExtra);
      out.keys.push(...got.keys); out.marks.push(...got.marks);
      if (await page.locator('#pg-next').isDisabled()) break;
      await page.click('#pg-next');
    }
    return out;
  }
  const firstLast = async () => { // primera y última página con 25 filas, solo claves
    const res = [await page.locator('#detail-table tbody tr[data-row-key]').evaluateAll((e) => e.map((x) => x.dataset.rowKey)), await text('#pg-info')];
    while (!(await page.locator('#pg-next').isDisabled())) await page.click('#pg-next');
    res.push(await page.locator('#detail-table tbody tr[data-row-key]').evaluateAll((e) => e.map((x) => x.dataset.rowKey)), await text('#pg-info'));
    return res;
  };
  const rgb = (s) => s.match(/[\d.]+/g).slice(0, 3).map(Number);
  const lum = ([r, g, b]) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
  const contrast = (a, b) => { const [x, y] = [lum(rgb(a)), lum(rgb(b))].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

  // 1. marcas.json vacío inyectado => la página queda como sin marcas.
  await check('marcas.json vacío (inyectado): sin filtro, leyenda ni chips', async () => {
    await open(desktop, 'prod');
    assert.equal(await page.locator('.mk').count(), 0);
    for (const sel of ['#mk-filter', '#mk-legend', '#mk-status', '#mk-count']) assert.equal(await page.locator(sel).isVisible(), false, sel);
    assert.equal(await page.locator('#detail-table tr.marks-row').count(), 0);
    assert.equal(await page.locator('.marks-slot:not(:empty)').count(), 0);
    assert.ok(!/observaciones/i.test(await page.evaluate(() => document.body.textContent)));
  });

  // 2. Aislamiento: mismas filas, orden y paginación en todos los modos.
  await check('Aislamiento: off, error, 404, JSON inválido, versión 2, vacío, fixture activo y marcas.json real con filtro apagado', async () => {
    const result = {};
    for (const [tipo, ejercicio] of [['AC', 2025], ['EMAEE', 2025]]) {
      let base;
      for (const [label, m, hash] of [
        ['off', 'e2', { marcas: 'off' }], ['error', 'e2', { marcas: 'error' }], ['404', '404', {}], ['invalido', 'invalid', {}],
        ['version2', 'version2', {}], ['vacio', 'prod', {}], ['activo-filtro-apagado', 'e2', {}], ['real-filtro-apagado', 'real', {}],
      ]) {
        await open(desktop, m, { tipo, ejercicio, ...hash });
        const got = await firstLast();
        base ??= got;
        assert.deepEqual(got, base, `${tipo} ${ejercicio}: ${label} cambia filas, orden o paginación`);
        const line = await page.locator('#mk-status').isVisible();
        const wantsLine = ['error', '404', 'invalido', 'version2'].includes(label);
        assert.equal(line, wantsLine, `${label}: línea neutra`);
        if (wantsLine) assert.equal(await text('#mk-status'), MSG_FALLO);
        const activo = label.endsWith('filtro-apagado');
        if (!activo) assert.equal(await page.locator('.mk').count(), 0, `${label}: sin chips`);
        else {
          assert.equal(await page.locator('#mk-filter').isVisible(), true);
          assert.equal(await page.locator('#mk-on').isChecked(), false);
        }
        if (!activo) assert.equal(await page.locator('#mk-filter').isVisible(), false);
        assert.ok(!/#.*marcas=1/.test(await page.evaluate(() => location.hash)) , 'hash con filtro apagado');
      }
      result[`${tipo}-${ejercicio}`] = { primera: base[0].length, ultima: base[2].length, info: [base[1], base[3]] };
    }
    report.casos.aislamiento = result;
  });

  // 3. 273 filas E2 en cuatro vistas y 107 con filtro.
  await check('E2: 136 + 107 + 19 + 11 = 273 filas en las cuatro vistas', async () => {
    const medido = {};
    let total = 0;
    for (const [tipo, ejercicio] of [['AC', 2024], ['AC', 2025], ['EMAEE', 2024], ['EMAEE', 2025]]) {
      await open(desktop, 'e2', { tipo, ejercicio });
      const w = await walk();
      const e2Rows = w.marks.filter(([, ids]) => ids.includes('E2')).length;
      const esperado = EXPECTED_E2[`${tipo}-${ejercicio}`];
      assert.equal(e2Rows, esperado, `${tipo} ${ejercicio}`);
      const porClave = new Set(rows.filter((r) => r.tipo === tipo && r.ejercicio === ejercicio && e2Keys.has(progKey(r))).map(key));
      assert.deepEqual(new Set(w.marks.filter(([, ids]) => ids.includes('E2')).map(([k]) => k)), porClave);
      assert.equal(w.keys.length, rows.filter((r) => r.tipo === tipo && r.ejercicio === ejercicio).length, 'filas recorridas');
      medido[`${tipo}-${ejercicio}`] = { filasE2: e2Rows, filasTabla: w.keys.length };
      total += e2Rows;
    }
    assert.equal(total, 273);
    report.casos.e2 = { ...medido, total };
  });

  await check('Filtro «Con marcas»: afuera de #filters-box, apagado, tres casillas, cuenta filas (AC 2025 = 107)', async () => {
    await open(desktop, 'e2');
    const toggle = page.getByRole('checkbox', { name: 'Con marcas' });
    assert.equal(await toggle.isChecked(), false);
    assert.equal(await page.locator('#filters-box #mk-filter, #filters-box #mk-on').count(), 0);
    assert.equal(await page.locator('#panel-detalle .panel-head #mk-filter').count(), 1);
    const apagado = await text('#pg-info');
    assert.ok(!(await page.evaluate(() => location.hash)).includes('marcas='));
    assert.equal(await page.locator('#mk-tipos').isVisible(), false);
    await toggle.check();
    const boxes = page.locator('#mk-tipos input');
    assert.equal(await boxes.count(), 3);
    // E1 no tiene programas en este fixture: queda visible pero deshabilitada (regla de Cabildo en #15, ahora con E2 activo).
    assert.deepEqual(await boxes.evaluateAll((e) => e.map((x) => x.dataset.mkTipo)), ['PD', 'E1', 'E2']);
    assert.deepEqual(await boxes.evaluateAll((e) => e.map((x) => x.checked)), [true, false, true]);
    assert.deepEqual(await boxes.evaluateAll((e) => e.map((x) => x.disabled)), [false, true, false]);
    assert.match(await text('#pg-info'), /de 107 · página 1 de 5$/);
    assert.match(await text('#mk-count'), /^107 filas con marcas en este recorte\. El filtro cuenta filas\.$/);
    assert.ok((await page.evaluate(() => location.hash)).includes('marcas=1'));
    // Sin ranking: el orden sigue siendo el de la tabla (devengado, mayor a menor) y las sub-filas no cuentan.
    assert.equal(await page.locator('#detail-table tbody tr[data-row-key]').count(), 25);
    assert.ok(!/ranking|top/i.test(await text('#panel-detalle .panel-head')));
    // Subconjunto de tipos: solo PD => 2 filas
    await page.locator('#mk-tipos input[data-mk-tipo="E2"]').uncheck();
    assert.match(await text('#pg-info'), /Filas 1–2 de 2/);
    await page.locator('#mk-tipos input[data-mk-tipo="E2"]').check();
    await toggle.uncheck();
    assert.equal(await text('#pg-info'), apagado);
    assert.ok(!(await page.evaluate(() => location.hash)).includes('marcas='));
    // Recargar con marcas=1 conserva el filtro
    await open(desktop, 'e2', { marcas: '1' });
    assert.match(await text('#pg-info'), /de 107 /);
    report.casos.filtro = { filas: 107, programas: 39 };
  });

  await check('Estado vacío del filtro (2026) y «Quitar el filtro» devuelve el foco', async () => {
    await open(desktop, 'e2', { ejercicio: 2026, marcas: '1' });
    const empty = await text('#detail-table .empty');
    // #15: antes «No hay filas con observaciones de ejecución en este recorte (AC · 2026)…»; esa frase ya no se usa en ningún lado.
    // #16 (Cabildo): corte que no es de cierre, con PD seleccionado y sin filas PD en 2026.
    assert.equal(empty, 'En este recorte no hay filas con pagado mayor que devengado. Las observaciones por programa se evalúan solo al cierre de diciembre; este corte es de junio. Quitar el filtro');
    assert.doesNotMatch(empty, /observaciones de ejecución|todavía no se calcula|no se evalúa en este corte/);
    assert.ok(!/anomal/i.test(empty));
    const btn = page.locator('#detail-table .mk-clear');
    assert.ok((await btn.boundingBox()).height >= 44);
    await btn.click();
    assert.equal(await page.evaluate(() => document.activeElement.id), 'mk-on');
    assert.equal(await page.getByRole('checkbox', { name: 'Con marcas' }).isChecked(), false);
    assert.ok((await page.locator('#detail-table tbody tr[data-row-key]').count()) > 0);
  });

  await check('Leyenda: existe; en 2026 (junio) y en cierre usa los textos de Cabildo de #16', async () => {
    await open(desktop, 'e2', { ejercicio: 2026 });
    const leyenda = page.locator('#mk-legend');
    assert.equal(await text('#mk-legend summary'), '¿Qué significan las marcas?');
    await leyenda.locator('summary').click();
    assert.equal(await text('#mk-legend-count'), 'Observaciones en este recorte: 0 filas con pagado mayor que devengado. Las observaciones por programa se evalúan solo al cierre de diciembre; este corte es de junio.');
    const body = await text('#mk-legend-body');
    assert.match(body, /solo en cierres de diciembre/);
    assert.match(body, /En ese corte no se evalúan las observaciones por programa, pero «Pagado mayor que devengado» sí puede aparecer\./);
    assert.doesNotMatch(body, /E1|E2|no hay E1 ni E2|0 programas/);
    assert.match(body, /cuenta filas, no programas/);
    assert.ok(!/anomal/i.test(body));
    await open(desktop, 'e2');
    await page.locator('#mk-legend summary').click();
    assert.match(await text('#mk-legend-count'), /^Observaciones en este recorte: 2 filas con pagado mayor que devengado, 0 programas con devengado mayor que el vigente y 39 programas que devengaron menos del 50 % del vigente\.$/);
  });

  await check('Leyenda: muestra los cortes fuera de diciembre de meta.json, sin depender de los filtros', async () => {
    await page.route('**/data/meta.json', (route) => route.fulfill({
      json: { ...meta, cortes: { ...meta.cortes, 'AC-2026': '2026-09-30', 'EMAEE-2024': '2024-03-31', 'EMAEE-2026': '2026-12-31' } },
    }), { times: 1 });
    await open(desktop, 'e2', { ejercicio: 2026 });
    await page.locator('#mk-legend summary').click();
    const cortes = async () => (await text('#mk-legend-body')).match(/(?:AC|EMAEE) · \d{4}: el corte del \d{2}\/\d{2}\/\d{4}/g);
    const esperados = ['AC · 2026: el corte del 30/09/2026', 'EMAEE · 2024: el corte del 31/03/2024'];
    assert.deepEqual((await cortes())?.sort(), esperados);
    assert.doesNotMatch(await text('#mk-legend-body'), /30\/06\/2026/);
    await page.locator('input[name="tipo"][value="EMAEE"]').check({ force: true });
    await page.selectOption('#f-ejercicio', '2025');
    assert.deepEqual((await cortes())?.sort(), esperados);
    assert.equal(await text('#mk-legend-count'), 'Observaciones en este recorte: 0 filas con pagado mayor que devengado, 0 programas con devengado mayor que el vigente y 5 programas que devengaron menos del 50 % del vigente.');
  });

  // 4. Componente: estructura, teclado, identidad de nodo, orden PD/E2.
  await check('Chip: <details> nativo, prefijo sr-only, teclado, foco y nodo estable; PD y E2 conviven en ese orden', async () => {
    await open(desktop, 'e2', { programa: pd[0].clave.split('|')[4], partida: '11' });
    const fila = page.locator(`#detail-table tr[data-row-key="${pd[0].clave}"]`);
    const sub = page.locator(`#detail-table tr[data-row-key="${pd[0].clave}"] + tr.marks-row`);
    assert.deepEqual(await sub.locator('.mk').evaluateAll((e) => e.map((x) => x.dataset.id)), ['PD', 'E2']);
    assert.equal(await sub.locator('details.mk > summary > .sr-only').first().evaluate((e) => e.textContent), 'Marca: ');
    assert.ok(!(await sub.locator('details.mk summary').first().evaluate((s) => s.title || s.closest('.mk').title)), 'sin tooltip');
    assert.match(await text(`#detail-table tr[data-row-key="${pd[0].clave}"] + tr.marks-row .mk[data-id=PD] summary`), /^Marca: ⓘ Fila · Pagado mayor que devengado$/);
    assert.match(clean(await sub.locator('.mk[data-id=E2] summary').innerText()), /Programa · Devengó menos del 50 % del vigente/);
    const pdSummary = sub.locator('.mk[data-id=PD] summary');
    const e2Summary = sub.locator('.mk[data-id=E2] summary');
    await pdSummary.focus();
    await page.evaluate(() => { window.__tabla = document.querySelector('#detail-table tbody'); window.__row = document.querySelector('#detail-table tr.marks-row'); window.__sum = document.activeElement; });
    await page.keyboard.press('Enter');
    assert.equal(await pdSummary.evaluate((s) => s.parentElement.open), true);
    assert.equal(await page.evaluate(() => document.activeElement === window.__sum), true, 'el foco queda en el summary');
    await page.keyboard.press('Space');
    assert.equal(await pdSummary.evaluate((s) => s.parentElement.open), false);
    await page.keyboard.press('Enter');
    const det = sub.locator('.mk[data-id=PD] .det');
    const detText = await text(`#detail-table tr[data-row-key="${pd[0].clave}"] + tr.marks-row .mk[data-id=PD] .det`);
    assert.match(detText, /Criterio:.*Cálculo: Pagado .*Fuente: [^:]/);
    assert.ok(!/Fuente: Fuente:/.test(detText), 'Fuente repetida');
    assert.ok(detText.includes('Esto es una anomalía en los datos, no una acusación.'));
    assert.ok(detText.includes('¿Algo no coincide? Avisá en Issues'));
    assert.equal(await det.locator('a[href="' + `${CRIT}#pagado-mayor-que-devengado` + '"]').count(), 1);
    assert.equal(await det.locator(`a[href="${ISSUES}"]`).count(), 1);
    assert.equal(await det.locator('.nota').count(), 1);
    const corr = [].concat(meta.corridas?.['AC-2025'] ?? []).map((s) => s.split('::').pop());
    assert.ok(corr.length > 0, 'meta.json debe traer corridas[AC-2025]');
    assert.ok(detText.includes(`Fuente: ${corr.join('; ')} · Portal de Transparencia`), 'Fuente desde corrida_id');
    assert.ok(corr.every((n) => /\.xlsx$/i.test(n)), 'nombre de xlsx');
    assert.equal(await det.locator(`a[href="${meta.fuente}"]`).count(), 1);
    // Nada se re-renderizó: mismos nodos de tabla, sub-fila y summary.
    assert.equal(await page.evaluate(() => window.__tabla === document.querySelector('#detail-table tbody')
      && window.__row === document.querySelector('#detail-table tr.marks-row') && window.__sum.isConnected
      && window.__sum === document.querySelector('#detail-table tr.marks-row .mk summary')), true, 'identidad de nodos');
    await page.keyboard.press('Space');
    // Tab: chip PD → chip E2 → siguiente fila (sin trampa).
    await page.keyboard.press('Tab');
    assert.equal(await e2Summary.evaluate((s) => s === document.activeElement), true, 'Tab llega al chip E2');
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => !document.activeElement.closest('.mk')), true, 'Tab sale del último chip');
    // Programa: texto de alcance y montos fijos ante filtros de Unidad/Partida (filtro partida=11 activo).
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Enter');
    const e2Det = await text(`#detail-table tr[data-row-key="${pd[0].clave}"] + tr.marks-row .mk[data-id=E2] .det`);
    assert.match(e2Det, /Programa completo: \d+ filas de la jurisdicción .* Los montos de este cálculo no cambian con los filtros de Unidad ni de Partida\./);
    assert.ok(e2Det.includes(`${CRIT}#e2`) || (await page.locator(`a[href="${CRIT}#e2"]`).count()) > 0);
    // Con el filtro de Partida hay una fila por programa, pero el detalle cuenta todas las filas del programa.
    const n = Number(e2Det.match(/Programa completo: (\d+) filas/)[1]);
    const real = rows.filter((r) => progKey(r) === progKey(rows.find((x) => key(x) === pd[0].clave))).length;
    assert.equal(n, real);
    assert.ok(n > 1);
    // No tiñe la fila ni cambia los montos
    const celdas = await fila.locator('td').evaluateAll((e) => e.map((x) => x.innerText));
    assert.ok(celdas.length >= 6);
  });

  await check('Tres marcas: +1 marca más con aria-expanded/aria-controls, sin re-render', async () => {
    await open(desktop, 'tres', { programa: row754.programa, partida: '11' });
    const sub = page.locator(`#detail-table tr[data-row-key="${pd[0].clave}"] + tr.marks-row`);
    assert.deepEqual(await sub.locator('.mk').evaluateAll((e) => e.map((x) => x.dataset.id)), ['PD', 'E1', 'E2']);
    const more = sub.locator('.mk-more');
    assert.equal(await more.innerText(), '+1 marca más');
    assert.equal(await more.getAttribute('aria-expanded'), 'false');
    const target = await more.getAttribute('aria-controls');
    assert.equal(await page.locator(`#${target}`).isHidden(), true);
    assert.equal(await sub.locator('.mk:visible').count(), 2);
    await page.evaluate(() => { window.__row = document.querySelector('#detail-table tr.marks-row'); });
    await more.focus();
    await page.keyboard.press('Enter');
    assert.equal(await more.getAttribute('aria-expanded'), 'true');
    assert.equal(await sub.locator('.mk:visible').count(), 3);
    assert.equal(await page.evaluate(() => window.__row === document.querySelector('#detail-table tr.marks-row')), true);
    assert.ok((await more.boundingBox()).height >= 36);
    assert.match(await text(`#detail-table tr[data-row-key="${pd[0].clave}"] + tr.marks-row .mk[data-id=E1] summary`), /Programa · Devengado sin crédito vigente/);
  });

  await check('Neutralidad, contraste, tamaños y texto completo (desktop)', async () => {
    await open(desktop, 'e2', { marcas: '1' });
    const info = await page.evaluate(() => {
      const chips = [...document.querySelectorAll('#detail-table .mk')];
      return chips.slice(0, 60).map((d) => {
        const s = d.querySelector('summary'), cs = getComputedStyle(s), r = s.getBoundingClientRect();
        return {
          id: d.dataset.id, label: s.textContent, font: parseFloat(cs.fontSize), h: r.height, overflow: cs.textOverflow,
          fits: s.scrollWidth <= s.clientWidth + 1, color: cs.color, bg: cs.backgroundColor, border: cs.borderTopColor,
          bw: parseFloat(cs.borderTopWidth), host: getComputedStyle(d.closest('td')).backgroundColor,
        };
      });
    });
    assert.ok(info.length > 0);
    for (const c of info) {
      assert.doesNotMatch(c.label, /alerta|irregular|sospech|error|fraude|sobreejecuci|subejecuci|anomal/i);
      assert.doesNotMatch(c.label, /[⚠\p{Extended_Pictographic}]/u);
      assert.doesNotMatch(c.label, /[▲▼▶◀△▽!]/);
      assert.ok(c.font >= 14, `fuente ${c.font}`);
      assert.ok(c.h >= 36, `alto ${c.h}`);
      assert.notEqual(c.overflow, 'ellipsis');
      assert.ok(c.fits, 'texto del chip recortado');
      assert.ok(contrast(c.color, c.bg) >= 4.5, 'contraste del texto');
      assert.ok(contrast(c.border, c.host) >= 3, 'contraste del borde');
      const [r, g, b] = rgb(c.border);
      assert.ok(!(r > 140 && g < 100 && b < 100), `borde rojizo ${c.border}`);
      const [r2, g2, b2] = rgb(c.bg);
      assert.ok(!(r2 > 200 && g2 < 140 && b2 < 140), 'fondo rojizo');
    }
    // «anomalía» solo dentro de .det .nota
    const fuera = await page.evaluate(() => {
      const c = document.body.cloneNode(true);
      c.querySelectorAll('.det .nota').forEach((n) => n.remove());
      c.querySelectorAll('script').forEach((n) => n.remove());
      return c.textContent;
    });
    assert.ok(!/anomal/i.test(fuera), 'anomalía fuera de .det .nota');
    assert.ok((await page.locator('.det .nota').count()) > 0);
    const detCont = await page.evaluate(() => [...document.querySelectorAll('.det')].every((d) => getComputedStyle(d).fontSize && parseFloat(getComputedStyle(d).fontSize) >= 14));
    assert.ok(detCont);
    // Leyenda y filtro: texto de ≥ 14 px
    assert.ok(await page.evaluate(() => ['#mk-legend summary', '#mk-count', '#mk-filter label'].every((s) => parseFloat(getComputedStyle(document.querySelector(s)).fontSize) >= 14)));
    report.casos.neutralidad = { chipsMedidos: info.length, minFuente: Math.min(...info.map((c) => c.font)), minAlto: Math.min(...info.map((c) => c.h)) };
  });

  await check('Sub-fila sticky con «Ver todas» y scrollLeft = 271; paginador sin sub-filas', async () => {
    await open(desktop, 'e2', { todas: '1', marcas: '1' });
    assert.match(await text('#pg-info'), /^Filas 1–25 de 107/);
    assert.equal(await page.locator('#detail-table tbody tr[data-row-key]').count(), 25);
    assert.ok((await page.locator('#detail-table tr.marks-row').count()) >= 25);
    const m = await page.evaluate(() => {
      const sc = document.querySelector('#detail-scroll');
      const antes = document.querySelector('#detail-table .marks-wrap').getBoundingClientRect().left;
      sc.scrollLeft = 271;
      const wrap = document.querySelector('#detail-table .marks-wrap').getBoundingClientRect();
      const box = sc.getBoundingClientRect();
      return { antes, left: wrap.left, edge: box.left + sc.clientLeft, right: wrap.right, boxRight: box.right - (sc.offsetWidth - sc.clientWidth - sc.clientLeft), scrollLeft: sc.scrollLeft, max: sc.scrollWidth - sc.clientWidth };
    });
    assert.equal(m.scrollLeft, 271);
    assert.ok(Math.abs(m.left - m.edge) <= 2, `borde izquierdo ${JSON.stringify(m)}`);
    assert.ok(m.right <= m.boxRight + 2, 'el chip se sale por la derecha');
    report.casos.sticky = m;
  });

  await check('Tamaños de página 25/50/100 con detalle abierto', async () => {
    await open(desktop, 'e2', { marcas: '1' });
    for (const n of ['25', '50', '100']) {
      await page.selectOption('#page-size', n);
      await page.locator('#detail-table .mk summary').first().click();
      assert.equal(await page.locator('#detail-table tbody tr[data-row-key]').count(), Number(n));
      assert.match(await text('#pg-info'), new RegExp(`^Filas 1–${n} de`));
    }
  });

  await check('Mobile 390×844: chip dentro de .marks-slot, sin overflow, 44 px', async () => {
    for (const size of [mobile, [320, 700]]) {
      await open(size, 'e2', { programa: row754.programa });
      const m = await page.evaluate(() => {
        const chips = [...document.querySelectorAll('#detail-cards .mk')];
        return {
          n: chips.length, enSlot: chips.every((c) => c.closest('li.card')?.querySelector('.marks-slot')?.contains(c)),
          enLista: !!document.querySelector('#detail-cards .marks-slot .mk'),
          overflow: document.documentElement.scrollWidth - innerWidth,
          alto: Math.min(...chips.map((c) => c.querySelector('summary').getBoundingClientRect().height)),
          font: Math.min(...chips.map((c) => parseFloat(getComputedStyle(c.querySelector('summary')).fontSize))),
          tablaVisible: !!document.querySelector('#detail-table').getClientRects().length,
          finalDeTarjeta: [...document.querySelectorAll('#detail-cards li.card')].every((c) => c.lastElementChild.classList.contains('marks-slot')),
        };
      });
      assert.ok(m.n > 0 && m.enSlot && m.enLista && m.finalDeTarjeta);
      assert.ok(m.overflow <= 0, `overflow ${m.overflow}`);
      assert.ok(m.alto >= 44, `alto ${m.alto}`);
      assert.ok(m.font >= 14);
      assert.equal(m.tablaVisible, false);
      assert.equal(await page.locator('#detail-cards tr.marks-row').count(), 0);
      report.casos[`mobile-${size[0]}`] = m;
    }
    // Tres marcas en mobile: botón de ≥ 44 px
    await open(mobile, 'tres', { programa: row754.programa, partida: '11' });
    const more = page.locator('#detail-cards .mk-more');
    assert.ok((await more.first().boundingBox()).height >= 44);
  });

  await check('Sin portada: en / (scrollY = 0) no hay .mk ni texto de observaciones, aun con el módulo activo', async () => {
    mode = 'e2';
    await page.goto('about:blank');
    await page.setViewportSize({ width: desktop[0], height: desktop[1] });
    await page.goto(`${server.origin}/`);
    await page.locator('#kpis .kpi').first().waitFor();
    await page.waitForLoadState('networkidle');
    assert.equal(await page.evaluate(() => scrollY), 0);
    const estado = () => page.evaluate(() => ({
      mk: document.querySelectorAll('.mk').length, filas: document.querySelectorAll('tr.marks-row').length,
      texto: /observaciones|Pagado mayor|Devengó menos|Qué significan|anomal/i.test(document.body.textContent),
    }));
    assert.deepEqual(await estado(), { mk: 0, filas: 0, texto: false });
    await page.click('#tab-detalle');
    await page.locator('#mk-on').check();
    assert.ok((await page.locator('.mk').count()) > 0, 'en Detalle sí aparecen');
    assert.equal(await page.locator('#mk-legend').isVisible(), true);
    await page.click('#tab-anual');
    assert.deepEqual(await estado(), { mk: 0, filas: 0, texto: false });
  });

  await check('forced-colors y prefers-reduced-motion', async () => {
    await open(desktop, 'e2', { marcas: '1' });
    await page.emulateMedia({ forcedColors: 'active', reducedMotion: 'reduce' });
    const bw = await page.locator('#detail-table .mk summary').first().evaluate((s) => { const c = getComputedStyle(s); return [c.borderTopWidth, c.borderTopStyle]; });
    assert.deepEqual(bw, ['1px', 'solid']);
    await page.emulateMedia({ forcedColors: 'none', reducedMotion: 'reduce' });
    await page.locator('#detail-table .mk summary').first().click();
    assert.equal(await page.locator('#detail-table .mk[open] .det').first().evaluate((d) => getComputedStyle(d).animationName), 'none');
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    assert.notEqual(await page.locator('#detail-table .mk[open] .det').first().evaluate((d) => getComputedStyle(d).animationName), 'none');
    await page.emulateMedia({ reducedMotion: 'reduce' });
  });

  await check('Zoom 200 % (viewport 720 px de ancho CSS) sin overflow horizontal en tarjetas', async () => {
    await open([720, 450], 'e2', { programa: row754.programa });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.ok((await page.locator('#detail-cards .mk').count()) > 0);
  });


  await check('marcas_tipos vacío sobrevive a la recarga', async () => {
    await open(desktop, 'e2', { marcas: '1' });
    for (const id of ['E1', 'E2', 'PD']) await page.locator(`#mk-tipos input[data-mk-tipo="${id}"]`).uncheck();
    assert.ok((await page.evaluate(() => location.hash)).includes('marcas_tipos=&') || (await page.evaluate(() => location.hash)).endsWith('marcas_tipos='));
    assert.match(await text('#pg-info'), /Filas 0–0 de 0/);
    await page.reload();
    await page.locator('#pg-info:text-matches("^Filas ")').waitFor({ state: 'attached' });
    await page.waitForLoadState('networkidle');
    assert.deepEqual(await page.locator('#mk-tipos input').evaluateAll((e) => e.map((x) => x.checked)), [false, false, false]);
    assert.match(await text('#pg-info'), /Filas 0–0 de 0/);
    assert.equal(await page.locator('#detail-table .mk-clear').count(), 1);
  });

  await check('Cambio AC↔EMAEE con el filtro encendido', async () => {
    await open(desktop, 'e2', { marcas: '1' });
    assert.match(await text('#pg-info'), /de 107 /);
    await page.locator('input[name="tipo"][value="EMAEE"]').check({ force: true });
    assert.match(await text('#pg-info'), /de 11 · página 1 de 1$/);
    assert.match(await text("#mk-count"), /^11 filas con marcas en este recorte\. El filtro cuenta filas\.$/);
    assert.ok((await page.evaluate(() => location.hash)).includes('marcas=1'));
    assert.equal(await page.locator('#detail-table tbody tr[data-row-key]').evaluateAll((e) => e.every((x) => x.dataset.rowKey.startsWith('EMAEE|2025|'))), true);
    await page.locator('input[name="tipo"][value="AC"]').check({ force: true });
    assert.match(await text('#pg-info'), /de 107 /);
  });

  await check('Programa de 9 filas y filtros de Unidad/Partida conservan el cálculo completo', async () => {
    const [clave, e] = e2Largo;
    const [tipo, ejercicio] = clave.split('|');
    const prog = e.r.programa;
    const bloque = async (params) => {
      await open(desktop, 'e2', { tipo, ejercicio, programa: prog, ...params });
      const sub = page.locator('#detail-table tr.marks-row').first();
      await sub.locator('.mk[data-id=E2] summary').click();
      const det = clean(await sub.locator('.mk[data-id=E2] .det').innerText());
      return { det, filas: await page.locator('#detail-table tbody tr[data-row-key]').count() };
    };
    const todo = await bloque({});
    assert.equal(todo.filas, 9);
    assert.match(todo.det, /Programa completo: 9 filas de la jurisdicción /);
    const calculo = (d) => d.match(/Cálculo: (.*?) Fuente:/)[1];
    for (const params of [{ partida: rowsLargo[0].partida_codigo }, { unidad: rowsLargo[0].unidad, partida: rowsLargo[0].partida_codigo }]) {
      const uno = await bloque(params);
      assert.ok(uno.filas >= 1 && uno.filas < 9, `filtro ${JSON.stringify(Object.keys(params))}: ${uno.filas} filas`);
      assert.match(uno.det, /Programa completo: 9 filas/);
      assert.equal(calculo(uno.det), calculo(todo.det), 'el cálculo cambió con el filtro');
    }
    report.casos.programa9 = { programa: prog, filas: 9 };
  });

  await check('tipos_activos parcial: solo casillas y chips de los tipos activos', async () => {
    await open(desktop, 'parcial', { marcas: '1' });
    assert.deepEqual(await page.locator('#mk-tipos input').evaluateAll((e) => e.map((x) => x.dataset.mkTipo)), ['E2']);
    assert.match(await text('#pg-info'), /de 107 /);
    assert.equal(await page.locator('.mk[data-id=PD], .mk[data-id=E1]').count(), 0);
    const reglas = clean(await page.locator('#mk-legend-body').evaluate((e) => e.textContent));
    assert.match(reglas, /Programa · Devengó menos del 50 % del vigente/);
    assert.ok(!/Fila · Pagado mayor que devengado/.test(reglas) && !/Programa · Devengado mayor que el vigente/.test(reglas));
  });

  await check('PD en 2026 con fixture sintético (sin E1/E2)', async () => {
    await open(desktop, 'pd2026', { ejercicio: 2026, marcas: '1' });
    assert.match(await text('#pg-info'), /Filas 1–1 de 1 /);
    assert.deepEqual(await page.locator('#detail-table .mk').evaluateAll((e) => e.map((x) => x.dataset.id)), ['PD']);
    await page.locator('#mk-legend summary').click();
    // Solo PD activo: ni conteo de observaciones ni mención de E1/E2 en la leyenda.
    assert.equal(await page.locator('#mk-legend-count').count(), 0);
    assert.doesNotMatch(await text('#mk-legend-body'), /Observaciones de ejecución|E1|E2/);
    assert.match(await text('#mk-count'), /^1 fila con marcas en este recorte\. El filtro cuenta filas\.$/);
    await page.locator('#mk-tipos input[data-mk-tipo="PD"]').uncheck();
    const vacio = await text('#detail-table .empty');
    assert.match(vacio, /^No hay filas con marcas en este recorte \(AC · 2026\)\./);
    assert.doesNotMatch(vacio, /observaciones|E1|E2/);
  });

  await check('E1 sin marcas en AC 2025: estado vacío y «Quitar el filtro»', async () => {
    await open(desktop, 'e1vacio', { marcas: '1' });
    // #15 (Cabildo): antes «No hay filas con observaciones de ejecución en este recorte (AC · 2025)…» y «0 filas con observaciones (0 programas)».
    assert.equal(await text('#detail-table .empty'), 'No hay programas con devengado mayor que el vigente en este recorte. Quitar el filtro');
    assert.equal(await text('#mk-count'), '0 filas con marcas en este recorte. El filtro cuenta filas.');
    assert.equal(await page.locator('#mk-tipos input[data-mk-tipo=E1]').isDisabled(), true);
    await page.locator('#detail-table .mk-clear').click();
    assert.equal(await page.evaluate(() => document.activeElement.id), 'mk-on');
    assert.match(await text('#pg-info'), /de 1\.030 /);
    assert.ok(!(await page.evaluate(() => location.hash)).includes('marcas='));
  });

  // #23: dos filas que antes compartían clave (AC 2025, jur 125, programa 267, partida 03; función 40300 Transporte vs 40500 Agricultura; misma finalidad 40000).
  // La marca PD de la primera no se contagia a la segunda. El fixture se arma a mano: no es un cálculo de producción.
  await check('Claves únicas: una marca de fila no se contagia a la fila hermana (finalidad/función distintas)', async () => {
    const hermanas = rows.filter((r) => r.tipo === 'AC' && r.ejercicio === 2025 && r.jur_codigo === '125'
      && r.programa.startsWith('267 - ') && r.partida_codigo === '03');
    const transporte = hermanas.filter((r) => r.funcion_cod === '40300'), agro = hermanas.filter((r) => r.funcion_cod === '40500');
    assert.equal(transporte.length, 1, 'Transporte 40300'); assert.equal(agro.length, 1, 'Agricultura 40500');
    assert.notEqual(key(transporte[0]), key(agro[0]));
    assert.equal(hermanas.filter((r) => BigInt(r.pagado) > BigInt(r.devengado)).length, 1);
    assert.ok(BigInt(transporte[0].pagado) > BigInt(transporte[0].devengado), 'La fila de Transporte es la que tiene PD');
    marcasBody.hermanas = { version: 1, tipos_activos: ['PD'], marcas: [{ id: 'PD', alcance: 'fila', clave: key(transporte[0]), calculo: 'Fixture sintético de PD (clave única).' }] };
    const params = { jur: '125', programa: transporte[0].programa, partida: '03', unidad: transporte[0].unidad };
    for (const [layout, size, rowSel, chipSel] of [['tabla', desktop, '#detail-table tbody tr[data-row-key]', '#detail-table .mk'], ['tarjeta', mobile, '#detail-cards > li[data-row-key]', '#detail-cards .mk']]) {
      await open(size, 'hermanas', params);
      const claves = await page.locator(rowSel).evaluateAll((e) => e.map((x) => x.dataset.rowKey));
      assert.deepEqual(claves.sort(), [key(transporte[0]), key(agro[0])].sort(), layout);
      const marcada = await page.locator(`${rowSel.replace('[data-row-key]', '')}[data-row-key="${key(transporte[0])}"]`).count();
      assert.equal(marcada, 1);
      assert.equal(await page.locator(chipSel).count(), 1, `${layout}: una sola marca`);
      const chipDe = await page.locator(chipSel).first().evaluate((el) => (el.closest('tr.marks-row')?.previousElementSibling ?? el.closest('li')).dataset.rowKey);
      assert.equal(chipDe, key(transporte[0]), `${layout}: la marca va en la fila de Transporte`);
      // Con el filtro «Con marcas» queda solo la fila marcada.
      await open(size, 'hermanas', { ...params, marcas: '1' });
      assert.deepEqual(await page.locator(rowSel).evaluateAll((e) => e.map((x) => x.dataset.rowKey)), [key(transporte[0])], `${layout}: filtro`);
    }
  });

  // ---- Marcas PD reales (web/data/marcas.json publicado) ----
  const sets = (w) => new Set(w.marks.filter(([, ids]) => ids.includes('PD')).map(([k]) => k));
  const esperadoVista = (tipo, ejercicio) => new Set(pdReal.filter((r) => r.tipo === tipo && r.ejercicio === ejercicio).map(key));
  const rowPorClave = new Map(rows.map((r) => [key(r), r]));
  const VISTAS = [['AC', 2024], ['AC', 2025], ['AC', 2026], ['EMAEE', 2024], ['EMAEE', 2025]];

  await check('PD real: 73 filas = 17 / 32 / 22 / 0 / 2, claves iguales al cálculo derivado de gastos.json', async () => {
    let total = 0; const medido = {};
    for (const [tipo, ejercicio] of VISTAS) {
      await open(desktop, 'real', { tipo, ejercicio });
      const w = await walk();
      const got = sets(w);
      assert.deepEqual(got, esperadoVista(tipo, ejercicio), `${tipo} ${ejercicio}`);
      assert.equal(got.size, EXPECTED_PD[`${tipo}-${ejercicio}`]);
      // Con E2 publicado, cada fila marcada trae exactamente lo que le corresponde, en orden PD → E2: PD si está en pdRealKeys y E2 si su programa está en e2Keys. Nunca E1.
      const esperadoIds = (k) => [...(pdRealKeys.has(k) ? ['PD'] : []), ...(e2Keys.has(progKey(rowPorClave.get(k))) ? ['E2'] : [])];
      for (const [k, ids] of w.marks) assert.deepEqual(ids, esperadoIds(k), `${tipo} ${ejercicio}: marcas de ${k}`);
      const marcadasEsperadas = rows.filter((r) => r.tipo === tipo && r.ejercicio === ejercicio && esperadoIds(key(r)).length).map(key);
      assert.deepEqual(w.marks.map(([k]) => k).sort(), marcadasEsperadas.sort(), `${tipo} ${ejercicio}: filas marcadas = PD ∪ E2`);
      assert.equal(w.keys.length, rows.filter((r) => r.tipo === tipo && r.ejercicio === ejercicio).length, 'filas no cambian');
      medido[`${tipo}-${ejercicio}`] = got.size; total += got.size;
    }
    assert.equal(total, 73);
    report.casos.pdReal = { ...medido, total };
  });

  await check('PD real: mismas filas con vigente / devengado / pagado y con otro orden', async () => {
    const res = {};
    for (const metrica of ['vigente', 'devengado', 'pagado']) {
      await open(desktop, 'real', { metrica });
      const w = await walk();
      assert.deepEqual(sets(w), esperadoVista('AC', 2025), `metrica=${metrica}`);
      res[metrica] = sets(w).size;
    }
    await open(desktop, 'real', { metrica: 'devengado' });
    await page.selectOption('#page-size', '100');
    await page.locator('#detail-table th button[data-sort="jn"]').click();
    const w = await walk();
    assert.deepEqual(sets(w), esperadoVista('AC', 2025), 'orden por jurisdicción');
    report.casos.pdMetricas = res;
  });

  await check('PD + E1 + E2 reales: filtro «Con marcas» cuenta filas sin duplicar, leyenda, filtro y vacíos con los textos de Cabildo (#16)', async () => {
    await open(desktop, 'real', { marcas: '1' });
    // #16: con E2 publicado cambian conteo, leyenda y filtro respecto de #15 (PD + E1 sin E2).
    const unionAc25 = rows.filter((r) => r.tipo === 'AC' && r.ejercicio === 2025 && (e2Keys.has(progKey(r)) || pdRealKeys.has(key(r)))).length;
    assert.equal(unionAc25, 137, 'PD ∪ E2 en AC 2025: 32 + 107 − 2 filas que tienen ambas');
    assert.match(await text('#pg-info'), new RegExp(`de ${unionAc25} · página 1 de 6$`));
    assert.equal(await text('#mk-count'), `${unionAc25} filas con marcas en este recorte. El filtro cuenta filas.`);
    assert.deepEqual(await page.locator('#mk-tipos input').evaluateAll((e) => e.map((x) => x.dataset.mkTipo)), ['PD', 'E1', 'E2'], 'orden PD → E1 → E2');
    await page.locator('#mk-legend summary').click();
    const ley = await text('#mk-legend-body');
    assert.doesNotMatch(ley, /Observaciones de ejecución|\bE[12]\b|anomal|sobreejecuci|subejecuci|todavía no se calcul/i);
    assert.equal(await page.locator('#mk-legend-pd').count(), 0);
    assert.deepEqual(await page.locator('#mk-tipos label').allInnerTexts(), ['Pagado mayor que devengado (32 filas)', 'Devengado mayor que el vigente (0 programas)', 'Devengó menos del 50 % del vigente (39 programas)']);
    assert.deepEqual(await page.locator('#mk-tipos input').evaluateAll((e) => e.map((x) => x.disabled)), [false, true, false], 'E1 con 0 programas: visible pero deshabilitada; E2 habilitada');
    assert.equal(await text('#mk-legend-count'), 'Observaciones en este recorte: 32 filas con pagado mayor que devengado, 0 programas con devengado mayor que el vigente y 39 programas que devengaron menos del 50 % del vigente.');
    await open(desktop, 'real', { tipo: 'EMAEE', ejercicio: 2024, marcas: '1' });
    await page.locator('#mk-legend summary').click();
    assert.equal(await text('#mk-legend-count'), 'Observaciones en este recorte: 0 filas con pagado mayor que devengado, 0 programas con devengado mayor que el vigente y 4 programas que devengaron menos del 50 % del vigente.');
    assert.deepEqual(await page.locator('#mk-tipos label').allInnerTexts(), ['Pagado mayor que devengado (0 filas)', 'Devengado mayor que el vigente (0 programas)', 'Devengó menos del 50 % del vigente (4 programas)']);
    assert.match(await text('#pg-info'), /de 19 /);
    // Solo PD tildado y 0 filas en un cierre (hueco de Cabildo). E1 está deshabilitada con 0 programas, por eso se entra por el hash.
    await open(desktop, 'real', { tipo: 'EMAEE', ejercicio: 2024, marcas: '1', marcas_tipos: 'PD' });
    assert.equal(await text('#detail-table .empty'), 'No hay filas con pagado mayor que devengado en este recorte. Quitar el filtro');
    await open(desktop, 'real', { ejercicio: 2026, marcas: '1' });
    assert.match(await text('#pg-info'), /de 22 /);
    assert.equal(await page.locator('.mk[data-id=E1], .mk[data-id=E2]').count(), 0);
    await page.locator('#mk-legend summary').click();
    assert.equal(await text('#mk-legend-count'), 'Observaciones en este recorte: 22 filas con pagado mayor que devengado. Las observaciones por programa se evalúan solo al cierre de diciembre; este corte es de junio.');
    assert.equal(await text('#mk-tipos label:has([data-mk-tipo=E1])'), 'Devengado mayor que el vigente (no se evalúa en este corte)');
    assert.equal(await text('#mk-tipos label:has([data-mk-tipo=E2])'), 'Devengó menos del 50 % del vigente (no se evalúa en este corte)');
    assert.deepEqual(await page.locator('#mk-tipos input').evaluateAll((e) => e.map((x) => x.disabled)), [false, true, true]);
    assert.ok(!/0 programas/.test(await text('#mk-filter') + await text('#mk-legend-body')), '«0 programas» nunca en un corte de junio');
  });

  await check('PD real: cálculo y nota literales (docs y UI), «anomalía» una sola vez por detalle', async () => {
    const docs = [...await notaDocs('criterios-observaciones.md'), ...await notaDocs('desvios.md')];
    assert.equal(docs.length, 2);
    for (const d of docs) assert.equal(d, NOTA_PD, 'nota de docs');
    const muestra = [pd[0], pd[1]].map((m) => rows.find((r) => key(r) === m.clave));
    muestra.push(pdReal.find((r) => r.ejercicio === 2026), pdReal.find((r) => r.tipo === 'EMAEE'));
    for (const r of muestra) {
      await open(desktop, 'real', { tipo: r.tipo, ejercicio: r.ejercicio, jur: r.jur_codigo, unidad: r.unidad, programa: r.programa, partida: r.partida_codigo });
      const chip = page.locator(`#detail-table tr[data-row-key="${key(r)}"] + tr.marks-row .mk[data-id=PD]`);
      await chip.locator('summary').click();
      const det = chip.locator('.det');
      const lineas = await det.locator('p').allInnerTexts();
      assert.ok(lineas.map(clean).includes(`Cálculo: ${calculoPd(r)}`), `cálculo ${key(r)}: ${lineas}`);
      assert.equal(clean(await det.locator('.nota').innerText()), NOTA_PD);
      assert.equal(await det.locator('.nota').count(), 1);
      const t = await det.innerText();
      assert.equal((t.match(/anomal/gi) ?? []).length, 1, 'anomalía una vez');
      assert.ok(!t.includes('Esto es una anomalía en los datos, no una acusación.Esto'), 'sin duplicar');
      assert.equal(await det.locator(`a[href="${CRIT}#pagado-mayor-que-devengado"]`).count(), 1);
      assert.ok(t.includes('¿Algo no coincide? Avisá en Issues'));
    }
    // Fuera de .det .nota no aparece «anomalía»
    await open(desktop, 'real', { marcas: '1' });
    await page.locator('#detail-table .mk summary').first().click();
    const fuera = await page.evaluate(() => { const c = document.body.cloneNode(true); c.querySelectorAll('.det .nota, script').forEach((n) => n.remove()); return c.textContent; });
    assert.ok(!/anomal/i.test(fuera));
    report.casos.pdTexto = { muestras: muestra.length };
  });

  await check('PD real: teclado (Tab, Enter, Espacio), foco en summary y sin re-render', async () => {
    const r = rows.find((x) => key(x) === pd[0].clave);
    await open(desktop, 'real', { programa: r.programa, partida: r.partida_codigo });
    const summ = page.locator(`#detail-table tr[data-row-key="${key(r)}"] + tr.marks-row .mk[data-id=PD] summary`);
    await summ.focus();
    await page.evaluate(() => { window.__tbody = document.querySelector('#detail-table tbody'); window.__sum = document.activeElement; });
    await page.keyboard.press('Enter');
    assert.equal(await summ.evaluate((e) => e.parentElement.open), true);
    await page.keyboard.press('Space');
    assert.equal(await summ.evaluate((e) => e.parentElement.open), false);
    await page.keyboard.press('Space');
    assert.equal(await summ.evaluate((e) => e.parentElement.open), true);
    assert.equal(await page.evaluate(() => document.activeElement === window.__sum && window.__tbody === document.querySelector('#detail-table tbody')), true);
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => !!document.activeElement.closest('.det a')), true, 'Tab entra al enlace del detalle');
  });

  await check('PD real + E2 (fixture): programas 754 y 773 muestran PD y luego E2', async () => {
    for (const m of pd) {
      const r = rows.find((x) => key(x) === m.clave);
      await open(desktop, 'realE2', { programa: r.programa, partida: '11' });
      const ids = await page.locator(`#detail-table tr[data-row-key="${m.clave}"] + tr.marks-row .mk`).evaluateAll((e) => e.map((x) => x.dataset.id));
      assert.deepEqual(ids, ['PD', 'E2'], r.programa);
    }
    await open(desktop, 'realE2', { marcas: '1' });
    // Unión E2 ∪ PD en AC 2025, calculada desde los datos (filas, no claves).
    const union = rows.filter((r) => r.tipo === 'AC' && r.ejercicio === 2025 && (e2Keys.has(progKey(r)) || pdRealKeys.has(key(r)))).length;
    assert.equal(await text('#mk-count'), `${union} filas con marcas en este recorte. El filtro cuenta filas.`);
    // PD + E1 + E2 activos: una sola línea de leyenda (#16), sin duplicar filas que tienen PD y E2.
    await page.locator('#mk-legend summary').click();
    const pdN = pdReal.filter((r) => r.tipo === 'AC' && r.ejercicio === 2025).length;
    assert.equal(await page.locator('#mk-legend-pd').count(), 0);
    assert.equal(await text('#mk-legend-count'), `Observaciones en este recorte: ${pdN} filas con pagado mayor que devengado, 0 programas con devengado mayor que el vigente y 39 programas que devengaron menos del 50 % del vigente.`);
    assert.equal(await text('#mk-tipos label:has([data-mk-tipo=PD])'), `Pagado mayor que devengado (${pdN} filas)`);
    assert.match(await text('#mk-tipos label:has([data-mk-tipo=E2])'), /\(\d+ programas\)$/);
  });

  await check('PD real mobile 390×844 y 320×700: chip dentro de la tarjeta, sin overflow, contraste ≥ 4,5', async () => {
    const r = rows.find((x) => key(x) === pd[0].clave);
    for (const size of [mobile, [320, 700]]) {
      await open(size, 'real', { programa: r.programa, partida: r.partida_codigo });
      const card = page.locator(`#detail-cards li.card[data-row-key="${key(r)}"]`);
      const chip = card.locator('.mk[data-id=PD]');
      await chip.locator('summary').click();
      const m = await page.evaluate((k) => {
        const c = document.querySelector(`#detail-cards li.card[data-row-key="${k}"]`), ch = c.querySelector('.mk');
        const cr = c.getBoundingClientRect(), hr = ch.getBoundingClientRect();
        const col = (el) => { const cs = getComputedStyle(el); let bg = cs.backgroundColor, n = el; while (/rgba\(.*, 0\)|transparent/.test(bg) && n.parentElement) { n = n.parentElement; bg = getComputedStyle(n).backgroundColor; } return [cs.color, bg]; };
        return {
          dentro: c.contains(ch), right: hr.right, cardRight: cr.right, left: hr.left, cardLeft: cr.left,
          overflow: document.documentElement.scrollWidth - innerWidth, viewport: [innerWidth, innerHeight],
          cardBox: [cr.left, cr.right, cr.top, cr.bottom], chipBox: [hr.left, hr.right, hr.top, hr.bottom],
          sumAlto: ch.querySelector('summary').getBoundingClientRect().height, notaAlto: ch.querySelector('.det .nota').getBoundingClientRect().height,
          sum: col(ch.querySelector('summary')), nota: col(ch.querySelector('.det .nota')), calc: col(ch.querySelector('.det p:nth-child(3)')),
        };
      }, key(r));
      assert.ok(m.dentro && m.right <= m.cardRight + 0.5 && m.left >= m.cardLeft - 0.5, `chip fuera de la tarjeta ${JSON.stringify(m)}`);
      assert.ok(m.overflow <= 0, `overflow ${m.overflow}`);
      for (const k of ['sum', 'nota', 'calc']) assert.ok(contrast(m[k][0], m[k][1]) >= 4.5, `contraste ${k} ${size[0]}`);
      const det = await chip.locator('.det').boundingBox();
      assert.ok(det.x + det.width <= size[0] + 0.5);
      report.casos[`pdMobile-${size[0]}`] = {
        viewport: m.viewport, contains: m.dentro, overflow: m.overflow, cardBox: m.cardBox, chipBox: m.chipBox,
        detRight: det.x + det.width, sumAlto: m.sumAlto, notaAlto: m.notaAlto,
        contraste: Object.fromEntries(['sum', 'nota', 'calc'].map((k) => [k, Number(contrast(m[k][0], m[k][1]).toFixed(2))])),
      };
    }
  });

  // ---- E1 (#15): recálculo independiente sobre gastos.json y fixtures de UI (los de reglas de borde y truncado viven en tests/test_export_web.py) ----
  const marcasPublicadas = JSON.parse(await readFile(`${web}data/marcas.json`, 'utf8'));
  await check('PD + E1 + E2 reales: contrato publicado (umbral_e2 = 50), 0 E1 y 99 E2 contra el recálculo independiente en BigInt, leyenda y filtro por vista', async () => {
    assert.deepEqual(marcasPublicadas.tipos_activos, ['PD', 'E1', 'E2']);
    assert.equal(marcasPublicadas.version, 1);
    assert.equal(marcasPublicadas.umbral_e2, 50);
    assert.equal(marcasPublicadas.marcas.filter((m) => m.id === 'E1').length, 0);
    assert.equal(marcasPublicadas.marcas.filter((m) => m.id === 'PD').length, 73);
    const e2Pub = marcasPublicadas.marcas.filter((m) => m.id === 'E2');
    assert.equal(e2Pub.length, 99);
    assert.deepEqual(new Set(e2Pub.map((m) => m.clave)), e2Keys, 'claves E2 publicadas = recálculo independiente');
    assert.ok(e2Pub.every((m) => m.alcance === 'programa' && /^Al cierre de \d{4}, este programa devengó (?:menos del 0,1|el \d+,\d) % de su presupuesto vigente \(.+ de .+\)\. El criterio marca menos del 50 %\.$/.test(m.calculo) && !/anomal|Fuente:/.test(m.calculo)), 'calculo de E2 sin nota ni Fuente');
    const PROG_E2 = { 'AC-2024': 51, 'AC-2025': 39, 'EMAEE-2024': 4, 'EMAEE-2025': 5 };
    for (const [v, n] of Object.entries(PROG_E2)) assert.equal(counts[v].programas, n, `programas E2 ${v}`);
    const cierres = new Set([...programs.values()].map((e) => `${e.r.tipo}-${e.r.ejercicio}`));
    assert.deepEqual([...cierres].sort(), ['AC-2024', 'AC-2025', 'EMAEE-2024', 'EMAEE-2025']);
    const e1 = [...programs].filter(([, e]) => e.d > e.v && e.v >= 0n).map(([k]) => k);
    assert.deepEqual(e1, []);
    const porVista = {};
    for (const [tipo, ejercicio] of [['AC', 2024], ['AC', 2025], ['EMAEE', 2024], ['EMAEE', 2025], ['AC', 2026], ['EMAEE', 2026]]) {
      const v = `${tipo}-${ejercicio}`, cierre = ejercicio !== 2026, n = EXPECTED_PD[v] ?? 0;
      await open(desktop, 'real', { tipo, ejercicio, marcas: '1' });
      await page.locator('#mk-legend summary').click();
      const f = n === 1 ? 'fila' : 'filas';
      const leyenda = await text('#mk-legend-count');
      const filtro = await page.locator('#mk-tipos label').allInnerTexts();
      const orden = await page.locator('#mk-tipos input').evaluateAll((e) => e.map((x) => [x.dataset.mkTipo, x.disabled]));
      assert.deepEqual(orden, [['PD', false], ['E1', true], ['E2', !cierre]], `${v}: orden PD → E1 → E2, E1 visible y deshabilitada, E2 habilitada solo en cierres`);
      assert.equal(await page.locator('.mk[data-id=E1]').count(), 0, `${v}: sin chips E1`);
      const k = counts[v]?.programas ?? 0;
      if (cierre) {
        // Filas E2 por vista contadas en la tabla (`.mk[data-id=E2]`), contra el recálculo.
        const w2 = await walk();
        assert.equal(w2.marks.filter(([, ids]) => ids.includes('E2')).length, counts[v].filas, `${v}: filas E2`);
      } else assert.equal(await page.locator('.mk[data-id=E2]').count(), 0, `${v}: sin chips E2 en junio`);
      if (cierre) {
        assert.equal(leyenda, `Observaciones en este recorte: ${n} ${f} con pagado mayor que devengado, 0 programas con devengado mayor que el vigente y ${k} programas que devengaron menos del 50 % del vigente.`, v);
        assert.deepEqual(filtro, [`Pagado mayor que devengado (${n} ${f})`, 'Devengado mayor que el vigente (0 programas)', `Devengó menos del 50 % del vigente (${k} programas)`], v);
      } else {
        assert.equal(leyenda, `Observaciones en este recorte: ${n} ${f} con pagado mayor que devengado. Las observaciones por programa se evalúan solo al cierre de diciembre; este corte es de junio.`, v);
        assert.deepEqual(filtro, [`Pagado mayor que devengado (${n} ${f})`, 'Devengado mayor que el vigente (no se evalúa en este corte)', 'Devengó menos del 50 % del vigente (no se evalúa en este corte)'], v);
        assert.ok(!/0 programas/.test(leyenda + filtro.join(' ') + await text('#mk-legend-body')), `${v}: «0 programas» nunca en junio`);
      }
      if (n === 0 && !cierre) {
        const vacio = await text('#detail-table .empty');
        assert.equal(vacio, 'En este recorte no hay filas con pagado mayor que devengado. Las observaciones por programa se evalúan solo al cierre de diciembre; este corte es de junio. Quitar el filtro', v);
        assert.ok(!/0 programas/.test(vacio));
      }
      porVista[v] = { filasPD: n, programasE1: cierre ? 0 : 'no se evalúa', programasE2: cierre ? k : 'no se evalúa', filasE2: cierre ? counts[v].filas : 'no se evalúa', leyenda, filtro, e1Deshabilitada: true };
    }
    await open(desktop, 'real', { marcas: '1' });
    assert.equal(await page.locator('.mk[data-id=E1]').count(), 0);
    report.casos.e1e2Real = { cierres: [...cierres].sort(), programasE1: e1.length, porVista };
  });

  const rowsAc25 = rows.filter((r) => r.tipo === 'AC' && r.ejercicio === 2025);
  const progA = progKey(row754), rowsA = rowsAc25.filter((r) => progKey(r) === progA);
  const pdProgs = new Set(pdReal.map(progKey));
  const rowB = rowsAc25.find((r) => progKey(r) !== progA && !pdProgs.has(progKey(r)));
  const progB = progKey(rowB), rowsB = rowsAc25.filter((r) => progKey(r) === progB);
  const CALC_POS = 'Al cierre de 2025, el devengado de este programa ($ 1.010,00) supera su presupuesto vigente ($ 1.000,00) en $ 10,00 (1,0 %).';
  const CALC_CERO = 'Al cierre de 2025, este programa devengó $ 500,00 con un presupuesto vigente de $ 0,00.';
  const pdFix = { id: 'PD', alcance: 'fila', clave: pd[0].clave, calculo: 'Fixture de PD.' };
  marcasBody.e1dos = { version: 1, tipos_activos: ['PD', 'E1'], marcas: [pdFix,
    { id: 'E1', alcance: 'programa', clave: progA, calculo: CALC_POS },
    { id: 'E1', alcance: 'programa', clave: progB, sin_vigente: true, calculo: CALC_CERO }] };
  marcasBody.e1uno = { version: 1, tipos_activos: ['PD', 'E1'], marcas: [pdFix, { id: 'E1', alcance: 'programa', clave: progA, calculo: CALC_POS }] };
  marcasBody.e1ceros = { version: 1, tipos_activos: ['PD', 'E1'], marcas: [] };
  const corrAc25 = [].concat(meta.corridas?.['AC-2025'] ?? []).map((s) => s.split('::').pop()).join('; ');
  const nota = 'Esto es una anomalía en los datos, no una acusación.';

  await check('E1 fixture: chips «Programa · Devengado mayor que el vigente» / «sin crédito vigente», detalle compuesto, nota una vez, orden PD → E1', async () => {
    await open(desktop, 'e1dos', { programa: row754.programa, partida: '11' });
    const sub = page.locator(`#detail-table tr[data-row-key="${pd[0].clave}"] + tr.marks-row`);
    assert.deepEqual(await sub.locator('.mk').evaluateAll((e) => e.map((x) => x.dataset.id)), ['PD', 'E1'], 'co-ocurrencia: PD y luego E1');
    assert.equal(await text(`#detail-table tr[data-row-key="${pd[0].clave}"] + tr.marks-row .mk[data-id=E1] summary`), 'Marca: ⓘ Programa · Devengado mayor que el vigente');
    const e1 = sub.locator('.mk[data-id=E1]');
    await e1.locator('summary').click();
    const lineas = (await e1.locator('.det p').allInnerTexts()).map(clean);
    assert.ok(lineas.includes(`Cálculo: ${CALC_POS}`), lineas.join(' | '));
    assert.ok(lineas.some((l) => l.startsWith(`Fuente: ${corrAc25} · Portal de Transparencia`)), lineas.join(' | '));
    assert.ok(lineas.includes('Criterio: En el programa, la suma del devengado es mayor que la suma del presupuesto vigente (cortes de cierre). Ver el criterio'));
    assert.ok(clean(await e1.locator('.det').innerText()).includes(`Cálculo: ${CALC_POS} Fuente: ${corrAc25} · Portal de Transparencia`), 'compuesto con vigente');
    assert.equal(clean(await e1.locator('.det .nota').innerText()), nota);
    assert.equal(((await e1.locator('.det').innerText()).match(/anomal/gi) ?? []).length, 1);
    assert.equal(await e1.locator(`a[href="${CRIT}#e1"]`).count(), 1);
    assert.ok((await e1.locator('.det').innerText()).includes('¿Algo no coincide? Avisá en Issues'));
    assert.ok(!(await e1.locator('.det').innerText()).includes('%') || !/\(0,0 %\)/.test(await e1.locator('.det').innerText()));
    // Sin vigente: chip distinto, sin porcentaje, nota en su propia línea.
    await open(desktop, 'e1dos', { programa: rowB.programa, jur: rowB.jur_codigo });
    const chip = page.locator('#detail-table tr.marks-row .mk[data-id=E1]').first();
    assert.equal(clean(await chip.locator('summary').innerText()), 'Marca: ⓘ Programa · Devengado sin crédito vigente');
    await chip.locator('summary').click();
    const l2 = (await chip.locator('.det p').allInnerTexts()).map(clean);
    assert.ok(l2.includes(`Cálculo: ${CALC_CERO}`));
    assert.ok(!/%/.test(l2.find((l) => l.startsWith('Cálculo:'))), 'sin %');
    assert.ok(l2.some((l) => l.startsWith(`Fuente: ${corrAc25} · Portal de Transparencia`)), l2.join(' | '));
    const compuesto = clean(await chip.locator('.det').innerText());
    assert.ok(compuesto.includes(`Cálculo: ${CALC_CERO} Fuente: ${corrAc25} · Portal de Transparencia`), compuesto);
    assert.equal(await chip.locator('.det .nota').count(), 1);
    assert.equal(clean(await chip.locator('.det .nota').innerText()), nota);
    assert.ok(!l2.some((l) => l.startsWith('Cálculo:') && l.includes('anomal')));
    // Todas las filas del programa llevan la misma marca.
    assert.equal(await page.locator('#detail-table tr.marks-row .mk[data-id=E1]').count(), Math.min(rowsB.length, 25));
  });

  await check('E1 fixture: leyenda, filtro (orden PD → E1, habilitado), conteo por programas, singular y estado de filtro', async () => {
    const nA = rowsA.length, nB = rowsB.length;
    await open(desktop, 'e1dos', { marcas: '1' });
    assert.deepEqual(await page.locator('#mk-tipos label').allInnerTexts(), ['Pagado mayor que devengado (1 fila)', 'Devengado mayor que el vigente (2 programas)']);
    assert.deepEqual(await page.locator('#mk-tipos input').evaluateAll((e) => e.map((x) => x.disabled)), [false, false]);
    await page.locator('#mk-legend summary').click();
    assert.equal(await text('#mk-legend-count'), 'Observaciones en este recorte: 1 fila con pagado mayor que devengado y 2 programas con devengado mayor que el vigente.');
    const union = new Set([...rowsA, ...rowsB].map(key));
    assert.equal(await text('#mk-count'), `${union.size} filas con marcas en este recorte. El filtro cuenta filas.`);
    assert.match(await text('#pg-info'), new RegExp(`de ${union.size} `));
    // M cuenta programas, no filas (programa con varias partidas = 1)
    assert.ok(nA + nB > 2);
    await open(desktop, 'e1uno', { marcas: '1' });
    assert.equal(await text('#mk-tipos label:has([data-mk-tipo=E1])'), 'Devengado mayor que el vigente (1 programa)');
    await page.locator('#mk-legend summary').click();
    assert.match(await text('#mk-legend-count'), /^Observaciones en este recorte: 1 fila con pagado mayor que devengado y 1 programa con devengado mayor que el vigente\./);
    // Con solo E1 tildado quedan las filas del programa; con solo PD, 1 fila.
    await page.locator('#mk-tipos input[data-mk-tipo="PD"]').uncheck();
    assert.match(await text('#pg-info'), new RegExp(`de ${rowsA.length} `));
    await page.locator('#mk-tipos input[data-mk-tipo="PD"]').check();
    await page.locator('#mk-tipos input[data-mk-tipo="E1"]').uncheck();
    assert.match(await text('#pg-info'), /Filas 1–1 de 1 /);
    // Con el filtro apagado Detalle queda igual que sin marcas.
    await open(desktop, 'prod'); const base = await firstLast();
    await open(desktop, 'e1dos'); assert.deepEqual(await firstLast(), base);
  });

  await check('E1 fixture: corte de junio (2026) y cierres en 0: leyenda, filtro y estados vacíos con los textos de Cabildo', async () => {
    marcasBody.e1ceros.marcas = [];
    await open(desktop, 'e1ceros', { ejercicio: 2026, marcas: '1' });
    assert.equal(await text('#mk-tipos label:has([data-mk-tipo=E1])'), 'Devengado mayor que el vigente (no se evalúa en este corte)');
    assert.equal(await page.locator('#mk-tipos input[data-mk-tipo=E1]').isDisabled(), true);
    assert.equal(await text('#detail-table .empty'), 'En este recorte no hay filas con pagado mayor que devengado. Las observaciones por programa se evalúan solo al cierre de diciembre; este corte es de junio. Quitar el filtro');
    await page.locator('#mk-legend summary').click();
    assert.equal(await text('#mk-legend-count'), 'Observaciones en este recorte: 0 filas con pagado mayor que devengado. Las observaciones por programa se evalúan solo al cierre de diciembre; este corte es de junio.');
    const todo = await text('#mk-filter') + ' ' + await text('#detail-table .empty');
    assert.ok(!/0 programas/.test(todo), '«0 programas» no aparece en junio');
    for (const [tipo, ejercicio] of [['AC', 2025], ['EMAEE', 2025]]) {
      await open(desktop, 'e1ceros', { tipo, ejercicio, marcas: '1' });
      assert.equal(await text('#detail-table .empty'), 'En este recorte no hay filas con pagado mayor que devengado ni programas con devengado mayor que el vigente. Quitar el filtro');
      assert.ok(!/observaciones de ejecución|anomal/i.test(await text('#detail-table .empty') + await text('#mk-filter')));
      assert.equal(await page.locator('#mk-tipos input[data-mk-tipo=E1]').isDisabled(), true);
    }
    // El filtro E1 solo, en 0: texto propio.
    await open(desktop, 'e1ceros', { marcas: '1', marcas_tipos: 'E1' });
    assert.equal(await text('#detail-table .empty'), 'No hay programas con devengado mayor que el vigente en este recorte. Quitar el filtro');
    // Ningún texto de leyenda ni de chips usa «anomalía» fuera de .det .nota.
    await open(desktop, 'e1dos', { marcas: '1' });
    await page.locator('#mk-legend summary').click();
    const fuera = await page.evaluate(() => { const c = document.body.cloneNode(true); c.querySelectorAll('.det .nota, script').forEach((n) => n.remove()); return c.textContent; });
    assert.ok(!/anomal|sobreejecuci/i.test(fuera) && !/No hay filas con observaciones de ejecución/.test(fuera));
  });

  await check('E1 fixture mobile 390×844 y 320×700 + teclado: chip dentro de la tarjeta, sin overflow, contraste ≥ 4,5, 44 px', async () => {
    for (const size of [mobile, [320, 700]]) {
      await open(size, 'e1dos', { programa: rowB.programa, jur: rowB.jur_codigo });
      const card = page.locator('#detail-cards li.card').first();
      const chip = card.locator('.mk[data-id=E1]');
      await chip.locator('summary').focus();
      await page.keyboard.press('Enter');
      assert.equal(await chip.evaluate((d) => d.open), true, 'Enter abre');
      const m = await page.evaluate(() => {
        const c = document.querySelector('#detail-cards li.card'), ch = c.querySelector('.mk[data-id=E1]');
        const cr = c.getBoundingClientRect(), hr = ch.getBoundingClientRect();
        const col = (el) => { const cs = getComputedStyle(el); let bg = cs.backgroundColor, n = el; while (/rgba\(.*, 0\)|transparent/.test(bg) && n.parentElement) { n = n.parentElement; bg = getComputedStyle(n).backgroundColor; } return [cs.color, bg]; };
        return { dentro: c.contains(ch) && hr.left >= cr.left - 0.5 && hr.right <= cr.right + 0.5, overflow: document.documentElement.scrollWidth - innerWidth,
          alto: ch.querySelector('summary').getBoundingClientRect().height, detRight: ch.querySelector('.det').getBoundingClientRect().right,
          sum: col(ch.querySelector('summary')), nota: col(ch.querySelector('.det .nota')), calc: col(ch.querySelector('.det p:nth-child(3)')) };
      });
      assert.ok(m.dentro, 'chip fuera de la tarjeta'); assert.ok(m.overflow <= 0, `overflow ${m.overflow}`); assert.ok(m.alto >= 44, `alto ${m.alto}`);
      assert.ok(m.detRight <= size[0] + 0.5);
      for (const k of ['sum', 'nota', 'calc']) assert.ok(contrast(m[k][0], m[k][1]) >= 4.5, `contraste ${k} ${size[0]}`);
      await page.keyboard.press('Space');
      assert.equal(await chip.evaluate((d) => d.open), false, 'Espacio cierra');
      report.casos[`e1Mobile-${size[0]}`] = { overflow: m.overflow, summaryAlto: m.alto, detRight: m.detRight, contraste: Object.fromEntries(['sum', 'nota', 'calc'].map((k) => [k, Number(contrast(m[k][0], m[k][1]).toFixed(2))])) };
    }
    // Desktop: contraste y alto del chip E1 y del chip sin vigente.
    await open(desktop, 'e1dos', { programa: rowB.programa, jur: rowB.jur_codigo });
    const d = await page.locator('#detail-table .mk[data-id=E1] summary').first().evaluate((s) => { const c = getComputedStyle(s); return { color: c.color, bg: c.backgroundColor, h: s.getBoundingClientRect().height, fits: s.scrollWidth <= s.clientWidth + 1 }; });
    assert.ok(contrast(d.color, d.bg) >= 4.5 && d.h >= 36 && d.fits);
  });

  // ---- E2 (#16): el umbral sale del contrato (umbral_e2), no de la UI ----
  const e2Ac25 = e2.filter((m) => m.clave.startsWith('AC|2025|'));
  const e2Con = (u) => e2.map((m) => ({ ...m, calculo: m.calculo.replace('(menos del 50 %)', `(menos del ${u} %)`) }));
  marcasBody.umbral40 = { version: 1, tipos_activos: ['PD', 'E1', 'E2'], umbral_e2: 40, marcas: [...pd, ...e2Con(40)] };
  marcasBody.e2ceros = { version: 1, tipos_activos: ['PD', 'E1', 'E2'], umbral_e2: 50, marcas: [] };
  marcasBody.umbral40ceros = { version: 1, tipos_activos: ['PD', 'E1', 'E2'], umbral_e2: 40, marcas: [] };
  marcasBody.e2uno = { version: 1, tipos_activos: ['PD', 'E1', 'E2'], umbral_e2: 50, marcas: [e2Ac25[0]] };
  const sinPorcentajeViejo = (t) => !/50 %/.test(t);

  await check('Fuente: PD, E1 y E2 usan la misma línea con « · » antes del Portal', async () => {
    const sub = page.locator(`#detail-table tr[data-row-key="${pd[0].clave}"] + tr.marks-row`);
    const fuente = async (id) => {
      const chip = sub.locator(`.mk[data-id=${id}]`);
      await chip.locator('summary').click();
      return clean(await chip.locator('.det p').filter({ hasText: /^Fuente:/ }).innerText());
    };
    await open(desktop, 'e1dos', { programa: row754.programa, partida: '11' });
    const pdFuente = await fuente('PD'), e1Fuente = await fuente('E1');
    await open(desktop, 'umbral40', { programa: row754.programa, partida: '11' });
    const e2Fuente = await fuente('E2');
    assert.equal(pdFuente, `Fuente: ${corrAc25} · Portal de Transparencia`);
    assert.equal(e1Fuente, pdFuente);
    assert.equal(e2Fuente, pdFuente);
  });

  await check('umbral_e2 distinto (40) en el contrato: etiqueta, criterio, filtro, leyenda y vacíos lo consumen', async () => {
    await open(desktop, 'umbral40', { programa: row754.programa, partida: '11' });
    const sub = page.locator(`#detail-table tr[data-row-key="${pd[0].clave}"] + tr.marks-row`);
    assert.equal(await text(`#detail-table tr[data-row-key="${pd[0].clave}"] + tr.marks-row .mk[data-id=E2] summary`), 'Marca: ⓘ Programa · Devengó menos del 40 % del vigente');
    await sub.locator('.mk[data-id=E2] summary').click();
    const det = await text(`#detail-table tr[data-row-key="${pd[0].clave}"] + tr.marks-row .mk[data-id=E2] .det`);
    assert.match(det, /Criterio: En el programa, la suma del devengado es menor que el 40 % de la suma del presupuesto vigente \(cortes de cierre\)\./);
    assert.ok(sinPorcentajeViejo(det.replace(/Cálculo:.*?Fuente:/, 'Fuente:')), 'el detalle no conserva el 50 % fuera del cálculo del contrato');
    await open(desktop, 'umbral40', { marcas: '1' });
    assert.deepEqual(await page.locator('#mk-tipos label').allInnerTexts(), ['Pagado mayor que devengado (2 filas)', 'Devengado mayor que el vigente (0 programas)', 'Devengó menos del 40 % del vigente (39 programas)']);
    await page.locator('#mk-legend summary').click();
    assert.equal(await text('#mk-legend-count'), 'Observaciones en este recorte: 2 filas con pagado mayor que devengado, 0 programas con devengado mayor que el vigente y 39 programas que devengaron menos del 40 % del vigente.');
    const ley = await text('#mk-legend-body');
    assert.match(ley, /Programa · Devengó menos del 40 % del vigente: En el programa, la suma del devengado es menor que el 40 % de/);
    assert.ok(sinPorcentajeViejo(ley + await text('#mk-filter')), 'ni la leyenda ni el filtro dicen 50 %');
    await open(desktop, 'umbral40', { ejercicio: 2026, marcas: '1' });
    assert.equal(await text('#mk-tipos label:has([data-mk-tipo=E2])'), 'Devengó menos del 40 % del vigente (no se evalúa en este corte)');
    await open(desktop, 'umbral40ceros', { marcas: '1' });
    assert.equal(await text('#detail-table .empty'), 'En este recorte no hay filas con pagado mayor que devengado ni programas con devengado mayor que el vigente ni programas que devengaron menos del 40 % del vigente. Quitar el filtro');
    await open(desktop, 'umbral40ceros', { marcas: '1', marcas_tipos: 'E2' });
    assert.equal(await text('#detail-table .empty'), 'No hay programas que devengaron menos del 40 % del vigente en este recorte. Quitar el filtro');
    assert.equal(await text('#mk-tipos label:has([data-mk-tipo=E2])'), 'Devengó menos del 40 % del vigente (0 programas)');
  });

  await check('umbral_e2 decimal (50.5) con coma en la leyenda E2 sola, el filtro y el estado vacío', async () => {
    marcasBody.umbralDecimal = { version: 1, tipos_activos: ['E2'], umbral_e2: 50.5, marcas: [] };
    await open(desktop, 'umbralDecimal', { marcas: '1' });
    await page.locator('#mk-legend summary').click();
    const ley = await text('#mk-legend-body');
    const vacio = await text('#detail-table .empty');
    const filtro = await text('#mk-tipos label:has([data-mk-tipo=E2])');
    assert.match(ley, /Programa · Devengó menos del 50,5 % del vigente: En el programa, la suma del devengado es menor que el 50,5 % de/);
    assert.match(ley, /La observación de programas que devengaron menos del 50,5 % del vigente se evalúa solo en cierres de diciembre\./);
    assert.equal(await text('#mk-legend-count'), 'Observaciones en este recorte: 0 programas que devengaron menos del 50,5 % del vigente.');
    assert.equal(vacio, 'No hay programas que devengaron menos del 50,5 % del vigente en este recorte. Quitar el filtro');
    assert.equal(filtro, 'Devengó menos del 50,5 % del vigente (0 programas)');
    assert.doesNotMatch(ley + vacio + filtro, /50\.5/);
  });

  await check('E2 con K = 0 y K = 1: «0 programas» deshabilitada, singular y los tres estados vacíos de Cabildo', async () => {
    await open(desktop, 'e2ceros', { marcas: '1' });
    await page.locator('#mk-legend summary').click();
    assert.equal(await text('#mk-legend-count'), 'Observaciones en este recorte: 0 filas con pagado mayor que devengado, 0 programas con devengado mayor que el vigente y 0 programas que devengaron menos del 50 % del vigente.');
    assert.equal(await page.locator('#mk-tipos label:has([data-mk-tipo=E2])').isVisible(), true);
    assert.equal(await text('#mk-tipos label:has([data-mk-tipo=E2])'), 'Devengó menos del 50 % del vigente (0 programas)');
    assert.equal(await page.locator('#mk-tipos input[data-mk-tipo=E2]').isDisabled(), true);
    assert.equal(await text('#detail-table .empty'), 'En este recorte no hay filas con pagado mayor que devengado ni programas con devengado mayor que el vigente ni programas que devengaron menos del 50 % del vigente. Quitar el filtro');
    await open(desktop, 'e2ceros', { marcas: '1', marcas_tipos: 'E2' });
    assert.equal(await text('#detail-table .empty'), 'No hay programas que devengaron menos del 50 % del vigente en este recorte. Quitar el filtro');
    await open(desktop, 'e2ceros', { marcas: '1', marcas_tipos: 'E1,E2' });
    assert.equal(await text('#detail-table .empty'), 'No hay programas con devengado mayor que el vigente ni programas que devengaron menos del 50 % del vigente en este recorte. Quitar el filtro');
    // Hueco de Cabildo, derivado con el mismo formato: PD + E2 y PD + E1.
    await open(desktop, 'e2ceros', { marcas: '1', marcas_tipos: 'PD,E2' });
    assert.equal(await text('#detail-table .empty'), 'En este recorte no hay filas con pagado mayor que devengado ni programas que devengaron menos del 50 % del vigente. Quitar el filtro');
    await open(desktop, 'e2ceros', { marcas: '1', marcas_tipos: 'PD' });
    assert.equal(await text('#detail-table .empty'), 'No hay filas con pagado mayor que devengado en este recorte. Quitar el filtro');
    await open(desktop, 'e2uno', { marcas: '1' });
    await page.locator('#mk-legend summary').click();
    assert.equal(await text('#mk-tipos label:has([data-mk-tipo=E2])'), 'Devengó menos del 50 % del vigente (1 programa)');
    assert.match(await text('#mk-legend-count'), /y 1 programa que devengó menos del 50 % del vigente\.$/);
    // Ni «todavía no se calcula» ni «Observaciones de ejecución» en ninguno de estos estados.
    assert.doesNotMatch(await text('#mk-filter') + await text('#mk-legend-body'), /todavía no se calcul|Observaciones de ejecución|anomal/i);
  });

  await check('umbral_e2 ausente o inválido con E2 activo: línea neutra, sin chips y Detalle intacto; con PD/E1 solos el campo no se exige', async () => {
    await open(desktop, 'prod'); const base = await firstLast();
    const rotos = [['ausente', undefined], ['texto', '50'], ['cero', 0], ['cien', 100], ['negativo', -5], ['nulo', null]];
    for (const [nombre, u] of rotos) {
      marcasBody.umbralRoto = { version: 1, tipos_activos: ['PD', 'E2'], ...(u === undefined ? {} : { umbral_e2: u }), marcas: [...pd, ...e2] };
      await open(desktop, 'umbralRoto', { marcas: '1' });
      assert.equal(await text('#mk-status'), MSG_FALLO, nombre);
      assert.equal(await page.locator('.mk').count(), 0, `${nombre}: sin chips`);
      assert.equal(await page.locator('#mk-filter').isVisible(), false, `${nombre}: sin filtro`);
      await open(desktop, 'umbralRoto');
      assert.deepEqual(await firstLast(), base, `${nombre}: Detalle idéntico`);
    }
    // Legacy: PD y E1 sin el campo siguen cargando; un umbral_e2 inválido se ignora si E2 no está activo.
    marcasBody.legacy = { version: 1, tipos_activos: ['PD', 'E1'], marcas: [pdFix] };
    marcasBody.legacyConUmbralRaro = { version: 1, tipos_activos: ['PD'], umbral_e2: 'x', marcas: [pdFix] };
    for (const m of ['legacy', 'legacyConUmbralRaro', 'e1dos']) {
      await open(desktop, m, { marcas: '1' });
      assert.equal(await page.locator('#mk-status').isVisible(), false, m);
      assert.equal(await page.locator('#mk-filter').isVisible(), true, m);
      assert.ok((await page.locator('.mk').count()) > 0, m);
    }
  });

  await check('E2 real: detalle compuesto completo (caso normal y caso 0,0 %), literal y con la nota una sola vez', async () => {
    const e2Ac = marcasPublicadas.marcas.filter((x) => x.id === 'E2' && x.clave.startsWith('AC|2025|'));
    const cero = e2Ac.find((x) => x.calculo.includes('devengó el 0,0 %'));
    const normal = e2Ac.find((x) => /devengó el [1-9]\d?,\d % /.test(x.calculo));
    assert.ok(cero && normal, 'AC 2025 tiene un E2 en 0,0 % y otro con porcentaje distinto de cero');
    assert.match(cero.calculo, /\(\$ 0,00 de \$ [\d.]+,\d{2}\)\. El criterio marca menos del 50 %\.$/);
    const corr = [].concat(meta.corridas?.['AC-2025'] ?? []).map((x) => x.split('::').pop()).join('; ');
    for (const m of [normal, cero]) {
      const r = rows.find((x) => progKey(x) === m.clave);
      await open(desktop, 'real', { programa: r.programa, jur: r.jur_codigo });
      const chip = page.locator('#detail-table .mk[data-id=E2]').first();
      assert.equal(clean(await chip.locator('summary').innerText()), 'Marca: ⓘ Programa · Devengó menos del 50 % del vigente');
      await chip.locator('summary').click();
      const det = clean(await chip.locator('.det').innerText());
      const esperado = `Programa completo: ${programs.get(m.clave).n} ${programs.get(m.clave).n === 1 ? 'fila' : 'filas'} de la jurisdicción ${r.jur_codigo} · ${r.jur_nombre}. Los montos de este cálculo no cambian con los filtros de Unidad ni de Partida. ` +
        `Criterio: En el programa, la suma del devengado es menor que el 50 % de la suma del presupuesto vigente (cortes de cierre). Ver el criterio ` +
        `Cálculo: ${m.calculo} Fuente: ${corr} · Portal de Transparencia ` +
        'Esto es una anomalía en los datos, no una acusación. ¿Algo no coincide? Avisá en Issues';
      assert.equal(det, esperado, m === cero ? 'detalle en 0,0 %' : 'detalle normal');
      assert.equal(await chip.locator('.det a[href$="#e2"]').count(), 1);
      assert.ok(!/anomal/i.test(await chip.locator('summary').innerText()));
    }
  });

  assert.deepEqual(report.redBloqueada, [], 'La página intentó acceder a red externa');
} catch (error) {
  report.fallos.push({ caso: 'Ejecución', error: error.stack });
  console.error(error);
} finally {
  try {
    await browser?.close();
  } finally {
    server?.proc.kill();
    await mkdir(dirname(reportPath), { recursive: true });
    await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`);
    console.log(`Reporte: ${reportPath} · ${report.fallos.length} fallos`);
    if (report.fallos.length) process.exitCode = 1;
  }
}
