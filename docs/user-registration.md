# Cadastro de usuários CRM

Rotas ADMIN derivam tenant e ator da sessão: `/api/crm/user-registration/schema`, `GET /:id`, `POST` e `PATCH /:id`. Respostas `data: {record, version, fields}` usam labels em português e opções do schema real, incluindo disponibilidade de EXTERNO. `record` nunca contém SENHA; senha é somente escrita.

POST exige NOME, LOGIN, SENHA e NIVEL. O código manual do legado é alocado em um único INSERT SELECT com PK; não há consulta MAX separada, retry automático ou reutilização de uma resposta incerta. Releitura usa LOGIN único. Defaults de data zero nullable são enviados como NULL e CODIGO_ERP vazio como NULL, sem alterar SQL mode. Concorrência com escritores legados pode produzir conflito/UNKNOWN; o cliente precisa conferir antes de nova tentativa.

PATCH recebe `{changes, version}`. A versão é HMAC opaco do snapshot completo, incluindo a senha oculta, vinculado ao tenant e a uma chave aleatória do processo. Reinício invalida versões abertas e exige releitura. O serviço relê o snapshot, compara a versão e usa CAS completo/null-safe/binário convertido a UTF8, preservando comparação exata mesmo com coluna Latin1. Senha vazia não significa manter: a UI deve omitir SENHA ao editar se não desejar alterá-la.

Expediente e grupos usam comandos próprios dos catálogos. Senha, perfil e ativo revogam sessões de refresh após alteração; falha dessa confirmação retorna UNKNOWN e exige releitura. SIP mantém suas rotas próprias. As listagens e detalhes genéricos de usuários também removem campos de segredo da resposta. POST legado retorna o registro criado em vez de undefined. Metas permanecem sem alteração.

O formulário ainda usa metadados por empresa. Nome de exibição, número de WhatsApp, código de telefonia, identificadores OMNI e WeON, codecs do Delphi, dias para ligar ao representante e limite individual aparecem quando a coluna correspondente está disponível. O código de telefonia conserva os zeros à esquerda. A validação do e-mail de contato é aplicada a valores novos e alterados. Os formulários antigos podem enviar WhatsApp vazio ao criar usuários em empresas sem a coluna.

`GET /api/crm/user-registration/:id/filters` retorna `{ddd, states, available, version}` para o operador salvo. `PATCH` recebe `{changes:{ddd?,states?},version}` e altera apenas as listas informadas, na mesma transação. Uma lista indisponível aparece em `available` como falsa, inclusive quando a coluna do identificador não comporta o código do operador. As listas de DDD e UF têm contratos próprios na seleção da fila e na redistribuição.

`GET /api/users?includeHidden=true` permite localizar operadores ocultos no cadastro administrativo. Os seletores continuam a usar a listagem comum. Os endpoints administrativos do SIP por usuário retornam `hasPassword` e `hasConfiguration` para indicar os segredos definidos. O `PUT` altera os campos enviados. Credenciais omitidas, vazias ou nulas são preservadas, inclusive quando um formulário antigo envia um valor vazio.

## Permissões e validade na web

Antes da atualização dos serviços, aplicar `instances-service/docs/sql/20261222-operator-access.sql` no CRM de cada empresa. Conferir a base selecionada, a estrutura de `operadores` e a janela para o ALTER TABLE no MySQL 5.5. A migração é aditiva e pode ser repetida. Verificar as duas colunas novas, a chave primária de `crm_operator_validity` e a preservação das datas antigas. Uma reversão deve preservar as colunas e o histórico. Voltar a um servidor sem as verificações de acesso retira a proteção web.

Quando não definidos, `CADASTRO` e `EDITA_CONTATOS` assumem TOTAL e SIM. `EXCLUI_CONTATOS` e `ALTERA_SENHA` assumem NAO. O serviço de clientes confere os direitos da pessoa autenticada a cada alteração. As permissões individuais continuam sujeitas ao perfil e à tela. A conta precisa de um setor de atendimento para abrir uma sessão.

`GET /api/crm/user-registration/:id/access` devolve data, situação e versão. O administrador da mesma empresa envia `PUT` com `{action, date, version}`. Use `confirm` com a data antiga, `set` para definir ou renovar e `clear` com data nula para retirar. Recarregar após conflito 409 ou confirmação incerta 503. Nenhuma gravação geral da ficha ativa uma data antiga. Antes da primeira decisão, `EXPIRA_EM` válida aparece pendente e uma data vazia ou zerada indica ausência de prazo.

Cada decisão acrescenta uma revisão com autor, instante UTC e datas em `crm_operator_validity`. A última revisão define a validade web. O prazo inclui o dia inteiro em America/Sao_Paulo. Apenas o perfil ADMIN com login INFOTEC, sem distinguir maiúsculas, é isento. As demais regras de autenticação e a situação ativa continuam valendo. O vencimento não executa a baixa do operador. A renovação após o bloqueio exige nova entrada.

`GET /api/auth/access` informa `canChangePassword` e `expiresAt` (milissegundos ou nulo). `POST /api/auth/change-password` recebe `currentPassword`, `newPassword` e `confirmPassword`. A identidade vem da sessão. A troca é vedada em representação e encerra sessões anteriores. A redefinição administrativa é para terceiros. O marcador de revogação `CRM_REVOGADO_ATE` é interno.

Conferir `SOCKET_API_URL`, `AI_API_URL` e a mesma configuração de `INTERNAL_SERVICE_TOKEN` nos serviços de usuários, socket e IA. Sem token, os receptores internos só admitem tráfego local direto. O aviso leva apenas a empresa e o identificador do operador. Cada serviço revalida a sessão na origem. A interface e o socket programam o encerramento no prazo conhecido.
