"use strict";
/* ============================================================
   NV-CAT — site companheiro (assistir gravações + ativar o
   servidor local sob demanda; ele fica DESLIGADO por padrão)
   ------------------------------------------------------------
   CONFIGURAÇÃO (edite aqui se precisar)

   CLIENTE OAUTH WEB do projeto Google Cloud "nv-cat" (o mesmo
   projeto do aplicativo Android — é isso que permite ao site
   enxergar, com a permissão drive.file, os arquivos que o app
   criou no Drive do usuário).

   ATENÇÃO — passo manual obrigatório no Google Cloud Console:
   APIs e serviços > Credenciais > cliente OAuth "Web" >
   "Origens JavaScript autorizadas" precisa conter a origem
   EXATA onde este site for hospedado, por exemplo:
       https://nv-cat.pages.dev
       https://thianmatos.github.io
   e, para testar no computador:
       http://localhost:8000
   (origem = esquema + domínio + porta, SEM caminho no final).
   Sem isso o login do Google falha com erro de origem.

   O segredo do cliente (client secret) NÃO é usado nem deve
   ser colocado aqui: este site é só arquivos estáticos e usa
   o fluxo de token do Google Identity Services no navegador.
   ============================================================ */
const CONFIG = {
  GOOGLE_CLIENT_ID: "355967520448-e5dertemftrcofobdmlfa7bm9iolit8k.apps.googleusercontent.com",
  // Somente drive.file: acesso apenas aos arquivos criados pelo próprio NV-CAT.
  GOOGLE_SCOPE: "https://www.googleapis.com/auth/drive.file",
  // presence.json é considerado "aparelho online" se tiver sido
  // atualizado há menos que este tempo (10 minutos).
  PRESENCA_FRESCA_MS: 10 * 60 * 1000,
  // De quanto em quanto tempo reler o presence.json com a página aberta.
  PRESENCA_REFRESH_MS: 60 * 1000,
  // Ativação sob demanda: depois de gravar o pedido no Drive, o site
  // relê o presence.json neste ritmo, por no máximo este tempo. O
  // aparelho verifica pedidos periodicamente, então a confirmação
  // pode levar até ~1 minuto (o limite de espera é maior, por folga).
  ATIVACAO_POLL_MS: 10 * 1000,
  ATIVACAO_TIMEOUT_MS: 3 * 60 * 1000,
  NOME_PRESENCA: "presence.json",
  NOME_INDICE: "index.json",
  NOME_PEDIDO_LOCAL: "request-local.json",
  NOME_PASTA: "NV-CAT",
};

const DRIVE_API = "https://www.googleapis.com/drive/v3/files";
const DRIVE_UPLOAD_API = "https://www.googleapis.com/upload/drive/v3/files";
const DEMO = new URLSearchParams(location.search).get("demo") === "1";

/* ---------------- Estado ---------------- */
const estado = {
  modo: null,           // null (escolha) | "local" | "nuvem" — depois do login
  token: null,          // access token do Google (salvo no navegador p/ não pedir login toda hora)
  tokenClient: null,
  presenca: null,       // presence.json normalizado ou null
  indice: null,         // index.json normalizado ou null
  fuso: Intl.DateTimeFormat().resolvedOptions().timeZone || "America/Belem",
  canais: [],           // [{canal, nome}]
  segmentos: [],        // todos, ordenados por inicioEpochMs
  canalAtual: null,
  diaAtual: null,       // "AAAA-MM-DD" no fuso do aparelho
  zoomMs: 24 * 3600 * 1000,
  janelaInicio: null,   // epoch ms do início da janela visível da timeline
  playhead: null,       // epoch ms da posição atual
  navegandoLivre: false,
  timelineInicializada: false, // usuario arrastou a timeline: janela nao persegue a agulha
  segmentoAtual: null,
  segmentoNaTela: null, // fileId do segmento que está de fato no <video>
  velocidade: 1,
  carregandoSeq: 0,
  cacheBlobs: new Map(), // fileId -> {url, blob}
  // Pedido de ativação do servidor local:
  // fase: "ocioso" | "enviando" | "aguardando" | "timeout" | "erro"
  ativacao: {
    fase: "ocioso",
    nonce: "",
    requestedAtEpochMs: 0,
    timerPoll: null,
    timerTimeout: null,
    erro: "",
  },
};

/* ---------------- Utilidades de DOM ---------------- */
const $ = (id) => document.getElementById(id);
function mostrar(el, sim) { el.classList.toggle("oculto", !sim); }
function erroBanner(msg) {
  const b = $("banner-erro");
  b.textContent = msg || "";
  mostrar(b, !!msg);
}
function statusPlayback(msg) { $("status-playback").textContent = msg || ""; }

/* ---------------- Tema claro/escuro ---------------- */
(function initTema() {
  const salvo = localStorage.getItem("nvcat-tema");
  const prefereEscuro = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
  document.documentElement.dataset.tema = salvo || (prefereEscuro ? "escuro" : "claro");
  $("btn-tema").addEventListener("click", () => {
    const novo = document.documentElement.dataset.tema === "escuro" ? "claro" : "escuro";
    document.documentElement.dataset.tema = novo;
    localStorage.setItem("nvcat-tema", novo);
    desenharTimeline();
  });
})();

/* ============================================================
   Fuso horário: a timeline mostra a hora DO APARELHO QUE GRAVOU
   (fuso vindo do manifesto), não a do visitante. Os horários
   dos segmentos são epoch ms (UTC), sem ambiguidade.
   ============================================================ */
