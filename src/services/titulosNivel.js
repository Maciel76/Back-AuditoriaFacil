export const MARCOS_TITULOS = [
  { nivel: 1, codigo: "primeiro-passo", nome: "Primeiro Passo", cor: "#80d5b0", luz: "#defbe8", fundo: "#183a35" },
  { nivel: 5, codigo: "explorador", nome: "Explorador de Corredores", cor: "#73d9fb", luz: "#e2faff", fundo: "#153554" },
  { nivel: 15, codigo: "olhar-lince", nome: "Olhar de Lince", cor: "#f5b888", luz: "#fff1ce", fundo: "#482f37" },
  { nivel: 30, codigo: "guardiao-etiquetas", nome: "Guardião das Etiquetas", cor: "#cbc0ff", luz: "#f7efff", fundo: "#342957" },
  { nivel: 60, codigo: "radar-estoque", nome: "Radar de Estoque", cor: "#76ebd5", luz: "#e0fffb", fundo: "#123d50" },
  { nivel: 100, codigo: "mestre-verificacao", nome: "Mestre da Verificação", cor: "#f7d476", luz: "#fff5cf", fundo: "#49361f" },
  { nivel: 175, codigo: "sentinela-rede", nome: "Sentinela da Rede", cor: "#abc2ff", luz: "#f1f5ff", fundo: "#222851" },
  { nivel: 250, codigo: "cartografo", nome: "Cartógrafo de Operações", cor: "#ffb6a4", luz: "#ffebd9", fundo: "#542c3c" },
  { nivel: 400, codigo: "estrategista", nome: "Estrategista da Rede", cor: "#d7c5ff", luz: "#faf0ff", fundo: "#40275b" },
  { nivel: 600, codigo: "farol", nome: "Farol da Excelência", cor: "#ffe0a3", luz: "#fff7e1", fundo: "#304064" },
  { nivel: 800, codigo: "lenda", nome: "Lenda das Auditorias", cor: "#ffc2a8", luz: "#fff1cc", fundo: "#572943" },
  { nivel: 1000, codigo: "legado-mil", nome: "Legado Mil", cor: "#ffe3a1", luz: "#f1f1ff", fundo: "#252047" },
];

export function tituloConquistado(nivel) {
  return MARCOS_TITULOS.findLast((marco) => marco.nivel <= Number(nivel)) || MARCOS_TITULOS[0];
}
