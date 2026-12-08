"""Exporta JSON compacto para la web estática desde DuckDB (último corte por tipo y ejercicio)."""
import json
from pathlib import Path
import duckdb

umbral_e2 = 50

def codigo_y_nombre(valor):
    if valor is None:
        return "", "(en blanco)"
    if not isinstance(valor, str):
        raise TypeError(f"Se esperaba texto o None, se recibió {valor!r}")
    # Los dos rótulos de origen sin código se exportan con el mismo nombre.
    if valor in ("None - (en blanco)", "None - None"):
        return "", "(en blanco)"
    codigo, separador, nombre = valor.partition(" - ")
    if not codigo.strip() and not nombre.strip():
        raise ValueError(f"No se puede interpretar como código y nombre: {valor!r}")
    return (codigo, nombre) if separador else ("", valor)


def _pesos(centavos):
    pesos, resto = divmod(abs(centavos), 100)
    signo = "-" if centavos < 0 else ""
    return f"{signo}$ {pesos:,}".replace(",", ".") + f",{resto:02d}"

def _marcas_pd(filas):
    marcas = []
    for fila in filas:
        (tipo, ejercicio, fecha, jur, _, unidad, programa, partida, _, _, _,
         devengado, pagado, finalidad_cod, _, funcion_cod, _) = fila
        if pagado is None or devengado is None or pagado <= devengado:
            continue
        clave = "|".join(str(v) if v is not None else "" for v in
                         (tipo, ejercicio, jur, unidad, programa, partida, finalidad_cod, funcion_cod))
        anio, mes, dia = fecha.split("-")
        marcas.append({
            "id": "PD",
            "alcance": "fila",
            "clave": clave,
            "calculo": (f"Pagado {_pesos(pagado)} − devengado {_pesos(devengado)} = "
                        f"{_pesos(pagado - devengado)} · corte {dia}/{mes}/{anio}"),
        })
    return marcas

def _marcas_e1(filas):
    # El export ya trae solo el último corte por tipo y ejercicio, en centavos.
    programas = {}
    for tipo, ejercicio, fecha, jur, _, _, programa, _, _, vigente, _, devengado, *_ in filas:
        if fecha[5:7] != "12":
            continue
        totales = programas.setdefault((tipo, ejercicio, jur, programa), [0, 0])
        totales[0] += vigente or 0
        totales[1] += devengado or 0

    marcas = []
    # El orden de inserción conserva la primera aparición del programa en el export.
    for programa, (vigente, devengado) in programas.items():
        if vigente < 0 or devengado <= vigente:
            continue
        ejercicio = programa[1]
        marca = {
            "id": "E1",
            "alcance": "programa",
            "clave": "|".join(str(v) if v is not None else "" for v in programa),
        }
        if vigente == 0:
            marca["calculo"] = (f"Al cierre de {ejercicio}, este programa devengó {_pesos(devengado)} "
                                "con un presupuesto vigente de $ 0,00.")
            marca["sin_vigente"] = True
        else:
            diferencia = devengado - vigente
            decimas = diferencia * 1000 // vigente
            entero, decimal = divmod(decimas, 10)
            porcentaje = f"{entero},{decimal} %" if decimas else "menos de 0,1 %"
            marca["calculo"] = (f"Al cierre de {ejercicio}, el devengado de este programa ({_pesos(devengado)}) "
                                f"supera su presupuesto vigente ({_pesos(vigente)}) en {_pesos(diferencia)} ({porcentaje}).")
        marcas.append(marca)
    return marcas

def _marcas_e2(filas):
    # El export ya trae solo el último corte por tipo y ejercicio, en centavos.
    programas = {}
    for tipo, ejercicio, fecha, jur, _, _, programa, _, _, vigente, _, devengado, *_ in filas:
        if fecha[5:7] != "12":
            continue
        clave = (tipo, ejercicio, jur, programa)
        if vigente is None or devengado is None:
            programas[clave] = None  # Una sola partida sin dato invalida el programa.
            continue
        totales = programas.setdefault(clave, [0, 0])
        if totales is not None:
            totales[0] += vigente
            totales[1] += devengado

    marcas = []
    for clave, totales in programas.items():
        if totales is None:
            continue
        vigente, devengado = totales
        if vigente <= 0 or devengado * 100 >= vigente * umbral_e2:
            continue
        decimas = devengado * 1000 // vigente
        entero, decimal = divmod(abs(decimas), 10)
        signo = "-" if decimas < 0 else ""
        porcentaje = "menos del 0,1 %" if decimas == 0 and devengado else f"el {signo}{entero},{decimal} %"
        marcas.append({
            "id": "E2",
            "alcance": "programa",
            "clave": "|".join(str(v) if v is not None else "" for v in clave),
            "calculo": (f"Al cierre de {clave[1]}, este programa devengó {porcentaje} de su presupuesto "
                        f"vigente ({_pesos(devengado)} de {_pesos(vigente)}). El criterio marca menos del {umbral_e2} %."),
        })
    return marcas

