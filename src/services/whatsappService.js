import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  isJidGroup,
} from "@whiskeysockets/baileys";
import { Boom } from "@hapi/boom";
import QRCode from "qrcode";
import pino from "pino";

import { WhatsappConexao, STATUS_CONEXAO } from "../models/WhatsappConexao.js";
import { WhatsappGrupo } from "../models/WhatsappGrupo.js";
import { env } from "../config/env.js";

const logger = pino({ level: "silent" });

/**
 * Código que o WhatsApp devolve quando outro socket assume a mesma sessão.
 *
 * Não é queda: é disputa. Reconectar na hora só faz os dois se derrubarem em
 * looping, então este caso tem espera própria, bem mais longa.
 */
const CONEXAO_TROCADA = 440;
const ESPERA_PATRULHA_MS = 2 * 60 * 1000;
const MAX_TROCAS = 10;

/**
 * Prazo de uma tentativa de conexão.
 *
 * `initialize()` recusa chamadas enquanto uma tentativa está em andamento,
 * senão dois sockets subiriam na mesma sessão. Só que uma tentativa pode
 * travar no meio (rede que cai durante o handshake, DNS sem resposta) e aí a
 * recusa valia para sempre: o botão "Conectar" virava clique morto e a tela
 * ficava presa num QR vencido. Passado este prazo, a tentativa é considerada
 * perdida e uma nova pode começar.
 */
const TRAVA_INICIALIZACAO_MS = 90_000;

/** `logout()` conversa com o servidor do WhatsApp; sem rede ele não responde. */
const ESPERA_LOGOUT_MS = 8_000;

/** Consulta da versão do protocolo: é só um palpite melhor, não vale travar. */
const ESPERA_VERSAO_MS = 8_000;

const BACKEND_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);

export const SESSOES_DIR = path.resolve(BACKEND_ROOT, env.whatsappSessoesDir);

/**
 * Conexão de WhatsApp de UMA loja, só para envio.
 *
 * É uma versão enxuta do serviço do painel de automação: aqui não existe
 * recebimento, bot nem histórico de conversa — o FlashHub só precisa parear o
 * número, listar os grupos e mandar imagem. Emite "qr", "status" e "grupos"
 * para a tela acompanhar por SSE.
 */
export class WhatsappLojaService extends EventEmitter {
  constructor(lojaId) {
    super();
    this.lojaId = String(lojaId);
    this.socket = null;
    this.qrCode = null;
    this.conectado = false;
    this.sessionPath = path.join(SESSOES_DIR, this.lojaId);
    this._inicializando = false;
    this._inicializandoEm = 0;
    this._tentativas = 0;
    this._maxTentativas = 5;
    this._reconnectTimer = null;
    this._encerrandoDeProposito = false;
    // Último recado para a tela: o banco também guarda, mas a memória é quem
    // sabe o estado de agora (depois de um restart a ficha está velha).
    this._ultimoErro = "";
    // 440 = "connection replaced": outro socket assumiu esta mesma sessão
    // (segunda instância do backend, WhatsApp Web aberto no PC...). Tratado
    // à parte do erro comum, com patrulha lenta — ver `_tratarConexaoTrocada`.
    this._patrolTimer = null;
    this._trocas = 0;
  }

  get temSessaoSalva() {
    return fs.existsSync(path.join(this.sessionPath, "creds.json"));
  }

  async _salvarFicha(patch) {
    if (typeof patch.ultimoErro === "string") this._ultimoErro = patch.ultimoErro;
    await WhatsappConexao.updateOne(
      { loja: this.lojaId },
      { $set: patch },
      { upsert: true },
    ).catch((err) =>
      console.warn(
        `[WA ${this.lojaId}] não foi possível gravar a ficha: ${err.message}`,
      ),
    );
  }

