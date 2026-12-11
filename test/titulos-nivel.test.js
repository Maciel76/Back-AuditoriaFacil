import test from "node:test";
import assert from "node:assert/strict";
import { CATALOGO_LOJA_PORTAL, estadoLojaPortal } from "../src/services/lojaPortalService.js";
import { MARCOS_TITULOS, tituloConquistado } from "../src/services/titulosNivel.js";

test("marcos ordenados e únicos do nível 1 ao 1000", () => {
  assert.equal(MARCOS_TITULOS[0].nivel, 1);
  assert.equal(MARCOS_TITULOS.at(-1).nivel, 1000);
  assert.equal(new Set(MARCOS_TITULOS.map((marco) => marco.codigo)).size, MARCOS_TITULOS.length);
  assert.equal(new Set(CATALOGO_LOJA_PORTAL.map((item) => item.codigo)).size, CATALOGO_LOJA_PORTAL.length);
  for (const [indice, marco] of MARCOS_TITULOS.entries()) {
    assert.equal(tituloConquistado(marco.nivel), marco);
    if (indice) {
      assert.ok(marco.nivel > MARCOS_TITULOS[indice - 1].nivel);
      assert.equal(tituloConquistado(marco.nivel - 1), MARCOS_TITULOS[indice - 1]);
    }
  }
  assert.equal(tituloConquistado(1001), MARCOS_TITULOS.at(-1));
  assert.equal(tituloConquistado(undefined), MARCOS_TITULOS[0]);
});

test("o nível define o título de contas antigas e novas sem alterar a carteira", () => {
  const colaborador = {
    nivel: 7,
    pontuacao: 3059.6,
    moedasGastas: 1000,
    tituloPerfilCodigo: "titulo-explorador",
    itensLoja: [{ codigo: "titulo-explorador", preco: 1000 }],
  };

  const estado = estadoLojaPortal(colaborador);
  assert.equal(estado.tituloPerfilCodigo, "explorador");
  assert.equal(estado.tituloPerfil.nome, "Explorador de Corredores");
  assert.equal(estado.saldoMoedas, 2059.6);
  assert.deepEqual(estado.itensComprados, ["titulo-explorador"]);
  assert.equal(estadoLojaPortal({ nivel: 15 }).tituloPerfilCodigo, "olhar-lince");
});
