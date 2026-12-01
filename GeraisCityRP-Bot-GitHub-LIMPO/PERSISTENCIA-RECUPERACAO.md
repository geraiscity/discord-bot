# Persistência e recuperação de eventos

A fila local usa `.data/persistence-outbox` (ou `PERSISTENCE_OUTBOX_DIR`) e deve ficar em volume **persistente e privado**, fora do Git. Use uma única instância do bot por diretório. Os arquivos são criados com modo 0600 e o diretório novo com 0700, em Linux/POSIX. O conteúdo pode incluir informações operacionais privadas: restrinja o acesso e faça backups protegidos.

- Eventos de segurança, tickets, avaliações, verificação, Roblox e auditoria passam pela fila local antes da confirmação de armazenamento.
- Limites padrão: 2.000 registros, 64 MiB no total e 160 KiB por registro; até 256 gravações locais concorrentes/aguardando. Ao atingir limite, novos registros podem ser recusados. Nenhum registro antigo é descartado automaticamente para abrir espaço.
- Recuperação automática a cada 15 segundos, em lotes de até 50 registros. A exclusão local acontece somente após confirmação do PostgreSQL. Chaves únicas evitam duplicações na repetição de um INSERT confirmado.
- O PostgreSQL precisa permitir CREATE TABLE, ALTER TABLE e CREATE INDEX durante a migração inicial. As tabelas existentes são preservadas. Não há DROP nem exclusão de histórico nessa migração.
- O /health informa o tamanho da fila, número de gravações recusadas desde a inicialização e disponibilidade conhecida do banco. Não expõe o conteúdo dos registros.
- Sem DATABASE_URL ou com o banco offline, a fila é armazenamento temporário limitado, não uma base histórica completa. Registros locais não são reenviados automaticamente aos canais Discord: a recuperação descrita aqui é de persistência no banco.
- Se houver um arquivo inválido, a recuperação pausa e conserva o arquivo para revisão. Não apague a fila sem verificar o conteúdo.
- As configurações do Shield e da verificação mantêm seus arquivos locais e selecionam a versão mais recente quando há carimbo de atualização. Snapshots mantêm a estratégia de armazenamento anterior.

## Validação antes da publicação

1. Copiar a base de testes e usar volume persistente separado.
2. Gravar eventos; interromper o PostgreSQL; gravar novos eventos; reiniciar o bot.
3. Verificar que os arquivos permanecem e a fila não é confirmada antes de gravar.
4. Restaurar a conexão e confirmar que os registros chegam ao banco sem duplicação.
5. Simular fila cheia e confirmar erro 503 no Roblox, sem confirmar armazenamento inexistente.
6. Conferir permissões das tabelas e dos canais de logs. Não publicar dados privados ou credenciais.
