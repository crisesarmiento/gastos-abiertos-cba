import json
import os
from pathlib import Path

import duckdb
import pytest

from gastos_abiertos.export_web import codigo_y_nombre, export


CLAVE_VIEJA = ("tipo", "ejercicio", "jur_codigo", "unidad", "programa", "partida_codigo")
CLAVE_WEB = (*CLAVE_VIEJA, "finalidad_cod", "funcion_cod")
DB_REAL = Path(__file__).resolve().parents[1] / os.getenv("GASTOS_DB", "data/processed/gastos.duckdb")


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


def crear_base(db, *, invertida=False):
    direccion = "DESC" if invertida else "ASC"
    with duckdb.connect(str(db)) as con:
        con.execute(f"""
            CREATE TABLE hecho_agregado AS
            SELECT tipo, ejercicio, fecha_corte, '101' AS jurisdiccion_codigo,
                   '01 - Unidad' AS unidad, '1 - Programa' AS programa,
                   partida_principal, finalidad, funcion, 100.00 AS presupuesto_vigente,
                   20.00 AS compromiso, 12.50 AS devengado, pagado,
                   corrida_id
            FROM (VALUES
                (1, 'AC', 2025, DATE '2025-03-31', '1', '4 - Servicios económicos', '40300 - Transporte', 10.00, 'marzo::Marzo.xlsx'),
                (2, 'AC', 2025, DATE '2025-12-31', '1', '4 - Servicios económicos', '40300 - Transporte', 10.00, 'cierre-z::Diciembre Z.xlsx'),
                (3, 'AC', 2025, DATE '2025-12-31', '1', '4 - Servicios económicos', '40500 - Agricultura', 9.99, 'cierre-z::Diciembre Z.xlsx'),
                (4, 'AC', 2025, DATE '2025-12-31', '1', '5 - Otros servicios', '40300 - Transporte', 9.98, 'cierre-z::Diciembre Z.xlsx'),
                (5, 'AC', 2025, DATE '2025-12-31', '2', '4 - Servicios económicos', '40600 - Actividad - Otras', 10.00, 'cierre-a::Diciembre A.xlsx'),
                (6, 'AC', 2025, DATE '2025-12-31', '3', 'None - (en blanco)', 'None - (en blanco)', 10.00, 'cierre-z::Diciembre Z.xlsx'),
                (7, 'AC', 2026, DATE '2026-06-30', '1', 'None - None', 'None - None', 10.00, 'junio::Junio.xlsx'),
                (8, 'EMAEE', 2025, DATE '2025-12-31', '1', '4 - Servicios económicos', '40300 - Transporte', 10.00, 'cierre::Entes.xlsx')
            ) AS t(orden, tipo, ejercicio, fecha_corte, partida_principal, finalidad, funcion, pagado, corrida_id)
            ORDER BY orden {direccion}
        """)
        con.execute("""
            CREATE VIEW v_agregado_ultimo_corte AS SELECT * FROM hecho_agregado
            QUALIFY fecha_corte = MAX(fecha_corte) OVER (PARTITION BY tipo, ejercicio)
        """)
        con.execute("CREATE TABLE dim_jurisdiccion (ejercicio INTEGER, codigo TEXT, nombre TEXT, tipo TEXT)")
        con.execute("CREATE TABLE dim_partida (ejercicio INTEGER, codigo TEXT, nombre TEXT)")


@pytest.fixture
def datos_exportados(tmp_path):
    db = tmp_path / "gastos.duckdb"
    crear_base(db)
    out = tmp_path / "web"
    assert export(db=str(db), out=out) == 7
    return out


def leer_filas(out):
    gastos = json.loads((out / "gastos.json").read_text())
    return [dict(zip(gastos["columnas"], fila, strict=True)) for fila in gastos["filas"]]


def claves(filas, campos):
    return {tuple(fila[campo] for campo in campos) for fila in filas}


def test_clave_web_distinta_por_finalidad_y_funcion(datos_exportados):
    filas = leer_filas(datos_exportados)
    assert len(claves(filas, CLAVE_VIEJA)) == 5
    assert len(claves(filas, CLAVE_WEB[:-1])) == 6
    assert len(claves(filas, (*CLAVE_VIEJA, "funcion_cod"))) == 6
    assert len(claves(filas, CLAVE_WEB)) == len(filas) == 7


def test_exporta_codigos_nombres_y_blancos_sin_cambiar_montos(datos_exportados):
    filas = leer_filas(datos_exportados)
    assert [
        (f["finalidad_cod"], f["finalidad"], f["funcion_cod"], f["funcion"], f["pagado"])
        for f in filas
    ] == [
        ("4", "Servicios económicos", "40300", "Transporte", 1000),
        ("4", "Servicios económicos", "40500", "Agricultura", 999),
        ("5", "Otros servicios", "40300", "Transporte", 998),
        ("4", "Servicios económicos", "40600", "Actividad - Otras", 1000),
        ("", "(en blanco)", "", "(en blanco)", 1000),
        ("", "(en blanco)", "", "(en blanco)", 1000),
        ("4", "Servicios económicos", "40300", "Transporte", 1000),
    ]
    assert all((f["presupuesto_vigente"], f["compromiso"], f["devengado"]) == (10000, 2000, 1250) for f in filas)


def test_export_estable_con_distinto_orden_de_insercion(datos_exportados, tmp_path):
    esperado = (datos_exportados / "gastos.json").read_bytes()
    db = tmp_path / "invertida.duckdb"
    crear_base(db, invertida=True)
    out = tmp_path / "invertida"
    for _ in range(2):
        assert export(db=str(db), out=out) == 7
        assert (out / "gastos.json").read_bytes() == esperado


def test_clave_web_unica_en_export_real(tmp_path):
    if not DB_REAL.is_file():
        pytest.skip("No está la base real de DuckDB (ruta por defecto o GASTOS_DB)")
    cantidad = export(db=str(DB_REAL), out=tmp_path)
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


def test_exporta_marcas_vacias_y_versionadas(datos_exportados):
    marcas = json.loads((datos_exportados / "marcas.json").read_text())
    assert marcas == {"version": 1, "tipos_activos": [], "marcas": []}
