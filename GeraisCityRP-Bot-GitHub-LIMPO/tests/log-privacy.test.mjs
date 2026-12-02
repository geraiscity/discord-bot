import test from "node:test";
import assert from "node:assert/strict";
import { PermissionFlagsBits as P, PermissionsBitField } from "discord.js";
import { configuredCitizenIds, privateLogVisibility } from "../src/log-privacy.ts";
test("canal privado nega exposição ao cargo Cidadão mesmo se everyone está bloqueado",()=>{
 const everyone={id:"everyone"}, citizen={id:"citizen"};
 const guild={roles:{everyone,cache:new Map([[citizen.id,citizen]])}};
 const make=(visible)=>({permissionsFor(role){return new PermissionsBitField(visible.includes(role.id)?P.ViewChannel:0n);}});
 assert.equal(privateLogVisibility(make([]),guild,["citizen"]),true);
 assert.equal(privateLogVisibility(make(["citizen"]),guild,["citizen"]),false);
 assert.equal(privateLogVisibility(make(["everyone"]),guild,["citizen"]),false);
 assert.equal(privateLogVisibility(make([]),guild,["missing"]),false);
 assert.equal(privateLogVisibility({permissionsFor:()=>null},guild,[]),false);
});
test("configuração de cargos remove espaços, vazios e duplicatas",()=>{
 assert.deepEqual(configuredCitizenIds({CITIZEN_ROLE_IDS:"a, b,a,, "}),["a","b"]);
});
