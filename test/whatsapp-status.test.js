import test from "node:test";
import assert from "node:assert/strict";
import { WhatsappLojaService } from "../src/services/whatsappService.js";
import { WhatsappConexao } from "../src/models/WhatsappConexao.js";
import { WhatsappGrupo } from "../src/models/WhatsappGrupo.js";
import {
  garantirSessao,
  desconectarSessao,
  obterSessao,
} from "../src/services/whatsappManager.js";

/** Nenhum destes testes fala com o Mongo: só o que foi gravado importa. */
function semBanco(t) {
  const gravacoes = [];
  t.mock.method(WhatsappConexao, "updateOne", async (_filtro, update) => {
    gravacoes.push(update?.$set || {});
  });
  t.mock.method(WhatsappGrupo, "deleteMany", async () => ({}));
  return gravacoes;
}

/** Socket morto, do jeito que ficava pendurado no objeto depois de uma queda. */
function socketFalso() {
  const estado = { encerrado: false };
  estado.socket = {
    ev: { removeAllListeners() {} },
    end() {
      estado.encerrado = true;
    },
    ws: { close() {} },
  };
  return estado;
}

test("status considera reconexão agendada e patrulha da sessão", () => {
  const sessao = new WhatsappLojaService("teste-status-sem-rede");
  assert.equal(sessao.getStatus().status, "disconnected");
  sessao._reconnectTimer = {};
  assert.equal(sessao.getStatus().status, "connecting");
  sessao._reconnectTimer = null;
  sessao._patrolTimer = {};
  assert.equal(sessao.getStatus().status, "connecting");
  sessao.conectado = true;
  assert.equal(sessao.getStatus().status, "connected");
  sessao.conectado = false;
  sessao._patrolTimer = null;
  assert.equal(sessao.getStatus().status, "disconnected");
});

test("tentativa de conexão travada não prende a tela em 'conectando'", () => {
  const sessao = new WhatsappLojaService("teste-status-travado");

  // Tentativa recém-iniciada: é legítimo mostrar "conectando".
  sessao._inicializando = true;
  sessao._inicializandoEm = Date.now();
  assert.equal(sessao.getStatus().status, "connecting");

  // Tentativa que subiu e nunca respondeu (rede caiu no meio do handshake).
  // Contar isso como "conectando" para sempre era o que escondia os botões de
  // ação e deixava a loja sem saída.
  sessao._inicializandoEm = Date.now() - 10 * 60 * 1000;
  assert.equal(sessao.getStatus().status, "disconnected");
});

test("reiniciar derruba o socket morto e começa outra tentativa", async (t) => {
  semBanco(t);
  const sessao = new WhatsappLojaService("teste-reiniciar");
  const falso = socketFalso();
  sessao.socket = falso.socket;
  sessao.qrCode = "data:image/png;base64,qr-vencido";
  sessao._inicializando = true;
  sessao._inicializandoEm = Date.now();
  sessao._tentativas = 5;

  let tentativas = 0;
  t.mock.method(WhatsappLojaService.prototype, "initialize", async () => {
    tentativas++;
    return true;
  });

  await sessao.reiniciar();

  assert.equal(falso.encerrado, true, "o socket antigo precisa morrer");
  assert.equal(sessao.socket, null);
  assert.equal(sessao.qrCode, null, "QR vencido não pode ficar na tela");
  assert.equal(sessao._inicializando, false);
  assert.equal(sessao._tentativas, 0);
  assert.equal(tentativas, 1, "a nova tentativa precisa realmente começar");
});

test("conectar com sessão existente e caída gera nova tentativa", async (t) => {
  semBanco(t);
  let tentativas = 0;
  t.mock.method(WhatsappLojaService.prototype, "initialize", async () => {
    tentativas++;
    return true;
  });

  const loja = "teste-garantir-sessao";
  const primeira = await garantirSessao(loja);
  assert.equal(tentativas, 1);

  // Socket morto pendurado no objeto: era exatamente o caso em que o clique em
  // "Conectar"/"Gerar novo QR" não produzia nada.
  const falso = socketFalso();
  primeira.socket = falso.socket;
  primeira.qrCode = "data:image/png;base64,qr-vencido";

  const segunda = await garantirSessao(loja);
  assert.equal(segunda, primeira, "é a mesma sessão da loja");
  assert.equal(tentativas, 2, "o clique precisa virar uma tentativa nova");
  assert.equal(segunda.socket, null);
  assert.equal(segunda.qrCode, null);

  await desconectarSessao(loja);
  assert.equal(obterSessao(loja), null, "sessão desconectada sai do mapa");
});

test("desconectar funciona mesmo com o socket já quebrado", async (t) => {
  const gravacoes = semBanco(t);
  const sessao = new WhatsappLojaService("teste-desconectar");
  sessao.conectado = true;
  sessao.qrCode = "data:image/png;base64,qr-vencido";
  sessao._tentativas = 3;
  sessao.socket = {
    ev: {
      removeAllListeners() {
        throw new Error("emissor já estava morto");
      },
    },
    end() {
      throw new Error("socket já estava fechado");
    },
  };

  await sessao.disconnect();

  assert.equal(sessao.socket, null);
  assert.equal(sessao.conectado, false);
  assert.equal(sessao.qrCode, null);
  assert.equal(sessao._tentativas, 0);
  assert.equal(sessao.getStatus().status, "disconnected");
  assert.ok(gravacoes.some((g) => g.status === "disconnected"));
});

test("desvincular não fica pendurado quando o WhatsApp não responde", async (t) => {
  const gravacoes = semBanco(t);
  const sessao = new WhatsappLojaService("teste-logout-sem-resposta");
  sessao.conectado = true;
  const falso = socketFalso();
  // `logout()` fala com o servidor do WhatsApp: sem rede, não responde nunca.
  sessao.socket = { ...falso.socket, logout: () => new Promise(() => {}) };

  t.mock.timers.enable({ apis: ["setTimeout"] });
  const encerrando = sessao.logout();
  t.mock.timers.tick(10_000);
  await encerrando;
  t.mock.timers.reset();

  assert.equal(sessao.socket, null);
  assert.equal(sessao.conectado, false);
  assert.equal(sessao.getStatus().status, "disconnected");
  assert.ok(
    gravacoes.some((g) => g.status === "disconnected" && g.phoneNumber === ""),
    "a ficha precisa terminar desconectada e sem número",
  );
});