function partesNoFuso(epochMs, fuso) {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: fuso, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  });
  const p = {};
  for (const parte of fmt.formatToParts(new Date(epochMs))) p[parte.type] = parte.value;
  return p;
}
function deslocamentoFuso(epochMs, fuso) {
  const p = partesNoFuso(epochMs, fuso);
  const comoUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return comoUtc - Math.floor(epochMs / 1000) * 1000;
}
/* Epoch ms da meia-noite de "AAAA-MM-DD" no fuso dado. */
function inicioDoDia(diaStr, fuso) {
  const [a, m, d] = diaStr.split("-").map(Number);
  const chute = Date.UTC(a, m - 1, d);
  let inicio = chute - deslocamentoFuso(chute, fuso);
  inicio = chute - deslocamentoFuso(inicio, fuso);
  return inicio;
}
function diaNoFuso(epochMs, fuso) {
  const p = partesNoFuso(epochMs, fuso);
  return `${p.year}-${p.month}-${p.day}`;
}
function somarDias(diaStr, n) {
  const [a, m, d] = diaStr.split("-").map(Number);
  const dt = new Date(Date.UTC(a, m - 1, d + n));
  const pad = (x) => String(x).padStart(2, "0");
  return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
}
function fmtHora(epochMs, fuso, comSegundos) {
  return new Intl.DateTimeFormat("pt-BR", {
    timeZone: fuso, hour: "2-digit", minute: "2-digit",
    ...(comSegundos ? { second: "2-digit" } : {}), hourCycle: "h23",
  }).format(new Date(epochMs));
}
function fmtDataHora(epochMs, fuso) {
  return new Intl.DateTimeFormat("pt-BR", {
    timeZone: fuso, day: "2-digit", month: "2-digit", year: "numeric",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).format(new Date(epochMs));
}
function fmtDuracaoRelativa(ms) {
  const seg = Math.max(0, Math.round(ms / 1000));
  if (seg < 60) return `há ${seg}s`;
  const min = Math.round(seg / 60);
  if (min < 60) return `há ${min} min`;
  const h = Math.floor(min / 60);
  if (h < 48) return `há ${h}h${min % 60 ? " " + (min % 60) + "min" : ""}`;
  return `há ${Math.round(h / 24)} dias`;
}
function fmtData(epochMs, fuso) {
  return new Intl.DateTimeFormat("pt-BR", {
    timeZone: fuso, day: "2-digit", month: "2-digit", year: "numeric",
  }).format(new Date(epochMs));
}
function fmtBytes(n) {
  if (!n && n !== 0) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1).replace(".", ",")} MB`;
}

/* ============================================================
   Google Identity Services + Drive API
   ============================================================ */

/* Login salvo: o token do Google dura ~1h. Guardamos token+validade no
   navegador; ao reabrir o site, se ainda vale, entra direto. Se venceu,
   tentamos renovar em silencio (prompt "none") — se o navegador bloquear,
   a tela de login aparece sem erro. "Sair" apaga tudo e revoga. */
const CHAVE_SESSAO = "nvcat-sessao";
let renovandoEmSilencio = false;
function salvarSessao(token, expiresInSeg) {
  try {
    localStorage.setItem(CHAVE_SESSAO, JSON.stringify({
      token, expiraEm: Date.now() + (Number(expiresInSeg) || 3600) * 1000,
    }));
  } catch (e) { /* navegador sem storage: segue sem salvar */ }
}
function limparSessao() {
  try { localStorage.removeItem(CHAVE_SESSAO); } catch (e) { /* ignora */ }
}
function sessaoSalvaValida() {
  try {
    const s = JSON.parse(localStorage.getItem(CHAVE_SESSAO) || "null");
    if (s && s.token && s.expiraEm > Date.now() + 60000) return s.token;
  } catch (e) { /* ignora */ }
  return null;
}
function temSessaoSalva() {
  try { return !!localStorage.getItem(CHAVE_SESSAO); } catch (e) { return false; }
}


/* Restauração imediata: se há sessão salva válida, entra direto sem
   esperar o Google carregar e sem mostrar a tela de login. */
if (!DEMO) {
  const _salvo = sessaoSalvaValida();
  if (_salvo && !estado.token) {
    estado.token = _salvo;
    aoEntrar();
  }
}

function initGoogle() {
  if (DEMO) return;
  const tentar = () => {
    if (window.google && google.accounts && google.accounts.oauth2) {
      estado.tokenClient = google.accounts.oauth2.initTokenClient({
        client_id: CONFIG.GOOGLE_CLIENT_ID,
        scope: CONFIG.GOOGLE_SCOPE,
        callback: (resp) => {
          const silencioso = renovandoEmSilencio;
          renovandoEmSilencio = false;
          if (resp && resp.access_token) {
            estado.token = resp.access_token;
            salvarSessao(resp.access_token, resp.expires_in);
            erroBanner("");
            aoEntrar();
          } else if (!silencioso) {
            erroBanner("O login com o Google não foi concluído. Tente de novo.");
          }
        },
        error_callback: (err) => {
          if (renovandoEmSilencio) { renovandoEmSilencio = false; return; }
          console.warn("GIS erro:", err);
          erroBanner(
            "Não foi possível abrir o login do Google. Se você acabou de hospedar o site, " +
            "confira se a origem deste endereço foi adicionada nas \"Origens JavaScript " +
            "autorizadas\" do cliente OAuth Web no Google Cloud Console (veja o README)."
          );
        },
      });
      const salvo = sessaoSalvaValida();
      if (salvo && !estado.token) {
        estado.token = salvo;
        aoEntrar();
      } else if (!estado.token && temSessaoSalva()) {
        renovandoEmSilencio = true;
        try { estado.tokenClient.requestAccessToken({ prompt: "none" }); }
        catch (e) { renovandoEmSilencio = false; }
      }
      return true;
    }
    return false;
  };
  if (!tentar()) {
    let vezes = 0;
    const timer = setInterval(() => {
      if (tentar() || ++vezes > 50) {
        clearInterval(timer);
        if (!estado.tokenClient) {
          erroBanner("Não foi possível carregar o login do Google (sem internet ou bloqueador de scripts?). Recarregue a página.");
        }
      }
    }, 200);
  }
}

$("btn-entrar").addEventListener("click", () => {
  erroBanner("");
  if (!estado.tokenClient) {
    erroBanner("O login do Google ainda está carregando. Espere um instante e tente de novo.");
    return;
  }
  estado.tokenClient.requestAccessToken({ prompt: "" });
});

$("btn-sair").addEventListener("click", () => {
  if (estado.token && window.google && google.accounts && google.accounts.oauth2) {
    try { google.accounts.oauth2.revoke(estado.token, () => {}); } catch (e) { /* ignora */ }
  }
  estado.token = null;
  limparSessao();
  estado.modo = null;
  pararTimersAtivacao();
  estado.ativacao.fase = "ocioso";
  estado.presenca = null;
  estado.indice = null;
  estado.segmentos = [];
  limparCacheBlobs();
  pararVideo();
  mostrar($("tela-login"), true);
  mostrar($("tela-app"), false);
  mostrar($("btn-sair"), false);
  mostrar($("btn-atualizar"), false);
});

async function driveFetch(url, opcoes) {
  const opts = opcoes || {};
  const resp = await fetch(url, {
    ...opts,
    headers: { ...(opts.headers || {}), Authorization: `Bearer ${estado.token}` },
  });
  if (resp.status === 401) {
    estado.token = null;
    limparSessao();
    throw new Error("SESSAO_EXPIRADA");
  }
  if (!resp.ok) throw new Error(`Drive respondeu ${resp.status}`);
  return resp;
}

/* Acha um arquivo pelo nome. Com drive.file, o site só enxerga
   arquivos criados pelo NV-CAT (mesmo projeto Google Cloud).
   Se houver duplicados, vale o modificado mais recentemente —
   por isso o app deve ATUALIZAR o mesmo arquivo, não criar outro. */
async function acharArquivoPorNome(nome) {
  const params = new URLSearchParams({
    q: `name = '${nome}' and trashed = false`,
    spaces: "drive",
    fields: "files(id,name,modifiedTime,size,mimeType)",
    orderBy: "modifiedTime desc",
    pageSize: "10",
  });
  const resp = await driveFetch(`${DRIVE_API}?${params.toString()}`);
  const dados = await resp.json();
  return (dados.files && dados.files[0]) || null;
}

async function baixarJson(fileId) {
  const resp = await driveFetch(`${DRIVE_API}/${encodeURIComponent(fileId)}?alt=media`);
  return resp.json();
}

/* ============================================================
   Pedido de ativação do servidor local (request-local.json)

   O servidor local do aparelho fica DESLIGADO por padrão. Ao
   tocar em "Ativar site local", o site grava/atualiza este
   arquivo no Drive do usuário; o aplicativo, que verifica
   pedidos periodicamente, liga o servidor e confirma pelo
   presence.json (devolvendo o mesmo nonce). O pedido não é
   uma senha nem libera nada sozinho: o site local continua
   exigindo a senha configurada no app e só abre na rede local.
   ============================================================ */
function gerarNonce() {
  if (window.crypto && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
}

async function acharPastaNvCat() {
  const params = new URLSearchParams({
    q: `name = '${CONFIG.NOME_PASTA}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`,
    spaces: "drive",
    fields: "files(id,name,modifiedTime)",
    orderBy: "modifiedTime desc",
    pageSize: "10",
  });
  const resp = await driveFetch(`${DRIVE_API}?${params.toString()}`);
  const dados = await resp.json();
  return (dados.files && dados.files[0]) || null;
}

/* Grava {requestedAtEpochMs, nonce}: se já existe um
   request-local.json, atualiza o MESMO arquivo (PATCH media);
   senão cria na pasta NV-CAT, se ela for encontrável, ou na
   raiz do Drive — o app procura o pedido pelo nome. */
async function escreverPedidoAtivacao(pedido) {
  const conteudo = JSON.stringify({
    requestedAtEpochMs: pedido.requestedAtEpochMs,
    nonce: pedido.nonce,
  });
  const existente = await acharArquivoPorNome(CONFIG.NOME_PEDIDO_LOCAL);
  if (existente) {
    await driveFetch(
      `${DRIVE_UPLOAD_API}/${encodeURIComponent(existente.id)}?uploadType=media`,
      { method: "PATCH", headers: { "Content-Type": "application/json" }, body: conteudo }
    );
    return;
  }
  let pasta = null;
  try { pasta = await acharPastaNvCat(); } catch (e) { pasta = null; }
  const metadata = {
    name: CONFIG.NOME_PEDIDO_LOCAL,
    mimeType: "application/json",
    ...(pasta ? { parents: [pasta.id] } : {}),
  };
  const fronteira = `nvcat-${gerarNonce().replace(/[^a-zA-Z0-9]/g, "")}`;
  const corpo =
    `--${fronteira}\r\n` +
    "Content-Type: application/json; charset=UTF-8\r\n\r\n" +
    `${JSON.stringify(metadata)}\r\n` +
    `--${fronteira}\r\n` +
    "Content-Type: application/json\r\n\r\n" +
    `${conteudo}\r\n` +
    `--${fronteira}--`;
  await driveFetch(`${DRIVE_UPLOAD_API}?uploadType=multipart`, {
    method: "POST",
    headers: { "Content-Type": `multipart/related; boundary=${fronteira}` },
    body: corpo,
  });
}

/* ============================================================
   Normalização dos arquivos do app
   presence.json: {localUrl, online, updatedAtEpochMs,
                   expiresAtEpochMs, needsPassword, nonce,
                   timezone, channels, aparelho, appVersion}
   request-local.json (o SITE escreve): {requestedAtEpochMs, nonce}
   index.json:    {fuso, canais, segmentos:[{canal, inicioEpochMs,
                   fimEpochMs, duracaoMs, fileId, bytes, codec}]}
   (aceita também os nomes em inglês, por tolerância)
   ============================================================ */
function normalizarCanais(brutos) {
  if (!Array.isArray(brutos)) return [];
  return brutos.map((c) => {
    if (typeof c === "number") return { canal: c, nome: "" };
    return {
      canal: Number(c.canal != null ? c.canal : c.channel),
      nome: String(c.nome || c.name || ""),
    };
  }).filter((c) => Number.isFinite(c.canal));
}

