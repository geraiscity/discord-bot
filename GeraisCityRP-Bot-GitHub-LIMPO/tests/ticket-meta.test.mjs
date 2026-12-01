import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTicketTopic, parseTicketTopic } from '../src/ticket-meta.ts';

test('Metadados de ticket preservam titular, convidados e atendente', () => {
  const topic = buildTicketTopic({ ownerId:'123456789012345678', type:'suporte', addedUserIds:['223456789012345678','323456789012345678'], claimedBy:'423456789012345678' });
  assert.deepEqual(parseTicketTopic(topic), {
    ownerId:'123456789012345678',
    type:'suporte',
    addedUserIds:['223456789012345678','323456789012345678'],
    claimedBy:'423456789012345678',
  });
});

test('Ignora tópicos que não são tickets', () => {
  assert.equal(parseTicketTopic('canal normal'), null);
  assert.equal(parseTicketTopic(null), null);
});

test('Metadados rejeitam categorias desconhecidas e excesso de convidados', () => {
  const ownerId = '123456789012345678';
  const addedUserIds = Array.from({length:21},(_,i)=>String(223456789012345678n+BigInt(i)));
  assert.equal(parseTicketTopic('ticket:'+ownerId+':invalido'),null);
  assert.throws(()=>buildTicketTopic({ownerId,type:'invalido',addedUserIds:[]}));
  assert.throws(()=>buildTicketTopic({ownerId,type:'suporte',addedUserIds}));
  assert.equal(parseTicketTopic('ticket:'+ownerId+':suporte|added='+addedUserIds.join(',')),null);
  assert.equal(parseTicketTopic(buildTicketTopic({ownerId,type:'suporte',addedUserIds:addedUserIds.slice(0,20)})).addedUserIds.length,20);
});
