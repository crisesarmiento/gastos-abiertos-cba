import csv
import json
import os
import re
from collections import Counter, defaultdict
from decimal import Decimal
from pathlib import Path

import duckdb
import pytest

from gastos_abiertos.export_web import _marcas_e1, codigo_y_nombre, export, umbral_e2


CLAVE_VIEJA = ("tipo", "ejercicio", "jur_codigo", "unidad", "programa", "partida_codigo")
CLAVE_WEB = (*CLAVE_VIEJA, "finalidad_cod", "funcion_cod")
RAIZ = Path(__file__).resolve().parents[1]
VISTAS_DICIEMBRE = {("AC", "2024"), ("AC", "2025"), ("EMAEE", "2024"), ("EMAEE", "2025")}


@pytest.mark.parametrize(("valor", "esperado"), [
    (None, ("", "(en blanco)")),
    ("None - (en blanco)", ("", "(en blanco)")),
    ("None - None", ("", "(en blanco)")),
    ("4 - Servicios económicos", ("4", "Servicios económicos")),
    ("40600 - Actividad - Otras", ("40600", "Actividad - Otras")),
    ("Transporte", ("", "Transporte")),
    ("  Actividad-Otras  ", ("", "  Actividad-Otras  ")),
])
def test_codigo_y_nombre(valor, esperado):
    assert codigo_y_nombre(valor) == esperado


@pytest.mark.parametrize(("valor", "error"), [
    (123, TypeError),
    (b"4 - Transporte", TypeError),
    ("", ValueError),
    (" \t ", ValueError),
    (" - ", ValueError),
])
def test_codigo_y_nombre_falla_con_valor_no_interpretable(valor, error):
    with pytest.raises(error) as exc:
        codigo_y_nombre(valor)
    assert repr(valor) in str(exc.value)


def crear_vista_y_dimensiones(con):
    con.execute("""
        CREATE VIEW v_agregado_ultimo_corte AS SELECT * FROM hecho_agregado
        QUALIFY fecha_corte = MAX(fecha_corte) OVER (PARTITION BY tipo, ejercicio)
    """)
    con.execute("CREATE TABLE dim_jurisdiccion (ejercicio INTEGER, codigo TEXT, nombre TEXT, tipo TEXT)")
    con.execute("CREATE TABLE dim_partida (ejercicio INTEGER, codigo TEXT, nombre TEXT)")


def crear_base(db, *, invertida=False):
    direccion = "DESC" if invertida else "ASC"
    with duckdb.connect(str(db)) as con:
        con.execute(f"""
            CREATE TABLE hecho_agregado AS
            SELECT tipo, ejercicio, fecha_corte, '101' AS jurisdiccion_codigo,
                   '01 - Unidad' AS unidad, '1 - Programa' AS programa,
                   partida_principal, finalidad, funcion, 100.00 AS presupuesto_vigente,
                   20.00 AS compromiso, devengado, pagado,
                   corrida_id
             FROM (VALUES
                (1, 'AC', 2025, DATE '2025-03-31', '1', '4 - Servicios económicos', '40500 - Agricultura', 0.00, 1.00, 'marzo::Marzo.xlsx'),
                (2, 'AC', 2025, DATE '2025-12-31', '1', '4 - Servicios económicos', '40300 - Transporte', 1234567.89, 1234567.90, 'cierre-z::Diciembre Z.xlsx'),
                (3, 'AC', 2025, DATE '2025-12-31', '1', '4 - Servicios económicos', '40500 - Agricultura', 12.50, 12.50, 'cierre-z::Diciembre Z.xlsx'),
                (4, 'AC', 2025, DATE '2025-12-31', '1', '5 - Otros servicios', '40300 - Transporte', 12.50, 9.98, 'cierre-z::Diciembre Z.xlsx'),
                (5, 'AC', 2025, DATE '2025-12-31', '2', '4 - Servicios económicos', '40600 - Actividad - Otras', 12.50, 10.00, 'cierre-a::Diciembre A.xlsx'),
                (6, 'AC', 2025, DATE '2025-12-31', '3', 'None - (en blanco)', 'None - (en blanco)', 0.00, 0.01, 'cierre-z::Diciembre Z.xlsx'),
                (7, 'AC', 2025, DATE '2025-12-31', '4', '4 - Servicios económicos', '40300 - Transporte', -1.00, NULL, 'cierre-z::Diciembre Z.xlsx'),
                (8, 'AC', 2025, DATE '2025-12-31', '5', '4 - Servicios económicos', '40300 - Transporte', NULL, 1.00, 'cierre-z::Diciembre Z.xlsx'),
                (9, 'AC', 2025, DATE '2025-12-31', '6', '4 - Servicios económicos', '40300 - Transporte', -1.00, -2.00, 'cierre-z::Diciembre Z.xlsx'),
                (10, 'AC', 2026, DATE '2026-06-30', '1', 'None - None', 'None - None', -2.00, -1.00, 'junio::Junio.xlsx'),
                (11, 'EMAEE', 2025, DATE '2025-12-31', '1', '4 - Servicios económicos', '40300 - Transporte', 12.50, 12.51, 'cierre::Entes.xlsx')
            ) AS t(orden, tipo, ejercicio, fecha_corte, partida_principal, finalidad, funcion, devengado, pagado, corrida_id)
             ORDER BY orden {direccion}
        """)
        crear_vista_y_dimensiones(con)