function normalizarPresenca(json) {
  if (!json || typeof json !== "object") return null;
  // "online" = servidor local LIGADO (ele fica desligado por padrão).
  // Aceita localServerOnline/serverOnline como sinônimos, se o app
  // preferir separar "app vivo" de "servidor local ligado".
  const servidor = typeof json.localServerOnline === "boolean" ? json.localServerOnline
    : typeof json.serverOnline === "boolean" ? json.serverOnline
    : json.online !== false;
  return {
    localUrl: typeof json.localUrl === "string" ? json.localUrl : "",
    online: servidor,
    updatedAtEpochMs: Number(json.updatedAtEpochMs) || 0,
    // Quando o servidor local desliga sozinho (30 min sem uso).
    expiresAtEpochMs: Number(json.expiresAtEpochMs || json.expiraEmEpochMs) || 0,
    // true = falta configurar a senha do site local no app (Ajustes).
    needsPassword: json.needsPassword === true || json.precisaSenha === true,
    // Eco do nonce do request-local.json atendido, se o app devolver.
    nonce: String(json.nonce || json.requestNonce || json.activationNonce || ""),
    timezone: json.timezone || json.fuso || "",
    channels: normalizarCanais(json.channels || json.canais),
    aparelho: String(json.aparelho || json.device || ""),
    appVersion: String(json.appVersion || json.versaoApp || ""),
  };
}

function normalizarIndice(json) {
  if (!json || typeof json !== "object") return null;
  const brutos = json.segmentos || json.segments || [];
  const segmentos = (Array.isArray(brutos) ? brutos : []).map((s) => ({
    canal: Number(s.canal != null ? s.canal : s.channel),
    inicioEpochMs: Number(s.inicioEpochMs),
    fimEpochMs: Number(s.fimEpochMs),
    duracaoMs: Number(s.duracaoMs) || (Number(s.fimEpochMs) - Number(s.inicioEpochMs)),
    fileId: String(s.fileId || ""),
    bytes: Number(s.bytes) || 0,
    codec: String(s.codec || "").toLowerCase(),
  })).filter((s) =>
    Number.isFinite(s.canal) && Number.isFinite(s.inicioEpochMs) &&
    Number.isFinite(s.fimEpochMs) && s.fimEpochMs > s.inicioEpochMs && s.fileId
  ).sort((a, b) => a.inicioEpochMs - b.inicioEpochMs);
  return {
    fuso: json.fuso || json.timezone || "",
    aparelho: String(json.aparelho || json.device || ""),
    canais: normalizarCanais(json.canais || json.channels),
    segmentos,
  };
}

function codecEhHevc(codec) {
  return /h265|hevc|hvc1|hev1/.test(codec || "");
}

/* ============================================================
   Carregar dados (presença + índice)
   ============================================================ */
async function carregarDados() {
  if (DEMO) { carregarDemo(); return; }
  erroBanner("");
  let presenca = null, indice = null;
  try {
    const [arqPresenca, arqIndice] = await Promise.all([
      acharArquivoPorNome(CONFIG.NOME_PRESENCA),
      acharArquivoPorNome(CONFIG.NOME_INDICE),
    ]);
    if (arqPresenca) presenca = normalizarPresenca(await baixarJson(arqPresenca.id));
    if (arqIndice) indice = normalizarIndice(await baixarJson(arqIndice.id));
  } catch (e) {
    if (e.message === "SESSAO_EXPIRADA") {
      pararTimersAtivacao();
      estado.ativacao.fase = "ocioso";
      estado.modo = null;
      erroBanner("Sua sessão do Google expirou. Toque em \"Entrar com o Google\" para continuar.");
      mostrar($("tela-login"), true);
      mostrar($("tela-app"), false);
      return;
    }
    console.warn(e);
    erroBanner("Não foi possível ler as informações do NV-CAT no seu Google Drive. Confira a internet e toque em Atualizar.");
    return;
  }
  estado.presenca = presenca;
  estado.indice = indice;
  aplicarDados();
}

async function atualizarPresenca() {
  if (DEMO || !estado.token) return;
  // Durante a espera da ativação, quem relê a presença é o polling
  // próprio dela (a cada ~10s), com a checagem do nonce.
  if (estado.ativacao.fase === "enviando" || estado.ativacao.fase === "aguardando") return;
  try {
    const arq = await acharArquivoPorNome(CONFIG.NOME_PRESENCA);
    estado.presenca = arq ? normalizarPresenca(await baixarJson(arq.id)) : null;
    renderPresenca();
  } catch (e) { /* silencioso: a próxima tentativa corrige */ }
}


/* Atualização automática das gravações: a cada minuto relê o índice do
   Drive em silencio e redesenha a timeline com os segmentos novos, sem
   interromper o vídeo que estiver tocando nem mover o playhead. */
let atualizandoGravacoes = false;
async function atualizarGravacoes() {
  if (DEMO || !estado.token || atualizandoGravacoes) return;
  if (document.visibilityState === "hidden") return;
  atualizandoGravacoes = true;
  try {
    const arq = await acharArquivoPorNome(CONFIG.NOME_INDICE);
    if (!arq) return;
    const indice = normalizarIndice(await baixarJson(arq.id));
    const antes = estado.segmentos.length;
    const ultimoAntes = antes ? estado.segmentos[antes - 1].fileId : "";
    const ultimoNovo = indice.segmentos.length
      ? indice.segmentos[indice.segmentos.length - 1].fileId : "";
    if (indice.segmentos.length === antes && ultimoNovo === ultimoAntes) return;
    estado.indice = indice;
    if (antes === 0) { aplicarDados(); return; }
    estado.segmentos = indice.segmentos;
    const mapa = new Map(estado.canais.map((c) => [c.canal, c]));
    indice.canais.forEach((c) => { if (!mapa.has(c.canal) || c.nome) mapa.set(c.canal, c); });
    estado.segmentos.forEach((s) => {
      if (!mapa.has(s.canal)) mapa.set(s.canal, { canal: s.canal, nome: "" });
    });
    estado.canais = [...mapa.values()].sort((a, b) => a.canal - b.canal);
    mostrar($("cartao-sem-dados"), false);
    mostrar($("cartao-nuvem-vazia"), estado.segmentos.length === 0);
    mostrar($("cartao-timeline"), estado.segmentos.length > 0);
    renderSeletorCanais();
    desenharTimeline();
  } catch (e) { /* silencioso: a próxima tentativa corrige */ }
  finally { atualizandoGravacoes = false; }
}
setInterval(atualizarGravacoes, 60 * 1000);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") atualizarGravacoes();
});

function aplicarDados() {
  const indice = estado.indice;
  estado.fuso =
    (indice && indice.fuso) ||
    (estado.presenca && estado.presenca.timezone) ||
    estado.fuso;
  estado.segmentos = indice ? indice.segmentos : [];

  // Canais: união do manifesto, da presença e dos segmentos.
  const mapa = new Map();
  const registrar = (c) => {
    if (!mapa.has(c.canal) || c.nome) mapa.set(c.canal, c);
  };
  (indice ? indice.canais : []).forEach(registrar);
  (estado.presenca ? estado.presenca.channels : []).forEach(registrar);
  estado.segmentos.forEach((s) => registrar({ canal: s.canal, nome: "" }));
  estado.canais = [...mapa.values()].sort((a, b) => a.canal - b.canal);

  renderPresenca();

  const temAlgo = !!estado.presenca || !!estado.indice || estado.segmentos.length > 0;
  mostrar($("cartao-sem-dados"), !temAlgo);
  mostrar($("cartao-nuvem-vazia"), temAlgo && estado.segmentos.length === 0);
  mostrar($("cartao-timeline"), estado.segmentos.length > 0);

  if (estado.segmentos.length > 0) {
    // Mantém canal/dia se ainda fizerem sentido; senão, o mais recente.
    if (!estado.canais.some((c) => c.canal === estado.canalAtual)) {
      const ultimo = estado.segmentos[estado.segmentos.length - 1];
      estado.canalAtual = ultimo.canal;
      estado.diaAtual = diaNoFuso(ultimo.inicioEpochMs, estado.fuso);
      estado.playhead = ultimo.inicioEpochMs;
    }
    if (!estado.diaAtual) {
      const ultimo = estado.segmentos[estado.segmentos.length - 1];
      estado.diaAtual = diaNoFuso(ultimo.inicioEpochMs, estado.fuso);
      estado.playhead = ultimo.inicioEpochMs;
    }
    $("info-fuso").textContent = `Horários no fuso do aparelho que gravou: ${estado.fuso}`;
    renderSeletorCanais();
    sincronizarInputDia();
    // So centraliza na primeira carga. Nas atualizacoes de 60s a
    // janela/agulha ficam onde o usuario esta (nada de voltar
    // la pra tras sozinho).
    if (!estado.timelineInicializada) {
      const doDia = segmentosDoDia();
      if (doDia.length)
        estado.playhead = doDia[doDia.length - 1].inicioEpochMs;
      centralizarJanelaNoPlayhead();
      estado.timelineInicializada = true;
    }
    verificarHevc();
    desenharTimeline();
    atualizarRelogio();
  }
}

/* Depois do login Google: primeiro a escolha do armazenamento.
   Local = ativação do site local; Nuvem = timeline do Drive.
   Os dados carregam em segundo plano enquanto o usuário escolhe. */
function mostrarEscolha() {
  estado.modo = null;
  mostrar($("tela-escolha"), true);
  mostrar($("tela-local"), false);
  mostrar($("tela-nuvem"), false);
}
function escolherModo(modo) {
  estado.modo = modo;
  mostrar($("tela-escolha"), false);
  mostrar($("tela-local"), modo === "local");
  mostrar($("tela-nuvem"), modo === "nuvem");
  if (modo === "local") {
    renderPresenca();
    atualizarPresenca();
  } else {
    // Canvas escondido não tem largura: redesenha ao aparecer.
    desenharTimeline();
    atualizarRelogio();
  }
}
$("btn-modo-local").addEventListener("click", () => escolherModo("local"));
$("btn-modo-nuvem").addEventListener("click", () => escolherModo("nuvem"));
$("btn-voltar-local").addEventListener("click", mostrarEscolha);
$("btn-voltar-nuvem").addEventListener("click", () => {
  const v = $("video");
  if (v && !v.paused) v.pause();
  mostrarEscolha();
});

