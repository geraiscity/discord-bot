import test from 'node:test';
import assert from 'node:assert/strict';
import { SingleFlight, shouldTimeoutJoinRisk, shouldExtendTimeout, auditPermissionChangeMatches, auditWebhookChannelMatches, AuditEntryDeduper, auditRoleDeltaMatches, detectSensitiveContent, SlidingCounter, isProtectedChannel, isPrivilegedPermissionChange, shouldQuarantineRoles, scoreJoinRisk } from '../src/security-core.ts';

const base = { blockInvites: true, allowedInviteCodes: ['GeraisOficial'], protectedTerms: ['interior secreto'] };
test('Bloqueia convites de terceiros, respeita lista permitida', () => {
  assert.equal(detectSensitiveContent('entra https://discord.gg/ABCde', base), 'convite');
  assert.equal(detectSensitiveContent('https://discord.com/invite/GeraisOficial', base), null);
  assert.equal(detectSensitiveContent('https://discord.gg/unknown', {...base, blockInvites:false}), null);
});
test('Detecta padrões de token sem registrar seu valor', () => {
  assert.equal(detectSensitiveContent('mfa.' + 'a'.repeat(40), base), 'possivel_token');
});
test('Detecta termos de proteção e ignora termos pequenos', () => {
  assert.equal(detectSensitiveContent('Vi o INTERIOR SECRETO', base), 'termo_protegido');
  assert.equal(detectSensitiveContent('oi', {...base, protectedTerms:['oi']}), null);
});
test('Conta entradas em janela separada por chave, expira entradas antigas', () => {
  const joins = new SlidingCounter(20_000);
  assert.equal(joins.record('guild-a', 100_000), 1);
  assert.equal(joins.record('guild-a', 101_000), 2);
  assert.equal(joins.record('guild-b', 101_000), 1);
  assert.equal(joins.record('guild-a', 121_001), 1);
});
test('Protege tickets e canais explicitamente configurados', () => {
  assert.equal(isProtectedChannel('123','ticket:999999999999999:bugs',[]), true);
  assert.equal(isProtectedChannel('123',null,['123']), true);
  assert.equal(isProtectedChannel('123',null,[]), false);
});
test('Avisa somente quando uma permissão perigosa foi acrescentada', () => {
  assert.equal(isPrivilegedPermissionChange(0n,8n,8n), true);
  assert.equal(isPrivilegedPermissionChange(8n,8n,8n), false);
  assert.equal(isPrivilegedPermissionChange(0n,4n,8n), false);
  assert.equal(shouldQuarantineRoles(8n,8n),true);
});
test('Risk Score sobe para contas novas em pico e bots não autorizados', () => {
  const human = scoreJoinRisk({ accountAgeMs: 2 * 60 * 60 * 1000, defaultAvatar: true, username:'user12345', joinsInWindow:8, raidThreshold:8, isBot:false, botAllowed:true });
  assert.ok(human.score >= 9);
  assert.ok(human.factors.includes('entrada durante pico de raid'));
  const bot = scoreJoinRisk({ accountAgeMs: 365 * 86400000, defaultAvatar:false, username:'BotSeguro', joinsInWindow:1, raidThreshold:8, isBot:true, botAllowed:false });
  assert.equal(bot.score, 10);
});

test('Não conta a mesma entrada de auditoria duas vezes; expira e limita o cache', () => {
  const seen = new AuditEntryDeduper(1000, 2);
  assert.equal(seen.accept('guild:a', 0), true);
  assert.equal(seen.accept('guild:a', 1), false);
  assert.equal(seen.accept('guild:b', 2), true);
  assert.equal(seen.accept('guild:c', 3), false);
  assert.equal(seen.accept('guild:a', 1000), true);
});
test('Confirma apenas diferenças de cargos compatíveis com a auditoria', () => {
  const changes = [{key:'$add',new:[{id:'a'},{id:'b'}]},{key:'$remove',new:[{id:'c'}]}];
  assert.equal(auditRoleDeltaMatches(changes,['b','a'],['c']),true);
  assert.equal(auditRoleDeltaMatches(changes,['a'],['c']),false);
  assert.equal(auditRoleDeltaMatches(changes,['a','b'],[]),false);
  assert.equal(auditRoleDeltaMatches([],[],[]),false);
  assert.equal(auditRoleDeltaMatches(undefined,['a'],[]),false);
});

test('Restrição de entrada exige sinais fortes e pico real de raid', () => {
  const risk = { accountAgeMs: 3600000, defaultAvatar:true, username:'user12345', joinsInWindow:8, raidThreshold:8, isBot:false, botAllowed:true };
  assert.equal(shouldTimeoutJoinRisk(risk,7),true);
  assert.equal(shouldTimeoutJoinRisk({...risk,joinsInWindow:4},7),false);
  assert.equal(shouldTimeoutJoinRisk({...risk,accountAgeMs:365*86400000},7),false);
  assert.equal(shouldTimeoutJoinRisk({...risk,isBot:true},7),false);
});
test('Não encurta timeout já mais longo', () => {
  assert.equal(shouldExtendTimeout(12000,5000,1000),false);
  assert.equal(shouldExtendTimeout(2000,5000,1000),true);
  assert.equal(shouldExtendTimeout(null,5000,1000),true);
});
test('Auditoria exige permissões anterior e nova exatas', () => {
  const changes = [{key:'permissions',old:'8',new:'16'}];
  assert.equal(auditPermissionChangeMatches(changes,8n,16n),true);
  assert.equal(auditPermissionChangeMatches(changes,0n,16n),false);
  assert.equal(auditPermissionChangeMatches([],8n,16n),false);
});
test('Webhook exige canal explícito na entrada de auditoria', () => {
  const changes = [{key:'channel_id',new:'111'}];
  assert.equal(auditWebhookChannelMatches(changes,'111'),true);
  assert.equal(auditWebhookChannelMatches(changes,'222'),false);
  assert.equal(auditWebhookChannelMatches([{key:'name',new:'111'}],'111'),false);
});

test('Contadores têm limites e liberam chaves após expiração', () => {
  const c = new SlidingCounter(1000, 2, 3);
  for (let i=0;i<6;i++) assert.equal(c.record('a',i),Math.min(i+1,3));
  assert.equal(c.record('b',6),1);
  assert.equal(c.record('c',7),0);
  assert.equal(c.record('a',8),3);
  assert.equal(c.record('c',2000),1);
  assert.equal(c.record('a',2001),1);
});
test('Consultas simultâneas são compartilhadas; novas consultas não usam respostas antigas', async () => {
  const flight = new SingleFlight();
  let calls = 0;
  const work = async () => ++calls;
  const first = flight.run('guild:a',work);
  const second = flight.run('guild:a',work);
  assert.equal(first,second);
  assert.deepEqual(await Promise.all([first,second]),[1,1]);
  assert.equal(await flight.run('guild:a',work),2);
  await assert.rejects(flight.run('guild:b',async()=>{throw new Error('fail')}));
  assert.equal(await flight.run('guild:b',work),3);
});