@pytest.fixture
def datos_exportados(tmp_path):
    db = tmp_path / "gastos.duckdb"
    crear_base(db)
    out = tmp_path / "web"
    assert export(db=str(db), out=out) == 10
    return out


def leer_filas(out):
    gastos = json.loads((out / "gastos.json").read_text())
    return [dict(zip(gastos["columnas"], fila, strict=True)) for fila in gastos["filas"]]


def claves(filas, campos):
    return {tuple(fila[campo] for campo in campos) for fila in filas}


def clave_web(fila):
    return "|".join("" if fila[campo] is None else str(fila[campo]) for campo in CLAVE_WEB)


def test_clave_web_distinta_por_finalidad_y_funcion(datos_exportados):
    filas = leer_filas(datos_exportados)
    assert len(claves(filas, CLAVE_VIEJA)) == 8
    assert len(claves(filas, CLAVE_WEB[:-1])) == 9
    assert len(claves(filas, (*CLAVE_VIEJA, "funcion_cod"))) == 9
    assert len(claves(filas, CLAVE_WEB)) == len(filas) == 10


def test_exporta_codigos_nombres_y_blancos_sin_cambiar_montos(datos_exportados):
    filas = leer_filas(datos_exportados)
    assert [
        (f["finalidad_cod"], f["finalidad"], f["funcion_cod"], f["funcion"], f["devengado"], f["pagado"])
        for f in filas
    ] == [
        ("4", "Servicios económicos", "40300", "Transporte", 123456789, 123456790),
        ("4", "Servicios económicos", "40500", "Agricultura", 1250, 1250),
        ("5", "Otros servicios", "40300", "Transporte", 1250, 998),
        ("4", "Servicios económicos", "40600", "Actividad - Otras", 1250, 1000),
        ("", "(en blanco)", "", "(en blanco)", 0, 1),
        ("4", "Servicios económicos", "40300", "Transporte", -100, None),
        ("4", "Servicios económicos", "40300", "Transporte", None, 100),
        ("4", "Servicios económicos", "40300", "Transporte", -100, -200),
        ("", "(en blanco)", "", "(en blanco)", -200, -100),
        ("4", "Servicios económicos", "40300", "Transporte", 1250, 1251),
    ]
    assert all((f["presupuesto_vigente"], f["compromiso"]) == (10000, 2000) for f in filas)


