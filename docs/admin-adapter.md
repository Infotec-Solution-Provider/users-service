# Autorização e configurações da central Infotec

`GET /api/admin/authorization` exige o Bearer normal, verifica o JWT e consulta `operadores` do CRM infotec com projeção CODIGO/NOME/NIVEL/ATIVO. Somente o operador atual ATIVO=SIM e NIVEL=ADMIN recebe `{actor:{instance,userId,role,name}}`. Claims ADMIN antigos não bastam. A conexão é a resolvida por instances-service para infotec; nenhum parâmetro de query escolhe outro ator/tenant. A resposta é no-store/private.

`POST /api/internal/admin` usa Ed25519 audience `users`, ambiente explícito, hash do body e contexto administrativo curto. Configuração obrigatória: `ADMIN_ENVIRONMENT`, `ADMIN_CONTROL_PUBLIC_KEYS`, `ADMIN_REVISION_KEY` de 32+ caracteres. Bloquear essa rota no ingresso externo. `authorizeActor` revalida ao vivo o operador Infotec do envelope para renovar a sessão independente da central. Adapters não precisam de callbacks JWT para operações de negócio.

Fontes `crm`, `sip-global`, `sip-user`, `webrtc` encaminham o envelope original para instances-service, onde ficam a transação real do banco remoto e o recibo. O instances-service valida novamente assinatura/ambiente/audience, permite somente essas fontes e comandos enumerados e constrói SQL a partir de definições confiáveis/schema do tenant. Não encaminha SQL do caller. A configuração gateway WebRTC também é validada contra as redes e disponibilidade do gateway deste users-service antes da delegação.

Segredos são somente escrita, inclusive senhas SIP/AMI e JSON ICE/config SIP potencialmente secreto. Omissão preserva o valor. `sip-global` retorna aplicação pendente: a fonte `ami` do customers-service reaplica sua própria conexão e usa sua própria revisão. Configurações SIP e WebRTC são lidas nas próximas consultas de seus consumidores; uma chamada já estabelecida não é renegociada pela tela.

Aplicar a migration de recibos no banco CRM pelo procedimento documentado no instances-service. Sem tabela transacional de recibo, não há gravação auditada. A rota HTTP não cria tabelas. O arquivo de migration neste serviço é a mesma definição de quatro colunas usada pelo executor.

Validação local: `npx tsc --noEmit` e `npx vitest run`. Os testes de autorização verificam JWT obrigatório, tenant Infotec, rebaixamento/inativação/exclusão atuais e projeção sem credenciais. Os testes SQL reais dos adapters delegados ficam no instances-service, usando MySQL local descartável explicitamente configurado.
