import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelType, PermissionFlagsBits as P, PermissionsBitField, OverwriteType } from "discord.js";
const dir=await mkdtemp(join(tmpdir(),"permission-manager-"));
process.env.PERMISSION_BACKUP_DIR=dir;
const {PermissionManager}=await import("../src/permission-manager.ts");
const guildId="111111111111111111",citizenId="222222222222222222",categoryId="333333333333333333",childId="444444444444444444",verifyId="555555555555555555",ownerId="666666666666666666",botId="777777777777777777";
function fixture(){
 const everyone={id:guildId,permissions:new PermissionsBitField(P.ViewChannel)};
 const citizen={id:citizenId,name:"Cidadão",permissions:new PermissionsBitField(),editable:true,managed:false};
 const me={id:botId,permissions:new PermissionsBitField(P.Administrator),roles:{cache:new Map()}};
 const roles=new Map([[everyone.id,everyone],[citizen.id,citizen]]);
 const cache=new Map();
 let edits=0;
 function perms(role){
  if(role===me)return new PermissionsBitField(P.Administrator);
  const allow=cache.get(role.id)?.allow.bitfield??0n,deny=cache.get(role.id)?.deny.bitfield??0n;
  const base=(P.ViewChannel&~(cache.get(guildId)?.deny.bitfield??0n))|(cache.get(guildId)?.allow.bitfield??0n);
  return new PermissionsBitField((base&~deny)|allow);
 }
 const category={id:categoryId,name:"Comunidade",type:ChannelType.GuildCategory,permissionsFor:perms,permissionOverwrites:{cache,async set(entries){edits++;cache.clear();for(const a of entries)cache.set(a.id,{...a,allow:new PermissionsBitField(a.allow),deny:new PermissionsBitField(a.deny)});}}};
 const child={id:childId,name:"chat",parentId:categoryId,permissionsLocked:true,permissionsFor:perms,type:ChannelType.GuildText};
 const verification={id:verifyId,type:ChannelType.GuildText,parentId:null,permissionsFor:()=>new PermissionsBitField(P.ViewChannel|P.SendMessages|P.EmbedLinks)};
 const channels=new Map([[categoryId,category],[childId,child],[verifyId,verification]]);
 const guild={id:guildId,ownerId,roles:{everyone,fetch:async()=>roles},channels:{fetch:async()=>channels},members:{fetchMe:async()=>me}};
 const ctx={citizenId,verificationChannelId:verifyId,protectedIds:[],staffIds:[],safeCitizen:()=>true};
 return {guild,ctx,cache,child,edits:()=>edits};
}
test("preview is read-only; owner confirmation saves backup before edit; restore is exact",async()=>{
 const f=fixture(),m=new PermissionManager();
 const p=await m.preview(f.guild,ownerId,categoryId,f.ctx,"apply");
 assert.equal(f.edits(),0);
 await assert.rejects(m.confirm(f.guild,botId,p.nonce,f.ctx));
 await m.confirm(f.guild,ownerId,p.nonce,f.ctx);
 assert.equal(f.edits(),1);
 const saved=JSON.parse(await readFile(join(dir,guildId,categoryId+".json"),"utf8"));
 assert.deepEqual(saved.before,[]);
 assert.ok(f.cache.get(guildId).deny.has(P.ViewChannel));
 await assert.rejects(m.confirm(f.guild,ownerId,p.nonce,f.ctx));
 const restore=await m.preview(f.guild,ownerId,categoryId,f.ctx,"restore");
 await m.confirm(f.guild,ownerId,restore.nonce,f.ctx);
 assert.equal(f.cache.size,0);
});
test("protected or unsynchronized category and stale confirmation are rejected",async()=>{
 const f=fixture(),m=new PermissionManager();
 await assert.rejects(m.preview(f.guild,ownerId,categoryId,{...f.ctx,protectedIds:[childId]},"apply"));
 f.child.permissionsLocked=false;
 await assert.rejects(m.preview(f.guild,ownerId,categoryId,f.ctx,"apply"));
 f.child.permissionsLocked=true;
 const p=await m.preview(f.guild,ownerId,categoryId,f.ctx,"apply");
 f.cache.set(guildId,{id:guildId,type:OverwriteType.Role,allow:new PermissionsBitField(P.SendMessages),deny:new PermissionsBitField()});
 await assert.rejects(m.confirm(f.guild,ownerId,p.nonce,f.ctx));
 assert.equal(f.edits(),0);
});
test.after(async()=>rm(dir,{recursive:true,force:true}));