def test_export_estable_con_distinto_orden_de_insercion(datos_exportados, tmp_path):
    esperados = {archivo: (datos_exportados / archivo).read_bytes()
                 for archivo in ("gastos.json", "marcas.json")}
    db = tmp_path / "invertida.duckdb"
    crear_base(db, invertida=True)
    out = tmp_path / "invertida"
    for _ in range(2):
        assert export(db=str(db), out=out) == 10
        for archivo, esperado in esperados.items():
            assert (out / archivo).read_bytes() == esperado


@pytest.fixture
def db_real():
    ruta = os.getenv("GASTOS_DB")
    if not ruta:
        pytest.skip("GASTOS_DB no indica la ruta a la base real de DuckDB")
    db = RAIZ / ruta
    assert db.is_file(), f"No está la base real de DuckDB: {db}"
    return db


def test_clave_web_unica_en_export_real(db_real, tmp_path):
    cantidad = export(db=str(db_real), out=tmp_path)
    filas = leer_filas(tmp_path)
    assert cantidad == len(filas) > 0
    assert len(claves(filas, CLAVE_WEB)) == len(filas)


def test_meta_exporta_las_corridas_del_ultimo_corte(datos_exportados):
    meta = json.loads((datos_exportados / "meta.json").read_text())
    assert meta["cortes"] == {"AC-2025": "2025-12-31", "AC-2026": "2026-06-30", "EMAEE-2025": "2025-12-31"}
    assert meta["corridas"].keys() == meta["cortes"].keys()
    assert meta["corridas"] == {
        "AC-2025": ["cierre-a::Diciembre A.xlsx", "cierre-z::Diciembre Z.xlsx"],
        "AC-2026": "junio::Junio.xlsx",
        "EMAEE-2025": "cierre::Entes.xlsx",
    }


def test_exporta_pd_estricto_en_centavos_y_en_orden_de_fila(datos_exportados):
    marcas = json.loads((datos_exportados / "marcas.json").read_text())
    esperadas = [
        ("AC|2025|101|01 - Unidad|1 - Programa|1|4|40300",
         "Pagado $ 1.234.567,90 − devengado $ 1.234.567,89 = $ 0,01 · corte 31/12/2025"),
        ("AC|2025|101|01 - Unidad|1 - Programa|3||",
         "Pagado $ 0,01 − devengado $ 0,00 = $ 0,01 · corte 31/12/2025"),
        ("AC|2026|101|01 - Unidad|1 - Programa|1||",
         "Pagado -$ 1,00 − devengado -$ 2,00 = $ 1,00 · corte 30/06/2026"),
        ("EMAEE|2025|101|01 - Unidad|1 - Programa|1|4|40300",
         "Pagado $ 12,51 − devengado $ 12,50 = $ 0,01 · corte 31/12/2025"),
    ]
    assert marcas["version"] == 1
    assert marcas["tipos_activos"] == ["PD", "E1", "E2"]
    assert [m for m in marcas["marcas"] if m["id"] == "PD"] == [
        {"id": "PD", "alcance": "fila", "clave": clave, "calculo": calculo}
        for clave, calculo in esperadas
    ]


