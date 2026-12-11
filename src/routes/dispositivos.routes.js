import { randomBytes } from "node:crypto";
import { Router } from "express";
import mongoose from "mongoose";
import { z } from "zod";
import rateLimit from "express-rate-limit";
import { Dispositivo, TOTAL_BASES, normalizarStatus } from "../models/Dispositivo.js";
import { AcessoColetor } from "../models/AcessoColetor.js";
import { Colaborador } from "../models/Colaborador.js";
import { assinarToken, verificarToken } from "../utils/jwt.js";
import { Loja } from "../models/Loja.js";
import { ROLES } from "../models/Usuario.js";
import { autenticar, escopoLoja, exigirEscopoLoja, exigirRole } from "../middlewares/auth.js";
import { asyncHandler, httpError } from "../utils/http.js";

const router = Router();
router.use(autenticar, escopoLoja, exigirEscopoLoja);
router.use(asyncHandler(async (req, _res, next) => {
  if (!mongoose.isObjectIdOrHexString(req.escopoLojaId)) throw httpError(400, "Loja inválida");
  if (!await Loja.exists({ _id: req.escopoLojaId })) throw httpError(404, "Loja não encontrada");
  next();
}));

async function painel(loja, campos) {
  const consulta = Dispositivo.find({ loja });
  if (campos) consulta.select(campos);
  const registros = await consulta.lean();
  const porBase = new Map(registros.map((item) => [item.base, { ...item, status: normalizarStatus(item.status) }]));
  return Array.from({ length: TOTAL_BASES }, (_, index) => porBase.get(index + 1) || {
    base: index + 1, codigo: "", modelo: "", status: "LIVRE",
    responsavel: "", retiradoEm: null, observacao: "", statusAnteriorAviso: null, revision: 0,
  });
}

router.get("/", asyncHandler(async (req, res) => {
  res.json({ items: await painel(req.escopoLojaId), totalBases: TOTAL_BASES });
}));

router.post("/link", exigirRole(ROLES.SUPER_ADMIN, ROLES.STORE_ADMIN), asyncHandler(async (req, res) => {
  const filtro = { _id: req.escopoLojaId, ativa: true };
  const loja = await Loja.findOneAndUpdate({ ...filtro, chaveColetores: null },
    { $set: { chaveColetores: randomBytes(32).toString("base64url") } }, { new: true })
    .select("+chaveColetores") || await Loja.findOne(filtro).select("+chaveColetores");
  if (!loja?.chaveColetores) throw httpError(404, "Loja ativa não encontrada.");
  res.set("Cache-Control", "no-store").json({ chave: loja.chaveColetores });
}));

const schema = z.object({ revision: z.number().int().min(0) }).strict();
const baseSchema = schema.extend({ semBase: z.boolean() });
const avisoSchema = schema.extend({
  ativo: z.boolean(),
  observacao: z.string().trim().max(1000).default(""),
});

async function carregarBase(req, validation) {
  const base = Number(req.params.base);
  if (!Number.isInteger(base) || base < 1 || base > TOTAL_BASES) throw httpError(400, "Coletor inválido");
  const dados = validation.safeParse(req.body);
  if (!dados.success) throw httpError(400, dados.error.issues[0]?.message || "Dados inválidos");
  const { revision } = dados.data;
  const filtro = { loja: req.escopoLojaId, base };
  const anterior = await Dispositivo.findOne(filtro).lean();
  if ((anterior?.revision || 0) !== revision) throw httpError(409, "Este coletor foi alterado. Atualize o painel e tente novamente.");
  return { filtro, anterior, ...dados.data };
}

async function gravarBase(req, { filtro, anterior, revision }, campos) {
  try {
    const item = await Dispositivo.findOneAndUpdate({ ...filtro, revision }, {
      $set: { ...campos, atualizadoPor: req.usuario?._id ?? null },
      $setOnInsert: { codigo: "", modelo: "", ...(!Object.hasOwn(campos, "responsavel") && { responsavel: "" }) },
      $inc: { revision: 1 },
    }, { new: true, upsert: !anterior, runValidators: true, setDefaultsOnInsert: false });
    if (!item) throw httpError(409, "Este coletor foi alterado. Atualize o painel e tente novamente.");
    return item;
  } catch (error) {
    if (error.code === 11000 && error.keyPattern?.responsavelAcesso) {
      throw httpError(409, "Devolva seu coletor antes de retirar outro.");
    }
    if (error.code === 11000) throw httpError(409, "Este coletor foi alterado. Atualize o painel e tente novamente.");
    throw error;
  }
}

