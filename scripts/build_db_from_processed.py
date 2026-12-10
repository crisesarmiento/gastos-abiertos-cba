"""Reconstruye la base para CI desde los CSV versionados, sin red ni ingesta."""

from pathlib import Path

import duckdb


RAIZ = Path(__file__).resolve().parents[1]
PROCESSED = RAIZ / "data" / "processed"
TABLAS = (
    "hecho_agregado", "hecho_recurso", "dim_jurisdiccion",
    "dim_unidad", "dim_programa", "dim_partida",
)


def construir_base(processed=PROCESSED, db=None):
    processed = Path(processed)
    db = processed / "gastos.duckdb" if db is None else Path(db)
    if db.exists():
        db.unlink()
    with duckdb.connect(str(db)) as con:
        con.execute((RAIZ / "docs" / "schema.sql").read_text())
        for tabla in TABLAS:
            columnas = con.execute(f"DESCRIBE {tabla}").fetchall()
            # Tipos explícitos desde el destino: conserva DECIMAL y códigos con ceros.
            tipos = "{" + ", ".join(f"'{c[0]}': '{c[1]}'" for c in columnas) + "}"
            con.execute(
                f"INSERT INTO {tabla} BY NAME SELECT * FROM read_csv(?, header=true, types={tipos})",
                [str(processed / f"{tabla}.csv")],
            )
    return db


def main():
    db = construir_base()
    print(f"Base reconstruida: {db}")


if __name__ == "__main__":
    main()
