# Piloto de gravação no gateway SIP

O Kamailio encaminha a sinalização SIP de um ramal piloto entre dois peers fixos em rede privada. O RTPEngine ancora o RTP nos dois sentidos. O gravador do RTPEngine começa na resposta final de sucesso ao INVITE inicial e envia o MP3 misturado ao customers-service ao encerrar a chamada. O navegador usa o player já existente.

## Preparação

- Ubuntu 24.04 x86-64 com os pacotes Kamailio 5.7, `rtpengine-daemon` e `rtpengine-recording-daemon` 11.5. A captura `proc` exige o módulo `xt_RTPENGINE` compatível com o kernel do host e uma tabela livre. Confirme o funcionamento do módulo e da tabela 23 antes de ativar a rota SIP. O parâmetro `no-fallback` evita colocar o piloto no ar sem a interface de gravação.
- Substitua os endereços de exemplo em `peers.cfg` e `rtpengine.conf` pelos endereços privados aprovados para o teste. Configure os dois peers para enviar ao gateway as chamadas do ramal piloto. Esta configuração atende peers SIP fixos com INVITE inicial contendo SDP. A inscrição de ramais continua com o registrador usado pelo peer. Restrinja as interfaces do SIP e do RTP aos endereços autorizados no firewall. O controle NG fica em loopback na porta 7225.
- Crie o spool e o destino de áudio privados. A conta do RTPEngine precisa escrever no spool e o gravador precisa ler o spool e escrever no destino. Mantenha a configuração com a URL autenticada acessível apenas às contas de administração e do gravador. Reserve espaço para arquivos que excedam as tentativas de entrega do daemon. Durante a implantação, mantenha as duas rotas SIP disponíveis para poder devolver o piloto à rota anterior.
- No banco CRM do tenant piloto, aplique `customers-service/docs/sql/20261125-telephony-gateway-recordings.sql`. No backend, configure `TELEPHONY_RECORDING_INSTANCE`, `TELEPHONY_RECORDING_DIRECTORY`, `TELEPHONY_RECORDING_START_AT` em UTC, `TELEPHONY_RECORDING_GATEWAY_EXTENSION` com o ramal piloto e `TELEPHONY_RECORDING_GATEWAY_KEY` com uma chave de 64 dígitos hexadecimais minúsculos, gerada para este ambiente. Esse par instância/ramal limita o recebimento ao piloto.
- Em `recorder.conf`, configure `notify-uri` apontando diretamente para um endpoint **privado HTTPS** de `POST /api/internal/telephony/recordings`, com usuário Basic `recorder` e a chave. Encaminhe o cabeçalho Authorization e os cabeçalhos X-Recording do daemon. O caminho deve aceitar multipart de até 16 MiB de áudio mais 8 KiB de envelope e responder diretamente, sem redirecionamentos. O proxy público do frontend continua bloqueando caminhos internos.

## Inicialização e verificação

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

O teste usa loopback para os dois peers. Verifica o bloqueio de outro ramal, a entrega de mídia nas duas direções em chamadas de entrada e saída e o conteúdo do PCAP finalizado após o BYE. Usa o modo PCAP em espaço de usuário para rodar no Docker sem o módulo do kernel. O piloto no host Linux deve validar também o daemon `proc`, a conversão em MP3 e a notificação HTTPS.