def export(db="data/processed/gastos.duckdb", out="web/data"):
    out = Path(out); out.mkdir(parents=True, exist_ok=True)
    c = duckdb.connect(db, read_only=True)
    rows = c.execute("""
      SELECT a.tipo, a.ejercicio, a.fecha_corte, a.jurisdiccion_codigo, j.nombre, a.unidad, a.programa, a.partida_principal,
             p.nombre, a.presupuesto_vigente, a.compromiso, a.devengado, a.pagado, a.finalidad, a.funcion
      FROM v_agregado_ultimo_corte a
      LEFT JOIN dim_jurisdiccion j ON j.ejercicio=a.ejercicio AND j.codigo=a.jurisdiccion_codigo AND j.tipo=a.tipo
      LEFT JOIN dim_partida p ON p.ejercicio=a.ejercicio AND p.codigo=a.partida_principal
      ORDER BY a.tipo, a.ejercicio, a.fecha_corte, a.jurisdiccion_codigo, a.unidad, a.programa, a.partida_principal,
               a.finalidad, a.funcion, j.nombre, p.nombre, a.presupuesto_vigente, a.compromiso, a.devengado, a.pagado
    """).fetchall()
    corridas_por_corte = c.execute("""
      SELECT tipo, ejercicio,
             list(DISTINCT corrida_id ORDER BY corrida_id) FILTER (WHERE corrida_id IS NOT NULL)
      FROM v_agregado_ultimo_corte
      GROUP BY tipo, ejercicio
      ORDER BY tipo, ejercicio""").fetchall()
    c.close()
    cols = ["tipo", "ejercicio", "fecha_corte", "jur_codigo", "jur_nombre", "unidad", "programa", "partida_codigo",
            "partida_nombre", "presupuesto_vigente", "compromiso", "devengado", "pagado",
            "finalidad_cod", "finalidad", "funcion_cod", "funcion"]
    def cell(v):
        # Decimal -> centavos enteros (sin floats); fechas ISO
        if hasattr(v, "as_tuple"):
            return int(v.scaleb(2).to_integral_value())
        return v.isoformat() if hasattr(v, "isoformat") else v
    filas = []
    for *valores, finalidad, funcion in rows:
        filas.append([*map(cell, valores), *codigo_y_nombre(finalidad), *codigo_y_nombre(funcion)])
    data = {"unidad_monto": "centavos", "columnas": cols, "filas": filas}
    cortes = {f"{r[0]}-{r[1]}": r[2].isoformat() for r in rows}
    corridas = {f"{tipo}-{ejercicio}": ids[0] if ids and len(ids) == 1 else ids or []
                for tipo, ejercicio, ids in corridas_por_corte}
    meta = {
        "cortes": cortes,
        "corridas": corridas,
        "fuente": "https://transparencia.cba.gov.ar/ejecuciones-presupuestarias/",
        "atribucion": "Portal de Transparencia de la Provincia de Córdoba",
        "notas": [
            "Datos agregados de ejecución presupuestaria (ZIP oficiales). No incluyen CUIT, comprobante ni proveedor.",
            "Cada ejercicio muestra su último corte acumulado; 2026 es parcial.",
            "Excluye partidas 20 (erogaciones figurativas) y, en Administración Central, 21 (fondos de terceros).",
            "Montos en pesos corrientes nominales, sin ajuste por inflación. En gastos.json los montos son centavos enteros.",
            "La Administración Central (AC) y los entes descentralizados (EMAEE) se muestran por separado."],
    }
    (out / "gastos.json").write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")))
    (out / "meta.json").write_text(json.dumps(meta, ensure_ascii=False, indent=1))
    marcas = {
        "version": 1,
        "tipos_activos": ["PD", "E1", "E2"],
        "umbral_e2": umbral_e2,
        "marcas": _marcas_pd(filas) + _marcas_e1(filas) + _marcas_e2(filas),
    }
    (out / "marcas.json").write_text(json.dumps(marcas, ensure_ascii=False, indent=1))
    return len(rows)

if __name__ == "__main__":
    print(export())