function aoEntrar() {
  mostrar($("tela-login"), false);
  mostrar($("tela-app"), true);
  mostrar($("btn-sair"), true);
  mostrar($("btn-atualizar"), true);
  mostrarEscolha();
  carregarDados();
}

$("btn-atualizar").addEventListener("click", carregarDados);
$("btn-atualizar-2").addEventListener("click", carregarDados);
$("btn-atualizar-3").addEventListener("click", carregarDados);
setInterval(() => {
  // Atualiza "há X min" / expiração; durante a espera da ativação o
  // cartão fica como está (o polling dela redesenha ao concluir).
  if (estado.presenca && estado.ativacao.fase !== "aguardando" &&
      estado.ativacao.fase !== "enviando") renderPresenca();
  atualizarPresenca();
}, CONFIG.PRESENCA_REFRESH_MS);

/* ============================================================
   Cartão de presença / botão do site local
   ============================================================ */
function urlLocalSegura(url) {
  try {
    const u = new URL(url);
    return (u.protocol === "http:" || u.protocol === "https:") ? u.href : "";
  } catch (e) { return ""; }
}

function presencaFresca(p) {
  return !!(p && p.updatedAtEpochMs > 0 &&
    Date.now() - p.updatedAtEpochMs < CONFIG.PRESENCA_FRESCA_MS &&
    (!p.expiresAtEpochMs || p.expiresAtEpochMs > Date.now()));
}

/* Servidor local pronto para abrir: presença fresca, ligado,
   com endereço e sem pendência de senha. */
function servidorPronto(p) {
  return !!(p && presencaFresca(p) && p.online && !p.needsPassword &&
    urlLocalSegura(p.localUrl));
}

/* A presença responde a ESTE pedido? Pelo nonce devolvido pelo
   app ou, na falta dele, por ter sido atualizada depois do pedido. */
function presencaRespondePedido(p, pedido) {
  return !!(p && pedido && pedido.requestedAtEpochMs > 0 &&
    ((p.nonce && p.nonce === pedido.nonce) ||
     p.updatedAtEpochMs > pedido.requestedAtEpochMs));
}

function pararTimersAtivacao() {
  if (estado.ativacao.timerPoll) clearInterval(estado.ativacao.timerPoll);
  if (estado.ativacao.timerTimeout) clearTimeout(estado.ativacao.timerTimeout);
  estado.ativacao.timerPoll = null;
  estado.ativacao.timerTimeout = null;
}

function cancelarEsperaAtivacao() {
  pararTimersAtivacao();
  estado.ativacao.fase = "ocioso";
  renderPresenca();
}

/* Confirmação recebida: presença fresca + servidor ligado +
   resposta a este pedido. */
function checarConclusaoAtivacao() {
  const at = estado.ativacao;
  if (at.fase === "aguardando" && servidorPronto(estado.presenca) &&
      presencaRespondePedido(estado.presenca, at)) {
    pararTimersAtivacao();
    at.fase = "ocioso";
    renderPresenca();
    return true;
  }
  return false;
}

async function verificarPresencaAtivacao() {
  const at = estado.ativacao;
  if (at.fase !== "aguardando" || DEMO) return;
  if (Date.now() - at.requestedAtEpochMs > CONFIG.ATIVACAO_TIMEOUT_MS) {
    pararTimersAtivacao();
    at.fase = "timeout";
    renderPresenca();
    return;
  }
  try {
    const arq = await acharArquivoPorNome(CONFIG.NOME_PRESENCA);
    if (estado.ativacao.fase !== "aguardando") return;
    if (arq) estado.presenca = normalizarPresenca(await baixarJson(arq.id));
  } catch (e) {
    if (e.message === "SESSAO_EXPIRADA") {
      pararTimersAtivacao();
      estado.ativacao.fase = "ocioso";
      erroBanner("Sua sessão do Google expirou. Toque em \"Entrar com o Google\" para continuar.");
      mostrar($("tela-login"), true);
      mostrar($("tela-app"), false);
    }
    return; // outras falhas: a próxima verificação tenta de novo
  }
  if (checarConclusaoAtivacao()) return;
  // O aparelho respondeu que falta a senha: não adianta esperar mais.
  const p = estado.presenca;
  if (p && p.needsPassword && presencaRespondePedido(p, at)) {
    pararTimersAtivacao();
    at.fase = "ocioso";
    renderPresenca();
  }
}

function iniciarPollAtivacao() {
  pararTimersAtivacao();
  estado.ativacao.timerPoll = setInterval(verificarPresencaAtivacao, CONFIG.ATIVACAO_POLL_MS);
  const restante = CONFIG.ATIVACAO_TIMEOUT_MS -
    (Date.now() - estado.ativacao.requestedAtEpochMs);
  estado.ativacao.timerTimeout = setTimeout(() => {
    if (estado.ativacao.fase !== "aguardando") return;
    pararTimersAtivacao();
    estado.ativacao.fase = "timeout";
    renderPresenca();
  }, Math.max(0, restante));
}

async function ativarSiteLocal() {
  const at = estado.ativacao;
  if (at.fase === "enviando" || at.fase === "aguardando") return;
  if (!DEMO && !estado.token) {
    erroBanner("Sua sessão do Google expirou. Toque em \"Entrar com o Google\" para continuar.");
    mostrar($("tela-login"), true);
    mostrar($("tela-app"), false);
    return;
  }
  at.nonce = gerarNonce();
  at.requestedAtEpochMs = Date.now();
  at.erro = "";
  at.fase = "enviando";
  renderPresenca();
  try {
    if (DEMO) {
      await new Promise((r) => setTimeout(r, 600));
    } else {
      await escreverPedidoAtivacao({
        requestedAtEpochMs: at.requestedAtEpochMs,
        nonce: at.nonce,
      });
    }
  } catch (e) {
    if (e.message === "SESSAO_EXPIRADA") {
      at.fase = "ocioso";
      erroBanner("Sua sessão do Google expirou. Toque em \"Entrar com o Google\" para continuar.");
      mostrar($("tela-login"), true);
      mostrar($("tela-app"), false);
      return;
    }
    console.warn(e);
    at.fase = "erro";
    at.erro = "Não foi possível gravar o pedido de ativação no seu Google Drive. " +
      "Confira a internet e tente de novo.";
    renderPresenca();
    return;
  }
  at.fase = "aguardando";
  renderPresenca();
  iniciarPollAtivacao();
  if (DEMO) {
    // Demonstração: o "aparelho" confirma em alguns segundos.
    const nonceDemo = at.nonce;
    setTimeout(() => {
      if (estado.ativacao.fase !== "aguardando" || estado.ativacao.nonce !== nonceDemo) return;
      estado.presenca = normalizarPresenca({
        localUrl: "http://192.168.0.10:8080",
        online: true,
        updatedAtEpochMs: Date.now(),
        expiresAtEpochMs: Date.now() + 30 * 60 * 1000,
        needsPassword: false,
        nonce: nonceDemo,
        timezone: "America/Belem",
        channels: [{ canal: 1, nome: "Frente" }, { canal: 2, nome: "Quintal" }],
        aparelho: "Aparelho de demonstração",
        appVersion: "0.54",
      });
      checarConclusaoAtivacao();
    }, 3500);
  }
}

