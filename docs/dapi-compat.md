# Camada compatível com a D-API

O Tendi foi integrado à D-API. Para trocar de provedor sem reescrever essa
integração, o On Connect responde às mesmas rotas e envia os webhooks no mesmo
formato, em:

```
https://onconnect.tendidesk.com.br/compat/dapi/api/v1
```

A autenticação é a API key do On Connect, como na D-API: `Authorization: <key>`
(sem `Bearer`; com `Bearer` também funciona). Tudo por baixo passa pelos mesmos
repositórios da API nativa: o cliente vem só da chave, e a sessão de outro
cliente responde "Session not found".

## Fases

| Fase | O que entra | Estado |
| --- | --- | --- |
| 1. Conexão | rotas de sessão e QR; evento `connection.status` | **pronta** |
| 2. Mensagens | `messages.received` (inclusive enviadas pelo celular), `message.delivered`, `message.read`, `POST /messages/send/text` | **pronta** |
| 3. Mídia | baixar mídia recebida (`media_url`), enviar imagem, vídeo, áudio, documento; avatar do contato | **pronta** |
| 4. Painel super admin | clientes, tenants, conexões, QR, logs de webhook | a fazer |

Com as fases 1 a 3 o Tendi pode trocar de provedor. Diferenças que continuam:
edições e exclusões de mensagem não são repassadas; mídia acima de 32 MB chega
sem `media_url`; arquivos recebidos ficam disponíveis por 90 dias.

## Mídia (fase 3)

**Recebida:** o processo `sessions` baixa o arquivo do WhatsApp (até 32 MB),
grava cifrado (AES-256-GCM) no volume `media_data` e manda em `media_url` um
link `https://<api>/media/<token>`. O token é assinado (HMAC): não dá para
forjar nem trocar o arquivo, e o link funciona sem API key, como os da D-API,
porque o integrador busca o arquivo pelo próprio servidor. Quem tiver o link
baixa o arquivo; ele só vai no webhook do próprio cliente e nunca aparece nos
logs (API e Caddy). Depois de `MEDIA_RETENTION_DAYS` (90) o arquivo é apagado e
o link responde 404.

**Envio:** `POST /messages/send/image` (`image`, `caption`), `/video` (`video`,
`caption`), `/audio` (`audio`, `ptt`) e `/document` (`document`, `fileName`,
`mimetype`, `caption`), cada um com `sessionId` e `to`. O campo do arquivo é uma
URL HTTPS pública (a do Storage do Tendi, assinada); o `sessions` baixa (até
32 MB, só endereço público, sem redirect) e envia. A resposta é igual à do texto,
mas espera até 25 s, porque a mídia precisa ser baixada e enviada antes.

**Avatar:** `GET /contacts/:telefone/avatar?sessionId=...` responde
`{ success, data: { profilePictureUrl, url } }`; `null` quando o contato não tem
foto ou a esconde, 504 se a sessão não responder em 5 s.

## Rotas (fase 1)

| Rota | Comportamento |
| --- | --- |
| `POST /sessions` | Cria a sessão (ou reaproveita, se já existe) e inicia o QR. `sessionId` é escolhido pelo integrador (`^[A-Za-z0-9._-]{1,100}$`). Cria, se preciso, um tenant com `external_id = sessionId` e 1 conexão. `webhookUrl` vira o webhook D-API do cliente. `connectionMode: "pair"` ainda não é aceito. |
| `GET /sessions/:id` | `{ success, data: { sessionId, status, phone, phoneNumber, displayName } }`. `status`: `connecting`, `connected`, `disconnected`, `error`. |
| `GET /sessions/:id/connect` | Inicia a sessão se não estiver conectada. |
| `GET /sessions/:id/qr` | `{ success, data: { status, qrCode, qrCodeImage } }` (imagem PNG em data URL). Conectada: `status: "connected"` e QR nulo. Sem QR ainda: 404 `QR code not available`. |
| `POST /sessions/:id/disconnect` | Desloga o número; a sessão continua e `/connect` gera um QR novo. |
| `DELETE /sessions/:id` | Remove a sessão (o mesmo id pode ser criado de novo). |
| `POST /sessions/:id/webhook` | Troca a URL do webhook D-API do cliente. |
| `POST /sessions/:id/webhook-config` | Aceito por compatibilidade; os eventos enviados são os suportados pela fase atual. |

Erros seguem o envelope da D-API: `{ "success": false, "error": "...", "statusCode": 404 }`.

## Envio (fase 2)

