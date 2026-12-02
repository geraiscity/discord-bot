import { ChannelType, PermissionFlagsBits as P, OverwriteType, type Guild, type CategoryChannel, type Role } from "discord.js";
import { randomUUID } from "node:crypto";
import { mkdir, open, rename, readFile, stat, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { buildCitizenAcl, canonicalAcl, validAcl, type Acl } from "./permission-plan.js";

type Context = { citizenId:string; verificationChannelId:string; protectedIds:readonly string[]; staffIds:readonly string[]; safeCitizen:(role:Role)=>boolean };
type Backup = { version:1; guildId:string; categoryId:string; citizenId:string; children:string[]; before:Acl[]; after:Acl[]; createdAt:number };
type Plan = { nonce:string; guildId:string; ownerId:string; mode:"apply"|"restore"; backup:Backup; expiresAt:number };
const root=resolve(process.env.PERMISSION_BACKUP_DIR||".data/permission-backups");
const idPattern=/^\d{15,22}$/;
const equal=(a:readonly Acl[],b:readonly Acl[])=>canonicalAcl(a)===canonicalAcl(b);
const acl=(channel:CategoryChannel)=>[...channel.permissionOverwrites.cache.values()].map(o=>({id:o.id,type:o.type,allow:o.allow.bitfield.toString(),deny:o.deny.bitfield.toString()}));
const sorted=(values:string[])=>values.sort().join(",");
function backupPath(guildId:string,categoryId:string){
 if(!idPattern.test(guildId)||!idPattern.test(categoryId))throw Error("Identificador inválido.");
 return join(root,guildId,categoryId+".json");
}
function validBackup(b:Backup,guildId:string,categoryId:string):boolean {
 if(!b||b.version!==1||b.guildId!==guildId||b.categoryId!==categoryId||!idPattern.test(b.citizenId)||!Number.isSafeInteger(b.createdAt)||!Array.isArray(b.children)||b.children.length>50||b.children.some(x=>typeof x!=="string"||!idPattern.test(x))||new Set(b.children).size!==b.children.length||!validAcl(b.before)||!validAcl(b.after))return false;
 try{return equal(buildCitizenAcl(b.before,b.guildId,b.citizenId),b.after);}catch{return false;}
}
async function readBackup(guildId:string,categoryId:string):Promise<Backup|null>{
 const path=backupPath(guildId,categoryId);
 try{
  if((await stat(path)).size>128*1024)throw Error("Backup acima do limite.");
  const b=JSON.parse(await readFile(path,"utf8")) as Backup;
  if(!validBackup(b,guildId,categoryId))throw Error("Backup inválido; recuperação manual necessária.");
  return b;
 }catch(e){if((e as NodeJS.ErrnoException).code==="ENOENT")return null;throw e;}
}
async function writeBackup(b:Backup){
 const dir=join(root,b.guildId),path=backupPath(b.guildId,b.categoryId),tmp=path+"."+randomUUID()+".tmp";
 await mkdir(dir,{recursive:true,mode:0o700});
 try{
  const f=await open(tmp,"wx",0o600);
  try{await f.writeFile(JSON.stringify(b),"utf8");await f.sync();}finally{await f.close();}
  await rename(tmp,path);
  const d=await open(dir,"r");try{await d.sync();}finally{await d.close();}
 }finally{await unlink(tmp).catch(()=>undefined);}
}
async function inspect(guild:Guild,categoryId:string,ctx:Context,requirePublic:boolean){
 const [channels,roles,me]=await Promise.all([guild.channels.fetch(),guild.roles.fetch(),guild.members.fetchMe({force:true})]);
 const category=channels.get(categoryId),citizen=roles.get(ctx.citizenId),verification=channels.get(ctx.verificationChannelId);
 if(category?.type!==ChannelType.GuildCategory||!citizen||!ctx.safeCitizen(citizen)||ctx.staffIds.includes(citizen.id)||citizen.managed||citizen.id===guild.id)throw Error("Categoria ou cargo Cidadão inválido.");
 if(!verification||verification.type!==ChannelType.GuildText||verification.parentId===category.id||!verification.permissionsFor(guild.roles.everyone)?.has(P.ViewChannel)||!verification.permissionsFor(me)?.has([P.ViewChannel,P.SendMessages,P.EmbedLinks]))throw Error("Mantenha o canal de verificação acessível e fora da categoria selecionada.");
 if(guild.roles.everyone.permissions.has(P.Administrator))throw Error("@everyone possui Administrador. Corrija manualmente antes.");
 if(!me.permissions.has([P.ManageChannels,P.ManageRoles])||!category.permissionsFor(me)?.has([P.ViewChannel,P.ManageChannels,P.ManageRoles])||!citizen.editable)throw Error("Permissões ou hierarquia do bot insuficientes.");
 const children=[...channels.values()].filter(c=>c?.parentId===category.id).filter(c=>c!==null);
 if(!children.length||children.length>50)throw Error("Escolha uma categoria não vazia com até 50 canais.");
 const blocked=new Set([...ctx.protectedIds,ctx.verificationChannelId]);
 if(blocked.has(category.id)||children.some(c=>blocked.has(c.id)||("topic" in c&&typeof c.topic==="string"&&c.topic.startsWith("ticket:"))))throw Error("Categoria contém canais protegidos, de logs, verificação ou tickets.");
 if(children.some(c=>!("permissionsLocked" in c)||c.permissionsLocked!==true))throw Error("Há canais com permissões individuais. Sincronize somente os canais adequados manualmente ou escolha outra categoria.");
 const before=acl(category);
 if(!validAcl(before))throw Error("Permissões da categoria inválidas ou acima do limite.");
 const botRoles=[...me.roles.cache.values()].filter(role=>role.managed&&role.tags?.botId===me.id).map(role=>role.id);
 const exempt=new Set([guild.id,citizen.id,...ctx.staffIds,...botRoles,guild.ownerId,me.id]);
 if(before.some(a=>(BigInt(a.allow)&P.ViewChannel)!==0n&&!exempt.has(a.id)))throw Error("Existem permissões explícitas de acesso de outros cargos ou membros. Revise manualmente antes.");
 if(requirePublic){
  const allows=(id:string)=>before.some(a=>a.id===id&&(BigInt(a.allow)&P.ViewChannel)!==0n);
  if(!me.permissions.has(P.Administrator)&&!allows(me.id)&&!botRoles.some(allows)&&!ctx.staffIds.some(id=>me.roles.cache.has(id)&&allows(id)))throw Error("O bot precisa de acesso explícito à categoria antes da mudança.");
  for(const id of ctx.staffIds){const role=roles.get(id);if(role&&category.permissionsFor(role)?.has(P.ViewChannel)&&!role.permissions.has(P.Administrator)&&!allows(id))throw Error("A equipe depende de @everyone. Conceda acesso explícito ao cargo de equipe na categoria antes.");}
 }
 if(requirePublic&&(!category.permissionsFor(guild.roles.everyone)?.has(P.ViewChannel)||!category.permissionsFor(citizen)?.has(P.ViewChannel)||children.some(c=>!c.permissionsFor(guild.roles.everyone)?.has(P.ViewChannel)||!c.permissionsFor(citizen)?.has(P.ViewChannel))))throw Error("Só é possível converter categorias já públicas. Canais privados nunca são abertos pelo assistente.");
 return {category,citizen,before,children:children.map(c=>c.id).sort(),childNames:children.map(c=>c.name)};
}
export class PermissionManager {
 private plan:Plan|null=null;
 private busy=false;
 async preview(guild:Guild,ownerId:string,categoryId:string,ctx:Context,mode:"apply"|"restore"){
  if(this.busy)throw Error("Outra operação de permissões está em andamento.");
  this.busy=true;this.plan=null;
  try{
   const state=await inspect(guild,categoryId,ctx,mode==="apply");
   let backup:Backup;
   if(mode==="apply"){
    const old=await readBackup(guild.id,categoryId);
    if(old&&!equal(state.before,old.before))throw Error("Já existe backup anterior com estado diferente. Revise ou recupere antes.");
    backup={version:1,guildId:guild.id,categoryId,citizenId:ctx.citizenId,children:state.children,before:state.before,after:buildCitizenAcl(state.before,guild.id,ctx.citizenId),createdAt:Date.now()};
    if(equal(backup.before,backup.after))throw Error("Nenhuma alteração necessária.");
   }else{
    const saved=await readBackup(guild.id,categoryId);
    if(!saved||saved.citizenId!==ctx.citizenId||sorted([...saved.children])!==sorted([...state.children])||!equal(state.before,saved.after))throw Error("Não há backup compatível com o estado atual. Nenhuma permissão será sobrescrita.");
    backup=saved;
   }
   const nonce=randomUUID();
   this.plan={nonce,guildId:guild.id,ownerId,mode,backup,expiresAt:Date.now()+120_000};
   return {nonce,categoryName:state.category.name,citizenName:state.citizen.name,childNames:state.childNames,mode};
  }finally{this.busy=false;}
 }
 cancel(guildId:string,ownerId:string,nonce:string){
  if(this.plan?.guildId===guildId&&this.plan.ownerId===ownerId&&this.plan.nonce===nonce){this.plan=null;return true;}return false;
 }
 async confirm(guild:Guild,ownerId:string,nonce:string,ctx:Context):Promise<string>{
  if(this.busy)throw Error("Outra operação em andamento.");
  const plan=this.plan;
  if(!plan||plan.guildId!==guild.id||plan.ownerId!==ownerId||plan.nonce!==nonce||plan.expiresAt<=Date.now())throw Error("Prévia expirada ou substituída.");
  this.plan=null;this.busy=true;
  try{
   const b=plan.backup,state=await inspect(guild,b.categoryId,ctx,plan.mode==="apply");
   const expected=plan.mode==="apply"?b.before:b.after,desired=plan.mode==="apply"?b.after:b.before;
   if(ctx.citizenId!==b.citizenId||sorted([...b.children])!==sorted([...state.children])||!equal(state.before,expected))throw Error("A estrutura mudou desde a prévia. Gere outra prévia.");
   if(plan.mode==="apply")await writeBackup(b);
   // Substituição única da lista previamente conferida. Não existe transação Discord;
   // uma alteração externa simultânea ainda pode interferir.
   await state.category.permissionOverwrites.set(desired.map(a=>({id:a.id,type:a.type,allow:BigInt(a.allow),deny:BigInt(a.deny)})),"Shield: alteração de categoria confirmada pelo proprietário");
   const result=await inspect(guild,b.categoryId,ctx,false);
   if(!equal(result.before,desired)||sorted([...result.children])!==sorted([...b.children]))throw Error("Alteração não confirmada integralmente. Backup preservado; confira a categoria manualmente.");
   return plan.mode==="apply"?"Permissões da categoria alteradas e conferidas. Backup local preservado.":"Permissões anteriores restauradas e conferidas.";
  }finally{this.busy=false;}
 }
}