def test_e1_agrupa_programas_por_corte_y_exporta_calculos_exactos(tmp_path):
    db = tmp_path / "e1.duckdb"
    with duckdb.connect(str(db)) as con:
        con.execute("""
            CREATE TABLE hecho_agregado AS
            SELECT *, 0.00 AS compromiso, devengado + pagado_extra AS pagado,
                   '4 - Servicios económicos' AS finalidad, '40300 - Transporte' AS funcion,
                   'fixture::Datos.xlsx' AS corrida_id
            FROM (VALUES
                ('AC',    2024, DATE '2024-03-31', '101', '01', '1 - Programa', '1',     0.00,   500.00, 0.00),
                ('AC',    2024, DATE '2024-12-31', '101', '01', '1 - Programa', '1',    10.00,    20.00, 0.00),
                ('AC',    2024, DATE '2024-12-31', '101', '01', '1 - Programa', '2',   990.00,   980.00, 0.00),
                ('AC',    2025, DATE '2025-12-31', '101', '02', '1 - Programa', '1',    80.00,   115.00, 0.01),
                ('AC',    2025, DATE '2025-12-31', '101', '03', '1 - Programa', '2',    20.00,    34.96, 0.00),
                ('AC',    2025, DATE '2025-12-31', '101', '01', '2 - Programa', '1',
                    90071992547409.92, 90071992547409.93, 0.00),
                ('AC',    2025, DATE '2025-12-31', '101', '02', '3 - Programa', '1',     0.00,     0.01, 0.00),
                ('AC',    2025, DATE '2025-12-31', '101', '02', '4 - Programa', '1',     0.00,     0.00, 0.00),
                ('AC',    2025, DATE '2025-12-31', '101', '02', '5 - Programa', '1',    -1.00,     0.00, 0.00),
                ('AC',    2025, DATE '2025-12-31', '102', '02', '1 - Programa', '1',  1000.00,     0.00, 0.00),
                ('AC',    2026, DATE '2026-06-30', '101', '01', '213',          '6',     1.00,     2.00, 0.00),
                ('AC',    2027, DATE '2027-03-31', '101', '01', '708',          '6',     1.00,     2.00, 0.00),
                ('AC',    2028, DATE '2028-09-30', '101', '01', '1 - Programa', '1',     1.00,     2.00, 0.00),
                ('EMAEE', 2025, DATE '2025-12-30', '101', '02', '1 - Programa', '1',  1000.00,     0.00, 0.00),
                ('EMAEE', 2025, DATE '2025-12-30', '101', '02', '2 - Programa', '1',    10.00,    10.01, 0.00)
            ) AS t(tipo, ejercicio, fecha_corte, jurisdiccion_codigo, unidad, programa, partida_principal,
                   presupuesto_vigente, devengado, pagado_extra)
        """)
        crear_vista_y_dimensiones(con)
    out = tmp_path / "web"
    assert export(db=str(db), out=out) == 14
    assert json.loads((out / "marcas.json").read_text()) == {
        "version": 1,
        "tipos_activos": ["PD", "E1", "E2"],
        "umbral_e2": umbral_e2,
        "marcas": [
            {
                "id": "PD", "alcance": "fila", "clave": "AC|2025|101|02|1 - Programa|1|4|40300",
                "calculo": "Pagado $ 115,01 − devengado $ 115,00 = $ 0,01 · corte 31/12/2025",
            },
            {
                "id": "E1", "alcance": "programa", "clave": "AC|2025|101|2 - Programa",
                "calculo": "Al cierre de 2025, el devengado de este programa ($ 90.071.992.547.409,93) "
                           "supera su presupuesto vigente ($ 90.071.992.547.409,92) en $ 0,01 (menos de 0,1 %).",
            },
            {
                "id": "E1", "alcance": "programa", "clave": "AC|2025|101|1 - Programa",
                "calculo": "Al cierre de 2025, el devengado de este programa ($ 149,96) "
                           "supera su presupuesto vigente ($ 100,00) en $ 49,96 (49,9 %).",
            },
            {
                "id": "E1", "alcance": "programa", "clave": "AC|2025|101|3 - Programa",
                "calculo": "Al cierre de 2025, este programa devengó $ 0,01 con un presupuesto vigente de $ 0,00.",
                "sin_vigente": True,
            },
            {
                "id": "E1", "alcance": "programa", "clave": "EMAEE|2025|101|2 - Programa",
                "calculo": "Al cierre de 2025, el devengado de este programa ($ 10,01) "
                           "supera su presupuesto vigente ($ 10,00) en $ 0,01 (0,1 %).",
            },
            {
                "id": "E2", "alcance": "programa", "clave": "AC|2025|102|1 - Programa",
                "calculo": "Al cierre de 2025, este programa devengó el 0,0 % de su presupuesto vigente "
                           "($ 0,00 de $ 1.000,00). El criterio marca menos del 50 %.",
            },
            {
                "id": "E2", "alcance": "programa", "clave": "EMAEE|2025|101|1 - Programa",
                "calculo": "Al cierre de 2025, este programa devengó el 0,0 % de su presupuesto vigente "
                           "($ 0,00 de $ 1.000,00). El criterio marca menos del 50 %.",
            },
        ],
    }


