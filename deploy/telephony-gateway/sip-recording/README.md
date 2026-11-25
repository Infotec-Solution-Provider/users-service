# Gravação no gateway SIP

O Kamailio encaminha a sinalização de um ramal entre dois peers fixos em rede privada. O RTPEngine ancora o RTP nos dois sentidos e começa a capturar na resposta final de sucesso ao INVITE inicial. O CRM recebe o arquivo depois de a chamada terminar e usa o player já existente.

## Operação automática em espaço de usuário

Esta opção usa `rtpengine-daemon` 11.5, Kamailio 5.7, Python 3 e FFmpeg no Ubuntu 24.04. Ela usa `table=-1` e gravações PCAP e funciona sem o módulo do kernel. O coletor lê somente os arquivos finalizados pelo RTPEngine, decodifica G.711 PCMU ou PCMA e produz um MP3 estéreo com um canal por ponta. O spool aceita chamadas de até uma hora para conversão. Ligações com codec fora do escopo ou captura inválida são preservadas em quarentena.

1. Prepare o diretório de configuração com `kamailio.cfg`, `peers.cfg`, `rtpengine.conf` e `collector.json`. Use `peers.example.cfg` e os modelos em `userspace/`. Configure o destino SIP e a faixa RTP de cada peer do ramal. Configure os peers para encaminhar a sinalização e a mídia pelo gateway. A inscrição SIP continua no registrador do peer. Limite a rede e o firewall aos dois peers autorizados. Esta configuração opera com endpoints SIP fixos e INVITE inicial contendo SDP.
2. Crie o spool no mesmo sistema de arquivos usado pelo temporário do RTPEngine em `/tmp`. Restrinja o acesso ao usuário do serviço com modo 0700. A configuração padrão do supervisor usa UTC. As redes `peer_media` e `pbx_media` devem identificar separadamente as origens RTP que o gateway observa. Use um volume adequado para a retenção de entregas pendentes.
3. Aplique `customers-service/docs/sql/20261125-telephony-gateway-recordings.sql` no banco CRM do tenant autorizado. Configure `TELEPHONY_RECORDING_DIRECTORY` com o caminho absoluto privado e `TELEPHONY_RECORDING_START_AT` em UTC. Adicione o tenant a `TELEPHONY_RECORDING_GATEWAYS_JSON` com a extensão e uma chave própria de 64 dígitos hexadecimais minúsculos. Por exemplo, a estrutura para a Infotec é `{"infotec":{"extension":"2010","key":"chave-do-ambiente"}}`. O app continua aceitando as variáveis do perfil legado. Cada chave só autoriza o envio para a instância correspondente.
4. Grave a chave em um arquivo privado de modo 0600 e referencie o caminho em `key_file` no coletor. Informe a instância em `tenant`, o ramal em `extension` e o endpoint privado. Use HTTPS para outro host ou HTTP em 127.0.0.1 quando o customers-service estiver no mesmo host. O coletor valida o certificado HTTPS, recusa redirecionamentos e informa o tenant em `x-crm-instance`.
5. Use `userspace/ecosystem.example.cjs` como configuração do PM2. Ajuste `RECORDING_CONFIG_DIRECTORY` e execute os três processos como a mesma conta de serviço. O listener SIP espera o ping do RTPEngine antes de iniciar. O coletor mantém o PCAP, os metadados e o MP3 convertido até receber HTTP 204. Uma falha temporária mantém os arquivos após reinício e retoma a entrega com espera progressiva. O Call-ID e o horário preservam a idempotência no CRM.

Configure o ramal de homologação para passar pelo gateway e teste uma entrada e uma saída. Confirme a reprodução como ADMIN. A associação ao Histórico e à Agenda exige uma tentativa CRM encerrada com correspondência única de SIP Call-ID, ramal e direção. A Monitoria lista as gravações sem correspondência.

Para um cliente SIP como o Zoiper, use o PABX como registrador e configure o gateway como proxy de saída UDP. O cliente precisa alcançar o gateway pela rede privada e usar a origem SIP IP/porta definida em `PEER_IP` e `PEER_PORT`. Acrescente `#!define SIP_REGISTER_CONTACT "IP_PRIVADO_DO_GATEWAY:PORTA"` à configuração do gateway. O Kamailio só encaminha o REGISTER do ramal e do peer configurados. A autenticação SIP continua na central. O Contact registrado na central aponta para o gateway, que devolve ao cliente seu Contact original e o prazo aceito e encaminha as chamadas recebidas e o OPTIONS de qualificação. A conectividade de mídia precisa alcançar as duas redes definidas no coletor.

Para voltar à rota anterior, redirecione os peers e aguarde as chamadas em andamento. Depois, pare primeiro o listener SIP e o RTPEngine, e deixe o coletor concluir as pendências antes de pará-lo. A revogação da chave pode ser feita mantendo o perfil do tenant configurado com a extensão, para permitir a leitura das gravações existentes.

## Operação opcional com o daemon nativo do RTPEngine

