import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const web = fileURLToPath(new URL('../../web/', import.meta.url));
const reportPath = process.env.DETALLE_REPORT || join(tmpdir(), 'gastos-abiertos-cba', 'detalle-report.json');
const report = { viewports: {}, casos: {}, capturas: {}, fallos: [], redBloqueada: [] };
const clean = (s) => s.replace(/\s+/g, ' ').trim();
const count = new Intl.NumberFormat('es-AR').format;
const percent = new Intl.NumberFormat('es-AR', {
  style: 'percent', minimumFractionDigits: 1, maximumFractionDigits: 1,
}).format;
const stages = {
  'Presupuesto vigente': 'presupuesto_vigente',
  Compromiso: 'compromiso',
  Devengado: 'devengado',
  Pagado: 'pagado',
};
const dimensions = ['Jurisdicción', 'Unidad', 'Programa', 'Partida', 'Finalidad', 'Función'];
const table = '#detail-table';
const cards = '#detail-cards';
const inside = (rect, box) => rect.width > 0 && rect.left >= box.left - 1 && rect.right <= box.right + 1;
// Clave única de fila (#23): códigos de finalidad y función, sin índice ni nombres.
const key = (r) => [r.tipo, r.ejercicio, r.jur_codigo, r.unidad, r.programa, r.partida_codigo, r.finalidad_cod, r.funcion_cod].join('|');
const fin = (r) => (r.finalidad_cod && r.finalidad ? `${r.finalidad_cod} · ${r.finalidad}` : r.finalidad_cod || r.finalidad);
const fun = (r) => (r.funcion_cod && r.funcion ? `${r.funcion_cod} · ${r.funcion}` : r.funcion_cod || r.funcion);
const filters = (r) => ({
  tipo: r.tipo, ejercicio: r.ejercicio, jur: r.jur_codigo,
  unidad: r.unidad, programa: r.programa, partida: r.partida_codigo,
});
function money(cents, exact = false) {
  const a = cents < 0n ? -cents : cents;
  return `${cents < 0n ? '-' : ''}$ ${count(exact ? a / 100n : (a + 50n) / 100n)}`
    + (exact ? `,${String(a % 100n).padStart(2, '0')}` : '');
}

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

async function measure(page, label) {
  return page.evaluate(({ table, cards, label }) => {
    const q = (s) => document.querySelector(s);
    const text = (el) => el?.textContent.replace(/\s+/g, ' ').trim() ?? null;
    const rect = (el) => el?.getBoundingClientRect().toJSON() ?? null;
    const visible = (el) => Boolean(el?.getClientRects().length);
    const widths = (el) => ({ scrollWidth: el.scrollWidth, clientWidth: el.clientWidth });
    const scroller = q('#detail-scroll');
    const headers = [...document.querySelectorAll(`${table} thead th`)];
    const names = headers.map((el) => text(el.querySelector('button') ?? el).replace(/\s*[▲▼]\s*$/, ''));
    const index = names.indexOf(label);
    const caption = q(`${table} caption`);
    const cell = q(`${table} tbody tr`)?.cells[index];
    const ratio = q(`${cards} .detail-ratio`);
    return {
      viewport: { innerWidth, innerHeight, scrollWidth: document.documentElement.scrollWidth },
      table: visible(q(table)), cards: visible(q(cards)), headers: names,
      scroll: { ...widths(scroller), scrollLeft: scroller.scrollLeft, rect: rect(scroller) },
      th: rect(headers[index]), cell: rect(cell), align: cell ? getComputedStyle(cell).textAlign : null,
      caption: caption && { text: text(caption), ...widths(caption), rect: rect(caption) },
      ratioFontPx: ratio && visible(ratio) ? parseFloat(getComputedStyle(ratio).fontSize) : null,
    };
  }, { table, cards, label });
}