@pytest.mark.parametrize("montos_nulos", [(None, 1), (100, None)], ids=["vigente", "devengado"])
@pytest.mark.parametrize("nulo_primero", [True, False], ids=["primero", "ultimo"])
def test_e1_excluye_programa_completo_si_una_partida_es_nula(montos_nulos, nulo_primero):
    def partida(programa, codigo, vigente, devengado):
        return ("AC", 2025, "2025-12-31", "101", "Jurisdicción", "01", programa, codigo,
                "Partida", vigente, 0, devengado, 0, "4", "Finalidad", "40300", "Función")

    incompleta = partida("1", "1", *montos_nulos)
    completa = partida("1", "2", 100, 201)
    cero = partida("2", "1", 0, 1)
    filas = [incompleta, completa] if nulo_primero else [completa, incompleta]
    assert _marcas_e1([*filas, cero]) == [{
        "id": "E1", "alcance": "programa", "clave": "AC|2025|101|2",
        "calculo": "Al cierre de 2025, este programa devengó $ 0,01 con un presupuesto vigente de $ 0,00.",
        "sin_vigente": True,
    }]


def test_pd_publicado_coincide_con_el_ultimo_corte_del_csv():
    with (RAIZ / "data/processed/hecho_agregado.csv").open(encoding="utf-8-sig", newline="") as archivo:
        filas = list(csv.DictReader(archivo))
    ultimos = {}
    for fila in filas:
        vista = (fila["tipo"], fila["ejercicio"])
        fecha = fila["fecha_corte"]
        ultimos[vista] = max(ultimos.get(vista, fecha), fecha)

    conteos = Counter()
    claves_csv = Counter()
    campos_csv = ("tipo", "ejercicio", "jurisdiccion_codigo", "unidad", "programa", "partida_principal")

    def codigo_csv(valor):
        partes = valor.split(" - ", 1)
        return partes[0] if len(partes) == 2 and partes[0] != "None" else ""

    for fila in filas:
        vista = (fila["tipo"], fila["ejercicio"])
        if fila["fecha_corte"] != ultimos[vista] or not fila["pagado"] or not fila["devengado"]:
            continue
        pagado = int(Decimal(fila["pagado"]) * 100)
        devengado = int(Decimal(fila["devengado"]) * 100)
        if pagado > devengado:
            conteos[vista] += 1
            componentes = [fila[campo] for campo in campos_csv]
            componentes += [codigo_csv(fila[campo]) for campo in ("finalidad", "funcion")]
            claves_csv["|".join(componentes)] += 1

    publicado = RAIZ / "web/data"
    marcas = json.loads((publicado / "marcas.json").read_text(encoding="utf-8"))
    assert marcas["version"] == 1
    assert marcas["tipos_activos"] == ["PD", "E1", "E2"]
    assert all(m["id"] in marcas["tipos_activos"] for m in marcas["marcas"])
    marcas_pd = [m for m in marcas["marcas"] if m["id"] == "PD"]
    assert all(m["alcance"] == "fila" for m in marcas_pd)
    claves_pd = [m["clave"] for m in marcas_pd]
    assert Counter(tuple(clave.split("|", 2)[:2]) for clave in claves_pd) == conteos
    assert all(len(clave.split("|")) == 8 for clave in claves_pd)
    assert Counter(claves_pd) == claves_csv

    claves_gastos = [clave_web(fila) for fila in leer_filas(publicado)]
    ocurrencias = Counter(claves_gastos)
    for clave in claves_pd:
        assert ocurrencias[clave] == 1, clave
    assert len(set(claves_pd)) == len(claves_pd)
    assert claves_pd == [clave for clave in claves_gastos if clave in claves_csv]


