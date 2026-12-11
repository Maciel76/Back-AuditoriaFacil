import fs from "node:fs";
import path from "node:path";

import {
  WhatsappLojaService,
  SESSOES_DIR,
} from "./whatsappService.js";
import { WhatsappConexao, STATUS_CONEXAO } from "../models/WhatsappConexao.js";
import { WhatsappGrupo } from "../models/WhatsappGrupo.js";

/**
 * Sessões vivas em memória, uma por loja (chave = lojaId em string).
 *
 * O socket do Baileys não sobrevive a um restart do processo, mas as
 * credenciais em `backend/sessions/<lojaId>` sim — por isso o boot reabre
 * sozinho tudo que já estava pareado, senão a loja teria que ler o QR de novo
 * a cada deploy.
 */
const sessoes = new Map();

export function obterSessao(lojaId) {
  return sessoes.get(String(lojaId)) || null;
}

export function obterSessaoConectada(lojaId) {
  const sessao = obterSessao(lojaId);
  return sessao?.conectado ? sessao : null;
}

function pastaDaSessao(lojaId) {
  return path.join(SESSOES_DIR, String(lojaId));
}

/**
 * Existe pareamento salvo em disco para esta loja?
 *
 * A tela usa isso para saber se o próximo clique vai reconectar sozinho ou
 * pedir QR — e para continuar oferecendo "Desvincular" mesmo quando nenhuma
 * sessão está viva na memória (depois de um restart, por exemplo).
 */
export function temPareamentoSalvo(lojaId) {
  try {
    return fs.existsSync(path.join(pastaDaSessao(lojaId), "creds.json"));
  } catch {
    return false;
  }
}

function apagarPastaDaSessao(lojaId) {
  const dir = pastaDaSessao(lojaId);
  try {
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, {
        recursive: true,
        force: true,
        maxRetries: 3,
        retryDelay: 150,
      });
    }
  } catch (err) {
    console.warn(
      `[WA ${lojaId}] não foi possível apagar a pasta da sessão: ${err.message}`,
    );
  }
}

/**
 * Devolve a sessão da loja, criando (e inicializando) se ainda não existir.
 *
 * `forcarNovoQr` descarta o pareamento salvo e começa do zero. Sem ele, uma
 * sessão que existe mas NÃO está conectada é reiniciada: é o que faz os botões
 * "Conectar" e "Gerar novo QR" responderem sempre. Antes, bastava um socket
 * morto pendurado no objeto para o clique não produzir QR nenhum.
 */
export async function garantirSessao(lojaId, { forcarNovoQr = false } = {}) {
  const chave = String(lojaId);
  let sessao = sessoes.get(chave);

  if (sessao && forcarNovoQr) {
    await sessao.disconnect().catch((err) =>
      console.warn(`[WA ${chave}] erro ao encerrar antes do novo QR: ${err.message}`),
    );
    sessoes.delete(chave);
    sessao = null;
  }

  if (forcarNovoQr) apagarPastaDaSessao(chave);

  if (!sessao) {
    sessao = new WhatsappLojaService(chave);
    sessoes.set(chave, sessao);
    try {
      await sessao.initialize();
    } catch (err) {
      // Sessão que nem conseguiu subir não pode ficar no mapa: ela bloquearia
      // a próxima tentativa do usuário.
      sessoes.delete(chave);
      throw err;
    }
    return sessao;
  }

  if (
    sessao.conectado ||
    (sessao.temSessaoSalva && sessao.getStatus().status === STATUS_CONEXAO.CONECTANDO)
  ) {
    return sessao;
  }

  await sessao.reiniciar();
  return sessao;
}

/** Fecha o socket da loja mantendo o pareamento. Nunca deixa sessão travada. */
export async function desconectarSessao(lojaId) {
  const chave = String(lojaId);
  const sessao = sessoes.get(chave);
  // Sai do mapa primeiro: mesmo que o encerramento dê errado, o próximo
  // "Conectar" começa de um objeto limpo em vez de bater no socket quebrado.
  sessoes.delete(chave);

  if (sessao) {
    await sessao.disconnect().catch((err) =>
      console.warn(`[WA ${chave}] desconexão não terminou limpa: ${err.message}`),
    );
    return;
  }

  await WhatsappConexao.updateOne(
    { loja: chave },
    { $set: { status: STATUS_CONEXAO.DESCONECTADO, qrCode: null, ultimoErro: "" } },
  ).catch(() => {});
}

