# NV-CAT — Site companheiro (assistir gravações + ativar o site local)

Site estático (HTML/CSS/JS puro, sem build e sem servidor) que acompanha o
aplicativo **NV-CAT Local NVR**. Ele mostra gravações e pode pedir para o
aparelho ligar o servidor local sob demanda: nada é gravado, apagado ou
configurado pelo site.

**O servidor local do aparelho fica DESLIGADO por padrão** (decisão do
Christian, 14/12/2026). Ele só liga quando o usuário, já logado com o Google
neste site, toca em **"Ativar site local"** — o pedido vai pelo Google Drive
do próprio usuário (arquivo `request-local.json`, ver contrato abaixo), o
aplicativo liga o servidor ao verificar o pedido e confirma pelo
`presence.json`. Sem uso, o servidor **desliga sozinho após 30 minutos**.

São dois modos, separados de propósito:

Depois do login com o Google, o site mostra **duas opções** (decisão do
Christian, 14/12/2026) e o usuário escolhe; dá para voltar em
"Trocar armazenamento" e mudar de modo quando quiser:

| Opção depois do login | O que mostra | Como entra |
| --- | --- | --- |
| **Uso armazenamento Local** | Ativação do site local do aparelho (gravações guardadas no aparelho, nunca a nuvem) | Botão "Ativar site local" → esperar a confirmação → "Abrir site local", depois a senha configurada no app, na mesma Wi-Fi de casa |
| **Uso armazenamento em Nuvem (Google Drive)** | Gravações enviadas para o Google Drive do usuário, com a timeline da nuvem | Login com a mesma conta Google do aplicativo |

O site só funciona junto com o aplicativo: sem o NV-CAT ter enviado nada para
o Drive daquela conta, o login entra e não encontra gravação nenhuma — por
construção, não por trava artificial. O vídeo nunca passa pelo servidor de
hospedagem: ele vem direto do Drive do usuário para o navegador dele.

## Arquivos

- `index.html` — estrutura da página
- `style.css` — visual (claro/escuro, responsivo)
- `app.js` — login Google, leitura do Drive, pedido de ativação do servidor
  local, timeline e reprodução. A configuração fica no topo do arquivo, no
  bloco `CONFIG`.
- `.nojekyll` — faz o GitHub Pages servir os arquivos como estão.

Não há etapa de build: hospede os três arquivos como estão.

## Hospedagem gratuita — GitHub Pages (escolhida)

Decisão do Christian (14/12/2026): o site vai pro **GitHub Pages**. O app é
gratuito, ele não cobra nada e os vídeos ficam no Drive de cada usuário —
nenhum vídeo passa pela hospedagem.

1. Crie um repositório público chamado **`nvcat-site`** na conta
   `thianmatos` (github.com/thianmatos/nvcat-site).
2. Envie para a raiz do repositório: `index.html`, `style.css`, `app.js`
   e `.nojekyll` (este último faz o GitHub servir os arquivos como estão,
   sem processar nada).
3. No repositório: **Settings → Pages → Build and deployment**:
   Source = **Deploy from a branch**, Branch = `main`, pasta `/ (root)`.
4. O site fica em **https://thianmatos.github.io/nvcat-site/**
5. Para atualizar: commit dos arquivos novos no repositório.

Todos os caminhos do site são relativos (`style.css`, `app.js`), então ele
funciona dentro da subpasta `/nvcat-site/` sem ajuste.

Alternativa futura, se um dia precisar: Cloudflare Pages (banda ilimitada,
sem restrição comercial) — os mesmos arquivos servem lá sem mudança.

## Configuração do login Google (obrigatória, uma vez)

O cliente OAuth **Web** já existe no projeto Google Cloud `nv-cat` (o mesmo
projeto do aplicativo Android — é isso que faz o site enxergar, com a
permissão `drive.file`, os arquivos que o app criou). O ID do cliente já está
no bloco `CONFIG` do `app.js`. **O segredo do cliente não é usado** e nunca
deve ser colocado no site.

Falta só autorizar o endereço do site:

1. Abra <https://console.cloud.google.com> e selecione o projeto **nv-cat**.
2. **APIs e serviços → Credenciais** → clique no cliente OAuth do tipo **Web**.
3. Em **Origens JavaScript autorizadas**, adicione a origem exata do site:
   - GitHub Pages: `https://thianmatos.github.io`
   - Para testar no computador: `http://localhost:8000`
