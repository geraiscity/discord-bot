import test from "node:test";
import assert from "node:assert/strict";
import { initialAutomationApproval, automaticInterventionsAllowed } from "../src/security-policy.ts";
test("migração não ativa punições de uma configuração antiga pausada", () => {
  for (const stored of [undefined, null, {}, {enabled:false,mode:"proteger",safeMode:false}, {enabled:true,mode:"alerta",safeMode:false}, {enabled:true,mode:"proteger",safeMode:true}]) {
    assert.equal(initialAutomationApproval(stored), false);
  }
  assert.equal(initialAutomationApproval({enabled:true,mode:"proteger",safeMode:false}),true);
});
test("intervenções exigem aprovação, prontidão e ausência de manutenção", () => {
  for (const approved of [false,true]) for (const maintenance of [false,true]) for (const ready of [false,true]) {
    assert.equal(automaticInterventionsAllowed(approved,maintenance,ready),approved&&!maintenance&&ready);
  }
});
