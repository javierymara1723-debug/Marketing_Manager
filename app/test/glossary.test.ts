import { test } from "node:test";
import assert from "node:assert/strict";
import { applySpanishGlossary as g } from "../src/domain/glossary.ts";

test("Spanish: synthetic underlayment is always 'papel sintético'; other text is untouched", () => {
  assert.equal(g("Ponemos la membrana sintética sobre las tablas."), "Ponemos el papel sintético sobre las tablas.");
  assert.equal(g("El underlayment sintético va primero."), "El papel sintético va primero.");
  assert.equal(g("Una capa sintética protege el techo."), "Un papel sintético protege el techo.");
  assert.equal(g("LA MEMBRANA SINTÉTICA"), "EL PAPEL SINTÉTICO");
  for (const t of ["Cambiamos las tejas en un día.", "membrana asfáltica", "Comenta TECHO para una inspección gratis."]) assert.equal(g(t), t);
});