router.patch("/:base/status", exigirRole(ROLES.SUPER_ADMIN, ROLES.STORE_ADMIN), asyncHandler(async (req, res) => {
  const estado = await carregarBase(req, schema);
  const { anterior } = estado;
  const atual = normalizarStatus(anterior?.status);
  if (atual === "AVISO") throw httpError(409, "Remova o aviso pelo botão + antes de mudar o status.");
  if (atual === "SEM_BASE") throw httpError(409, "Use o botão + para retornar o coletor à base.");
  const status = atual === "EM_USO" ? "LIVRE" : "EM_USO";
  res.json(await gravarBase(req, estado, {
    status, retiradoEm: status === "EM_USO" ? new Date() : null,
    observacao: "", statusAnteriorAviso: null,
    ...(anterior?.responsavelAcesso && { responsavel: "", responsavelAcesso: null }),
  }));
}));

router.patch("/:base/base", exigirRole(ROLES.SUPER_ADMIN, ROLES.STORE_ADMIN), asyncHandler(async (req, res) => {
  const estado = await carregarBase(req, baseSchema);
  const atual = normalizarStatus(estado.anterior?.status);
  if (atual === "AVISO") throw httpError(409, "Remova o aviso antes de mudar a base.");
  if (estado.anterior?.responsavelAcesso) throw httpError(409, "Registre a devolução antes de mudar a base.");
  if (!estado.semBase && atual !== "SEM_BASE") throw httpError(409, "O coletor já está na base.");
  res.json(await gravarBase(req, estado, {
    status: estado.semBase ? "SEM_BASE" : "LIVRE",
    retiradoEm: null,
    observacao: "",
    statusAnteriorAviso: null,
  }));
}));

router.patch("/:base/aviso", exigirRole(ROLES.SUPER_ADMIN, ROLES.STORE_ADMIN), asyncHandler(async (req, res) => {
  const estado = await carregarBase(req, avisoSchema);
  const { anterior, ativo, observacao } = estado;
  const atual = normalizarStatus(anterior?.status);
  const statusAntesDoAviso = anterior?.statusAnteriorAviso;
  const statusAnterior = atual === "AVISO"
    ? (["EM_USO", "SEM_BASE"].includes(statusAntesDoAviso) ? statusAntesDoAviso : "LIVRE")
    : atual;
  if (!ativo && atual !== "AVISO") throw httpError(409, "Este coletor não tem um aviso ativo. Atualize o painel.");
  res.json(await gravarBase(req, estado, {
    status: ativo ? "AVISO" : statusAnterior,
    observacao: ativo ? observacao : "",
    statusAnteriorAviso: ativo ? statusAnterior : null,
    retiradoEm: statusAnterior === "EM_USO" ? anterior?.retiradoEm || new Date() : null,
  }));
}));

export default router;

export const portalColetores = Router();
portalColetores.use(asyncHandler(async (req, res, next) => {
  res.set("Cache-Control", "no-store");
  const chave = req.get("x-acesso-coletores") || "";
  if (!/^[A-Za-z0-9_-]{43}$/.test(chave)) throw httpError(404, "Link de coletores inválido.");
  const loja = await Loja.findOne({ chaveColetores: chave, ativa: true }).select("nome").lean();
  if (!loja) throw httpError(404, "Link de coletores inválido.");
  req.lojaColetores = loja;
  req.escopoLojaId = String(loja._id);
  next();
}));

portalColetores.get("/loja", (req, res) => res.json({ nome: req.lojaColetores.nome }));

const schemaSessao = z.object({
  matricula: z.string().trim().min(1).max(40),
  nome: z.string().trim().min(2).max(100).optional(),
}).strict();
const limitarAcesso = rateLimit({
  windowMs: 60_000, limit: 60, standardHeaders: "draft-7", legacyHeaders: false,
  message: { error: "Muitas tentativas. Aguarde um minuto." },
});