- Ubuntu 24.04 x86-64 com os pacotes Kamailio 5.7, `rtpengine-daemon` e `rtpengine-recording-daemon` 11.5. A captura `proc` exige o módulo `xt_RTPENGINE` compatível com o kernel do host e uma tabela livre. Confirme o funcionamento do módulo e da tabela 23 antes de ativar a rota SIP. O parâmetro `no-fallback` evita colocar o piloto no ar sem a interface de gravação.
- Substitua os endereços de exemplo em `peers.cfg` e `rtpengine.conf` pelos endereços privados aprovados para o teste. Configure os dois peers para enviar ao gateway as chamadas do ramal piloto. Esta configuração atende peers SIP fixos com INVITE inicial contendo SDP. A inscrição de ramais continua com o registrador usado pelo peer. Restrinja as interfaces do SIP e do RTP aos endereços autorizados no firewall. O controle NG fica em loopback na porta 7225.
- Crie o spool e o destino de áudio privados. A conta do RTPEngine precisa escrever no spool e o gravador precisa ler o spool e escrever no destino. Mantenha a configuração com a URL autenticada acessível apenas às contas de administração e do gravador. Reserve espaço para arquivos que excedam as tentativas de entrega do daemon. Durante a implantação, mantenha as duas rotas SIP disponíveis para poder devolver o piloto à rota anterior.
- No banco CRM do tenant piloto, aplique `customers-service/docs/sql/20261125-telephony-gateway-recordings.sql`. No backend, configure `TELEPHONY_RECORDING_INSTANCE`, `TELEPHONY_RECORDING_DIRECTORY`, `TELEPHONY_RECORDING_START_AT` em UTC, `TELEPHONY_RECORDING_GATEWAY_EXTENSION` com o ramal piloto e `TELEPHONY_RECORDING_GATEWAY_KEY` com uma chave de 64 dígitos hexadecimais minúsculos, gerada para este ambiente. Esse par instância/ramal limita o recebimento ao piloto.
- Em `recorder.conf`, configure `notify-uri` apontando diretamente para um endpoint **privado HTTPS** de `POST /api/internal/telephony/recordings`, com usuário Basic `recorder` e a chave. Encaminhe o cabeçalho Authorization e os cabeçalhos X-Recording do daemon. O caminho deve aceitar multipart de até 16 MiB de áudio mais 8 KiB de envelope e responder diretamente, sem redirecionamentos. O proxy público do frontend continua bloqueando caminhos internos.

### Inicialização e verificação

Copie `kamailio.cfg` com `peers.cfg` no mesmo diretório. Use o diretório como WorkingDirectory do Kamailio. Copie os modelos dos dois daemons para arquivos de configuração dedicados e mantenha as unidades já existentes do gateway WebSocket em suas configurações atuais. Configure o supervisor do host para iniciar os processos dedicados nesta ordem:

1. `/usr/bin/rtpengine --foreground --log-stderr --config-file /etc/inpulse-sip-recording/rtpengine.conf`. Confirme o ping NG em loopback e a existência de `/proc/rtpengine/23`.
2. `/usr/bin/rtpengine-recording --foreground --log-stderr --config-file /etc/inpulse-sip-recording/recorder.conf`.
3. `/usr/sbin/kamailio -c -f /etc/inpulse-sip-recording/kamailio.cfg`, seguido de `/usr/sbin/kamailio -DD -E -f /etc/inpulse-sip-recording/kamailio.cfg`.

Faça uma chamada de entrada e uma de saída pelo ramal SIP do piloto. Confirme o áudio das duas pontas e a resposta 204 do customers-service. Consulte a gravação autenticado como ADMIN. Histórico e Agenda exigem uma tentativa CRM encerrada com correspondência única do SIP Call-ID, extensão e direção. Sem correspondência, a gravação aparece em **Monitoria → Telefonia → Gravações sem ficha vinculada**. O reenvio da mesma gravação mantém o arquivo original. O daemon só remove a cópia local após HTTP 2xx.

Para reversão, retorne os dois peers à rota SIP anterior, aguarde o fim das chamadas em andamento e então pare os três processos do piloto. Preserve as gravações e o destino privado. A chave de envio pode ser revogada independentemente do acesso de leitura do ADMIN.

## Teste SIP isolado

No diretório `sip-recording`, execute:

```sh
docker build -f test/Dockerfile -t inpulse-g33-sip-lab .
docker run --rm --network none inpulse-g33-sip-lab
```

O teste usa loopback para os dois peers. Verifica o registro do ramal, o desafio de autenticação, o Contact de retorno, o bloqueio de outro ramal, o OPTIONS de qualificação e as duas direções de RTP em entrada e saída. Também valida a finalização do PCAP após o BYE, a conversão de PCMU e PCMA para MP3 estéreo e a entrega privada em multipart. O receptor devolve HTTP 503 na primeira tentativa. A reinicialização do coletor envia o mesmo áudio e o mesmo identificador sem perder a gravação. Um metadado inválido é preservado em quarentena.
