import test from "node:test";
import assert from "node:assert/strict";
import { PermissionFlagsBits as P, OverwriteType } from "discord.js";
import { buildCitizenAcl,canonicalAcl,validAcl } from "../src/permission-plan.ts";
const guild="111111111111111111",citizen="222222222222222222",staff="333333333333333333";
test("restriction modifies only ViewChannel, preserves staff and input",()=>{
 const before=[{id:guild,type:OverwriteType.Role,allow:String(P.ViewChannel|P.ReadMessageHistory),deny:"0"},{id:citizen,type:OverwriteType.Role,allow:String(P.SendMessages),deny:String(P.ViewChannel)},{id:staff,type:OverwriteType.Role,allow:String(P.ViewChannel|P.ManageMessages),deny:"0"}];
 const original=JSON.stringify(before);
 const after=buildCitizenAcl(before,guild,citizen);
 assert.equal(JSON.stringify(before),original);
 assert.equal(BigInt(after[0].allow),P.ReadMessageHistory);
 assert.equal(BigInt(after[0].deny),P.ViewChannel);
 assert.equal(BigInt(after[1].allow),P.SendMessages|P.ViewChannel);
 assert.equal(after[1].deny,"0");
 assert.deepEqual(after[2],before[2]);
 assert.equal(canonicalAcl(after),canonicalAcl([...after].reverse()));
});
test("invalid ACL and duplicate roles rejected",()=>{
 const a={id:guild,type:OverwriteType.Role,allow:"0",deny:"0"};
 assert.equal(validAcl([a,a]),false);
 assert.throws(()=>buildCitizenAcl([a,a],guild,citizen));
 assert.throws(()=>buildCitizenAcl([],guild,guild));
 assert.throws(()=>buildCitizenAcl([{...a,type:OverwriteType.Member}],guild,citizen));
 assert.equal(validAcl(buildCitizenAcl([],guild,citizen)),true);
});
