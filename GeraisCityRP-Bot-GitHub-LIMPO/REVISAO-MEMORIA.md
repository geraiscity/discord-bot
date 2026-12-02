# Revisão de alocação e concorrência
Escopo: código do bot publicado em 1adcf9d. Revisão estática dos pontos de maior pressão de RAM; não representa perfil de memória em produção.
- Mensagens: cache persistente de MessageManager desativado. Não reduzir cache de cargos/canais/membros usado pelo Shield para correlacionar alterações.
- Tickets: histórico paginado sem reter objetos Message de páginas anteriores; até 5.000 mensagens e 7 MiB de texto. Se exceder limite, falhar preservando canal. Até duas exportações, oito aberturas e doze mutações concorrentes; sem fila ilimitada.
- Mídia: uma publicação pesada simultânea, limites existentes de arquivo e total preservados, cancela resposta excedente/erro.
- Shield: um escritor de estado por vez, sinaliza mudança pendente em vez de encadear tarefas indefinidamente; apenas um timer de recuperação de raid. Ícone restaurado limitado a 2 MiB.
- Auditoria: no máximo 12 entregas administrativas, 8 alertas comuns e 4 urgentes em paralelo; registros passam pela persistência antes de tentar envio. Em saturação, envio ao Discord pode ser recusado, com contadores em /health e aviso no console; não há reenvio automático desses avisos. Fila de persistência pode recusar registros quando cheia, como antes. Não desativa detecção nem os mecanismos de defesa.
- Banco: até 50 registros por rodada, em grupos de 10, sem alterar esquema/limites duráveis.
- Backups: evita decodificar histórico antigo quando cópia mais recente válida já está disponível. Mantém rotação e arquivos.
- Roblox: histórico em RAM conserva metadados dos últimos eventos, sem dados arbitrários de payload; persistência e entrega continuam com payload original. Não altera integração Lua.
- OAuth2: até 8 callbacks em paralelo, respostas recusadas canceladas, token revogado dentro da operação. Compartilha leitura inicial da configuração.
- Medir RSS, heapUsed e memória externa sob carga real no host antes e depois; testes automatizados verificam limites e comportamento, não comprovam porcentagem de redução de RAM. Confirmar logs, tickets e proteção em ambiente de teste. Não aplicar limite artificial de heap sem conhecer RAM do host.

## Diagnóstico e carga
- /painel-admin → Desempenho: exclusivo do proprietário, atualização da tela por botão; amostra do processo a cada 15 segundos, sem histórico ilimitado.
- RSS, heap, memória externa, CPU do processo (100% = um núcleo), ocupação do event loop e latência do Gateway são métricas distintas. Não representam RAM total, cota do host ou utilização total de CPU do servidor.
- PostgreSQL: pool de até 5 conexões, até 4 operações diretas simultâneas e uma operação de recuperação. Sob saturação, consultas diretas podem falhar e usar fallback quando previsto. Não se alterou o limite da fila durável.
- HTTP: até 128 conexões simultâneas; timeout de recebimento de requisição de 30 segundos, cabeçalhos de 10 segundos e keep-alive de 5 segundos. Esses limites não são timeout de execução do handler.
- Verificação pelo botão: até 8 verificações em andamento, sem fila de espera; OAuth2 já tinha seu limite separado.
- Teste sintético de 10.000 tentativas em 50 rajadas com oito vagas, inclui erros de processamento e liberação das vagas. Não simula a API real do Discord.
- Após implantação, conferir no host RSS/CPU e logs sob tráfego normal e em servidor de teste. Validar fila e conexões, canal privado, autorizações, verificação e somente então confirmar proteção automática. Nenhuma aprovação é dada automaticamente por este código.