function renderPresenca() {
  const cartao = $("cartao-presenca");
  const p = estado.presenca;
  const at = estado.ativacao;
  const fuso = (p && p.timezone) || estado.fuso;
  const nomeAparelho = p && p.aparelho
    ? `Aparelho: ${escapeHtml(p.aparelho)}` : "Aparelho do NV-CAT";
  const versao = p && p.appVersion ? ` · NV-CAT v${escapeHtml(p.appVersion)}` : "";
  const canaisHtml = p && p.channels.length
    ? `<div class="lista-canais">${p.channels.map((c) =>
        `<span class="etiqueta-canal">Canal ${c.canal}${c.nome ? " · " + escapeHtml(c.nome) : ""}</span>`).join("")}</div>`
    : "";
  const detalhes = p
    ? `<p class="presenca-detalhes">${nomeAparelho}${versao}</p>${canaisHtml}` : "";
  const botaoAtivar = (rotulo) =>
    `<button class="btn btn-primario btn-grande" type="button" data-acao="ativar-local">${rotulo}</button>`;
  const notaAtivar =
    `<span class="nota">O servidor local fica desligado por padrão. Ao ativar, o pedido vai ` +
    `pelo seu Google Drive e o aparelho liga o servidor quando verificar — pode levar até ` +
    `~1 minuto. Ele desliga sozinho após 30 minutos sem uso, e só abre na mesma rede ` +
    `Wi-Fi da casa, com a senha configurada no app.</span>`;

  // Enviando o pedido / esperando o aparelho confirmar.
  if (at.fase === "enviando" || at.fase === "aguardando") {
    if (!(servidorPronto(p) && presencaRespondePedido(p, at))) {
      const texto = at.fase === "enviando"
        ? "Enviando pedido de ativação pelo Google Drive..."
        : "Ativando servidor local... o aparelho verifica pedidos periodicamente, " +
          "pode levar até ~1 minuto";
      cartao.innerHTML = `
        <div class="presenca-linha">
          <span class="spinner" aria-hidden="true"></span>
          <strong>${texto}</strong>
        </div>
        ${detalhes}
        <p class="presenca-detalhes">
          Pedido enviado às ${fmtHora(at.requestedAtEpochMs, fuso, true)}. Estamos
          verificando a confirmação do aparelho a cada ~10 segundos, por até ~3 minutos.
          Enquanto isso, dá para voltar em “Trocar armazenamento” e assistir às gravações da nuvem.
        </p>
        <div class="presenca-acao">
          <button class="btn btn-fantasma" type="button" data-acao="parar-espera">Parar de esperar</button>
          <span class="nota">Parar de esperar não cancela o pedido: se o aparelho ligar o
          servidor depois, o botão de abrir aparece aqui na próxima atualização.</span>
        </div>`;
      return;
    }
    // Pronto e respondeu a este pedido: cai no estado "pronto" abaixo
    // (o polling encerra a espera no próximo ciclo).
  }

  // Servidor local ligado e confirmado.
  if (servidorPronto(p)) {
    const url = urlLocalSegura(p.localUrl);
    const idadeMs = Date.now() - p.updatedAtEpochMs;
    const expiraHtml = p.expiresAtEpochMs
      ? `Fica ativo até às <strong>${fmtHora(p.expiresAtEpochMs, fuso)}</strong> de ` +
        `${fmtData(p.expiresAtEpochMs, fuso)} e desliga sozinho após 30 minutos sem uso — ` +
        `se expirar, é só ativar de novo por aqui.`
      : `Ele desliga sozinho após 30 minutos sem uso — se isso acontecer, é só ativar ` +
        `de novo por aqui.`;
    cartao.innerHTML = `
      <div class="presenca-linha">
        <span class="ponto online" aria-hidden="true"></span>
        <strong>Site local ativo</strong>
        <span class="nota">confirmado pelo aparelho ${fmtDuracaoRelativa(idadeMs)}</span>
      </div>
      ${detalhes}
      <div class="presenca-acao">
        <a class="btn btn-primario btn-grande" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">Abrir site local</a>
        <span class="nota">Mostra as gravações guardadas no aparelho e pede a senha
        configurada no app. Só abre se você estiver na mesma rede Wi-Fi da casa.
        ${expiraHtml}</span>
      </div>`;
    return;
  }

  // Esperou ~3 minutos e o aparelho não confirmou.
  if (at.fase === "timeout") {
    cartao.innerHTML = `
      <div class="presenca-linha">
        <span class="ponto offline" aria-hidden="true"></span>
        <strong>O aparelho ainda não respondeu</strong>
      </div>
      ${detalhes}
      <p class="presenca-detalhes">
        O pedido foi enviado às ${fmtHora(at.requestedAtEpochMs, fuso, true)}, mas o
        aparelho não confirmou a ativação em ~3 minutos. Para ele atender ao pedido,
        confira no aparelho que grava as câmeras:
      </p>
      <ol class="passos">
        <li>O aplicativo <strong>NV-CAT</strong> está aberto e gravando.</li>
        <li>O <strong>Google Drive está conectado</strong> no app, na mesma conta que você usou aqui, com internet no aparelho.</li>
        <li>A <strong>senha do site local</strong> está configurada nos <strong>Ajustes</strong> do app.</li>
      </ol>
      <p class="presenca-detalhes">
        Se estava tudo certo, pode ser só demora: o pedido continua valendo e, se o
        servidor ligar, o botão de abrir aparece aqui. As gravações já enviadas para a
        nuvem continuam disponíveis abaixo.
      </p>
      <div class="presenca-acao">
        ${botaoAtivar("Tentar de novo")}
        ${notaAtivar}
      </div>`;
    return;
  }

  // Falha ao gravar o pedido no Drive.
  if (at.fase === "erro") {
    cartao.innerHTML = `
      <div class="presenca-linha">
        <span class="ponto offline" aria-hidden="true"></span>
        <strong>Site local desligado</strong>
      </div>
      ${detalhes}
      <div class="presenca-aviso">${escapeHtml(at.erro)}</div>
      <div class="presenca-acao">
        ${botaoAtivar("Tentar de novo")}
        ${notaAtivar}
      </div>`;
    return;
  }

  // Falta configurar a senha no aplicativo.
  if (p && p.needsPassword) {
    cartao.innerHTML = `
      <div class="presenca-linha">
        <span class="ponto offline" aria-hidden="true"></span>
        <strong>Falta configurar a senha do site local</strong>
      </div>
      ${detalhes}
      <div class="presenca-aviso">
        O aparelho respondeu que ainda não há senha para o site local. No aplicativo
        <strong>NV-CAT</strong>, abra <strong>Ajustes</strong> e defina a senha do site
        local; depois volte aqui e toque em <strong>Ativar site local</strong>.
        Sem senha o servidor não liga — é ela que protege as gravações na rede de casa.
      </div>
      <div class="presenca-acao">
        ${botaoAtivar("Ativar site local")}
        ${notaAtivar}
      </div>`;
    return;
  }

  // O aparelho nunca se apresentou nesta conta.
  if (!p) {
    cartao.innerHTML = `
      <div class="presenca-linha">
        <span class="ponto offline" aria-hidden="true"></span>
        <strong>Site local desligado</strong>
      </div>
      <p class="presenca-detalhes">
        O aplicativo ainda não enviou as informações de presença para a nuvem. Mesmo
        assim você pode pedir a ativação: o pedido vai pelo Drive e o aparelho atende
        quando verificar — desde que o NV-CAT esteja aberto e gravando, com o Google
        Drive conectado nesta mesma conta e a senha do site local configurada nos
        Ajustes do app.
      </p>
      <div class="presenca-acao">
        ${botaoAtivar("Ativar site local")}
        ${notaAtivar}
      </div>`;
    return;
  }

  // Presença velha, servidor desligado/expirado ou sem endereço:
  // em vez de beco sem saída, o botão de ativar.
  const idadeMs = p.updatedAtEpochMs ? Date.now() - p.updatedAtEpochMs : 0;
  let situacao;
  if (p.online && p.expiresAtEpochMs && p.expiresAtEpochMs <= Date.now()) {
    situacao = `O tempo do site local expirou às ${fmtHora(p.expiresAtEpochMs, fuso)} de ` +
      `${fmtData(p.expiresAtEpochMs, fuso)} (ele desliga sozinho após 30 minutos sem uso).`;
  } else if (presencaFresca(p) && p.online && !urlLocalSegura(p.localUrl)) {
    situacao = "O aparelho respondeu que o servidor está ligado, mas não informou o " +
      "endereço local. Ative de novo para ele confirmar com o endereço.";
  } else if (p.updatedAtEpochMs) {
    situacao = `Último sinal do aparelho ${fmtDuracaoRelativa(idadeMs)} ` +
      `(${fmtHora(p.updatedAtEpochMs, fuso)} de ${fmtData(p.updatedAtEpochMs, fuso)}). ` +
      `Isso é o esperado com o servidor desligado — ele só se apresenta quando liga.`;
  } else {
    situacao = "O aparelho ainda não confirmou o servidor local ligado.";
  }
  cartao.innerHTML = `
    <div class="presenca-linha">
      <span class="ponto offline" aria-hidden="true"></span>
      <strong>Site local desligado</strong>
    </div>
    ${detalhes}
    <p class="presenca-detalhes">${situacao}</p>
    <div class="presenca-acao">
      ${botaoAtivar("Ativar site local")}
      ${notaAtivar}
    </div>`;
}

$("cartao-presenca").addEventListener("click", (e) => {
  const botao = e.target.closest("[data-acao]");
  if (!botao) return;
  if (botao.dataset.acao === "ativar-local") ativarSiteLocal();
  else if (botao.dataset.acao === "parar-espera") cancelarEsperaAtivacao();
});

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

/* ============================================================
   Suporte a H.265/HEVC neste navegador
   ============================================================ */
function navegadorSuportaHevc() {
  const tipos = [
    'video/mp4; codecs="hvc1.1.6.L93.B0"',
    'video/mp4; codecs="hev1.1.6.L93.B0"',
    'video/mp4; codecs="hvc1"',
    'video/mp4; codecs="hev1"',
  ];
  const v = document.createElement("video");
  const nativo = tipos.some((t) => v.canPlayType(t) !== "");
  const mse = !!(window.MediaSource && tipos.some((t) => {
    try { return MediaSource.isTypeSupported(t); } catch (e) { return false; }
  }));
  return nativo || mse;
}
const SUPORTA_HEVC = navegadorSuportaHevc();