portalColetores.post("/sessao", limitarAcesso, asyncHandler(async (req, res) => {
  const resultado = schemaSessao.safeParse(req.body);
  if (!resultado.success) throw httpError(400, "Confira a matrícula e o nome informados.");
  const { matricula, nome } = resultado.data;
  const loja = req.escopoLojaId;
  const filtro = { loja, matricula };
  const colaborador = await Colaborador.findOne({ loja, codigoExterno: matricula })
    .select("nome ativo").lean();
  if (colaborador && !colaborador.ativo) {
    throw httpError(403, "Matrícula inativa. Procure a administração da loja.");
  }

  let acesso = await AcessoColetor.findOne(filtro).lean();
  if (!acesso) {
    if (!colaborador && !nome) return res.json({ precisaNome: true });
    try {
      acesso = await AcessoColetor.create({
        ...filtro, nome: (colaborador?.nome || nome).slice(0, 100), colaborador: colaborador?._id,
      });
    } catch (error) {
      if (error.code !== 11000) throw error;
      acesso = await AcessoColetor.findOne(filtro).lean();
      if (!acesso) throw error;
    }
  }
  if (acesso.colaborador && !await Colaborador.exists({ _id: acesso.colaborador, loja, ativo: true })) {
    throw httpError(403, "Matrícula inativa. Procure a administração da loja.");
  }
  res.json({ token: assinarToken({ sub: String(acesso._id), loja, tipo: "coletor" }) });
}));

portalColetores.use(asyncHandler(async (req, _res, next) => {
  let payload;
  try {
    const header = req.get("authorization") || "";
    payload = header.startsWith("Bearer ") && verificarToken(header.slice(7));
  } catch {
    throw httpError(401, "Entre novamente para usar os coletores.");
  }
  if (!payload || payload.tipo !== "coletor" || payload.loja !== req.escopoLojaId ||
      !mongoose.isObjectIdOrHexString(payload.sub)) {
    throw httpError(401, "Entre novamente para usar os coletores.");
  }
  const acesso = await AcessoColetor.findOne({ _id: payload.sub, loja: req.escopoLojaId }).lean();
  if (!acesso || (acesso.colaborador &&
      !await Colaborador.exists({ _id: acesso.colaborador, loja: req.escopoLojaId, ativo: true }))) {
    throw httpError(401, "Acesso aos coletores indisponível.");
  }
  req.acessoColetor = acesso;
  next();
}));

function resumirColetor(item, acesso) {
  const comigo = String(item.responsavelAcesso || "") === String(acesso._id);
  return {
    base: item.base, status: item.status, revision: item.revision, comigo,
    statusAnteriorAviso: item.status === "AVISO" ? item.statusAnteriorAviso : null,
    retiradoEm: comigo ? item.retiradoEm : null,
  };
}

portalColetores.get("/", asyncHandler(async (req, res) => {
  const items = await painel(req.escopoLojaId, "base status revision responsavelAcesso retiradoEm statusAnteriorAviso");
  res.json({
    nome: req.acessoColetor.nome,
    items: items.map((item) => resumirColetor(item, req.acessoColetor)),
  });
}));

portalColetores.patch("/:base/retirar", asyncHandler(async (req, res) => {
  const estado = await carregarBase(req, schema);
  if (normalizarStatus(estado.anterior?.status) !== "LIVRE" || estado.anterior?.responsavelAcesso) {
    throw httpError(409, "Este coletor não está disponível.");
  }
  const acesso = req.acessoColetor;
  if (await Dispositivo.exists({ loja: req.escopoLojaId, responsavelAcesso: acesso._id })) {
    throw httpError(409, "Devolva seu coletor antes de retirar outro.");
  }
  const item = await gravarBase(req, estado, {
    status: "EM_USO", retiradoEm: new Date(), responsavel: acesso.nome,
    responsavelAcesso: acesso._id, observacao: "", statusAnteriorAviso: null,
  });
  res.json(resumirColetor(item, acesso));
}));

portalColetores.patch("/:base/devolver", asyncHandler(async (req, res) => {
  const estado = await carregarBase(req, schema);
  const acesso = req.acessoColetor;
  if (String(estado.anterior?.responsavelAcesso || "") !== String(acesso._id)) {
    throw httpError(409, "Este coletor não está com você.");
  }
  const temAviso = estado.anterior.status === "AVISO";
  const item = await gravarBase(req, estado, {
    status: temAviso ? "AVISO" : "LIVRE",
    statusAnteriorAviso: temAviso ? "LIVRE" : null,
    retiradoEm: null, responsavel: "", responsavelAcesso: null,
  });
  res.json(resumirColetor(item, acesso));
}));