  /**
   * Derruba o socket atual por completo e devolve se havia algum.
   *
   * Socket morto pendurado no objeto era o que impedia um novo pareamento: o
   * gerenciador via `this.socket` preenchido e concluía que a sessão estava de
   * pé, então o clique em "Gerar novo QR" não fazia nada.
   */
  async _fecharSocket() {
    const socket = this.socket;
    this.socket = null;
    this.conectado = false;
    if (!socket) return false;

    try {
      socket.ev?.removeAllListeners?.();
    } catch {
      /* emissor já estava limpo */
    }
    try {
      socket.end?.(undefined);
    } catch {
      /* socket já estava morto */
    }
    try {
      socket.ws?.close?.();
    } catch {
      /* websocket já estava fechado */
    }
    return true;
  }

  _pararTimers() {
    if (this._reconnectTimer) clearTimeout(this._reconnectTimer);
    this._reconnectTimer = null;
    this._pararPatrulha();
  }

  /**
   * Deixa a sessão num estado em que a tela consegue agir de novo.
   *
   * Sem socket pendurado, sem QR vencido, sem timer e sem trava — é o que
   * garante que "Conectar", "Desconectar" e "Gerar novo QR" sempre respondam.
   */
  async _encerrarComoDesconectado(patch = {}) {
    this._pararTimers();
    await this._fecharSocket();
    this._inicializando = false;
    this._inicializandoEm = 0;
    this.qrCode = null;
    await this._salvarFicha({
      status: STATUS_CONEXAO.DESCONECTADO,
      qrCode: null,
      ...patch,
    });
    this.emit("status", STATUS_CONEXAO.DESCONECTADO);
  }

  /**
   * Versão do protocolo que o socket anuncia.
   *
   * `fetchLatestBaileysVersion` vai à internet e, sem resposta, fica
   * pendurada: era um dos jeitos de a conexão travar em "conectando" sem nunca
   * mostrar QR. Com prazo e plano B (a versão embutida no Baileys), a conexão
   * sempre começa.
   */
  async _versaoBaileys() {
    try {
      const resultado = await Promise.race([
        fetchLatestBaileysVersion(),
        new Promise((_, reject) =>
          setTimeout(
            () => reject(new Error("tempo esgotado")),
            ESPERA_VERSAO_MS,
          ),
        ),
      ]);
      if (Array.isArray(resultado?.version) && resultado.version.length) {
        return resultado.version;
      }
    } catch (err) {
      console.warn(
        `[WA ${this.lojaId}] não deu para checar a versão do WhatsApp (${err.message}); usando a embutida`,
      );
    }
    return null;
  }