Lista: `POST /interactive/send/list` com
`{ sessionId, to, description, buttonText, title?, footerText?, sections: [{ title?, rows: [{ rowId, title, description? }] }] }`
(até 10 linhas somando as seções; título da linha cortado em 24 caracteres, texto do
botão em 20). Também só em sessões oficiais (Meta), como mensagem interativa de lista;
sessão por WhatsApp Web responde 422. A linha escolhida pelo cliente chega como
mensagem `interactive` com o título da linha no texto, igual ao toque num botão.

Botões de resposta: `POST /interactive/send/nativeflow` com
`{ sessionId, to, body, buttons: [{ type: "quick_reply", id, title }] }` (1 a 3
botões; título cortado em 20 caracteres, o limite da Meta). Só sessões oficiais
(Meta) enviam botões, como mensagem interativa; sessão por WhatsApp Web responde
422, e o integrador deve mandar o mesmo conteúdo como texto (o Tendi já faz isso).

`POST /messages/send/text` com `{ sessionId, to, text }` (`to` com DDI, só
dígitos, ou um JID `...@s.whatsapp.net`). A API gera na hora o id do WhatsApp
(`3EB0...`), grava a mensagem com ele e o devolve como `messageId`,
`data.messageId` e `data.key.id`: é por esse id que chegam depois
`message.delivered` e `message.read`. A chamada espera até 10 s pelo envio:

- enviada: 200 com `status: "sent"`;
- falhou nesse tempo: 502 com o envelope de erro;
- ainda na fila (sessão reconectando): 200 com `status: "queued"`; o envio
  segue em segundo plano por até ~10 min, como na API nativa.

Sessão inexistente: 404 `Session not found`; não conectada: 400
`Session is not connected`.

## Webhook no formato D-API

O cliente tem **um** webhook D-API (o último `webhookUrl` informado vale para
todas as sessões, como o Tendi usa). O corpo é:

```json
{
  "event": "connection.status",
  "sessionId": "tendi-<organização>",
  "traceId": "<id da entrega>",
  "data": { "status": "connected", "phone": "5585999990000", "reason": null }
}
```

`status` é `connected`, `connecting` ou `disconnected` (erros viram
`disconnected`, com o motivo em `reason`).

`messages.received` (fase 2), para mensagem recebida ou enviada pelo próprio
celular (`fromMe: true`, com a outra ponta em `to`):

```json
{
  "event": "messages.received",
  "sessionId": "tendi-<organização>",
  "data": {
    "id": "<id do WhatsApp>", "type": "text", "message": "olá", "fromMe": false,
    "from": { "jid": "5585999990000@s.whatsapp.net", "name": "Ana" }, "to": {},
    "from_name": "Ana", "timestamp": 1794916800, "is_group": false
  }
}
```

`type` segue a D-API (`text`, `image`, `video`, `audio`, `ptt`, `document`,
`sticker`, `location`, `contact`, `reaction`); mídia vem com `media_data`
(`mimetype`, `filename`, `caption`) e `media_url` (ver Mídia). Sem o
número (só o id opaco `@lid`), o `jid` vai opaco e o cliente da D-API ignora.
`message.delivered` / `message.read` levam `{ "message_id": "<id do WhatsApp>" }`.
Mensagens enviadas pela API não voltam como `messages.received` (a resposta do
envio já trouxe o id).

O Tendi autentica pelo segredo no
caminho da URL; o cabeçalho `OnConnect-Signature` também vai, para quem quiser
verificar. Novas tentativas e desativação seguem `docs/webhooks.md`.

## Para trocar o Tendi de provedor

No Tendi, `DAPI_BASE_URL` é uma constante em `apps/web/lib/dapi.ts`; ela precisa
virar variável de ambiente. Então, por ambiente: `DAPI_BASE_URL` com a URL acima
e `DAPI_API_KEY` com a chave do On Connect. Cada cliente lê o QR de novo (as
sessões da D-API não migram). Voltar é trocar as duas variáveis de volta.

### Official WhatsApp message templates

Templates are scoped to the official Meta connection that owns the session. The API reads the customer WABA's catalogue with that connection's protected credential; it does not use a global portfolio token as a substitute.

- `GET /sessions/:sessionId/templates` returns the Meta template catalogue, including approval status, category, language, components, named-parameter format, quality score, and validity metadata.
- `POST /messages/send/template` sends `{ sessionId, to, templateName, language, components? }` through the official Cloud API.
- The send route rechecks the selected template against that session's WABA and accepts only `APPROVED` templates for the exact name and language.
- Template sends are rejected for QR / WhatsApp Web sessions with `template_not_supported`.
- Template `components` use Meta's native structure. Named text parameters use `parameter_name`; media headers and URL button parameters are passed as component parameters.
- The DAPI key remains the only credential exposed to client applications; Meta access tokens stay inside the sessions service.
