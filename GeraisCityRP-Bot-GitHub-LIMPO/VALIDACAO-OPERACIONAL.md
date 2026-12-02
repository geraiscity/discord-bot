# Critérios de aceitação operacional

## Antes de aprovar a proteção automática
1. Atualizar o host para o commit validado e conferir a versão executada.
2. Confirmar volume persistente para arquivos .data, uma única instância e PostgreSQL conectado; não compartilhar credenciais.
3. /painel-admin → Segurança → Proteção → Validar canais e permissões. Corrigir erros; identificar o cargo Cidadão via verificação ou CITIZEN_ROLE_IDS. Testar a visão real de um membro comum, incluindo combinação de cargos e permissões individuais.
4. Revisar bots permitidos, equipe confiável, hierarquia e permissões do bot. Verificar logs privados e entrega de alerta. Confirmar que nenhum cidadão consegue executar comandos administrativos.
5. Em servidor de testes, verificar criação, fechamento e exportação de ticket; falha de exportação preserva canal. Testar verificação de membro e ações de contenção sem expor o servidor principal a operações destrutivas.
6. Confirmar proteção no painel apenas depois das autorizações. Reiniciar o processo e conferir o estado salvo.
7. Observar 48–72h de tráfego normal: RSS, heap, CPU, event loop, ping, filas, recusas, reinícios e logs do host. Comparar amostras sob carga semelhante, incluindo pico e período ocioso. Não impor meta numérica de RAM sem conhecer a cota e a carga.
8. Validar desconexão e recuperação do PostgreSQL e restauração do volume em ambiente isolado. Manter cópias externas. Backups de estrutura não são backup integral de mensagens/arquivos.

## Limites da revisão
- Verificação de privacidade usa @everyone e cargos Cidadão identificados; não prova ausência de acesso por outros cargos, administradores, permissões individuais ou alterações simultâneas.
- A aprovação das intervenções aguarda gravação local; PostgreSQL continua fallback/espelho conforme configuração existente. Confirmar persistência após reinício real.
- Teste sintético de sobrecarga não certifica estabilidade 24/7. Não usar tráfego artificial no Discord de produção.
- Nenhuma nota de segurança é garantia; somente considerar critérios cumpridos após observar evidências do host e servidor.
