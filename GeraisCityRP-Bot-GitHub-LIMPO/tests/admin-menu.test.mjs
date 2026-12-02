import test from "node:test";
import assert from "node:assert/strict";
import { ComponentType } from "discord.js";
import { ADMIN_SECTIONS, SECURITY_SECTIONS, adminNavigation, securityNavigation, securityActionAllowed } from "../src/admin-menu.ts";
test("cada página contém apenas duas linhas e nenhuma opção de desligar o Shield", () => {
  const views = [...ADMIN_SECTIONS.map(s=>adminNavigation(s)),securityNavigation(),...SECURITY_SECTIONS.map(s=>securityNavigation(s))];
  for (const rows of views) {
    const payload=rows.map(r=>r.toJSON());
    assert.equal(payload.length,2);
    assert.equal(payload[0].components.length,1);
    assert.equal(payload[0].components[0].type,ComponentType.StringSelect);
    assert.ok(payload[1].components.length<=3);
    const values=payload.flatMap(row=>row.components.flatMap(c=>c.options?.map(o=>o.value)??[c.custom_id]));
    for(const action of ["toggle","mode","safe","admin_security:toggle","admin_security:mode","admin_security:safe"]) assert.ok(!values.includes(action));
  }
});
test("as categorias aceitam apenas suas ações; configuração única some depois de aprovada", () => {
  assert.equal(securityActionAllowed("verification","snapshot_restore"),false);
  assert.equal(securityActionAllowed("backup","snapshot_restore"),true);
  assert.equal(securityActionAllowed("protection","toggle"),false);
  const options=securityNavigation("protection",false)[0].toJSON().components[0].options;
  assert.ok(!options.some(o=>o.value==="protection_setup"));
});
