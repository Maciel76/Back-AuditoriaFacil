import assert from "node:assert/strict";
import { mkdtemp, rm, rmdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { useMultiFileAuthState } from "@whiskeysockets/baileys";

test("restaura pareamento em volume persistente com uma única conexão por loja", async (t) => {
  const pasta = await mkdtemp(path.join(os.tmpdir(), "flashhub-wa-"));
  const pastaLoja = path.join(pasta, "loja-teste");
  const configAnterior = process.env.WHATSAPP_SESSOES_DIR;
  process.env.WHATSAPP_SESSOES_DIR = pasta;
  t.after(async () => {
    if (configAnterior === undefined) delete process.env.WHATSAPP_SESSOES_DIR;
    else process.env.WHATSAPP_SESSOES_DIR = configAnterior;
    await rm(path.join(pastaLoja, "creds.json"), { force: true });
    await rm(path.join(pasta, ".restauracao.lock"), { force: true });
    await rmdir(pastaLoja);
    await rmdir(pasta);
  });

  const { state, saveCreds } = await useMultiFileAuthState(pastaLoja);
  state.creds.registered = true;
  await saveCreds();

  const { WhatsappLojaService, SESSOES_DIR } = await import("../src/services/whatsappService.js");
  const { garantirSessao, restaurarSessoes } = await import("../src/services/whatsappManager.js");
  assert.equal(SESSOES_DIR, pasta);

  const iniciando = Promise.withResolvers();
  const liberar = Promise.withResolvers();
  let sockets = 0;
  t.mock.method(WhatsappLojaService.prototype, "initialize", async function () {
    sockets++;
    this._inicializando = true;
    this._inicializandoEm = Date.now();
    iniciando.resolve(this);
    await liberar.promise;
    const restaurado = await useMultiFileAuthState(this.sessionPath);
    assert.equal(restaurado.state.creds.registered, true);
    assert.equal(restaurado.state.creds.registrationId, state.creds.registrationId);
    this.conectado = true;
    this._inicializando = false;
  });

  const restauracao = restaurarSessoes();
  const restaurando = await iniciando.promise;
  const sessao = await garantirSessao("loja-teste");
  liberar.resolve();

  assert.equal(sessao, restaurando);
  assert.equal(await restauracao, 1);
  assert.equal(sockets, 1);
  assert.equal(sessao.getStatus().status, "connected");
});
