import { test } from "node:test";
import assert from "node:assert/strict";
import { applySpanishGlossary as g, applySpanishGlossary, glossaryMisses } from "../src/domain/glossary.ts";
import { checkBody } from "../src/domain/rules.ts";

test("Spanish: synthetic underlayment is always 'papel sintético'; other text is untouched", () => {
  assert.equal(g("Ponemos la membrana sintética sobre las tablas."), "Ponemos el papel sintético sobre las tablas.");
  assert.equal(g("El underlayment sintético va primero."), "El papel sintético va primero.");
  assert.equal(g("Una capa sintética protege el techo."), "Un papel sintético protege el techo.");
  assert.equal(g("LA MEMBRANA SINTÉTICA"), "EL PAPEL SINTÉTICO");
  for (const t of ["Cambiamos las tejas en un día.", "membrana asfáltica", "Comenta TECHO para una inspección gratis."]) assert.equal(g(t), t);
});

test("bajo techo sintético becomes papel sintético; the check flags other variants", () => {
  assert.equal(applySpanishGlossary("Instalamos el bajo techo sintético nuevo."), "Instalamos el papel sintético nuevo.");
  assert.equal(applySpanishGlossary("Bajotecho sintético en McAllen"), "Papel sintético en McAllen");
  assert.equal(applySpanishGlossary("EL BAJO TECHO SINTÉTICO"), "EL PAPEL SINTÉTICO");
  assert.deepEqual(glossaryMisses("Usamos papel sintético y tejas sintéticas."), []);
  assert.deepEqual(glossaryMisses("Trabajamos bajo techo todo el día."), []);
  assert.ok(glossaryMisses("Ponemos cartón sintético y underlayment.").length === 2);
  assert.ok(checkBody("Ponemos cartón sintético debajo de las tejas.", "es").some((v) => v.rule === "spanish-glossary"));
  assert.ok(!checkBody("Ponemos papel sintético debajo de las tejas.", "es").some((v) => v.rule === "spanish-glossary"));
});

test("Spanish: standing seam stays in English; translations are fixed and flagged", () => {
  assert.equal(g("Instalamos un techo de metal de junta alzada en Mission."), "Instalamos un techo de metal standing seam en Mission.");
  assert.equal(g("Los paneles de costura de pie no tienen tornillos expuestos."), "Los paneles standing seam no tienen tornillos expuestos.");
  assert.equal(g("Techo engargolado y papel sintético."), "Techo standing seam y papel sintético.");
  assert.equal(g("TECHO DE JUNTA ALZADA"), "TECHO STANDING SEAM");
  assert.equal(g("Un techo de metal standing seam dura décadas."), "Un techo de metal standing seam dura décadas.");
  assert.ok(glossaryMisses("Un techo de junta levantada.").length === 1);
  assert.deepEqual(glossaryMisses("Un techo standing seam con papel sintético."), []);
});