  async initialize() {
    if (this._inicializando) {
      const parado = Date.now() - this._inicializandoEm;
      if (parado < TRAVA_INICIALIZACAO_MS) return true;
      console.warn(
        `[WA ${this.lojaId}] tentativa anterior travou há ${Math.round(parado / 1000)}s; começando outra`,
      );
    }

    this._inicializando = true;
    this._inicializandoEm = Date.now();
    this._encerrandoDeProposito = false;
    // QR da tentativa anterior não vale mais: deixar na tela faz o usuário
    // ler um código que o celular vai recusar.
    this.qrCode = null;

    try {
      fs.mkdirSync(this.sessionPath, { recursive: true });

      const { state, saveCreds } = await useMultiFileAuthState(
        this.sessionPath,
      );
      const version = await this._versaoBaileys();

      // Socket antigo precisa morrer por completo antes do novo subir, senão o
      // WhatsApp derruba os dois (erro 440, "connection replaced").
      if (await this._fecharSocket()) {
        await new Promise((r) => setTimeout(r, 2000));
      }

      this.socket = makeWASocket({
        ...(version ? { version } : {}),
        auth: state,
        logger,
        browser: ["FlashHub", "Chrome", "1.0.0"],
        defaultQueryTimeoutMs: 60_000,
        connectTimeoutMs: 60_000,
        qrTimeout: 60_000,
        syncFullHistory: false,
        markOnlineOnConnect: false,
        getMessage: async () => ({ conversation: "" }),
      });

      this.socket.ev.on("creds.update", saveCreds);

      this.socket.ev.on("connection.update", async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
          try {
            this.qrCode = await QRCode.toDataURL(qr);
            this.emit("qr", this.qrCode);
            // QR na mão significa que a tentativa está saudável: o erro da
            // tentativa anterior não pode continuar aparecendo na tela.
            await this._salvarFicha({
              status: STATUS_CONEXAO.CONECTANDO,
              qrCode: this.qrCode,
              ultimoErro: "",
            });
          } catch (err) {
            console.error(
              `[WA ${this.lojaId}] falha ao gerar QR: ${err.message}`,
            );
          }
        }

        if (connection === "open") {
          this.conectado = true;
          this.qrCode = null;
          this._inicializando = false;
          this._inicializandoEm = 0;
          this._tentativas = 0;
          this._trocas = 0;
          this._pararTimers();

          const waJid = this.socket?.user?.id || "";
          const phoneNumber = waJid ? waJid.split(":")[0].split("@")[0] : "";

          console.log(
            `[WA ${this.lojaId}] conectado (${phoneNumber || "número desconhecido"})`,
          );

          await this._salvarFicha({
            status: STATUS_CONEXAO.CONECTADO,
            qrCode: null,
            phoneNumber,
            ultimaConexaoEm: new Date(),
            ultimoErro: "",
          });
          this.emit("status", STATUS_CONEXAO.CONECTADO);

          // A lista de grupos é o que a tela precisa logo depois do pareamento.
          this.sincronizarGrupos()
            .then((total) => this.emit("grupos", total))
            .catch(() => {});
        }

        if (connection === "close") {
          const statusCode = new Boom(lastDisconnect?.error)?.output
            ?.statusCode;
          const esperavaLeitura = !!this.qrCode;

          this.conectado = false;
          this._inicializando = false;
          this._inicializandoEm = 0;
          // Qualquer fechamento invalida o código que está na tela.
          this.qrCode = null;

          if (this._encerrandoDeProposito) return;

          // 515 é o passo normal logo depois que o celular lê o QR: o WhatsApp
          // pede para subir o socket outra vez. Não é queda, então não gasta
          // tentativa nem assusta o usuário.
          if (statusCode === DisconnectReason.restartRequired) {
            console.log(
              `[WA ${this.lojaId}] WhatsApp pediu para reabrir o socket (passo normal do pareamento)`,
            );
            await this._salvarFicha({
              status: STATUS_CONEXAO.CONECTANDO,
              qrCode: null,
              ultimoErro: "",
            });
            this.emit("status", STATUS_CONEXAO.CONECTANDO);
            this._agendarNovaTentativa(1000);
            return;
          }

          if (statusCode === DisconnectReason.loggedOut) {
            console.log(`[WA ${this.lojaId}] número deslogou`);
            this.limparSessaoLocal();
            await WhatsappGrupo.deleteMany({ loja: this.lojaId }).catch(
              () => {},
            );
            await this._encerrarComoDesconectado({
              phoneNumber: "",
              ultimoErro:
                "O aparelho foi desconectado pelo celular. Leia o QR Code outra vez para reconectar.",
            });
            return;
          }

          if (statusCode === DisconnectReason.badSession) {
            console.warn(`[WA ${this.lojaId}] sessão corrompida; apagando`);
            this.limparSessaoLocal();
            await this._encerrarComoDesconectado({
              phoneNumber: "",
              ultimoErro:
                "A sessão salva ficou inválida e foi apagada. Leia o QR Code outra vez.",
            });
            return;
          }

          if (statusCode === CONEXAO_TROCADA) {
            await this._tratarConexaoTrocada();
            return;
          }

          // QR vencido sem ninguém ler: não vale ficar gerando código no vazio
          // por minutos. A tela volta para "Conectar" com o aviso e o próximo
          // clique gera um código novo de verdade.
          if (esperavaLeitura && !this.temSessaoSalva) {
            console.log(
              `[WA ${this.lojaId}] QR Code expirou sem leitura (código ${statusCode ?? "?"})`,
            );
            await this._encerrarComoDesconectado({
              ultimoErro:
                "O QR Code expirou sem ser lido. Clique em Conectar WhatsApp para gerar um novo.",
            });
            return;
          }

          if (this._tentativas < this._maxTentativas) {
            this._tentativas++;
            const espera = Math.min(3000 * this._tentativas, 30_000);
            console.log(
              `[WA ${this.lojaId}] conexão caiu (${statusCode}). Nova tentativa em ${espera}ms (${this._tentativas}/${this._maxTentativas})`,
            );
            await this._salvarFicha({
              status: STATUS_CONEXAO.CONECTANDO,
              qrCode: null,
              ultimoErro: `Conexão caiu (código ${statusCode ?? "?"}). Tentando reconectar (${this._tentativas}/${this._maxTentativas}).`,
            });
            this.emit("status", STATUS_CONEXAO.CONECTANDO);
            this._agendarNovaTentativa(espera);
            return;
          }

          console.log(`[WA ${this.lojaId}] desistindo de reconectar`);
          await this._encerrarComoDesconectado({
            ultimoErro: `Não foi possível reconectar (código ${statusCode ?? "?"}). Clique em Conectar WhatsApp para tentar de novo.`,
          });
        }
      });

