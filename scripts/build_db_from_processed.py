"""Reconstruye la base para CI desde los CSV versionados, sin red ni ingesta."""

from pathlib import Path

import duckdb


RAIZ = Path(__file__).resolve().parents[1]
TABLAS = (
    "hecho_agregado", "hecho_recurso", "dim_jurisdiccion",
    "dim_unidad", "dim_programa", "dim_partida",
)


def main():
    processed = RAIZ / "data" / "processed"
    db = processed / "gastos.duckdb"
    if db.exists():
        db.unlink()
    with duckdb.connect(str(db)) as con:
        con.execute((RAIZ / "docs" / "schema.sql").read_text())
        # Mismo esquema y vista que write_db en gastos_abiertos/ingest.py.
        con.execute("""CREATE TABLE hecho_recurso (tipo VARCHAR, ejercicio INTEGER, mes INTEGER, fecha_corte DATE,
            jurisdiccion VARCHAR, principal VARCHAR, parcial VARCHAR, sub_parcial VARCHAR,
            presupuesto_vigente DECIMAL(18,2), recaudacion DECIMAL(18,2), corrida_id VARCHAR)""")
        for tabla in TABLAS:
            columnas = con.execute(f"DESCRIBE {tabla}").fetchall()
            # Tipos explícitos desde el destino: conserva DECIMAL y códigos con ceros.
            tipos = "{" + ", ".join(f"'{c[0]}': '{c[1]}'" for c in columnas) + "}"
            con.execute(
                f"INSERT INTO {tabla} BY NAME SELECT * FROM read_csv(?, header=true, types={tipos})",
                [str(processed / f"{tabla}.csv")],
            )
        con.execute("""CREATE VIEW v_agregado_ultimo_corte AS SELECT * FROM hecho_agregado
            QUALIFY fecha_corte = MAX(fecha_corte) OVER (PARTITION BY tipo, ejercicio)""")
    print(f"Base reconstruida: {db}")


if __name__ == "__main__":
    main()
