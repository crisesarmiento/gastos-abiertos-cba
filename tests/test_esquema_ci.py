import importlib.util
import re
from pathlib import Path

import duckdb

from gastos_abiertos.ingest import ingest, write_db
from test_ingest import _make_zip


RAIZ = Path(__file__).resolve().parents[1]
SCRIPT_CI = RAIZ / "scripts" / "build_db_from_processed.py"


def _construir_base_ci(db):
    spec = importlib.util.spec_from_file_location("build_db_from_processed", SCRIPT_CI)
    modulo = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(modulo)
    return modulo.construir_base(RAIZ / "data" / "processed", db)


def _leer_esquema(db):
    with duckdb.connect(str(db), read_only=True) as con:
        columnas = {tabla: [] for tabla in con.execute("""
            SELECT table_schema, table_name
            FROM information_schema.tables
            WHERE table_type = 'BASE TABLE'
        """).fetchall()}
        for esquema, tabla, posicion, nombre, tipo in con.execute("""
            SELECT table_schema, table_name, ordinal_position, column_name, data_type
            FROM information_schema.columns
            ORDER BY ordinal_position
        """).fetchall():
            if (esquema, tabla) in columnas:
                columnas[esquema, tabla].append((posicion, nombre, tipo))
        vistas = {(esquema, nombre): sql for esquema, nombre, sql in con.execute("""
            SELECT schema_name, view_name, sql
            FROM duckdb_views()
            WHERE internal = false
        """).fetchall()}
    return columnas, vistas


def test_esquema_ci_coincide_con_ingesta(tmp_path):
    _make_zip(tmp_path / "zips", "test_2025.zip")
    salida_ingesta = tmp_path / "ingesta"
    gastos, recursos, metas, _ = ingest(tmp_path, salida_ingesta)
    db_ingesta = write_db(gastos, recursos, metas, salida_ingesta)
    db_ci = _construir_base_ci(tmp_path / "ci.duckdb")

    tablas_ingesta, vistas_ingesta = _leer_esquema(db_ingesta)
    tablas_ci, vistas_ci = _leer_esquema(db_ci)
    assert ("main", "hecho_recurso") in tablas_ci, "Falta la tabla hecho_recurso en CI"
    assert ("main", "v_agregado_ultimo_corte") in vistas_ci, (
        "Falta la vista v_agregado_ultimo_corte en CI"
    )
    assert tablas_ingesta.keys() == tablas_ci.keys(), (
        f"Tablas solo en ingesta: {sorted(tablas_ingesta.keys() - tablas_ci.keys())}; "
        f"solo en CI: {sorted(tablas_ci.keys() - tablas_ingesta.keys())}"
    )
    for esquema, tabla in sorted(tablas_ingesta):
        ingesta = tablas_ingesta[esquema, tabla]
        ci = tablas_ci[esquema, tabla]
        assert ingesta == ci, (
            f"Columnas distintas en {esquema}.{tabla} (posición, nombre, tipo): "
            f"ingesta={ingesta!r}; CI={ci!r}"
        )
    assert vistas_ingesta.keys() == vistas_ci.keys(), (
        f"Vistas solo en ingesta: {sorted(vistas_ingesta.keys() - vistas_ci.keys())}; "
        f"solo en CI: {sorted(vistas_ci.keys() - vistas_ingesta.keys())}"
    )
    for esquema, vista in sorted(vistas_ingesta):
        ingesta = vistas_ingesta[esquema, vista]
        ci = vistas_ci[esquema, vista]
        assert ingesta == ci, (
            f"SQL distinto en la vista {esquema}.{vista}: ingesta={ingesta!r}; CI={ci!r}"
        )


def test_ddl_solo_en_schema_sql():
    patron = re.compile(
        r"\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:TEMP(?:ORARY)?\s+)?(?:TABLE|VIEW)\b",
        re.IGNORECASE,
    )
    for fuente in (RAIZ / "src" / "gastos_abiertos" / "ingest.py", SCRIPT_CI):
        ddl = patron.search(fuente.read_text())
        assert ddl is None, (
            f"{fuente.relative_to(RAIZ)} contiene {ddl.group()!r}; el DDL va en docs/schema.sql"
        )
