# Gravação do ramal 2010 na central da Infotec

O conector captura chamadas atendidas no canal `SIP/2010-*` do Asterisk 1.8 e entrega o áudio à telefonia da Infotec em homologação. O Zoiper continua registrado diretamente na central. O conector usa `Dial` e `Bridge` do AMI local, com permissão de leitura de eventos de chamada. Ao encontrar um MixMonitor no próprio canal, importa apenas um arquivo `call-<UniqueID>.wav` do diretório de gravações da central. Se não houver MixMonitor nesse canal, inicia um com a opção `b`, que grava enquanto o canal está em ponte. O encaminhamento começa depois que o canal encerra e o WAV estabiliza.

## Instalação

- Na central, instale `common.py`, `monitor.py` e `forward.py` como root em `/var/lib/inpulse-g33-central`. Crie `pending/`, `audio/` e `quarantine/` nesse diretório. Use permissões privadas nos diretórios e na configuração em `/etc/inpulse-g33-central`.
- Adicione a conta `inpulse-g33-2010` em um include específico do `manager.conf`, com acesso somente de `127.0.0.1`, `read=call` e `write=none`. Filtre os eventos pelos campos `Channel`, `Destination`, `Channel1` e `Channel2` do ramal. Grave a mesma credencial em `ami.key`. Aplique com `manager reload`.
- No host de homologação, instale `receive.py` em `/home/inpulse/g33-central-2010`. Autorize a chave pública da central na conta `inpulse`, com `restrict`, origem da central e comando forçado executando o receptor. Instale a chave privada `export.key` e o `known_hosts` com a chave verificada do host em `/etc/inpulse-g33-central` na central.
- O receptor roda em Python 3, usa FFmpeg e lê o perfil privado do coletor no diretório de publicação do gateway. Na central, os serviços rodam em Python 2.7. Após instalar as duas unidades, faça `systemctl daemon-reload` e habilite `inpulse-g33-central-monitor.service` e `inpulse-g33-central-forward.service`.

## Operação

O coletor calcula a diferença entre os relógios da central e de homologação e persiste o horário corrigido antes do primeiro envio. O receptor verifica o checksum do WAV e converte para MP3. O envio aguarda o HTTP 204 do CRM e um recibo SSH com o checksum antes de remover o WAV dedicado. O arquivo original de uma gravação existente segue no diretório da central. Em falhas transitórias, o arquivo fica na fila. Em rejeições de formato, a entrada passa para `quarantine/` com o WAV preservado.

Confira o journal das duas unidades e a sessão local com `manager show connected`. Os registros do conector identificam a captura pelo nome da entrada da fila. Para pausar novas capturas, desabilite a unidade do monitor. Para retirar o conector, conclua ou preserve as entradas pendentes, desabilite a unidade de envio, remova o include específico do AMI e aplique `manager reload`. Revogue apenas a chave dedicada no host de homologação.

`python3 -B test_monitor.py` em Linux valida a seleção do ramal, o início em ponte, a reutilização do arquivo e a exclusão de outros canais. A validação de uma chamada real deve conferir o áudio das duas pontas e seu vínculo na Monitoria de Telefonia.