4. Salve. Origem é só esquema + domínio + porta, **sem caminho** no final
   (nada de `/nv-cat-site/`). A alteração pode levar alguns minutos para valer.

Observações:

- A única permissão pedida é `drive.file` (arquivos criados pelo próprio
  NV-CAT). Não peça `drive.readonly`: é permissão restrita e exigiria
  verificação paga do Google, sem necessidade.
- Se a tela de consentimento OAuth ainda estiver em modo **Testing**, só as
  contas na lista de testadores conseguem entrar. Para abrir para qualquer
  usuário, publique o consentimento (com só `drive.file`, não há a revisão
  pesada; pode pedir verificação de marca/domínio, gratuita).
- O token de acesso fica só na memória do navegador (não é salvo) e dura
  cerca de 1 hora; ao expirar, o site pede para entrar de novo.

## Testar no computador antes de hospedar

```bash
cd nvcat-site
python3 -m http.server 8000
# abra http://localhost:8000
```

(Lembre de adicionar `http://localhost:8000` nas origens autorizadas, como
acima.) Para ver a interface sem login e sem dados reais, abra
`http://localhost:8000/?demo=1` — dados falsos, claramente avisados na tela,
só para conferir o visual e a timeline. A demonstração começa na tela de escolha Local/Nuvem, com o servidor
local desligado (o padrão); no modo Local, o botão "Ativar site local"
simula o pedido, a espera e a confirmação do aparelho em alguns segundos.

## O contrato com o aplicativo (arquivos JSON no Drive)

O site procura, pelo nome, os arquivos JSON na pasta `NV-CAT` do Drive do
usuário (com `drive.file`, ele só enxerga arquivos criados pelo NV-CAT —
site e app são clientes do **mesmo projeto** Google Cloud, então um enxerga
o que o outro criou). Se houver duplicados, vale o modificado mais
recentemente — portanto quem escreve deve **atualizar o mesmo arquivo**, não
criar um novo a cada vez. São três arquivos:

| Arquivo | Quem escreve | Para quê |
| --- | --- | --- |
| `request-local.json` | **o site** | Pedido para ligar o servidor local sob demanda |
| `presence.json` | o aplicativo | Confirmação/estado do servidor local (endereço, expiração, senha) |
| `index.json` | o aplicativo | Manifesto das gravações na nuvem (timeline) |

### Fluxo da ativação sob demanda (latências)

1. Usuário logado toca em **"Ativar site local"** (o botão aparece sempre que
   o servidor não está confirmado ligado: presença velha, `online: false`,
   expirada ou até sem presença nenhuma — nunca é beco sem saída).
2. O site grava/atualiza `request-local.json` no Drive (detalhes abaixo) e
   mostra *"Ativando servidor local... o aparelho verifica pedidos
   periodicamente, pode levar até ~1 minuto"*, com spinner.
3. O aplicativo verifica pedidos periodicamente enquanto estiver
   aberto/gravando e com o Drive conectado (sugerido: a cada ~30 s; é esse
   intervalo que define a latência percebida, de segundos até ~1 minuto).
4. Ao atender, o app liga o servidor local e atualiza `presence.json` com
   `online: true`, `localUrl`, `expiresAtEpochMs` e o `nonce` do pedido.
   Se faltar a senha, responde `online: false` + `needsPassword: true` +
   `nonce`, e o site instrui a configurar a senha nos **Ajustes** do app.
5. Enquanto espera, o site relê `presence.json` a cada **~10 s**, por até
   **~3 minutos**. Confirma quando a presença está fresca, `online: true` e
   responde ao pedido (nonce igual **ou** `updatedAtEpochMs` posterior ao
   `requestedAtEpochMs`) — aí mostra o botão clicável **"Abrir site local"**
   com o horário de expiração.
6. Se passar ~3 minutos sem confirmação, o site mostra o estado de timeout
   com a explicação honesta (app precisa estar aberto/gravando, Drive
   conectado na mesma conta, senha configurada) e botão **"Tentar de novo"**
   (novo pedido, novo nonce). O pedido antigo continua valendo: se o
   servidor ligar depois, o botão de abrir aparece na próxima atualização.
7. O servidor local **desliga sozinho após 30 minutos sem uso**
   (`expiresAtEpochMs` renovado a cada uso); ao desligar, o app atualiza a
   presença com `online: false`, se puder. Expirado ou desligado, o site
   volta a mostrar "Ativar site local".

### `request-local.json` — o pedido (o SITE escreve)

```json
{
  "requestedAtEpochMs": 1765720000000,
  "nonce": "3f9c1b2e-....-............"
}
```

