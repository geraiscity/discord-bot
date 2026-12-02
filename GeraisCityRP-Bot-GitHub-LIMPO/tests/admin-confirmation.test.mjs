import test from "node:test";
import assert from "node:assert/strict";
import { AdminConfirmations } from "../src/admin-confirmation.ts";
test("confirmação é vinculada ao dono e ao servidor, expira e só pode ser usada uma vez",()=>{
  let now=0;
  const c=new AdminConfirmations(()=>now,100,2);
  const input={guildId:"g",userId:"owner",action:"team_add",targetId:"target"};
  const key=c.create(input);
  assert.equal(c.consume(key,"g","other"),null);
  assert.equal(c.consume(key,"other","owner"),null);
  assert.equal(c.consume(key,"g","owner").targetId,"target");
  assert.equal(c.consume(key,"g","owner"),null);
  const expired=c.create(input);now=100;
  assert.equal(c.consume(expired,"g","owner"),null);
  assert.ok(c.create(input));assert.ok(c.create(input));assert.equal(c.create(input),null);
});
