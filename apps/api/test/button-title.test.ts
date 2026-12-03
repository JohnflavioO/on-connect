import { describe, expect, it } from "vitest";
import { shortTitle } from "../src/routes/dapi-compat.js";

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
