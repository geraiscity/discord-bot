import { PermissionFlagsBits as P, OverwriteType } from "discord.js";
export type Acl = { id:string; type:OverwriteType; allow:string; deny:string };
const snowflake=/^\d{15,22}$/;
const bits=/^\d{1,25}$/;
export function validAcl(value:unknown): value is Acl[] {
 if(!Array.isArray(value)||value.length>100)return false;
 const seen=new Set<string>();
 for(const a of value){
  if(!a||!snowflake.test(a.id)||![OverwriteType.Role,OverwriteType.Member].includes(a.type)||typeof a.allow!=="string"||typeof a.deny!=="string"||!bits.test(a.allow)||!bits.test(a.deny)||seen.has(a.id)||(BigInt(a.allow)&BigInt(a.deny))!==0n)return false;
  seen.add(a.id);
 }
 return true;
}
export function canonicalAcl(acl:readonly Acl[]):string {
 return JSON.stringify([...acl].sort((a,b)=>a.id.localeCompare(b.id)).map(a=>[a.id,a.type,BigInt(a.allow).toString(),BigInt(a.deny).toString()]));
}
export function buildCitizenAcl(before:readonly Acl[], guildId:string, citizenId:string):Acl[] {
 if(!validAcl(before)||!snowflake.test(guildId)||!snowflake.test(citizenId)||guildId===citizenId)throw Error("Permissões inválidas.");
 const next=before.map(a=>({...a}));
 function change(id:string,allow:boolean){
  let entry=next.find(a=>a.id===id);
  if(entry&&entry.type!==OverwriteType.Role)throw Error("Alvo não é cargo.");
  if(!entry){entry={id,type:OverwriteType.Role,allow:"0",deny:"0"};next.push(entry);}
  entry.allow=(allow?BigInt(entry.allow)|P.ViewChannel:BigInt(entry.allow)&~P.ViewChannel).toString();
  entry.deny=(allow?BigInt(entry.deny)&~P.ViewChannel:BigInt(entry.deny)|P.ViewChannel).toString();
 }
 change(guildId,false);change(citizenId,true);
 if(!validAcl(next))throw Error("Limite de permissões da categoria excedido.");
 return next;
}
