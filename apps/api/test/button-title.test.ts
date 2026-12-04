import { describe, expect, it } from "vitest";
import { cutText, shortTitle } from "../src/routes/dapi-compat.js";

describe("título do botão (limite de 20 caracteres da Meta)", () => {
  it("mantém títulos curtos e encurta os longos na palavra, com reticências", () => {
    expect(shortTitle("Ver planos")).toBe("Ver planos");
    expect(shortTitle("  Falar   com atendente ")).toBe("Falar com atendente");
    const long = shortTitle("Quero agendar uma demonstração");
    expect(long.length).toBeLessThanOrEqual(20);
    expect(long).toBe("Quero agendar uma…");
    expect(shortTitle("Supercalifragilisticexpialidoce")).toHaveLength(20);
  });
});

describe("textos da lista (limites da Meta)", () => {
  it("encurta o título da linha em 24 caracteres e o texto do botão em 20", () => {
    expect(cutText("5 - Ótimo", 24)).toBe("5 - Ótimo");
    const row = cutText("Quero falar com o atendimento comercial", 24);
    expect(row.length).toBeLessThanOrEqual(24);
    expect(row.endsWith("…")).toBe(true);
    expect(cutText("Escolher a sua nota agora", 20).length).toBeLessThanOrEqual(20);
  });
});