function verificarHevc() {
  const temHevc = estado.segmentos.some((s) => codecEhHevc(s.codec));
  const banner = $("banner-hevc");
  if (temHevc && !SUPORTA_HEVC) {
    banner.innerHTML =
      "<strong>Este navegador não declarou suporte a vídeo H.265 (HEVC)</strong>, que é o formato " +
      "da maioria das câmeras. A timeline funciona normalmente, mas o vídeo pode ficar preto aqui. " +
      "Alternativas: assistir no aplicativo NV-CAT, baixar o segmento pelo botão \"Baixar segmento\", " +
      "ou abrir este site no Safari (iPhone/iPad/Mac), no Chrome de um Android recente ou num " +
      "computador com placa de vídeo compatível com HEVC. Câmeras em H.264 tocam em qualquer navegador.";
    mostrar(banner, true);
  } else {
    mostrar(banner, false);
  }
}

/* ============================================================
   Seletores de canal e dia
   ============================================================ */
function segmentosDoCanal(canal) {
  return estado.segmentos.filter((s) => s.canal === canal);
}
function segmentosDoDia() {
  const ini = inicioDoDia(estado.diaAtual, estado.fuso);
  const fim = inicioDoDia(somarDias(estado.diaAtual, 1), estado.fuso);
  return segmentosDoCanal(estado.canalAtual)
    .filter((s) => s.fimEpochMs > ini && s.inicioEpochMs < fim);
}

function renderSeletorCanais() {
  const caixa = $("seletor-canais");
  caixa.innerHTML = "";
  for (const c of estado.canais) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "btn btn-chip" + (c.canal === estado.canalAtual ? " ativo" : "");
    b.textContent = `Canal ${c.canal}${c.nome ? " · " + c.nome : ""}`;
    b.addEventListener("click", () => trocarCanal(c.canal));
    caixa.appendChild(b);
  }
}

function trocarCanal(canal) {
  if (canal === estado.canalAtual) return;
  estado.canalAtual = canal;
  pararVideo();
  const doDia = segmentosDoDia();
  if (doDia.length) {
    estado.playhead = doDia[doDia.length - 1].inicioEpochMs;
  } else {
    const todos = segmentosDoCanal(canal);
    if (todos.length) {
      const ultimo = todos[todos.length - 1];
      estado.diaAtual = diaNoFuso(ultimo.inicioEpochMs, estado.fuso);
      estado.playhead = ultimo.inicioEpochMs;
      sincronizarInputDia();
    }
  }
  renderSeletorCanais();
  centralizarJanelaNoPlayhead();
  desenharTimeline();
  atualizarRelogio();
  statusPlayback("");
}

function sincronizarInputDia() {
  if (estado.diaAtual) $("input-dia").value = estado.diaAtual;
}

function trocarDia(diaStr) {
  if (!diaStr) return;
  estado.diaAtual = diaStr;
  pararVideo();
  const doDia = segmentosDoDia();
  const ini = inicioDoDia(diaStr, estado.fuso);
  estado.playhead = doDia.length ? doDia[doDia.length - 1].inicioEpochMs : ini;
  sincronizarInputDia();
  centralizarJanelaNoPlayhead();
  desenharTimeline();
  atualizarRelogio();
  statusPlayback(doDia.length ? "" : "Nenhuma gravação neste dia para esta câmera.");
}

$("input-dia").addEventListener("change", (e) => trocarDia(e.target.value));
$("btn-dia-anterior").addEventListener("click", () => trocarDia(somarDias(estado.diaAtual, -1)));
$("btn-dia-seguinte").addEventListener("click", () => trocarDia(somarDias(estado.diaAtual, 1)));

/* ============================================================
   Timeline (relógio do dia, igual ao app)
   ============================================================ */
const canvas = $("timeline");
const ctx = canvas.getContext("2d");

function limitesDoDia() {
  const ini = inicioDoDia(estado.diaAtual, estado.fuso);
  const fim = inicioDoDia(somarDias(estado.diaAtual, 1), estado.fuso);
  return { ini, fim, dur: fim - ini };
}
function prenderJanela() {
  const { ini, fim, dur } = limitesDoDia();
  const zoom = Math.min(estado.zoomMs, dur);
  if (estado.janelaInicio == null) estado.janelaInicio = ini;
  estado.janelaInicio = Math.max(ini, Math.min(estado.janelaInicio, fim - zoom));
}
function centralizarJanelaNoPlayhead() {
  if (!estado.diaAtual) return;
  const { ini } = limitesDoDia();
  const centro = estado.playhead != null ? estado.playhead : ini + estado.zoomMs / 2;
  estado.janelaInicio = centro - estado.zoomMs / 2;
  prenderJanela();
}

document.querySelectorAll("[data-zoom]").forEach((b) => {
  b.addEventListener("click", () => {
    document.querySelectorAll("[data-zoom]").forEach((x) => x.classList.remove("ativo"));
    b.classList.add("ativo");
    const centro = estado.janelaInicio + estado.zoomMs / 2;
    // Zoom centrado no playhead se ele estiver visível; senão, no centro da janela.
    const playheadVisivel = estado.playhead != null &&
      estado.playhead >= estado.janelaInicio &&
      estado.playhead <= estado.janelaInicio + estado.zoomMs;
    estado.zoomMs = Number(b.dataset.zoom);
    const alvo = playheadVisivel ? estado.playhead : centro;
    estado.janelaInicio = alvo - estado.zoomMs / 2;
    prenderJanela();
    desenharTimeline();
  });
});

function passoDeGrade(zoomMs) {
  if (zoomMs >= 24 * 3600e3) return { rotulo: 2 * 3600e3, tick: 3600e3 };
  if (zoomMs >= 6 * 3600e3) return { rotulo: 3600e3, tick: 1800e3 };
  if (zoomMs >= 3600e3) return { rotulo: 600e3, tick: 300e3 };
  return { rotulo: 120e3, tick: 60e3 };
}

function desenharTimeline() {
  if (!estado.diaAtual || $("cartao-timeline").classList.contains("oculto")) return;
  prenderJanela();
  const dpr = window.devicePixelRatio || 1;
  const largura = canvas.clientWidth;
  const altura = canvas.clientHeight;
  if (!largura) return;
  if (canvas.width !== Math.round(largura * dpr) || canvas.height !== Math.round(altura * dpr)) {
    canvas.width = Math.round(largura * dpr);
    canvas.height = Math.round(altura * dpr);
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, largura, altura);

  const estilo = getComputedStyle(document.documentElement);
  const corGrade = estilo.getPropertyValue("--timeline-grade").trim();
  const corTexto = estilo.getPropertyValue("--texto-suave").trim();
  const corAzul = estilo.getPropertyValue("--azul").trim();
  const corVermelho = estilo.getPropertyValue("--vermelho").trim();

  const ini = estado.janelaInicio;
  const fim = ini + estado.zoomMs;
  const x = (epoch) => ((epoch - ini) / estado.zoomMs) * largura;
  const topoFaixa = 34;
  const alturaFaixa = 38;

  // Grade + relógio (rótulos acima da faixa, como no app)
  const { ini: iniDia } = limitesDoDia();
  const passo = passoDeGrade(estado.zoomMs);
  ctx.font = "11px system-ui, sans-serif";
  ctx.textAlign = "center";
  const primeiroTick = iniDia + Math.floor((ini - iniDia) / passo.tick) * passo.tick;
  for (let t = primeiroTick; t <= fim; t += passo.tick) {
    if (t < ini) continue;
    const ehRotulo = ((t - iniDia) % passo.rotulo) === 0;
    ctx.strokeStyle = corGrade;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x(t), ehRotulo ? 22 : 27);
    ctx.lineTo(x(t), topoFaixa + alturaFaixa);
    ctx.stroke();
    if (ehRotulo) {
      ctx.fillStyle = corTexto;
      const rotulo = fmtHora(t, estado.fuso);
      const lx = Math.max(16, Math.min(largura - 16, x(t)));
      ctx.fillText(rotulo, lx, 14);
    }
  }

  // Segmentos gravados (faixas azuis)
  const doDia = segmentosDoDia();
  ctx.fillStyle = corAzul;
  for (let i = 0; i < doDia.length; i++) {
    const s = doDia[i];
    const prox = doDia[i + 1];
    const ant = doDia[i - 1];
    // Segmentos contiguos (gap de rotacao <=2s) desenham colados,
    // sem canto arredondado no meio: nada de espacinhos falsos.
    const colaProx = prox && prox.inicioEpochMs - s.fimEpochMs >= 0
      && prox.inicioEpochMs - s.fimEpochMs <= 2000;
    const colaAnt = ant && s.inicioEpochMs - ant.fimEpochMs >= 0
      && s.inicioEpochMs - ant.fimEpochMs <= 2000;
    const fimVisual = colaProx ? prox.inicioEpochMs : s.fimEpochMs;
    const x1 = Math.max(0, x(s.inicioEpochMs));
    const x2 = Math.min(largura, x(fimVisual));
    if (x2 <= x1) continue;
    const w = Math.max(2, x2 - x1);
    ctx.beginPath();
    if (ctx.roundRect && !colaProx && !colaAnt)
      ctx.roundRect(x1, topoFaixa, w, alturaFaixa, 4);
    else ctx.rect(x1, topoFaixa, w, alturaFaixa);
    ctx.fill();
  }
  mostrar($("timeline-vazia"), doDia.length === 0);

  // Borda vermelha do "gravando agora": fim do segmento mais
  // recente, se ele terminou há pouco e o aparelho está online.
  const ultimo = estado.segmentos[estado.segmentos.length - 1];
  if (ultimo && Date.now() - ultimo.fimEpochMs < 3 * 60 * 1000 &&
      ultimo.fimEpochMs >= ini && ultimo.fimEpochMs <= fim) {
    ctx.strokeStyle = corVermelho;
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(x(ultimo.fimEpochMs), topoFaixa - 4);
    ctx.lineTo(x(ultimo.fimEpochMs), topoFaixa + alturaFaixa + 4);
    ctx.stroke();
  }

  // Playhead
  if (estado.playhead != null && estado.playhead >= ini && estado.playhead <= fim) {
    const px = x(estado.playhead);
    ctx.strokeStyle = corVermelho;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(px, 20);
    ctx.lineTo(px, altura - 6);
    ctx.stroke();
    ctx.fillStyle = corVermelho;
    ctx.beginPath();
    ctx.moveTo(px - 6, 20);
    ctx.lineTo(px + 6, 20);
    ctx.lineTo(px, 29);
    ctx.closePath();
    ctx.fill();
  }
}

