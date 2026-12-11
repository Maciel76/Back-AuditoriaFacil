import mongoose from "mongoose";

const acessoColetorSchema = new mongoose.Schema({
  loja: { type: mongoose.Schema.Types.ObjectId, ref: "Loja", required: true },
  matricula: { type: String, required: true, trim: true, maxlength: 40 },
  nome: { type: String, required: true, trim: true, maxlength: 100 },
  colaborador: { type: mongoose.Schema.Types.ObjectId, ref: "Colaborador" },
  senhaHash: { type: String, select: false },
}, { timestamps: true });

acessoColetorSchema.index({ loja: 1, matricula: 1 }, { unique: true });

export const AcessoColetor = mongoose.model("AcessoColetor", acessoColetorSchema);
