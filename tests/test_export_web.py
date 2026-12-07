import json

import duckdb
import pytest

from gastos_abiertos.export_web import export


@pytest.fixture
def datos_exportados(tmp_path):
    db = tmp_path / "gastos.duckdb"
    with duckdb.connect(str(db)) as con:
        con.execute("""
            CREATE TABLE hecho_agregado AS
            SELECT tipo, ejercicio, fecha_corte, '101' AS jurisdiccion_codigo,
                   '01 - Unidad' AS unidad, '1 - Programa' AS programa,
                   partida_principal, 100.00 AS presupuesto_vigente,
                   20.00 AS compromiso, 12.50 AS devengado, 10.00 AS pagado,
                   corrida_id
            FROM (VALUES
                ('AC', 2025, DATE '2025-03-31', '1', 'marzo::Marzo.xlsx'),
                ('AC', 2025, DATE '2025-12-31', '1', 'cierre-z::Diciembre Z.xlsx'),
                ('AC', 2025, DATE '2025-12-31', '2', 'cierre-a::Diciembre A.xlsx'),
                ('AC', 2025, DATE '2025-12-31', '3', 'cierre-z::Diciembre Z.xlsx'),
                ('AC', 2026, DATE '2026-06-30', '1', 'junio::Junio.xlsx'),
                ('EMAEE', 2025, DATE '2025-12-31', '1', 'cierre::Entes.xlsx')
            ) AS t(tipo, ejercicio, fecha_corte, partida_principal, corrida_id)
        """)
        con.execute("""
            CREATE VIEW v_agregado_ultimo_corte AS SELECT * FROM hecho_agregado
            QUALIFY fecha_corte = MAX(fecha_corte) OVER (PARTITION BY tipo, ejercicio)
        """)
        con.execute("CREATE TABLE dim_jurisdiccion (ejercicio INTEGER, codigo TEXT, nombre TEXT, tipo TEXT)")
        con.execute("CREATE TABLE dim_partida (ejercicio INTEGER, codigo TEXT, nombre TEXT)")

    out = tmp_path / "web"
    assert export(db=str(db), out=out) == 5
    return out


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