let server, browser;
try {
  await mkdir(dirname(reportPath), { recursive: true });
  const data = JSON.parse(await readFile(`${web}data/gastos.json`, 'utf8'));
  const rows = data.filas.map((f) => Object.fromEntries(data.columnas.map((c, i) => [c, f[i]])));
  const ac = rows.filter((r) => r.tipo === 'AC' && r.ejercicio === 2025);
  const exact = ac.find((r) => r.programa.startsWith('754 - ') && r.partida_codigo === '11');
  assert.ok(exact, 'No está la fila AC 2025, programa 754, partida 11');
  const missing = rows.find((r) => r.tipo === 'EMAEE' && r.ejercicio === 2025 && r.pagado == null);
  const long = rows.reduce((a, b) => a.programa.length > b.programa.length ? a : b);
  for (const c of ['finalidad_cod', 'finalidad', 'funcion_cod', 'funcion']) assert.ok(data.columnas.includes(c), `Falta la columna ${c} en gastos.json (regenerar datos, #23)`);
  // La clave contractual (con finalidad y función) es única: ninguna clave puede repetirse.
  const byKey = new Map();
  for (const row of rows) {
    const k = key(row);
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(row);
  }
  assert.ok([...byKey.values()].every((g) => g.length === 1), 'Claves de fila repetidas en gastos.json');
  server = await startServer();
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium' });
  report.chromium = browser.version();
  const context = await browser.newContext({ reducedMotion: 'reduce', serviceWorkers: 'block' });
  let fixture;
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== server.origin) {
      report.redBloqueada.push(url.origin);
      return route.abort();
    }
    // Los casos sintéticos se sirven solo a este navegador, nunca se escriben en web/data.
    if (fixture && url.pathname === '/data/gastos.json') return route.fulfill({ json: fixture });
    // Este chequeo mide filas, orden y montos sin la capa de marcas (la cubre marcas.check.mjs): marcas.json vacío inyectado.
    if (url.pathname === '/data/marcas.json') return route.fulfill({ json: { version: 1, tipos_activos: [], marcas: [] } });
    return route.continue();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(3500);
  page.on('pageerror', (error) => report.fallos.push({ caso: 'JavaScript', error: error.message }));
  const desktop = [1440, 900], mobile = [390, 844];
  async function open([width, height], params = {}, payload) {
    await page.goto('about:blank');
    await page.setViewportSize({ width, height });
    fixture = payload;
    const hash = new URLSearchParams({ vista: 'detalle', tipo: 'AC', ejercicio: 2025, metrica: 'devengado', ...params });
    await page.goto(`${server.origin}/#${hash}`);
    await page.locator(`#pg-info:text-matches("^Filas ")`).waitFor();
  }
  const text = async (loc) => clean(await loc.innerText());
  const info = () => text(page.locator('#pg-info'));
  const header = (name) => page.locator(`${table} thead th`).filter({
    has: page.getByRole('button', { name, exact: true }),
  });
  const tableRows = page.locator(`${table} tbody tr[data-row-key]`);
  const cardRows = page.locator(`${cards} > li`);
  const keys = (loc = tableRows) => loc.evaluateAll((els) => els.map((el) => el.dataset.rowKey));
  const toggle = page.getByRole('checkbox', { name: 'Ver todas las columnas' });
  const viewportCases = { D: desktop, T: [768, 1024], '899': [899, 900], '900': [900, 900], '901': [901, 900], '1024': [1024, 900], M: mobile };
  for (const [id, size] of Object.entries(viewportCases)) {
    await check(`Viewport ${id}`, async () => {
      await open(size);
      const m = report.viewports[id] = await measure(page, 'Devengado');
      if (id === 'D' || id === 'M') {
        const path = `${reportPath.replace(/\.json$/, '')}-${id}.png`;
        await page.locator('#panel-detalle').evaluate((el) => el.scrollIntoView({ block: 'start' }));
        await page.screenshot({ path });
        report.capturas[id] = path;
      }
      const isTable = size[0] >= 900;
      assert.equal(m.table, isTable);
      assert.equal(m.cards, !isTable);
      assert.ok(m.viewport.scrollWidth <= m.viewport.innerWidth, 'Overflow del documento');
      assert.deepEqual(m.headers, [...dimensions, 'Devengado', 'Devengado / vigente']);
      assert.match(m.caption.text, /acumulado al 31\/12\/2025.*pesos corrientes.*ordenado por devengado.*mayor a menor/i);
      if (isTable) {
        assert.equal(m.scroll.scrollLeft, 0);
        assert.ok(m.scroll.scrollWidth <= m.scroll.clientWidth, 'Overflow de la tabla compacta');
        assert.ok(inside(m.th, m.scroll.rect) && inside(m.cell, m.scroll.rect), 'Devengado queda afuera');
        assert.match(m.align, /^(right|end)$/);
        assert.ok(m.caption.scrollWidth <= m.caption.clientWidth && inside(m.caption.rect, m.scroll.rect), 'Caption recortado');
      } else {
        assert.ok(m.ratioFontPx >= 14);
        m.captionTarjetas = await text(page.locator('#detail-caption-cards'));
        assert.equal(m.captionTarjetas, m.caption.text);
        const h2 = page.getByRole('heading', { name: 'Detalle de filas', level: 2, exact: true });
        assert.equal(await h2.count(), 1);
        assert.equal(await cardRows.count(), 25);
        const measured = await cardRows.evaluateAll((items) => items.map((el) => {
          const amount = el.querySelector('.detail-amount'), ratio = el.querySelector('.detail-ratio');
          const a = amount?.getBoundingClientRect(), r = ratio?.getBoundingClientRect();
          return {
            key: el.dataset.rowKey, heading: el.querySelector('h3')?.textContent,
            text: el.innerText, amount: amount?.innerText, visible: !!a?.width && !!a?.height,
            amountBeforeRatio: a && r && a.top < r.top,
            amountFont: amount && parseFloat(getComputedStyle(amount).fontSize),
            ratioFont: ratio && parseFloat(getComputedStyle(ratio).fontSize),
            marksAtEnd: el.lastElementChild?.matches('.marks-slot:empty'),
          };
        }));
        for (const card of measured) {
          const matches = byKey.get(card.key);
          const row = matches?.[0];
          assert.ok(row, `Clave de tarjeta inválida: ${card.key}`);
          assert.equal(clean(card.heading), clean(row.programa));
          for (const s of [row.jur_nombre, row.unidad, row.partida_nombre, fin(row), fun(row)]) assert.ok(clean(card.text).includes(clean(s)), s);
          assert.equal(matches.length, 1, `Clave de tarjeta repetida: ${card.key}`);
          assert.ok(matches.some((r) => clean(card.amount) === money(BigInt(r.devengado))));
          assert.ok(card.visible && card.amountBeforeRatio && card.amountFont > card.ratioFont && card.marksAtEnd);
        }
        m.montosVisibles = measured.length;
      }
    });
  }

  await check('Ver todas persiste en el hash y porcentaje no ordenable', async () => {
    const actual = report.casos.hash = {};
    const hash = () => new URLSearchParams(new URL(page.url()).hash.slice(1));
    for (const [layout, size] of [['tabla', desktop], ['tarjeta', mobile]]) {
      await open(size);
      assert.equal(hash().has('todas'), false);
      await toggle.check();
      assert.equal(hash().get('todas'), '1');
      actual[layout] = { abierto: new URL(page.url()).hash };
      await page.reload();
      await page.locator('#pg-info:text-matches("^Filas ")').waitFor();
      assert.equal(await toggle.isChecked(), true);
      assert.equal(hash().get('todas'), '1');
      assert.deepEqual((await measure(page, 'Devengado')).headers.slice(6, 10), Object.keys(stages));
      if (layout === 'tarjeta') assert.equal(await cardRows.first().locator('dl > div').count(), 4);
      for (const expanded of [true, false]) {
        if (!expanded) await toggle.uncheck();
        const ratio = page.locator(`${table} thead th`).filter({ hasText: 'Devengado / vigente' });
        assert.equal(await ratio.count(), 1);
        assert.equal(await ratio.locator('button, .arrow, [data-sort]').count(), 0);
        assert.equal(await ratio.getAttribute('aria-sort'), null);
      }
      assert.equal(hash().has('todas'), false);
      actual[layout].cerrado = new URL(page.url()).hash;
      await page.reload();
      await page.locator('#pg-info:text-matches("^Filas ")').waitFor();
      assert.equal(await toggle.isChecked(), false);
      assert.equal(hash().has('todas'), false);
      await open(size, { todas: '1' });
      assert.equal(await toggle.isChecked(), true, 'Debe leer todas=1 desde un enlace nuevo');
    }
  });

  await check('Cambios de métrica, caption parcial y texto largo', async () => {
    const actual = report.casos.metricas = {};
    for (const [metric, label] of [['pagado', 'Pagado'], ['vigente', 'Presupuesto vigente'], ['compromiso', 'Compromiso']]) {
      await open(desktop, { metrica: metric });
      const m = actual[label] = await measure(page, label);
      assert.deepEqual(m.headers, [...dimensions, label, ...(metric === 'vigente' ? [] : [`${label} / vigente`])]);
      assert.ok(inside(m.th, m.scroll.rect) && inside(m.cell, m.scroll.rect));
      assert.ok(m.scroll.scrollWidth <= m.scroll.clientWidth && m.scroll.scrollLeft === 0);
      await open(mobile, { metrica: metric });
      const first = cardRows.first();
      m.tarjeta = await text(first);
      const matches = byKey.get(await first.getAttribute('data-row-key'));
      assert.ok(matches?.length);
      assert.match(m.tarjeta, new RegExp(label, 'i'));
      const amount = await text(first.locator('.detail-amount'));
      assert.ok(matches.some((r) => r[stages[label]] != null && amount === money(BigInt(r[stages[label]]))));
      assert.equal(await first.locator('.detail-ratio').count(), metric === 'vigente' ? 0 : 1);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    }
    await open(desktop, { ejercicio: 2026 });
    actual.caption2026 = (await measure(page, 'Devengado')).caption.text;
    assert.match(actual.caption2026, /acumulado al 30\/06\/2026 \(parcial\).*pesos corrientes/i);
    await open(mobile, filters(long));
    actual.programaLargo = await cardRows.first().evaluate((el) => ({
      titulo: el.querySelector('h3').textContent.trim(), scrollWidth: el.scrollWidth, clientWidth: el.clientWidth,
    }));
    assert.equal(actual.programaLargo.titulo, long.programa);
    assert.ok(actual.programaLargo.scrollWidth <= actual.programaLargo.clientWidth);
  });

  await check('Fila 754/11: pesos, centavos y ausencia de marcas', async () => {
    const actual = report.casos.fila754_11 = {};
    for (const [layout, size] of [['tabla', desktop], ['tarjeta', mobile]]) {
      const reading = actual[layout] = {};
      for (const metric of ['devengado', 'pagado']) {
        await open(size, { ...filters(exact), metrica: metric });
        const row = layout === 'tabla' ? tableRows : cardRows;
        assert.equal(await row.count(), 1);
        assert.equal(await row.getAttribute('data-row-key'), key(exact));
        reading.paginador = await info();
        assert.match(reading.paginador, /^Filas 1–1 de 1\b/);
        reading[metric] = await text(row);
        assert.match(reading[metric], /\$ 808\.490(?![,\d])/);
        assert.doesNotMatch(reading[metric], /\$ [\d.]+,\d{2}/);
        assert.doesNotMatch(reading[metric], /En la fuente:/i);
      }
      await page.locator('#detail-all').press('Space');
      assert.equal(await page.evaluate(() => document.activeElement.id), 'detail-all');
      const row = layout === 'tabla' ? tableRows : cardRows;
      reading.todas = await text(row);
      assert.match(reading.todas, /\$ 9\.140\.000,00.*\$ 808\.490,00.*\$ 808\.490,00.*\$ 808\.490,01/);
      assert.doesNotMatch(reading.todas, /En la fuente:/i);
      assert.equal(await page.locator(`${table} tr.marks-row`).count(), 0);
      if (layout === 'tarjeta') {
        assert.deepEqual(await row.locator('dl dt').allTextContents(), Object.keys(stages));
        assert.equal(await row.locator(':scope > .marks-slot:empty:last-child').count(), 1);
      }
      await page.keyboard.press('Space');
      assert.equal(await page.evaluate(() => document.activeElement.id), 'detail-all');
      assert.equal(await toggle.isChecked(), false);
    }
  });

  await check('Nulos reales en EMAEE', async () => {
    const actual = report.casos.nulos = {};
    for (const [layout, size] of [['tabla', desktop], ['tarjeta', mobile]]) {
      await open(size, { ...filters(missing), metrica: 'pagado' });
      const loc = layout === 'tabla' ? tableRows : cardRows;
      const pagado = loc.locator('.detail-amount');
      actual[layout] = { pagado: await text(pagado) };
      assert.match(actual[layout].pagado, /\bs\/d\b/i);
      assert.doesNotMatch(actual[layout].pagado, /\$\s*0\b/);
      await toggle.check();
      const stage = layout === 'tabla' ? loc.locator('td').nth(7)
        : loc.locator('dl > div').filter({ has: page.getByText('Compromiso', { exact: true }) }).locator('dd');
      actual[layout].todas = await text(stage);
      assert.match(actual[layout].todas, /\bn\/d\b/i);
      assert.match(await text(page.locator('#detail-note')), /no informado por la fuente/i);
      await open(size, { ...filters(missing), metrica: 'compromiso' });
      actual[layout].compromisoActivo = await text(loc.locator('.detail-amount'));
      actual[layout].explicacion = await text(page.locator('#detail-note'));
      assert.equal(new URL(page.url()).hash.includes('metrica=compromiso'), true);
      if (layout === 'tabla') assert.equal(await header('Compromiso').count(), 1);
      else assert.equal(await loc.getByText('Compromiso', { exact: true }).count(), 1);
      assert.match(actual[layout].compromisoActivo, /^n\/d$/i);
      assert.match(actual[layout].explicacion, /no informado por la fuente/i);
    }
  });

  await check('Paginar y ordenar por teclado, y admitir sub-fila', async () => {
    await open(desktop);
    const actual = report.casos.paginacion = { tamanos: {} };
    assert.equal(await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches), true);
    for (const size of [25, 50, 100]) {
      await page.locator('#page-size').selectOption(String(size));
      actual.tamanos[size] = { filas: await tableRows.count(), contador: await info() };
      assert.equal(actual.tamanos[size].filas, size);
      assert.ok(actual.tamanos[size].contador.startsWith(`Filas 1–${size} de ${count(ac.length)}`));
      const shown = await keys();
      for (const k of shown) assert.ok(byKey.has(k), k);
    }
    await page.locator('#page-size').selectOption('25');
    actual.antes = await info();
    actual.subFila = await tableRows.first().evaluate((row) => {
      const span = row.cells.length;
      row.insertAdjacentHTML('afterend', `<tr class="marks-row"><td colspan="${span}">Gancho de prueba</td></tr>`);
      const mark = row.nextElementSibling;
      const width = (el) => el.getBoundingClientRect().width;
      return { colspan: mark.cells[0].colSpan, celdas: span, ancho: width(mark.cells[0]), anchoFila: width(row) };
    });
    actual.despues = await info();
    assert.equal(actual.despues, actual.antes);
    assert.equal(await tableRows.count(), 25);
    assert.equal(actual.subFila.colspan, actual.subFila.celdas);
    assert.ok(Math.abs(actual.subFila.ancho - actual.subFila.anchoFila) <= 1);
    await page.locator('#pg-next').press('Enter');
    actual.siguiente = await info();
    assert.match(actual.siguiente, /^Filas 26–50 de /);
    await page.locator('#pg-prev').press('Space');
    assert.equal(await info(), actual.antes);

    const keyboardToggle = page.locator('#detail-all');
    await keyboardToggle.press('Space');
    actual.focoAbierto = await page.evaluate(() => document.activeElement.id);
    assert.equal(actual.focoAbierto, 'detail-all');
    assert.equal(await keyboardToggle.isChecked(), true);
    const scroll = page.locator('#detail-scroll');
    await scroll.evaluate((el) => { el.scrollLeft = el.scrollWidth; });
    actual.sticky = await measure(page, 'Jurisdicción');
    assert.ok(actual.sticky.scroll.scrollLeft > 0 && inside(actual.sticky.th, actual.sticky.scroll.rect));
    assert.ok(inside(actual.sticky.cell, actual.sticky.scroll.rect));
    assert.deepEqual(actual.sticky.headers.slice(0, 10), [...dimensions, ...Object.keys(stages)]);
    actual.ordenes = {};
    for (const [i, [stage, col]] of Object.entries(stages).entries()) {
      const th = header(stage);
      const btn = th.getByRole('button');
      const directions = actual.ordenes[stage] = [];
      const sorted = ac.map((r) => r[col]).filter((v) => v != null).sort((a, b) => a - b);
      await btn.focus();
      for (const keyboardKey of ['Enter', 'Space']) {
        await page.keyboard.press(keyboardKey);
        assert.ok(await btn.evaluate((el) => el === document.activeElement), `Se perdió el foco en ${stage}`);
        const direction = await th.getAttribute('aria-sort');
        assert.match(direction, /^(ascending|descending)$/);
        const amounts = (await tableRows.locator(`td:nth-child(${i + 7})`).allTextContents()).map(clean);
        const expected = direction === 'ascending' ? sorted.slice(0, 25) : sorted.slice(-25).reverse();
        directions.push({ direction, primero: amounts[0], ultimo: amounts.at(-1) });
        assert.deepEqual(amounts, expected.map((v) => money(BigInt(v), true)), `${stage}: orden ${direction}`);
      }
      assert.notEqual(directions[0].direction, directions[1].direction);
    }
    await keyboardToggle.press('Space');
    actual.focoCerrado = await page.evaluate(() => document.activeElement.id);
    assert.equal(actual.focoCerrado, 'detail-all');
    assert.equal(await keyboardToggle.isChecked(), false);
  });

  await check('Totales de todas las filas filtradas', async () => {
    await open(desktop);
    const actual = report.casos.totales = {};
    const total = (col) => ac.reduce((a, r) => a + BigInt(r[col] ?? 0), 0n);
    async function footer() {
      const values = await page.locator(`${table} tfoot tr > *`).evaluateAll((cells) => cells.map(
        (el) => ({ text: el.innerText.replace(/\s+/g, ' ').trim(), span: el.colSpan }),
      ));
      const columns = await page.locator(`${table} thead th`).count();
      assert.equal(values.reduce((sum, v) => sum + v.span, 0), columns);
      return values.map((v) => v.text);
    }
    actual.compacto = await footer();
    assert.equal(actual.compacto[1], money(total('devengado')));
    assert.ok(['—', clean(percent(Number(total('devengado')) / Number(total('presupuesto_vigente'))))].includes(actual.compacto[2]));
    await page.locator('#pg-next').click();
    assert.deepEqual(await footer(), actual.compacto);
    await toggle.check();
    actual.todas = await footer();
    assert.deepEqual(actual.todas.slice(1, 5), Object.values(stages).map((col) => money(total(col), true)));
  });

  await check('Empates estables al paginar y última página incompleta', async () => {
    const tied = ac.slice(0, 26).map((r) => ({ ...r, devengado: 500 }));
    await open(desktop, {}, { ...data, filas: tied.map((r) => data.columnas.map((c) => r[c])) });
    const actual = report.casos.empates = { primera: await keys(), contadorPrimera: await info() };
    await page.locator('#pg-next').press('Enter');
    actual.ultima = await keys();
    actual.contadorUltima = await info();
    assert.match(actual.contadorUltima, /^Filas 26–26 de 26\b/);
    assert.equal(actual.primera.length, 25);
    assert.equal(actual.ultima.length, 1);
    assert.deepEqual([...actual.primera, ...actual.ultima].sort(), tied.map(key).sort());
    await page.locator('#pg-prev').press('Enter');
    assert.deepEqual(await keys(), actual.primera);
    await header('Devengado').getByRole('button').press('Enter');
    assert.deepEqual(await keys(), actual.primera, 'El empate cambió al invertir el orden');
    await page.locator('#pg-next').press('Enter');
    assert.deepEqual(await keys(), actual.ultima);
  });

  await check('Vigente cero/nulo, más de 100 % y nombres crudos inyectados', async () => {
    const sample = ac.filter((r) => r.fecha_corte === exact.fecha_corte).slice(0, 5).map((r, i) => ({
      ...r, devengado: 10000 - 1000 * i, pagado: 10001 - 1000 * i,
      presupuesto_vigente: [0, null, 4000, 10000, 10000][i],
    }));
    const raw = { jur_nombre: 'Nombre crudo de prueba', unidad: 'Unidad cruda de prueba', programa: 'Programa crudo de prueba' };
    for (const [col, val] of Object.entries(raw)) sample[0][`${col}_crudo`] = val;
    sample[0].partida_nombre_crudo = sample[0].partida_nombre; // Igual al mostrado: no se repite.
    sample[1].partida_nombre_crudo = 'Partida cruda de prueba';
    const columnas = [...data.columnas, ...[...Object.keys(raw), 'partida_nombre'].map((c) => `${c}_crudo`)];
    const payload = { ...data, columnas, filas: sample.map((r) => columnas.map((c) => r[c] ?? null)) };
    const actual = report.casos.inyeccion = {};
    for (const [layout, size] of [['tabla', desktop], ['tarjeta', mobile]]) {
      await open(size, {}, payload);
      const row = layout === 'tabla' ? tableRows : cardRows;
      assert.deepEqual(await keys(row), sample.map(key));
      const ratios = await row.locator('.detail-ratio').evaluateAll((els) => els.map((el) => {
        const css = getComputedStyle(el);
        return {
          text: el.innerText.replace(/\s+/g, ' ').trim(), color: css.color, fondo: css.backgroundColor,
          iconos: el.querySelectorAll('svg, img, [role="img"]').length,
        };
      }));
      actual[layout] = { ratios, compacto: await text(row.first()) };
      for (const [i, label] of ['—', '—', clean(percent(2)), clean(percent(0.7))].entries()) {
        assert.ok(ratios[i].text.endsWith(label), JSON.stringify(ratios[i]));
      }
      // En tabla las filas 2 y 4 tienen el mismo fondo de zebra.
      assert.equal(ratios[2].color, ratios[4].color);
      assert.equal(ratios[2].fondo, ratios[4].fondo);
      assert.equal(ratios[2].iconos, 0);
      assert.equal(await page.locator(`${table} tr.marks-row`).count(), 0);
      if (layout === 'tarjeta') assert.equal(await row.locator('.marks-slot:empty').count(), sample.length);
      assert.doesNotMatch(actual[layout].compacto, /En la fuente:/i);
      await toggle.check();
      const expanded = actual[layout].todas = await text(row.first());
      const fields = layout === 'tabla' ? ['td:nth-child(1)', 'td:nth-child(2)', 'td:nth-child(3)', 'td:nth-child(4)']
        : ['[data-field="jn"]', '[data-field="u"]', 'h3 +', '[data-field="pn"]'];
      const rawAt = (loc, i) => loc.locator(`${fields[i]} small.raw`);
      for (const [i, val] of Object.values(raw).entries()) {
        assert.equal(await text(rawAt(row.first(), i)), `En la fuente: ${val}`, expanded);
      }
      assert.equal(await row.first().locator('small.raw').count(), Object.keys(raw).length);
      assert.equal(await text(rawAt(row.nth(1), 3)), 'En la fuente: Partida cruda de prueba');
      assert.doesNotMatch(await text(row.nth(2)), /En la fuente:/i);
    }
  });
  // #23: columnas nuevas y data-row-key únicos en TODO el DOM (tabla y tarjetas juntas), en cada página y al cambiar de tamaño.
  await check('Finalidad/función: columnas, tarjetas y data-row-key únicos en el DOM (páginas, móvil y resize)', async () => {
    const actual = report.casos.clavesUnicas = {};
    const all = () => page.evaluate(() => [...document.querySelectorAll('[data-row-key]')].map((el) => ({ k: el.dataset.rowKey, tag: el.tagName })));
    const assertUnique = (list, tag, etiqueta) => {
      const claves = list.map((x) => x.k);
      assert.equal(new Set(claves).size, claves.length, `${etiqueta}: data-row-key repetido en el DOM`);
      assert.ok(list.every((x) => x.tag === tag), `${etiqueta}: clave en la vista inactiva`);
    };
    const overflow = () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
    for (const [layout, size, tag, loc] of [['tabla', desktop, 'TR', tableRows], ['tarjeta', mobile, 'LI', cardRows], ['tarjeta-320', [320, 700], 'LI', cardRows]]) {
      await open(size);
      assert.ok(await overflow(), `${layout}: overflow horizontal`);
      const pages = Math.ceil(ac.length / 25);
      const vistas = new Set();
      for (let p = 0; p < pages; p++) {
        const list = await all();
        assert.equal(list.length, await loc.count());
        assertUnique(list, tag, `${layout} p.${p + 1}`);
        assert.ok(await overflow(), `${layout} p.${p + 1}: overflow horizontal`);
        for (const x of list) { assert.ok(!vistas.has(x.k), `${layout}: clave repetida entre páginas`); vistas.add(x.k); }
        if (p < pages - 1) await page.locator('#pg-next').click();
      }
      assert.equal(vistas.size, ac.length, `${layout}: filas recorridas`);
      actual[layout] = { claves: vistas.size, paginas: pages };
    }
    // Columnas y contenido: código y nombre de ambas.
    await open(desktop);
    const celdas = await tableRows.first().locator('td').allTextContents();
    const r0 = byKey.get(await tableRows.first().getAttribute('data-row-key'))[0];
    assert.equal(clean(celdas[4]), clean(fin(r0))); assert.equal(clean(celdas[5]), clean(fun(r0)));
    // Colisiones de la clave vieja: ahora se distinguen por finalidad/función.
    const sub = (r) => [r.tipo, r.ejercicio, r.jur_codigo, r.unidad, r.programa, r.partida_codigo].join('|');
    const viejas = new Map();
    for (const r of rows) viejas.set(sub(r), [...(viejas.get(sub(r)) ?? []), r]);
    const hermanas = [...viejas.values()].filter((g) => g.length > 1);
    assert.ok(hermanas.length > 0, 'Faltan colisiones de la clave vieja para probar');
    actual.colisiones = hermanas.length;
    const g = hermanas.find((x) => x[0].tipo === 'AC' && x[0].ejercicio === 2025) ?? hermanas[0];
    assert.equal(new Set(g.map(key)).size, g.length);
    const textos = (r) => `${fin(r)}|${fun(r)}`;
    for (const [layout, size, loc] of [['tabla', desktop, tableRows], ['tarjeta', mobile, cardRows]]) {
      await open(size, { tipo: g[0].tipo, ejercicio: g[0].ejercicio, ...filters(g[0]) });
      assert.equal(await loc.count(), g.length, `${layout}: filas hermanas`);
      const t = (await loc.allInnerTexts()).map(clean);
      for (const r of g) assert.ok(t.some((x) => x.includes(clean(fin(r))) && x.includes(clean(fun(r)))), `${layout}: ${textos(r)}`);
      assert.ok(await overflow());
    }
    // Resize desktop → móvil → desktop: la clave pasa a la vista activa y nunca se duplica; estado intacto.
    await open(desktop);
    await page.locator('#pg-next').click();
    const antes = await info();
    for (const [size, tag] of [[[390, 844], 'LI'], [[1440, 900], 'TR'], [[320, 700], 'LI'], [[899, 900], 'LI'], [[900, 900], 'TR']]) {
      await page.setViewportSize({ width: size[0], height: size[1] });
      await page.waitForFunction((t) => [...document.querySelectorAll('[data-row-key]')].every((el) => el.tagName === t), tag);
      const list = await all();
      assert.equal(list.length, 25, `resize ${size[0]}: filas con clave`);
      assertUnique(list, tag, `resize ${size[0]}`);
      assert.equal(await info(), antes, `resize ${size[0]}: cambió la página`);
      assert.ok(await overflow(), `resize ${size[0]}: overflow`);
    }
    assert.equal(await page.locator('[data-row-key]').count(), 25);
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