@pytest.fixture
def agregado_csv():
    with (RAIZ / "data/processed/hecho_agregado.csv").open(encoding="utf-8-sig", newline="") as archivo:
        return list(csv.DictReader(archivo))


@pytest.fixture
def diciembre_csv(agregado_csv):
    ultimos = {}
    for fila in agregado_csv:
        vista = (fila["tipo"], fila["ejercicio"])
        fecha = fila["fecha_corte"]
        ultimos[vista] = max(ultimos.get(vista, fecha), fecha)

    def centavos(valor):
        return int(Decimal(valor) * 100) if valor else None

    return [
        (
            f["tipo"], f["ejercicio"], f["fecha_corte"], f["jurisdiccion_codigo"],
            f["unidad"], f["programa"], f["partida_principal"],
            centavos(f["presupuesto_vigente"]), centavos(f["devengado"]),
        )
        for f in agregado_csv
        if f["fecha_corte"] == ultimos[f["tipo"], f["ejercicio"]] and f["fecha_corte"][5:7] == "12"
    ]


def test_e1_publicado_coincide_con_el_recalculo_independiente_del_csv(agregado_csv, diciembre_csv):
    assert {(tipo, ejercicio) for tipo, ejercicio, *_ in diciembre_csv} == VISTAS_DICIEMBRE
    partidas = defaultdict(list)
    for tipo, ejercicio, _, jur, _, programa, _, vigente, devengado in diciembre_csv:
        partidas[tipo, ejercicio, jur, programa].append((vigente, devengado))

    esperadas = Counter()
    for clave, valores in partidas.items():
        if any(vigente is None or devengado is None for vigente, devengado in valores):
            continue
        vigentes, devengados = zip(*valores)
        if 0 <= sum(vigentes) < sum(devengados):
            esperadas["|".join(clave)] += 1
    assert not esperadas, f"E1 no esperado en los cierres de diciembre del CSV: {esperadas}"

    marcas = json.loads((RAIZ / "web/data/marcas.json").read_text(encoding="utf-8"))
    assert marcas["tipos_activos"] == ["PD", "E1", "E2"]
    publicadas = Counter(m["clave"] for m in marcas["marcas"] if m["id"] == "E1")

    for codigo, fecha in (("708", "2024-03-31"), ("213", "2024-06-30")):
        partida, = (
            f for f in agregado_csv
            if (f["tipo"], f["ejercicio"], f["fecha_corte"], f["partida_principal"]) == ("AC", "2024", fecha, "06")
            and f["programa"].partition(" - ")[0] == codigo
        )
        assert Decimal(partida["devengado"]) > Decimal(partida["presupuesto_vigente"])
        assert partida["fecha_corte"][5:7] != "12"

        campos = ("tipo", "ejercicio", "jurisdiccion_codigo", "programa")
        clave = tuple(partida[campo] for campo in campos)
        programa = [
            f for f in agregado_csv
            if f["fecha_corte"] == fecha and tuple(f[campo] for campo in campos) == clave
        ]
        assert sum(Decimal(f["devengado"]) for f in programa) <= sum(
            Decimal(f["presupuesto_vigente"]) for f in programa
        ), clave
        assert "|".join(clave) not in publicadas

    assert publicadas == esperadas


def test_base_del_calculo_e1_en_export_real_coincide_con_diciembre_csv(db_real, diciembre_csv, tmp_path):
    export(db=str(db_real), out=tmp_path)
    filas_exportadas = Counter(
        (f["tipo"], str(f["ejercicio"]), f["fecha_corte"], f["jur_codigo"], f["unidad"],
         f["programa"], f["partida_codigo"], f["presupuesto_vigente"], f["devengado"])
        for f in leer_filas(tmp_path)
        if f["fecha_corte"][5:7] == "12"
    )
    assert filas_exportadas == Counter(diciembre_csv)
    marcas = json.loads((tmp_path / "marcas.json").read_text(encoding="utf-8"))
    assert marcas["tipos_activos"] == ["PD", "E1", "E2"]
    assert not [m for m in marcas["marcas"] if m["id"] == "E1"]