- `requestedAtEpochMs`: relógio do navegador em epoch ms, no toque do botão.
- `nonce`: identificador único do pedido (UUID). Não é senha nem segredo —
  serve para o app não atender o mesmo pedido duas vezes e para o site
  reconhecer a confirmação daquele pedido.
- Como o site grava (permissão `drive.file`): procura `request-local.json`
  pelo nome; se existir, **atualiza o mesmo arquivo** (`PATCH` com
  `uploadType=media`); se não existir, cria na pasta `NV-CAT` se ela for
  encontrável, senão na raiz do Drive. **O app deve procurar o pedido pelo
  nome**, sem presumir a pasta.
- O que o app faz ao verificar: ignora pedido já atendido (mesmo `nonce` —
  guardar o último atendido) e pedido velho demais (sugerido: ignorar
  `requestedAtEpochMs` com mais de ~5 minutos, para um pedido esquecido não
  ligar o servidor horas depois, quando o app reabrir). Pedido novo e
  válido: se a senha do site local não estiver configurada, **não liga** e
  responde `needsPassword: true` na presença; senão liga o servidor,
  agenda o desligamento por inatividade (30 min) e confirma na presença.

### `presence.json` — o aparelho confirmando o servidor local

O app atualiza ao ligar o servidor, ao renovar a expiração por uso, ao
desligar (expiração ou manualmente, com `"online": false`) e ao responder
um pedido sem senha. Como o servidor fica desligado por padrão, presença
velha é o estado normal — o site trata como "site local desligado" e oferece
o botão de ativar. O site considera o servidor **pronto** se a presença
tiver menos de 10 minutos (ajustável em `CONFIG.PRESENCA_FRESCA_MS`),
`online: true`, `localUrl` válido, sem `needsPassword` e sem ter expirado;
com a página aberta, relê o arquivo a cada minuto (e a cada ~10 s durante
uma ativação).

```json
{
  "localUrl": "http://192.168.0.10:8080",
  "online": true,
  "updatedAtEpochMs": 1765720000000,
  "expiresAtEpochMs": 1765721800000,
  "needsPassword": false,
  "nonce": "3f9c1b2e-....-............",
  "timezone": "America/Belem",
  "channels": [{ "canal": 1, "nome": "Frente" }, { "canal": 2, "nome": "Quintal" }],
  "aparelho": "Galaxy A06",
  "appVersion": "0.54"
}
```

- `online`: **servidor local ligado** (`true`) ou desligado (`false`) — não
  é "app vivo". (O site também aceita `localServerOnline`/`serverOnline`
  como sinônimo, se o app preferir separar os conceitos.)
- `localUrl`: endereço do site local servido pelo app na rede de casa. O
  botão "Abrir site local" só aparece clicável com o servidor confirmado
  ligado; a página local pede a senha configurada no app (o login local é
  do aparelho, não deste site). Só abre na mesma Wi-Fi — isso é avisado na
  tela.
- `updatedAtEpochMs`: relógio do aparelho em epoch ms, da última atualização
  da presença. É o que o site compara com o `requestedAtEpochMs` quando não
  há `nonce` na resposta.
- `expiresAtEpochMs` (opcional, recomendado): quando o servidor desliga
  sozinho por inatividade (ligar/uso + 30 min). O site mostra "Fica ativo
  até às HH:MM"; passado esse horário, trata como desligado mesmo que o
  resto da presença pareça fresco.
- `needsPassword` (opcional): `true` quando falta configurar a senha do
  site local nos Ajustes do app. O site mostra a instrução de configurar a
  senha e mantém o botão de ativar para depois disso.
- `nonce` (opcional, recomendado): eco do `nonce` do `request-local.json`
  atendido (ou recusado por falta de senha). É a confirmação mais confiável,
  imune a diferença de relógio entre navegador e aparelho.

### `index.json` — manifesto das gravações na nuvem

Atualizar conforme os segmentos sobem (e remover do manifesto o que o teto
de GB apagar do Drive, na mesma operação). É ele que permite desenhar a
timeline sem erro de data/hora: horários em epoch ms (UTC), convertidos pelo
site para o fuso do aparelho que gravou.

```json
{
  "fuso": "America/Belem",
  "aparelho": "Galaxy A06",
  "canais": [{ "canal": 1, "nome": "Frente" }],
  "segmentos": [
    {
      "canal": 1,
      "inicioEpochMs": 1765720000000,
      "fimEpochMs": 1765720060000,
      "duracaoMs": 60000,
      "fileId": "<id do arquivo .mp4 no Drive>",
      "bytes": 4160661,
      "codec": "h265"
    }
  ]
}
```