      // Renomear grupo no celular precisa refletir na lista de destinos.
      this.socket.ev.on("groups.update", async (updates) => {
        for (const meta of updates || []) {
          if (!meta?.id || !meta.subject) continue;
          await WhatsappGrupo.updateOne(
            { loja: this.lojaId, jid: meta.id },
            { $set: { nome: String(meta.subject) } },
          ).catch(() => {});
        }
      });

      return true;
    } catch (err) {
      console.error(`[WA ${this.lojaId}] erro ao inicializar: ${err.message}`);
      await this._encerrarComoDesconectado({ ultimoErro: err.message });
      throw err;
    }
  }

  /** Reabre o socket depois de uma espera, sem empilhar timers. */
  _agendarNovaTentativa(espera) {
    if (this._reconnectTimer) clearTimeout(this._reconnectTimer);
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      this.initialize().catch((err) =>
        console.error(
          `[WA ${this.lojaId}] falha ao reconectar: ${err.message}`,
        ),
      );
    }, espera);
    this._reconnectTimer.unref?.();
  }

  /**
   * Derruba a tentativa atual e começa outra, mantendo o pareamento salvo.
   *
   * É o que os botões "Conectar" e "Gerar novo QR" precisam: antes, qualquer
   * socket morto ainda pendurado no objeto (ou uma trava de inicialização que
   * nunca foi solta) fazia o clique não produzir nada.
   */
  async reiniciar() {
    this._pararTimers();
    this._encerrandoDeProposito = true;
    const tinhaSocket = await this._fecharSocket();
    this._encerrandoDeProposito = false;
    this._inicializando = false;
    this._inicializandoEm = 0;
    this._tentativas = 0;
    this._trocas = 0;
    this.qrCode = null;
    if (tinhaSocket) await new Promise((r) => setTimeout(r, 1500));
    return this.initialize();
  }

  /**
   * Reage ao 440 sem entrar em cabo de guerra com o outro socket.
   *
   * O pareamento continua válido, então o status fica em "connecting" (e não
   * "disconnected", que faria a tela pedir um QR desnecessário) e a volta é
   * tentada de dois em dois minutos. Se nem assim voltar, é porque a outra
   * ponta veio para ficar — aí desiste e avisa.
   */
  async _tratarConexaoTrocada() {
    this._trocas++;

    if (this._trocas > MAX_TROCAS) {
      console.warn(
        `[WA ${this.lojaId}] outro aparelho/servidor assumiu esta sessão de vez. Desistindo.`,
      );
      await this._encerrarComoDesconectado({
        ultimoErro:
          "Outro aparelho ou servidor assumiu esta sessão do WhatsApp. Feche o WhatsApp Web da loja e conecte de novo.",
      });
      return;
    }

    console.log(
      `[WA ${this.lojaId}] sessão assumida por outro socket (${this._trocas}/${MAX_TROCAS}). Nova tentativa em ${ESPERA_PATRULHA_MS / 1000}s.`,
    );
    await this._salvarFicha({
      status: STATUS_CONEXAO.CONECTANDO,
      qrCode: null,
      ultimoErro:
        "Outro aparelho ou servidor está usando esta sessão. Tentando retomar.",
    });
    this.emit("status", STATUS_CONEXAO.CONECTANDO);

    this._pararPatrulha();
    this._patrolTimer = setTimeout(() => {
      this._patrolTimer = null;
      this.initialize().catch((err) =>
        console.error(`[WA ${this.lojaId}] patrulha falhou: ${err.message}`),
      );
    }, ESPERA_PATRULHA_MS);
    this._patrolTimer.unref?.();
  }

  _pararPatrulha() {
    if (this._patrolTimer) clearTimeout(this._patrolTimer);
    this._patrolTimer = null;
  }

  /**
   * Relê no WhatsApp os grupos em que o número participa e regrava a lista.
   *
   * Grupos que sumiram do celular precisam sumir da tela também, então a lista
   * é substituída (e não só acrescentada) a cada sincronização.
   */
  async sincronizarGrupos() {
    if (!this.socket || !this.conectado) return 0;

    const todos = await Promise.race([
      this.socket.groupFetchAllParticipating(),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("tempo esgotado")), 15_000),
      ),
    ]);

    // O Baileys pode identificar o próprio número por telefone OU por LID,
    // dependendo da versão do app pareado — vale comparar com os dois.
    const meusIds = [this.socket?.user?.id, this.socket?.user?.lid]
      .filter(Boolean)
      .map((id) => String(id).split(":")[0].split("@")[0]);
    const lista = Object.values(todos || {}).filter((meta) => meta?.id);

    if (lista.length) {
      await WhatsappGrupo.bulkWrite(
        lista.map((meta) => {
          const eu = (meta.participants || []).find((p) => {
            const id = String(p?.id || "").split("@")[0];
            return meusIds.some((meu) => id === meu || id.startsWith(meu));
          });
          return {
            updateOne: {
              filter: { loja: this.lojaId, jid: meta.id },
              update: {
                $set: {
                  nome: String(meta.subject || "Grupo sem nome"),
                  participantes: Array.isArray(meta.participants)
                    ? meta.participants.length
                    : 0,
                  somenteAdmins: !!meta.announce,
                  souAdmin: !!eu?.admin,
                  sincronizadoEm: new Date(),
                },
              },
              upsert: true,
            },
          };
        }),
        { ordered: false },
      );
    }

    const jids = lista.map((meta) => meta.id);
    await WhatsappGrupo.deleteMany({
      loja: this.lojaId,
      jid: { $nin: jids },
    }).catch(() => {});

    console.log(`[WA ${this.lojaId}] ${lista.length} grupo(s) sincronizado(s)`);
    return lista.length;
  }

  /**
   * Manda uma imagem (buffer PNG/JPEG) para um grupo.
   *
   * Aceita só jid de grupo — o compartilhamento automático nunca dispara para
   * número pessoal, e deixar isso explícito evita mandar relatório da loja
   * para um cliente por engano de configuração.
   */
  async enviarImagemParaGrupo(jid, buffer, legenda = "") {
    if (!this.socket || !this.conectado) {
      throw new Error("WhatsApp desta loja não está conectado");
    }
    if (!isJidGroup(jid)) {
      throw new Error(`"${jid}" não é um grupo do WhatsApp`);
    }
    if (!Buffer.isBuffer(buffer) || !buffer.length) {
      throw new Error("Imagem vazia");
    }

    await this.socket.sendMessage(jid, {
      image: buffer,
      caption: legenda || undefined,
    });
  }

  async enviarDocumentoParaGrupo(jid, buffer, nomeArquivo = "residuais.pdf", legenda = "") {
    if (!this.socket || !this.conectado) throw new Error("WhatsApp desta loja não está conectado");
    if (!isJidGroup(jid)) throw new Error(`"${jid}" não é um grupo do WhatsApp`);
    if (!Buffer.isBuffer(buffer) || buffer.subarray(0, 5).toString("ascii") !== "%PDF-") {
      throw new Error("Documento PDF inválido");
    }
    const seguro = String(nomeArquivo).replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120);
    await this.socket.sendMessage(jid, {
      document: buffer,
      mimetype: "application/pdf",
      fileName: /\.pdf$/i.test(seguro) ? seguro : `${seguro}.pdf`,
      caption: legenda || undefined,
    });
  }

  async enviarTextoParaGrupo(jid, texto) {
    if (!this.socket || !this.conectado) {
      throw new Error("WhatsApp desta loja não está conectado");
    }
    if (!isJidGroup(jid)) {
      throw new Error(`"${jid}" não é um grupo do WhatsApp`);
    }
    await this.socket.sendMessage(jid, { text: String(texto || "") });
  }

  /**
   * Apaga a pasta da sessão. Nunca lança: no Windows o arquivo pode estar em
   * uso na hora, e um erro aqui não pode impedir o resto da limpeza (era o que
   * fazia "Desvincular" responder erro e deixar a tela presa).
   */
  limparSessaoLocal() {
    try {
      if (fs.existsSync(this.sessionPath)) {
        fs.rmSync(this.sessionPath, {
          recursive: true,
          force: true,
          maxRetries: 3,
          retryDelay: 150,
        });
      }
      return true;
    } catch (err) {
      console.warn(
        `[WA ${this.lojaId}] não foi possível apagar a sessão em disco: ${err.message}`,
      );
      return false;
    }
  }

  /** Fecha o socket sem derrubar o pareamento (dá para reconectar sem QR). */
  async disconnect() {
    this._encerrandoDeProposito = true;
    this._tentativas = 0;
    this._trocas = 0;
    await this._encerrarComoDesconectado({ ultimoErro: "" });
  }

  /** Desfaz o pareamento no celular e apaga a sessão — exige QR de novo. */
  async logout() {
    this._encerrandoDeProposito = true;
    this._tentativas = 0;
    this._trocas = 0;
    this._pararTimers();

    // `logout()` fala com o servidor do WhatsApp e, sem rede, não responde:
    // sem prazo, o "Desvincular" ficava pendurado até o navegador desistir.
    // Esgotado o prazo, a limpeza local vale igual — o aparelho continua
    // listado no celular e o dono remove de lá se quiser.
    if (this.socket && this.conectado) {
      try {
        await Promise.race([
          this.socket.logout(),
          new Promise((_, reject) =>
            setTimeout(
              () => reject(new Error("tempo esgotado")),
              ESPERA_LOGOUT_MS,
            ),
          ),
        ]);
      } catch (err) {
        console.warn(
          `[WA ${this.lojaId}] o WhatsApp não confirmou o logout (${err.message}); seguindo com a limpeza local`,
        );
      }
    }

    this.limparSessaoLocal();
    await WhatsappGrupo.deleteMany({ loja: this.lojaId }).catch(() => {});
    await this._encerrarComoDesconectado({
      phoneNumber: "",
      ultimoErro: "",
    });
  }

  /**
   * Uma tentativa em andamento conta como "conectando"; uma tentativa travada,
   * não — se contasse, a tela esconderia os botões de ação para sempre.
   */
  _conectandoAgora() {
    if (this.conectado) return false;
    if (this._reconnectTimer || this._patrolTimer) return true;
    if (this.qrCode) return true;
    if (!this._inicializando) return false;
    return Date.now() - this._inicializandoEm < TRAVA_INICIALIZACAO_MS;
  }

  getStatus() {
    return {
      lojaId: this.lojaId,
      status: this.conectado
        ? STATUS_CONEXAO.CONECTADO
        : this._conectandoAgora()
          ? STATUS_CONEXAO.CONECTANDO
          : STATUS_CONEXAO.DESCONECTADO,
      qrCode: this.conectado ? null : this.qrCode,
      // A tela precisa diferenciar "já tem código para ler" de "ainda
      // preparando a conexão" — são esperas bem diferentes para quem olha.
      aguardandoLeitura: !this.conectado && !!this.qrCode,
      phoneNumber: this.socket?.user?.id?.split(":")[0]?.split("@")[0] || "",
      ultimoErro: this._ultimoErro || "",
      temSessaoSalva: this.temSessaoSalva,
    };
  }
}
