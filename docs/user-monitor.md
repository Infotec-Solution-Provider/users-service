# Monitoria de Usuários

O painel usa presença observada no navegador pelo serviço de usuários. O navegador envia um sinal a cada 30 segundos da sessão autenticada, com um UUID próprio por aba. Uma aba pode ficar até 90 segundos sem sinal antes de sair da presença. O modo de impersonação fica fora da coleta.

## Ativação

Aplique `migrations/20261208_001_user_monitor_tabs.sql` em cada CRM do piloto com a conexão autorizada desse ambiente. A migração é aditiva e idempotente. O serviço não cria a tabela pela API.

| Configuração no Users | Valor esperado |
| --- | --- |
| `USER_MONITOR_ENABLED` | `true` para ativar |
| `USER_MONITOR_TENANTS` | Slugs canônicos e explícitos, separados por vírgula |
| `USER_MONITOR_STORAGE_NAMESPACE` | Identificador exclusivo do ambiente, como `homolog` ou `production` |

A chave de armazenamento inclui ambiente, empresa, sessão de autenticação e aba. Use namespaces distintos mesmo quando os ambientes dividirem o mesmo CRM. Antes de ativar o frontend, confira o acesso do Users ao Instances e às tabelas `operadores`, `w_setores`, `user_monitor_tabs` e, onde aplicável, `auth_refresh_sessions`. O diretório também pode exigir a coluna `operadores.DESATIVAR_EXIBICAO_WHATS`.

## Acesso e endpoints

Todas as rotas exigem o JWT no cabeçalho `Authorization`. O cabeçalho opcional `x-crm-instance` serve apenas para detectar divergência. Leia o escopo atualizado a cada requisição em serviços consumidores. A sessão tem de portar o perfil `ADMIN` e o usuário precisa continuar ativo como `ADMIN` no CRM para consultar o painel. Na Nunes, o setor 3 tem escopo de empresa e os demais administradores ficam no setor atual do cadastro. Os operadores ocultos no diretório, os inativos e os externos ficam fora da lista.

| Rota com prefixo `/api` | Contrato |
| --- | --- |
| `GET /monitor/users/scope` | `data.scope` vale `tenant` ou `sector`. `data.sectorId` acompanha o recorte. `data.users` traz apenas `id`, `name`, `sectorId` e `sectorName`. |
| `GET /monitor/users/presence` | `data.users` lista os IDs do escopo com `status`, `loginAt`, `lastSeenAt` e `logoutAt`. A resposta inclui `coverage` e `observedAt`. |
| `POST /monitor/users/presence` | O usuário envia `{ "tabId": "<uuid>" }` para registrar ou renovar a própria observação. Responde 204. |
| `DELETE /monitor/users/presence` | O mesmo corpo encerra a aba explicitamente. Responde 204. Use um novo UUID ao iniciar uma aba ou uma nova observação depois de encerrar. |

Os horários são UTC em ISO 8601. `connected` indica pelo menos uma aba recente. Em `closed`, `logoutAt` só vem quando existe encerramento explícito observado. Uma sessão revogada aparece encerrada quando a renovação de sessão está habilitada. O horário do login só é preenchido quando vem da sessão assinada de autenticação. Sessões antigas sem esse dado mantêm o valor vazio.

`unknown` indica ausência de observação para um operador do escopo. `unavailable` indica falha da fonte de presença após autorizar a consulta. Se o serviço não consegue confirmar a autorização vigente, a API responde 503 sem dados. A presença é observação do aplicativo no navegador e fica independente da atividade de atendimento.

## Retenção e reversão

A API consulta os últimos sete dias de observação. Se houver tráfego, cada ambiente remove periodicamente lotes de até 2.000 observações antigas por empresa. Ao desativar a coleta por um período longo, inclua `user_monitor_tabs` na limpeza prevista para o piloto com o namespace e o tenant explícitos. Desligar o flag interrompe o uso da API. As rotas e os consumidores de `online-sessions` continuam com a configuração existente.

## Tempo logado nos indicadores pessoais

O modal de telefonia consulta `GET /api/crm/session-presence` para obter `data.crmDay` e `data.seconds` da própria sessão. O total soma a presença observada do operador no dia civil do CRM e conta períodos simultâneos em várias abas uma vez. A janela de 90 segundos separa intervalos de presença. A contagem termina no último sinal confirmado.

`POST /api/crm/session-presence` recebe o mesmo `tabId` usado pelo navegador para registrar os sinais. `DELETE /api/crm/session-presence` encerra explicitamente aquela aba. O usuário autenticado fornece a empresa, o operador e a sessão. A coleta exclui acessos por impersonação e funciona em empresas com a Monitoria administrativa desativada.

Aplique `migrations/20261228_001_crm_session_presence.sql` nos bancos autorizados. Configure `CRM_SESSION_PRESENCE_STORAGE_NAMESPACE` com um identificador exclusivo do ambiente ou reutilize `USER_MONITOR_STORAGE_NAMESPACE` como fallback. Esse valor separa os dados quando dois ambientes compartilham um banco. A cobertura começa quando a coleta entra em funcionamento e os intervalos têm retenção de sete dias.
