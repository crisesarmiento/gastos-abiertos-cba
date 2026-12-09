# Registro de decisiones

Este archivo registra las decisiones del portal cívico de Córdoba, un proyecto ciudadano no oficial. Lo escribe solo el coordinador del proyecto, por medio de una PR de documentación, y es el único registro de decisiones: los demás documentos lo leen y no copian las decisiones.

Cada fila tiene estas columnas:

- **ID:** número correlativo con el formato `D-NNN`.
- **Fecha:** día en que se tomó la decisión.
- **Decisión:** qué se decidió, en una o pocas frases.
- **Por qué:** motivo de la decisión.
- **Aprobó:** quién la aprobó, con fecha, hora y lugar donde se dio el OK.

## Decisiones

| ID | Fecha | Decisión | Por qué | Aprobó |
|---|---|---|---|---|
| D-001 | 09/12/2026 | Coordinación del proyecto. Cristian decide; el coordinador organiza el trabajo, los issues, las specs y las PR de documentación, y pide el OK de cada merge; el dueño de producto define qué construir, las fuentes, la verificación y los límites del dato; el equipo de investigación investiga en `crisesarmiento/research-lab` (repo privado); las notas privadas y los borradores de pedidos de acceso a la información pública se guardan aparte. Cada cosa tiene una sola fuente, este archivo es el único registro de decisiones y `crisesarmiento/research-lab` (repo privado) es el lugar de la investigación. | Evitar búsquedas, prompts, análisis e información duplicados, y decisiones que llegan por varios caminos. | Cristian, 09/12/2026 08:42 ART, chat de Cabildo |
| D-002 | 09/12/2026 | El índice de investigación vive en `INDEX.md` de `crisesarmiento/research-lab` (repo privado). Las notas privadas guardan solo un link a ese índice o al informe, nunca una copia de la investigación. | Mantener una sola versión del índice de investigación. | Cristian, 09/12/2026 08:40 ART, chat de Cabildo |
| D-003 | 09/12/2026 | El editor para personas que no programan es Decap CMS 3.x con cuentas de GitHub: cada editor usa su propia cuenta. Usa `editorial_workflow`, así que cada cambio llega como PR que alguien revisa, y el ingreso pasa por un Worker de OAuth chico. El CMS nunca escribe en `src/data` y los permisos de los editores se controlan con CODEOWNERS. El detalle está en [`docs/guia-astro.md`](guia-astro.md). | Hay un editor y un revisor, cada uno con identidad real. Es la opción más usada y simple, y el cambio queda revisado en GitHub antes de publicarse. | Cristian, 09/12/2026 13:53 ART, chat de Lead |
| D-004 | 09/12/2026 | El portal se llama «Mirador Cívico Córdoba» (`mirador-civico-cba`) y lleva siempre la bajada «Proyecto ciudadano no oficial · Datos públicos de Córdoba». Es un solo portal con módulos, en un solo repo: el repo `gastos-abiertos-cba` se renombra a `mirador-civico-cba` y Gastos pasa a ser su primer módulo. | Un nombre neutral que sirve para todos los módulos previstos (gastos, contrataciones, pauta, centros vecinales y blog) y un repo único conserva el historial, los issues y las decisiones. | Cristian: el nombre, 09/12/2026 14:17 ART, chat de Lead; el renombre del repo, 09/12/2026 14:15 ART, chat de Lead |
