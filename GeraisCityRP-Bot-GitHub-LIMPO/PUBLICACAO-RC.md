# Publicação segura — candidato de revisão

Estado: branch `fix/revisao-seguranca-estabilidade`, PR #8. Não publicar até aprovação explícita e validação em servidor de teste. A etapa Roblox está reservada para depois.

## Preparação

- Registrar o commit efetivamente instalado no host (não presumir que seja o HEAD de main).
- Preservar cópia privada das configurações e secrets. Nunca colocar credenciais no Git.
- Fazer backup consistente do PostgreSQL (incluindo esquema e dados) e do volume persistente .data, incluindo snapshots, journals e fila de persistência. Verificar restauração em ambiente separado.
- Usar aplicação/token Discord de teste, servidor separado, banco separado e volume separado. Não executar duas instâncias com mesmo token ou mesmo diretório de fila.
- Node 22; executar npm install, npm audit --omit=dev --audit-level=high, npm run build, npm run typecheck, npm test no diretório do projeto. Sem lockfile versionado, a resolução transitiva pode variar; conferir dependências efetivamente instaladas no host.
- Configurar DISCORD_GUILD_ID e SECURITY_GUILD_ID coerentes; SECURITY_OWNER_ID; MODERATION_ROLE_IDS; TICKET_CATEGORY_ID; canais de logs gerais, segurança e categorias de tickets. CITIZEN_ROLE_IDS é opcional, lista de IDs separados por vírgula. Não use os IDs de produção em ambiente de teste.
- Conferir DATABASE_URL, acesso a volume persistente e permissões para migração aditiva (CREATE TABLE, ALTER TABLE e CREATE INDEX). Ver PERSISTENCIA-RECUPERACAO.md.
- Se OAuth2 estiver configurado, conferir credenciais e callback HTTPS /auth/discord/callback. Nunca exibir secrets.
- Habilitar intents Guild Members e Message Content no Developer Portal do bot de teste.

## Testes antes da aprovação

1. Iniciar candidato em ambiente separado com SECURITY_MODE=alerta e SECURITY_AUTO_RESTORE=false; conferir também o estado persistido, pois pode prevalecer sobre variáveis de ambiente.
2. Ler o console [CONFIG] e [PRÉ-VALIDAÇÃO]. Corrigir erros e avaliar avisos. A pré-validação é diagnóstico, não bloqueia toda inicialização, nem garante acesso efetivo de membros com múltiplos cargos.
3. Com conta somente Cidadão, conferir a lista de slash commands e tentar comandos administrativos; não devem estar acessíveis. Revisar permissões por comando em Configurações do servidor > Integrações. Conferir visibilidade de cada canal privado com conta de teste real.
4. Testar abertura concorrente, assumir, convidar/remover, fechar, transcript, avaliação, e falha de envio de transcript. Não usar tickets reais.
5. Criar, renomear e apagar canais/cargos descartáveis; aplicar timeout e remover; confirmar nomes, IDs, responsáveis e horários nos canais corretos, sem alertas administrativos por DM.
6. Simular alterações privilegiadas e raid apenas no servidor de teste; revisar atribuição de auditoria, safe mode e resultados. Ativar modo proteger somente após confirmar permissões, hierarquia e allowlists. Não executar simulações destrutivas em produção.
7. Testar restauração de snapshot em ambiente descartável; não recupera mensagens excluídas nem todos os estados do servidor. Conferir ACL e ausência de duplicatas.
8. Interromper PostgreSQL de teste, registrar eventos, reiniciar e restaurar banco; verificar fila, inserções sem duplicação e avaliações. Testar volume persistente e limite de fila.
9. Verificar /health, erros, latência e memória com carga representativa. Não tratar aprovação dos testes unitários como teste integrado.
10. Não habilitar ou alterar integração Roblox nesta publicação sem revisão separada.

## Implantação e retorno

Após aprovação, parar a instância anterior, fazer backup final e instalar o commit aprovado. Acompanhar a inicialização, permissões, migração, fila e os testes de fumaça não destrutivos.

Se houver falha crítica, parar o candidato e voltar ao commit previamente registrado. Preservar o volume e a fila antes do retorno; a versão anterior pode não consumir o novo formato. As migrações são aditivas: não apagar tabelas ou colunas como rollback automático. Se for preciso restaurar o banco, preservar os registros posteriores ao backup e planejar reconciliação. Alterações reais no Discord não são desfeitas por rollback de código.

Não modificar produção antes da autorização do responsável.