def test_e2_solo_en_cierres_evalua_programas_completos_y_trunca_porcentajes(tmp_path):
    db = tmp_path / "e2.duckdb"
    with duckdb.connect(str(db)) as con:
        con.execute("""
            CREATE TABLE hecho_agregado AS
            SELECT *, 0.00 AS compromiso, devengado AS pagado,
                   '4 - Servicios económicos' AS finalidad, '40300 - Transporte' AS funcion,
                   'fixture::Datos.xlsx' AS corrida_id
            FROM (VALUES
                ('AC',    2025, DATE '2025-12-31', '101', '01', '1', '1',   50.00, 40.00),
                ('AC',    2025, DATE '2025-12-31', '101', '02', '1', '2',   50.00,  9.96),
                ('AC',    2025, DATE '2025-12-31', '102', '01', '1', '1', 1000.00, 800.00),
                ('EMAEE', 2025, DATE '2025-12-31', '101', '01', '1', '1', 1000.00, 800.00),
                ('AC',    2024, DATE '2024-12-31', '101', '01', '1', '1', 1000.00, 800.00),
                ('AC',    2025, DATE '2025-12-31', '101', '01', '2', '1',  100.00, 49.99),
                ('AC',    2025, DATE '2025-12-31', '101', '01', '3', '1',  100.00, 50.00),
                ('AC',    2025, DATE '2025-12-31', '101', '01', '4', '1',  100.00,  0.00),
                ('AC',    2025, DATE '2025-12-31', '101', '01', '5', '1',  100.00,  0.01),
                ('AC',    2025, DATE '2025-12-31', '101', '01', '6', '1',    0.00,  0.00),
                ('AC',    2025, DATE '2025-12-31', '101', '01', '7', '1',    0.00,  0.01),
                ('AC',    2025, DATE '2025-12-31', '101', '01', '8', '1',   -1.00, -1.00),
                ('AC',    2025, DATE '2025-12-31', '101', '01', '9', '1',     NULL,  0.01),
                ('AC',    2025, DATE '2025-12-31', '101', '01', '9', '2',  100.00,  0.01),
                ('AC',    2025, DATE '2025-12-31', '101', '01', '10', '1', 100.00,  0.01),
                ('AC',    2025, DATE '2025-12-31', '101', '01', '10', '2', 100.00,  NULL),
                ('AC',    2026, DATE '2026-06-30', '101', '01', '1', '1',  100.00,  1.00),
                ('EMAEE', 2026, DATE '2026-06-30', '101', '01', '1', '1',  100.00,  1.00),
                ('AC',    2025, DATE '2025-12-31', '101', '01', '11', '1', 90071992547409.92, 45035996273704.95)
            ) AS t(tipo, ejercicio, fecha_corte, jurisdiccion_codigo, unidad, programa, partida_principal,
                   presupuesto_vigente, devengado)
        """)
        crear_vista_y_dimensiones(con)
    assert export(db=str(db), out=tmp_path) == 19
    marcas = json.loads((tmp_path / "marcas.json").read_text(encoding="utf-8"))
    assert marcas["umbral_e2"] == umbral_e2
    esperadas = [
        ("1", "el 49,9 %", "$ 49,96 de $ 100,00"),
        ("11", "el 49,9 %", "$ 45.035.996.273.704,95 de $ 90.071.992.547.409,92"),
        ("2", "el 49,9 %", "$ 49,99 de $ 100,00"),
        ("4", "el 0,0 %", "$ 0,00 de $ 100,00"),
        ("5", "menos del 0,1 %", "$ 0,01 de $ 100,00"),
    ]
    e2 = [m for m in marcas["marcas"] if m["id"] == "E2"]
    assert e2 == [
        {
            "id": "E2", "alcance": "programa", "clave": f"AC|2025|101|{programa}",
            "calculo": (f"Al cierre de 2025, este programa devengó {porcentaje} de su presupuesto vigente "
                        f"({montos}). El criterio marca menos del 50 %."),
        }
        for programa, porcentaje, montos in esperadas
    ]
    assert all("el menos de" not in m["calculo"] for m in e2)
    e1 = {m["clave"] for m in marcas["marcas"] if m["id"] == "E1"}
    assert "AC|2025|101|7" in e1
    assert e1.isdisjoint(m["clave"] for m in e2)