- `fimEpochMs`/`duracaoMs` devem ser os **reais** (segmento parcial de 33 s
  não vira 60 s na timeline).
- `codec`: `"h265"` ou `"h264"` (o site usa para avisar sobre compatibilidade
  do navegador, veja abaixo).
- O site baixa cada segmento pelo `fileId` (`files.get?alt=media`) e toca
  via Blob URL, avançando sozinho para o próximo; o próximo segmento é
  pré-buscado para a troca ser rápida.

## Timeline e reprodução

Espelha a timeline do aplicativo: seletor de canal, dia com faixas azuis de
gravação e buracos, zoom **24h / 6h / 1h / 10min**, barra puxadora relativa
(puxe e solte, puxe de novo; tocar na barra não teleporta), playhead,
velocidades **0,5x / 1x / 2x / 4x**, relógio no fuso do aparelho que gravou,
toque na timeline para ir ao horário (horário sem gravação pula para o
próximo segmento), arraste para mover a janela, toque no vídeo para
pausar/continuar e botão para baixar o segmento atual.

## Limitação conhecida: H.265 no navegador

As câmeras principais gravam em **H.265/HEVC**, que nem todo navegador toca:

- **Safari** (iPhone/iPad/Mac): toca.
- **Chrome/Edge no Windows**: só com placa de vídeo com decodificador HEVC.
- **Chrome Android**: depende do aparelho; a maioria dos recentes toca.
- **Firefox**: versões recentes, também só com hardware compatível.
- **H.264** (câmera antiga): toca em qualquer navegador.

O site detecta o suporte (`canPlayType` hvc1/hev1 + MediaSource) e, quando o
navegador não declara suporte, mostra um aviso honesto — a timeline continua
funcionando e dá para **baixar o segmento** ou assistir no aplicativo.
Solução futura possível, no app: gerar cópia H.264 sob demanda para assistir
no site (transcodificação no aparelho), sem mudar este site.

## Privacidade e segurança

- Sem servidor próprio: hospedagem só entrega os três arquivos estáticos.
- O site pede apenas `drive.file`: só enxerga arquivos que o NV-CAT criou no
  Drive daquele usuário. Não lê o resto do Drive.
- Nenhum segredo no código (o ID do cliente OAuth Web é público por natureza;
  o segredo não é usado neste fluxo).
- O `presence.json` contém o endereço local do aparelho, mas ele fica no
  Drive do próprio usuário, visível só para quem entra com a conta dele.
- O `request-local.json` contém só um horário e um nonce aleatório, no Drive
  do próprio usuário. O pedido apenas liga o servidor local: ele não é
  autenticação, não dispensa a senha e não expõe nada fora da rede de casa.
  Quem tem a conta Google do usuário já tem acesso às gravações da nuvem;
  o pedido não amplia esse acesso.
- O site local continua protegido pela senha configurada no aplicativo; este
  site apenas pede a ativação e linka para ele. Sem senha configurada, o
  aplicativo não deve ligar o servidor (`needsPassword`).

## Problemas comuns

- **Login falha / erro de origem**: a origem do site não está nas "Origens
  JavaScript autorizadas" do cliente Web (passo acima), ou foi digitada com
  caminho no final. Corrija e espere alguns minutos.
- **Entrou, mas não encontra nada**: conta Google diferente da do app, envio
  para o Drive desligado no app, ou conta fora da lista de testadores com o
  consentimento em modo Testing.
- **Vídeo preto com timeline normal**: H.265 sem suporte neste navegador
  (veja a limitação acima) — baixe o segmento ou troque de navegador/aparelho.
- **Ativação não confirma (timeout de ~3 min)**: o app não está
  aberto/gravando, o Drive do app está desconectado ou em outra conta, o
  aparelho está sem internet, ou a senha do site local não está configurada
  nos Ajustes. Confira isso no aparelho e toque em "Tentar de novo". Lembre
  que a confirmação pode levar até ~1 minuto mesmo com tudo certo, porque o
  aparelho verifica pedidos periodicamente.
- **"Abrir site local" não abre**: o servidor já desligou (30 min sem uso —
  ative de novo), você não está na mesma Wi-Fi da casa, ou o IP do aparelho
  mudou (reserve o IP no roteador para o endereço ficar estável).