/** Desvincula o número: logout no celular, sessão apagada e ficha limpa. */
export async function encerrarSessao(lojaId) {
  const chave = String(lojaId);
  const sessao = sessoes.get(chave);
  sessoes.delete(chave);

  if (sessao) {
    await sessao.logout().catch((err) =>
      console.warn(`[WA ${chave}] desvinculação não terminou limpa: ${err.message}`),
    );
  }

  // Confere o disco mesmo quando havia sessão viva: se o logout não conseguiu
  // apagar (arquivo em uso, por exemplo), o creds.json que sobra reconectaria
  // sozinho no próximo boot e o número voltaria "do nada".
  apagarPastaDaSessao(chave);

  await WhatsappConexao.updateOne(
    { loja: chave },
    {
      $set: {
        status: STATUS_CONEXAO.DESCONECTADO,
        qrCode: null,
        phoneNumber: "",
        ultimoErro: "",
      },
    },
  ).catch(() => {});
  await WhatsappGrupo.deleteMany({ loja: chave }).catch(() => {});
}

const ARQUIVO_TRAVA = path.join(SESSOES_DIR, ".restauracao.lock");

function processoVivo(pid) {
  if (!pid || pid === process.pid) return false;
  try {
    // Sinal 0 não mata nada: só pergunta se o processo existe.
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM = existe, mas é de outro usuário. Ainda conta como vivo.
    return err?.code === "EPERM";
  }
}

/**
 * Impede que duas instâncias reabram as MESMAS sessões automaticamente.
 *
 * Dois sockets na mesma sessão do WhatsApp se derrubam (erro 440) e, quando a
 * disputa azeda, o WhatsApp encerra o pareamento de vez — aí só resta ler o QR
 * outra vez. A trava guarda o PID de quem restaurou; se aquele processo ainda
 * está de pé, o segundo sobe sem tocar nas sessões.
 */
function tentarTravarRestauracao() {
  try {
    fs.mkdirSync(SESSOES_DIR, { recursive: true });

    if (fs.existsSync(ARQUIVO_TRAVA)) {
      const dono = JSON.parse(fs.readFileSync(ARQUIVO_TRAVA, "utf8"));
      if (processoVivo(dono?.pid)) {
        console.warn(
          `[WA] sessões já restauradas pelo processo ${dono.pid}; esta instância não vai reabri-las. ` +
            "Rodar duas instâncias sobre a mesma pasta sessions/ derruba o pareamento.",
        );
        return false;
      }
    }

    fs.writeFileSync(
      ARQUIVO_TRAVA,
      JSON.stringify({ pid: process.pid, em: new Date().toISOString() }),
    );
    const soltar = () => {
      try {
        const dono = JSON.parse(fs.readFileSync(ARQUIVO_TRAVA, "utf8"));
        if (dono?.pid === process.pid) fs.rmSync(ARQUIVO_TRAVA, { force: true });
      } catch {
        /* nada a soltar */
      }
    };
    process.once("exit", soltar);
    process.once("SIGINT", () => { soltar(); process.exit(0); });
    process.once("SIGTERM", () => { soltar(); process.exit(0); });
    return true;
  } catch (err) {
    console.warn(`[WA] não foi possível checar a trava de restauração: ${err.message}`);
    return true;
  }
}

/**
 * Reabre no boot as sessões que já tinham credenciais salvas.
 *
 * Nunca lança: uma loja com sessão corrompida não pode impedir a API de subir.
 */
export async function restaurarSessoes() {
  if (!fs.existsSync(SESSOES_DIR)) return 0;
  if (!tentarTravarRestauracao()) return 0;

  const pastas = fs
    .readdirSync(SESSOES_DIR, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith("."))
    .map((e) => e.name)
    .filter((nome) =>
      fs.existsSync(path.join(SESSOES_DIR, nome, "creds.json")),
    );

  let restauradas = 0;
  for (const lojaId of pastas) {
    if (sessoes.has(lojaId)) continue;
    try {
      await garantirSessao(lojaId);
      restauradas++;
    } catch (err) {
      console.warn(
        `[WA] não foi possível restaurar a sessão da loja ${lojaId}: ${err.message}`,
      );
    }
  }

  if (restauradas) {
    console.log(`[WA] ${restauradas} sessão(ões) restaurada(s) no boot`);
  }
  return restauradas;
}

export function statusEmMemoria(lojaId) {
  return obterSessao(lojaId)?.getStatus() || null;
}