def test_umbral_e2_coincide_con_documentacion():
    doc = (RAIZ / "docs/criterios-observaciones.md").read_text(encoding="utf-8")
    e2 = doc.split("\n## E2\n")[1].split("\n## ")[0]
    umbrales = re.findall(r"(?:<|`umbral_e2` =|Exactamente|menos del) (\d+) %", e2)
    assert umbrales
    assert {int(n) for n in umbrales} == {umbral_e2}


def test_e2_publicado_coincide_con_el_recalculo_independiente_del_csv(agregado_csv):
    ultimos = {}
    for fila in agregado_csv:
        vista = (fila["tipo"], fila["ejercicio"])
        fecha = fila["fecha_corte"]
        ultimos[vista] = max(ultimos.get(vista, fecha), fecha)

    partidas = defaultdict(list)
    for fila in agregado_csv:
        tipo, ejercicio, fecha = fila["tipo"], fila["ejercicio"], fila["fecha_corte"]
        if fecha == ultimos[tipo, ejercicio] and fecha[5:7] == "12":
            clave = (tipo, ejercicio, fila["jurisdiccion_codigo"], fila["programa"])
            partidas[clave].append((fila["presupuesto_vigente"], fila["devengado"]))

    esperadas, esperadas_cero = set(), set()
    programas_csv, filas_csv = Counter(), Counter()
    programas_sin_datos, programas_al_umbral = [], []
    for clave, valores in partidas.items():
        if any(not vigente or not devengado for vigente, devengado in valores):
            programas_sin_datos.append(clave)
            continue
        vigente = sum(int(Decimal(v) * 100) for v, _ in valores)
        devengado = sum(int(Decimal(d) * 100) for _, d in valores)
        if vigente <= 0:
            continue
        if devengado * 100 == vigente * umbral_e2:
            programas_al_umbral.append(clave)
        if devengado * 100 < vigente * umbral_e2:
            esperadas.add("|".join(clave))
            programas_csv[clave[:2]] += 1
            filas_csv[clave[:2]] += len(valores)
            if devengado == 0:
                esperadas_cero.add("|".join(clave))

    publicado = RAIZ / "web/data"
    marcas = json.loads((publicado / "marcas.json").read_text(encoding="utf-8"))
    assert marcas["umbral_e2"] == umbral_e2
    e2 = [m for m in marcas["marcas"] if m["id"] == "E2"]
    e1_claves = {m["clave"] for m in marcas["marcas"] if m["id"] == "E1"}
    e2_claves = {m["clave"] for m in e2}
    assert all(m["alcance"] == "programa" for m in e2)
    assert len(e2_claves) == len(e2)
    assert e2_claves == esperadas
    assert e1_claves.isdisjoint(e2_claves)
    assert not programas_sin_datos
    assert not programas_al_umbral
    assert {m["clave"] for m in e2 if "devengó el 0,0 %" in m["calculo"]} == esperadas_cero
    assert Counter(tuple(clave.split("|", 2)[:2]) for clave in e2_claves) == programas_csv
    filas_web = Counter()
    for fila in leer_filas(publicado):
        vista = (fila["tipo"], str(fila["ejercicio"]))
        clave = "|".join((*vista, fila["jur_codigo"], fila["programa"]))
        if clave in e2_claves:
            filas_web[vista] += 1
    assert filas_web == filas_csv