let redesenhoAgendado = false;
function agendarRedesenho() {
  if (redesenhoAgendado) return;
  redesenhoAgendado = true;
  requestAnimationFrame(() => { redesenhoAgendado = false; desenharTimeline(); });
}
window.addEventListener("resize", agendarRedesenho);
if (window.ResizeObserver) new ResizeObserver(agendarRedesenho).observe(canvas);

/* Toque = ir ao horário; arrastar = mover a janela. */
(function interacaoTimeline() {
  let inicioX = null, janelaInicial = null, arrastou = false;
  canvas.addEventListener("pointerdown", (e) => {
    inicioX = e.clientX;
    janelaInicial = estado.janelaInicio;
    arrastou = false;
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener("pointermove", (e) => {
    if (inicioX == null) return;
    const dx = e.clientX - inicioX;
    if (Math.abs(dx) > 5) arrastou = true;
    if (arrastou) {
      estado.navegandoLivre = true;
      estado.janelaInicio = janelaInicial - (dx / canvas.clientWidth) * estado.zoomMs;
      prenderJanela();
      agendarRedesenho();
    }
  });
  canvas.addEventListener("pointerup", (e) => {
    if (inicioX != null && !arrastou) {
      const rect = canvas.getBoundingClientRect();
      const fracao = (e.clientX - rect.left) / rect.width;
      buscarHorario(estado.janelaInicio + fracao * estado.zoomMs);
    }
    inicioX = null;
  });
  canvas.addEventListener("pointercancel", () => { inicioX = null; });
})();

/* Barra puxadora: puxar e soltar, de novo e de novo (relativa,
   com marca do centro; tocar na barra NÃO teleporta a timeline). */
(function puxador() {
  const caixa = $("puxador");
  const alca = $("puxador-alca");
  let inicioX = null, janelaInicial = null;

  caixa.addEventListener("pointerdown", (e) => {
    inicioX = e.clientX;
    janelaInicial = estado.janelaInicio;
    alca.classList.remove("soltando");
    caixa.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  caixa.addEventListener("pointermove", (e) => {
    if (inicioX == null) return;
    const largura = caixa.clientWidth;
    const dxBruto = e.clientX - inicioX;
    const limite = Math.max(0, largura / 2 - 40);
    const dx = Math.max(-limite, Math.min(limite, dxBruto));
    alca.style.left = `calc(50% + ${dx}px)`;
    // Puxar para a direita avança no tempo; cada puxada move no
    // máximo meia janela — solte e puxe de novo para ir além.
    estado.navegandoLivre = true;
    estado.janelaInicio = janelaInicial + (dxBruto / largura) * estado.zoomMs;
    prenderJanela();
    agendarRedesenho();
  });
  const soltar = () => {
    if (inicioX == null) return;
    inicioX = null;
    alca.classList.add("soltando");
    alca.style.left = "50%";
  };
  caixa.addEventListener("pointerup", soltar);
  caixa.addEventListener("pointercancel", soltar);
})();

/* ============================================================
   Reprodução: baixa o segmento (alt=media) e toca via Blob URL.
   Avança sozinho para o próximo segmento; seek dentro do
   segmento é instantâneo; entre segmentos troca o arquivo.
   ============================================================ */
const video = $("video");

function limparCacheBlobs() {
  for (const item of estado.cacheBlobs.values()) URL.revokeObjectURL(item.url);
  estado.cacheBlobs.clear();
}

async function obterBlobSegmento(seg) {
  const emCache = estado.cacheBlobs.get(seg.fileId);
  if (emCache) return emCache;
  const resp = await driveFetch(`${DRIVE_API}/${encodeURIComponent(seg.fileId)}?alt=media`);
  const blob = await resp.blob();
  const item = { blob, url: URL.createObjectURL(blob) };
  estado.cacheBlobs.set(seg.fileId, item);
  // Mantém só os últimos segmentos em memória (nunca o que está
  // tocando nem o que acabou de baixar).
  while (estado.cacheBlobs.size > 6) {
    let removido = false;
    for (const [chave, velho] of estado.cacheBlobs.entries()) {
      if (chave === seg.fileId) continue;
      if (estado.segmentoNaTela && chave === estado.segmentoNaTela) continue;
      if (estado.segmentoAtual && chave === estado.segmentoAtual.fileId) continue;
      URL.revokeObjectURL(velho.url);
      estado.cacheBlobs.delete(chave);
      removido = true;
      break;
    }
    if (!removido) break;
  }
  return item;
}

function nomeCanal(canal) {
  const c = estado.canais.find((x) => x.canal === canal);
  return `Canal ${canal}${c && c.nome ? " · " + c.nome : ""}`;
}

async function carregarSegmento(seg, deslocamentoSeg, tocar) {
  const seq = ++estado.carregandoSeq;
  estado.segmentoAtual = seg;
  estado.playhead = seg.inicioEpochMs + Math.max(0, deslocamentoSeg) * 1000;
  mostrar($("video-vazio"), false);
  $("btn-baixar").disabled = DEMO;
  atualizarRelogio();
  desenharTimeline();

  if (DEMO) {
    statusPlayback(`Demonstração: ${nomeCanal(seg.canal)}, ${fmtDataHora(seg.inicioEpochMs, estado.fuso)} — sem vídeo real.`);
    return;
  }
  if (codecEhHevc(seg.codec) && !SUPORTA_HEVC) {
    statusPlayback("Este segmento é H.265 e este navegador não declarou suporte: o vídeo pode ficar preto. Use \"Baixar segmento\" ou assista no app.");
  } else {
    statusPlayback(`${nomeCanal(seg.canal)} · ${fmtDataHora(seg.inicioEpochMs, estado.fuso)}${seg.bytes ? " · " + fmtBytes(seg.bytes) : ""}`);
  }

  mostrar($("video-carregando"), true);
  try {
    const item = await obterBlobSegmento(seg);
    if (seq !== estado.carregandoSeq) return;
    if (video.src !== item.url) video.src = item.url;
    estado.segmentoNaTela = seg.fileId;
    const aplicar = () => {
      if (seq !== estado.carregandoSeq) return;
      try { video.currentTime = Math.max(0, deslocamentoSeg); } catch (e) { /* ignora */ }
      video.playbackRate = estado.velocidade;
      if (tocar) video.play().catch(() => {});
      atualizarBotaoPlay();
    };
    if (video.readyState >= 1) aplicar();
    else video.addEventListener("loadedmetadata", aplicar, { once: true });
    // Pré-busca o próximo segmento para a troca ser rápida.
    const prox = proximoSegmento(seg);
    if (prox && !estado.cacheBlobs.has(prox.fileId)) {
      obterBlobSegmento(prox).catch(() => {});
    }
  } catch (e) {
    if (seq !== estado.carregandoSeq) return;
    if (e.message === "SESSAO_EXPIRADA") {
      erroBanner("Sua sessão do Google expirou. Entre de novo para continuar assistindo.");
      mostrar($("tela-login"), true);
      mostrar($("tela-app"), false);
    } else {
      statusPlayback("Não foi possível baixar este segmento do Drive. Confira a internet e tente de novo.");
    }
  } finally {
    if (seq === estado.carregandoSeq) mostrar($("video-carregando"), false);
  }
}

function proximoSegmento(seg) {
  const lista = segmentosDoCanal(seg.canal);
  const i = lista.findIndex((s) => s.fileId === seg.fileId && s.inicioEpochMs === seg.inicioEpochMs);
  return i >= 0 && i + 1 < lista.length ? lista[i + 1] : null;
}

function buscarHorario(epochMs) {
  estado.navegandoLivre = false;
  const lista = segmentosDoCanal(estado.canalAtual);
  if (!lista.length) return;
  let seg = lista.find((s) => epochMs >= s.inicioEpochMs && epochMs < s.fimEpochMs);
  if (seg) {
    carregarSegmento(seg, (epochMs - seg.inicioEpochMs) / 1000, true);
    return;
  }
  // Horário sem gravação (buraco): vai para o próximo segmento do dia.
  const iniDia = inicioDoDia(estado.diaAtual, estado.fuso);
  const fimDia = inicioDoDia(somarDias(estado.diaAtual, 1), estado.fuso);
  seg = lista.find((s) => s.inicioEpochMs > epochMs && s.inicioEpochMs < fimDia);
  if (seg) {
    carregarSegmento(seg, 0, true);
    statusPlayback(`Sem gravação às ${fmtHora(epochMs, estado.fuso, true)} — pulando para ${fmtHora(seg.inicioEpochMs, estado.fuso, true)}.`);
    return;
  }
  const anteriores = lista.filter((s) => s.fimEpochMs <= epochMs && s.fimEpochMs > iniDia);
  if (anteriores.length) {
    seg = anteriores[anteriores.length - 1];
    carregarSegmento(seg, 0, true);
    statusPlayback(`Sem gravação às ${fmtHora(epochMs, estado.fuso, true)} — voltando para a última gravação do dia.`);
  } else {
    estado.playhead = epochMs;
    statusPlayback("Nenhuma gravação neste dia para esta câmera.");
    desenharTimeline();
    atualizarRelogio();
  }
}

function pararVideo() {
  estado.carregandoSeq++;
  estado.segmentoAtual = null;
  estado.segmentoNaTela = null;
  video.pause();
  video.removeAttribute("src");
  video.load();
  mostrar($("video-vazio"), true);
  mostrar($("video-carregando"), false);
  $("btn-baixar").disabled = true;
  atualizarBotaoPlay();
}

function atualizarBotaoPlay() {
  $("btn-play").textContent = (!video.paused && !video.ended) ? "❚❚ Pausar" : "▶ Reproduzir";
}

$("btn-play").addEventListener("click", () => {
  if (estado.segmentoAtual && video.src) {
    if (video.paused || video.ended) video.play().catch(() => {});
    else video.pause();
    atualizarBotaoPlay();
    return;
  }
  if (estado.playhead != null) buscarHorario(estado.playhead);
});
video.addEventListener("click", () => {
  if (!video.src) return;
  if (video.paused) video.play().catch(() => {});
  else video.pause();
});
video.addEventListener("play", atualizarBotaoPlay);
video.addEventListener("pause", atualizarBotaoPlay);
video.addEventListener("error", () => {
  if (!video.src) return;
  const seg = estado.segmentoAtual;
  if (seg && codecEhHevc(seg.codec)) {
    statusPlayback("Este navegador não conseguiu tocar este vídeo H.265. Baixe o segmento ou assista no aplicativo NV-CAT / Safari / Chrome atualizado.");
  } else if (seg) {
    statusPlayback("Não foi possível tocar este segmento neste navegador. Tente baixar o arquivo.");
  }
});

video.addEventListener("timeupdate", () => {
  const seg = estado.segmentoAtual;
  // Enquanto o próximo segmento ainda baixa, o vídeo na tela é o
  // anterior: não mexer no playhead nem avançar de novo.
  if (!seg || estado.segmentoNaTela !== seg.fileId) return;
  estado.playhead = seg.inicioEpochMs + video.currentTime * 1000;
  atualizarRelogio();
  // Se o playhead sair da janela enquanto toca, a janela acompanha.
  if (!video.paused && !estado.navegandoLivre &&
      (estado.playhead > estado.janelaInicio + estado.zoomMs ||
       estado.playhead < estado.janelaInicio)) {
    estado.janelaInicio = estado.playhead - estado.zoomMs * 0.15;
    prenderJanela();
  }
  agendarRedesenho();
  // Fim real do segmento (parcial incluso): avança sem esperar o
  // "ended" de um MP4 fragmentado com duração maior que a real.
  if (!video.paused && seg.duracaoMs > 0 &&
      video.currentTime * 1000 >= seg.duracaoMs - 60) {
    avancarSegmento();
  }
});
video.addEventListener("ended", avancarSegmento);

let avancando = false;
function avancarSegmento() {
  const seg = estado.segmentoAtual;
  if (!seg || avancando || estado.segmentoNaTela !== seg.fileId) return;
  avancando = true;
  setTimeout(() => { avancando = false; }, 400);
  const prox = proximoSegmento(seg);
  if (!prox) {
    statusPlayback("Fim das gravações disponíveis na nuvem para esta câmera.");
    atualizarBotaoPlay();
    return;
  }
  const diaProx = diaNoFuso(prox.inicioEpochMs, estado.fuso);
  if (diaProx !== estado.diaAtual) {
    estado.diaAtual = diaProx;
    sincronizarInputDia();
  }
  carregarSegmento(prox, 0, true);
  if (!estado.navegandoLivre &&
      (prox.inicioEpochMs < estado.janelaInicio ||
       prox.inicioEpochMs > estado.janelaInicio + estado.zoomMs)) {
    centralizarJanelaNoPlayhead();
  }
}

function atualizarRelogio() {
  $("relogio").textContent =
    estado.playhead != null ? fmtHora(estado.playhead, estado.fuso, true) : "--:--:--";
}

document.querySelectorAll("[data-velocidade]").forEach((b) => {
  b.addEventListener("click", () => {
    document.querySelectorAll("[data-velocidade]").forEach((x) => x.classList.remove("ativo"));
    b.classList.add("ativo");
    estado.velocidade = Number(b.dataset.velocidade);
    video.playbackRate = estado.velocidade;
  });
});


/* Tela cheia: abre o vídeo em tela cheia e gira pra horizontal quando o
   aparelho permite (Android/Chrome). No iPhone usa o fullscreen nativo. */
async function alternarTelaCheia() {
  const wrap = document.querySelector(".video-wrap");
  const video = $("video");
  try {
    if (document.fullscreenElement) {
      await document.exitFullscreen();
      return;
    }
    if (wrap && wrap.requestFullscreen) {
      await wrap.requestFullscreen();
      if (screen.orientation && screen.orientation.lock) {
        try { await screen.orientation.lock("landscape"); } catch (e) { /* alguns navegadores nao deixam */ }
      }
    } else if (video && video.webkitEnterFullscreen) {
      video.webkitEnterFullscreen();
    }
  } catch (e) { /* ignora: fullscreen e opcional */ }
}
document.addEventListener("fullscreenchange", () => {
  if (!document.fullscreenElement && screen.orientation && screen.orientation.unlock) {
    try { screen.orientation.unlock(); } catch (e) { /* ignora */ }
  }
});
const btnTelaCheia = $("btn-tela-cheia");
if (btnTelaCheia) btnTelaCheia.addEventListener("click", alternarTelaCheia);
const videoEl = $("video");
if (videoEl) videoEl.addEventListener("dblclick", alternarTelaCheia);

$("btn-baixar").addEventListener("click", async () => {
  const seg = estado.segmentoAtual;
  if (!seg || DEMO) return;
  try {
    mostrar($("video-carregando"), true);
    const item = await obterBlobSegmento(seg);
    const p = partesNoFuso(seg.inicioEpochMs, estado.fuso);
    const nome = `NV-CAT_canal${seg.canal}_${p.year}-${p.month}-${p.day}_${p.hour}-${p.minute}-${p.second}.mp4`;
    const a = document.createElement("a");
    a.href = item.url;
    a.download = nome;
    document.body.appendChild(a);
    a.click();
    a.remove();
  } catch (e) {
    statusPlayback("Não foi possível baixar o segmento agora.");
  } finally {
    mostrar($("video-carregando"), false);
  }
});

/* ============================================================
   Demonstração (?demo=1): dados falsos para ver a interface
   sem login. Não é ligada em nenhum botão do site.
   ============================================================ */
function carregarDemo() {
  const fuso = "America/Belem";
  const hoje = diaNoFuso(Date.now(), fuso);
  const iniDia = inicioDoDia(hoje, fuso);
  const segmentos = [];
  const gerar = (canal, codec, blocos) => {
    for (const [hIni, hFim] of blocos) {
      for (let t = iniDia + hIni * 3600e3; t < iniDia + hFim * 3600e3; t += 60e3) {
        segmentos.push({
          canal, inicioEpochMs: t, fimEpochMs: t + 60e3, duracaoMs: 60e3,
          fileId: `demo-${canal}-${t}`, bytes: 4_500_000, codec,
        });
      }
    }
  };
  gerar(1, "h265", [[0, 5.5], [6, 12], [12.25, 18], [19, 23.5]]);
  gerar(2, "h264", [[7, 11], [13, 22]]);
  // Demonstração começa com o servidor local DESLIGADO (o padrão):
  // toque em "Ativar site local" para ver a espera e a confirmação.
  estado.presenca = normalizarPresenca({
    localUrl: "http://192.168.0.10:8080",
    online: false,
    updatedAtEpochMs: Date.now() - 2 * 3600 * 1000,
    timezone: fuso,
    channels: [{ canal: 1, nome: "Frente" }, { canal: 2, nome: "Quintal" }],
    aparelho: "Aparelho de demonstração",
    appVersion: "0.54",
  });
  estado.indice = normalizarIndice({
    fuso,
    canais: [{ canal: 1, nome: "Frente" }, { canal: 2, nome: "Quintal" }],
    segmentos,
  });
  aplicarDados();
}

/* ---------------- Início ---------------- */
initGoogle();
if (DEMO) {
  mostrar($("banner-demo"), true);
  mostrar($("tela-login"), false);
  mostrar($("tela-app"), true);
  mostrar($("btn-atualizar"), true);
  mostrarEscolha();
  carregarDados();
}
